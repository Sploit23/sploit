// Servidor MCP que o FORGE expõe pra qualquer CLI oficial (opencode ou
// Claude Code) conectar como MCP remoto -- ver ensureCoordinatorMcpConfig
// em server.js, que grava isso no opencode.json/.mcp.json de .coordinator.
// Sem fork, sem `--agent` especial: a partir do momento que o CLI tem essa
// config, uma sessão normal (`opencode --continue`/`claude --continue`) já
// ganha as 3 ferramentas abaixo, iguais em qualquer máquina do mesh.
//
// Dispatch local e remoto são tratados igual de propósito: ambos batem em
// POST /api/coordinator/prompt (local em 127.0.0.1, remoto em
// https://<device>), nunca chamando uma função de server.js direto -- isso
// evita acoplamento entre os dois arquivos e mantém o /mcp testável sozinho
// (um curl com o protocolo certo já exercita tudo, sem precisar do resto).
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { z } = require('zod');
const path = require('path');
const fs = require('fs');

// --- escopo por agente ---------------------------------------------------
// Sem ?scope= na URL do /mcp (Pedido livre / projeto sem agente) tudo abaixo
// é no-op: as tools seguem exatamente como sempre foram. Com escopo, o
// server.js já resolveu o token pro projeto/máquina do agente e as
// ferramentas de arquivo (e run_command) passam a recusar o que estiver
// fora dele.
function scopeTokenFromRequest(req) {
  try { return new URL(req.url || '/', 'http://127.0.0.1').searchParams.get('scope') || ''; }
  catch { return ''; }
}

function err(text) { return { content: [{ type: 'text', text }], isError: true }; }

function targetIsLocal(scope, machine) {
  const m = normMaquina(machine);
  if (!m || m === 'local') return true;
  return (scope.localNames || []).some(n => normMaquina(n) === m);
}

// null = permitido; string = motivo da recusa (vira isError na tool).
function scopeMachineError(scope, machine) {
  if (!scope) return null;
  const target = String(machine || '').trim();
  if (targetIsLocal(scope, target)) {
    return scope.isLocal ? null : `agente "${scope.agent}" está limitado à máquina ${scope.machine} -- não pode agir nesta máquina (local)`;
  }
  const allowed = normMaquina(scope.machine);
  if (allowed && normMaquina(target) === allowed) return null;
  return `agente "${scope.agent}" está limitado à máquina ${scope.machine} -- "${target}" está fora do escopo`;
}

// resolve symlink/junção no caminho (ou na pasta-mãe, se o arquivo ainda não
// existe) antes de comparar -- comparar só o texto deixaria um link dentro do
// projeto apontar pra fora do escopo.
function realishPath(p) {
  const abs = path.resolve(String(p));
  try { return fs.realpathSync.native(abs); } catch {}
  // arquivo/pastas ainda inexistentes: sobe até o ancestral existente, resolve
  // symlink/junção dele e recoloca os segmentos que faltam.
  const partes = [];
  let cur = abs;
  while (true) {
    const pai = path.dirname(cur);
    if (pai === cur) return abs;
    partes.unshift(path.basename(cur));
    cur = pai;
    try { return path.join(fs.realpathSync.native(cur), ...partes); } catch {}
  }
}

function pathInScope(scope, target) {
  if (!scope || !scope.projectPath) return false;
  const norm = (s) => {
    const r = path.resolve(String(s)).replace(/[\\/]+$/, '');
    return process.platform === 'win32' ? r.toLowerCase() : r;
  };
  const b = norm(realishPath(scope.projectPath)), x = norm(realishPath(target));
  return x === b || x.startsWith(b + path.sep);
}

function scopePathError(scope, target) {
  if (!scope) return null;
  if (!scope.projectPath) return `agente "${scope.agent}" não tem o projeto "${scope.project}" registrado nesta máquina -- acesso a arquivos bloqueado`;
  if (!pathInScope(scope, target)) return `agente "${scope.agent}" só pode acessar arquivos dentro de ${scope.projectPath} -- "${target}" está fora do escopo`;
  return null;
}

async function fetchJson(url, token, opts) {
  try {
    const res = await fetch(url, { ...opts, headers: { Authorization: 'Bearer ' + token, ...(opts && opts.headers) }, signal: AbortSignal.timeout(8000) });
    if (!res.ok) return undefined;
    return await res.json();
  } catch { return undefined; }
}

