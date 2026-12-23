// FORGE server — Linux + tmux + opencode no PATH
// npm i ws node-pty   |   FORGE_TOKEN=<24+ chars> node server.js
const http = require('http'), fs = require('fs'), os = require('os'), path = require('path'), net = require('net');
const crypto = require('crypto'), { execFileSync, execFile, execSync, spawn } = require('child_process');
const { Readable } = require('stream');
const { WebSocketServer, WebSocket: WSClient } = require('ws');

// achado em 28/11 (investigando o Escritório mostrando a Casa como
// offline no PWA): o resolvedor de DNS do Node (c-ares) NÃO respeita o
// NRPT do Windows -- a tabela que a Tailscale usa pra rotear nomes
// `*.ts.net` pro resolvedor dela (100.100.100.100) só vale pra
// ferramentas que passam pelo resolvedor nativo do SO (`Resolve-DnsName`,
// `Invoke-WebRequest`/.NET) -- `nslookup`/`dns.resolve*` do Node ignoram
// isso e usam os servidores DNS "normais" da interface de rede
// (ex: o roteador Wi-Fi), que nunca ouviram falar de `.ts.net`. Resultado:
// todo `fetch('https://<dnsName>/...')` pra outro PC da malha (online
// check, proxy, tudo) falha com ENOTFOUND sempre que o adaptador
// Tailscale não tiver um DNS server explícito (comum -- a Tailscale usa
// NRPT em vez de popular isso, então acontece na maioria das instalações
// Windows). Prepende 100.100.100.100 na lista do Node sem descartar os
// servidores que já tinha (fallback se esse não responder); essa é a
// mesma faixa 100.64.0.0/10 em qualquer tailnet, então é seguro sempre.
try {
  const dns = require('dns');
  const current = dns.getServers();
  if (!current.includes('100.100.100.100')) dns.setServers(['100.100.100.100', ...current]);
} catch {}

// Linux/WSL usa tmux (sessão sobrevive a updates do FORGE, processo
// separado); Windows nativo usa um motor em memória próprio via ConPTY
// (node-pty), sem tmux no meio -- ver sessions-native.js pro trade-off.
const WIN = process.platform === 'win32';
const sessions = require(WIN ? './sessions-native' : './sessions-tmux');