// descoberta ao vivo: este FORGE + todo FORGE já anunciado (ver
// /api/known-devices em server.js) -- nunca precisa registrar nada na mão,
// todo projeto de toda máquina do mesh já aparece aqui.
async function listAllProjects(ctx) {
  const out = [];
  // ...p preserva alive/snap/last/dirty (de projectInfo() em server.js) --
  // a ferramenta MCP ignora esses campos, mas a tela "Projetos" do app
  // (GET /api/all-projects) precisa deles pra mostrar status de sessão
  // igual já mostrava antes, só que agora pra local E remoto.
  const local = await fetchJson(`http://127.0.0.1:${ctx.port}/api/projects`, ctx.token);
  for (const p of local || []) out.push({ ...p, alias: p.name, directory: p.path, machine: 'local' });
  const known = await fetchJson(`http://127.0.0.1:${ctx.port}/api/known-devices`, ctx.token);
  const remotes = await Promise.all((known || []).map(async d => {
    const remote = await fetchJson(`https://${d.dnsName}/api/projects`, d.token);
    return (remote || []).map(p => ({ ...p, alias: p.name, directory: p.path, machine: d.dnsName, token: d.token }));
  }));
  for (const group of remotes) out.push(...group);
  return out;
}

// despacha uma instrução pra um projeto já resolvido (local ou remoto) --
// extraído pra ser reusado tanto pela ferramenta MCP `dispatch` quanto
// por POST /api/projects/:alias/chat em server.js (tocar num ícone no
// app, sem precisar do Coordenador "adivinhar" qual projeto é).
async function dispatchToProject(entry, instruction, ctx) {
  const base = entry.machine === 'local' ? `http://127.0.0.1:${ctx.port}` : `https://${entry.machine}`;
  const token = entry.machine === 'local' ? ctx.token : entry.token;
  const res = await fetch(`${base}/api/coordinator/prompt`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ directory: entry.directory, instruction }),
    signal: AbortSignal.timeout(120000),
  });
  const j = await res.json();
  if (j.error) throw new Error(j.error);
  return j.reply || '(sem resposta)';
}

// move os arquivos de um projeto já resolvido (local ou remoto) pra outra
// máquina conhecida -- extraído pra ser reusado tanto pela ferramenta MCP
// `transfer_project` quanto por POST /api/projects/:alias/transfer (soltar
// um ícone arrastado em cima de outro dispositivo). Resolve a máquina de
// destino e dispara o /api/relay-send dela a partir da ORIGEM de verdade
// (que pode ser remota também -- diferente de sendToDevice() no cliente,
// que só sabe mandar a partir desta própria máquina).
async function transferProjectTo(entry, toMachine, ctx) {
  const known = (await fetchJson(`http://127.0.0.1:${ctx.port}/api/known-devices`, ctx.token)) || [];
  const dest = known.find(m => m.hostname === toMachine || m.dnsName === toMachine || m.dnsName.startsWith(toMachine + '.'));
  if (!dest) {
    const names = known.map(m => m.hostname).join(', ') || '(nenhuma)';
    throw new Error(`Máquina "${toMachine}" não encontrada. Conhecidas: ${names}`);
  }
  const sourceBase = entry.machine === 'local' ? `http://127.0.0.1:${ctx.port}` : `https://${entry.machine}`;
  const sourceToken = entry.machine === 'local' ? ctx.token : entry.token;
  const res = await fetch(`${sourceBase}/api/relay-send`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${sourceToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: entry.directory, targetUrl: `https://${dest.dnsName}`, targetToken: dest.token, name: entry.alias }),
    signal: AbortSignal.timeout(120000),
  });
  const j = await res.json();
  if (j.error) throw new Error(j.error);
  // é "transferir" de verdade, não "copiar" -- depois de garantir a cópia
  // no destino, remove a origem (lixeira, recuperável -- não exclusão
  // definitiva). Sem bloquear a transferência inteira se essa limpeza
  // falhar (ex: pasta fora do FORGE_ROOT da origem, mesma trava de
  // segurança que o DELETE normal já tem): o projeto já está seguro no
  // destino, só avisa no log em vez de reportar a operação como falha.
  try {
    const delRes = await fetch(`${sourceBase}/api/projects/${encodeURIComponent(entry.alias)}?mode=trash`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${sourceToken}` },
      signal: AbortSignal.timeout(30000),
    });
    if (!delRes.ok) console.error('[transfer] não consegui limpar a origem:', delRes.status, await delRes.text().catch(() => ''));
  } catch (e) { console.error('[transfer] não consegui limpar a origem:', e.message) }
  return dest.hostname;
}

// pergunta de triagem pro motor local (CUDA, roda via /api/triagem em
// server.js) -- tenta esta máquina primeiro, senão percorre os devices
// já conhecidos até achar um que tenha um motor configurado. Não fica
// hardcoded em qual PC tem GPU: qualquer um que configurar
// FMM_ENGINE_DIR no .env passa a responder, sem mudar este arquivo.
async function askLocalModel(question, ctx) {
  const tryHost = async (base, token) => {
    try {
      const res = await fetch(`${base}/api/triagem`, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ question }),
        signal: AbortSignal.timeout(60000),
      });
      if (!res.ok) return undefined;
      return (await res.json()).reply;
    } catch { return undefined; }
  };
  const local = await tryHost(`http://127.0.0.1:${ctx.port}`, ctx.token);
  if (local !== undefined) return local;
  const known = (await fetchJson(`http://127.0.0.1:${ctx.port}/api/known-devices`, ctx.token)) || [];
  for (const d of known) {
    const reply = await tryHost(`https://${d.dnsName}`, d.token);
    if (reply !== undefined) return reply;
  }
  throw new Error('nenhum motor local de triagem disponível na malha');
}

// --- acesso "como se estivesse no PC" ---
// Todas essas tools batem no server local com o token desta máquina; quando
// vem {machine}, o próprio server relaya pro device certo (mesmo padrão de
// proxy das rotas existentes) -- aqui não precisa saber quem é remoto.
async function postJson(url, token, body, timeout = 180000) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j.error || ('respondeu ' + res.status));
  return j;
}

// Captura de tela via PowerShell (System.Drawing) executada pelo /api/run do
// PC alvo. Em PCs onde o FORGE roda como serviço (sessão 0, sem desktop), cai
// no agente local 'shot-agent.mjs' (porta 8791) que roda na sessão do usuário.
const SCREENSHOT_PS = `$ErrorActionPreference = 'Stop'
function Shot-Direto {
  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -AssemblyName System.Drawing
  $vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
  $w = [int]$vs.Width; $h = [int]$vs.Height
  if ($w -le 0 -or $h -le 0) { throw 'sem tela virtual' }
  $bmp = New-Object System.Drawing.Bitmap $w, $h
  try {
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    try { $g.CopyFromScreen($vs.Left, $vs.Top, 0, 0, $bmp.Size) } finally { $g.Dispose() }
    $ms = New-Object System.IO.MemoryStream
    try { $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png); $b64 = [Convert]::ToBase64String($ms.ToArray()) } finally { $ms.Dispose() }
  } finally { $bmp.Dispose() }
  return [pscustomobject]@{ ok = $true; width = $w; height = $h; png = $b64 }
}
try { $r = Shot-Direto } catch {
  $msg = $_.Exception.Message
  $r = $null
  try {
    $tok = (Get-Content -LiteralPath 'C:/ProgramData/SploitForge/orbe/data/shot-token.txt' -Raw -ErrorAction Stop).Trim()
    $h2 = Invoke-RestMethod -Uri 'http://127.0.0.1:8791/shot' -Headers @{ 'x-shot-token' = $tok } -TimeoutSec 25 -ErrorAction Stop
    if ($h2.ok -and $h2.png) { $r = [pscustomobject]@{ ok = $true; width = $h2.width; height = $h2.height; png = $h2.png; via = 'agente-sessao' } }
  } catch {}
  if (-not $r) { $r = [pscustomobject]@{ ok = $false; erro = $msg } }
}
$r | ConvertTo-Json -Compress`;

async function meshDevices(ctx) {
  return (await fetchJson(`http://127.0.0.1:${ctx.port}/api/mesh`, ctx.token)) || [];
}

function normMaquina(s) {
  return String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
}