// o Serviço do Windows só registra na config dele um conjunto FIXO de
// variáveis, decorado na hora do install (ver env: [...] em
// win-service.js) -- uma variável nova no .env (ex: FMM_ENGINE_DIR)
// nunca chegaria em process.env só reiniciando o serviço, precisaria
// reinstalar. Lendo o .env direto aqui, um restart normal já basta pra
// qualquer variável nova, sem precisar tocar em win-service.js de novo
// a cada uma. Nunca sobrescreve o que já veio de fora (serviço/shell).
(function loadDotEnv() {
  try {
    fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/).forEach(line => {
      const m = line.match(/^([\w.-]+)=(.*)$/);
      if (m && !(m[1] in process.env)) process.env[m[1]] = m[2];
    });
  } catch {}
})();
const HEADLESS = !!process.env.FORGE_HEADLESS;
// pausa manual do auto-update (deploy local/teste em andamento sem push pro GitHub)
const PAUSE_UPDATE = ['1', 'true', 'yes', 'on'].includes(String(process.env.FORGE_PAUSE_UPDATE || '').toLowerCase());
let webpush = null, mcpCoordinator = null;
if (!HEADLESS) {
  try { webpush = require('web-push') } catch {}
  try { mcpCoordinator = require('./mcp-coordinator') } catch {}
}
const TOKEN = process.env.FORGE_TOKEN || '';
if (TOKEN.length < 24) { console.error('Defina FORGE_TOKEN com 24+ caracteres'); process.exit(1); }
// Um timeout de fetch em qualquer fire-and-forget (announce/notify/checkin)
// virava unhandledRejection e o Node 22 encerrava o gateway -- a PWA via
// todos os PCs como offline mesmo com a malha inteira de pé. Loga e segue.
process.on('unhandledRejection', e => console.error('[forge] promessa não tratada:', e && e.message ? e.message : e));
// processos filhos (shell do /api/exec, sessões de terminal, xdotool) não precisam
// do token pra nada -- sem isso ele aparece em claro em todo scrollback/log deles.
const CHILD_ENV = { ...process.env }; delete CHILD_ENV.FORGE_TOKEN;
// o Serviço do Windows roda como LocalSystem com um environment mínimo e
// potencialmente errado (node-windows só grava as vars explícitas do
// win-service.js): copiar USERPROFILE/APPDATA/PATH dele faz o powershell.exe
// sair com code 1 e stdout/stderr vazios, e o `npm` do auto-update falhar com
// ENOENT. Força um ambiente Windows conhecido, mantendo só as vars FORGE_*.
if (WIN) {
  const win = /^[A-Za-z]:\\/.test(process.env.SystemRoot || '') ? process.env.SystemRoot : 'C:\\Windows';
  const profile = process.env.FORGE_USER_PROFILE || path.join(win, 'System32', 'config', 'systemprofile');
  Object.assign(CHILD_ENV, {
    SystemRoot: win,
    windir: win,
    ComSpec: path.join(win, 'System32', 'cmd.exe'),
    PATHEXT: '.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC',
    PATH: `${win}\\System32;${win};${win}\\System32\\Wbem;${win}\\System32\\WindowsPowerShell\\v1.0;C:\\Program Files\\nodejs`,
    TEMP: path.join(win, 'Temp'),
    TMP: path.join(win, 'Temp'),
    USERPROFILE: profile,
    APPDATA: path.join(profile, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(profile, 'AppData', 'Local'),
    PSModulePath: path.join(win, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules'),
    ProgramFiles: 'C:\\Program Files',
    'ProgramFiles(x86)': 'C:\\Program Files (x86)',
    OS: 'Windows_NT',
  });
}
// achado em 26/11: `git push` rodado por uma sessão de agente (Pedido/
// dispatch) quando o Serviço é LocalSystem não acha o Git Credential
// Manager do usuário -- sem isso, o git TRAVA esperando prompt de
// usuário/senha em vez de falhar rápido, o que travaria a taskQueue
// inteira (serial, um Pedido preso nunca libera o próximo). Força o git a
// falhar rápido em vez de esperar input que nunca vai vir.
CHILD_ENV.GIT_TERMINAL_PROMPT = '0';
CHILD_ENV.GCM_INTERACTIVE = 'never';
// git portatil (MinGit) em ProgramData\tools\git: o Servico do Windows roda
// com PATH enxuto e o Servidor nao tem Git instalado no sistema.
const LOCAL_GIT = path.join(__dirname, 'tools', 'git', 'cmd', 'git.exe');
const GIT = process.env.FORGE_GIT || (WIN && fs.existsSync(LOCAL_GIT) ? LOCAL_GIT : (WIN && fs.existsSync('C:\\Program Files\\Git\\cmd\\git.exe') ? 'C:\\Program Files\\Git\\cmd\\git.exe' : 'git'));
if (WIN && fs.existsSync(LOCAL_GIT)) CHILD_ENV.PATH = path.dirname(LOCAL_GIT) + ';' + CHILD_ENV.PATH;
const GIT_ENV = {
  ...CHILD_ENV,
  // projetos de outro usuario (ex: pasta do Maxx registrada via path) nao
  // podem cair na protecao de "dubious ownership" do git rodando como SYSTEM
  GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'safe.directory', GIT_CONFIG_VALUE_0: '*',
};
const PS_EXE = WIN ? path.join(CHILD_ENV.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : '';
const NPM_BIN = WIN ? path.join(path.dirname(process.execPath), 'npm.cmd') : 'npm';
// achado em 25/11: rodando como o Serviço do Windows (LocalSystem), o
// `tailscale` bare não resolve -- "CommandNotFoundException" (confirmado
// rodando via /api/run na própria máquina). PATH de uma sessão de usuário
// normal não é o mesmo PATH do Serviço -- mesma classe de bug do NPM_BIN
// acima. getSelfDns() ficava sempre com dnsName vazio por causa disso
// (o do PEER funciona -- vem de known-devices.json salvo, não de CLI ao
// vivo -- só o SELF que precisa consultar o tailscale na hora). Mesmo
// fallback que o forge-tray já usa (ver resolveTailscaleExe em
// packages/forge-tray/src/pairing.ts).
const TAILSCALE_EXE = WIN && fs.existsSync('C:\\Program Files\\Tailscale\\tailscale.exe') ? 'C:\\Program Files\\Tailscale\\tailscale.exe' : 'tailscale';
// --- convite de PC novo (POST /api/invite) ---
// Auth key do Tailscale permite um PC entrar no tailnet sozinho, sem abrir
// navegador nem clicar em link/QR: `tailscale up --authkey=...`. A chave de
// API que gera isso fica SÓ no .env deste PC (nunca no git). Sem ela, o
// /api/invite cai no comando manual de sempre. TS_API_KEY aceito como alias.
// expirySeconds: 1h por padrão (máximo da API é 90 dias = 7776000s).
const TS_API_KEY = process.env.TAILSCALE_API_KEY || process.env.TS_API_KEY || '';
const TS_TAILNET = process.env.TAILSCALE_TAILNET || '-';
const TS_AUTHKEY_EXPIRY = Math.max(60, Math.min(7776000, parseInt(process.env.TAILSCALE_AUTHKEY_EXPIRY, 10) || 3600));
const TS_AUTHKEY_TAGS = (process.env.TAILSCALE_AUTHKEY_TAGS || '').split(',').map(s => s.trim()).filter(Boolean);
const INSTALLER_URL = 'https://github.com/Sploit23/sploit/raw/refs/heads/dev/packages/opencode/src/cli/cmd/forge/app/win-native-install.ps1';
const BOOTSTRAP_URL = 'https://github.com/Sploit23/sploit/raw/refs/heads/dev/packages/opencode/src/cli/cmd/forge/app/bootstrap.sh';
// Convite de BOT: chave reutilizável (um único ingresso serve vários PCs) e de
// validade longa. O Tailscale limita auth key a no máximo 90 dias (não existe
// "para sempre" na API); como bot não tem MCP nem controla nada -- só obedece
// piloto -- reaproveitar esse ingresso é seguro. Fica salva em disco (0600)
// pra reexibir o MESMO comando nos convites seguintes, em vez de sumir.
const TS_BOT_KEY_FILE = path.join(__dirname, 'bot-join.json');
const TS_BOT_KEY_EXPIRY = Math.max(3600, Math.min(7776000, parseInt(process.env.TAILSCALE_BOT_KEY_EXPIRY, 10) || 7776000));
const loadBotKey = () => { try { return JSON.parse(fs.readFileSync(TS_BOT_KEY_FILE, 'utf8')) } catch { return null } };
const saveBotKey = k => { try { fs.writeFileSync(TS_BOT_KEY_FILE, JSON.stringify(k), { mode: 0o600 }); try { fs.chmodSync(TS_BOT_KEY_FILE, 0o600) } catch {} } catch {} };
// --- Portal de Arquivos público (compartilhar UMA pasta real do disco) ---
// Ativação só por .env desta máquina, igual FMM_ENGINE_DIR. Serve gente de
// FORA da malha Tailscale, só pelo link: o token viaja na própria URL
// (/portal/<token>/...) e é um sistema de auth TOTALMENTE separado do
// Bearer FORGE_TOKEN. O token do Portal nunca vale como Bearer admin e as
// rotas /portal/* nunca entram no bloco /api/* (controle total da máquina).
// Sem as DUAS variáveis o recurso inteiro não existe -- /portal/* cai no
// 404 final, igual a qualquer caminho desconhecido.
const PORTAL_ROOT = (process.env.PORTAL_ROOT || '').trim();
const PORTAL_TOKEN = (process.env.PORTAL_TOKEN || '').trim();
// realpath resolve symlinks/junções no boot: toda checagem de contenção
// depois usa o caminho REAL, senão um link dentro da pasta compartilhada
// poderia apontar pra C:\Windows por exemplo.
let PORTAL_REAL_ROOT = '';
if (PORTAL_ROOT && PORTAL_TOKEN) {
  try {
    if (fs.statSync(PORTAL_ROOT).isDirectory()) PORTAL_REAL_ROOT = fs.realpathSync(PORTAL_ROOT);
    else console.error('[portal] PORTAL_ROOT não é uma pasta: ' + PORTAL_ROOT);
  } catch (e) { console.error('[portal] PORTAL_ROOT inacessível: ' + PORTAL_ROOT + ' (' + (e.message || e) + ')'); }
}
const PORTAL_ON = !!PORTAL_REAL_ROOT;
// 0.0.0.0, não 127.0.0.1 -- senão o processo nunca escuta em nenhum endereço
// alcançável por outra máquina, e /api/peers (que depende de sondar o /health
// de cada peer do Tailscale direto por IP) nunca encontra nada, mesmo com o
// Tailscale funcionando perfeitamente. /health é a única rota sem token; todo
// /api/* continua exigindo Bearer em qualquer rede que o PC estiver.
const HOST = process.env.HOST || '0.0.0.0', PORT = +process.env.PORT || 7777;
// porta PÚBLICA dedicada pro relay de bot sem Tailscale (ver RELAY_BOTS mais
// abaixo) -- NUNCA a mesma $PORT acima, que serve o /api/* inteiro (run,
// file, mcp...) com Bearer só. Expor $PORT direto pro Funnel jogaria a
// malha inteira pra internet; aqui a superfície pública é só duas rotas
// (ver relaySrv no fim do arquivo). Mesma lição de segurança do Portal de
// Arquivos (porta 8443 dedicada, nunca a 443 da malha -- ver MESH_MEMORY.md).
const RELAY_PORT = +process.env.FORGE_RELAY_PORT || 7778;
// fallback pra quando as 4 portas de Funnel do Tailscale (443/8443/8446/
// 10000) já estiverem todas ocupadas (achado real: 8443 já tinha o Portal,
// 8446/10000 já apontavam pra um serviço de terceiro sem relação com o
// Sploit-Forge) -- usa o path /relay numa porta JÁ funnelada em vez de
// pedir uma porta dedicada só pro relay. Ver bloco '/relay/api/announce'
// e '/relay/ws' no handler principal.
const RELAY_SHARED_PORT = (process.env.FORGE_RELAY_SHARED_PORT || '').trim();
const RELAY_KEY_FILE = path.join(__dirname, 'relay-key.json');
// chave de pareamento do bot-relay -- sem ela, qualquer um na internet
// podia "anunciar" um bot com o MESMO hostname de um de verdade e
// sequestrar aquela sessão de terminal (/api/announce nunca teve
// autenticação porque sempre só existiu dentro do tailnet; na porta
// pública isso deixa de valer). Gerada uma vez e persistida -- o
// instalador do bot recebe essa chave pronta (ver /api/relay-invite).
const RELAY_KEY = (() => {
  const fromEnv = (process.env.FORGE_RELAY_KEY || '').trim();
  if (fromEnv) return fromEnv;
  try { const saved = JSON.parse(fs.readFileSync(RELAY_KEY_FILE, 'utf8')).key; if (saved) return saved; } catch {}
  const k = crypto.randomBytes(24).toString('hex');
  try { fs.writeFileSync(RELAY_KEY_FILE, JSON.stringify({ key: k }), { mode: 0o600 }); fs.chmodSync(RELAY_KEY_FILE, 0o600); } catch {}
  return k;
})();
// projects.json é mantido pelo app. Projetos criados pelo celular ficam em ROOT.
const ROOT = path.resolve(process.env.FORGE_ROOT || path.join(os.homedir(), 'forge-projects'));
const TRASH = path.join(os.homedir(), '.forge-trash');
// pasta de chegada pra arquivo/pasta arrastado de outro PC pelo Explorer
// (diferente de ROOT: não é um projeto, não entra em PROJECTS) -- ao lado
// de ROOT em vez de os.homedir() pelo mesmo motivo do comentário de
// /api/browse: o Serviço roda como LocalSystem, cujo "home" é um perfil
// vazio que não é o do usuário de verdade.
const RECEIVED_ROOT = path.join(path.dirname(ROOT), 'forge-received');
const DB = path.join(__dirname, 'projects.json');
fs.mkdirSync(ROOT, { recursive: true });
let PROJECTS = fs.existsSync(DB) ? JSON.parse(fs.readFileSync(DB, 'utf8')) : [];
const save = () => fs.writeFileSync(DB, JSON.stringify(PROJECTS, null, 2));
// apelido só de exibição (ex: "Casa", "Escritório") -- nunca mexe no hostname
// real, que é o que o Tailscale/os.hostname() usam pra identificar a máquina
// de verdade (/health, /api/peers). Puramente cosmético.
const NAME_FILE = path.join(__dirname, 'device-name.txt');
const getDeviceName = () => { try { return fs.readFileSync(NAME_FILE, 'utf8').trim() || os.hostname() } catch { return os.hostname() } };
// "atualizado há X" (PWA e Bit) -- mtime do próprio server.js, resetado
// sozinho sempre que o auto-update sobrescreve o arquivo. Mesma fonte em
// /health, /api/stats, /api/version e /api/mesh, pra nunca desencontrar.
const getUpdatedAt = () => { try { return fs.statSync(__filename).mtimeMs } catch { return null } };
// qual CLI a pessoa quer como coordenador (opencode oficial ou Claude Code)
// -- puramente o que ela digita no terminal; o motor que executa a
// instrução num projeto-alvo (promptProject) continua sendo sempre o
// `opencode serve`, que é o único dos dois com API HTTP programável.
const CLI_FILE = path.join(__dirname, 'coordinator-cli.txt');
const getCoordinatorCli = () => { try { const v = fs.readFileSync(CLI_FILE, 'utf8').trim(); return v === 'claude' ? 'claude' : 'opencode' } catch { return 'opencode' } };
// por enquanto a malha mostra só o projeto produto; os outros ficam
// registrados na máquina, mas fora da lista compartilhada.
const MESH_PROJECTS = (process.env.FORGE_MESH_PROJECTS || 'sploit').split(',').map(s => s.trim()).filter(Boolean);
// Coordenador só aparece em PCs com o app de bandeja instalado (desktop
// de verdade na frente, não um PC controlado só remotamente). Detecta pela
// presença do electron.exe que o instalador baixa -- mesmo truque de
// enumerar C:\Users\* que o /api/browse usa, já que o Serviço roda como
// LocalSystem e não tem "o próprio" perfil de usuário pra olhar.
let desktopCache = { at: 0, value: false };
function isDesktopInstalled() {
  if (process.env.FORGE_HEADLESS) return false;
  if (!WIN) return false;
  if (Date.now() - desktopCache.at < 5 * 60 * 1000) return desktopCache.value;
  let value = false;
  try {
    value = fs.readdirSync('C:\\Users', { withFileTypes: true })
      .filter(e => e.isDirectory())
      .some(e =>
        // instalação de produção (win-native-install.ps1)
        fs.existsSync(path.join('C:\\Users', e.name, 'AppData', 'Local', 'SploitForgeTray', 'electron', 'electron.exe')) ||
        // modo dev -- `bunx electron .` direto do repo (packages/forge-tray):
        // app.setName('forge-tray') faz o Electron criar essa pasta de userData
        // em vez da genérica %APPDATA%\Electron compartilhada.
        fs.existsSync(path.join('C:\\Users', e.name, 'AppData', 'Roaming', 'forge-tray')));
  } catch {}
  desktopCache = { at: Date.now(), value };
  return value;
}
// --- registro de outros FORGE que já se anunciaram (ver announceToPeers()) ---
// PC sem interface gráfica nenhuma não tem como ninguém copiar/colar token de
// lugar nenhum -- cada FORGE se apresenta sozinho pros outros da mesma rede
// Tailscale ao subir, e quem já souber de UM FORGE passa a enxergar todos que
// já se apresentaram entre si. /api/announce não exige token de propósito
// (mesmo nível de confiança que /health já tem hoje -- só diz "existo, meu
// token é X"); só LER essa lista (/api/known-devices) exige token de algum
// FORGE da rede.
const KNOWN_FILE = path.join(__dirname, 'known-devices.json');
// reinstalar o app gera um dnsName novo no Tailscale (sufixo -2) e a entrada
// antiga do MESMO hostname ficava pra sempre na lista como "offline" --
// o painel mostrava um "Escritorio" morto ao lado do vivo, e o check-in das 8h
// chegava a anunciar um PC que estava ligado como se estivesse desligado.
// Um hostname só pode ter uma entrada: fica a mais recente.
function loadKnown() {
  let raw = [];
  try { raw = fs.existsSync(KNOWN_FILE) ? JSON.parse(fs.readFileSync(KNOWN_FILE, 'utf8')) : [] } catch { return [] }
  if (!Array.isArray(raw)) return [];
  const newest = {};
  for (const d of raw) if (!newest[d.hostname] || (d.announcedAt || 0) > (newest[d.hostname].announcedAt || 0)) newest[d.hostname] = d;
  const out = Object.values(newest);
  if (out.length !== raw.length) try { fs.writeFileSync(KNOWN_FILE, JSON.stringify(out, null, 2)) } catch {}
  return out;
}
let KNOWN = loadKnown();
const saveKnown = () => fs.writeFileSync(KNOWN_FILE, JSON.stringify(KNOWN, null, 2));
// extraído de /api/announce pra ser chamado tanto da porta administrativa
// quanto da porta pública dedicada do relay (ver RELAY_PORT/relaySrv) --
// mesma validação dos dois lados, sem duplicar/desalinhar no futuro.
function applyAnnounce(b) {
  const hostname = String(b.hostname || '').trim().slice(0, 64);
  const dnsName = String(b.dnsName || '').trim().slice(0, 253);
  const token = String(b.token || '').trim();
  const lanIp = String(b.lanIp || '').trim().slice(0, 64);
  const relay = b.relay === true;
  const relayVia = relay ? String(b.relayVia || '').trim().slice(0, 253) : '';
  if (!hostname || (!relay && !dnsName) || token.length < 16) return { error: 'dados inválidos' };
  const dedupe = d => relay ? d.relay === true && (safeEq(d.token, token) || d.hostname === hostname) : d.dnsName === dnsName;
  const old = KNOWN.find(dedupe);
  const isNew = !old;
  KNOWN = [...KNOWN.filter(d => !dedupe(d)), { hostname, dnsName, token, lanIp: lanIp || old?.lanIp || '', pilot: b.pilot === true || old?.pilot === true, relay, relayVia: relay ? (relayVia || old?.relayVia || '') : undefined, announcedAt: Date.now() }];
  saveKnown();
  // reciprocidade na hora -- sem isso, um PC novo só aparecia pros outros
  // no próximo ciclo periódico deles (era de 1h), podendo levar até 1h
  // pra malha convergir nos dois sentidos. Só dispara pra quem é
  // GENUINAMENTE novo (senão todo anúncio repetido virava um ping-pong
  // infinito entre dois nós se respondendo um ao outro sem parar).
  if (isNew) void announceToPeers();
  // manda a lista de bots relay que só ESTA máquina (gateway) alcança pro
  // piloto que acabou de anunciar -- senão ele nunca saberia que existem
  // (bot relay não tem Tailscale pra se anunciar sozinho aos outros). Repete
  // a cada anúncio (5min) pra re-sincronizar quem subiu depois ou perdeu a
  // entrada; sem RELAY_BOTS aqui (não é gateway) pushRelayDevicesTo sai vazio.
  if (!relay) void pushRelayDevicesTo({ dnsName, lanIp: lanIp || '' });
  return { ok: true };
}
const AGENTS_FILE = path.join(__dirname, 'agents.json');
const DEFAULT_AGENTS = [{ name: 'Bit', project: 'sploit', machine: 'local', role: 'base da malha', tools: 'all', at: Date.now() }];
function loadAgents() {
  try {
    const raw = JSON.parse(fs.readFileSync(AGENTS_FILE, 'utf8'));
    if (Array.isArray(raw)) return raw;
  } catch {}
  return DEFAULT_AGENTS.map(a => ({ ...a }));
}
let AGENTS = loadAgents();
const saveAgents = () => fs.writeFileSync(AGENTS_FILE, JSON.stringify(AGENTS, null, 2));
if (!fs.existsSync(AGENTS_FILE)) try { saveAgents() } catch {}
// o `project` do agente é um apelido humano (ex: "sploit"), que nem sempre
// bate 1:1 com o nome registrado em PROJECTS (ex: "sploit-codigo-fonte").
// Resolve exato primeiro, depois pelo basename da pasta, depois por prefixo
// -- sem isso o escopo de um agente válido cairia em projectPath=null e
// bloquearia todas as ferramentas de arquivo.
function findProject(name) {
  const n = String(name || '').trim().toLowerCase();
  if (!n) return null;
  return PROJECTS.find(p => String(p.name || '').toLowerCase() === n)
    || PROJECTS.find(p => path.basename(String(p.path || '')).toLowerCase() === n)
    || PROJECTS.find(p => String(p.name || '').toLowerCase().startsWith(n) || n.startsWith(String(p.name || '').toLowerCase()))
    || null;
}
const agentView = () => AGENTS.map(a => {
  const p = findProject(a.project);
  const dev = KNOWN.find(d => d.hostname === a.machine || d.dnsName === a.machine);
  return {
    ...a,
    machine: a.machine === 'local' ? getDeviceName() : a.machine,
    machineRaw: a.machine,
    path: p ? p.path : null,
    online: a.machine === 'local' ? true : dev ? dev.online !== false : null,
  };
});
const agentFor = (name, project) => {
  const n = String(name || '').trim().toLowerCase();
  const pr = String(project || '').trim().toLowerCase();
  return AGENTS.find(a => n && a.name.toLowerCase() === n)
    || (pr && AGENTS.find(a => a.project.toLowerCase() === pr))
    || null;
};
// Quando o Pedido chega SEM agente escolhido na UI (t.agent vazio), tenta
// descobrir sozinho pelo TEXTO da mensagem qual agente é o responsável --
// "manda mensagem mencionando o PC ou projeto, o agente certo responde".
// Mesma ideia do `hit` de máquina em operatorPrompt: busca textual simples,
// case-insensitive, por nome exato/alias. Compara contra o nome do agente, o
// projeto (via a.project, mais o nome/basename registrado em PROJECTS) e a
// máquina (a.machine, aceitando hostname ou dnsName via KNOWN). Casamento
// por palavra inteira (limite não-alfanumérico, mantendo "_" como parte do
// nome, ex: PC_marilia/kiosk_natal) pra não casar por acidente dentro de
// outra palavra; entre vários casamentos, vence o alias MAIS LONGO. Só age
// quando t.agent está vazio -- escolha manual na UI continua intocada.
const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function inferAgentFromText(text) {
  const hay = String(text || '').toLowerCase();
  if (!hay.trim()) return null;
  let best = null, bestLen = 0;
  for (const a of AGENTS) {
    const aliases = new Set();
    if (a.name) aliases.add(a.name);
    if (a.project) {
      aliases.add(a.project);
      const p = findProject(a.project);
      if (p) { aliases.add(p.name); aliases.add(path.basename(String(p.path || ''))); }
    }
    if (a.machine && a.machine !== 'local') {
      aliases.add(a.machine);
      const dev = KNOWN.find(k => k.hostname === a.machine || k.dnsName === a.machine);
      if (dev) { if (dev.hostname) aliases.add(dev.hostname); if (dev.dnsName) aliases.add(dev.dnsName); }
    } else {
      aliases.add(getDeviceName());
    }
    for (const al of aliases) {
      const t = String(al || '').trim().toLowerCase();
      if (t.length < 2) continue;
      const re = new RegExp('(^|[^a-z0-9_])' + escapeRe(t) + '([^a-z0-9_]|$)');
      if (re.test(hay) && t.length > bestLen) { best = a; bestLen = t.length; }
    }
  }
  return best;
}
// Escopo REAL de um agente: até aqui o "agente" era só um rótulo no prompt,
// mas as ferramentas MCP continuavam liberando a malha inteira. A partir
// daqui cada Pedido com agente roda numa pasta de sessão própria e o /mcp
// recebe ?scope=<token> -- handleMcpRequest usa resolveAgentScope() pra
// limitar as ferramentas de arquivo ao projeto/máquina daquele agente.
const agentSlug = (name) => String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'agent';
function agentScopeToken(name) {
  const s = String(name || '');
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (Math.imul(h, 31) + s.charCodeAt(i)) >>> 0;
  return agentSlug(s) + '-' + h.toString(36);
}
const AGENTS_ROOT = path.join(ROOT, '.coordinator-agents');
const agentCoordDir = (agent) => path.join(AGENTS_ROOT, agentSlug(agent.name));
// devolve o escopo permitido pro token, ou null (sessão sem escopo = fluxo
// livre de sempre). Sempre deriva de AGENTS/PROJECTS, nunca confia em nada
// que venha do cliente além do próprio token.
function resolveAgentScope(token) {
  const t = String(token || '').trim();
  if (!t) return null;
  const a = AGENTS.find(x => agentScopeToken(x.name) === t);
  if (!a) return null;
  const p = findProject(a.project);
  const isLocal = String(a.machine || 'local').trim().toLowerCase() === 'local';
  return {
    token: t,
    agent: a.name,
    project: a.project,
    projectPath: p ? p.path : null,
    machine: isLocal ? 'local' : a.machine,
    isLocal,
    localNames: [getDeviceName(), selfDnsCache.value].filter(Boolean),
  };
}
// mesma descoberta usada por /api/peers e por announceToPeers() -- sonda o
// /health de cada peer do Tailscale direto por IP, sem trocar token nenhum.
async function discoverForgePeers() {
  let peers = [];
  try { peers = Object.values(JSON.parse(await sh(TAILSCALE_EXE, ['status', '--json'])).Peer || {}); } catch { return [] }
  const found = await Promise.all(peers.map(async p => {
    const ip = (p.TailscaleIPs || [])[0];
    if (!ip) return null;
    const ctrl = new AbortController(), t = setTimeout(() => ctrl.abort(), 2500);
    try {
      const r = await fetch('http://' + ip + ':' + PORT + '/health', { signal: ctrl.signal });
      const j = r.ok ? await r.json() : null;
      return j && j.forge ? { hostname: p.HostName, dnsName: (p.DNSName || '').replace(/\.$/, ''), ip, pilot: j.pilot === true } : null;
    } catch { return null }
    finally { clearTimeout(t) }
  }));
  return found.filter(Boolean);
}
// endereço Tailscale desta máquina, com cache curto -- /api/mesh (o app
// /hub consulta a cada 8s) não precisa spawnar `tailscale status` toda vez.
let selfDnsCache = { at: 0, value: '' };
async function getSelfDns() {
  if (Date.now() - selfDnsCache.at < 60000) return selfDnsCache.value;
  try {
    selfDnsCache = { at: Date.now(), value: ((JSON.parse(await sh(TAILSCALE_EXE, ['status', '--json'])).Self || {}).DNSName || '').replace(/\.$/, '') };
  } catch { selfDnsCache = { at: Date.now(), value: '' } }
  return selfDnsCache.value;
}
function getLanIp() {
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    if (/tailscale|protonvpn|wireguard/i.test(name)) continue;
    const ip = (list || []).find(x => (x.family === 'IPv4' || x.family === 4) && !x.internal && !x.address.startsWith('100.'));
    if (ip) return ip.address;
  }
  return '';
}
// anuncia pra cada FORGE já descoberto na rede quem eu sou -- roda no boot e
// periodicamente (pega PCs instalados depois). Sem isso, um PC sem tela
// nenhuma nunca aparece pra ninguém sem alguém copiar/colar token na mão.
async function announceToPeers() {
  let selfDns = '';
  try { selfDns = (JSON.parse(await sh(TAILSCALE_EXE, ['status', '--json'])).Self || {}).DNSName || '' } catch {}
  selfDns = selfDns.replace(/\.$/, '');
  if (!selfDns) return;
  const peers = await discoverForgePeers();
  await Promise.all(peers.map(async p => {
    const ctrl = new AbortController(), t = setTimeout(() => ctrl.abort(), 2000);
    try {
      await fetch('http://' + p.ip + ':' + PORT + '/api/announce', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: ctrl.signal,
        body: JSON.stringify({ hostname: getDeviceName(), dnsName: selfDns, token: TOKEN, lanIp: getLanIp(), pilot: isDesktopInstalled() }),
      });
    } catch {} finally { clearTimeout(t) }
  }));
}
// --- Notificação push (web push padrão, sem serviço de terceiro) ---
const VAPID_FILE = path.join(__dirname, '.push-vapid.json');
const SUBS_FILE = path.join(__dirname, 'push-subscriptions.json');
let VAPID = null;
if (webpush) {
  VAPID = fs.existsSync(VAPID_FILE) ? JSON.parse(fs.readFileSync(VAPID_FILE, 'utf8')) : null;
  if (!VAPID) { VAPID = webpush.generateVAPIDKeys(); fs.writeFileSync(VAPID_FILE, JSON.stringify(VAPID)); }
  webpush.setVapidDetails('mailto:forge@localhost', VAPID.publicKey, VAPID.privateKey);
}
let SUBS = fs.existsSync(SUBS_FILE) ? JSON.parse(fs.readFileSync(SUBS_FILE, 'utf8')) : [];
const saveSubs = () => fs.writeFileSync(SUBS_FILE, JSON.stringify(SUBS, null, 2));
const lastNotify = {};
async function notify(projectName, body, url) {
  if (!webpush || !SUBS.length) return;
  const now = Date.now();
  if (now - (lastNotify[projectName] || 0) < 20000) return;
  lastNotify[projectName] = now;
  const payload = JSON.stringify({ title: 'Sploit-Forge · ' + projectName.split(':')[0], body, url: url || '/' });
  const dead = [];
  await Promise.all(SUBS.map(s => webpush.sendNotification(s, payload).catch(e => {
    if (e.statusCode === 404 || e.statusCode === 410) dead.push(s);
  })));
  if (dead.length) { SUBS = SUBS.filter(s => !dead.includes(s)); saveSubs(); }
}
const inRoot = p => {
  const r = path.resolve(p);
  return r.startsWith(ROOT + path.sep) || r.startsWith(MIRROR_ROOT + path.sep);
};
const readBody = (req, max = 1e5) => new Promise(r => {
  let b = ''; req.on('data', c => { b += c; if (b.length > max) req.destroy(); });
  req.on('end', () => { try { r(JSON.parse(b || '{}')); } catch { r({}); } });
});
// Claude Code nomeia a pasta de sessao a partir do cwd absoluto, incluindo barras -> hifens.
// "/mnt/c/Users/x/proj" (visto de dentro da WSL) e "C:\Users\x\proj" (visto do Windows) sao o
// MESMO projeto fisico mas geram nomes de pasta diferentes -- sem essa ponte, "claude --continue"
// rodando pela WSL nunca acharia uma conversa que so existe do lado Windows.
function bridgeClaudeProjectDir(dir) {
  try {
    const m = dir.match(/^\/mnt\/([a-zA-Z])(\/.*)$/);
    if (!m) return;
    const winEncoded = m[1].toUpperCase() + '-' + m[2].replace(/\//g, '-');
    const mntEncoded = dir.replace(/\//g, '-');
    const base = path.join(os.homedir(), '.claude', 'projects');
    const winDir = path.join(base, winEncoded), mntDir = path.join(base, mntEncoded);
    if (fs.existsSync(winDir) && !fs.existsSync(mntDir)) fs.symlinkSync(winDir, mntDir);
  } catch {}
}
// --- Tela (Xvfb) e Preview (proxy) ---
const X = { ...CHILD_ENV, DISPLAY: process.env.FORGE_DISPLAY || ':99' };
const sh = (cmd, args, o = {}) => new Promise((done, fail) =>
  execFile(cmd, args, { env: X, timeout: 8000, maxBuffer: 3e7, ...o }, (e, out) => e ? fail(e) : done(out)));
const cookieOk = req => {
  try { const m = (req.headers.cookie || '').match(/(?:^|;\s*)forge=([^;]+)/); return !!m && ok(decodeURIComponent(m[1])); }
  catch { return false; }
};
const previewTarget = req => {
  const m = (req.url || '').match(/^\/p\/(\d{4,5})(\/.*)?$/);
  return m && +m[1] !== PORT && +m[1] < 65536 ? { port: +m[1], rest: m[2] || '/' } : null;
};
const fwd = (req, port) => ({ ...req.headers, host: '127.0.0.1:' + port, cookie: (req.headers.cookie || '').replace(/forge=[^;]*;?\s*/, '') });
function proxy(req, res, t) {
  const up = http.request({ host: '127.0.0.1', port: t.port, path: t.rest, method: req.method, headers: fwd(req, t.port) },
    r => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
  up.on('error', () => { res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('nada rodando na porta ' + t.port); });
  req.pipe(up);
}
function moveToTrash(p) {
  fs.mkdirSync(TRASH, { recursive: true });
  const dest = path.join(TRASH, p.name + '-' + Date.now());
  try { fs.renameSync(p.path, dest); }
  catch { fs.cpSync(p.path, dest, { recursive: true }); fs.rmSync(p.path, { recursive: true, force: true }); }
}

// comparação de tamanho fixo pra qualquer segredo -- usada por ok() abaixo
// e pelo pareamento do bot-relay (RELAY_KEY, token de KNOWN), que agora
// roda numa porta PÚBLICA: um `!==`/`===` normal vaza timing byte a byte,
// pouco explorável mas sem custo nenhum fechar.
const safeEq = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length &&
  crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const ok = t => safeEq(t, TOKEN);
// auth do Portal -- separada de propósito: compara só com PORTAL_TOKEN, nunca
// com FORGE_TOKEN. Comprimento diferente nem chega no timingSafeEqual (que
// lança se os buffers tiverem tamanhos diferentes). Token vazio nunca vale.
const portalOk = t => PORTAL_TOKEN.length > 0 && typeof t === 'string' && t.length === PORTAL_TOKEN.length &&
  crypto.timingSafeEqual(Buffer.from(t), Buffer.from(PORTAL_TOKEN));
// resolve um caminho relativo DENTRO de PORTAL_REAL_ROOT (nunca fora). Usa
// realpath porque o caminho pedido pode ser/atravessar um symlink ou junção
// que aponte pra fora da pasta compartilhada -- comparar só o texto do path
// não pegaria isso. Devolve { rel, real } ou null (não existe/fora).
function portalPath(rel) {
  if (!PORTAL_ON) return null;
  const raw = String(rel || '').replace(/^[/\\]+/, '');
  if (raw.includes('\0')) return null;
  let real;
  try { real = fs.realpathSync(path.resolve(PORTAL_REAL_ROOT, raw)); } catch { return null; }
  if (real !== PORTAL_REAL_ROOT && !real.startsWith(PORTAL_REAL_ROOT + path.sep)) return null;
  return { rel: path.relative(PORTAL_REAL_ROOT, real).split(path.sep).join('/'), real };
}
// resolve onde um arquivo/pasta NOVO deve nascer (upload, nova pasta) -- a
// pasta-mãe precisa existir de verdade dentro da raiz (via portalPath), o
// nome em si é só um componente (sem '/', '\\', nulo, '.' ou '..') colado
// nela -- nunca passa por realpath (o alvo ainda não existe no disco).
function portalNewPath(parentRel, name) {
  if (!PORTAL_ON) return null;
  const n = String(name || '');
  if (!n || n === '.' || n === '..' || /[\\/]|\0/.test(n)) return null;
  const parent = portalPath(parentRel);
  if (!parent) return null;
  let pst; try { pst = fs.statSync(parent.real); } catch { return null; }
  if (!pst.isDirectory()) return null;
  const real = path.join(parent.real, n);
  if (path.dirname(real) !== parent.real) return null;
  return { rel: (parent.rel ? parent.rel + '/' : '') + n, real };
}
const PORTAL_LOG = path.join(__dirname, 'portal-access.log');
function portalLog(req, note) {
  try {
    const ip = req.socket && req.socket.remoteAddress || '?';
    const line = `[${new Date().toISOString()}] ${ip} ${req.method} ${note}\n`;
    fs.appendFile(PORTAL_LOG, line, () => {});
  } catch {}
}

// os.loadavg() sempre devolve zero no Windows (não é um conceito que existe
// lá) -- amostragem por delta nos ticks de os.cpus() funciona igual nos dois
// SOs e é mais precisa que loadavg de qualquer forma.
let lastCpuSample = os.cpus();
function cpuPercent() {
  const now = os.cpus();
  let idle = 0, total = 0;
  now.forEach((c, i) => {
    const prev = lastCpuSample[i] ? lastCpuSample[i].times : c.times;
    const idleDelta = c.times.idle - prev.idle;
    const totalDelta = Object.values(c.times).reduce((a, b) => a + b, 0) - Object.values(prev).reduce((a, b) => a + b, 0);
    idle += idleDelta; total += totalDelta;
  });
  lastCpuSample = now;
  return total > 0 ? Math.max(0, Math.min(100, (1 - idle / total) * 100)) : 0;
}

function projectInfo(p) {
  const { alive, snap, last } = sessions.info(p.name);
  let dirty = null; // arquivos sem commit (aviso antes de apagar)
  try { dirty = execFileSync(GIT, ['-C', p.path, 'status', '--porcelain'], { encoding: 'utf8', env: GIT_ENV, windowsHide: true }).split('\n').filter(Boolean).length; } catch {}
  return { name: p.name, path: p.path, alive, snap, last, dirty, mirror: p.mirror || null };
}

const ICON_GRAD = '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#4f7cff"/><stop offset="1" stop-color="#a855f7"/></linearGradient></defs>';
// ícone "any" (cantos arredondados, como aparece hoje) + "maskable" (sem
// cantos, glifo menor/centrado -- Android/iOS recortam em formatos
// diferentes, sem a versão maskable o ">_" fica cortado em alguns launchers)
const ICON_ANY_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#111827"/>${ICON_GRAD}<text x="32" y="43" font-size="34" font-family="monospace" font-weight="700" fill="url(#g)" text-anchor="middle">&gt;_</text></svg>`;
const ICON_MASKABLE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="#111827"/>${ICON_GRAD}<text x="32" y="39" font-size="22" font-family="monospace" font-weight="700" fill="url(#g)" text-anchor="middle">&gt;_</text></svg>`;
const ICON_ANY = 'data:image/svg+xml,' + encodeURIComponent(ICON_ANY_SVG);
const ICON_MASKABLE = 'data:image/svg+xml,' + encodeURIComponent(ICON_MASKABLE_SVG);
const MANIFEST = JSON.stringify({
  name: 'Sploit-Forge Private Node', short_name: 'Sploit-Forge', start_url: '/', display: 'standalone',
  background_color: '#111827', theme_color: '#111827',
  icons: [
    { src: ICON_ANY, sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
    { src: ICON_MASKABLE, sizes: 'any', type: 'image/svg+xml', purpose: 'maskable' },
  ]
});
// --- app mínimo "Sploit Force" (/hub) ---
// Só a lista de PCs da rede com bolinha de online/offline ao vivo. Todo o
// resto (mexer de verdade no PC) é o MCP do Coordenador (ver
// mcp-coordinator.js): o app fica simples de propósito, quem trabalha é o
// agente (opencode/Claude Code) chamando as tools. Fica em server.js (e não
// em index.html) pra viajar no auto-update sem regenerar assets.ts.
const HUB_HTML = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#05070d"><title>Sploit Force</title><link rel="icon" href="/icon.svg">
<style>
:root{--bg:#05070d;--card:#0b0f1a;--line:#1b2436;--txt:#e6edf7;--dim:#7b8aa3;--blue:#3ef0d8;--purple:#a855f7;--ok:#2dd4a5;--bad:#4b5568}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
body{margin:0;min-height:100vh;background:radial-gradient(1200px 600px at 20% -10%,#101a33 0%,var(--bg) 55%);color:var(--txt);font:15px/1.45 "Segoe UI",Inter,system-ui,sans-serif}
header{display:flex;align-items:center;gap:12px;padding:22px 22px 8px}
h1{margin:0;font-size:19px;letter-spacing:.4px;font-family:ui-monospace,Consolas,monospace;font-weight:700}
h1 b{background:linear-gradient(90deg,var(--blue),var(--purple));-webkit-background-clip:text;background-clip:text;color:transparent}
#sum{margin-left:auto;color:var(--dim);font-size:12.5px;font-family:ui-monospace,Consolas,monospace;white-space:nowrap}
#grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:12px;padding:10px 22px 22px}
.pc{position:relative;display:flex;gap:12px;align-items:center;padding:14px 16px;background:linear-gradient(180deg,#0c1220,#0a0e19);border:1px solid var(--line);border-radius:14px;cursor:pointer;transition:border-color .15s,transform .15s}
.pc:hover{border-color:#2b3b5c;transform:translateY(-1px)}
.pc.off{opacity:.55;cursor:default}
.dot{width:9px;height:9px;border-radius:50%;background:var(--bad);flex:0 0 auto}
.pc.on .dot{background:var(--ok);box-shadow:0 0 10px var(--ok)}
.name{font-weight:600;font-size:15px}
.tag{margin-left:6px;font:10px/1 ui-monospace,Consolas,monospace;color:var(--blue);border:1px solid #17324a;border-radius:5px;padding:2px 5px;vertical-align:2px}
.sub{color:var(--dim);font:11.5px/1.3 ui-monospace,Consolas,monospace;word-break:break-all}
.here{margin-left:auto;color:var(--blue);font:11px/1 ui-monospace,monospace;border:1px solid #17324a;border-radius:6px;padding:3px 6px;white-space:nowrap}
.off .here{color:var(--dim);border-color:var(--line)}
#hint{padding:0 22px 26px;color:var(--dim);font-size:12.5px}
#hint code{color:#b9c6da}
#tk{display:none;margin:30px 22px;padding:18px;background:var(--card);border:1px solid var(--line);border-radius:12px;max-width:520px}
#tk input{width:100%;margin-top:10px;padding:10px 12px;background:#070b13;border:1px solid var(--line);border-radius:8px;color:var(--txt);font:13px ui-monospace,monospace}
#tk button{margin-top:10px;padding:9px 14px;border:0;border-radius:8px;background:linear-gradient(90deg,var(--blue),var(--purple));color:#04121a;font-weight:700;cursor:pointer}
</style></head><body>
<header><h1>Sploit <b>Force</b></h1><span id="sum">…</span></header>
<div id="tk"><div>Cole o token deste PC pra ver a rede:</div><input id="tkin" placeholder="FORGE_TOKEN" autocomplete="off"><button id="tkok">Entrar</button></div>
<div id="grid"></div>
<div id="hint">Clique num PC pra abrir. PCs com <b>piloto</b> abrem o app inteiro (terminal, chat, projetos); os outros são bots e só respondem comandos. O resto é pelo agente: <code>list_devices</code>, <code>run_command</code>, <code>read_file</code>… (MCP do Coordenador).</div>
<script>
var $=function(s){return document.querySelector(s)};
(function(){var m=location.hash.match(/t=([^&]+)/);if(m){localStorage.forge_token=decodeURIComponent(m[1]);history.replaceState(null,'',location.pathname+location.search)}})();
function tok(){return localStorage.forge_token||''}
function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}
function api(p){return fetch(p,{headers:{Authorization:'Bearer '+tok()}}).then(function(r){if(r.status===401)throw new Error('token');return r.json()})}
function showToken(){document.getElementById('tk').style.display='block';document.getElementById('grid').innerHTML='';document.getElementById('sum').textContent='sem token'}
function openPc(d){location.href='https://'+d.dnsName+'/#t='+encodeURIComponent(d.token)}
function render(list){
  // pilotos (PCs com app de verdade) primeiro -- é neles que a pessoa
  // consegue trabalhar; bot de loja só responde comando via agente.
  list=list.slice().sort(function(a,b){return (b.pilot?1:0)-(a.pilot?1:0)});
  var on=0;
  var html=list.map(function(d){
    if(d.online)on++;
    var cls='pc '+(d.online?'on':'off');
    if(d.self)cls+=' me';
    return '<div class="'+cls+'" data-i="'+list.indexOf(d)+'">'+
      '<span class="dot"></span>'+
      '<div><div class="name">'+esc(d.hostname||d.dnsName||'?')+(d.pilot?'<span class="tag">piloto</span>':'')+'</div>'+
      '<div class="sub">'+esc(d.dnsName||'sem endereço Tailscale')+(d.online&&d.ms!=null?' · '+d.ms+'ms':'')+'</div></div>'+
      '<span class="here">'+(d.self?'esta máquina':(d.online?'abrir':'offline'))+'</span></div>';
  }).join('');
  document.getElementById('grid').innerHTML=html||'<div class="sub">nenhum PC conhecido ainda</div>';
  document.getElementById('sum').textContent=on+' online / '+list.length;
  Array.prototype.forEach.call(document.querySelectorAll('.pc'),function(el){
    el.onclick=function(){var d=list[+el.dataset.i];if(d&&d.dnsName&&!d.self)openPc(d)};
  });
}
var loaded=false;
function load(){
  if(!tok())return showToken();
  api('/api/mesh').then(function(list){loaded=true;render(list)}).catch(function(e){
    if(e.message==='token')return showToken();
    document.getElementById('sum').textContent='erro de rede';
  });
}
document.getElementById('tkok').onclick=function(){
  var v=document.getElementById('tkin').value.trim();
  if(v.length<24){alert('token inválido');return}
  localStorage.forge_token=v;document.getElementById('tk').style.display='none';load();
};
load();setInterval(load,8000);
</script></body></html>`;

// --- Portal de Arquivos público (/portal/<token>/) ---
// Compartilha UMA pasta real do disco com gente de fora da malha, só pelo
// link (token na URL). Fica embutido em server.js pelo MESMO motivo do
// HUB_HTML: viaja sozinho no auto-update normal, inclusive em bot headless
// (UPDATE_FILES já inclui server.js), sem passar por index.html/assets.ts.
// Nenhuma ligação com as rotas /api/* administrativas -- auth própria.
const PORTAL_HTML = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#0b1220"><title>Portal de Arquivos</title>
<style>
:root{--bg:#0b1220;--card:#121a2b;--line:#22304a;--tx:#e6edf7;--dim:#8ba0bd;--accent:#38bdf8;--gold:#fbbf24}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
body{margin:0;min-height:100vh;background:linear-gradient(180deg,#0b1220,#070c15 60%);color:var(--tx);font:15px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
header{position:sticky;top:0;z-index:5;background:#0b1220e8;backdrop-filter:blur(10px);border-bottom:1px solid var(--line);padding:14px 16px}
.hd{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
h1{margin:0;font-size:17px;font-weight:700;letter-spacing:.2px}
h1 span{color:var(--accent)}
.actions{margin-left:auto;display:flex;gap:8px;flex-wrap:wrap}
.btn{display:inline-flex;align-items:center;gap:6px;padding:8px 12px;border-radius:10px;border:1px solid var(--line);background:var(--card);color:var(--tx);font:13px system-ui,sans-serif;cursor:pointer;text-decoration:none}
.btn:hover{border-color:#35507a}
.btn.pri{background:var(--accent);border-color:var(--accent);color:#062235;font-weight:700}
.crumbs{display:flex;flex-wrap:wrap;align-items:center;gap:4px;margin-top:10px;font-size:13px;color:var(--dim)}
.crumbs a{color:var(--accent);text-decoration:none;cursor:pointer;padding:2px 5px;border-radius:6px;word-break:break-all}
.crumbs a:hover{background:#152238}
.crumbs .sep{color:#3c5070}
.search{margin-top:10px}
.search input{width:100%;padding:10px 12px;border-radius:10px;border:1px solid var(--line);background:#0a111e;color:var(--tx);font-size:14px;outline:none}
.search input:focus{border-color:var(--accent)}
main{padding:12px 16px 40px;max-width:920px;margin:0 auto}
#list{display:flex;flex-direction:column;gap:6px}
.row{display:flex;align-items:center;gap:12px;padding:11px 13px;background:var(--card);border:1px solid var(--line);border-radius:11px;cursor:pointer;transition:border-color .12s,background .12s}
.row:hover{border-color:#35507a;background:#152238}
.ico{width:32px;height:32px;flex:0 0 auto;display:grid;place-items:center;border-radius:8px;background:#0a111e;color:#7dd3fc}
.ico.dir{color:var(--gold)}
.meta{min-width:0;flex:1}
.nm{font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.sz{font-size:11.5px;color:var(--dim);font-family:ui-monospace,Consolas,monospace}
.dl{flex:0 0 auto;color:var(--dim);padding:4px 6px;border-radius:8px;display:grid;place-items:center}
.dl:hover{color:var(--accent);background:#0a111e}
.trash{flex:0 0 auto;color:var(--dim);padding:6px;border-radius:8px;display:grid;place-items:center}
.trash:hover{color:#f87171;background:#0a111e}
#empty,#err{padding:40px 10px;text-align:center;color:var(--dim)}
#err{color:#f87171}
.foot{margin-top:18px;text-align:center;color:#54688a;font-size:11.5px}
.hidden{display:none!important}
.ovl{position:fixed;inset:0;background:#05080fcc;display:flex;align-items:center;justify-content:center;padding:16px;z-index:20}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px;max-width:320px;width:100%}
.card p{margin:0 0 14px;font-size:14px;word-break:break-word}
.card input{width:100%;padding:9px 10px;border-radius:8px;border:1px solid var(--line);background:#0a111e;color:var(--tx);font-size:14px;outline:none;margin-bottom:14px}
.card input:focus{border-color:var(--accent)}
.card .row2{display:flex;gap:8px;justify-content:flex-end}
.btn.danger{background:#ef4444;border-color:#ef4444;color:#fff;font-weight:700}
@media(max-width:520px){h1{font-size:15px}.btn{padding:7px 10px}main{padding:10px 10px 34px}header{padding:12px 10px}}
</style></head><body>
<header>
 <div class="hd"><h1>Portal <span>de Arquivos</span></h1>
  <div class="actions">
   <button id="mkdir" class="btn" type="button">+ Pasta</button>
   <button id="up" class="btn" type="button">Enviar</button>
   <input id="upf" type="file" multiple style="display:none">
   <a id="dlfolder" class="btn pri" href="#">Baixar pasta</a>
   <button id="copy" class="btn" type="button">Copiar link</button>
  </div>
 </div>
 <div id="crumbs" class="crumbs"></div>
 <div class="search"><input id="q" placeholder="filtrar nesta pasta..." autocomplete="off"></div>
</header>
<main>
 <div id="list"></div>
 <div id="empty" class="hidden">pasta vazia</div>
 <div id="err" class="hidden"></div>
 <div class="foot">Compartilhado por link. Quem tem este link só enxerga esta pasta.</div>
</main>
<div id="ovl" class="ovl hidden"><div class="card" id="ovlcard"></div></div>
<script>
(function(){
 var parts=location.pathname.split('/').filter(Boolean);
 var seg=parts[1]||'';
 var base='/portal/'+seg+'/';
 var cur='', data=[];
 var $=function(s){return document.querySelector(s)};
 var ICO_DIR='<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';
 var ICO_FILE='<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>';
 var ICO_DL='<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 21h14"/></svg>';
 var ICO_NEXT='<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8"><path d="m9 6 6 6-6 6"/></svg>';
 var ICO_TRASH='<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M4 7h16M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2m-8 0 1 13a1 1 0 0 0 1 1h6a1 1 0 0 0 1-1l1-13"/></svg>';
 function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}
 function fmt(n){if(n==null||!n)return '';var u=['B','KB','MB','GB','TB'];var i=0;while(n>=1024&&i<u.length-1){n/=1024;i++}return (i?n.toFixed(n<10?1:0):n)+' '+u[i]}
 function dt(t){if(!t)return '';try{return new Date(t).toLocaleString('pt-BR',{dateStyle:'short',timeStyle:'short'})}catch(e){return new Date(t).toLocaleString('pt-BR')}}
 function join(a,b){return a?a+'/'+b:b}
 function pathOf(rel){return '/portal/'+seg+'/?path='+encodeURIComponent(rel)}
 function renderCrumbs(){
   var bits=cur?cur.split('/'):[];
   var h='<a data-p="">raiz</a>', acc='';
   bits.forEach(function(b){acc=join(acc,b);h+='<span class="sep">/</span><a data-p="'+esc(acc)+'">'+esc(b)+'</a>'});
   var c=$('#crumbs');c.innerHTML=h;
   Array.prototype.forEach.call(c.querySelectorAll('a'),function(a){a.onclick=function(){go(a.getAttribute('data-p'))}});
 }
 function render(){
   renderCrumbs();
   var q=($('#q').value||'').toLowerCase();
   var rows=data.filter(function(e){return !q||e.name.toLowerCase().indexOf(q)>=0});
   $('#list').innerHTML=rows.map(function(e){
     var rel=join(cur,e.name);
     var url=base+'download?path='+encodeURIComponent(rel);
     return '<div class="row" data-rel="'+esc(rel)+'" data-dir="'+(e.dir?1:0)+'" data-url="'+esc(url)+'">'+
       '<div class="ico'+(e.dir?' dir':'')+'">'+(e.dir?ICO_DIR:ICO_FILE)+'</div>'+
       '<div class="meta"><div class="nm">'+esc(e.name)+'</div><div class="sz">'+(e.dir?'pasta':fmt(e.size))+(e.modified?' &middot; '+esc(dt(e.modified)):'')+'</div></div>'+
       (e.dir?'':'<span class="trash" data-del="'+esc(rel)+'" data-nm="'+esc(e.name)+'" title="apagar">'+ICO_TRASH+'</span>')+
       '<span class="dl">'+(e.dir?ICO_NEXT:ICO_DL)+'</span></div>';
   }).join('');
   $('#empty').classList.toggle('hidden',rows.length>0);
   Array.prototype.forEach.call(document.querySelectorAll('.row'),function(el){
     el.onclick=function(ev){
       if(el.getAttribute('data-dir')==='1'){ev.preventDefault();go(el.getAttribute('data-rel'))}
       else location.href=el.getAttribute('data-url');
     };
   });
   Array.prototype.forEach.call(document.querySelectorAll('.trash'),function(el){
     el.onclick=function(ev){
       ev.preventDefault();ev.stopPropagation();
       confirmDelete(el.getAttribute('data-del'),el.getAttribute('data-nm'));
     };
   });
 }
 function showOvl(html){$('#ovlcard').innerHTML=html;$('#ovl').classList.remove('hidden')}
 function hideOvl(){$('#ovl').classList.add('hidden');$('#ovlcard').innerHTML=''}
 function showErr(msg){$('#err').textContent=msg;$('#err').classList.remove('hidden')}
 function confirmDelete(rel,name){
   showOvl('<p>Apagar "'+esc(name)+'"? Essa ação não pode ser desfeita.</p>'+
     '<div class="row2"><button class="btn" id="delno" type="button">Cancelar</button>'+
     '<button class="btn danger" id="delyes" type="button">Apagar</button></div>');
   $('#delno').onclick=hideOvl;
   $('#delyes').onclick=function(){
     hideOvl();
     fetch(base+'delete?path='+encodeURIComponent(rel),{method:'DELETE'}).then(function(r){return r.json()}).then(function(j){
       if(j&&j.error)throw new Error(j.error);
       load();
     }).catch(function(e){showErr('Não foi possível apagar: '+(e.message||e))});
   };
 }
 $('#mkdir').onclick=function(){
   showOvl('<p>Nome da pasta nova:</p><input id="mkname" autocomplete="off">'+
     '<div class="row2"><button class="btn" id="mkno" type="button">Cancelar</button>'+
     '<button class="btn pri" id="mkyes" type="button">Criar</button></div>');
   $('#mkname').focus();
   $('#mkno').onclick=hideOvl;
   $('#mkyes').onclick=function(){
     var name=($('#mkname').value||'').trim();
     if(!name)return;
     hideOvl();
     fetch(base+'mkdir?path='+encodeURIComponent(cur)+'&name='+encodeURIComponent(name),{method:'POST'}).then(function(r){return r.json()}).then(function(j){
       if(j&&j.error)throw new Error(j.error);
       load();
     }).catch(function(e){showErr('Não foi possível criar a pasta: '+(e.message||e))});
   };
 };
 $('#up').onclick=function(){$('#upf').click()};
 $('#upf').onchange=function(){
   var files=Array.prototype.slice.call($('#upf').files||[]);
   if(!files.length)return;
   Promise.all(files.map(function(f){
     return fetch(base+'upload?path='+encodeURIComponent(cur)+'&name='+encodeURIComponent(f.name),{method:'POST',body:f})
       .then(function(r){return r.json()}).then(function(j){if(j&&j.error)throw new Error(f.name+': '+j.error)});
   })).then(load).catch(function(e){showErr('Falha no envio: '+(e.message||e));load()});
   $('#upf').value='';
 };
 function go(rel){
   cur=rel||'';
   $('#q').value='';
   try{history.replaceState(null,'',pathOf(cur))}catch(e){}
   load();
 }
 function load(){
   $('#err').classList.add('hidden');
   fetch(base+'list?path='+encodeURIComponent(cur)).then(function(r){
     if(!r.ok)throw new Error('status '+r.status);
     return r.json();
   }).then(function(j){
     if(j.error)throw new Error(j.error);
     data=j.entries||[];
     cur=j.path||'';
     $('#dlfolder').href=base+'download?path='+encodeURIComponent(cur);
     render();
   }).catch(function(){
     data=[];render();
     $('#err').textContent='Não foi possível abrir esta pasta.';
     $('#err').classList.remove('hidden');
   });
 }
 $('#q').oninput=render;
 $('#copy').onclick=function(){
   var url=location.origin+location.pathname+(cur?'?path='+encodeURIComponent(cur):'');
   function done(){var b=$('#copy'),o=b.textContent;b.textContent='Copiado!';setTimeout(function(){b.textContent=o},1400)}
   if(navigator.clipboard&&navigator.clipboard.writeText)navigator.clipboard.writeText(url).then(done,done);
   else window.prompt('Copie o link:',url);
 };
 var initial='';
 try{initial=new URLSearchParams(location.search).get('path')||''}catch(e){}
 cur=initial;
 load();
})();
</script></body></html>`;

const BAR_HTML = `<!doctype html><html lang="pt-br"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sploit Forge</title>
<style>
:root{--bg:#080b14;--card:#111827;--line:#1c2840;--tx:#e6edf7;--mu:#9fb3cd;--blue:#7dd3fc}
*{box-sizing:border-box}
html,body{margin:0;background:var(--bg);color:var(--tx);font:12px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
#bar{position:fixed;inset:0 0 auto 0;z-index:2;display:flex;align-items:flex-start;gap:8px;padding:8px 12px;background:#080b14f5;border-bottom:1px solid var(--line);overflow-x:auto;scrollbar-width:none}
#bar::-webkit-scrollbar{display:none}
.pc{flex:none;min-width:120px;max-width:320px;padding:6px 10px;background:var(--card);border:1px solid var(--line);border-radius:8px}
.pc .n{color:var(--blue);font-weight:700;font-size:12px;margin-bottom:4px}
.pc .p{color:var(--mu);font-size:11px;line-height:1.5;white-space:normal;word-break:break-word}
.pc .p:before{content:'└ ';color:#455b78}
#tk{margin:60px 16px;padding:14px;background:var(--card);border:1px solid var(--line);border-radius:8px;max-width:420px}
#tk input{width:100%;margin:8px 0;padding:8px;background:#070b13;border:1px solid var(--line);border-radius:6px;color:var(--tx);font:12px ui-monospace,monospace}
#tk button{padding:7px 12px;border:0;border-radius:6px;background:var(--blue);font-weight:700;cursor:pointer}
</style></head><body>
<div id="bar"></div>
<div id="tk" hidden><div>Cole o token deste PC:</div><input id="tkin" autocomplete="off"><button id="tkok">Entrar</button></div>
<script>
var $=function(s){return document.querySelector(s)};
(function(){var m=location.hash.match(/t=([^&]+)/);if(m){localStorage.forge_token=decodeURIComponent(m[1]);history.replaceState(null,'',location.pathname)}})();
function tok(){return localStorage.forge_token||''}
function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}
function api(p){return fetch(p,{headers:{Authorization:'Bearer '+tok()}}).then(function(r){if(r.status===401)throw new Error('token');return r.json()})}
function render(pcs,projects){
  $('#bar').innerHTML=pcs.map(function(pc){
    var list=projects.filter(function(x){return pc.self?x.machine==='local':(x.machine===pc.dnsName||x.machine===pc.hostname)});
    return '<div class="pc"><div class="n">'+esc(pc.hostname||pc.dnsName||'?')+'</div>'+
      (list.length?list.map(function(x){return '<div class="p">'+esc(x.alias||x.name)+'</div>'}).join(''):'<div class="p" style="color:#455b78">sem projetos</div>')+'</div>';
  }).join('');
}
function load(){
  if(!tok()){$('#tk').hidden=false;return}
  $('#tk').hidden=true;
  Promise.all([api('/api/stats'),api('/api/known-devices'),api('/api/all-projects')]).then(function(r){
    render([{hostname:r[0].host,dnsName:'local',self:true}].concat(r[1].filter(function(d){return d.token})),r[2]);
  }).catch(function(e){if(e.message==='token'){$('#tk').hidden=false}});
}
$('#tkok').onclick=function(){var v=$('#tkin').value.trim();if(v.length<24){alert('token inválido');return}localStorage.forge_token=v;load()};
load();setInterval(load,8000);
</script></body></html>`;

const SW = `const C='forge-v1';self.addEventListener('install',e=>e.waitUntil(caches.open(C).then(c=>c.add('/'))));
self.addEventListener('fetch',e=>{const u=new URL(e.request.url);if(e.request.method!=='GET'||u.pathname.startsWith('/api'))return;
e.respondWith(fetch(e.request).then(r=>{const k=r.clone();caches.open(C).then(c=>c.put(e.request,k));return r}).catch(()=>caches.match(e.request)))});
self.addEventListener('push',e=>{let d={};try{d=e.data.json()}catch{}
e.waitUntil(self.registration.showNotification(d.title||'Sploit-Forge',{body:d.body||'',tag:'forge',data:{url:d.url||'/'}}))});
self.addEventListener('notificationclick',e=>{e.notification.close();const url=(e.notification.data&&e.notification.data.url)||'/';
e.waitUntil(clients.matchAll({type:'window'}).then(cs=>{const c=cs.find(x=>x.url.includes(location.origin));if(c){c.navigate(url);return c.focus()}return clients.openWindow(url)}))});`;

// --- copia no Servidor: espelho de projetos (clone canonico sempre ligado) ---
// O app de qualquer PC manda o projeto pro Servidor (gateway sempre ligado):
// repo git com remote em dia => o Servidor clona/atualiza direto do GitHub;
// commits locais ainda nao enviados => git bundle sem publicar nada;
// pasta sem git => zip do codigo (sem node_modules/venv/.env). O clone
// fica registrado no projects.json do Servidor e disponivel pra qualquer
// agente mesmo com o PC de origem desligado.
const MIRROR_ROOT = path.resolve(process.env.FORGE_MIRROR_ROOT || path.join(__dirname, 'projects'));
const MIRROR_MAX_BYTES = 300 * 1024 * 1024;
const MIRROR_ZIP_EXCLUDES = ['node_modules', '.git', '.venv', 'venv', 'venv_*', '__pycache__', '.env', '.env.*', '*.env', '.mcp.json', 'opencode.json', '.DS_Store', 'Thumbs.db', '*.log'];
const httpErr = (status, message) => Object.assign(new Error(message), { status });
const validMirrorName = s => /^[\w-]{1,40}$/.test(s);
const validBranch = s => /^[\w.\/-]{1,80}$/.test(s) && !s.startsWith('-') && !s.includes('..');
const normGitUrl = u => String(u || '').trim().replace(/\/+$/, '').replace(/\.git$/i, '').toLowerCase();
function runGit(args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(GIT, args, { env: GIT_ENV, timeout: opts.timeout || 120000, maxBuffer: 16 * 1024 * 1024, windowsHide: true, ...opts }, (err, stdout, stderr) => {
      if (err) {
        const msg = String(stderr || stdout || err.message || err).trim().slice(0, 600);
        return reject(Object.assign(new Error(msg || 'git falhou'), { code: err.code, stdout, stderr }));
      }
      resolve(String(stdout || '').trim());
    });
  });
}
async function isGitRepo(dir) {
  if (!fs.existsSync(path.join(dir, '.git'))) return false;
  try { return (await runGit(['-C', dir, 'rev-parse', '--is-inside-work-tree'])) === 'true'; } catch { return false; }
}
async function gitRepoState(dir) {
  try {
    if ((await runGit(['-C', dir, 'rev-parse', '--is-inside-work-tree'])) !== 'true') return { git: false };
  } catch { return { git: false }; }
  const branch = await runGit(['-C', dir, 'symbolic-ref', '--short', 'HEAD']).catch(() => '');
  const commit = await runGit(['-C', dir, 'rev-parse', 'HEAD']).catch(() => '');
  let remote = ''; try { remote = await runGit(['-C', dir, 'remote', 'get-url', 'origin']); } catch {}
  const dirtyTxt = await runGit(['-C', dir, 'status', '--porcelain', '--untracked-files=no']).catch(() => '');
  const dirty = dirtyTxt ? dirtyTxt.split(/\r?\n/).filter(Boolean).length : 0;
  let ahead = 0;
  if (branch) {
    try { ahead = parseInt(await runGit(['-C', dir, 'rev-list', '--count', '@{u}..HEAD']), 10) || 0; }
    catch { try { ahead = parseInt(await runGit(['-C', dir, 'rev-list', '--count', 'HEAD', '--not', '--remotes']), 10) || 0; } catch {} }
  }
  return { git: true, branch, commit, remote, dirty, ahead };
}
function mirrorHomeDevice() {
  const want = String(process.env.FORGE_MIRROR_DEVICE || 'Servidor').trim();
  const selfNames = [getDeviceName(), os.hostname()];
  const dev = KNOWN.find(k => k.hostname === want || k.dnsName === want);
  if (selfNames.includes(want) || (dev && selfNames.includes(dev.hostname))) return { dev: dev || { hostname: want }, isSelf: true };
  if (!dev) return { error: `dispositivo "${want}" não está na lista de conhecidos` };
  return { dev, isSelf: false };
}
async function mirrorHomeBase(dev) {
  const cands = [];
  if (dev.lanIp) cands.push(`http://${dev.lanIp}:${PORT}`);
  if (dev.dnsName && !dev.relay) cands.push(`https://${dev.dnsName}`);
  for (const base of cands) {
    try {
      const r = await fetch(base + '/health', { signal: AbortSignal.timeout(base.startsWith('http:') ? 1500 : 3000) });
      if (r.ok) return base;
    } catch {}
  }
  return '';
}
async function mirrorRequestJson(baseUrl, token, endpoint, payload, timeoutMs = 300000) {
  let res;
  try {
    res = await fetch(baseUrl + endpoint, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) { throw new Error('não consegui falar com o Servidor: ' + String(e.message || e).slice(0, 200)); }
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j.error || ('Servidor respondeu ' + res.status));
  return j;
}
function uploadMirrorFile(baseUrl, token, params, filePath) {
  return new Promise((resolve, reject) => {
    const u = new URL('/api/mirror/import?' + new URLSearchParams(params).toString(), baseUrl);
    const mod = u.protocol === 'https:' ? require('https') : http;
    let stat; try { stat = fs.statSync(filePath); } catch (e) { return reject(e); }
    if (stat.size > MIRROR_MAX_BYTES) return reject(new Error(`pacote do espelho grande demais (${Math.round(stat.size / 1048576)} MB; limite ${Math.round(MIRROR_MAX_BYTES / 1048576)} MB)`));
    const rq = mod.request(u, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/octet-stream', 'Content-Length': stat.size },
      timeout: 300000,
    }, (rs) => {
      let data = ''; rs.setEncoding('utf8'); rs.on('data', c => data += c);
      rs.on('end', () => {
        let j; try { j = JSON.parse(data || '{}'); } catch { return reject(new Error('resposta inválida do Servidor (' + rs.statusCode + ')')); }
        if (rs.statusCode < 200 || rs.statusCode >= 300) return reject(new Error(j.error || ('Servidor respondeu ' + rs.statusCode)));
        resolve(j);
      });
    });
    rq.on('timeout', () => rq.destroy(new Error('tempo esgotado enviando o pacote pro Servidor')));
    rq.on('error', reject);
    fs.createReadStream(filePath).pipe(rq);
  });
}
function receiveMirrorFile(req, dest, maxBytes) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const out = fs.createWriteStream(dest);
    let bytes = 0, failed = false;
    const fail = (status, msg) => {
      if (failed) return; failed = true;
      try { req.unpipe(out); } catch {}
      try { out.destroy(); } catch {}
      try { req.destroy(); } catch {}
      fs.rm(dest, { force: true }, () => reject(httpErr(status, msg)));
    };
    req.on('data', c => { bytes += c.length; if (bytes > maxBytes) fail(413, 'pacote do espelho grande demais'); });
    req.on('aborted', () => fail(400, 'envio interrompido'));
    req.on('error', e => fail(400, 'erro no envio: ' + e.message));
    out.on('error', e => fail(500, 'erro ao gravar pacote: ' + e.message));
    out.on('finish', () => { if (!failed) resolve(bytes); });
    req.pipe(out);
  });
}
function registerMirrorProject(name, dir, meta) {
  const existing = PROJECTS.find(x => x.name === name);
  if (existing && path.resolve(existing.path) !== path.resolve(dir)) {
    throw httpErr(409, `já existe um projeto "${name}" no Servidor em outro caminho: ${existing.path}`);
  }
  let p = existing;
  if (!p) {
    p = { name, path: dir, mirrored: true };
    PROJECTS.push(p);
  }
  p.mirror = { ...(p.mirror || {}), ...(meta || {}), updatedAt: Date.now() };
  save();
  return p;
}
function rememberMirror(name, out) {
  if (!out || !out.ok || out.skipped) return;
  const p = PROJECTS.find(x => x.name === name);
  if (!p) return;
  p.mirror = { machine: out.machine || 'Servidor', path: out.path || '', branch: out.branch || '', commit: out.commit || '', updatedAt: Date.now() };
  save();
}
function mirrorCheckExistingName(name, dir) {
  const existing = PROJECTS.find(x => x.name === name);
  if (existing && path.resolve(existing.path) !== path.resolve(dir)) {
    throw httpErr(409, `nome "${name}" já registrado no Servidor em outro caminho: ${existing.path}`);
  }
}
function gitDirtyCount(dir) {
  return runGit(['-C', dir, 'status', '--porcelain', '--untracked-files=no']).then(t => t ? t.split(/\r?\n/).filter(Boolean).length : 0).catch(() => 0);
}
async function mirrorImportRemote(b) {
  const name = String(b.name || '').trim();
  const git = String(b.git || '').trim();
  const branch = String(b.branch || '').trim();
  if (!validMirrorName(name)) throw httpErr(400, 'nome inválido');
  if (!/^(https:\/\/|git@)[\w@.:\/~-]+$/.test(git)) throw httpErr(400, 'url git inválida');
  if (branch && !validBranch(branch)) throw httpErr(400, 'branch inválido');
  const dir = path.join(MIRROR_ROOT, name);
  mirrorCheckExistingName(name, dir);
  const repoOk = fs.existsSync(dir) && await isGitRepo(dir);
  if (fs.existsSync(dir) && !repoOk) {
    if (fs.readdirSync(dir).length) throw httpErr(409, `já existe uma pasta não-git em ${dir} no Servidor`);
    fs.rmdirSync(dir);
  }
  let action;
  if (repoOk) {
    let curRemote = ''; try { curRemote = await runGit(['-C', dir, 'remote', 'get-url', 'origin']); } catch {}
    if (!curRemote) await runGit(['-C', dir, 'remote', 'add', 'origin', git]);
    else if (normGitUrl(curRemote) !== normGitUrl(git)) throw httpErr(409, `o clone no Servidor usa outra origem: ${curRemote}`);
    const dirty = await gitDirtyCount(dir);
    if (dirty) throw httpErr(409, `o clone no Servidor tem ${dirty} arquivo(s) modificado(s) sem commit`);
    await runGit(['-C', dir, 'fetch', 'origin', '--prune'], { timeout: 180000 });
    const curBranch = await runGit(['-C', dir, 'symbolic-ref', '--short', 'HEAD']).catch(() => '');
    const wantBranch = branch || curBranch;
    if (!wantBranch || !validBranch(wantBranch)) throw httpErr(409, 'não consegui descobrir a branch do clone no Servidor');
    if (curBranch && wantBranch !== curBranch) throw httpErr(409, `o clone no Servidor está na branch "${curBranch}", não "${wantBranch}"`);
    try { await runGit(['-C', dir, 'rev-parse', '--verify', 'refs/remotes/origin/' + wantBranch]); }
    catch { throw httpErr(404, `o remote não tem a branch "${wantBranch}"`); }
    try { await runGit(['-C', dir, 'merge', '--ff-only', 'origin/' + wantBranch]); }
    catch (e) { throw httpErr(409, 'não dá para avançar o clone no Servidor (histórico divergiu): ' + e.message.slice(0, 300)); }
    action = 'updated';
  } else {
    try { await runGit(['clone', ...(branch ? ['--branch', branch] : []), '--', git, dir], { timeout: 300000 }); }
    catch (e) { throw httpErr(502, 'git clone falhou no Servidor: ' + e.message.slice(0, 400)); }
    action = 'cloned';
  }
  const commit = await runGit(['-C', dir, 'rev-parse', 'HEAD']);
  const finalBranch = await runGit(['-C', dir, 'symbolic-ref', '--short', 'HEAD']).catch(() => branch || '');
  registerMirrorProject(name, dir, { commit, branch: finalBranch, git });
  return { ok: true, name, path: dir, branch: finalBranch, commit, git: true, action };
}
async function mirrorImportBundle(name, branch, gitUrl, bundlePath) {
  if (!validMirrorName(name)) throw httpErr(400, 'nome inválido');
  if (branch && !validBranch(branch)) throw httpErr(400, 'branch inválido');
  if (gitUrl && !/^(https:\/\/|git@)[\w@.:\/~-]+$/.test(gitUrl)) throw httpErr(400, 'url git inválida');
  const dir = path.join(MIRROR_ROOT, name);
  mirrorCheckExistingName(name, dir);
  const repoOk = fs.existsSync(dir) && await isGitRepo(dir);
  if (fs.existsSync(dir) && !repoOk) {
    if (fs.readdirSync(dir).length) throw httpErr(409, `já existe uma pasta não-git em ${dir} no Servidor`);
    fs.rmdirSync(dir);
  }
  let action;
  if (!repoOk) {
    try { await runGit(['clone', ...(branch ? ['--branch', branch] : []), '--', bundlePath, dir], { timeout: 300000 }); }
    catch (e) { throw httpErr(400, 'bundle inválido ou incompatível: ' + e.message.slice(0, 400)); }
    // o clone direto do bundle aponta origin pro arquivo temporario; troca
    // pelo remote de verdade (ou tira o origin se o projeto ainda nao tem um)
    if (gitUrl) await runGit(['-C', dir, 'remote', 'set-url', 'origin', gitUrl]);
    else await runGit(['-C', dir, 'remote', 'remove', 'origin']).catch(() => {});
    action = 'cloned-bundle';
  } else {
    const dirty = await gitDirtyCount(dir);
    if (dirty) throw httpErr(409, `o clone no Servidor tem ${dirty} arquivo(s) modificado(s) sem commit`);
    const curBranch = await runGit(['-C', dir, 'symbolic-ref', '--short', 'HEAD']).catch(() => '');
    const wantBranch = branch || curBranch;
    if (!wantBranch || !validBranch(wantBranch)) throw httpErr(409, 'branch do bundle não informada');
    if (curBranch && wantBranch !== curBranch) throw httpErr(409, `o clone no Servidor está na branch "${curBranch}", não "${wantBranch}"`);
    const incoming = 'refs/forge/incoming/' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
    try {
      try { await runGit(['-C', dir, 'fetch', bundlePath, `refs/heads/${wantBranch}:${incoming}`], { timeout: 180000 }); }
      catch (e) { throw httpErr(400, 'bundle não tem a branch esperada: ' + e.message.slice(0, 300)); }
      let already = false;
      try { await runGit(['-C', dir, 'merge-base', '--is-ancestor', incoming, 'HEAD']); already = true; } catch {}
      if (already) action = 'up-to-date';
      else {
        try { await runGit(['-C', dir, 'merge', '--ff-only', incoming]); }
        catch (e) { throw httpErr(409, 'não dá para avançar o clone no Servidor (histórico divergiu): ' + e.message.slice(0, 300)); }
        action = 'fast-forwarded';
      }
    } finally { await runGit(['-C', dir, 'update-ref', '-d', incoming]).catch(() => {}); }
    if (gitUrl) {
      let curRemote = ''; try { curRemote = await runGit(['-C', dir, 'remote', 'get-url', 'origin']); } catch {}
      if (!curRemote) await runGit(['-C', dir, 'remote', 'add', 'origin', gitUrl]);
    }
  }
  const commit = await runGit(['-C', dir, 'rev-parse', 'HEAD']);
  const finalBranch = await runGit(['-C', dir, 'symbolic-ref', '--short', 'HEAD']).catch(() => branch || '');
  registerMirrorProject(name, dir, { commit, branch: finalBranch, git: gitUrl || '' });
  return { ok: true, name, path: dir, branch: finalBranch, commit, git: !!gitUrl, action };
}
async function mirrorImportZip(name, zipPath) {
  if (!validMirrorName(name)) throw httpErr(400, 'nome inválido');
  const dir = path.join(MIRROR_ROOT, name);
  mirrorCheckExistingName(name, dir);
  if (fs.existsSync(dir) && fs.readdirSync(dir).length) throw httpErr(409, `já existe conteúdo em ${dir} no Servidor`);
  fs.mkdirSync(dir, { recursive: true });
  const tarBin = WIN && fs.existsSync('C:\\Windows\\System32\\tar.exe') ? 'C:\\Windows\\System32\\tar.exe' : '';
  try {
    if (tarBin) {
      await new Promise((res, rej) => execFile(tarBin, ['-xf', zipPath, '-C', dir], { env: GIT_ENV, timeout: 180000, windowsHide: true }, (e, so, se) => e ? rej(new Error(String(se || so || e.message || e).trim().slice(0, 400))) : res()));
    } else if (WIN) {
      const ps = `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${dir.replace(/'/g, "''")}' -Force`;
      await new Promise((res, rej) => execFile(PS_EXE, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps], { env: CHILD_ENV, timeout: 180000, windowsHide: true }, (e, so, se) => e ? rej(new Error(String(se || so || e.message || e).trim().slice(0, 400))) : res()));
    } else {
      await new Promise((res, rej) => execFile('unzip', ['-q', '-o', zipPath, '-d', dir], { timeout: 180000 }, (e, so, se) => e ? rej(new Error(String(se || so || e.message || e).trim().slice(0, 400))) : res()));
    }
  } catch (e) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    throw httpErr(400, 'não consegui extrair o zip: ' + e.message);
  }
  registerMirrorProject(name, dir, { zip: true, git: '' });
  // projeto sem git: deixa pronto pras convencoes de continuidade/MCP
  try { ensureMcpConfig(dir); ensureProjectContinuity(dir); } catch {}
  return { ok: true, name, path: dir, git: false, action: 'unzipped' };
}
async function mirrorProjectToHome(alias) {
  const p = PROJECTS.find(x => x.name === alias);
  if (!p) throw httpErr(404, 'projeto não existe nesta máquina');
  const dir = path.resolve(p.path);
  let stDir; try { stDir = fs.statSync(dir); } catch {}
  if (!stDir || !stDir.isDirectory()) throw httpErr(400, 'pasta do projeto não encontrada: ' + dir);
  const home = mirrorHomeDevice();
  if (home.error) throw httpErr(502, home.error);
  if (home.isSelf) return { ok: true, skipped: true, reason: 'este já é o Servidor', path: dir };
  if (!home.dev.token) throw httpErr(502, `sem token do dispositivo ${home.dev.hostname || home.dev.dnsName} em known-devices.json`);
  const base = await mirrorHomeBase(home.dev);
  if (!base) throw httpErr(502, `Servidor (${home.dev.hostname || home.dev.dnsName}) não respondeu na rede local nem pelo Tailscale`);
  const machine = home.dev.hostname || home.dev.dnsName;
  if (!validMirrorName(p.name)) throw httpErr(400, 'nome do projeto não é compatível com o espelho (use letras, números, _ e -)');
  const st = await gitRepoState(dir);
  if (!st.git) {
    const tmpDir = path.join(os.tmpdir(), 'forge-mirror');
    fs.mkdirSync(tmpDir, { recursive: true });
    const zipPath = path.join(tmpDir, `mirror-${p.name}-${Date.now()}.zip`);
    try {
      if (WIN) {
        const tarBin = fs.existsSync('C:\\Windows\\System32\\tar.exe') ? 'C:\\Windows\\System32\\tar.exe' : 'tar';
        await new Promise((res, rej) => execFile(tarBin, ['-a', '-cf', zipPath, ...MIRROR_ZIP_EXCLUDES.map(x => '--exclude=' + x), '-C', dir, '.'], { env: CHILD_ENV, timeout: 180000, windowsHide: true }, (e, so, se) => e ? rej(new Error('não consegui compactar o projeto: ' + String(se || so || e.message || e).trim().slice(0, 400))) : res()));
      } else {
        await new Promise((res, rej) => execFile('zip', ['-qr', zipPath, '.', '-x', ...MIRROR_ZIP_EXCLUDES.flatMap(x => [x, x + '/*'])], { timeout: 180000 }, (e, so, se) => e ? rej(new Error('não consegui compactar o projeto: ' + String(se || so || e.message || e).trim().slice(0, 400))) : res()));
      }
      const out = await uploadMirrorFile(base, home.dev.token, { name: p.name, kind: 'zip' }, zipPath);
      return { ...out, machine };
    } finally { try { fs.rmSync(zipPath, { force: true }); } catch {} }
  }
  if (!st.branch) throw httpErr(400, 'repositório em HEAD destacado; faça checkout de uma branch antes de espelhar');
  if (!validBranch(st.branch)) throw httpErr(400, 'nome de branch inválido para o espelho');
  const warning = st.dirty ? `${st.dirty} arquivo(s) com alteração sem commit não vão pro espelho (só o que está commitado)` : '';
  if (st.remote && st.ahead === 0) {
    const out = await mirrorRequestJson(base, home.dev.token, '/api/mirror/import', { name: p.name, git: st.remote, branch: st.branch });
    return { ...out, warning, machine };
  }
  const tmpDir = path.join(os.tmpdir(), 'forge-mirror');
  fs.mkdirSync(tmpDir, { recursive: true });
  const bundlePath = path.join(tmpDir, `mirror-${p.name}-${Date.now()}.bundle`);
  try {
    await new Promise((res, rej) => execFile(GIT, ['-C', dir, 'bundle', 'create', bundlePath, 'HEAD', 'refs/heads/' + st.branch], { env: GIT_ENV, timeout: 180000, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (e, so, se) => e ? rej(new Error('não consegui gerar o bundle: ' + String(se || so || e.message || e).trim().slice(0, 400))) : res()));
    const params = { name: p.name, kind: 'bundle', branch: st.branch };
    if (st.remote) params.git = st.remote;
    const out = await uploadMirrorFile(base, home.dev.token, params, bundlePath);
    return { ...out, warning, machine };
  } finally { try { fs.rmSync(bundlePath, { force: true }); } catch {} }
}

const srv = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const send = (type, body, code = 200) => { res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(body); };
  const pt = previewTarget(req);
  if (pt) return cookieOk(req) ? proxy(req, res, pt) : send('text/plain', 'não autorizado', 401);
  if (u.pathname === '/') {
    // em bot headless a UI completa não faz sentido -- mesmo que o PC já
    // tenha um index.html de uma instalação antiga, serve /hub (visão da
    // malha) em vez daquele app desatualizado com bandeja/aba flutuante.
    const indexFile = path.join(__dirname, 'index.html');
    const html = HEADLESS || !fs.existsSync(indexFile) ? HUB_HTML : fs.readFileSync(indexFile);
    return send('text/html; charset=utf-8', html);
  }
  // app simples "Sploit Force": lista de PCs online (ver HUB_HTML acima)
  if (u.pathname === '/hub' || u.pathname === '/hub/') return send('text/html; charset=utf-8', HUB_HTML);
  if (u.pathname === '/bar') return send('text/html; charset=utf-8', BAR_HTML);
  // --- Relay de bot sem Tailscale, por path (/relay/api/announce) --------
  // Mesma coisa que a porta dedicada (relaySrv/RELAY_PORT) expõe, só que
  // sob um prefixo de path nesta porta administrativa -- existe porque o
  // Tailscale Funnel só libera 4 portas fixas (443/8443/8446/10000) e elas
  // podem já estar todas ocupadas (achado real: 8443 já tinha o Portal,
  // 8446/10000 já apontavam pra um serviço de terceiro --
  // C:\ProgramData\PortalDAV\server.js -- sem relação com o Sploit-Forge,
  // nunca mexer nessas duas). Preferir RELAY_PORT dedicado quando houver
  // porta livre; isso aqui é o fallback via path quando não houver. Mesmo
  // par de rotas (`/api/announce` + `/ws`), mesma checagem de RELAY_KEY.
  if (u.pathname === '/relay/api/announce' && req.method === 'POST') {
    const b = await readBody(req);
    if (b.relay !== true || !safeEq(String(b.relayKey || ''), RELAY_KEY)) return send('application/json', '{"error":"chave de pareamento inválida"}', 401);
    const r = applyAnnounce(b);
    return send('application/json', JSON.stringify(r), r.error ? 400 : 200);
  }
  // --- Instalador do bot relay (bootstrap do Digispark) -------------------
  // GET /relay/install/<token>.ps1 devolve um .ps1 pronto que instala o
  // bot relay (sem Tailscale) usando a chave/porta deste gateway. O token
  // fica em install-token.txt ao lado deste arquivo (nunca no repo);
  // sem o arquivo a rota responde 404. E isso que o Digispark digita.
  const instM = u.pathname.match(/^\/relay\/install\/([a-f0-9]{16})\.ps1$/);
  if (instM && req.method === 'GET') {
    let instTok = '';
    try { instTok = fs.readFileSync(path.join(__dirname, 'install-token.txt'), 'utf8').trim(); } catch {}
    if (!instTok || !safeEq(instM[1], instTok)) return send('text/plain', 'not found', 404);
    const dns = await getSelfDns();
    if (!dns) return send('text/plain', 'sem tailscale status', 503);
    const home = RELAY_SHARED_PORT ? (dns + ':' + RELAY_SHARED_PORT + '/relay') : (dns + ':' + RELAY_PORT);
    const ps = [
      '$ErrorActionPreference = "Stop"',
      '# nao converter PC que ja e da malha (pilot/Tailscale) por acidente:',
      '$envFile = Join-Path $env:ProgramData "SploitForge\\.env"',
      'if (Test-Path $envFile) {',
      '  $cfg = Get-Content $envFile -Raw',
      '  if ($cfg -match "(?m)^FORGE_RELAY_HOME=") {',
      '    Write-Host "==> Este PC ja e bot relay -- reinstalando/atualizando..."',
      '  } elseif ($cfg -match "(?m)^FORGE_TOKEN=") {',
      '    throw "Este PC JA tem o Sploit-Forge (modo Tailscale/piloto). Nada foi alterado. Para converter MESMO em bot relay use o instalador manual com -RelayHome/-RelayKey."',
      '  }',
      '}',
      'Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass -Force',
      '[Net.ServicePointManager]::SecurityProtocol = 3072',
      '$u = "https://github.com/Sploit23/sploit/raw/refs/heads/dev/packages/opencode/src/cli/cmd/forge/app/win-native-install.ps1"',
      '$f = Join-Path $env:TEMP "forge-bot-install.ps1"',
      'Invoke-WebRequest -Uri ($u + "?v=" + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()) -OutFile $f -UseBasicParsing',
      '& $f -RelayHome "' + home + '" -RelayKey "' + RELAY_KEY + '"',
      ''
    ].join('\r\n');
    return send('text/plain; charset=utf-8', ps);
  }
  // --- Portal de Arquivos público (/portal/<token>/...) ---
  // Bloco PRÓPRIO, nunca dentro do /api/*: a única credencial aqui é o token
  // da URL, comparado só com PORTAL_TOKEN. Um link do Portal não abre rota
  // administrativa (e o Bearer FORGE_TOKEN não abre o Portal). Desligado
  // (faltou PORTAL_ROOT/PORTAL_TOKEN) => 404 igual a caminho inexistente.
  if (u.pathname.startsWith('/portal/')) {
    if (!PORTAL_ON) return send('text/plain', 'not found', 404);
    const pm = u.pathname.match(/^\/portal\/([^/]+)(\/.*)?$/);
    let urlToken = pm ? pm[1] : '';
    try { urlToken = decodeURIComponent(urlToken); } catch {}
    if (!pm || !portalOk(urlToken)) return send('text/plain', 'not found', 404);
    const action = pm[2] || '/';
    portalLog(req, action + (u.search || ''));
    if (action === '/' || action === '') return send('text/html; charset=utf-8', PORTAL_HTML);
    const rel = u.searchParams.get('path') || '';
    if (action === '/list' && req.method === 'GET') {
      const t = portalPath(rel);
      if (!t) return send('application/json', '{"error":"não encontrado"}', 404);
      try {
        const entries = fs.readdirSync(t.real, { withFileTypes: true }).map(e => {
          let size = 0, modified = null, dir = e.isDirectory();
          try {
            const st = fs.statSync(path.join(t.real, e.name));
            dir = st.isDirectory();
            size = st.isFile() ? st.size : 0;
            modified = st.mtimeMs;
          } catch {}
          return { name: e.name, dir, size, modified };
        }).sort((a, b) => (Number(b.dir) - Number(a.dir)) || a.name.localeCompare(b.name));
        return send('application/json', JSON.stringify({ ok: true, path: t.rel, entries }));
      } catch (e) { return send('application/json', '{"error":"não foi possível listar"}', 400); }
    }
    if (action === '/download' && req.method === 'GET') {
      const t = portalPath(rel);
      if (!t) return send('text/plain', 'não encontrado', 404);
      let st; try { st = fs.statSync(t.real) } catch { return send('text/plain', 'não encontrado', 404) }
      if (st.isFile()) {
        const name = encodeURIComponent(path.basename(t.real));
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': `attachment; filename="${name}"; filename*=UTF-8''${name}`,
          'Content-Length': st.size,
        });
        const rs = fs.createReadStream(t.real);
        rs.on('error', () => { try { res.destroy() } catch {} });
        return rs.pipe(res);
      }
      if (st.isDirectory()) {
        const name = encodeURIComponent(path.basename(t.real) + '.tar.gz');
        res.writeHead(200, {
          'Content-Type': 'application/gzip',
          'Content-Disposition': `attachment; filename="${name}"; filename*=UTF-8''${name}`,
        });
        const tar = spawn('tar', ['czf', '-', '-C', path.dirname(t.real), path.basename(t.real)]);
        tar.on('error', () => { try { res.destroy() } catch {} });
        tar.stdout.pipe(res);
        return;
      }
      return send('text/plain', 'tipo não suportado', 400);
    }
    if (action === '/upload' && req.method === 'POST') {
      const name = path.basename(String(u.searchParams.get('name') || '').trim()).slice(0, 200);
      if (!name || name === '.' || name === '..') return send('application/json', '{"error":"nome inválido"}', 400);
      const t = portalNewPath(rel, name);
      if (!t) return send('application/json', '{"error":"pasta de destino inválida"}', 400);
      const ws = fs.createWriteStream(t.real);
      req.pipe(ws);
      ws.on('finish', () => send('application/json', JSON.stringify({ ok: true, path: t.rel })));
      ws.on('error', () => send('application/json', '{"error":"falha ao salvar"}', 500));
      req.on('error', () => { try { ws.destroy() } catch {} });
      return;
    }
    if (action === '/mkdir' && req.method === 'POST') {
      const name = String(u.searchParams.get('name') || '').trim().slice(0, 200);
      const t = portalNewPath(rel, name);
      if (!t) return send('application/json', '{"error":"nome ou pasta inválidos"}', 400);
      try {
        fs.mkdirSync(t.real);
        return send('application/json', JSON.stringify({ ok: true, path: t.rel }));
      } catch (e) {
        if (e && e.code === 'EEXIST') return send('application/json', '{"error":"já existe uma pasta ou arquivo com esse nome"}', 409);
        return send('application/json', '{"error":"não foi possível criar a pasta"}', 500);
      }
    }
    if (action === '/delete' && req.method === 'DELETE') {
      const t = portalPath(rel);
      if (!t || t.rel === '') return send('application/json', '{"error":"não encontrado"}', 404);
      let st; try { st = fs.statSync(t.real) } catch { return send('application/json', '{"error":"não encontrado"}', 404) }
      if (!st.isFile()) return send('application/json', '{"error":"só é possível apagar arquivo, não pasta"}', 400);
      try {
        fs.unlinkSync(t.real);
        return send('application/json', '{"ok":true}');
      } catch (e) { return send('application/json', '{"error":"não foi possível apagar"}', 500) }
    }
    return send('text/plain', 'not found', 404);
  }
  if (u.pathname === '/manifest.webmanifest') return send('application/manifest+json', MANIFEST);
  if (u.pathname === '/sw.js') return send('text/javascript', SW);
  // iOS não lê o ícone do manifest.json pra "Adicionar à Tela de Início" --
  // precisa de um <link rel="apple-touch-icon"> explícito apontando pra isso.
  if (u.pathname === '/icon.svg') return send('image/svg+xml', ICON_ANY_SVG);
  // sem token: só pra outro FORGE na mesma rede Tailscale se reconhecer (ver /api/peers)
  if (u.pathname === '/health') return send('application/json', JSON.stringify({ forge: true, name: getDeviceName(), pilot: isDesktopInstalled(), updatedAt: getUpdatedAt() }));
  // sem token, igual /health: quando e quando esse server.js foi escrito.
  // achado em 28/11: `git rev-parse` só funciona no repo-fonte (dev) --
  // uma instalação real (ProgramData/SploitForge) é só os arquivos
  // copiados, sem pasta .git nenhuma, então isso sempre devolvia vazio em
  // produção. mtime do próprio arquivo funciona nos dois casos.
  if (u.pathname === '/api/version' && req.method === 'GET') {
    let commit = '';
    try { commit = execFileSync(GIT, ['rev-parse', '--short', 'HEAD'], { cwd: path.resolve(__dirname, '../..'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: GIT_ENV, windowsHide: true }).trim(); } catch {}
    return send('application/json', JSON.stringify({ commit, updatedAt: getUpdatedAt() }));
  }
  // sem token de propósito -- ver comentário em KNOWN_FILE acima. Só grava
  // "existo, meu token é X"; nunca devolve nada, nunca lê o registro (isso é
  // /api/known-devices, autenticado).
  if (u.pathname === '/api/announce' && req.method === 'POST') {
    // bot sem Tailscale (relay:true) é a ÚNICA forma de anúncio que também
    // chega pela porta pública dedicada (relaySrv) -- lá exige RELAY_KEY
    // (ver mais abaixo). Nesta porta administrativa (dentro da malha),
    // continua sem token de propósito, igual sempre foi.
    const b = await readBody(req);
    const r = applyAnnounce(b);
    return send('application/json', JSON.stringify(r), r.error ? 400 : 200);
  }
  // servidor MCP do coordenador -- fora do /api/* de propósito (não é JSON
  // simples, o SDK assume controle total de req/res pro handshake MCP),
  // mas com o mesmo Bearer de sempre. Ver mcp-coordinator.js.
  if (u.pathname === '/mcp' && req.method === 'POST') {
    if (!ok((req.headers.authorization || '').replace('Bearer ', ''))) return send('application/json', '{"error":401}', 401);
    if (!mcpCoordinator) return send('application/json', '{"error":"MCP indisponível neste bot headless"}', 501);
    try { return await mcpCoordinator.handleMcpRequest(req, res, { token: TOKEN, port: PORT, resolveScope: resolveAgentScope }); }
    catch (e) { return send('application/json', JSON.stringify({ error: String(e.message || e) }), 500); }
  }
  // bots headless não baixam a UI completa; rotas vendor só existem no PC base
  if (u.pathname.startsWith('/vendor/') && (HEADLESS || !fs.existsSync(path.join(__dirname, u.pathname.slice(1)))))
    return send('text/plain', 'not found', 404);
  // vendored locally -- never depend on an external CDN being reachable at runtime
  if (u.pathname === '/vendor/xterm.min.js') return send('text/javascript', fs.readFileSync(path.join(__dirname, 'vendor/xterm.min.js')));
  if (u.pathname === '/vendor/xterm.min.css') return send('text/css', fs.readFileSync(path.join(__dirname, 'vendor/xterm.min.css')));
  if (u.pathname === '/vendor/xterm-addon-fit.min.js') return send('text/javascript', fs.readFileSync(path.join(__dirname, 'vendor/xterm-addon-fit.min.js')));
  if (u.pathname === '/vendor/qrcode.min.js') return send('text/javascript', fs.readFileSync(path.join(__dirname, 'vendor/qrcode.min.js')));
  // status ao vivo do piloto (pensando/ocioso/retry), via SSE -- achado
  // revisitando o protótipo antigo "Bit" (coucou/): em vez de o celular
  // ficar perguntando "mudou?" toda hora, o opencode serve já EMPURRA
  // session.status (evt.type==='session.status', evt.data.status.type)
  // pro endpoint nativo /event assim que muda -- zero polling extra.
  // EventSource não manda header customizado, por isso o token vai na
  // query (mesmo padrão que o próprio opencode usa pro auth_token dele).
  if (u.pathname === '/api/events' && req.method === 'GET') {
    if (!ok(String(u.searchParams.get('token') || ''))) return send('text/plain', 'unauthorized', 401);
    try {
      ensureOpenCodeServe();
      await waitOpenCodeServe();
      const upstream = await openCodeServeFetch('/event', COORD_DIR, { method: 'GET' });
      if (!upstream.ok || !upstream.body) { res.writeHead(502); return res.end(); }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      const reader = upstream.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      req.on('close', () => { try { reader.cancel() } catch {} });
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let idx;
          while ((idx = buffer.indexOf('\n\n')) !== -1) {
            const block = buffer.slice(0, idx); buffer = buffer.slice(idx + 2);
            const dataLine = block.split('\n').find(l => l.startsWith('data:'));
            if (!dataLine) continue;
            try {
              const evt = JSON.parse(dataLine.slice(5).trim());
              if (evt.type === 'session.status') res.write(`data: ${JSON.stringify({ kind: evt.data?.status?.type || 'idle' })}\n\n`);
            } catch {}
          }
        }
      } catch {} finally { try { res.end() } catch {} }
      return;
    } catch (e) { try { res.writeHead(500); res.end(String(e.message || e)) } catch {}; return }
  }
  if (u.pathname.startsWith('/api/')) {
    if (!ok((req.headers.authorization || '').replace('Bearer ', ''))) return send('application/json', '{"error":401}', 401);
    const J = (o, c) => send('application/json', JSON.stringify(o), c);
    try {
      if (u.pathname === '/api/mirror/import' && req.method === 'POST') {
        // Recebe um projeto espelhado por outro PC da malha (ver
        // mirrorProjectToHome no remetente): JSON com remote git pro clone/
        // fast-forward direto do GitHub, ou bundle/zip binario por upload.
        if (!(await mirrorHomeDevice()).isSelf) return J({ error: 'este dispositivo não é o Servidor de destino do espelho' }, 403);
        const ct = String(req.headers['content-type'] || '');
        try {
          if (ct.includes('application/json')) {
            return J(await mirrorImportRemote(await readBody(req)));
          }
          const name = String(u.searchParams.get('name') || '');
          const kind = String(u.searchParams.get('kind') || '');
          const branch = String(u.searchParams.get('branch') || '');
          const git = String(u.searchParams.get('git') || '');
          if (kind !== 'bundle' && kind !== 'zip') return J({ error: 'kind inválido (bundle|zip)' }, 400);
          if (!validMirrorName(name)) return J({ error: 'nome inválido' }, 400);
          if (branch && !validBranch(branch)) return J({ error: 'branch inválido' }, 400);
          if (git && !/^(https:\/\/|git@)[\w@.:\/~-]+$/.test(git)) return J({ error: 'url git inválida' }, 400);
          const tmpDir = path.join(__dirname, 'mirror-incoming');
          const tmp = path.join(tmpDir, `${name}-${Date.now()}.${kind === 'bundle' ? 'bundle' : 'zip'}`);
          try {
            await receiveMirrorFile(req, tmp, MIRROR_MAX_BYTES);
            const out = kind === 'bundle' ? await mirrorImportBundle(name, branch, git, tmp) : await mirrorImportZip(name, tmp);
            return J({ ...out, imports: 'mirror' });
          } finally {
            try { fs.rmSync(tmp, { force: true }); } catch {}
            try { if (fs.existsSync(tmpDir) && !fs.readdirSync(tmpDir).length) fs.rmdirSync(tmpDir); } catch {}
          }
        } catch (e) { return J({ error: String(e.message || e).slice(0, 600) }, e.status || 500); }
      }
      if (u.pathname === '/api/projects' && req.method === 'GET') return J(PROJECTS.map(projectInfo));
      // diagnóstico detalhado (autenticado): saúde do opencode serve interno,
      // do fmm-api (se FMM_ENGINE_DIR configurado), espaço livre no FORGE_ROOT
      // e a última linha do update.log. Só leitura -- nunca sobe processo nem
      // altera nada, de propósito (nada de ensureOpenCodeServe/ensureFmmApi).
      if (u.pathname === '/api/health/detailed' && req.method === 'GET') {
        const detailed = { opencodeServe: { responding: false }, fmmApi: { configured: !!FMM_ENGINE_DIR, responding: null }, disk: null, updateLogLastLine: null };
        try {
          const auth = 'Basic ' + Buffer.from('opencode:' + OPENCODE_SERVE_PASSWORD).toString('base64');
          const r = await fetch(`http://127.0.0.1:${OPENCODE_SERVE_PORT}/doc`, { headers: { Authorization: auth }, signal: AbortSignal.timeout(1500) });
          detailed.opencodeServe = { responding: r.ok || r.status < 500, status: r.status };
        } catch (e) { detailed.opencodeServe = { responding: false, error: String(e.message || e) }; }
        if (FMM_ENGINE_DIR) {
          try {
            const r = await fetch(`http://127.0.0.1:${FMM_API_PORT}/health`, { signal: AbortSignal.timeout(1500) });
            detailed.fmmApi = { configured: true, responding: r.ok, status: r.status };
          } catch (e) { detailed.fmmApi = { configured: true, responding: false, error: String(e.message || e) }; }
        }
        try {
          if (typeof fs.statfsSync === 'function') {
            const s = fs.statfsSync(ROOT);
            detailed.disk = { root: ROOT, freeBytes: s.bavail * s.bsize, totalBytes: s.blocks * s.bsize };
          } else {
            detailed.disk = { root: ROOT, freeBytes: null, error: 'statfsSync indisponível nesta versão do Node' };
          }
        } catch (e) { detailed.disk = { root: ROOT, freeBytes: null, error: String(e.message || e) }; }
        try {
          if (fs.existsSync(UPDATE_LOG)) {
            const lines = fs.readFileSync(UPDATE_LOG, 'utf8').split(/\r?\n/).filter(Boolean);
            detailed.updateLogLastLine = lines.length ? lines[lines.length - 1] : null;
          }
        } catch (e) { detailed.updateLogLastLine = null; }
        return J(detailed);
      }
      if (u.pathname === '/api/exec' && req.method === 'POST') {
        // canal "limpo" pra rodar um comando e ja receber stdout/stderr/code de
        // volta, sem precisar anexar no tmux interativo (que e pensado pra
        // humano digitando/lendo tela, nao pra automacao). Mesmo nivel de
        // acesso que o terminal ja da a quem tem o token -- nao e superficie
        // nova, so um jeito mais direto de usar o que ja existe.
        const b = await readBody(req);
        const p = PROJECTS.find(x => x.name === b.project);
        if (!p) return J({ error: 'projeto não encontrado' }, 404);
        const shellBin = WIN ? (fs.existsSync(PS_EXE) ? PS_EXE : 'powershell.exe') : 'bash';
        const shellArgs = WIN ? ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', String(b.cmd || '')] : ['-c', String(b.cmd || '')];
        const r = await new Promise(done => {
          execFile(shellBin, shellArgs, { cwd: p.path, timeout: 60000, maxBuffer: 10 * 1024 * 1024, env: CHILD_ENV, windowsHide: true },
            (err, stdout, stderr) => done({ code: err ? (err.code ?? 1) : 0, stdout, stderr: stderr || (err ? err.message || '' : '') }));
        });
        return J(r);
      }
      if (u.pathname === '/api/activity' && req.method === 'GET') {
        // polling leve (sem capture-pane/git status) pra animar o ponto de "pensando" nos
        // cards do dashboard sem o custo de /api/projects inteiro a cada 2s.
        const out = {}; PROJECTS.forEach(p => { out[p.name] = sessions.isThinking(p.name); }); return J(out);
      }
      if (u.pathname === '/api/peers' && req.method === 'GET') {
        // outras máquinas da mesma rede Tailscale que também têm um FORGE rodando.
        // nunca troca token entre instâncias -- só "existo" (ver /health).
        return J(await discoverForgePeers());
      }
      if (u.pathname === '/api/known-devices' && req.method === 'GET') {
        // diferente de /api/peers: isso tem token de cada um (ver /api/announce).
        // Autenticado -- só quem já tem token de ALGUM FORGE da rede lê esta lista.
        return J(KNOWN);
      }
      // bots relay conectados AGORA neste gateway (usado por outros pilotos
      // da malha pra saber se o bot relay está online -- ver /api/mesh).
      if (u.pathname === '/api/relay-call' && req.method === 'POST') {
        // outros pilotos da malha chamam aqui quando querem falar com um bot
        // relay conectado NESTE gateway (ver relayDeviceCall no lado de lá).
        const b = await readBody(req, 64 * 1024 * 1024);
        const dev = KNOWN.find(k => k.relay && k.hostname === b.hostname);
        if (!dev) return J({ status: 404, data: { error: 'bot relay não conhecido: ' + b.hostname } }, 404);
        const botWs = RELAY_BOTS.get(dev.hostname);
        if (!botWs) return J({ status: 503, data: { error: 'bot relay offline (canal não está aberto agora)' } });
        const rpc = String(b.rpc || '');
        if (!['run', 'file', 'browse', 'stats', 'check-updates', 'device-name', 'download', 'receive'].includes(rpc))
          return J({ status: 400, data: { error: 'rpc desconhecido: ' + rpc } });
        const payload = b.payload && typeof b.payload === 'object' ? b.payload : {};
        const timeoutMs = Math.max(5000, Math.min(+b.timeoutMs || 20000, 630000));
        const rr = await relayBotRpc(botWs, rpc, payload, timeoutMs);
        if (rpc === 'device-name') relayApplyRename(dev, payload, rr);
        return J(rr);
      }
      if (u.pathname === '/api/relay-bots' && req.method === 'GET') return J([...RELAY_BOTS.keys()]);
      if (u.pathname === '/api/mesh' && req.method === 'GET') {
        // lista simples de PCs (esta + todas já anunciadas) com status
        // online/offline AO VIVO -- sonda o /health de cada uma direto, com
        // timeout curto. Base do app /hub e da tool MCP list_devices: é o
        // "quem está na rede agora" em uma chamada só, sem o app precisar
        // saber nada de Tailscale.
        const selfDns = await getSelfDns();
        const devices = [
          { hostname: getDeviceName(), dnsName: selfDns, token: TOKEN, pilot: isDesktopInstalled(), self: true },
          ...KNOWN.filter(d => d.dnsName !== selfDns).map(d => ({ ...d, pilot: d.pilot === true, self: false })),
        ];
        return J(await Promise.all(devices.map(async d => {
          // esta máquina é sempre "online" (é ela que está respondendo o
          // /api/mesh) -- sondar o próprio https://<dns> só diria se o
          // Tailscale HTTPS está de pé, o que não é a pergunta do painel.
          if (d.self) return { ...d, online: true, ms: 0, updatedAt: getUpdatedAt() };
          // bot relay (sem Tailscale): "online" é o canal /ws dele estar
          // aberto agora -- não dá pra pingar dnsName porque não existe.
          if (d.relay) {
            const up = RELAY_BOTS.has(d.hostname) || (d.relayVia ? await relayOnlineViaGateway(d) : false);
            return { ...d, online: up, ms: up ? 0 : null };
          }
          if (!d.dnsName) return { ...d, online: false, ms: null };
          const t0 = Date.now();
          try {
            const r = await fetch(`https://${d.dnsName}/health`, { signal: AbortSignal.timeout(3000) });
            if (r.ok) {
              // pilot vem ao vivo do /health -- a cópia salva em KNOWN pode
              // estar velha (o PC instalou/desinstalou a bandeja depois do
              // último anúncio). updatedAt também: só existe em PCs que já
              // receberam esse campo no /health (atualização anterior) --
              // fica undefined nos outros, a tela trata como "–".
              const j = await r.json().catch(() => ({}));
              return { ...d, online: true, ms: Date.now() - t0, pilot: j.pilot === true || d.pilot, updatedAt: j.updatedAt };
            }
          } catch {}
          if (d.lanIp) {
            try {
              const r = await fetch(`http://${d.lanIp}:${PORT}/health`, { signal: AbortSignal.timeout(1500) });
              if (r.ok) return { ...d, online: true, ms: Date.now() - t0 };
            } catch {}
          }
          return { ...d, online: false, ms: null };
        })));
      }
      // Controle remoto de mouse/teclado ("mãos") pro shot-agent que roda na
      // sessão gráfica de cada PC (porta local 8791) -- ver support_act no
      // mcp-coordinator.js. Autenticado como o resto de /api/*; relaya pro PC
      // alvo via { machine }. Toda tentativa fica em support-act.log.
      if (u.pathname === '/api/support/act' && req.method === 'POST') {
        const b = await readBody(req);
        const SHOT_ACOES = ['cursor', 'move', 'click', 'drag', 'scroll', 'type', 'key', 'wait'];
        const acao = String(b.acao || '');
        if (!SHOT_ACOES.includes(acao)) return J({ error: 'acao inválida: use ' + SHOT_ACOES.join('|') }, 400);
        const dry = b.dry === true;
        if (!dry && b.confirm !== true) return J({ error: 'ação real exige confirm:true (teste antes com dry:true)' }, 400);
        const payload = { acao };
        for (const k of ['x', 'y', 'x1', 'y1', 'x2', 'y2', 'botao', 'vezes', 'duracao_ms', 'dy', 'dx', 'ms'])
          if (typeof b[k] === 'number' && Number.isFinite(b[k])) payload[k] = b[k];
        if (typeof b.texto === 'string') {
          if (b.texto.length > 4000) return J({ error: 'texto longo demais (máx 4000)' }, 400);
          payload.texto = b.texto;
        }
        if (Array.isArray(b.teclas)) payload.teclas = b.teclas.slice(0, 6).map(t => String(t).slice(0, 40));
        if (typeof b.nota === 'string' && b.nota) payload.nota = b.nota.slice(0, 200);
        if (dry) payload.dry = true;
        const normM = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
        const selfNames = [getDeviceName(), os.hostname(), await getSelfDns()].filter(Boolean).map(normM);
        const alvo = String(b.machine || '').trim();
        const ehLocal = !alvo || ['local', 'esta maquina'].includes(normM(alvo)) || selfNames.includes(normM(alvo));
        const t0 = Date.now();
        const audit = (ok, extra) => { try {
          fs.appendFileSync(path.join(__dirname, 'support-act.log'), JSON.stringify({ ts: new Date().toISOString(), ip: (req.socket && req.socket.remoteAddress) || '?', machine: alvo || 'local', acao, dry, ok, ms: Date.now() - t0, ...extra }) + '\n');
        } catch {} };
        if (!ehLocal) {
          const dev = KNOWN.find(k => [k.hostname, k.dnsName].filter(Boolean).some(n => normM(n) === normM(alvo)));
          if (!dev) { audit(false, { erro: 'desconhecida' }); return J({ error: 'dispositivo não conhecido: ' + alvo }, 404); }
          if (dev.relay || !dev.dnsName) { audit(false, { erro: 'sem-agente' }); return J({ error: 'dispositivo sem agente de mãos (relay/sem Tailscale)' }, 501); }
          if (!dev.token) { audit(false, { erro: 'sem-token' }); return J({ error: 'sem credencial do dispositivo' }, 502); }
          try {
            const r = await fetch(`https://${dev.dnsName}/api/support/act`, { method: 'POST', headers: { Authorization: 'Bearer ' + dev.token, 'Content-Type': 'application/json' }, body: JSON.stringify({ ...payload, confirm: true }), signal: AbortSignal.timeout(60000) });
            const j = await r.json().catch(() => ({}));
            audit(r.ok, { remoto: dev.hostname, status: r.status });
            return J(j, r.ok ? 200 : (r.status >= 400 && r.status < 600 ? r.status : 502));
          } catch (e) {
            audit(false, { remoto: dev.hostname, erro: String(e.message || e).slice(0, 200) });
            return J({ error: 'falha ao falar com ' + (dev.hostname || dev.dnsName) + ': ' + String(e.message || e).slice(0, 300) }, 502);
          }
        }
        const shotTokFile = path.join(__dirname, 'orbe', 'data', 'shot-token.txt');
        let shotTok = '';
        try { shotTok = fs.readFileSync(shotTokFile, 'utf8').trim(); } catch {}
        if (!shotTok) { audit(false, { erro: 'sem-shot-agent' }); return J({ error: 'shot-agent não instalado nesta máquina (falta ' + shotTokFile + ')' }, 501); }
        try {
          const r = await fetch('http://127.0.0.1:8791/act', { method: 'POST', headers: { 'x-shot-token': shotTok, 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(30000) });
          const j = await r.json().catch(() => ({}));
          audit(r.ok, { status: r.status });
          if (r.status === 401) return J({ error: 'shot-agent recusou a credencial local (token divergente)' }, 502);
          return J(j, r.ok ? 200 : (r.status >= 400 && r.status < 600 ? r.status : 502));
        } catch (e) {
          audit(false, { erro: String(e.message || e).slice(0, 200) });
          return J({ error: 'shot-agent não respondeu em 127.0.0.1:8791: ' + String(e.message || e).slice(0, 300) }, 502);
        }
      }
      if (u.pathname === '/api/run' && req.method === 'POST') {
        // roda um comando nesta máquina (ou repassa pra outra com {machine})
        // SEM precisar de um projeto registrado -- é o que deixa o agente,
        // via MCP, agir como se estivesse instalado no PC: `cwd` default é o
        // FORGE_ROOT, mas aceita qualquer pasta (mesmo nível de acesso que o
        // terminal interativo já dá a quem tem o token).
        const b = await readBody(req);
        if (b.machine) {
          const dev = KNOWN.find(k => k.dnsName === b.machine || k.hostname === b.machine);
          if (!dev) return J({ error: 'dispositivo não conhecido: ' + b.machine }, 404);
          // bot relay (sem Tailscale): vai pelo canal /ws dele (ou pelo
          // gateway que o hospeda), não por https://dnsName.
          const rr = await relayDeviceCall(dev, 'run', { cmd: b.cmd, cwd: b.cwd, timeout: b.timeout }, Math.min(+b.timeout || 120000, 600000) + 45000);
          if (rr) {
            if (rr.status < 200 || rr.status >= 300) return J(rr.data && rr.data.error ? rr.data : { error: 'destino respondeu ' + rr.status }, rr.status >= 400 && rr.status < 600 ? rr.status : 502);
            return J({ ...rr.data, machine: dev.hostname });
          }
          try {
            const r = await fetch(`https://${dev.dnsName}/api/run`, {
              method: 'POST',
              headers: { Authorization: 'Bearer ' + dev.token, 'Content-Type': 'application/json' },
              body: JSON.stringify({ cmd: b.cmd, cwd: b.cwd, timeout: b.timeout }),
              signal: AbortSignal.timeout(Math.min(+b.timeout || 120000, 600000) + 30000),
            });
            const j = await r.json().catch(() => ({}));
            if (!r.ok) return J({ error: j.error || ('destino respondeu ' + r.status) }, 502);
            return J({ ...j, machine: dev.hostname });
          } catch (e) { return J({ error: String(e.message || e).slice(0, 200) }, 500) }
        }
        const cwd = b.cwd ? path.resolve(String(b.cwd)) : ROOT;
        try { if (!fs.statSync(cwd).isDirectory()) return J({ error: 'cwd não é uma pasta: ' + cwd }, 400); }
        catch { return J({ error: 'cwd não encontrado: ' + cwd }, 400) }
        const shellBin = WIN ? (fs.existsSync(PS_EXE) ? PS_EXE : 'powershell.exe') : 'bash';
        const shellArgs = WIN ? ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', String(b.cmd || '')] : ['-c', String(b.cmd || '')];
        const r = await new Promise(done => {
          execFile(shellBin, shellArgs, { cwd, timeout: Math.min(+b.timeout || 120000, 600000), maxBuffer: 20 * 1024 * 1024, env: CHILD_ENV, windowsHide: true },
            (err, stdout, stderr) => done({ code: err ? (err.code ?? 1) : 0, stdout, stderr: stderr || (err ? err.message || '' : ''), cwd }));
        });
        return J(r);
      }
      if (u.pathname === '/api/file' && req.method === 'POST') {
        // ler/gravar/editar/listar um caminho absoluto, sem passar por shell
        // (evita escaping de aspas/caminho Windows dentro do PowerShell) --
        // par do /api/run pras tools MCP read_file/write_file/edit_file/list_dir.
        const b = await readBody(req, 12 * 1024 * 1024);
        if (!b.path) return J({ error: 'path obrigatório' }, 400);
        if (b.machine) {
          const dev = KNOWN.find(k => k.dnsName === b.machine || k.hostname === b.machine);
          if (!dev) return J({ error: 'dispositivo não conhecido: ' + b.machine }, 404);
          const rr = await relayDeviceCall(dev, 'file', { op: b.op, path: b.path, content: b.content, old: b.old, new: b.new, all: b.all }, 75000);
          if (rr) {
            if (rr.status < 200 || rr.status >= 300) return J(rr.data && rr.data.error ? rr.data : { error: 'destino respondeu ' + rr.status }, rr.status >= 400 && rr.status < 600 ? rr.status : 502);
            return J(rr.data);
          }
          try {
            const r = await fetch(`https://${dev.dnsName}/api/file`, {
              method: 'POST',
              headers: { Authorization: 'Bearer ' + dev.token, 'Content-Type': 'application/json' },
              body: JSON.stringify({ op: b.op, path: b.path, content: b.content, old: b.old, new: b.new, all: b.all }),
              signal: AbortSignal.timeout(60000),
            });
            const j = await r.json().catch(() => ({}));
            if (!r.ok) return J({ error: j.error || ('destino respondeu ' + r.status) }, 502);
            return J(j);
          } catch (e) { return J({ error: String(e.message || e).slice(0, 200) }, 500) }
        }
        const target = path.resolve(String(b.path));
        const op = String(b.op || 'read');
        try {
          if (op === 'read') {
            const st = fs.statSync(target);
            if (!st.isFile()) return J({ error: 'não é um arquivo: ' + target }, 400);
            if (st.size > 4 * 1024 * 1024) return J({ error: `arquivo grande demais (${st.size} bytes) -- use run_command (ex: Get-Content -Tail / head -c)` }, 413);
            const buf = fs.readFileSync(target);
            if (buf.subarray(0, 4096).includes(0)) return J({ error: 'arquivo binário -- use run_command (ex: rz-bin.exe -I/-z, strings)' }, 415);
            return J({ path: target, size: st.size, content: buf.toString('utf8') });
          }
          if (op === 'write') {
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.writeFileSync(target, String(b.content ?? ''));
            return J({ ok: true, path: target, size: Buffer.byteLength(String(b.content ?? '')) });
          }
          if (op === 'edit') {
            const txt = fs.readFileSync(target, 'utf8');
            const old = String(b.old ?? ''), neu = String(b.new ?? '');
            if (!old) return J({ error: 'old obrigatório' }, 400);
            const count = txt.split(old).length - 1;
            if (!count) return J({ error: "trecho 'old' não encontrado em " + target }, 404);
            fs.writeFileSync(target, b.all ? txt.split(old).join(neu) : txt.replace(old, neu));
            return J({ ok: true, path: target, replacements: b.all ? count : 1 });
          }
          if (op === 'list') {
            const entries = fs.readdirSync(target, { withFileTypes: true })
              .filter(e => e.name !== '.git' && e.name !== 'node_modules')
              .map(e => {
                let size = 0, modified = null;
                try { const st = fs.statSync(path.join(target, e.name)); size = st.size; modified = st.mtimeMs } catch {}
                return { name: e.name, path: path.join(target, e.name), dir: e.isDirectory(), size, modified };
              })
              .sort((x, y) => (Number(y.dir) - Number(x.dir)) || x.name.localeCompare(y.name));
            return J({ path: target, entries });
          }
          if (op === 'stat') {
            const st = fs.statSync(target);
            return J({ exists: true, path: target, dir: st.isDirectory(), size: st.size, modified: st.mtimeMs });
          }
          return J({ error: 'op inválida (read|write|edit|list|stat)' }, 400);
        } catch (e) { return J({ error: String(e.message || e).slice(0, 200) }, 400) }
      }
      if (u.pathname === '/api/all-projects' && req.method === 'GET') {
        if (!mcpCoordinator) return J(PROJECTS.filter(p => MESH_PROJECTS.includes(p.name)).map(p => ({ ...projectInfo(p), alias: p.name, directory: p.path, machine: 'local' })));
        // lista unificada cross-PC pra tela "Projetos" -- mesma descoberta
        // ao vivo que list_projects do MCP já faz (local + /api/known-devices
        // + /api/projects de cada um), reusada daqui pra não duplicar lógica
        // entre "o Coordenador fala sozinho" e "a pessoa toca num ícone".
        const all = await mcpCoordinator.listAllProjects({ token: TOKEN, port: PORT });
        // bot relay não tem dnsName pra listAllProjects tentar; a lista de
        // projetos dele veio junto no handshake /ws (ver botRelayHello) e
        // fica pendurada no próprio socket -- só junta aqui.
        for (const [hostname, botWs] of RELAY_BOTS) {
          for (const p of botWs._projects || []) all.push({ ...p, alias: p.name, directory: p.path, machine: hostname });
        }
        return J(all.filter(e => MESH_PROJECTS.includes(e.name) || MESH_PROJECTS.includes(e.alias)));
      }
      if (u.pathname === '/api/coordinator/prompt' && req.method === 'POST') {
        // ponte pro dispatch remoto: outra máquina do mesh chama isso quando
        // o projeto que o coordenador dela resolveu vive aqui (ver dispatch
        // em mcp-coordinator.js). directory já vem resolvido -- quem chamou
        // já sabe o caminho via o /api/projects desta própria máquina.
        const b = await readBody(req);
        const directory = String(b.directory || '').trim();
        const instruction = String(b.instruction || '');
        if (!directory || !instruction) return J({ error: 'directory e instruction são obrigatórios' }, 400);
        try { return J({ reply: await promptProject(directory, instruction) }); }
        catch (e) { return J({ error: String(e.message || e).slice(0, 300) }); }
      }
      if (u.pathname === '/api/triagem' && req.method === 'POST') {
        // pergunta pro motor local, COM ferramentas (arquivo/bash/RE) -- a
        // execução das ferramentas é SEMPRE nesta máquina (onde o pedido do
        // PWA chegou); só a inferência em si pode ser repassada pra outra
        // máquina com GPU, por dentro de /api/llm/v1/chat/completions (que
        // já sabe achar na malha quem tem motor configurado).
        const b = await readBody(req);
        const question = String(b.question || '').trim();
        if (!question) return J({ error: 'question é obrigatória' }, 400);
        try {
          return J({ reply: await runTriagemLoop(question) });
        } catch (e) { return J({ error: String(e.message || e).slice(0, 200) }, 500) }
      }
      if (u.pathname === '/api/llm/v1/chat/completions' && req.method === 'POST') {
        // fachada OpenAI-compatible pro motor local, pro opencode poder
        // escolher ele como provider (@ai-sdk/openai-compatible) igual
        // escolheria um modelo de nuvem -- mesmo relay de 1 salto que o
        // /api/triagem já faz pro botão 🧠 funcionar de qualquer PC.
        const b = await readBody(req);
        if (Array.isArray(b.tools)) b.tools = filterRelevantTools(b.messages, b.tools);
        if (!FMM_ENGINE_DIR) {
          if (!b.relayed) {
            for (const dev of KNOWN) {
              try {
                const r = await fetch(`https://${dev.dnsName}/api/llm/v1/chat/completions`, {
                  method: 'POST',
                  headers: { Authorization: 'Bearer ' + dev.token, 'Content-Type': 'application/json' },
                  body: JSON.stringify({ ...b, relayed: true }),
                  // prompt de agente (opencode manda system prompt + tools,
                  // bem maior que uma pergunta simples) pode levar minutos
                  // pra processar em CPU sem GPU -- 120s era curto demais.
                  signal: AbortSignal.timeout(600000),
                });
                if (r.ok) return J(await r.json());
              } catch {}
            }
          }
          return J({ error: 'motor local não configurado nesta máquina (nem achado na malha)' }, 501);
        }
        ensureFmmApi();
        if (!(await waitFmmApi())) {
          ensureFmmApi(true);
          if (!(await waitFmmApi())) return J({ error: 'motor local não respondeu a tempo' }, 504);
        }
        fmmInFlight++;
        try {
          const { relayed, ...body } = b;
          const r = await fetch(`http://127.0.0.1:${FMM_API_PORT}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(600000),
          });
          const j = await r.json();
          if (!r.ok) return J({ error: j.error || ('motor respondeu ' + r.status) }, 502);
          return J(j);
        } catch (e) { return J({ error: String(e.message || e).slice(0, 200) }, 500) }
        finally { fmmInFlight--; fmmLastUsed = Date.now(); }
      }
      if (u.pathname === '/api/llm/v1/models' && req.method === 'GET') {
        return J({ object: 'list', data: [{ id: 'fmm-local', object: 'model', owned_by: 'fmm' }] });
      }
      if (u.pathname === '/api/push-vapid-key' && req.method === 'GET') return J({ key: VAPID?.publicKey || '' });
      if (u.pathname === '/api/push-subscribe' && req.method === 'POST') {
        const sub = await readBody(req);
        if (!sub.endpoint) return J({ error: 'subscription inválida' }, 400);
        if (!SUBS.some(s => s.endpoint === sub.endpoint)) { SUBS.push(sub); saveSubs(); }
        return J({ ok: true });
      }
      if (u.pathname === '/api/push-subscribe' && req.method === 'DELETE') {
        const b = await readBody(req);
        SUBS = SUBS.filter(s => s.endpoint !== b.endpoint); saveSubs();
        return J({ ok: true });
      }
      if (u.pathname === '/api/preview-login' && req.method === 'POST') {
        res.setHeader('Set-Cookie', 'forge=' + encodeURIComponent(TOKEN) + '; HttpOnly; SameSite=Strict; Path=/p' +
          (req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''));
        return J({ ok: true });
      }
      if (u.pathname === '/api/screen' && req.method === 'GET') {
        if (WIN) return J({ error: 'tela remota ainda não disponível nesta instalação' }, 501);
        return send('image/jpeg', await sh('import', ['-window', 'root', '-quality', '55', 'jpg:-'], { encoding: 'buffer' }));
      }
      if (u.pathname === '/api/screen/input' && req.method === 'POST') {
        if (WIN) return J({ error: 'tela remota ainda não disponível nesta instalação' }, 501);
        const b = await readBody(req);
        if (b.type === 'click') await sh('xdotool', ['mousemove', String(b.x | 0), String(b.y | 0), 'click', '1']);
        else if (b.type === 'scroll') await sh('xdotool', ['click', b.dy > 0 ? '5' : '4']);
        else if (b.type === 'text') await sh('xdotool', ['type', '--delay', '20', '--', String(b.text).slice(0, 500)]);
        else if (b.type === 'key') await sh('xdotool', ['key', String(b.key).replace(/[^\w+]/g, '')]);
        return J({ ok: true });
      }
      if (u.pathname === '/api/projects' && req.method === 'POST') {
        const b = await readBody(req), git = String(b.git || '').trim();
        let name = String(b.name || '').trim(), dir;
        if (b.path) {
          // registra uma pasta que já existe (vinda do navegador de pastas), em vez de criar uma nova
          dir = path.resolve(String(b.path));
          if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return J({ error: 'pasta não encontrada' }, 400);
          if (!name) name = (path.basename(dir).replace(/[^\w-]/g, '-').slice(0, 40)) || 'projeto';
          let n = name, i = 1;
          while (PROJECTS.some(p => p.name === n)) n = name.slice(0, 37) + '-' + (++i);
          name = n;
          bridgeClaudeProjectDir(dir);
        } else {
          if (!/^[\w-]{1,40}$/.test(name) || PROJECTS.some(p => p.name === name)) return J({ error: 'nome inválido ou já existe' }, 400);
          dir = path.join(ROOT, name);
          if (git) {
            if (!/^(https:\/\/|git@)[\w@.:\/~-]+$/.test(git)) return J({ error: 'url git inválida' }, 400);
            await new Promise((done, fail) => execFile(GIT, ['clone', '--', git, dir], { timeout: 180000, env: GIT_ENV, windowsHide: true }, (e, so, se) => e ? fail(new Error(String(se || so || e.message || e).trim().slice(0, 400))) : done()));
          } else fs.mkdirSync(dir, { recursive: true });
        }
        PROJECTS.push({ name, path: dir }); save();
        // qualquer projeto novo já nasce pronto pra continuar de outro PC/engine
        // (ver ensureMcpConfig/ensureProjectContinuity) -- sem isso só a pasta
        // interna do Coordenador ganhava as ferramentas MCP automaticamente.
        // projeto git (clonado ou registrado) j? traz as conven??es no repo:
        // escrever .mcp.json/opencode.json/handoff aqui sujaria o working tree.
        if (!fs.existsSync(path.join(dir, '.git'))) {
          ensureMcpConfig(dir);
          ensureProjectContinuity(dir);
        }
        let mirrorResult = null;
        if (b.mirror) {
          try { mirrorResult = await mirrorProjectToHome(name); rememberMirror(name, mirrorResult); }
          catch (e) { mirrorResult = { ok: false, error: String(e.message || e).slice(0, 500) }; }
        }
        return J({ ok: true, name, path: dir, mirror: mirrorResult });
      }
      if (u.pathname === '/api/browse' && req.method === 'GET') {
        const machine = u.searchParams.get('machine');
        if (machine) {
          // ver o Explorer de OUTRO PC sem trocar de link -- repassa pro
          // device certo usando o token dele (mesmo padrão de proxy já usado
          // pro DELETE/mover remoto de projeto e pra renomear device). Aceita
          // hostname OU dnsName, igual /api/run e /api/file.
          const dev = KNOWN.find(k => k.dnsName === machine || k.hostname === machine);
          if (!dev) return J({ error: 'dispositivo não conhecido' }, 404);
          const rp = u.searchParams.get('path');
          const rr = await relayDeviceCall(dev, 'browse', { path: rp || '' }, 20000);
          if (rr) {
            if (rr.status < 200 || rr.status >= 300) return J(rr.data && rr.data.error ? rr.data : { error: 'destino respondeu ' + rr.status }, rr.status >= 400 && rr.status < 600 ? rr.status : 502);
            return J(rr.data);
          }
          try {
            const r = await fetch(`https://${dev.dnsName}/api/browse${rp ? '?path=' + encodeURIComponent(rp) : ''}`, {
              headers: { Authorization: 'Bearer ' + dev.token },
              signal: AbortSignal.timeout(15000),
            });
            const j = await r.json().catch(() => ({}));
            if (!r.ok) return J({ error: j.error || ('destino respondeu ' + r.status) }, 502);
            return J(j);
          } catch (e) { return J({ error: String(e.message || e).slice(0, 200) }, 500) }
        }
        const p = u.searchParams.get('path');
        if (!p) {
          const roots = [{ name: 'pasta do usuário', path: os.homedir(), kind: 'home' }];
          if (WIN) {
            // "Acesso rápido" igual o Explorer do Windows -- pastas padrão do
            // perfil, só as que realmente existem (perfis minimos/redirecionados
            // podem não ter todas). O serviço roda como LocalSystem
            // (os.homedir() cai no profile vazio do sistema, não no seu) --
            // olha os perfis reais em C:\Users em vez de só o do processo.
            const quick = [
              ['Área de trabalho', 'Desktop', 'desktop'],
              ['Documentos', 'Documents', 'documents'],
              ['Downloads', 'Downloads', 'downloads'],
              ['Imagens', 'Pictures', 'pictures'],
              ['Música', 'Music', 'music'],
              ['Vídeos', 'Videos', 'videos'],
            ];
            const SKIP = new Set(['public', 'default', 'default user', 'all users', 'defaultapppool']);
            let users = [];
            try {
              users = fs.readdirSync('C:\\Users', { withFileTypes: true })
                .filter(e => e.isDirectory() && !SKIP.has(e.name.toLowerCase()))
                .map(e => path.join('C:\\Users', e.name));
            } catch {}
            if (!users.length) users = [os.homedir()];
            users.forEach(userHome => {
              const prefix = users.length > 1 ? path.basename(userHome) + ' – ' : '';
              quick.forEach(([name, folder, kind]) => {
                const full = path.join(userHome, folder);
                if (fs.existsSync(full)) roots.push({ name: prefix + name, path: full, kind });
              });
            });
            for (let c = 65; c <= 90; c++) {
              const letter = String.fromCharCode(c) + ':\\';
              if (fs.existsSync(letter)) roots.push({ name: String.fromCharCode(c) + ':', path: letter, kind: 'drive' });
            }
          } else {
            try { fs.readdirSync('/mnt').forEach(d => roots.push({ name: d.toUpperCase() + ':', path: '/mnt/' + d, kind: 'drive' })) } catch {}
          }
          return J({ path: '', dirs: roots });
        }
        const dir = path.resolve(p);
        try {
          const entries = fs.readdirSync(dir, { withFileTypes: true })
            .filter(e => e.name !== '.git' && e.name !== 'node_modules');
          const dirs = entries.filter(e => e.isDirectory())
            .map(e => { let modified = null; try { modified = fs.statSync(path.join(dir, e.name)).mtimeMs } catch {}; return { name: e.name, path: path.join(dir, e.name), modified } })
            .sort((a, b) => a.name.localeCompare(b.name));
          const files = entries.filter(e => e.isFile())
            .map(e => { let size = 0, modified = null; try { const st = fs.statSync(path.join(dir, e.name)); size = st.size; modified = st.mtimeMs } catch {}; return { name: e.name, path: path.join(dir, e.name), size, modified } })
            .sort((a, b) => a.name.localeCompare(b.name));
          return J({ path: dir, dirs, files });
        } catch (e) { return J({ error: String(e.message || e).slice(0, 200) }, 400) }
      }
      if (u.pathname === '/api/download' && req.method === 'GET') {
        const p = u.searchParams.get('path');
        if (!p) return J({ error: 'path obrigatório' }, 400);
        const machine = u.searchParams.get('machine');
        if (machine) {
          const dev = KNOWN.find(k => k.dnsName === machine || k.hostname === machine);
          if (!dev) return J({ error: 'dispositivo não conhecido' }, 404);
          if (dev.relay) {
            const rr = await relayDeviceCall(dev, 'download', { path: p }, 90000);
            if (!rr) return J({ error: 'bot relay offline' }, 503);
            if (rr.status < 200 || rr.status >= 300) return J(rr.data && rr.data.error ? rr.data : { error: 'destino respondeu ' + rr.status }, rr.status >= 400 && rr.status < 600 ? rr.status : 502);
            const buf = Buffer.from(String(rr.data.dataBase64 || ''), 'base64');
            res.writeHead(200, {
              'Content-Type': rr.data.contentType || 'application/octet-stream',
              'Content-Disposition': rr.data.contentDisposition || 'attachment',
              'Content-Length': buf.length,
            });
            res.end(buf);
            return;
          }
          try {
            const r = await fetch(`https://${dev.dnsName}/api/download?path=${encodeURIComponent(p)}`, {
              headers: { Authorization: 'Bearer ' + dev.token },
              signal: AbortSignal.timeout(120000),
            });
            if (!r.ok) { const j = await r.json().catch(() => ({})); return J({ error: j.error || ('destino respondeu ' + r.status) }, 502) }
            res.writeHead(200, {
              'Content-Type': r.headers.get('content-type') || 'application/octet-stream',
              'Content-Disposition': r.headers.get('content-disposition') || 'attachment',
            });
            Readable.fromWeb(r.body).pipe(res);
          } catch (e) { return J({ error: String(e.message || e).slice(0, 200) }, 500) }
          return;
        }
        const target = path.resolve(p);
        let st; try { st = fs.statSync(target) } catch { return J({ error: 'não encontrado' }, 404) }
        if (st.isFile()) {
          // abre antes de prometer um 200 -- um arquivo que o SO trava pra
          // leitura direta (ex: hive de registro em uso, como o SAM) falha
          // aqui com um erro limpo em vez de uma exceção não tratada no meio
          // do stream (que podia derrubar o processo inteiro do FORGE depois
          // de já ter mandado os headers). Confirmado numa revisão de segurança.
          fs.open(target, 'r', (err, fd) => {
            if (err) return J({ error: 'não foi possível ler o arquivo' }, 500);
            res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="' + encodeURIComponent(path.basename(target)) + '"', 'Content-Length': st.size });
            const rs = fs.createReadStream(target, { fd });
            rs.on('error', () => res.end());
            rs.pipe(res);
          });
          return;
        }
        if (st.isDirectory()) {
          const name = path.basename(target) + '.tar.gz';
          res.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Disposition': 'attachment; filename="' + encodeURIComponent(name) + '"' });
          const tar = spawn('tar', ['czf', '-', '-C', path.dirname(target), path.basename(target)]);
          tar.stdout.pipe(res);
          tar.on('error', () => res.end());
          return;
        }
        return J({ error: 'tipo não suportado' }, 400);
      }
      if (u.pathname === '/api/import' && req.method === 'POST') {
        // recebe um .tar.gz (vindo de outro FORGE, via /api/relay-send) e registra como projeto
        const name = (u.searchParams.get('name') || '').trim();
        if (!/^[\w-]{1,40}$/.test(name) || PROJECTS.some(p => p.name === name)) return J({ error: 'nome inválido ou já existe' }, 400);
        const dir = path.join(ROOT, name);
        fs.mkdirSync(dir, { recursive: true });
        const tar = spawn('tar', ['xzf', '-', '-C', dir, '--strip-components=1']);
        req.pipe(tar.stdin);
        tar.on('close', code => {
          if (code !== 0) return J({ error: 'falha ao extrair o pacote' }, 500);
          PROJECTS.push({ name, path: dir }); save();
          J({ ok: true });
        });
        tar.on('error', () => J({ error: 'tar indisponível' }, 500));
        return;
      }
      if (u.pathname === '/api/files-receive' && req.method === 'POST') {
        // recebe um arquivo OU pasta (vindo de outro FORGE, via /api/files/send
        // -- arrastar um ícone do Explorer até outro PC) e guarda em
        // RECEIVED_ROOT. Diferente de /api/import: nunca registra em
        // PROJECTS -- é só uma cópia solta, não uma unidade gerenciada.
        const rawName = (u.searchParams.get('name') || '').trim();
        const kind = u.searchParams.get('kind') === 'dir' ? 'dir' : 'file';
        const safeName = path.basename(rawName).slice(0, 200);
        if (!safeName || safeName === '.' || safeName === '..') return J({ error: 'nome inválido' }, 400);
        fs.mkdirSync(RECEIVED_ROOT, { recursive: true });
        let finalName = safeName, i = 1;
        while (fs.existsSync(path.join(RECEIVED_ROOT, finalName))) finalName = safeName + '-' + (i++);
        const dest = path.join(RECEIVED_ROOT, finalName);
        if (kind === 'dir') {
          fs.mkdirSync(dest, { recursive: true });
          const tar = spawn('tar', ['xzf', '-', '-C', dest, '--strip-components=1']);
          req.pipe(tar.stdin);
          tar.on('close', code => {
            if (code !== 0) return J({ error: 'falha ao extrair o pacote' }, 500);
            J({ ok: true, path: dest });
          });
          tar.on('error', () => J({ error: 'tar indisponível' }, 500));
          return;
        }
        const ws = fs.createWriteStream(dest);
        req.pipe(ws);
        ws.on('finish', () => J({ ok: true, path: dest }));
        ws.on('error', () => J({ error: 'falha ao salvar o arquivo' }, 500));
        return;
      }
      if (u.pathname === '/api/relay-send' && req.method === 'POST') {
        // o PC de origem empacota uma pasta local e entrega pro /api/import de outro FORGE --
        // chamada servidor-a-servidor (sem CORS), usando o token do destino que o celular já
        // tem salvo. Nenhum token fica guardado aqui, só passa por essa requisição.
        const b = await readBody(req);
        const srcPath = String(b.path || ''), targetUrl = String(b.targetUrl || '').replace(/\/$/, '');
        const targetToken = String(b.targetToken || ''), name = String(b.name || '').trim();
        if (!srcPath || !targetUrl || !targetToken || !/^[\w-]{1,40}$/.test(name)) return J({ error: 'parâmetros inválidos' }, 400);
        let st; try { st = fs.statSync(srcPath) } catch { return J({ error: 'pasta não encontrada' }, 404) }
        if (!st.isDirectory()) return J({ error: 'precisa ser uma pasta' }, 400);
        try {
          // node_modules é de longe o maior vilão de tamanho em qualquer
          // projeto JS/TS real (reproduzível com npm/bun install no
          // destino, não precisa viajar) -- exclui já evita a maior parte
          // do caso que derrubava o processo. O resto do problema era
          // acumular o .tar.gz inteiro num array de chunks + Buffer.concat
          // antes de mandar: pra uma pasta grande, isso sozinho já estoura
          // a memória do processo. Agora o stdout do tar vira o corpo do
          // fetch direto, streaming -- nunca fica tudo na memória de uma
          // vez, não importa o tamanho da pasta.
          const tar = spawn('tar', ['czf', '-', '--exclude=node_modules', '-C', path.dirname(srcPath), path.basename(srcPath)]);
          tar.on('error', (e) => { try { tar.stdout.destroy(e) } catch {} });
          const r = await fetch(targetUrl + '/api/import?name=' + encodeURIComponent(name), {
            method: 'POST',
            headers: { Authorization: 'Bearer ' + targetToken, 'Content-Type': 'application/gzip' },
            body: Readable.toWeb(tar.stdout),
            duplex: 'half',
          });
          const j = await r.json().catch(() => ({}));
          if (!r.ok) return J({ error: j.error || ('destino respondeu ' + r.status) }, 502);
          return J({ ok: true });
        } catch (e) { return J({ error: String(e.message || e).slice(0, 200) }, 500) }
      }
      if (u.pathname === '/api/files/send' && req.method === 'POST') {
        // arrastar um ícone de arquivo/pasta do Explorer até outro PC --
        // diferente de /transfer de projeto, isso é uma CÓPIA (não apaga a
        // origem): o Explorer navega o filesystem inteiro do usuário, não
        // só uma pasta gerenciada, então apagar sem pedir seria arriscado
        // demais. Pousa em RECEIVED_ROOT do destino via /api/files-receive.
        const b = await readBody(req);
        const srcPath = String(b.path || '');
        const toMachine = String(b.toMachine || '').trim();
        if (!srcPath || !toMachine) return J({ error: 'parâmetros inválidos' }, 400);
        const dev = KNOWN.find(k => k.dnsName === toMachine || k.hostname === toMachine);
        if (!dev) return J({ error: 'dispositivo não conhecido' }, 404);
        let st; try { st = fs.statSync(srcPath) } catch { return J({ error: 'não encontrado' }, 404) }
        const name = path.basename(srcPath);
        // bot relay: nao da pra abrir conexao HTTP nele; empacota (tar.gz se
        // pasta) e manda em base64 pelo tunel RPC do WS (rpc receive).
        if (dev.relay) {
          try {
            let kind = 'file', buf;
            if (st.isDirectory()) {
              kind = 'dir';
              const tar = spawn('tar', ['czf', '-', '--exclude=node_modules', '-C', path.dirname(srcPath), path.basename(srcPath)]);
              const chunks = [];
              let total = 0;
              for await (const c of tar.stdout) {
                total += c.length;
                if (total > 30 * 1024 * 1024) { try { tar.kill() } catch {}; return J({ error: 'pasta grande demais pro envio via relay (máx 30MB)' }, 413); }
                chunks.push(c);
              }
              buf = Buffer.concat(chunks);
            } else {
              if (st.size > 30 * 1024 * 1024) return J({ error: 'arquivo grande demais pro envio via relay (máx 30MB)' }, 413);
              buf = fs.readFileSync(srcPath);
            }
            const rr = await relayDeviceCall(dev, 'receive', { name, kind, dataBase64: buf.toString('base64') }, 150000);
            if (!rr) return J({ error: 'bot relay offline' }, 503);
            if (rr.status < 200 || rr.status >= 300) return J(rr.data && rr.data.error ? rr.data : { error: 'destino respondeu ' + rr.status }, rr.status >= 400 && rr.status < 600 ? rr.status : 502);
            return J(rr.data);
          } catch (e) { return J({ error: String(e.message || e).slice(0, 200) }, 500) }
        }
        try {
          if (st.isDirectory()) {
            const tar = spawn('tar', ['czf', '-', '--exclude=node_modules', '-C', path.dirname(srcPath), path.basename(srcPath)]);
            tar.on('error', (e) => { try { tar.stdout.destroy(e) } catch {} });
            const r = await fetch(`https://${dev.dnsName}/api/files-receive?name=${encodeURIComponent(name)}&kind=dir`, {
              method: 'POST',
              headers: { Authorization: 'Bearer ' + dev.token, 'Content-Type': 'application/gzip' },
              body: Readable.toWeb(tar.stdout),
              duplex: 'half',
            });
            const j = await r.json().catch(() => ({}));
            if (!r.ok) return J({ error: j.error || ('destino respondeu ' + r.status) }, 502);
            return J(j);
          }
          const rs = fs.createReadStream(srcPath);
          const r = await fetch(`https://${dev.dnsName}/api/files-receive?name=${encodeURIComponent(name)}&kind=file`, {
            method: 'POST',
            headers: { Authorization: 'Bearer ' + dev.token, 'Content-Type': 'application/octet-stream' },
            body: Readable.toWeb(rs),
            duplex: 'half',
          });
          const j = await r.json().catch(() => ({}));
          if (!r.ok) return J({ error: j.error || ('destino respondeu ' + r.status) }, 502);
          return J(j);
        } catch (e) { return J({ error: String(e.message || e).slice(0, 200) }, 500) }
      }
      const mMirror = u.pathname.match(/^\/api\/projects\/([\w-]+)\/mirror$/);
      if (mMirror && req.method === 'POST') {
        try {
          const out = await mirrorProjectToHome(mMirror[1]);
          rememberMirror(mMirror[1], out);
          return J(out);
        } catch (e) { return J({ error: String(e.message || e).slice(0, 600) }, e.status || 502); }
      }
      const m = u.pathname.match(/^\/api\/projects\/([\w-]+)$/);
      if (m && req.method === 'DELETE') {
        const p = PROJECTS.find(x => x.name === m[1]);
        if (!p) {
          if (!mcpCoordinator) return J({ error: 'projeto não existe' }, 404);
          // não existe nesta máquina -- pode viver em outro device do mesh
          // (a pessoa segurou o ícone dele no app sem trocar de PC pra
          // apagar/remover/encerrar sessão). Mesma resolução por alias que
          // /chat e /transfer já usam; o device remoto roda essa mesma
          // rota com o token dele, então reaplica inRoot() e tudo o mais aí.
          const mode = u.searchParams.get('mode') || '';
          try {
            const entries = await mcpCoordinator.listAllProjects({ token: TOKEN, port: PORT });
            const entry = entries.find(e => e.alias === m[1] && e.machine !== 'local');
            if (!entry) return J({ error: 'projeto não existe' }, 404);
            const r = await fetch(`https://${entry.machine}/api/projects/${encodeURIComponent(m[1])}?mode=${encodeURIComponent(mode)}`, {
              method: 'DELETE',
              headers: { Authorization: 'Bearer ' + entry.token },
              signal: AbortSignal.timeout(30000),
            });
            const j = await r.json().catch(() => ({}));
            if (!r.ok) return J({ error: j.error || ('destino respondeu ' + r.status) }, 502);
            return J(j);
          } catch (e) { return J({ error: String(e.message || e).slice(0, 200) }, 500) }
        }
        const mode = u.searchParams.get('mode'); // session | list | trash | hard
        if ((mode === 'trash' || mode === 'hard') && !inRoot(p.path))
          return J({ error: 'pasta fora de FORGE_ROOT: só é possível remover da lista' }, 403);
        sessions.killAll(p.name);
        if (mode === 'hard') fs.rmSync(p.path, { recursive: true, force: true });
        else if (mode === 'trash') moveToTrash(p);
        if (mode !== 'session') { PROJECTS = PROJECTS.filter(x => x !== p); save(); }
        return J({ ok: true });
      }
      const mChat = u.pathname.match(/^\/api\/projects\/([\w-]+)\/chat$/);
      if (mChat && req.method === 'POST') {
        if (!mcpCoordinator) return J({ error: 'chat de IA indisponível neste bot headless' }, 501);
        // "iniciar conversa" focado num projeto só -- a pessoa já sabe qual
        // (tocou no ícone dele), sem precisar que o Coordenador "adivinhe".
        // Reusa a mesma resolução/despacho que a ferramenta MCP dispatch já
        // usa (local via promptProject, remoto via /api/coordinator/prompt).
        const b = await readBody(req);
        const instruction = String(b.instruction || '');
        if (!instruction) return J({ error: 'instruction é obrigatória' }, 400);
        try {
          const entries = await mcpCoordinator.listAllProjects({ token: TOKEN, port: PORT });
          const entry = entries.find(e => e.alias === mChat[1]);
          if (!entry) return J({ error: 'projeto não encontrado' }, 404);
          const reply = await mcpCoordinator.dispatchToProject(entry, instruction, { token: TOKEN, port: PORT });
          return J({ reply });
        } catch (e) { return J({ error: String(e.message || e).slice(0, 300) }, 500) }
      }
      const mTransfer = u.pathname.match(/^\/api\/projects\/([\w-]+)\/transfer$/);
      if (mTransfer && req.method === 'POST') {
        if (!mcpCoordinator) return J({ error: 'transferência de projeto indisponível neste bot headless' }, 501);
        // arrastar um ícone de projeto até outro dispositivo -- diferente de
        // /api/relay-send (que só sabe mandar a PARTIR desta própria
        // máquina), isso funciona mesmo pra projeto que já vive em outra
        // máquina (via transferProjectTo, mesma lógica da ferramenta MCP
        // transfer_project).
        const b = await readBody(req);
        const toMachine = String(b.toMachine || '').trim();
        if (!toMachine) return J({ error: 'toMachine é obrigatório' }, 400);
        try {
          const entries = await mcpCoordinator.listAllProjects({ token: TOKEN, port: PORT });
          const entry = entries.find(e => e.alias === mTransfer[1]);
          if (!entry) return J({ error: 'projeto não encontrado' }, 404);
          const hostname = await mcpCoordinator.transferProjectTo(entry, toMachine, { token: TOKEN, port: PORT });
          return J({ ok: true, hostname });
        } catch (e) { return J({ error: String(e.message || e).slice(0, 300) }, 500) }
      }
    } catch (e) { return J({ error: String(e.message || e).slice(0, 200) }, 500); }
    if (u.pathname === '/api/device-name' && req.method === 'PUT') {
      const b = await readBody(req);
      const name = String(b.name || '').trim().slice(0, 40);
      if (!name) return J({ error: 'nome vazio' }, 400);
      const target = String(b.machine || b.dnsName || '').trim();
      if (target) {
        const dev = KNOWN.find(k => k.dnsName === target || k.hostname === target);
        if (!dev) return J({ error: 'dispositivo não conhecido' }, 404);
        const rr = await relayDeviceCall(dev, 'device-name', { name }, 20000);
        if (rr) {
          if (rr.status < 200 || rr.status >= 300) return J(rr.data && rr.data.error ? rr.data : { error: 'destino respondeu ' + rr.status }, rr.status >= 400 && rr.status < 600 ? rr.status : 502);
          return J(rr.data);
        }
        try {
          const r = await fetch(`https://${dev.dnsName}/api/device-name`, {
            method: 'PUT',
            headers: { Authorization: 'Bearer ' + dev.token, 'Content-Type': 'application/json' },
            body: JSON.stringify({ name }),
            signal: AbortSignal.timeout(15000),
          });
          const j = await r.json().catch(() => ({}));
          if (!r.ok) return J({ error: j.error || ('destino respondeu ' + r.status) }, 502);
          return J(j);
        } catch (e) { return J({ error: String(e.message || e).slice(0, 200) }, 500) }
      }
      fs.writeFileSync(NAME_FILE, name);
      void announceToPeers(); // propaga o novo nome pros outros já, sem esperar o ciclo de 1h
      return J({ ok: true, name });
    }
    if (u.pathname === '/api/check-updates' && req.method === 'POST') {
      // "atualizar agora" -- checkForUpdates() já roda sozinho no boot e a
      // cada poucos minutos, mas sem isso não tinha nenhum jeito de forçar
      // fora desse ciclo (era exatamente a reclamação original: toda
      // atualização minha exigia colar comando no PowerShell na mão).
      const b = await readBody(req).catch(() => ({}));
      const target = String((b && (b.machine || b.dnsName)) || '').trim();
      if (target) {
        const dev = KNOWN.find(k => k.dnsName === target || k.hostname === target);
        if (!dev) return J({ error: 'dispositivo não conhecido' }, 404);
        const rr = await relayDeviceCall(dev, 'check-updates', {}, 20000);
        if (rr) {
          if (rr.status < 200 || rr.status >= 300) return J(rr.data && rr.data.error ? rr.data : { error: 'destino respondeu ' + rr.status }, rr.status >= 400 && rr.status < 600 ? rr.status : 502);
          return J(rr.data);
        }
        try {
          const r = await fetch(`https://${dev.dnsName}/api/check-updates`, {
            method: 'POST',
            headers: { Authorization: 'Bearer ' + dev.token },
            signal: AbortSignal.timeout(15000),
          });
          const j = await r.json().catch(() => ({}));
          if (!r.ok) return J({ error: j.error || ('destino respondeu ' + r.status) }, 502);
          return J(j);
        } catch (e) { return J({ error: String(e.message || e).slice(0, 200) }, 500) }
      }
      if (PAUSE_UPDATE) return J({ ok: true, paused: true, reason: 'auto-update pausado (FORGE_PAUSE_UPDATE)' });
      void checkForUpdates(); // fire-and-forget -- se reiniciar o serviço, a resposta já foi
      return J({ ok: true, checking: true });
    }
    if (u.pathname === '/api/update-log' && req.method === 'GET') {
      // diagnóstico de uma atualização que falhou silenciosamente -- sem
      // isso só dava pra saber o motivo entrando na máquina via /api/exec.
      try { return send('text/plain', fs.readFileSync(UPDATE_LOG, 'utf8')) }
      catch { return send('text/plain', '(nenhum log ainda)') }
    }
    if (u.pathname === '/api/invite' && req.method === 'POST') {
      // Convite de PC novo direto no tailnet, sem navegador/QR. Dois modos:
      //  - "bot" (padrão): chave REUTILIZÁVEL, preauthorized, válida até 90
      //    dias. Como bot não tem MCP nem controla nada (só obedece piloto),
      //    um único ingresso reaproveitado em vários PCs é seguro. A chave
      //    fica em bot-join.json (0600) e é reexibida nos convites seguintes,
      //    então o "link do bot" não muda toda hora.
      //  - "pilot": chave de uso único, 1h -- como antes, pra um PC que também
      //    vai virar piloto (esse sim tem poder).
      // Sem TAILSCALE_API_KEY no .env deste piloto, cai no comando manual.
      // Doc: POST https://api.tailscale.com/api/v2/tailnet/{tailnet}/keys.
      const b = await readBody(req).catch(() => ({}));
      const mode = b.mode === 'pilot' ? 'pilot' : 'bot';
      const fresh = b.fresh === true; // "regenerar": ignora a chave salva
      const bust = Date.now();
      const installer = INSTALLER_URL + '?v=' + bust;
      const bootstrap = BOOTSTRAP_URL + '?v=' + bust;
      const psBoot = 'Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass -Force; [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; ';
      const single = s => "'" + String(s).replace(/'/g, "''") + "'";
      const winCmd = (key, headless) => key
        ? 'irm ' + installer + ' -OutFile "$env:TEMP\\forge-install.ps1"; & "$env:TEMP\\forge-install.ps1" -AuthKey ' + single(key) + (headless ? ' -Headless' : '')
        : headless
          ? psBoot + '& ([scriptblock]::Create((irm ' + installer + '))) -Headless'
          : psBoot + 'irm ' + installer + ' | iex';
      const linuxCmd = (key, headless) => key
        ? 'curl -fsSL ' + bootstrap + ' | sudo FORGE_AUTHKEY=' + single(key) + (headless ? ' FORGE_HEADLESS=1 bash' : ' bash')
        : 'curl -fsSL ' + bootstrap + (headless ? ' | sudo FORGE_HEADLESS=1 bash' : ' | sudo bash');
      const manual = {
        ok: true,
        configured: !!TS_API_KEY,
        mode,
        authKey: null,
        installCommand: winCmd(null, true),
        headlessCommand: winCmd(null, true),
        linuxCommand: linuxCmd(null, true),
        installerUrl: installer,
      };
      // Chave do bot salva localmente (bot-join.json): servida MESMO SEM
      // TAILSCALE_API_KEY, enquanto válida (>= 7 dias de folga). Assim o "link
      // do bot" é o mesmo em toda a malha -- basta distribuir esse arquivo.
      // Só GERAR/REGENERAR exige a API key (no piloto que emite).
      let saved = mode === 'bot' && !fresh ? loadBotKey() : null;
      if (saved && (!saved.key || !saved.expiresAt || (Date.parse(saved.expiresAt) - Date.now()) < 7 * 864e5)) saved = null;
      if (!TS_API_KEY && !saved) {
        return J(Object.assign({}, manual, {
          configured: false,
          warning: 'TAILSCALE_API_KEY não configurada nesta máquina -- o PC novo vai precisar do login/QR manual. Configure TAILSCALE_API_KEY no .env deste piloto pra entrar sem nenhum clique.',
        }));
      }
      if (!saved) {
        try {
          const create = { reusable: mode === 'bot', ephemeral: false, preauthorized: true };
          if (TS_AUTHKEY_TAGS.length) create.tags = TS_AUTHKEY_TAGS;
          const body = {
            capabilities: { devices: { create } },
            expirySeconds: mode === 'bot' ? TS_BOT_KEY_EXPIRY : TS_AUTHKEY_EXPIRY,
            description: mode === 'bot' ? 'forge-bot' : 'forge-pilot',
          };
          const r = await fetch('https://api.tailscale.com/api/v2/tailnet/' + encodeURIComponent(TS_TAILNET) + '/keys', {
            method: 'POST',
            headers: {
              Authorization: 'Basic ' + Buffer.from(TS_API_KEY + ':').toString('base64'),
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(15000),
          });
          const j = await r.json().catch(() => ({}));
          if (!r.ok || !j.key) {
            return J(Object.assign({}, manual, {
              configured: true,
              error: 'Tailscale recusou gerar a auth key (' + r.status + '): ' + (j.message || j.error || 'sem detalhe') + '. Caindo no link manual de sempre.',
            }), 502);
          }
          saved = { key: j.key, expiresAt: j.expires || null, reusable: mode === 'bot', mode, createdAt: Date.now() };
          if (mode === 'bot') saveBotKey(saved);
        } catch (e) {
          return J(Object.assign({}, manual, {
            configured: true,
            error: 'Falha falando com a API do Tailscale: ' + String(e.message || e).slice(0, 200) + '. Caindo no link manual de sempre.',
          }), 502);
        }
      }
      const headless = mode === 'bot';
      return J({
        ok: true,
        configured: true,
        mode,
        reusable: mode === 'bot',
        authKey: saved.key,
        expiresAt: saved.expiresAt,
        expirySeconds: mode === 'bot' ? TS_BOT_KEY_EXPIRY : TS_AUTHKEY_EXPIRY,
        installCommand: winCmd(saved.key, headless),
        headlessCommand: winCmd(saved.key, true),
        pilotCommand: winCmd(saved.key, false),
        linuxCommand: linuxCmd(saved.key, headless),
        linuxPilotCommand: linuxCmd(saved.key, false),
        installerUrl: installer,
      });
    }
    if (u.pathname === '/api/relay-invite' && req.method === 'POST') {
      // Convite de bot SEM Tailscale (ver startRelayClient/RELAY_PORT). Não
      // depende da API do Tailscale nem de nenhuma chave externa -- RELAY_KEY
      // é gerada e guardada localmente (relay-key.json). Único pré-requisito
      // que o código não pode fazer por você: o Funnel precisa estar
      // habilitado NA RELAY_PORT deste Servidor (uma vez só, na mão).
      const selfDns = await getSelfDns();
      const relayHome = selfDns ? (RELAY_SHARED_PORT ? `${selfDns}:${RELAY_SHARED_PORT}/relay` : `${selfDns}:${RELAY_PORT}`) : null;
      const installer = INSTALLER_URL + '?v=' + Date.now();
      const psBoot = 'Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass -Force; [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; ';
      const single = s => "'" + String(s).replace(/'/g, "''") + "'";
      const installCommand = relayHome
        ? psBoot + '& ([scriptblock]::Create((irm ' + installer + '))) -RelayHome ' + single(relayHome) + ' -RelayKey ' + single(RELAY_KEY)
        : null;
      return J({
        ok: true,
        relayHome,
        relayKey: RELAY_KEY,
        relayPort: RELAY_SHARED_PORT || RELAY_PORT,
        installCommand,
        installerUrl: installer,
        warning: relayHome ? null : ('não achei o endereço Tailscale deste Servidor -- rode "tailscale status" aqui e monte o endereço como <dnsname>:' + RELAY_PORT + ' na mão.'),
        funnelReminder: RELAY_SHARED_PORT
          // "serve" (em vez de "funnel") aqui derrubaria o Funnel inteiro
          // dessa porta -- achado na prática (ver handoff de 14/12): tirou
          // o Portal de Arquivos do ar sem querer. "funnel" com --set-path
          // liga/mantém o Funnel E adiciona o path, sem mexer nos outros
          // paths já configurados na mesma porta.
          ? ('pré-requisito único (uma vez, feito aqui no Servidor, com a porta ' + RELAY_SHARED_PORT + ' já funnelada): tailscale funnel --bg --set-path=/relay --https=' + RELAY_SHARED_PORT + ' http://127.0.0.1:' + PORT + '/relay')
          : ('pré-requisito único (uma vez, feito aqui no Servidor): tailscale funnel ' + RELAY_PORT),
      });
    }
    // pedidos em linguagem natural pro piloto operar a malha (ver runTask).
    // GET é barato de propósito: o app do celular faz polling enquanto a
    // tela de Pedidos está aberta e o push avisa se o app estiver fechado.
    if (u.pathname === '/api/agents' && req.method === 'GET') return J(agentView());
    if (u.pathname === '/api/agents' && req.method === 'POST') {
      const b = await readBody(req);
      const name = String(b.name || '').trim().slice(0, 40);
      const project = String(b.project || '').trim().slice(0, 64);
      if (!name || !project) return J({ error: 'name e project são obrigatórios' }, 400);
      if (!/^[\w .-]+$/.test(name)) return J({ error: 'nome inválido' }, 400);
      if (AGENTS.some(a => a.name.toLowerCase() === name.toLowerCase())) return J({ error: 'agente já existe' }, 409);
      const a = {
        name,
        project,
        machine: String(b.machine || 'local').trim().slice(0, 64) || 'local',
        role: String(b.role || '').trim().slice(0, 160),
        engine: String(b.engine || '').trim() === 'claude' ? 'claude' : 'opencode',
        tools: 'all',
        at: Date.now(),
      };
      AGENTS.push(a);
      try { saveAgents() } catch {}
      return J(agentView().find(x => x.name === a.name));
    }
    // editar/remover um agente existente pelo nome (PWA) -- mesma validação
    // de nome do POST; reaproveita AGENTS/saveAgents/agentView pra não ter
    // uma segunda fonte de verdade sobre a lista de agentes.
    const agentNameMatch = u.pathname.match(/^\/api\/agents\/([^/]+)$/);
    if (agentNameMatch && (req.method === 'PUT' || req.method === 'DELETE')) {
      let name = '';
      try { name = decodeURIComponent(agentNameMatch[1]).trim(); } catch { return J({ error: 'nome inválido' }, 400); }
      if (!name) return J({ error: 'nome obrigatório' }, 400);
      if (!/^[\w .-]+$/.test(name)) return J({ error: 'nome inválido' }, 400);
      const idx = AGENTS.findIndex(a => a.name.toLowerCase() === name.toLowerCase());
      if (idx === -1) return J({ error: 'agente não encontrado' }, 404);
      if (req.method === 'DELETE') {
        AGENTS.splice(idx, 1);
        try { saveAgents() } catch {}
        return J({ ok: true, removed: name });
      }
      const b = await readBody(req);
      const project = String(b.project || '').trim().slice(0, 64);
      if (!project) return J({ error: 'project é obrigatório' }, 400);
      const a = AGENTS[idx];
      a.project = project;
      a.machine = String(b.machine != null && b.machine !== '' ? b.machine : a.machine || 'local').trim().slice(0, 64) || 'local';
      a.role = String(b.role != null ? b.role : a.role || '').trim().slice(0, 160);
      if (b.engine != null) a.engine = String(b.engine).trim() === 'claude' ? 'claude' : 'opencode';
      try { saveAgents() } catch {}
      return J(agentView().find(x => x.name === a.name));
    }
    if (u.pathname === '/api/tasks' && req.method === 'GET') return J(TASKS);
    if (u.pathname === '/api/task' && req.method === 'POST') {
      const b = await readBody(req);
      const text = String(b.text || '').trim().slice(0, 2000);
      if (!text) return J({ error: 'pedido vazio' }, 400);
      // engine por pedido -- se não vier explícito, usa a preferência desta
      // máquina (getCoordinatorCli()); antes o Pedido sempre rodava via
      // opencode, ignorando até a config do próprio Coordenador.
      const engine = b.engine === 'claude' || b.engine === 'opencode' || b.engine === 'openclaw' ? b.engine : getCoordinatorCli();
      const t = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), at: Date.now(), text, machine: String(b.machine || '').trim().slice(0, 64), project: String(b.project || '').trim().slice(0, 64), agent: String(b.agent || '').trim().slice(0, 40), engine, status: 'queued' };
      TASKS.push(t);
      if (TASKS.length > TASKS_CAP) TASKS = TASKS.slice(-TASKS_CAP);
      saveTasks();
      // fila serial: dois pedidos ao mesmo tempo disputariam o mesmo diretório
      // de sessão e o mesmo `opencode serve`/processo `claude` -- um de cada
      // vez é previsível.
      taskQueue = taskQueue.then(() => runTask(t));
      return J(t);
    }
    // aprova ou nega uma ação que o pedido pausou pra perguntar (ver
    // AGUARDA_APROVACAO em operatorPrompt) -- continua a MESMA sessão
    // (sessionId guardado em runTask), nunca abre uma nova do zero.
    const mApprove = u.pathname.match(/^\/api\/task\/([\w-]+)\/approve$/);
    if (mApprove && req.method === 'POST') {
      const t = TASKS.find(x => x.id === mApprove[1]);
      if (!t) return J({ error: 'pedido não encontrado' }, 404);
      if (t.status !== 'waiting_approval') return J({ error: 'esse pedido não está esperando aprovação' }, 400);
      const b = await readBody(req).catch(() => ({}));
      await resumeTask(t, !!b.approved);
      return J(t);
    }
    if (u.pathname === '/api/coordinator-cli' && req.method === 'GET') {
      return J({ cli: getCoordinatorCli() });
    }
    if (u.pathname === '/api/coordinator-cli' && req.method === 'PUT') {
      const b = await readBody(req);
      const cli = b.cli === 'claude' ? 'claude' : 'opencode';
      fs.writeFileSync(CLI_FILE, cli);
      // a sessão do coordenador, uma vez spawnada, continua viva em
      // background mesmo depois que a pessoa "sai" da tela (ver comentário
      // no topo de sessions-native.js) -- sem matar aqui, trocar o CLI não
      // tinha efeito nenhum até o serviço reiniciar por outro motivo. Isso
      // mata a sessão atual; o cliente já conectado reconecta sozinho
      // (ws.onclose -> connectTermWs) e aí sim spawna com o CLI novo.
      sessions.killAll('coordinator');
      return J({ ok: true, cli });
    }
    if (u.pathname === '/api/stats') {
      const machine = u.searchParams.get('machine');
      if (machine) {
        // ver estatística de outro PC sem navegar pro link dele -- mesmo
        // proxy de sempre (resolve via KNOWN, repassa com o token do dono).
        const dev = KNOWN.find(k => k.dnsName === machine || k.hostname === machine);
        if (!dev) return J({ error: 'dispositivo não conhecido' }, 404);
        const rr = await relayDeviceCall(dev, 'stats', {}, 15000);
        if (rr) {
          if (rr.status < 200 || rr.status >= 300) return J(rr.data && rr.data.error ? rr.data : { error: 'destino respondeu ' + rr.status }, rr.status >= 400 && rr.status < 600 ? rr.status : 502);
          return J(rr.data);
        }
        try {
          const r = await fetch(`https://${dev.dnsName}/api/stats`, {
            headers: { Authorization: 'Bearer ' + dev.token },
            signal: AbortSignal.timeout(8000),
          });
          const j = await r.json();
          if (!r.ok) return J({ error: j.error || ('destino respondeu ' + r.status) }, 502);
          return J(j);
        } catch (e) { return J({ error: String(e.message || e).slice(0, 200) }, 500) }
      }
      return send('application/json', JSON.stringify({
        cpu: cpuPercent(),
        mem: (1 - os.freemem() / os.totalmem()) * 100, up: os.uptime(), host: getDeviceName(),
        screen: !WIN, // tela remota (Xvfb/xdotool) so existe no motor Linux por enquanto
        desktop: isDesktopInstalled(), // Coordenador só aparece quando isso é true
        // pedido do usuário em 28/11: mostrar na PWA "atualizado há X" por
        // PC, sem precisar ser número de versão -- mtime do próprio
        // server.js já serve (o auto-update sobrescreve o arquivo, o que
        // reseta o mtime pra "agora" sozinho, sem precisar de git/commit
        // hash, que nem existe na instalação real -- só no repo-fonte).
        updatedAt: getUpdatedAt(),
      }));
    }
  }
  send('text/plain', 'not found', 404);
});

const wss = new WebSocketServer({ noServer: true });
srv.on('upgrade', (req, sock, head) => {
  const pt = previewTarget(req); // websocket (HMR) do site em preview
  if (pt) {
    if (!cookieOk(req)) return sock.destroy();
    const up = net.connect(pt.port, '127.0.0.1', () => {
      up.write(`${req.method} ${pt.rest} HTTP/1.1\r\n` + Object.entries(fwd(req, pt.port)).map(([k, v]) => k + ': ' + v).join('\r\n') + '\r\n\r\n');
      up.write(head); sock.pipe(up).pipe(sock);
    });
    up.on('error', () => sock.destroy()); sock.on('error', () => up.destroy());
    return;
  }
  const upPath = new URL(req.url, 'http://x').pathname;
  if (upPath === '/relay/ws') {
    relayWss.handleUpgrade(req, sock, head, ws => {
      const timeout = setTimeout(() => ws.close(), 5000);
      ws.once('message', m => {
        clearTimeout(timeout);
        let a; try { a = JSON.parse(m); } catch { return ws.close(); }
        if (a.t !== 'bot-relay') return ws.close();
        botRelayHello(ws, a);
      });
    });
    return;
  }
  if (upPath !== '/ws') return sock.destroy();
  wss.handleUpgrade(req, sock, head, attach);
});

// pasta de trabalho fixa do coordenador -- não é um projeto que aparece
// em PROJECTS/explorer, é interna do próprio FORGE.
const COORD_DIR = path.join(ROOT, '.coordinator');

// Garante (idempotente, sem apagar outras entradas que a pessoa já tenha
// configurado ali) que a pasta do coordenador tenha os dois formatos de
// config de MCP remoto apontando pro /mcp deste próprio FORGE -- é isso
// que dá ao opencode oficial/Claude Code as ferramentas do coordenador,
// sem precisar de nenhum fork nem `--agent` especial.
function mergeJsonFile(filePath, mutate) {
  let data = {};
  try { data = JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch {}
  mutate(data);
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
}
// Mesma lógica, mas pra QUALQUER diretório de projeto (não só o do
// coordenador) -- registrada em ensureProjectContinuity() abaixo, pra uma
// sessão normal (opencode/claude aberta direto na pasta do projeto, sem
// passar pelo Coordenador) já nascer com as mesmas ferramentas MCP.
function ensureMcpConfig(dir, scopeToken) {
  // sessão de agente leva ?scope=<token> -- é o único jeito de o /mcp
  // (mesmo processo, ctx fixo) saber que aquela conexão pertence a um
  // agente e quais projeto/máquina ela pode tocar. Sem token, a URL é
  // exatamente a de antes (Pedido livre / projeto sem agente).
  const url = `http://127.0.0.1:${PORT}/mcp` + (scopeToken ? `?scope=${encodeURIComponent(scopeToken)}` : '');
  const headers = { Authorization: `Bearer ${TOKEN}` };
  try {
    mergeJsonFile(path.join(dir, 'opencode.json'), (data) => {
      data.mcp = data.mcp || {};
      data.mcp['sploit-forge'] = { type: 'remote', url, headers };
    });
  } catch {}
  try {
    mergeJsonFile(path.join(dir, '.mcp.json'), (data) => {
      data.mcpServers = data.mcpServers || {};
      data.mcpServers['sploit-forge'] = { type: 'http', url, headers };
    });
  } catch {}
}
const ensureCoordinatorMcpConfig = () => ensureMcpConfig(COORD_DIR);
const ensureAgentMcpConfig = (agent) => ensureMcpConfig(agentCoordDir(agent), agentScopeToken(agent.name));
// só um Pedido com t.agent EXPLÍCITO e resolvível ganha pasta/escopo próprios;
// qualquer outro (inclusive projeto sem agente) cai no COORD_DIR global,
// idêntico ao comportamento anterior -- zero regressão no fluxo livre.
const taskScopedAgent = (t) => (t && t.agent ? agentFor(t.agent, null) : null);
const taskCoordDir = (t) => { const a = taskScopedAgent(t); return a ? agentCoordDir(a) : COORD_DIR; };

// Convenção de continuidade entre PCs/engines: AGENTS.md (opencode) e
// CLAUDE.md (Claude Code) são lidos automaticamente por cada CLI ao abrir
// uma sessão na pasta -- em vez de inventar um mecanismo próprio, só
// ensina essa regra ali (idempotente via marcador, nunca sobrescreve
// conteúdo que a pessoa já tenha escrito no arquivo). `.sploit-handoff.md`
// é o bilhete de verdade: a única "memória" que atravessa PC e engine,
// porque é um arquivo normal do projeto (viaja com git pull/push).
const HANDOFF_MARKER = 'Continuidade entre PCs (Sploit-Forge)';
function ensureProjectContinuity(dir) {
  try {
    const note = path.join(dir, '.sploit-handoff.md');
    if (!fs.existsSync(note)) {
      fs.writeFileSync(note, '# Handoff\n\n(sem sessão anterior ainda -- a primeira sessão que rodar aqui escreve o que fez.)\n');
    }
  } catch {}
  const block = [
    `## ${HANDOFF_MARKER}`,
    '',
    'Este projeto pode ser trabalhado em mais de um PC da malha Sploit-Forge',
    '(ex: Casa, Escritório), por engines diferentes (opencode ou Claude Code).',
    '',
    '- No INÍCIO de qualquer sessão: leia `.sploit-handoff.md` (se existir) pra',
    '  saber onde a última sessão parou. Se este projeto for um repositório git',
    '  com remote configurado, dê `git pull` antes de começar.',
    '- No FIM de qualquer sessão (ou de qualquer pedido que mudou algo):',
    '  reescreva `.sploit-handoff.md` com data/hora, o que foi feito, estado',
    '  atual e o próximo passo. Se houve mudança de código e existe remote',
    '  git, comite e dê `git push`.',
    '- Nunca pule esses dois passos -- é assim que a pessoa consegue continuar',
    '  o mesmo projeto de outro PC ou do celular depois.',
  ].join('\n');
  appendConventionBlock(dir, HANDOFF_MARKER, block);
  appendConventionBlock(dir, MESH_MEMORY_MARKER, meshMemoryBlock());
}
// idempotente (via marcador) em AGENTS.md (opencode) + CLAUDE.md (Claude
// Code) -- os dois lidos automaticamente por cada CLI, nunca apaga nada
// que a pessoa já tenha escrito ali.
function appendConventionBlock(dir, marker, block) {
  for (const fname of ['AGENTS.md', 'CLAUDE.md']) {
    try {
      const p = path.join(dir, fname);
      const existing = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
      if (!existing.includes(marker)) fs.writeFileSync(p, (existing ? existing.replace(/\s+$/, '') + '\n\n' : '') + block + '\n');
    } catch {}
  }
}
// Memória da malha: diferente do .sploit-handoff.md (que é POR projeto),
// isso é um fato/decisão que vale pra QUALQUER projeto da malha --
// convenção, limitação de API, peculiaridade de hardware de algum PC
// específico, etc. Vive dentro do projeto "sploit" (MESH_MEMORY.md, na
// raiz do repo) porque esse já é o primeiro projeto registrado e já
// sincroniza sozinho via git -- nenhuma infraestrutura nova, só mais uma
// convenção em cima do read_file/write_file que o MCP já tem.
const MESH_MEMORY_MARKER = 'Memória da malha (Sploit-Forge)';
function meshMemoryBlock() {
  return [
    `## ${MESH_MEMORY_MARKER}`,
    '',
    'Além do bilhete deste projeto (.sploit-handoff.md), existe uma memória',
    'COMPARTILHADA entre TODOS os projetos da malha: `MESH_MEMORY.md`, na raiz',
    'do projeto "sploit" (ache o caminho/máquina dele com a ferramenta MCP',
    'list_projects -- pode estar neste PC ou em outro).',
    '',
    '- No INÍCIO de um trabalho que pareça não ser específico só deste projeto',
    '  (ex: uma API externa, uma peculiaridade de algum PC/hardware, uma',
    '  convenção de equipe): leia esse `MESH_MEMORY.md` (via read_file, com',
    '  `machine` se o projeto sploit estiver em outro PC) antes de agir.',
    '- Se aprender algo que vale pra qualquer projeto/PC da malha (não só',
    '  este): adicione uma linha curta lá (via edit_file, só acrescentando --',
    '  nunca reescreva o arquivo inteiro nem apague o que já tem).',
    '- Só vale a pena registrar ali o que é genuinamente reaproveitável fora',
    '  deste projeto -- detalhe específico demais fica só no handoff local.',
  ].join('\n');
}

// Terminal de verdade (opencode/claude/shell) é um WebSocket preso à
// máquina que roda o pty (sessions-native.js/sessions-tmux.js) -- antes,
// abrir isso num projeto de OUTRO device só dava navegando pro link
// daquele PC (trocar de token/origem). Aqui esta própria máquina abre uma
// SEGUNDA conexão WS pro /ws de lá (com o token DAQUELE device, nunca o
// nosso) e só repassa as mensagens dos dois lados sem entender o
// conteúdo -- mesmo protocolo client->server (JSON {t:'i'|'r'}) e
// server->client (string crua) de sempre, então repassar é só espelhar
// `message` de um lado pro outro.
function relayWs(ws, a) {
  const dev = KNOWN.find(k => k.dnsName === a.machine || k.hostname === a.machine);
  if (!dev || !dev.token) { ws.send('\r\n\x1b[31m[relay: dispositivo não conhecido]\x1b[0m\r\n'); return ws.close(); }
  // bot relay nao tem dnsName: quem tem o canal /ws dele aberto e o gateway
  // (relayVia). O auth vai com o token do GATEWAY e machine=hostname do bot.
  let target = dev.dnsName, token = dev.token;
  if (dev.relay) {
    if (RELAY_BOTS.has(dev.hostname)) return relayThroughBot(ws, RELAY_BOTS.get(dev.hostname), a);
    const gw = KNOWN.find(k => !k.relay && (k.dnsName === dev.relayVia || k.hostname === dev.relayVia));
    if (!gw || !gw.dnsName) {
      if (selfDnsCache.value && dev.relayVia === selfDnsCache.value) ws.send('\r\n\x1b[31m[relay: bot relay offline agora (canal reconectando) -- tente de novo em instantes]\x1b[0m\r\n');
      else ws.send('\r\n\x1b[31m[relay: bot relay sem gateway conhecido (relayVia vazio)]\x1b[0m\r\n');
      return ws.close();
    }
    target = gw.dnsName; token = gw.token;
  }
  if (!target) { ws.send('\r\n\x1b[31m[relay: dispositivo sem endereço]\x1b[0m\r\n'); return ws.close(); }
  let up;
  try { up = new WSClient('wss://' + target + '/ws'); }
  catch (e) { ws.send('\r\n\x1b[31m[relay: ' + String(e.message || e).slice(0, 200) + ']\x1b[0m\r\n'); return ws.close(); }
  const closeBoth = () => { try { up.close() } catch {}; try { ws.close() } catch {} };
  const authFrame = dev.relay
    ? { t: 'a', token, machine: dev.hostname, project: a.project, mode: a.mode, cols: a.cols, rows: a.rows }
    : { t: 'a', token, project: a.project, mode: a.mode, cols: a.cols, rows: a.rows };
  up.on('open', () => up.send(JSON.stringify(authFrame)));
  up.on('message', raw => ws.readyState === 1 && ws.send(raw));
  up.on('error', e => { if (ws.readyState === 1) ws.send('\r\n\x1b[31m[relay: ' + String(e.message || e).slice(0, 200) + ']\x1b[0m\r\n'); closeBoth(); });
  up.on('close', closeBoth);
  ws.on('message', raw => up.readyState === 1 && up.send(raw));
  ws.on('close', closeBoth);
  ws.on('error', closeBoth);
}
// --- relay via Servidor (sem Tailscale no bot) -------------------------------
// Bot sem Tailscale não tem dnsName pra ninguém discar pra ele -- em vez
// disso É O BOT quem disca pra fora, uma vez, pro endereço fixo e já
// público do Servidor (Tailscale Funnel que já existe hoje). Esse socket
// fica aberto e é multiplexado por sessionId (campo `id`): cada terminal
// aberto por um piloto nesse bot vira um `{t:'open',id,...}` descendo por
// esse MESMO socket, e os bytes de cada sessão sobem/descem com `{t:'d',
// id,d}` -- nenhuma mudança no protocolo cliente<->servidor de sempre
// (sessions-native.js/index.html), só um envelope por cima.
const RELAY_BOTS = new Map(); // hostname -> ws (bot conectado, canal vivo)
function botRelayHello(ws, a) {
  const dev = KNOWN.find(k => k.relay && safeEq(k.token, a.token));
  if (!dev) { try { ws.close() } catch {}; return; }
  const newHost = String(a.hostname || '').trim().slice(0, 64);
  if (newHost && newHost !== dev.hostname) {
    for (const [h, w] of [...RELAY_BOTS]) if (w === ws) RELAY_BOTS.delete(h);
    dev.hostname = newHost;
    saveKnown();
  }
  RELAY_BOTS.set(dev.hostname, ws);
  ws._projects = Array.isArray(a.projects) ? a.projects.slice(0, 50) : [];
  const pending = new Map(); // id -> ws do piloto esperando essa sessão
  ws._pending = pending;
  ws._rpc = new Map(); // id -> { resolve, timer } de /api/run, /api/file, /api/browse
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.t === 'rpc-res') {
      const q = ws._rpc.get(m.id);
      if (q) { ws._rpc.delete(m.id); clearTimeout(q.timer); q.resolve({ status: m.status || 200, data: m.data || {} }); }
      return;
    }
    const p = pending.get(m.id);
    if (!p || p.readyState !== 1) return;
    if (m.t === 'd') p.send(m.d);
    else if (m.t === 'close') { pending.delete(m.id); try { p.close() } catch {} }
  });
  const cleanup = () => {
    for (const [h, w] of [...RELAY_BOTS]) if (w === ws) RELAY_BOTS.delete(h);
    pending.forEach(p => { try { p.close() } catch {} });
    pending.clear();
    ws._rpc.forEach(q => { clearTimeout(q.timer); q.resolve({ status: 503, data: { error: 'bot relay desconectou' } }); });
    ws._rpc.clear();
  };
  ws.on('close', cleanup);
  ws.on('error', cleanup);
  // outros pilotos da malha precisam saber que este bot relay existe (e que
  // quem alcança é este gateway) -- ver pushRelayDevicesTo.
  void pushRelayDevicesToPeers();
}
let relaySessionSeq = 0;
// mesma forma de relayWs (pilote abre terminal num device remoto), mas o
// "remoto" aqui não é discável -- é o canal que O PRÓPRIO BOT já deixou
// aberto (botRelayHello acima). Em vez de abrir uma conexão nova pro
// device, pede pro device abrir a sessão e casa as duas pontas pelo id.
function relayThroughBot(ws, botWs, a) {
  const id = 'r' + (++relaySessionSeq) + '-' + Date.now();
  botWs._pending.set(id, ws);
  const send = frame => { if (botWs.readyState === 1) botWs.send(JSON.stringify(frame)); };
  send({ t: 'open', id, project: a.project, mode: a.mode, cols: a.cols, rows: a.rows });
  ws.on('message', raw => send({ t: 'd', id, d: String(raw) }));
  ws.on('close', () => { botWs._pending.delete(id); send({ t: 'close', id }); });
  ws.on('error', () => { botWs._pending.delete(id); send({ t: 'close', id }); });
}
// --- controle remoto de bot relay (sem projeto/Tailscale) --------------------
// Bot relay só tem UM canal aberto (o WS acima). Até aqui ele só servia pra
// terminal multiplexado, que exige um projeto cadastrado no bot -- mas um
// bot headless pode não ter projeto nenhum: é só um PC pra ser controlado.
// Estas funções levam /api/run, /api/file e /api/browse pelo mesmo WS: direto
// quando o bot está conectado NESTA máquina (o gateway), ou repassando pro
// gateway via relayVia quando quem pergunta é outro piloto da malha (ex:
// Escritório -> Servidor -> bot).
let relayRpcSeq = 0;
function relayBotRpc(botWs, rpc, payload, timeoutMs) {
  return new Promise(resolve => {
    if (!botWs || botWs.readyState !== 1 || !botWs._rpc) return resolve({ status: 503, data: { error: 'bot relay offline' } });
    const id = 'q' + (++relayRpcSeq) + '-' + Date.now();
    const timer = setTimeout(() => {
      botWs._rpc.delete(id);
      resolve({ status: 504, data: { error: 'bot relay não respondeu a tempo' } });
    }, timeoutMs);
    botWs._rpc.set(id, { resolve, timer });
    try { botWs.send(JSON.stringify({ t: 'rpc', id, rpc, ...payload })); }
    catch (e) { clearTimeout(timer); botWs._rpc.delete(id); resolve({ status: 503, data: { error: String(e.message || e).slice(0, 200) } }); }
  });
}
function relayApplyRename(dev, payload, rr) {
  if (!dev || !dev.relay || !rr || rr.status < 200 || rr.status >= 300 || !rr.data || !rr.data.ok || !payload || !payload.name) return;
  if (!KNOWN.includes(dev)) return; // entrada j\u00e1 substitu\u00edda por announce/push (outro piloto aplicou antes)
  const nn = String(payload.name).trim().slice(0, 64);
  if (!nn || nn === dev.hostname) return;
  const oldName = dev.hostname;
  for (const [h, w] of [...RELAY_BOTS]) if (h === oldName) { RELAY_BOTS.delete(h); RELAY_BOTS.set(nn, w); }
  KNOWN = KNOWN.filter(k => k === dev || !(k.relay && k.hostname === nn));
  dev.hostname = nn;
  dev.announcedAt = Date.now();
  try { saveKnown() } catch {}
  if (RELAY_BOTS.has(nn)) void pushRelayDevicesToPeers();
}
async function relayDeviceCall(dev, rpc, payload, timeoutMs) {
  if (!dev || !dev.relay) return null;
  let rr = null;
  const botWs = RELAY_BOTS.get(dev.hostname);
  if (botWs) rr = await relayBotRpc(botWs, rpc, payload, timeoutMs);
  else if (dev.relayVia) {
    const gw = KNOWN.find(k => !k.relay && (k.dnsName === dev.relayVia || k.hostname === dev.relayVia));
    if (gw && gw.dnsName) {
      try {
        const r = await fetch(`https://${gw.dnsName}/api/relay-call`, {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + gw.token, 'Content-Type': 'application/json' },
          body: JSON.stringify({ hostname: dev.hostname, rpc, payload, timeoutMs }),
          signal: AbortSignal.timeout(timeoutMs + 5000),
        });
        const j = await r.json().catch(() => null);
        rr = (j && typeof j.status === 'number') ? j : { status: 502, data: { error: 'gateway respondeu ' + r.status } };
      } catch (e) { rr = { status: 500, data: { error: String(e.message || e).slice(0, 200) } }; }
    }
  }
  if (!rr) rr = { status: 503, data: { error: 'bot relay offline (canal n\u00e3o est\u00e1 aberto agora)' } };
  if (rpc === 'device-name') relayApplyRename(dev, payload, rr);
  return rr;
}
async function pushRelayDevicesTo(peer, selfDnsArg) {
  let selfDns = selfDnsArg || '';
  if (!selfDns) { try { selfDns = await getSelfDns(); } catch {} }
  if (!selfDns) return;
  const urls = [];
  if (peer && peer.dnsName && peer.dnsName !== selfDns) urls.push(`https://${peer.dnsName}/api/announce`);
  if (peer && peer.lanIp) urls.push(`http://${peer.lanIp}:${PORT}/api/announce`);
  if (!urls.length) return;
  for (const [hostname, ws] of RELAY_BOTS) {
    if (ws.readyState !== 1) continue;
    const d = KNOWN.find(k => k.relay && k.hostname === hostname);
    if (!d) continue;
    if (d.relayVia !== selfDns) { d.relayVia = selfDns; saveKnown(); }
    const body = JSON.stringify({ hostname: d.hostname, token: d.token, relay: true, pilot: false, relayVia: selfDns });
    for (const url of urls) {
      try { await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal: AbortSignal.timeout(4000) }); break; } catch {}
    }
  }
}
async function pushRelayDevicesToPeers() {
  let selfDns = '';
  try { selfDns = await getSelfDns(); } catch {}
  if (!selfDns) return;
  await Promise.all(KNOWN.filter(k => !k.relay && k.dnsName && k.dnsName !== selfDns).map(k => pushRelayDevicesTo(k, selfDns)));
}
let relayOnlineCache = { at: 0, key: '', value: new Set() };
async function relayOnlineViaGateway(dev) {
  const gw = KNOWN.find(k => !k.relay && (k.dnsName === dev.relayVia || k.hostname === dev.relayVia));
  if (!gw || !gw.dnsName) return false;
  const key = gw.dnsName;
  if (relayOnlineCache.key !== key || Date.now() - relayOnlineCache.at > 3000) {
    let hosts = [];
    try {
      const r = await fetch(`https://${gw.dnsName}/api/relay-bots`, { headers: { Authorization: 'Bearer ' + gw.token }, signal: AbortSignal.timeout(2500) });
      if (r.ok) hosts = await r.json();
    } catch {}
    relayOnlineCache = { at: Date.now(), key, value: new Set(Array.isArray(hosts) ? hosts : []) };
  }
  return relayOnlineCache.value.has(dev.hostname);
}
// --- fim relay via Servidor ---------------------------------------------------

function attach(ws) {
  const timeout = setTimeout(() => ws.close(), 5000);
  ws.once('message', m => {
    clearTimeout(timeout);
    let a; try { a = JSON.parse(m); } catch { return ws.close(); }
    if (a.t === 'bot-relay') return botRelayHello(ws, a);
    if (a.t !== 'a' || !ok(a.token)) return ws.close();
    if (a.machine) {
      const relayed = RELAY_BOTS.get(a.machine);
      if (relayed) return relayThroughBot(ws, relayed, a);
      return relayWs(ws, a);
    }
    if (a.mode === 'coordinator') {
      if (!isDesktopInstalled()) return ws.close();
      fs.mkdirSync(COORD_DIR, { recursive: true });
      ensureCoordinatorMcpConfig();
      return sessions.attachWs(ws, { name: 'coordinator', path: COORD_DIR }, 'coordinator', a.cols, a.rows, notify, getCoordinatorCli());
    }
    const p = PROJECTS.find(x => x.name === a.project);
    if (!p) return ws.close();
    sessions.attachWs(ws, p, a.mode, a.cols, a.rows, notify);
  });
}

// --- lado do bot: disca pra fora, uma vez, pro Servidor (FORGE_RELAY_HOME) --
// Alternativa ao Tailscale pra PC de funcionário: em vez de entrar numa
// malha onde todo mundo vê todo mundo, o bot só sabe UM endereço (o do
// Servidor, já público via Tailscale Funnel) e é ELE quem liga pra lá --
// nunca fica esperando conexão de ninguém, não precisa de IP público
// próprio nem client de VPN instalado. Se cair, reconecta sozinho com
// backoff (mesmo padrão de connectTermWs no index.html).
function makeMuxWs(send, id, onClose) {
  const handlers = { message: [], close: [] };
  const w = {
    readyState: 1,
    send: d => send({ t: 'd', id, d }),
    close: () => { if (w.readyState !== 1) return; w.readyState = 3; send({ t: 'close', id }); onClose(); handlers.close.forEach(fn => fn()); },
    on: (ev, fn) => { if (handlers[ev]) handlers[ev].push(fn); },
    _emit: (ev, arg) => handlers[ev] && handlers[ev].forEach(fn => fn(arg)),
  };
  return w;
}
let relayKick = null; // forca reconexao do canal relay (usado apos renomear o bot)
function startRelayClient() {
  const home = String(process.env.FORGE_RELAY_HOME || '').trim().replace(/\/+$/, '');
  if (!home) return;
  const sessionsByid = new Map();
  let attempt = 0;
  function connect() {
    fetch('https://' + home + '/api/announce', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hostname: getDeviceName(), token: TOKEN, relay: true, pilot: false, relayKey: process.env.FORGE_RELAY_KEY || '' }),
    }).catch(() => {}).finally(() => {
      let up;
      try { up = new WSClient('wss://' + home + '/ws'); }
      catch { return scheduleRetry(); }
      relayKick = () => { try { up.close(); } catch {} };
      up.on('open', () => {
        attempt = 0;
        const projects = PROJECTS.map(p => ({ name: p.name, path: p.path }));
        up.send(JSON.stringify({ t: 'bot-relay', token: TOKEN, hostname: getDeviceName(), projects }));
      });
      up.on('message', raw => {
        let m; try { m = JSON.parse(raw); } catch { return; }
        if (m.t === 'open') {
          const send = frame => { if (up.readyState === 1) up.send(JSON.stringify(frame)); };
          const fakeWs = makeMuxWs(send, m.id, () => sessionsByid.delete(m.id));
          sessionsByid.set(m.id, fakeWs);
          const p = PROJECTS.find(x => x.name === m.project);
          if (!p) {
            // bot headless pode não ter projeto nenhum -- "é só um PC pra ser
            // controlado". Só cai no shell padrão quando NENHUM projeto foi
            // pedido; projeto com nome errado continua avisando (não esconde erro de digitação).
            if (String(m.project || '').trim()) {
              fakeWs.send('\r\n\x1b[31m[relay: projeto não encontrado neste bot]\x1b[0m\r\n');
              fakeWs.close();
              return;
            }
            sessions.attachWs(fakeWs, { name: 'shell', path: ROOT }, m.mode, m.cols, m.rows, notify);
            return;
          }
          sessions.attachWs(fakeWs, p, m.mode, m.cols, m.rows, notify);
        } else if (m.t === 'rpc') {
          // /api/run, /api/file e /api/browse de um piloto roteados pelo
          // gateway: executa localmente no próprio /api deste bot (mesma
          // lógica/validação de sempre) e devolve o JSON pelo WS.
          const send = frame => { if (up.readyState === 1) up.send(JSON.stringify(frame)); };
          (async () => {
            let res;
            try {
              const headers = { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' };
              if (m.rpc === 'run') {
                const r = await fetch(`http://127.0.0.1:${PORT}/api/run`, {
                  method: 'POST', headers,
                  body: JSON.stringify({ cmd: m.cmd, cwd: m.cwd, timeout: m.timeout }),
                  signal: AbortSignal.timeout(Math.min(+m.timeout || 120000, 600000) + 10000),
                });
                res = { status: r.status, data: await r.json().catch(() => ({})) };
              } else if (m.rpc === 'file') {
                const r = await fetch(`http://127.0.0.1:${PORT}/api/file`, {
                  method: 'POST', headers,
                  body: JSON.stringify({ op: m.op, path: m.path, content: m.content, old: m.old, new: m.new, all: m.all }),
                  signal: AbortSignal.timeout(60000),
                });
                res = { status: r.status, data: await r.json().catch(() => ({})) };
              } else if (m.rpc === 'browse') {
                const r = await fetch(`http://127.0.0.1:${PORT}/api/browse${m.path ? '?path=' + encodeURIComponent(m.path) : ''}`, { headers, signal: AbortSignal.timeout(15000) });
                res = { status: r.status, data: await r.json().catch(() => ({})) };
              } else if (m.rpc === 'stats') {
                const r = await fetch(`http://127.0.0.1:${PORT}/api/stats`, { headers, signal: AbortSignal.timeout(10000) });
                res = { status: r.status, data: await r.json().catch(() => ({})) };
              } else if (m.rpc === 'check-updates') {
                const r = await fetch(`http://127.0.0.1:${PORT}/api/check-updates`, { method: 'POST', headers, body: '{}', signal: AbortSignal.timeout(10000) });
                res = { status: r.status, data: await r.json().catch(() => ({})) };
              } else if (m.rpc === 'device-name') {
                const r = await fetch(`http://127.0.0.1:${PORT}/api/device-name`, { method: 'PUT', headers, body: JSON.stringify({ name: m.name }), signal: AbortSignal.timeout(10000) });
                res = { status: r.status, data: await r.json().catch(() => ({})) };
                // (sem kick: o gateway/peer renomeiam na hora em relayDeviceCall)
              } else if (m.rpc === 'download') {
                const r = await fetch(`http://127.0.0.1:${PORT}/api/download?path=${encodeURIComponent(String(m.path || ''))}`, { headers, signal: AbortSignal.timeout(60000) });
                if (!r.ok) {
                  res = { status: r.status, data: await r.json().catch(() => ({})) };
                } else {
                  const buf = Buffer.from(await r.arrayBuffer());
                  if (buf.length > 25 * 1024 * 1024) {
                    res = { status: 413, data: { error: 'arquivo/pasta grande demais pro download via relay (máx 25MB)' } };
                  } else {
                    res = { status: 200, data: {
                      contentType: r.headers.get('content-type') || 'application/octet-stream',
                      contentDisposition: r.headers.get('content-disposition') || 'attachment',
                      size: buf.length, dataBase64: buf.toString('base64'),
                    } };
                  }
                }
              } else if (m.rpc === 'receive') {
                const kind = m.kind === 'dir' ? 'dir' : 'file';
                const r = await fetch(`http://127.0.0.1:${PORT}/api/files-receive?name=${encodeURIComponent(String(m.name || ''))}&kind=${kind}`, {
                  method: 'POST',
                  headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': kind === 'dir' ? 'application/gzip' : 'application/octet-stream' },
                  body: Buffer.from(String(m.dataBase64 || ''), 'base64'),
                  signal: AbortSignal.timeout(120000),
                });
                res = { status: r.status, data: await r.json().catch(() => ({})) };
              } else {
                res = { status: 400, data: { error: 'rpc desconhecido: ' + m.rpc } };
              }
            } catch (e) {
              res = { status: 500, data: { error: String(e.message || e).slice(0, 200) } };
            }
            send({ t: 'rpc-res', id: m.id, status: res.status, data: res.data });
          })();
        } else if (m.t === 'd') {
          const s = sessionsByid.get(m.id); if (s) s._emit('message', m.d);
        } else if (m.t === 'close') {
          const s = sessionsByid.get(m.id); if (s) { sessionsByid.delete(m.id); s._emit('close'); }
        }
      });
      // 'error' sempre é seguido de 'close' na lib ws -- só agenda retry no
      // close, senão uma falha de conexão agenda duas reconexões de uma vez.
      const dropSessions = () => { sessionsByid.forEach(s => s._emit('close')); sessionsByid.clear(); };
      up.on('close', () => { dropSessions(); scheduleRetry(); });
      up.on('error', dropSessions);
    });
  }
  function scheduleRetry() { setTimeout(connect, Math.min(1000 * 2 ** attempt++, 10000)); }
  connect();
}

// --- auto-update: checa uma vez por dia (e no boot) se tem versão nova no
// GitHub e se atualiza sozinho. Só no Windows nativo por enquanto -- é onde
// o safe-restart (via win-service.js, Task Scheduler) já existe e é seguro;
// o caminho WSL/systemd fica pra depois se precisar.
const UPDATE_BASE = 'https://raw.githubusercontent.com/Sploit23/sploit/dev/packages/opencode/src/cli/cmd/forge/app/';
// bit.js (28/11) -- substitui o antigo app de bandeja Electron (nunca se
// auto-atualizava sozinho) por um script Node puro: entra na mesma lista
// de auto-update por ser só isso, um .js. Só em bot não entra -- bot não
// tem sessão de desktop pra mostrar terminal nenhum.
const UPDATE_FILES = HEADLESS ? ['server.js', 'sessions-native.js', 'win-service.js'] : ['server.js', 'index.html', 'sessions-native.js', 'win-service.js', 'mcp-coordinator.js', 'bit.js', 'openclaw-mcp-bridge.js'];
// toda vez que um arquivo daqui passar a depender de um pacote npm novo
// (ex: mcp-coordinator.js precisando de @modelcontextprotocol/sdk+zod),
// soma aqui -- senão o auto-update baixa o código novo, passa pelo
// `node --check` (que não pega dependência faltando, só erro de
// sintaxe), reinicia, e o processo cai com MODULE_NOT_FOUND em toda
// máquina que nunca rodou o instalador de novo na mão.
const UPDATE_NPM_DEPS = HEADLESS ? [] : ['@modelcontextprotocol/sdk', 'zod'];
// log simples em arquivo (console.log/error não dá pra ler num Serviço do
// Windows sem anexar debugger) -- só assim uma falha silenciosa (já
// aconteceu uma vez, nunca totalmente diagnosticada) fica visível depois,
// sem precisar reproduzir o problema de novo. Cap de ~80 linhas, sem log
// rotation de verdade -- é só pra debug ocasional, não auditoria.
const UPDATE_LOG = path.join(__dirname, 'update.log');
function logUpdate(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  try {
    const prev = fs.existsSync(UPDATE_LOG) ? fs.readFileSync(UPDATE_LOG, 'utf8').split('\n').filter(Boolean) : [];
    prev.push(line);
    fs.writeFileSync(UPDATE_LOG, prev.slice(-80).join('\n') + '\n');
  } catch {}
}
// mtime do server.js no instante em que ESTE processo subiu. Se o arquivo em
// disco ficar mais novo que isso e o processo continuar vivo, é sinal de que
// um restart anterior NÃO aconteceu (o arquivo já foi atualizado mas o
// processo antigo segue rodando o código velho) -- ver checkForUpdates().
const BOOT_SELF_MTIME = (() => { try { return fs.statSync(__filename).mtimeMs } catch { return 0 } })();
let lastRestartAttempt = 0;
// dispara o restart pelo win-service.js e SÓ loga sucesso quando o processo
// filho realmente termina com código 0 (schtasks /create + /run ok). Antes
// era um spawn(...).unref() fire-and-forget com log de sucesso imediato: se
// o schtasks falhasse (ex: Acesso negado ao criar tarefa "como SYSTEM"), o
// server.js dizia "reiniciando com segurança" e o processo antigo continuava
// servindo código velho pra sempre, sem nenhum aviso de erro.
function triggerSafeRestart(context) {
  lastRestartAttempt = Date.now();
  let child;
  try {
    child = spawn(process.execPath, [path.join(__dirname, 'win-service.js'), 'safe-restart'], { detached: true, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  } catch (e) {
    logUpdate('ATENÇÃO: ' + context + ', mas não consegui iniciar o safe-restart: ' + (e.message || e));
    return;
  }
  let out = '', err = '', settled = false;
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { err += d; });
  const fail = why => {
    if (settled) return; settled = true;
    const detail = (err || out).replace(/\s+/g, ' ').trim().slice(0, 400);
    logUpdate('ATENÇÃO: ' + context + ', mas o restart FALHOU (' + why + ') -- o processo antigo continua rodando código velho. Detalhe: ' + (detail || 'sem saída do filho'));
  };
  child.on('error', e => fail(e.message || String(e)));
  child.on('exit', code => {
    if (settled) return;
    if (code === 0) { settled = true; logUpdate(context + ' -- restart agendado com sucesso (o processo novo sobe em ~1s).'); }
    else fail('código ' + code);
  });
  child.unref();
}
// achado em 24/11, no meio de uma sessão de debug: o GitHub (CDN) às
// vezes serve conteúdo em cache pra essa mesma URL (confirmado na mão --
// um `?cachebust=` forçou a versão certa a aparecer quando a URL "pura"
// insistia numa versão várias horas mais velha, mesmo o `dev` já tendo
// commit novo há tempos). Já tinha acontecido antes com
// raw.githubusercontent.com (ver histórico); dessa vez foi na variante
// github.com/.../raw/. Query param único + no-cache nos dois fetches do
// auto-update, pra nunca mais depender de sorte de CDN.
const fetchFresh = url => fetch(url + (url.includes('?') ? '&' : '?') + 'v=' + Date.now(), { headers: { 'Cache-Control': 'no-cache', Pragma: 'no-cache' }, signal: AbortSignal.timeout(15000) });
// achado em 28/11 (Escritório ficou 13h sem conseguir checar atualização):
// o `fetch()` de um processo que roda há muito tempo pode degradar e
// passar a falhar sempre pra internet pública, mesmo com rede/DNS normais
// -- confirmado na hora: um processo Node NOVO, na mesma máquina, buscando
// o MESMO arquivo, funcionou de primeira. Sem isso, o PC fica preso
// "checagem falhou" pra sempre (nunca chega atualização nenhuma, nem essa
// correção) e só alguém de fora reinicia o serviço na mão pra sanar.
// Depois de falhar muitas vezes seguidas por tempo suficiente (não só um
// blip passageiro de rede), reinicia sozinho pelo mesmo caminho seguro de
// sempre -- processo novo já resolve o problema.
let updateFailStreak = 0, updateFailSince = 0;
async function checkForUpdates() {
  if (!WIN) return;
  if (PAUSE_UPDATE) return;
  try {
    // Busca TODOS os arquivos do UPDATE_FILES antes de decidir -- comparar só
    // o server.js (como era antes) deixava passar batido qualquer atualização
    // que mexesse SÓ em index.html/bit.js/etc: nenhum dos PCs baixava sozinho
    // (achado em 29/11, numa troca de visual do PWA que não mexeu no
    // server.js -- precisou aplicar na mão em vez do auto-update pegar).
    const remoteByFile = {};
    for (const f of UPDATE_FILES) remoteByFile[f] = await (await fetchFresh(UPDATE_BASE + f)).text();
    updateFailStreak = 0;
    const changed = UPDATE_FILES.some(f => {
      let local = '';
      try { local = fs.readFileSync(path.join(__dirname, f), 'utf8'); } catch {}
      return remoteByFile[f] !== local;
    });
    if (!changed) {
      // Mesmo sem mudança remota: se o ARQUIVO EM DISCO é mais novo que este
      // processo, estamos rodando código velho (um restart anterior falhou e
      // os arquivos já tinham sido gravados). Sem isso o processo antigo
      // ficaria servindo código velho pra sempre, calado. Reagenda com um
      // cooldown pra não virar tempestade de tarefas.
      if (getUpdatedAt() > BOOT_SELF_MTIME && Date.now() - lastRestartAttempt > 5 * 60 * 1000) {
        logUpdate('processo vivo está mais antigo que o server.js em disco (restart anterior não aconteceu?) -- reagendando');
        triggerSafeRestart('processo desatualizado detectado');
      }
      return; // já atualizado, nenhum arquivo do update mudou
    }
    const remote = remoteByFile['server.js'];
    logUpdate('versão nova encontrada, validando antes de aplicar...');
    // nunca sobrescreve o server.js rodando sem confirmar que o novo nem tem
    // erro de sintaxe -- dev é o mesmo branch onde qualquer commit experimental
    // meu cai; sem essa trava, um push quebrado derrubaria o serviço remoto
    // de verdade (sem acesso físico pra consertar).
    const tmp = path.join(__dirname, '.update-check.js');
    fs.writeFileSync(tmp, remote);
    try { execFileSync(process.execPath, ['--check', tmp]) }
    catch (e) { fs.unlinkSync(tmp); throw new Error('server.js novo tem erro de sintaxe, abortando: ' + e.message, { cause: e }) }
    fs.unlinkSync(tmp);
    // só tenta instalar o que REALMENTE falta -- achado em 24/11 numa
    // máquina real (Escritório): NPM_BIN assume que npm.cmd mora do lado
    // do node.exe, mas isso não é universal (instalação de Node
    // diferente da do Casa) e deu `spawnSync npm ENOENT`. As duas
    // dependências já estavam instaladas há tempos ali -- o auto-update
    // nem precisava ter tentado rodar npm pra nada. Pular o npm inteiro
    // quando node_modules já tem tudo evita essa classe de erro de vez
    // (e nas máquinas onde o caminho do npm É confiável, continua
    // instalando normalmente quando uma dependência nova aparecer).
    const missingDeps = UPDATE_NPM_DEPS.filter(d => !fs.existsSync(path.join(__dirname, 'node_modules', d)));
    if (missingDeps.length) {
      logUpdate('sintaxe ok, faltam dependências (' + missingDeps.join(', ') + '), instalando...');
      // `shell: true` é obrigatório aqui: npm.cmd é um batch, não um .exe --
      // sem isso, execFileSync tenta CreateProcess direto no .cmd e o Windows
      // devolve EINVAL (achado em 24/11, auto-update ficando preso em loop
      // de "checagem falhou" a cada 5min sem nunca aplicar nada). Com
      // shell:true o Node NÃO cota o caminho do executável sozinho -- e
      // "C:\Program Files\nodejs\npm.cmd" tem espaço, então sem as aspas
      // literais aqui o cmd.exe lê "C:\Program" como comando e quebra
      // ("'C:\Program' não é reconhecido...", achado logo depois do fix
      // acima, mesmo dia). Testado à mão nesta máquina antes de reentrar.
      try { execFileSync(`"${NPM_BIN}"`, ['install', ...missingDeps, '--silent'], { cwd: __dirname, timeout: 120000, windowsHide: true, shell: true }) }
      catch (e) { throw new Error('npm install das dependências novas falhou, abortando: ' + e.message, { cause: e }) }
    }
    logUpdate('válido, aplicando...');
    for (const f of UPDATE_FILES) fs.writeFileSync(path.join(__dirname, f), remoteByFile[f]);
    triggerSafeRestart('arquivos atualizados');
  } catch (e) {
    logUpdate('checagem falhou: ' + e.message);
    if (updateFailStreak === 0) updateFailSince = Date.now();
    updateFailStreak++;
    if (updateFailStreak >= 15 && Date.now() - updateFailSince > 10 * 60 * 1000) {
      logUpdate('checagem falhando há mais de 10min (' + updateFailStreak + 'x seguidas) -- reiniciando sozinho pra tentar sanar');
      triggerSafeRestart('reinício de recuperação (checagem falhando)');
    }
  }
}
// de 24h pra poucos minutos -- o pedido era "quando a gente subir uma
// atualização os PCs já atualizam", sem precisar do botão manual (��� /
// api/check-updates) nem esperar quase um dia. Custo é baixo: um GET por
// arquivo do UPDATE_FILES (todos pequenos) quando nada muda, cai fora na
// primeira comparação (changed === false).
// de 5min pra 1min -- pedido do usuário depois da saga de bugs de 24/11:
// quando o código novo já está correto, não tem motivo pra esperar quase
// 5min pra ver o efeito. Custo por ciclo é só um GET por arquivo ao GitHub quando
// nada mudou (fetchFresh já evita CDN em cache) -- barato o bastante pra
// rodar a cada minuto sem pesar.
if (PAUSE_UPDATE) logUpdate('auto-update pausado (FORGE_PAUSE_UPDATE)');
else if (WIN) { void checkForUpdates(); setInterval(() => void checkForUpdates(), 60 * 1000); }
// de hora em hora -- pega PCs instalados depois sem precisar esperar o ciclo
// de 24h do auto-update, e é barato (só sonda quem já responde no /health).
// Diferente do checkForUpdates (Windows-only de propósito, depende do
// safe-restart via win-service.js) -- announceToPeers() não tem nada
// específico de Windows, e é exatamente o que falta pra um PC "bot"
// sem tela (ex: Raspberry Pi) aparecer pros outros sem ninguém colar
// token na mão -- roda em qualquer plataforma.
void announceToPeers(); setInterval(() => void announceToPeers(), 5 * 60 * 1000);
// bot sem Tailscale (ver startRelayClient acima) -- só ativa se o instalador
// desse PC gravou FORGE_RELAY_HOME (endereço público do Servidor); zero
// efeito em qualquer PC que já funciona hoje via Tailscale normal.
startRelayClient();

// --- motor de execução do coordenador: um `opencode serve` supervisionado
// nesta máquina. Toda instrução despachada (local ou vinda de outra máquina
// via /api/coordinator/prompt) roda através dele -- é a única das duas CLIs
// (opencode/Claude Code) com API HTTP programável; qual CLI a PESSOA digita
// no terminal do coordenador (ver getCoordinatorCli) é uma escolha
// separada, não muda o motor que executa a instrução no projeto-alvo.
// Sempre o opencode oficial (OPENCODE_BIN) -- nunca precisa de fork aqui.
const OPENCODE_SERVE_PORT = 4097;
const OPENCODE_SERVE_PASSWORD = crypto.createHash('sha256').update(TOKEN + ':opencode-serve').digest('hex');
let openCodeServeProc = null;
function ensureOpenCodeServe() {
  if (!WIN) return;
  if (openCodeServeProc && !openCodeServeProc.killed) return;
  const bin = process.env.OPENCODE_BIN || 'opencode';
  // mesmo motivo do winCommand() em sessions-native.js: 'opencode' no PATH é
  // um wrapper .cmd/.ps1, não um .exe puro -- spawn() direto (sem shell) dá
  // EFTYPE no Windows. Vai via powershell -Command igual o resto do FORGE.
  try {
    const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', `& '${bin}' serve --hostname 127.0.0.1 --port ${OPENCODE_SERVE_PORT}`], {
      env: { ...CHILD_ENV, OPENCODE_SERVER_PASSWORD: OPENCODE_SERVE_PASSWORD },
      stdio: 'ignore',
      windowsHide: true,
    });
    child.on('exit', () => { if (openCodeServeProc === child) openCodeServeProc = null; });
    child.on('error', () => { if (openCodeServeProc === child) openCodeServeProc = null; });
    openCodeServeProc = child;
  } catch (e) { console.error('[coordinator] falha ao iniciar opencode serve:', e.message); }
}
function openCodeServeFetch(pathname, directory, opts) {
  const auth = 'Basic ' + Buffer.from('opencode:' + OPENCODE_SERVE_PASSWORD).toString('base64');
  const headers = { Authorization: auth, 'Content-Type': 'application/json', ...(directory ? { 'x-opencode-directory': directory } : {}), ...(opts && opts.headers) };
  return fetch(`http://127.0.0.1:${OPENCODE_SERVE_PORT}${pathname}`, { ...opts, headers, signal: AbortSignal.timeout(120000) });
}
// espera curta só quando o `opencode serve` acabou de ser spawnado (boot ou
// depois de cair) -- no caminho comum (já de pé) a primeira tentativa já
// responde e isso não espera nada.
async function waitOpenCodeServe(tries = 20) {
  for (let i = 0; i < tries; i++) {
    try { const r = await openCodeServeFetch('/doc', null, { method: 'GET' }); if (r.ok || r.status < 500) return true } catch {}
    await new Promise(r => setTimeout(r, 300));
  }
  return false;
}
// ferramentas essenciais do motor local (mesmo molde do fmm-cli standalone,
// ver ~/Desktop/fmm-cli/cli.cjs) -- execução SEMPRE na máquina que recebeu
// o pedido do PWA (não na máquina da GPU, que pode ser outra): os arquivos
// do usuário (ex: pasta REA) vivem onde a pessoa está, não onde o modelo
// roda. Só a inferência em si (via /api/llm/v1/chat/completions) é que
// pode ser repassada pra máquina com GPU.
const TRIAGEM_PERSONA = 'Você é a Sploit, a IA local do Sploit-Forge -- sem censura, roda direto na GPU deste PC (sem nuvem, sem log externo). Você tem acesso a ferramentas de arquivo e terminal (leitura/escrita/edição/busca/bash) nesta máquina. Pra engenharia reversa, rode via bash: rizin (C:\\tools\\rizin\\rizin-win-installer-vs2019_static-64\\bin\\rz-bin.exe, -I pra info, -z pra strings), python com zipfile/hashlib. Nunca leia arquivo binário com a ferramenta read -- ela recusa e você deve usar bash com a ferramenta certa. Use as ferramentas quando precisar; responda direto quando não precisar.';
const TRIAGEM_TOOLS = [
  { type: 'function', function: { name: 'read', description: 'lê um arquivo de texto e devolve o conteúdo', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } },
  { type: 'function', function: { name: 'write', description: 'cria ou sobrescreve um arquivo', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } } },
  { type: 'function', function: { name: 'edit', description: 'troca um trecho de texto por outro num arquivo', parameters: { type: 'object', properties: { path: { type: 'string' }, old: { type: 'string' }, new: { type: 'string' } }, required: ['path', 'old', 'new'] } } },
  { type: 'function', function: { name: 'bash', description: 'roda um comando no terminal e devolve a saída', parameters: { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'] } } },
  { type: 'function', function: { name: 'grep', description: 'busca um texto dentro de um arquivo', parameters: { type: 'object', properties: { pattern: { type: 'string' }, path: { type: 'string' } }, required: ['pattern', 'path'] } } },
];
function runTriagemTool(name, args) {
  try {
    if (name === 'read') {
      const buf = fs.readFileSync(args.path);
      const sample = buf.slice(0, 2000);
      let nonPrintable = 0;
      for (const b of sample) if (b === 0 || (b < 9 && b !== 0)) nonPrintable++;
      if (nonPrintable > sample.length * 0.02) return 'erro: arquivo parece binário, não posso ler como texto -- use bash com a ferramenta certa (ex: rz-bin.exe -I/-z pra binários ELF/SO)';
      return buf.toString('utf8').slice(0, 8000);
    }
    if (name === 'write') { fs.writeFileSync(args.path, args.content); return 'ok'; }
    if (name === 'edit') {
      const txt = fs.readFileSync(args.path, 'utf8');
      if (!txt.includes(args.old)) return "erro: trecho 'old' não encontrado no arquivo";
      fs.writeFileSync(args.path, txt.replace(args.old, args.new));
      return 'ok';
    }
    if (name === 'bash') return execSync(args.cmd, { encoding: 'utf8', timeout: 30000 }).slice(0, 8000);
    if (name === 'grep') {
      const txt = fs.readFileSync(args.path, 'utf8');
      const matches = txt.split('\n').filter(l => l.includes(args.pattern));
      return matches.slice(0, 50).join('\n') || '(nenhuma ocorrência)';
    }
    return 'erro: ferramenta desconhecida';
  } catch (e) { return 'erro: ' + String(e.message || e).slice(0, 300); }
}
async function runTriagemLoop(question) {
  const messages = [
    { role: 'system', content: TRIAGEM_PERSONA },
    { role: 'user', content: question },
  ];
  for (let turn = 0; turn < 8; turn++) {
    const r = await fetch(`http://127.0.0.1:${PORT}/api/llm/v1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'fmm-local', messages, tools: TRIAGEM_TOOLS, max_tokens: 800 }),
      signal: AbortSignal.timeout(600000),
    });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || ('motor respondeu ' + r.status));
    const msg = j.choices[0].message;
    messages.push({ role: 'assistant', content: msg.content, tool_calls: msg.tool_calls });
    if (!msg.tool_calls || !msg.tool_calls.length) return msg.content || '(sem resposta)';
    for (const call of msg.tool_calls) {
      let args = {};
      try { args = JSON.parse(call.function.arguments || '{}'); } catch {}
      const result = runTriagemTool(call.function.name, args);
      messages.push({ role: 'tool', tool_call_id: call.id, content: String(result) });
    }
  }
  return '(limite de passos atingido)';
}
// modelo local é pequeno e lento -- um prompt de agente manda TODAS as
// definições de ferramenta de uma vez (opencode: ~17k tokens só nisso),
// o que domina o tempo de resposta sem precisar na maioria das vezes.
// Pra tarefa simples (o caso de uso do motor local), filtra pra só as
// ferramentas que a última mensagem do usuário parece realmente pedir
// (por palavra-chave) -- barato, sem precisar de outra chamada de IA.
// Se nada bater, devolve a lista inteira (melhor arriscar lento do que
// cortar uma ferramenta que era mesmo necessária).
function filterRelevantTools(messages, tools) {
  if (!Array.isArray(tools) || tools.length <= 3) return tools;
  const lastUser = [...(messages || [])].reverse().find(m => m.role === 'user');
  const text = String(lastUser?.content || '').toLowerCase();
  const words = new Set(text.split(/[^a-z0-9áéíóúâêîôûãõç]+/i).filter(w => w.length > 2));
  if (words.size === 0) return tools;
  const scored = tools.map(t => {
    const name = String(t.function?.name || t.name || '').toLowerCase();
    const desc = String(t.function?.description || t.description || '').toLowerCase();
    const haystack = (name + ' ' + desc).split(/[^a-z0-9áéíóúâêîôûãõç]+/i);
    let score = 0;
    for (const w of haystack) if (words.has(w)) score++;
    return { t, score };
  });
  const matched = scored.filter(x => x.score > 0).sort((a, b) => b.score - a.score).map(x => x.t);
  return matched.length ? matched.slice(0, 5) : tools;
}
// motor FMM (CUDA próprio, roda via DLL -- projeto separado apontado por
// FMM_ENGINE_DIR) exposto como API HTTP local (api/server.py, porta 8383)
// -- usado pelo /api/triagem acima. Mesmo molde de ensureOpenCodeServe:
// sobe uma vez, lazy, na primeira pergunta; só existe nesta máquina se o
// .env tiver FMM_ENGINE_DIR setado (hoje só uma, no futuro qualquer PC
// com GPU que configurar isso passa a valer, sem código novo).
const FMM_ENGINE_DIR = process.env.FMM_ENGINE_DIR || '';
const FMM_API_PORT = 8383;
const FMM_IDLE_MS = 10 * 60 * 1000;
let fmmApiProc = null;
let fmmInFlight = 0;
let fmmLastUsed = 0;
function ensureFmmApi(force = false) {
  if (!WIN || !FMM_ENGINE_DIR) return;
  if (force && fmmApiProc) {
    try { fmmApiProc.kill(); } catch {}
    fmmApiProc = null;
  }
  if (fmmApiProc && !fmmApiProc.killed) return;
  try {
    const py = path.join(FMM_ENGINE_DIR, 'venv_fmm', 'Scripts', 'python.exe');
    const fmmEnv = { ...CHILD_ENV };
    const extraPath = [
      'C:\\Program Files\\NVIDIA GPU Computing Toolkit\\CUDA\\bin',
      'C:\\Program Files\\NVIDIA GPU Computing Toolkit\\CUDA\\libnvvp',
      'D:\\CUDA\\v13.1\\bin\\x64',
      'D:\\CUDA\\v13.1\\bin',
      'C:\\Program Files\\NVIDIA Corporation\\NVIDIA App\\NvDLISR',
      path.join(FMM_ENGINE_DIR, 'venv_fmm', 'Scripts'),
    ];
    fmmEnv.PATH = [fmmEnv.PATH, ...extraPath.filter(p => fs.existsSync(p))].filter(Boolean).join(path.delimiter);
    const fmmLog = fs.openSync(path.join(__dirname, 'fmm-api.log'), 'a');
    const child = spawn(py, [path.join('api', 'server.py')], {
      cwd: FMM_ENGINE_DIR,
      env: fmmEnv,
      stdio: ['ignore', fmmLog, fmmLog],
      windowsHide: true,
    });
    child.on('exit', () => { if (fmmApiProc === child) fmmApiProc = null; try { fs.closeSync(fmmLog) } catch {} });
    child.on('error', () => { if (fmmApiProc === child) fmmApiProc = null; try { fs.closeSync(fmmLog) } catch {} });
    fmmApiProc = child;
    fmmLastUsed = Date.now();
  } catch (e) { console.error('[fmm] falha ao iniciar api/server.py:', e.message); }
}
setInterval(() => {
  if (!fmmApiProc || fmmInFlight > 0) return;
  if (Date.now() - fmmLastUsed < FMM_IDLE_MS) return;
  try { fmmApiProc.kill(); } catch {}
  fmmApiProc = null;
}, 60000).unref();
// retry mais longo que waitOpenCodeServe -- esse processo carrega um
// modelo de verdade na GPU no startup, não é só um servidor Node leve.
async function waitFmmApi(tries = 600) {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(`http://127.0.0.1:${FMM_API_PORT}/health`, { signal: AbortSignal.timeout(2000) }); if (r.ok) return true } catch {}
    await new Promise(r => setTimeout(r, 500));
  }
  return false;
}
async function promptProject(directory, instruction) {
  // acha a sessão mais recente dessa pasta pra continuar (em vez de abrir
  // uma nova a cada dispatch) -- essa listagem em si (GET /session) nunca
  // teve o bug do /message (ver opencodeHeadlessPrompt), então continua
  // usando o `opencode serve` só pra isso.
  ensureOpenCodeServe();
  await waitOpenCodeServe();
  let sessionId;
  try {
    const listRes = await openCodeServeFetch('/session', directory, { method: 'GET' });
    if (listRes.ok) {
      const list = await listRes.json();
      if (Array.isArray(list) && list.length) sessionId = list.toSorted((a, b) => (b.time?.updated || 0) - (a.time?.updated || 0))[0].id;
    }
  } catch {}
  const { text } = await opencodeHeadlessPrompt(directory, instruction, sessionId);
  return text;
}
// lazy -- só sobe o `opencode serve` no primeiro dispatch de verdade (ver
// promptProject acima), não em todo boot de todo PC instalado. Evita um
// processo ocioso em máquinas que nunca vão usar o Coordenador.

// --- Pedidos: "pede e ele faz" ------------------------------------------
// A caixa de texto do celular não é um chat sobre arquivos -- é um pedido em
// linguagem natural pro piloto operar a malha via MCP (run_command,
// read_file, update_app...). Cada pedido roda numa sessão própria (não
// mistura com a conversa do Coordenador), fica salvo em tasks.json e manda
// push quando termina, pra pessoa pedir da rua e só ser avisada no fim.
const TASKS_FILE = path.join(__dirname, 'tasks.json');
function loadTasks() {
  try { const j = JSON.parse(fs.readFileSync(TASKS_FILE, 'utf8')); return Array.isArray(j) ? j : [] } catch { return [] }
}
// achado em 26/11: 30 era pensado só pra "cards recentes na tela", não pra
// profundidade de fila -- um lote grande de Pedidos (ex: várias melhorias
// numa noite só) enchia isso e descartava os mais antigos da lista/arquivo
// antes mesmo de rodar, junto com o fix de resumo no boot (ver taskQueue
// abaixo), pra nenhum ficar de fora.
const TASKS_CAP = 200;
let TASKS = loadTasks().slice(-TASKS_CAP);
const saveTasks = () => { try { fs.writeFileSync(TASKS_FILE, JSON.stringify(TASKS.slice(-TASKS_CAP), null, 2)) } catch {} };
let taskQueue = Promise.resolve();
// achado em 26/11: um restart (auto-update aplicado por QUALQUER Pedido
// que mude server.js/index.html/etc, ou update manual) mata a taskQueue
// em memória -- sem isso, toda tarefa 'queued' (ou presa em 'running' no
// momento exato em que o processo morreu) ficava perdida pra sempre no
// boot seguinte, porque nada nunca re-encadeava o que já estava salvo em
// tasks.json. Problema real: um Pedido que termina mudando código e dando
// push pode disparar o auto-update desta própria máquina ~1min depois,
// reiniciando o processo que está rodando a fila -- fica ainda mais
// provável numa sequência longa de Pedidos (ex: várias melhorias numa
// noite). 'running' volta pra 'queued' (sessionId antigo pode não servir
// pra um processo novo, mais seguro recomeçar do zero que arriscar
// resumir errado); reencadeia na ordem salva.
for (const t of TASKS) {
  if (t.status === 'running') t.status = 'queued';
  if (t.status === 'queued') taskQueue = taskQueue.then(() => runTask(t));
}

async function operatorPrompt(t) {
  const selfDns = await getSelfDns();
  const devices = [{ hostname: getDeviceName(), dnsName: selfDns, pilot: true, self: true }, ...KNOWN.map(d => ({ hostname: d.hostname, dnsName: d.dnsName, pilot: d.pilot === true }))];
  const target = String(t.machine || '').trim().toLowerCase();
  const hit = target && devices.find(d => d.hostname.toLowerCase() === target || d.dnsName.toLowerCase() === target);
  const agent = agentFor(t.agent, t.project);
  return [
    agent ? `Você é ${agent.name}, agente responsável por "${agent.project}" (${agent.role || 'projeto da malha'}), rodando no piloto "${getDeviceName()}".` : `Você é o operador da malha Sploit-Forge, rodando no piloto "${getDeviceName()}".`,
    'Ferramentas MCP disponíveis: list_devices, list_projects, run_command, read_file, write_file, edit_file, list_dir, update_app, dispatch, transfer_project, ask_local_model.',
    `Pedido do usuário: "${t.text}"`,
    'Máquinas: ' + devices.map(d => d.hostname + (d.self ? ' (este PC)' : d.pilot ? ' [piloto]' : ' [bot]')).join(', ') + '. Bots só respondem run_command/read_file/write_file/edit_file/list_dir -- não têm sessão de agente própria (dispatch só funciona em projetos, não direto num bot).',
    agent ? `Seu projeto é "${agent.project}" -- use list_projects pra achar o caminho e leia "<caminho>/.sploit-handoff.md" antes de agir; se mudou alguma coisa, reescreva esse handoff no fim.` : '',
    hit ? `O pedido parece ser sobre "${hit.hostname}" (${hit.dnsName}) -- use machine="${hit.hostname}" nas ferramentas.` : '',
    t.project ? `Projeto atual fixado: "${t.project}" -- continue esse projeto, não comece outro; use list_projects pra achar o caminho e a máquina dele.` : '',
    'Se o pedido for sobre continuar/trabalhar num projeto específico: use list_projects pra achar o caminho e a máquina certa; leia "<caminho>/.sploit-handoff.md" com read_file (se existir) pra saber onde a última sessão parou; se o projeto for um repositório git com remote configurado, dê um `git pull` nele via run_command antes de agir.',
    'Ao terminar um trabalho que mudou código num projeto com git+remote: comite e dê `git push`, e reescreva o ".sploit-handoff.md" dele (data/hora, o que foi feito, estado atual, próximo passo) via write_file -- é assim que a pessoa continua o mesmo projeto de outro PC/engine depois.',
    'Existe também uma memória da malha, compartilhada entre TODOS os projetos (não só um): "MESH_MEMORY.md" na raiz do projeto "sploit" (ache com list_projects). Antes de agir em algo que pareça uma convenção/limitação/peculiaridade que vale além deste pedido específico (API externa, hardware de algum PC, etc.), dá uma olhada lá; se aprender algo assim, acrescenta uma linha curta nele via edit_file (nunca reescreva o arquivo inteiro).',
    'Regras: execute as ferramentas de verdade antes de responder; pra diagnóstico use comandos de leitura (serviços, logs, fila de impressão, eventos); corrija quando for seguro.',
    'Se pra completar o pedido você precisar fazer algo IRREVERSÍVEL numa máquina real (apagar, reinstalar, reiniciar, mexer em rede/senha, ou qualquer coisa difícil de desfazer): NÃO faça -- em vez disso, termine sua resposta com uma linha exatamente assim: "AGUARDA_APROVACAO: <pergunta objetiva de sim/não sobre o que você quer fazer>". Isso pausa o pedido e pede autorização da pessoa antes de continuar (ela recebe push e aprova/nega do celular). Use isso só quando for de verdade irreversível; pra tudo que for seguro (diagnóstico, configuração, correção, leitura), já execute sem perguntar.',
    'No fim (quando não precisar de aprovação), responda em no máximo 6 linhas: o que encontrou, o que fez e o que falta.',
  ].filter(Boolean).join('\n');
}

// --- engine Claude, modo headless (sem interface) pra Pedidos -------------
// opencode tem um "serve" HTTP (ver ensureOpenCodeServe/openCodeServeFetch);
// Claude Code não -- cada chamada sobe um processo `claude -p` próprio
// (print mode) e sai. O prompt vai via STDIN, nunca como argumento de
// linha de comando, pra nunca precisar escapar aspas/caminho Windows
// dentro do -Command do PowerShell (mesma categoria de pegadinha do
// Git Bash/MSYS já documentada no projeto pra JSON com path). Resume via
// `--resume <session_id>` explícito (não `--continue`, que pega "a mais
// recente" -- não serve se outro Pedido rodar no meio da espera por
// aprovação). --dangerously-skip-permissions: autorizado explicitamente
// pelo usuário em 23/11 pra essa automação específica -- testado à mão
// nesta mesma máquina antes de entrar aqui: sem a flag, o Claude só
// responde "permissão negada" e para (não trava, mas também não executa
// nada -- inútil pro Pedido de verdade fazer algo).
// mata a ÁRVORE inteira do processo (powershell + opencode/claude por baixo
// dele), não só o processo direto -- achado em 09/12 depois de 44 processos
// `opencode` zumbis derrubarem a Casa de RAM (um vivo desde 30/11!). No
// Windows, `child.kill()` do Node só sinaliza o processo IMEDIATO
// (powershell.exe); o CLI de verdade, rodando como filho DELE, nunca recebe
// nada e sobrevive órfão -- acontecia tanto no timeout quanto (por algum
// motivo do próprio CLI, nunca isolado) às vezes até numa saída normal.
// `taskkill /T` mata a árvore toda; chamado sempre, não só no timeout, como
// rede de segurança -- taskkill numa árvore que já morreu sozinha só falha
// em silêncio, sem custo.
function killProcessTree(pid) {
  if (!pid) return;
  if (WIN) { try { execFile('taskkill', ['/PID', String(pid), '/T', '/F'], () => {}); } catch {} }
  else { try { process.kill(pid, 'SIGKILL'); } catch {} }
}
function claudeHeadlessPrompt(directory, instruction, resumeId) {
  if (resumeId && !/^[\w-]+$/.test(resumeId)) return Promise.reject(new Error('sessionId inválido'));
  return new Promise((resolve, reject) => {
    const bin = process.env.CLAUDE_BIN || 'claude';
    const resumeArg = resumeId ? ` --resume '${resumeId}'` : '';
    const child = spawn('powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
      `& '${bin}' -p --output-format json --dangerously-skip-permissions${resumeArg}`,
    ], { cwd: directory, env: CHILD_ENV, windowsHide: true });
    let out = '', err = '';
    child.stdout.on('data', d => out += d);
    child.stderr.on('data', d => err += d);
    const timer = setTimeout(() => { killProcessTree(child.pid); reject(new Error('claude headless: timeout (10min)')) }, 10 * 60 * 1000);
    child.on('error', e => { clearTimeout(timer); reject(e) });
    child.on('exit', code => {
      clearTimeout(timer);
      killProcessTree(child.pid);
      if (code !== 0) return reject(new Error('claude saiu com código ' + code + ': ' + err.slice(0, 300)));
      try {
        const j = JSON.parse(out);
        resolve({ text: j.result || '(sem resposta)', sessionId: j.session_id });
      } catch { reject(new Error('claude: resposta inesperada -- ' + out.slice(0, 300))) }
    });
    child.stdin.write(instruction);
    child.stdin.end();
  });
}

// --- engine opencode, modo headless, via CLI em vez de HTTP --------------
// achado em 26/11: a API HTTP do `opencode serve` (/session/:id/message)
// responde 500 "UnknownError" pra QUALQUER mensagem -- testado isolando
// modelo, diretório e config (até pasta limpa sem nenhum opencode.json),
// sempre o mesmo erro genérico; `opencode run` (modo não-interativo,
// equivalente ao `claude -p` acima) funciona normal com o MESMO modelo na
// MESMA pasta. Bug da versão instalada do `opencode serve`/API, não do
// modelo nem da nossa config -- por isso Pedidos/dispatch com engine
// opencode iam sempre pra `(sem resposta)` sem nunca dar erro (o `!mr.ok`
// nunca disparava porque o POST pro /session de criar sessão tinha
// sucesso, só o /message é que quebrava). Mesmo padrão do claudeHeadlessPrompt
// acima: prompt via STDIN, resume via --session explícito (nunca
// --continue, mesmo motivo documentado ali). --auto: autorizado pelo
// usuário em 26/11 pra essa automação, mesma categoria do
// --dangerously-skip-permissions do Claude -- testado à mão nesta máquina
// antes de entrar aqui.
function opencodeHeadlessPrompt(directory, instruction, resumeId) {
  if (resumeId && !/^[\w-]+$/.test(resumeId)) return Promise.reject(new Error('sessionId inválido'));
  return new Promise((resolve, reject) => {
    const bin = process.env.OPENCODE_BIN || 'opencode';
    const resumeArg = resumeId ? ` --session '${resumeId}'` : '';
    const child = spawn('powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
      `& '${bin}' run --format json --auto${resumeArg}`,
    ], { cwd: directory, env: CHILD_ENV, windowsHide: true });
    let out = '', err = '';
    child.stdout.on('data', d => out += d);
    child.stderr.on('data', d => err += d);
    const timer = setTimeout(() => { killProcessTree(child.pid); reject(new Error('opencode headless: timeout (10min)')) }, 10 * 60 * 1000);
    child.on('error', e => { clearTimeout(timer); reject(e) });
    child.on('exit', code => {
      clearTimeout(timer);
      killProcessTree(child.pid);
      if (code !== 0) return reject(new Error('opencode saiu com código ' + code + ': ' + err.slice(0, 300)));
      // --format json devolve NDJSON (um evento por linha), não um objeto só
      // -- junta todo part de texto na ordem e pega o sessionID de qualquer
      // evento (todos trazem o mesmo).
      let sessionId, text = '';
      for (const line of out.split('\n')) {
        if (!line.trim()) continue;
        let ev; try { ev = JSON.parse(line) } catch { continue }
        if (ev.sessionID) sessionId = ev.sessionID;
        if (ev.type === 'text' && ev.part && typeof ev.part.text === 'string') text += ev.part.text;
      }
      resolve({ text: text || '(sem resposta)', sessionId });
    });
    child.stdin.write(instruction);
    child.stdin.end();
  });
}

function openclawHeadlessPrompt(directory, instruction, agentId, sessionId) {
  if (sessionId && !/^[\w-]+$/.test(sessionId)) return Promise.reject(new Error('sessionId inválido'));
  return new Promise((resolve, reject) => {
    const file = path.join(os.tmpdir(), 'forge-openclaw-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex') + '.txt');
    const bin = process.env.OPENCLAW_BIN || 'openclaw';
    const agent = String(agentId || 'bit').replace(/[^a-zA-Z0-9_-]/g, '');
    const sessionArg = sessionId ? ` --session-id '${sessionId}'` : '';
    const cmd = `& '${bin}' agent --agent '${agent}' --message-file '${file}' --local --json --timeout 600${sessionArg}`;
    fs.writeFileSync(file, instruction, 'utf8');
    const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', cmd], { cwd: directory, env: CHILD_ENV, windowsHide: true });
    let out = '', err = '';
    child.stdout.on('data', d => out += d);
    child.stderr.on('data', d => err += d);
    const timer = setTimeout(() => { killProcessTree(child.pid); reject(new Error('openclaw headless: timeout (10min)')) }, 10 * 60 * 1000);
    child.on('error', e => { clearTimeout(timer); try { fs.unlinkSync(file) } catch {} ; reject(e) });
    child.on('exit', code => {
      clearTimeout(timer);
      killProcessTree(child.pid);
      try { fs.unlinkSync(file) } catch {}
      if (code !== 0) return reject(new Error('openclaw saiu com código ' + code + ': ' + err.slice(0, 300)));
      try {
        const start = out.lastIndexOf('\n{');
        const j = JSON.parse(start >= 0 ? out.slice(start + 1) : out.slice(out.indexOf('{')));
        const text = (j.payloads || []).map(p => typeof p.text === 'string' ? p.text : '').join('\n').trim() || '(sem resposta)';
        const nextSessionId = j.meta && j.meta.agentMeta && j.meta.agentMeta.sessionId;
        resolve({ text, sessionId: nextSessionId });
      } catch { reject(new Error('openclaw: resposta inesperada -- ' + out.slice(0, 300))) }
    });
  });
}

const APPROVAL_RE = /AGUARDA_APROVACAO:\s*(.+)/i;
function applyTaskReply(t, reply) {
  const m = reply.match(APPROVAL_RE);
  if (m) {
    t.status = 'waiting_approval';
    t.question = m[1].trim().slice(0, 400);
  } else {
    t.status = 'done';
    t.finishedAt = Date.now();
  }
  t.reply = reply.slice(0, 2000);
}
const taskStatusEmoji = s => s === 'done' ? '✅ ' : s === 'waiting_approval' ? '⏸ ' : '⚠️ ';
function notifyTask(t) {
  // chave por tarefa (não só 'Pedidos') -- senão dois Pedidos terminando
  // a menos de 20s um do outro faziam o segundo aviso ser engolido pelo
  // debounce de notify(), e um dos dois podia ser justo um que está
  // esperando sua aprovação.
  void notify('Pedidos:' + t.id, taskStatusEmoji(t.status) + ' ' + t.text.slice(0, 80) + ' -- ' + (t.question || t.reply || '').slice(0, 300), '/#view=orders');
}

async function runTask(t) {
  t.status = 'running';
  // Pedido sem agente escolhido na UI: tenta rotear sozinho pelo texto
  // (ver inferAgentFromText). Só mexe quando t.agent está vazio -- se veio
  // preenchido, o fluxo manual fica exatamente como antes.
  if (!t.agent) {
    const auto = inferAgentFromText(t.text);
    if (auto) { t.agent = auto.name; t.agentInferred = true; }
  }
  if (t.engine !== 'claude' && t.engine !== 'opencode' && t.engine !== 'openclaw') t.engine = getCoordinatorCli();
  saveTasks();
  try {
    const scopedAgent = taskScopedAgent(t);
    const dir = taskCoordDir(t);
    fs.mkdirSync(dir, { recursive: true });
    if (scopedAgent) ensureAgentMcpConfig(scopedAgent); else ensureCoordinatorMcpConfig();
    const prompt = await operatorPrompt(t);
    const agent = (t.agent && agentFor(t.agent, null)) || agentFor(null, t.project);
    let reply, sessionId;
    if (t.engine === 'claude') {
      ({ text: reply, sessionId } = await claudeHeadlessPrompt(dir, prompt, null));
    } else if (t.engine === 'openclaw') {
      ({ text: reply, sessionId } = await openclawHeadlessPrompt(dir, prompt, agent ? agent.name : 'bit', null));
    } else {
      ({ text: reply, sessionId } = await opencodeHeadlessPrompt(dir, prompt, null));
    }
    t.sessionId = sessionId;
    applyTaskReply(t, reply);
  } catch (e) {
    t.reply = String(e.message || e).slice(0, 500);
    t.status = 'error';
    t.finishedAt = Date.now();
  }
  saveTasks();
  notifyTask(t);
}

// continua a MESMA sessão depois de aprovar/negar uma ação pausada (ver
// AGUARDA_APROVACAO) -- fora da taskQueue de propósito: a aprovação pode
// demorar horas (a pessoa só vendo o push depois) e não devia bloquear
// outros Pedidos esperando na fila.
async function resumeTask(t, approved) {
  t.status = 'running';
  saveTasks();
  const followup = approved
    ? 'Autorizado: pode fazer o que você perguntou. Continue e finalize o pedido, respondendo em no máximo 6 linhas o que fez.'
    : 'Negado: não faça essa ação. Finalize respondendo em no máximo 6 linhas o que você faria e o que ficou pendente.';
  try {
    const agent = (t.agent && agentFor(t.agent, null)) || agentFor(null, t.project);
    const scopedAgent = taskScopedAgent(t);
    const dir = taskCoordDir(t);
    fs.mkdirSync(dir, { recursive: true });
    if (scopedAgent) ensureAgentMcpConfig(scopedAgent); else ensureCoordinatorMcpConfig();
    let reply;
    if (t.engine === 'claude') {
      ({ text: reply } = await claudeHeadlessPrompt(dir, followup, t.sessionId));
    } else if (t.engine === 'openclaw') {
      ({ text: reply } = await openclawHeadlessPrompt(dir, followup, agent ? agent.name : 'bit', t.sessionId));
    } else {
      ({ text: reply } = await opencodeHeadlessPrompt(dir, followup, t.sessionId));
    }
    applyTaskReply(t, reply);
  } catch (e) {
    t.reply = String(e.message || e).slice(0, 500);
    t.status = 'error';
    t.finishedAt = Date.now();
  }
  saveTasks();
  notifyTask(t);
}

// --- Coordenador proativo: além de só reagir quando chamado, ele mesmo
// escreve e manda uma notificação resumindo o estado da rede, sem ninguém
// pedir -- diferença entre "ferramenta que só responde" e "tem presença
// própria" (pedido explícito do usuário, depois de ver o resto
// funcionando). Sessão própria (.coordinator-checkin), separada da
// conversa real do Coordenador -- não quer poluir um histórico de
// trabalho com esse ritual diário.
const CHECKIN_DIR = path.join(ROOT, '.coordinator-checkin');
const CHECKIN_HOUR = 8; // horário local da máquina -- ajustável se pegar bem
let lastCheckinDay = null;
async function coordinatorCheckIn() {
  if (!WIN) return;
  try {
    fs.mkdirSync(CHECKIN_DIR, { recursive: true });
    const peers = await discoverForgePeers();
    const offline = KNOWN.filter(k => !peers.some(p => p.dnsName === k.dnsName)).map(k => k.hostname);
    const lines = [
      `${getDeviceName()} (esta máquina): online.`,
      ...peers.map(p => `${p.hostname}: online.`),
      ...offline.map(h => `${h}: não respondeu agora (pode estar desligada).`),
    ];
    const prompt = `Você é o Coordenador do Sploit-Forge, mandando um resumo proativo pro celular da pessoa pela manhã -- ela não pediu agora, você que está avisando. Escreva 1-3 frases curtas e naturais (sem lista, sem "relatório"), como uma mensagem direta mesmo. Dados reais coletados agora:\n${lines.join('\n')}\nSe tudo estiver normal, diga isso breve e com variação (não repita a mesma frase todo dia). Nunca invente problema que não está nos dados acima.`;
    const text = await promptProject(CHECKIN_DIR, prompt);
    await notify('Coordenador', text.slice(0, 500));
  } catch (e) { console.error('[checkin] falhou:', e.message); }
}
function maybeRunCheckIn() {
  const day = new Date().toDateString();
  if (new Date().getHours() >= CHECKIN_HOUR && lastCheckinDay !== day) { lastCheckinDay = day; void coordinatorCheckIn(); }
}
if (WIN) { setInterval(maybeRunCheckIn, 30 * 60 * 1000); maybeRunCheckIn(); }

// achado em 24/11: um reinstall/restart podia deixar o processo ANTIGO
// vivo (zumbi, sem conseguir religar a porta) enquanto o novo assumia --
// confuso de diagnosticar (dois processos, só update.log silencioso).
// Se não conseguir religar a porta, melhor morrer alto e claro (o
// serviço do Windows reinicia sozinho) do que ficar um zumbi mudo.
srv.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    logUpdate(`porta ${PORT} já em uso por outro processo -- encerrando este (provável zumbi de um restart anterior).`);
    process.exit(1);
  }
  logUpdate('erro no servidor HTTP: ' + e.message);
});
srv.listen(PORT, HOST, () => console.log(`FORGE em http://${HOST}:${PORT}`));

// --- porta pública dedicada do relay (bot sem Tailscale) ---------------------
// Só existe no Servidor que vai receber o Funnel (é inofensivo subir em
// qualquer PC -- fica escutando sem nada chegar nela se o Funnel nunca for
// apontado pra essa porta). Superfície mínima de propósito: SÓ estas duas
// rotas, nada do /api/* administrativo mora aqui -- ver comentário em
// RELAY_PORT acima pro porquê.
const relaySrv = http.createServer(async (req, res) => {
  const send = (type, body, code = 200) => { res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(body); };
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/api/announce' && req.method === 'POST') {
    const b = await readBody(req);
    if (b.relay !== true || !safeEq(String(b.relayKey || ''), RELAY_KEY)) return send('application/json', '{"error":"chave de pareamento inválida"}', 401);
    const r = applyAnnounce(b);
    return send('application/json', JSON.stringify(r), r.error ? 400 : 200);
  }
  send('text/plain', 'not found', 404);
});
relaySrv.on('error', e => logUpdate('erro no servidor de relay (porta ' + RELAY_PORT + '): ' + e.message));
const relayWss = new WebSocketServer({ noServer: true });
relaySrv.on('upgrade', (req, sock, head) => {
  if (new URL(req.url, 'http://x').pathname !== '/ws') return sock.destroy();
  relayWss.handleUpgrade(req, sock, head, ws => {
    const timeout = setTimeout(() => ws.close(), 5000);
    ws.once('message', m => {
      clearTimeout(timeout);
      let a; try { a = JSON.parse(m); } catch { return ws.close(); }
      if (a.t !== 'bot-relay') return ws.close();
      botRelayHello(ws, a);
    });
  });
});
relaySrv.listen(RELAY_PORT, HOST, () => console.log(`FORGE relay em http://${HOST}:${RELAY_PORT}`));