// Aceita o nome como o modelo/humano fala ("Escritório", "servidor", dnsName)
// e devolve o alvo canônico pro /api/run: "" = esta máquina (o /api/run local
// só procura outras máquinas em KNOWN), senão hostname/dnsName conhecido.
async function resolverMaquina(ctx, machine) {
  const alvo = String(machine || "").trim();
  if (!alvo) return { alvo: "", dev: null };
  try {
    const devs = await meshDevices(ctx);
    const n = normMaquina(alvo);
    const self = devs.find((d) => d.self);
    const nomesSelf = [self?.hostname, self?.dnsName, "esta maquina"].filter(Boolean).map(normMaquina);
    if (nomesSelf.includes(n)) return { alvo: "", dev: self || null };
    const dev = devs.find((d) => !d.self && [d.hostname, d.dnsName].filter(Boolean).map(normMaquina).includes(n));
    if (dev) return { alvo: dev.dnsName || dev.hostname, dev };
  } catch {}
  return { alvo, dev: null };
}

function createMcpServer(ctx, scope) {
  const server = new McpServer({ name: 'sploit-forge', version: '1.0.0' });

  server.registerTool('list_projects', {
    description: 'Lista todo projeto conhecido em todas as máquinas Sploit-Forge na rede (esta e as outras já anunciadas), cada um marcado com a máquina onde vive ("local" ou o hostname).',
    inputSchema: {},
  }, async () => {
    const entries = await listAllProjects(ctx);
    const text = entries.length === 0
      ? '(nenhum projeto encontrado)'
      : entries.map(e => `${e.alias} -> ${e.machine === 'local' ? '' : `[${e.machine}] `}${e.directory}`).join('\n');
    return { content: [{ type: 'text', text }] };
  });

  server.registerTool('dispatch', {
    description: "Envia uma instrução em linguagem natural pra sessão de outro projeto -- funciona igual esteja o projeto nesta máquina ou em outra do Sploit-Forge (resolvido automaticamente via list_projects). Reaproveita a sessão existente daquele projeto ou cria uma nova. Use pra 'continuar/trabalhar/ajustar o projeto X' -- não pra mover arquivos entre máquinas (use transfer_project).",
    inputSchema: { project: z.string(), instruction: z.string() },
  }, async ({ project, instruction }) => {
    if (scope) return err(`agente "${scope.agent}" não tem a ferramenta dispatch -- essa ação é de nível de malha, fora do escopo de um agente de projeto.`);
    const entries = await listAllProjects(ctx);
    const entry = entries.find(e => e.alias === project);
    if (!entry) {
      const names = entries.map(e => e.alias).join(', ') || '(nenhum)';
      return { content: [{ type: 'text', text: `Projeto "${project}" não encontrado. Conhecidos: ${names}` }], isError: true };
    }
    try {
      const text = await dispatchToProject(entry, instruction, ctx);
      return { content: [{ type: 'text', text }] };
    } catch (e) {
      return { content: [{ type: 'text', text: `"${project}" (${entry.machine}) falhou: ${String(e.message || e)}` }], isError: true };
    }
  });

  server.registerTool('transfer_project', {
    description: "Move os arquivos de um projeto inteiro de uma máquina Sploit-Forge pra outra. Use pra 'mandar/mover/copiar o projeto X pra máquina Y' -- não pra despachar uma instrução (use dispatch).",
    inputSchema: { alias: z.string(), toMachine: z.string() },
  }, async ({ alias, toMachine }) => {
    if (scope) return err(`agente "${scope.agent}" não tem a ferramenta transfer_project -- essa ação é de nível de malha, fora do escopo de um agente de projeto.`);
    const entries = await listAllProjects(ctx);
    const entry = entries.find(e => e.alias === alias);
    if (!entry) return { content: [{ type: 'text', text: `Projeto "${alias}" não encontrado.` }], isError: true };
    try {
      const hostname = await transferProjectTo(entry, toMachine, ctx);
      return { content: [{ type: 'text', text: `"${alias}" transferido de ${entry.machine === 'local' ? 'esta máquina' : entry.machine} pra ${hostname}.` }] };
    } catch (e) {
      return { content: [{ type: 'text', text: `Transferência de "${alias}" falhou: ${String(e.message || e)}` }], isError: true };
    }
  });

  server.registerTool('ask_local_model', {
    description: "Pergunta rápida/trivial pro motor de IA local (CUDA, sem custo de nuvem) -- resolve na hora coisas simples (conta, lembrete de sintaxe, resumo curto) sem gastar o modelo caro. Não serve pra tarefas que exigem ferramentas/arquivos -- é só pergunta e resposta em texto.",
    inputSchema: { question: z.string() },
  }, async ({ question }) => {
    try {
      const reply = await askLocalModel(question, ctx);
      return { content: [{ type: 'text', text: reply || '(sem resposta)' }] };
    } catch (e) {
      return { content: [{ type: 'text', text: `Triagem falhou: ${String(e.message || e)}` }], isError: true };
    }
  });

  server.registerTool('list_devices', {
    description: 'Lista as máquinas Sploit-Forge da rede (esta e as outras) com o status online/offline AGORA, nome e endereço Tailscale. As marcadas como piloto têm o app completo (terminal, chat, projetos) instalado; as demais são bots e só respondem comandos. Use antes de run_command/read_file/list_dir quando não souber em qual PC está a coisa.',
    inputSchema: {},
  }, async () => {
    const devices = await meshDevices(ctx);
    if (!devices.length) return { content: [{ type: 'text', text: '(nenhuma máquina encontrada)' }] };
    const text = devices.map(d => `${d.online ? '●' : '○'} ${d.hostname}${d.self ? ' (esta máquina)' : ''}${d.pilot ? ' [piloto]' : ''} — ${d.relay ? ('via relay' + (d.relayVia ? ' (' + d.relayVia + ')' : '')) : (d.dnsName || 'sem endereço Tailscale')}${d.online && d.ms != null ? ' · ' + d.ms + 'ms' : d.online ? '' : ' · offline'}`).join('\n');
    return { content: [{ type: 'text', text }] };
  });

  server.registerTool('run_command', {
    description: 'Roda um comando de shell numa máquina da rede e devolve stdout/stderr/código -- é o equivalente a abrir um terminal naquele PC (Windows: PowerShell; Linux: bash). Use "machine" com o nome ou endereço de list_devices (omita pra rodar nesta máquina) e "cwd" pra rodar dentro de uma pasta. Pra investigar ("por que o programa X parou"), prefira comandos de leitura (logs, processos, serviços, git status); só use comandos destrutivos quando o usuário pedir explicitamente.',
    inputSchema: { cmd: z.string(), machine: z.string().optional(), cwd: z.string().optional(), timeout: z.number().optional() },
  }, async ({ cmd, machine, cwd, timeout }) => {
    try {
      const merr = scopeMachineError(scope, machine);
      if (merr) return err(merr);
      // com escopo, roda na pasta do projeto do agente por padrão; um cwd
      // explícito precisa continuar dentro dela (mesma trava das tools de
      // arquivo) -- sem escopo, cwd/machine seguem livres como sempre.
      let runCwd = cwd;
      if (scope && scope.projectPath) {
        if (!runCwd) runCwd = scope.projectPath;
        else { const perr = scopePathError(scope, runCwd); if (perr) return err(perr); }
      }
      const j = await postJson(`http://127.0.0.1:${ctx.port}/api/run`, ctx.token, { cmd, machine, cwd: runCwd, timeout }, Math.min(timeout || 120000, 600000) + 30000);
      const parts = [`[${j.machine || 'esta máquina'}] code ${j.code}${j.cwd ? ' · ' + j.cwd : ''}`];
      if (j.stdout) parts.push(j.stdout.trimEnd());
      if (j.stderr) parts.push('[stderr]\n' + j.stderr.trimEnd());
      return { content: [{ type: 'text', text: parts.join('\n') }], isError: j.code !== 0 };
    } catch (e) {
      return { content: [{ type: 'text', text: `run_command falhou: ${String(e.message || e)}` }], isError: true };
    }
  });

  server.registerTool('screenshot', {
    description: 'Tira um print (captura de tela) de uma máquina da rede e devolve a imagem PNG + o tamanho. Use "machine" com o nome de list_devices (ex.: Escritorio, Servidor); omita pra capturar a tela desta máquina. Em PCs sem sessão gráfica ativa (serviço em sessão 0) a captura falha — nesse caso peça um print de outro PC. A imagem aparece na conversa; descreva o que vê.',
    inputSchema: { machine: z.string().optional(), note: z.string().optional() },
  }, async ({ machine }) => {
    try {
      const merr = scopeMachineError(scope, machine);
      if (merr) return err(merr);
      // "machine" pode ser o nome desta própria máquina (ex.: Servidor): o
      // /api/run do FORGE só procura em KNOWN (outras máquinas), então trata
      // como local omitindo o machine; nomes com acento/caixa viram o hostname
      // canônico da malha.
      const alvoInfo = await resolverMaquina(ctx, machine);
      const alvo = alvoInfo.alvo;
      const nomeAlvo = alvoInfo.dev?.hostname || alvo || "";
      const cmd = SCREENSHOT_PS;
      const j = await postJson(`http://127.0.0.1:${ctx.port}/api/run`, ctx.token, { cmd, machine: alvo || undefined, timeout: 90000 }, 120000);
      if (j.error) return { content: [{ type: 'text', text: `screenshot falhou: ${j.error}` }], isError: true };
      const linhas = String(j.stdout || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      let out = null;
      for (let i = linhas.length - 1; i >= 0; i--) {
        if (linhas[i].startsWith('{')) { try { out = JSON.parse(linhas[i]); break; } catch {} }
      }
      if (!out) return { content: [{ type: 'text', text: `screenshot falhou: resposta inesperada do PC (${String(j.stderr || j.stdout || '').trim().slice(0, 300)})` }], isError: true };
      const quem = nomeAlvo || machine || 'esta máquina';
      const dica = out.erro && /identificador inv|invalid handle|sessao 0|sessão 0|sem tela/i.test(out.erro)
        ? ' — essa máquina está sem sessão gráfica acessível agora (serviço em sessão 0 e sem agente de captura ativo); tente outro PC com a área de trabalho ativa.'
        : '';
      if (!out.ok || !out.png) {
        return { content: [{ type: 'text', text: `screenshot falhou em ${quem}: ${out.erro || 'sem imagem'}${dica}` }], isError: true };
      }
      return {
        content: [
          { type: 'text', text: `Print de ${quem} (${out.width}x${out.height}${out.via ? ', via ' + out.via : ''}).` },
          { type: 'image', data: out.png, mimeType: 'image/png' },
        ],
      };
    } catch (e) {
      return { content: [{ type: 'text', text: `screenshot falhou: ${String(e.message || e)}` }], isError: true };
    }
  });

  server.registerTool('support_act', {
    description: 'Age no mouse/teclado de outra máquina (ou desta) via agente de sessão: cursor, move, click, drag, scroll, type, key, wait. Use junto com screenshot pra ver a tela antes/depois. Toda ação real exige confirm:true -- primeiro rode com dry:true pra validar parâmetros/coordenadas sem efeito, confira o alvo e repita com confirm:true. Prefira ações pequenas e inofensivas; não digite senhas nem apague nada sem o usuário pedir.',
    inputSchema: {
      machine: z.string().optional(),
      acao: z.enum(['cursor', 'move', 'click', 'drag', 'scroll', 'type', 'key', 'wait']),
      x: z.number().optional(), y: z.number().optional(),
      x1: z.number().optional(), y1: z.number().optional(),
      x2: z.number().optional(), y2: z.number().optional(),
      botao: z.number().optional(), vezes: z.number().optional(),
      duracao_ms: z.number().optional(),
      dx: z.number().optional(), dy: z.number().optional(),
      texto: z.string().optional(),
      teclas: z.array(z.string()).optional(),
      ms: z.number().optional(),
      dry: z.boolean().optional(),
      confirm: z.boolean().optional(),
      nota: z.string().optional(),
    },
  }, async (args) => {
    try {
      const merr = scopeMachineError(scope, args.machine);
      if (merr) return err(merr);
      const dry = args.dry === true;
      if (!dry && args.confirm !== true) {
        return err(`support_act: "${args.acao}" é uma ação real e exige confirm:true no mesmo chamado. Rode primeiro com dry:true pra validar parâmetros/coordenadas sem efeito, confira o alvo com screenshot e repita com confirm:true.`);
      }
      if (typeof args.texto === 'string' && args.texto.length > 4000) return err('support_act: texto longo demais (máx 4000 caracteres).');
      const alvoInfo = await resolverMaquina(ctx, args.machine);
      const body = { acao: args.acao, machine: alvoInfo.alvo || undefined, confirm: !dry };
      for (const k of ['x', 'y', 'x1', 'y1', 'x2', 'y2', 'botao', 'vezes', 'duracao_ms', 'dx', 'dy', 'ms']) {
        if (typeof args[k] === 'number' && Number.isFinite(args[k])) body[k] = args[k];
      }
      if (typeof args.texto === 'string') body.texto = args.texto;
      if (Array.isArray(args.teclas)) body.teclas = args.teclas.slice(0, 6).map(t => String(t).slice(0, 40));
      if (args.nota) body.nota = String(args.nota).slice(0, 200);
      if (dry) body.dry = true;
      const j = await postJson(`http://127.0.0.1:${ctx.port}/api/support/act`, ctx.token, body, 70000);
      const quem = alvoInfo.dev?.hostname || (alvoInfo.alvo ? alvoInfo.alvo : 'esta máquina');
      const resumo = Object.keys(j).filter(k => k !== 'ok').map(k => `${k}=${typeof j[k] === 'object' ? JSON.stringify(j[k]) : j[k]}`).join(' ');
      return { content: [{ type: 'text', text: `support_act ${args.acao} em ${quem}${dry ? ' (dry)' : ''}: ${j.ok === false ? 'falhou' : 'ok'}${resumo ? ' · ' + resumo : ''}` }], isError: j.ok === false };
    } catch (e) {
      return { content: [{ type: 'text', text: `support_act falhou: ${String(e.message || e)}` }], isError: true };
    }
  });

  server.registerTool('read_file', {
    description: 'Lê um arquivo de texto de qualquer máquina da rede (caminho absoluto). Recusa arquivo binário -- pra binário use run_command (rz-bin/strings).',
    inputSchema: { path: z.string(), machine: z.string().optional() },
  }, async ({ path: filePath, machine }) => {
    try {
      const merr = scopeMachineError(scope, machine);
      if (merr) return err(merr);
      const perr = scopePathError(scope, filePath);
      if (perr) return err(perr);
      const j = await postJson(`http://127.0.0.1:${ctx.port}/api/file`, ctx.token, { op: 'read', path: filePath, machine });
      return { content: [{ type: 'text', text: j.content === '' ? `(arquivo vazio: ${j.path})` : j.content }] };
    } catch (e) {
      return { content: [{ type: 'text', text: `read_file falhou: ${String(e.message || e)}` }], isError: true };
    }
  });

  server.registerTool('write_file', {
    description: 'Cria ou sobrescreve um arquivo de texto em qualquer máquina da rede (caminho absoluto; cria as pastas que faltarem). Pra mudança pequena em arquivo existente, prefira edit_file.',
    inputSchema: { path: z.string(), content: z.string(), machine: z.string().optional() },
  }, async ({ path: filePath, content, machine }) => {
    try {
      const merr = scopeMachineError(scope, machine);
      if (merr) return err(merr);
      const perr = scopePathError(scope, filePath);
      if (perr) return err(perr);
      const j = await postJson(`http://127.0.0.1:${ctx.port}/api/file`, ctx.token, { op: 'write', path: filePath, content, machine });
      return { content: [{ type: 'text', text: `ok: ${j.path} (${j.size} bytes)` }] };
    } catch (e) {
      return { content: [{ type: 'text', text: `write_file falhou: ${String(e.message || e)}` }], isError: true };
    }
  });

  server.registerTool('edit_file', {
    description: 'Troca um trecho de texto por outro num arquivo de qualquer máquina da rede. Use "all": true pra trocar todas as ocorrências. Falha se o trecho "old" não existir (assim você não grava nada por engano).',
    inputSchema: { path: z.string(), old: z.string(), new: z.string(), all: z.boolean().optional(), machine: z.string().optional() },
  }, async ({ path: filePath, old, new: neu, all, machine }) => {
    try {
      const merr = scopeMachineError(scope, machine);
      if (merr) return err(merr);
      const perr = scopePathError(scope, filePath);
      if (perr) return err(perr);
      const j = await postJson(`http://127.0.0.1:${ctx.port}/api/file`, ctx.token, { op: 'edit', path: filePath, old, new: neu, all, machine });
      return { content: [{ type: 'text', text: `ok: ${j.replacements} substituição(ões) em ${j.path}` }] };
    } catch (e) {
      return { content: [{ type: 'text', text: `edit_file falhou: ${String(e.message || e)}` }], isError: true };
    }
  });

  server.registerTool('list_dir', {
    description: 'Lista o conteúdo de uma pasta em qualquer máquina da rede (caminho absoluto), com tamanho e se é pasta. Sem "path", mostra os pontos de partida daquele PC (drives/atalhos).',
    inputSchema: { path: z.string().optional(), machine: z.string().optional() },
  }, async ({ path: dirPath, machine }) => {
    try {
      const merr = scopeMachineError(scope, machine);
      if (merr) return err(merr);
      // sem path, uma sessão com escopo lista a raiz do próprio projeto em
      // vez das unidades do PC (que ficam fora do escopo).
      const target = dirPath || (scope && scope.projectPath) || '';
      const perr = scopePathError(scope, target);
      if (perr) return err(perr);
      const qs = [machine ? 'machine=' + encodeURIComponent(machine) : '', target ? 'path=' + encodeURIComponent(target) : ''].filter(Boolean).join('&');
      const j = qs
        ? await fetchJson(`http://127.0.0.1:${ctx.port}/api/browse?${qs}`, ctx.token)
        : await fetchJson(`http://127.0.0.1:${ctx.port}/api/browse`, ctx.token);
      if (!j) throw new Error('sem resposta');
      if (j.error) throw new Error(j.error);
      if (j.dirs && !j.files) return { content: [{ type: 'text', text: j.dirs.map(d => d.path).join('\n') || '(vazio)' }] };
      const lines = [
        ...(j.dirs || []).map(d => d.name + '/'),
        ...(j.files || []).map(f => `${f.name} (${f.size} bytes)`),
      ];
      return { content: [{ type: 'text', text: `${j.path}\n` + (lines.join('\n') || '(vazio)') }] };
    } catch (e) {
      return { content: [{ type: 'text', text: `list_dir falhou: ${String(e.message || e)}` }], isError: true };
    }
  });

  server.registerTool('update_app', {
    description: 'Força o Sploit-Forge a se atualizar AGORA (baixa a versão nova do branch dev e reinicia o serviço naquele PC). Com "machine" atualiza só aquela máquina; sem, atualiza todas as que estão online. Use pra "atualiza o Sploit", "põe a versão nova em todo mundo", "atualiza o app do PC X".',
    inputSchema: { machine: z.string().optional() },
  }, async ({ machine }) => {
    if (scope) return err(`agente "${scope.agent}" não tem a ferramenta update_app -- essa ação é de nível de malha, fora do escopo de um agente de projeto.`);
    try {
      const devices = (await meshDevices(ctx)).filter(d => d.online);
      const targets = machine
        ? devices.filter(d => (d.hostname || '').toLowerCase() === machine.toLowerCase() || (d.dnsName || '').toLowerCase() === machine.toLowerCase())
        : devices;
      if (!targets.length) return { content: [{ type: 'text', text: `máquina "${machine}" não encontrada ou offline` }], isError: true };
      const lines = [];
      for (const d of targets) {
        try {
          if (d.self) await postJson(`http://127.0.0.1:${ctx.port}/api/check-updates`, ctx.token, {}, 20000);
          else if (d.relay) await postJson(`http://127.0.0.1:${ctx.port}/api/check-updates`, ctx.token, { machine: d.hostname }, 20000);
          else await postJson(`http://127.0.0.1:${ctx.port}/api/check-updates`, ctx.token, { dnsName: d.dnsName }, 20000);
          lines.push(`${d.hostname}: pedido de atualização enviado (reinicia em segundos se houver versão nova)`);
        } catch (e) {
          lines.push(`${d.hostname}: falhou -- ${String(e.message || e)}`);
        }
      }
      return { content: [{ type: 'text', text: lines.join('\n') }] };
    } catch (e) {
      return { content: [{ type: 'text', text: `update_app falhou: ${String(e.message || e)}` }], isError: true };
    }
  });

  return server;
}

// uma instância de McpServer+transport por requisição (modo stateless do
// SDK -- sessionIdGenerator: undefined) -- sem estado pra gerenciar entre
// chamadas, condizente com o resto do FORGE (tudo request/response simples).
async function handleMcpRequest(req, res, ctx) {
  // ?scope= vem da URL que ensureMcpConfig gravou na pasta da sessão do
  // agente. O token só identifica o agente; projeto/máquina permitidos são
  // resolvidos no server.js (AGENTS/PROJECTS), nunca vindos do cliente.
  const scopeToken = scopeTokenFromRequest(req);
  let scope = null;
  if (scopeToken) {
    scope = typeof ctx.resolveScope === 'function' ? ctx.resolveScope(scopeToken) : null;
    if (!scope) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'escopo de agente inválido ou desconhecido' }));
      return;
    }
  }
  const server = createMcpServer(ctx, scope);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on('close', () => { void transport.close(); void server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res);
}

module.exports = { handleMcpRequest, createMcpServer, pathInScope, listAllProjects, dispatchToProject, transferProjectTo };
