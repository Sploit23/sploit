# Sploit-Forge — guia de handoff / status do projeto

Documento pra qualquer agente de IA (ou pessoa) que vá continuar o
desenvolvimento a partir daqui, sem precisar reconstruir o contexto do
zero. Escrito em 2026-10-28, atualizado em 2026-11-29.

## O que é isso

- **Sploit** — fork do [opencode](https://github.com/sst/opencode) (CLI de
  agente de código no terminal). Hoje **sem nenhuma modificação própria**
  pra fins de produto — o que existia (sistema `coordinator` dentro do
  CLI) foi deliberadamente revertido em 28/10 e virou uma feature do
  Sploit-Forge via MCP (ver seção "Coordenador"), justamente pra não
  precisar manter um fork remesclado pra sempre. O repo continua sendo
  esse fork só porque é onde o código-fonte do Sploit-Forge mora
  (`packages/opencode/src/cli/cmd/forge/`), não porque o CLI em si
  precise ser diferente do opencode oficial.
- **Sploit-Forge** (código ainda com nome interno "FORGE" em vários
  lugares) — sistema de controle remoto multi-PC/multi-plataforma: um
  servidor Node roda em cada máquina (Serviço do Windows OU `systemd` no
  Linux/ARM), acessível via PWA (celular/navegador) e, opcionalmente, um
  app desktop (Electron, ícone na bandeja + janela nativa). É o produto
  real sendo construído/usado agora.

## Arquitetura recomendada: 1 PC gráfico + N bots

Não existe servidor central — cada máquina roda seu próprio FORGE
independente (mesh via Tailscale, cada um com seu token). O padrão
adotado na prática: **um PC "base"** com a instalação gráfica completa
(é o link que a pessoa realmente abre no celular/PWA pra ver e
gerenciar tudo) e **os demais como "bots"** (`-Headless` no Windows,
`FORGE_HEADLESS=1` no Linux/ARM) — nenhum ícone/atalho/app visível, só o serviço rodando em
segundo plano, controlado inteiramente pela malha. Gerenciar projeto,
mover/apagar, navegar e transferir arquivo, checar atualização e ver
estatística já funcionam em qualquer PC bot **sem abrir o link dele** —
tudo repassado pela malha usando o token de cada device (mesmo padrão de
proxy em várias rotas de `server.js`: resolve `KNOWN.find(dnsName)`,
repassa com o token do dono). A única coisa que ainda exige trocar pro
link de um PC específico é abrir um terminal de verdade
(opencode/claude/shell) nele — depende de WebSocket preso à origem
daquele PC; um relay de WebSocket entre PCs resolveria isso de vez, não
construído ainda.

## Onde está hospedado

- Repo: **`github.com/Sploit23/sploit`** — é um **fork próprio**, não o
  `sst/opencode` original (esse continua existindo como remote `origin`,
  mas não é onde o trabalho acontece).
- Branch de trabalho e **default branch do repo**: `dev`.
- O histórico de commits foi **reescrito/squashed** recentemente — só tem
  o histórico do Sploit-Forge a partir de um commit raiz único, sem os
  ~15.868 commits herdados do `opencode` original (decisão deliberada, pra
  tirar os 1000+ "contribuidores" que não eram deste projeto).

## Arquitetura — onde mexer

- `packages/opencode/src/cli/cmd/forge/app/` — **código-fonte canônico**
  do servidor FORGE:
  - `server.js` — servidor HTTP+WS principal (projetos, terminal,
    explorer/arquivos cross-device, `/api/exec`, auto-update (5 em 5 min),
    auto-anúncio entre PCs (reciproco e imediato pra device novo),
    servidor MCP do Coordenador, `opencode serve` supervisionado, motor
    FMM de triagem via `/api/triagem`). Também serve o app mínimo `/hub`
    (`HUB_HTML`, embutido no próprio server.js pra viajar no auto-update
    sem regenerar `assets.ts`) e as rotas de acesso remoto genérico
    `/api/mesh`, `/api/run` e `/api/file` (ver seção "App simples + acesso
    remoto total").
  - `mcp-coordinator.js` — servidor MCP (`list_projects`/`dispatch`/
    `transfer_project`/`ask_local_model`) que `server.js` expõe em
    `POST /mcp`. Ver seção "Coordenador" abaixo.
  - `index.html` — o app inteiro (PWA + conteúdo das janelas do Electron)
    num arquivo só. Visual (reformado em 29/10): paleta void/cyan/violeta
    (`--bg:#05070d` `--blue:#3ef0d8` `--purple:#a855f7` `--pink:#ef4fd8`
    `--ok:#2dd4a5`), scanline sutil de fundo, toques monospace em
    status/terminal/Coordenador, fonte Inter/Segoe UI, sidebar fixa
    (desktop) ou barra inferior (celular). Telas: Dispositivos (stats +
    troca de PC sem navegar, ver abaixo), Projetos (ícones cross-PC,
    filtro por device), Arquivos (ícones, cross-device, arrastar pra
    outro PC), Pareamento (só QR/link agora — gerenciar device é em
    Dispositivos), Coordenador (terminal cross-PC).
  - `sessions-native.js` — motor de sessão de terminal pro Windows nativo
    (ConPTY via `node-pty`, sem tmux).
  - `sessions-tmux.js` — equivalente pro Linux/WSL/ARM (via tmux).
  - `win-service.js` — registra o server.js como Serviço do Windows
    (`node-windows`), tem uma ação `safe-restart` que reinicia via Task
    Scheduler (nunca usar `Restart-Service` direto de dentro de uma sessão
    hospedada pelo próprio FORGE — mata o processo no meio do restart).
    **Importante**: só registra um conjunto FIXO de env vars no Serviço na
    hora do `install` (`FORGE_TOKEN`/`FORGE_ROOT`/`PORT`/`HOST`/
    `OPENCODE_BIN`/`CLAUDE_BIN`/`FORGE_USER_PROFILE`) — qualquer variável
    nova no `.env` não chegaria lá só reiniciando. Corrigido em 30/10:
    `server.js` agora lê o `.env` direto do arquivo no boot, então um
    restart normal já basta pra qualquer variável nova, sem precisar
    tocar neste arquivo a cada uma.
  - `win-native-install.ps1` — instalador Windows de um comando. O flag
    `-Headless` (que também pode vir de `$env:FORGE_HEADLESS`) sobrevive ao
    UAC e pula opencode/Claude Code, app de bandeja, UI web
    (`index.html`/`vendor/`), `sessions-tmux.js`, `mcp-coordinator.js` e os
    pacotes npm `web-push`/`@modelcontextprotocol/sdk`/`zod`. Grava
    `FORGE_HEADLESS=1` no `.env` pra o `server.js` continuar em modo bot
    depois do restart.
  - `bootstrap.sh` — instalador Linux/ARM de um comando (`systemd`,
    idempotente — seguro rodar de novo pra atualizar, já que esse path
    não tem auto-update). Também suporta `FORGE_HEADLESS=1` (adicionado
    em 30/10, mesma lógica do lado Windows) — essencial em Raspberry
    Pi/ARM, onde nem sempre tem build oficial de opencode/Claude Code.
- `packages/opencode/src/cli/cmd/forge/assets.ts` — **gerado**, não editar
  na mão. Depois de qualquer mudança em `app/`, rodar:
  ```
  bun run packages/opencode/script/gen-forge-assets.ts
  bunx prettier --write packages/opencode/src/cli/cmd/forge/assets.ts
  ```
  Não embute `bootstrap.sh`/`win-native-install.ps1`/`*.ps1` — esses são
  buscados em tempo real do GitHub raw pelos próprios instaladores.
- `app/bit.js` — Bit, status ao vivo em terminal (substituiu
  `packages/forge-tray/`, removido em 28/11 — ver seção própria abaixo).
- `README.md` — **comando de instalação canônico**. Sempre atualizar aqui
  primeiro; não repassar o comando de cabeça numa conversa.

## Máquinas reais rodando isso hoje

Cinco dispositivos, todos na mesma rede Tailscale, todos se enxergando e
se controlando mutuamente:

1. **Casa** — o PC "base": instalação gráfica completa, é o link que a
   pessoa realmente usa.
2. **Escritório** (apelido "Nitro", pela GPU) — bot (sem app de bandeja,
   removido manualmente em 30/10; serviço continua rodando normal). Tem
   um projeto separado de LLM própria (ver seção abaixo) e hospeda o
   motor de triagem local.
3. **Servidor** — bot (idem, sem app de bandeja).
4. **pc_eventos** — bot Windows instalado em 20/11, renomeado de
   `DESKTOP-S2EULD3`, dns `desktop-s2euld3.tail7ac2b.ts.net`. A bandeja
   ainda está instalada nele (vinha do instalador antigo, antes do
   `-Headless` existir) e pode ser removida; o serviço/`/api/run` já
   responde normal.
5. **raspberrypi** — Linux/ARM, instalado via `bootstrap.sh
   FORGE_HEADLESS=1` em 30/10. Always-on (plano do usuário: powerbank +
   fonte na tomada, sobrevive queda de luz se o roteador também estiver
   protegido). Candidato natural a âncora da malha (check-in proativo,
   serviços expostos via Cloudflare Tunnel que precisam de uptime).

Cada instância **se anuncia automaticamente** pras outras (`POST
/api/announce`, sem token) e guarda quem já se anunciou (`GET
/api/known-devices`, autenticado). Desde 30/10, o anúncio é **recíproco e
imediato**: ao receber o anúncio de um device genuinamente novo, o
servidor já se anuncia de volta na hora (em vez de esperar o próximo
ciclo periódico, que também caiu de 1h pra 5min) — sem isso, um PC novo
podia demorar até 1h pra aparecer nos dois sentidos.

**Projeto externo relevante**: `D:\FMM_MASTER_STABLE_V5.4_SLIM` no
Escritório — motor de inferência CUDA próprio (não é llama.cpp/Ollama),
roda Qwen2.5-3B com quantização 4-bit customizada, incluindo um
checkpoint `model_3b_uncensored.fmm_bin`. 4 modos de arquitetura
(Transformer/FIELD/KDA/Hybrid) — achado de revisão de código: o modo
FIELD roda com pesos **aleatórios, nunca treinados** no motor de
produção (baixa expressividade estrutural, soma de operadores rank-1 —
explica o resultado do próprio experimento do usuário onde Transformer
ganhou 23x em val_loss num teste controlado). Ligado na malha do
Sploit-Forge em 30/10 (ver seção "Motor de IA local").

## O que já funciona

- Instalação de um comando só, idempotente, Windows (`win-native-install.ps1`)
  ou Linux/ARM (`bootstrap.sh`) — ambos com `FORGE_HEADLESS=1` pra virar
  um bot sem nenhuma presença visual/CLI de IA local. No Windows o bot
  baixa só `server.js`/`sessions-native.js`/`win-service.js` e instala só
  `ws`/`node-pty`/`node-windows`; rerodar `-Headless` numa máquina que já
  teve instalação completa remove `index.html`/`vendor/`,
  `mcp-coordinator.js`, a bandeja e os atalhos, encerra o Electron antigo
  e desinstala os pacotes npm extras. Em headless o servidor **sempre**
  serve `/hub` na raiz (mesmo se sobrar um `index.html` antigo) e devolve
  501/404 nas rotas de MCP/push/vendor em vez de quebrar.

- Auto-update frequente (5 em 5 min, não mais 24h) do `server.js` e
  arquivos relacionados — compara com o `dev` do GitHub via
  `github.com/.../raw/refs/heads/dev/...` (o CDN
  `raw.githubusercontent.com` serviu versão stale em 20/11), valida
  sintaxe com `node --check` antes de aplicar, reinicia com segurança
  (`win-service.js safe-restart`). O `npm install` do auto-update usa o
  `npm.cmd` ao lado do `process.execPath` — o PATH do Serviço não traz
  npm (`spawnSync npm ENOENT` apareceu em máquina real). Em bot headless
  a lista de arquivos e de pacotes npm é reduzida pelo mesmo
  `FORGE_HEADLESS` do `.env`. Só no Windows por enquanto (Linux ainda
  depende de rerodar o `bootstrap.sh`
  na mão — idempotente, seguro).
  Falhas ficam registradas em `update.log` (`GET /api/update-log`) —
  antes só dava pra diagnosticar entrando na máquina via `/api/exec`.
  **Nota**: já houve uma falha silenciosa não totalmente diagnosticada
  numa máquina real (o endpoint disse "ok" mas não aplicou nada) — causa
  raiz não confirmada, só contornada manualmente; o log novo existe
  justamente pra isso não ficar invisível de novo.
- Botão **"🔄 atualizar agora"** (tela Dispositivos e no menu de segurar
  de cada device) força `checkForUpdates()` fora do ciclo — e com
  `{dnsName}` no corpo, repassa pro device certo (proxy com o token
  dele), então dá pra atualizar QUALQUER PC a partir de qualquer tela.
- **Nome de dispositivo sincronizado de verdade** — self-assigned por
  cada máquina (`getDeviceName()`), propagado via announce; renomear
  qualquer device (local ou remoto, proxy com o token do dono) funciona
  de qualquer PC. Antes, cada navegador podia salvar um "apelido" só no
  `localStorage` (por origem), inconsistente ao trocar de link.
- **Tela Dispositivos** — topo mostra estatística (CPU/RAM/uptime) de
  qualquer PC; tocar no card de um device troca o que é mostrado **sem
  navegar** (mesmo proxy de sempre, `/api/stats?machine=`); segurar abre
  menu (renomear/🔄 atualizar/"entrar →" — esse último só quando
  realmente precisar abrir terminal de verdade naquele PC, navegação de
  verdade pro link dele).
- **Pareamento** — simplificado em 30/10: só QR/copiar link (dar acesso a
  um aparelho novo é a única coisa que não tem como automatizar). Gerenciar
  device conhecido (renomear/atualizar/entrar) é tudo em Dispositivos agora.
- **Explorer (Arquivos)** — ícones de pasta/arquivo (igual Projetos, cor
  neutra) em vez de tabela. Seletor de dispositivo (`#exdevs`) pra ver e
  baixar arquivo de **qualquer PC conhecido sem trocar de link**
  (`GET /api/browse?machine=`/`GET /api/download?machine=`, mesmo proxy).
  Arrastar um ícone até outro PC **copia** (não move) o arquivo/pasta pra
  lá, numa pasta `forge-received` (irmã de `FORGE_ROOT`, nunca registra
  como projeto) — `POST /api/files/send` no servidor de origem, que
  repassa pro `POST /api/files-receive` do destino. Só funciona navegando
  "este PC" (mover um arquivo que já é remoto, de outro PC pra outro,
  ainda não suportado).
- **Projetos como ícones cross-PC, arrastáveis entre máquinas** — grade de
  ícones estilo tela de apps (pasta SVG + cor por hash do nome,
  `iconColor()`/`FOLDER_SVG`), reunindo projetos de TODA a rede
  (`GET /api/all-projects`). `wireIcon()`: toque abre chat focado;
  segurar sem mover abre o menu completo (local **e remoto** — antes só
  projeto local tinha o menu cheio, remoto só tinha "iniciar conversa");
  segurar e arrastar até outro device move o projeto de verdade
  (`transfer_project`). Seletor de device (`#prjdevs`, filtro client-side
  só — `/api/all-projects` já traz tudo numa chamada) pra ver só os
  projetos de um PC específico.
- Gestão remota completa de projeto sem trocar de link: apagar, remover
  da lista, encerrar sessão, mover pra outro PC — tudo via o mesmo padrão
  de proxy (`DELETE /api/projects/:alias` agora resolve por `KNOWN`
  quando não acha local).
- **Motor de IA local (triagem)** — ver seção própria abaixo.
- **Coordenador** (terminal cross-PC pelo celular) — ver seção própria.
  Validado de ponta a ponta em 4 dispositivos reais.
- **Check-in proativo diário** — o Coordenador manda, sozinho, uma
  notificação push resumindo o estado da rede todo dia às 8h
  (`coordinatorCheckIn()`/`CHECKIN_HOUR` em `server.js`, sessão própria
  `.coordinator-checkin`). Candidato a mudar de âncora pro `raspberrypi`
  quando ele estiver no powerbank (único 100% always-on).
- Entrada por voz no terminal do Coordenador (Web Speech API) — iOS
  bloqueia dentro do PWA instalado (funciona numa aba normal do
  Safari/Chrome), resolvido com um link "🌐 ditar no navegador" que
  aparece no lugar do microfone quando a API não existe.

## App simples (/hub) + acesso remoto total via MCP — 19/11

Pedido: um app **só** mostrando quais PCs estão na rede (online/offline) e,
do lado do agente, acesso total como se estivesse instalado no outro PC —
"continue o projeto X lá no Servidor", "vê por que o programa Y parou lá".

- **`GET /hub`** (`HUB_HTML` em `server.js`) — painel mínimo: um card por PC
  com bolinha online/offline, latência em ms, "esta máquina" marcada. Clique
  num PC abre o link dele (`https://<dns>/#t=<token>`). Auto-refresh de 8s.
  Token vem no fragmento (`/hub#t=...`), igual ao app completo.
- **`GET /api/mesh`** — o "quem está online agora" em uma chamada: esta
  máquina + todo `KNOWN`, sondando `/health` de cada uma com timeout de 3s
  (esta máquina é sempre online; não depende do Tailscale HTTPS local).
  `getSelfDns()` tem cache de 60s porque o painel consulta a cada 8s.
- **`POST /api/run`** `{cmd, cwd?, timeout?, machine?}` — shell (PowerShell/
  bash) em **qualquer pasta**, sem precisar de projeto registrado (o
  `/api/exec` antigo exigia projeto; `cwd` default é o `FORGE_ROOT`).
  `timeout` é em **milissegundos** (default 120000) — passar `20` mata o
  PowerShell em 20ms e devolve `code 1` com stderr "Command failed" vazio;
  use `20000` pra 20s. Com `machine` (hostname OU dnsName), repassa pro
  device certo.
- **`POST /api/file`** `{op: read|write|edit|list|stat, path, ...}` — edição
  de arquivo sem passar por shell (evita escaping de caminho Windows).
  `read` recusa binário e arquivo >4MB (aí é `run_command`); `write` cria as
  pastas; `edit` falha se `old` não existir. Também repassa com `machine`.
  `readBody(req, max)` agora aceita limite maior (12MB no `/api/file`).
- **MCP (é aqui que o agente usa)**: `mcp-coordinator.js` ganhou
  `list_devices`, `run_command`, `read_file`, `write_file`, `edit_file`,
  `list_dir` — todas batem no server local com o token desta máquina e o
  próprio server relaya quando vem `machine`, então a config MCP continua
  sendo UMA só (a do `.coordinator`), igual em qualquer PC. Continuam
  existindo as 4 antigas (`list_projects`/`dispatch`/`transfer_project`/
  `ask_local_model`).
- **App de bandeja**: clicar no ícone agora abre `/hub` (menu do botão
  direito tem "Abrir este PC (completo)" pra interface antiga). Mudança no
  `packages/forge-tray` **não** chega sozinha nos PCs já instalados —
  o instalador baixa do `dist/` no GitHub (recompilar com `bun run
  build:main` e copiar pra `dist/src/`, depois rodar o
  `win-native-install.ps1` de novo na máquina). `server.js` e
  `mcp-coordinator.js` viajam no auto-update normal.

Validado localmente com um harness (stubs de `ws`/`web-push`/sessões):
`/hub` 200 com `<script>` válido, `/api/mesh` correto, `run_command`/
`read_file`/`write_file`/`edit_file`/`list_dir` de ponta a ponta via MCP
(`initialize` + `tools/list` com as 10 tools + `tools/call`).

## Motor de IA local (triagem) — ligado na malha em 30/10

Objetivo: pergunta rápida/trivial resolve local e de graça (sem gastar
crédito de nuvem), pergunta complexa continua indo pro Coordenador
(opencode/Claude Code).

- `D:\FMM_MASTER_STABLE_V5.4_SLIM\api\server.py` (novo arquivo, FastAPI,
  venv `venv_fmm` que já existia) — carrega a DLL (`motor_base_v01\
  fmm_engine.dll`) via `ctypes` uma vez no startup, junto do tokenizer
  Qwen. `POST /chat` aplica o chat template, gera greedy até EOS/
  `max_tokens`, devolve texto. Um lock global em volta da geração (a
  engine C++ tem estado — KV cache — não é segura pra chamada
  concorrente). Roda em `127.0.0.1:8383`.
- `server.js`: `FMM_ENGINE_DIR` opcional no `.env` (só setado no
  Escritório hoje) + `ensureFmmApi()` (lazy-spawn, mesmo molde do
  `ensureOpenCodeServe()`) + `POST /api/triagem` — 501 em qualquer
  máquina sem `FMM_ENGINE_DIR` configurado.
- `mcp-coordinator.js`: tool MCP `ask_local_model` — tenta `/api/triagem`
  local primeiro, senão percorre `KNOWN` até achar um device que
  responda. Não fica hardcoded em qual PC tem GPU.
- PWA: botão 🧠 (tela Dispositivos, ao lado de renomear/atualizar) abre
  uma caixinha simples de pergunta/resposta, chama `/api/triagem` na
  máquina atual.
- Testado e confirmado funcionando via PWA e via MCP (resposta real do
  Qwen2.5-3B, sem gastar crédito de agente remoto).
- Ciclo de vida: o motor **não sobe no boot**. `ensureFmmApi()` só spawn o
  `api/server.py` na primeira requisição, e um timer dorme o processo
  depois de 10 min sem uso (respeitando geração em andamento). Se o
  `/health` local falhar, a rota mata o processo preso e tenta acordar de
  novo antes de devolver 504 — serve pra máquina com GPU ser usada por
  outra pessoa sem ficar com o modelo ocupando tudo.
- Ponte: qualquer PC sem `FMM_ENGINE_DIR` já repassa
  `/api/llm/v1/chat/completions` pra um device conhecido que tenha. O
  Servidor (sempre-on, headless) é o endpoint estável: apontar o
  opencode/Claude Code pra ele com modelo `fmm-local`, sem depender de
  qual piloto está acordado.
- Dois ajustes necessários pra o spawn feito pelo Serviço funcionar: o
  `PATH` do filho precisa incluir os diretórios CUDA (senão `llama.dll`
  não carrega — `Failed to load shared library`), e `n_ctx` do
  `api/server.py` teve que cair de 20480 pra 8192 (20480 dava
  `Failed to create llama_context` na GTX 1050 Ti de 4 GB).
- Cold start do motor leva ~3 min (carrega 2.5 GB na GPU), então o
  `waitFmmApi()` espera até 5 min antes de desistir. O tempo gasto é só
  na primeira pergunta depois do boot/do sleep; depois responde rápido
  (ponte Servidor → Escritorio → motor respondeu `56` e `81` nos testes).

## Coordenador (terminal cross-PC, via MCP)

Pedido original do usuário: um terminal fixo onde ele digita
`opencode`/`claude` e conversa com um agente que consegue trocar de
contexto entre projetos e disparar ações **cross-PC** em linguagem
natural ("manda o projeto do Escritório pro Servidor", "pergunta pro
motor local quanto é 7x8").

**Primeira versão (manhã de 28/10) foi via fork** do próprio Sploit —
revertida no mesmo dia (significaria remesclar o fork pra sempre).
**Versão atual: o Coordenador é só um servidor MCP que o próprio FORGE
expõe**, sem nenhuma modificação no CLI:

- `server.js` roda `POST /mcp` (autenticado, Bearer de sempre),
  implementado em `mcp-coordinator.js` com `@modelcontextprotocol/sdk`
  (modo stateless). **Quatro ferramentas**: `list_projects`, `dispatch`
  (instrução pra outro projeto, local ou remoto), `transfer_project`
  (move projeto entre máquinas) e `ask_local_model` (pergunta de
  triagem pro motor local, ver seção acima).
- Pra qualquer CLI oficial (opencode **ou** Claude Code, incluindo uma
  sessão de Claude Code comum fora do FORGE) ganhar essas ferramentas,
  só precisa configurar esse MCP: `claude mcp add --transport http
  sploit-forge https://<host>/mcp --header "Authorization: Bearer
  <TOKEN daquele PC>"` (rodar localmente, nunca colar o token no chat) +
  reiniciar a sessão (`claude --continue`) pra carregar a tool list nova.
  Dentro do FORGE, `server.js` grava isso sozinho
  (`ensureCoordinatorMcpConfig`) em `.coordinator/opencode.json` e
  `.coordinator/.mcp.json`.
- **Importante pra quem for usar `dispatch`**: isso spawna/reaproveita
  uma sessão de agente real (opencode/claude) NA MÁQUINA DE DESTINO, que
  gasta crédito de LLM daquela conta/máquina especificamente — diferente
  de `list_projects`/`ask_local_model`/ou de ler arquivos via
  `/api/browse`/`/api/exec` direto, que são só HTTP puro, sem custo de
  LLM nenhum do lado de lá. Se uma máquina estiver sem crédito,
  `dispatch` vai travar/falhar lá — nesse caso, preferir ler/escrever
  via API crua em vez de insistir no dispatch.
- Tela "Coordenador" (`index.html`, ícone 🧭) só aparece quando
  `/api/stats` diz `desktop:true` (detecta app de bandeja).

**Armadilhas reais encontradas (vale ler antes de tocar de novo)**:
- `spawn('opencode', ...)` sem shell dá `EFTYPE` no Windows — vai via
  `powershell.exe -Command "& '...'"`.
- O Serviço roda como LocalSystem — variáveis de ambiente só as
  registradas no install (ver bullet do `win-service.js` acima);
  corrigido lendo `.env` direto no boot de `server.js`.
- `C:\ProgramData\SploitForge\*` só aceita escrita de
  SYSTEM/Administradores (ACL) — `Edit`/`fs.writeFileSync` direto de uma
  sessão de agente comum falha com `EPERM` mesmo quando `test -w` diz que
  é gravável (falso positivo). Único caminho confiável pra mudar algo lá:
  `/api/exec` (roda como o Serviço) ou um PowerShell admin de verdade na
  máquina.
- **Git Bash/MSYS mangla path Windows em argumento de linha de comando**
  (`D:\FMM...` em `curl -d '{"path":"D:\\..."}'` vira outra coisa) — ao
  montar JSON com caminho Windows pra mandar via `curl` no Git Bash,
  usar barra normal (`D:/FMM...`) ou escrever o JSON num arquivo e usar
  `curl -d @arquivo.json` em vez de inline.
- Nunca chamar `Restart-Service`/`Stop-Service` direto via `/api/exec` —
  o processo que executa o comando é filho do próprio serviço sendo
  reiniciado, pode morrer no meio. Usar `node win-service.js
  safe-restart` (Task Scheduler, sobrevive a isso).
- Ferramentas MCP novas só aparecem numa sessão depois de
  `claude --continue` (ou reconectar do zero) — a lista de tools de um
  servidor MCP é fixada na conexão inicial, não recarrega sozinha.
- `announceToPeers()` tinha dois guards `if (!WIN) return` redundantes,
  apesar de não ter nada específico de Windows — um Raspberry Pi/Linux
  nunca se anunciava sozinho pra malha até isso ser corrigido em 30/10.

## Setup do repo — 19/11

- `bun install --frozen-lockfile` falhava em clone novo:
  `patches/@silvia-odwyer%2Fphoton-node@0.3.4.patch` tinha o contexto do hunk
  `@@ -4509,7 +4510,8 @@` deslocado em 1 espaço em relação ao `photon_rs.js`
  publicado (`hunk #10 does not apply ... expected at line 4509`). Patch
  corrigido (3 linhas de contexto) — o install volta a aplicar limpo.
  Validado: `bun install --frozen-lockfile`, `bun run lint` (0 errors) e
  `bun run --cwd packages/opencode typecheck`.

## Workflow de deploy (pros PCs reais)

1. Commitar + `git push myfork dev`.
2. Arquivo mudado chega sozinho em até 5 min em qualquer PC Windows
   (auto-update) — ou força na hora com o botão 🔄/`POST
   /api/check-updates` (com `{dnsName}` no corpo, repassa pro device
   certo). PC Linux/ARM (Pi): rerodar o `bootstrap.sh` na mão (idempotente,
   mantém o token) — não tem auto-update ainda.
3. Pra debugar/aplicar manualmente numa máquina específica: `/api/exec`
   com um projeto já registrado nela + `Invoke-WebRequest` nos raw URLs
   do GitHub (lembrar do cuidado com MSYS/barra, acima) + `node
   win-service.js safe-restart` se mudou `server.js`/`mcp-coordinator.js`.
   Token de qualquer device: `GET /api/known-devices` (autenticado com o
   token de QUALQUER outro device já pareado) — nunca precisa pedir pro
   usuário copiar/colar token de novo uma vez que UM device já está
   acessível.
4. `node --check` nos `.js`, regenerar `assets.ts`,
   `bun run --cwd packages/opencode typecheck` **antes** de commitar —
   sempre. Pra `index.html`: extrair o `<script>` e validar com
   `new Function()` (syntax check rápido sem precisar de browser).

## Continuidade de projeto entre PC/engine + Pedidos com aprovação — 23/11

Motivação do usuário: trabalhar um projeto (ex: loja de fotos de Natal em
8 PCs/shops) no Escritório de dia e continuar o mesmo projeto de Casa (ou
do celular) à noite — mesmo trocando de engine (opencode no Escritório,
Claude em Casa) — sem perder contexto nem ter que reexplicar tudo.

- **Qualquer projeto novo** (`POST /api/projects`, tanto "criar nova"
  quanto "procurar existente") já nasce com:
  - `ensureMcpConfig(dir)` — a mesma config MCP que só existia pra
    `.coordinator` agora é gravada no próprio projeto (`opencode.json`
    local + `.mcp.json`), pra uma sessão opencode/Claude aberta direto na
    pasta já ganhar `list_devices`/`run_command`/`dispatch`/etc. sem o
    passo manual de `claude mcp add`.
  - `ensureProjectContinuity(dir)` — cria `.sploit-handoff.md` (bilhete:
    o que foi feito, estado, próximo passo) e anexa a convenção de
    ler/`git pull` no início e reescrever/`git push` no fim em
    `AGENTS.md`+`CLAUDE.md` do projeto (lidos automaticamente por cada
    CLI — é a "memória" que atravessa PC e engine, porque é um arquivo
    normal do projeto que viaja com git). **Importante**: só roda no
    registro de projeto NOVO, não retroativo pros já existentes nem a
    cada boot — projetos antigos continuam sem isso até reregistrar ou
    alguém adicionar na mão.
  - Isso só funciona de ponta a ponta se o projeto tiver um `git remote`
    configurado — sem remote, o pull/push da convenção não tem onde
    sincronizar (fica como no-op silencioso pro agente, que só não vai
    achar remote pra usar).

- **Pedidos (`/api/task`) ganhou `engine` escolhível por pedido**
  (`'opencode'|'claude'`, default = `getCoordinatorCli()` desta máquina —
  antes `runTask` **sempre** rodava via opencode, ignorando até a config
  do próprio Coordenador, bug real encontrado nesta sessão). Engine
  Claude roda headless: `claude -p --output-format json
  --dangerously-skip-permissions`, prompt via **STDIN** (nunca como
  argumento de `-Command` do PowerShell — mesma categoria de pegadinha
  de escaping já documentada pra JSON/path Windows no Git Bash/MSYS).
  `--dangerously-skip-permissions` autorizado explicitamente pelo usuário
  em 23/11 só pra essa automação (testado à mão na máquina Casa antes de
  entrar em produção: sem a flag, o Claude headless só responde
  "permissão negada" e para — não trava, mas também não executa nada).

- **Pedido pode pausar pedindo aprovação** em vez de só reportar "faria
  isso": `operatorPrompt` instrui o operador a terminar a resposta com
  `AGUARDA_APROVACAO: <pergunta>` quando a ação for irreversível numa
  máquina real (apagar, reinstalar, reiniciar, rede/senha). O servidor
  detecta esse marcador, põe a tarefa em `status: 'waiting_approval'`,
  guarda `sessionId`+`engine`, e manda push com a pergunta. `POST
  /api/task/:id/approve {approved}` continua a **mesma sessão** (nunca
  cria outra) — opencode via `/session/{id}/message`, Claude via
  `--resume <sessionId>` explícito (não `--continue`, que pegaria "a mais
  recente" se outro Pedido rodar enquanto este espera aprovação, já que
  a espera pode durar horas e por isso fica fora da `taskQueue` serial).
  PWA: card do pedido mostra a pergunta + botões permitir/negar.

- **Bug de push corrigido**: `notify()` tem debounce de 20s por
  `projectName`, e Pedidos usava sempre a chave fixa `'Pedidos'` — dois
  pedidos terminando a menos de 20s um do outro faziam o segundo aviso
  (podendo ser justo um esperando aprovação) ser engolido em silêncio.
  Agora a chave é por tarefa (`Pedidos:<id>`). Push de Pedidos também
  carrega uma URL (`/#view=orders`); o Service Worker guarda isso em
  `notification.data` e navega pra lá ao tocar, em vez de só abrir `/`.

- **PWA**: os 3 atalhos de frase pronta da tela Pedidos saíram (feedback
  real do usuário: "nenhum comando vai ser igual ao outro") — entraram
  chips que só inserem nome exato de máquina/projeto conhecido no texto
  (reaproveita `KNOWN_DEVICES`/`PRJ_ALL` já quentes, sem fetch novo), e
  um toggle de engine por pedido (`#ordengine`, salvo em
  `localStorage.forge_ord_engine`).

- **O que NÃO foi feito** (de propósito, fora do escopo desta sessão):
  nenhuma UI pra escolher remote git na hora de criar um projeto (a
  convenção é agnóstica — funciona com GitHub privado, self-hosted, ou
  nenhum, mas configurar o remote em si ainda é manual); a
  simplificação de navegação do PWA (Central/Bots/Ajustes) foi feita
  depois disso, na sessão do Escritório de 25/11 (ver `.sploit-handoff.md`
  daquele dia) — já está em produção; o Coordenador terminal
  (`sessions-native.js`/modo `coordinator` do WS) continua só opencode/
  Claude interativo, sem o engine-por-pedido que os Pedidos ganharam.

## Relay de WebSocket entre PCs (terminal remoto sem trocar de link) — 25/11

Lacuna que ficava documentada desde 23/11: tudo em projeto remoto já era
proxied por HTTP (chat/mover/apagar/arquivos) sem precisar trocar de
link, **exceto** abrir terminal de verdade (▶ opencode/claude/shell) —
isso é uma sessão ao vivo via WebSocket presa à máquina que roda o pty
(`sessions-native.js`/`sessions-tmux.js`), então só dava navegando pro
link daquele PC específico (token/origem diferentes).

- `attach(ws)` em `server.js`: se o frame de auth (`{t:'a',...}`) vier
  com `machine`, não tenta achar projeto local — chama `relayWs(ws, a)`.
- `relayWs(ws, a)`: resolve o device via `KNOWN` (mesmo padrão de sempre,
  `dnsName`/`hostname`), abre uma **segunda** conexão WebSocket pro `/ws`
  daquele device (`wss://<dnsName>/ws`) autenticando com o **token
  daquele device** (nunca o nosso), e só espelha mensagens dos dois lados
  (`ws.on('message', raw => up.send(raw))` e vice-versa) sem entender o
  conteúdo — o protocolo já era simples o bastante pra isso: cliente manda
  JSON (`{t:'i',d}` input, `{t:'r',cols,rows}` resize), pty manda string
  crua de volta. Erro de conexão/auth do lado de lá aparece no terminal
  como uma linha vermelha (mesmo padrão de erro que `sessions-native.js`
  já usa pro spawn local falhar), fecha os dois lados.
- `index.html`: `connectTermWs` manda `machine` no frame de auth quando o
  projeto é remoto (`p.machine`); `openMenu` não esconde mais
  opencode/claude/shell pra projeto remoto (antes só mostrava pra local,
  com comentário explicando a limitação — removido, limitação resolvida).
- Precisa de `require('ws')` exportar também a classe cliente (`WSClient`,
  ao lado do `WebSocketServer` que já existia) — mesmo pacote, só mais um
  uso dele.
- **Não testado em produção ainda** (precisa de duas máquinas reais pra
  validar handshake completo) — validado localmente: `node --check`,
  `new Function()` no `<script>` de `index.html`, `bun typecheck` limpo.
  Primeira coisa a confirmar depois do deploy: abrir ▶ opencode num
  projeto que vive no Escritório estando em Casa (ou vice-versa) e ver se
  o terminal conecta sem navegar pro outro link.

## Pedidos com engine opencode — bug real e lote de 50 melhorias — 26/11

Pedido do usuário: economizar crédito do Claude delegando trabalho pro
opencode (via Pedidos) em vez do Claude fazer tudo na mão; autorização
explícita pra rodar sem supervisão durante a madrugada.

- **Bug real encontrado**: `opencode serve` (API HTTP, usada por
  Pedidos/`dispatch` com engine opencode) respondia 500 "UnknownError" em
  QUALQUER mensagem, em qualquer diretório, com qualquer modelo — testado
  isolando cada variável. `opencode run` (modo não-interativo, equivalente
  ao `claude -p`) funciona normal com o mesmo modelo na mesma pasta. Era
  por isso que Pedidos/dispatch com engine opencode sempre voltavam
  `"(sem resposta)"` sem nunca reportar erro (o `/session` de criar sessão
  tinha sucesso, só o `/message` quebrava).
- **Corrigido**: `runTask`/`resumeTask` (Pedidos) e `promptProject`
  (dispatch) agora usam `opencodeHeadlessPrompt()` — `opencode run
  --format json --auto` via STDIN, mesmo molde do `claudeHeadlessPrompt`
  já existente. `--auto` autorizado pelo usuário em 26/11, mesma categoria
  do `--dangerously-skip-permissions` do Claude.
- **Dois problemas operacionais achados testando isso em produção**:
  1. `git push` rodado pelo Serviço (LocalSystem) não acha o Git
     Credential Manager do usuário e **trava** esperando credencial em vez
     de falhar — travaria a fila inteira (serial). Corrigido com
     `GIT_TERMINAL_PROMPT=0` no `CHILD_ENV`. Commit ainda funciona local;
     push de um Pedido precisa ser publicado por uma sessão com
     credencial de verdade (ex: esta aqui).
  2. Um restart (auto-update aplicado por QUALQUER Pedido que mude
     server.js/index.html/etc — o que é esperado numa noite de várias
     melhorias) **matava a `taskQueue` em memória**, deixando tudo
     'queued' preso pra sempre, sem nada nunca re-encadear. Corrigido: no
     boot, todo item 'queued'/'running' salvo em `tasks.json` é
     re-encadeado na `taskQueue` nova. Limite de itens em memória/arquivo
     subiu de 30 pra 200 (`TASKS_CAP`) — 30 era pensado só pra "cards
     recentes na tela", não pra profundidade de fila, e um lote grande
     enchia isso e descartava os mais antigos antes de rodar.
- **Lote de 50 melhorias disparado** (ver `GET /api/tasks` pra
  acompanhar) — cada uma roda via engine opencode, instrução pedindo
  explicitamente: validar (`node --check`/`bun typecheck`/regenerar
  `assets.ts` se mudar algo em `app/`) antes de comitar, não comitar se
  falhar, preferir mudança aditiva. Cobre: endpoints novos (versão,
  health detalhado, selftest, métricas, logs), documentação (API.md,
  ONBOARDING.md, TOKEN_ROTATION.md, CHANGELOG.md), testes automatizados,
  melhorias de PWA (tema claro/escuro, busca, acessibilidade, miniaturas
  de imagem, seleção em lote no Explorer), robustez (rate limit,
  compressão, backup de JSON, dry-run do auto-update) e revisões pontuais
  (CHILD_ENV duplicado, backoff do announce, mensagens de confirmação).
  Cada Pedido comita local mas o **push de cada um ainda depende de uma
  sessão com credencial de verdade** (ver item 1 acima) — os commits vão
  se acumulando em `dev` local nesta máquina até alguém (ou uma sessão
  com git configurado) dar `git push`.
- **Risco aceito conscientemente**: isso é um lote grande rodando sem
  supervisão numa máquina de produção real. Mitigação: cada tarefa é
  atômica (uma mudança por vez, fácil de isolar/reverter via git se algo
  sair errado) e nada chega às OUTRAS máquinas da malha via auto-update
  até alguém publicar os commits locais — o lote fica contido nesta
  máquina até revisão.

## "atualizado há X" por PC (PWA + Bit) + indicador na PWA — 28/11

Pedido do usuário: um jeito simples de ver, olhando pra Casa ou
Escritório, se aquele PC já pegou a versão mais recente — não precisa
ser número de versão.

- `getUpdatedAt()` em `server.js` — mtime do próprio `server.js`
  (resetado sozinho pelo auto-update a cada `fs.writeFileSync`). Fonte
  única usada em `/health`, `/api/version`, `/api/stats` e `/api/mesh`.
  Corrigido de caminho: `/api/version` (criado numa tentativa anterior,
  sem sucesso, de Pedido automatizado) dependia de `git rev-parse`, que
  só existe no repo-fonte — numa instalação real
  (`ProgramData/SploitForge`) não tem `.git` nenhum, sempre devolvia
  vazio.
- PWA: 4º indicador ("ATUALIZADO") na tela Central, ao lado de CPU/RAM/
  UPTIME, funciona pra qualquer PC selecionado (grid virou 4 colunas no
  desktop, 2x2 no celular pra não espremer o texto).
- Bit (ver seção abaixo): mesma informação, linha extra sob
  "ocioso"/"executando" de cada PC.

## Bit em terminal substitui o app de bandeja Electron — 28/11

Pedido do usuário: o app de bandeja (Electron) nunca se auto-atualizava
sozinho — instalado uma vez, congelado pra sempre, só um
`win-native-install.ps1` manual trazia versão nova. Perguntou se dava
pra fazer isso em terminal, sem build, pra se livrar do peso do
Electron e ganhar auto-update de verdade. Resposta: sim, e a troca foi
feita.

- **`packages/opencode/src/cli/cmd/forge/app/bit.js`** (novo) — Node
  puro (`fetch`/`readline`/`fs`, zero dependência nova), roda num
  console comum (não é Serviço, é processo do usuário logado). Mostra
  a mesma coisa que o Bit Electron mostrava: lista de PCs (piloto/bot,
  online/offline, ocioso/executando, atualizado há X), pareamento
  (mostra o link — sem QR gráfico, essa é a perda real aceita na
  troca), criar projeto, aprovar/negar Pedido pendente. Atalhos:
  `[p]` parear, `[n]` novo projeto, `[r]` atualizar, `[a]`/`[d]`
  aprovar/negar, `[q]` sair.
- **Auto-update de verdade**: por ser só um `.js`, entra na mesma lista
  `UPDATE_FILES` do `server.js` (não entra em bot/headless — bot não
  tem sessão de desktop). Como é um processo separado do `server.js`
  (não é supervisionado por ele), tem o próprio mecanismo de
  auto-respawn: a cada 60s compara o mtime do próprio arquivo com o que
  tinha no boot; se mudou (o auto-update do `server.js` sobrescreveu),
  dá `spawn` de si mesmo e sai — seguro aqui porque é processo comum do
  usuário, não LocalSystem (não tem a mesma pegadinha do
  Serviço/Task Scheduler que o `server.js` tem).
- **`win-native-install.ps1`**: trocado o bloco inteiro do app de
  bandeja (download de 9 arquivos + zip do Electron de ~115MB) por um
  atalho de Startup rodando `node bit.js` numa janela de console
  visível. Limpeza de resquícios do Electron (processo, atalhos,
  `%LOCALAPPDATA%\SploitForgeTray`) roda sempre agora (antes só em
  `-Headless`), pra qualquer PC que tinha a instalação antiga migrar
  sozinho na próxima vez que o instalador rodar.
- **`packages/forge-tray/` removido do repositório** — zero Electron
  no projeto agora. `bun install` confirmou remoção do lockfile,
  typecheck do monorepo inteiro passou limpo (14 pacotes, antes 16).
- **Testado ao vivo na Casa** antes de publicar: copiado manualmente
  pra `C:\ProgramData\SploitForge\bit.js`, rodado num console de
  verdade, confirmado por print de tela — lista de PCs, atualizado há
  X, tela de pareamento (mostra o link com o token — mesmo
  comportamento do Electron antigo, não é regressão nova) tudo
  funcionando.
- **Pendente**: migrar a Casa e o Escritório de verdade pro atalho de
  Startup novo (hoje só têm o `bit.js` rodando manualmente, lançado por
  mim nesta sessão) — rodar o instalador de novo (ou configurar o
  atalho na mão) formaliza isso. O Bit Electron antigo pode continuar
  rodando em paralelo até alguém fechar manualmente; os dois não
  conflitam (só leem a mesma API).

## Farol leve no PWA + scaffold iOS — 29/11

Pedido do usuário: manter o PWA leve (num arquivo só) com cara de
"Farol", e ao mesmo tempo deixar o código-base de um app iOS nativo
pra controlar os PCs/pilotos, terminal e IA.

- PWA: `index.html` ganhou modo Farol (toggle persistido em
  `localStorage.forge_farol`), banner de conexão, skeletons, atalhos
  rápidos e tratamento de erro/offline centralizado em `api()`. Continua
  arquivo único; `assets.ts` foi regenerado como manda o workflow.
- Validação feita: `new Function()` no `<script>` (60432 chars),
  `bun run lint` (0 errors) e `bun run --cwd packages/opencode typecheck`
  limpos. `refresh()` existe e o retry agora aguarda as três rotinas.
- Novo diretório `apps/ios/Farol/` com projeto SwiftPM pronto pra
  xtool (`Package.swift`, `xtool.yml`, `.bsp/xtool.json`) e SwiftUI:
  Pilotos, Pedidos, IA, Projetos e Ajustes. O token fica no Keychain,
  o endereço do servidor no `UserDefaults`, e há registro manual de
  device token APNs até existir AppDelegate/entitlements completos.
- O app nativo **não foi compilado nem instalado**: este ambiente não
  tem xtool/Swift e WSL falha no serviço LocalSystem; instalar exige
  Apple Team ID, `Xcode.xip`, UDID, USB e confiança no dispositivo.
- Commit+push autorizados pelo usuário e feitos nesta sessão. O PWA
  novo chega ao celular via auto-update (ou na hora com o botão 🔄).

## Cópia no Servidor + espelho de projetos — 17/12/2026

Pedido do usuário: projeto adicionado no app deve virar um clone no PC
`Servidor` (sempre ligado), sincronizado com o GitHub, pra qualquer agente
ler/editar/buildar mesmo com o Escritório desligado. Primeiro piloto:
o próprio `sploit`. (Feito no Escritório/opencode; alterações locais em
`app/server.js` e `app/index.html`, ainda NÃO commitadas/push — ver
`.sploit-handoff.md`.)

- **UI** (`index.html`): sheet "novo projeto" com checkbox "guardar cópia no
  Servidor (sempre disponível)" (envia `mirror:true`); menu de projeto local
  com "guardar cópia no Servidor (sempre disponível)"
  (`POST /api/projects/:alias/mirror`). Erro no espelho não desfaz o projeto
  local, só avisa.
- **Rota receptora** (`POST /api/mirror/import`, só no dispositivo
  `FORGE_MIRROR_DEVICE`, padrão `Servidor`): JSON `{name, git, branch}` →
  clone/fetch+fast-forward em `MIRROR_ROOT` (`<app>/projects`, ou
  `FORGE_MIRROR_ROOT`); upload `kind=bundle` → clone/fetch da branch a partir
  do bundle; upload `kind=zip` → extrai e registra (roda
  `ensureMcpConfig`/`ensureProjectContinuity` só porque não é git). Tudo
  registrado em `projects.json` com metadados `mirror`.
- **Emissor** (`POST /api/projects` com `mirror:true` ou
  `POST /api/projects/:alias/mirror`): repo git com remote e sem commits à
  frente → manda JSON pro Servidor clonar/atualizar do GitHub via LAN
  (`http://<lanIp>:7777`) ou Tailscale; commits locais não enviados ou repo
  sem remote → `git bundle` (não publica nada); pasta sem git → zip do código
  (exclui `node_modules`, `.git`, venvs, `.env*`, `.mcp.json`, `opencode.json`).
- **Git no Windows**: `GIT` resolve `FORGE_GIT` → MinGit portátil em
  `C:\ProgramData\SploitForge\tools\git\cmd\git.exe` (instalado no Servidor;
  o Serviço não tem Git no PATH) → Git padrão. `GIT_ENV` força
  `safe.directory=*` (projetos de outro usuário rodando como SYSTEM).
- **Pegadinhas**: projeto git recém-clonado/registrado não recebe os arquivos
  gerados de MCP/handoff (sujariam o working tree); `DELETE ?mode=hard|trash`
  aceita clones em `MIRROR_ROOT` (antes só `FORGE_ROOT`); pasta com `.git`
  vazio/corrompido é tratada como não-git (`isGitRepo`); clone existente
  com tracked modificado, remote/branch diferente ou histórico divergente
  devolve 409.
- **Escritório / UI clássica**: com `voz-pwa` instalado, `/` é a UI de voz;
  agora existe `/classic` (alias `/pc`) servindo o `index.html` clássico e um
  link "PC · projetos e terminal" no rodapé do menu lateral da voz. Vendor
  (`xterm.min.js` etc.) do Escritório estava com arquivo de 0 byte/versões
  antigas — recopiado do repo `dev`.
- **Auto-update**: `FORGE_PAUSE_UPDATE=1` no `.env` pausa o auto-update
  remotamente (usado no Servidor enquanto o deploy é manual); o Escritório
  continua pausado por `LOCAL_VOZ_UI`. Antes de publicar no GitHub, regenerar
  `assets.ts` (`bun run packages/opencode/script/gen-forge-assets.ts`).
- **Piloto validado**: `sploit` recriado no Escritório (clone em
  `C:\Users\Maxx\forge-projects\sploit`, branch `dev`, `aad549c`) e espelhado
  em `C:\ProgramData\SploitForge\projects\sploit` no Servidor. Bundle
  (clone/fast-forward/up-to-date), zip com exclusão de `.env*`/`node_modules`
  e projeto novo vazio com `mirror:true` testados e limpos.
- **Pendência conhecida**: `Natal_Kiosk` (Escritório, repo `Kiosk_Maxx`,
  branch `main`, 1 commit local `d454364`/v1.3.36 não publicado) colide com a
  pasta antiga não-git `C:\ProgramData\SploitForge\projects\Natal_Kiosk` no
  Servidor — resolver nome/pasta antes de espelhar. Próximo passo do Orb:
  resolução "projeto ↔ máquina".

### Fechamento 17/12 ? s? o `sploit` no Servidor + projetos vis?veis no Bit

- No Servidor, `C:\ProgramData\SploitForge\projects` ficou s? com `sploit`
  (clone can?nico); `Desktop`/`PortalEquipe` sa?ram s? da lista (pastas
  originais intactas), `Kauanne_Natal` e a pasta antiga `Natal_Kiosk` foram
  apagadas. A pend?ncia de colis?o `Natal_Kiosk`/`Kiosk_Maxx` no Servidor
  deixou de existir (n?o h? mais pasta no Servidor).
- `GET /api/all-projects` headless agora devolve os projetos locais
  (Servidor mostra `sploit` no hub/consultas).
- Bit (terminal) ganhou a se??o **PROJETOS** (? sploit ? Escritorio ? Servidor ?
  dev aad549c); UI de voz j? mostra "Projetos na malha" no menu lateral (cache
  `sploitforge-voz-v10`); UI cl?ssica `/classic` tem nav Projetos.

### 9. Malha s? com sploit + tentativa de atualizar Casa ? 17/12 (fim)

- `FORGE_MESH_PROJECTS=sploit` agora no Escrit?rio e no Servidor (backups
  `.env.bak-20261217-meshonly`), ambos reiniciados e conferidos: `/api/all-projects`
  devolve s? `sploit` nos dois. `FMM`/`Natal_Kiosk` sa?ram s? da malha (continuam
  registrados localmente no Escrit?rio em `projects.json`, pastas `D:\` intactas).
- **Casa (piloto)**: Tailscale ativo (`100.122.16.88`, DERP ok) mas sem
  SploitForge/HTTP/SSH/SMB alcan??veis (7777/443/80/22/445/135/3389 fechados) ?
  n?o deu pra enviar o update nem ajustar o `FORGE_MESH_PROJECTS` de l?.
  Pendente: quando o app do Casa estiver acess?vel, replicar os arquivos novos
  (voz-pwa v10, `server.js` com fallback headless, `bit.js` com PROJETOS,
  `index.html` com nav Projetos) e `FORGE_MESH_PROJECTS=sploit`.
- **Casa atualizado (17/12, 14:26 UTC)**: VPN/Tailscale voltou; deploy via `/api/file` + `/api/run` a partir do Escrit?rio: `server.js`, `index.html`, `bit.js`, `vendor/*` e `voz-pwa/*` (v10) copiados; `.env` do Casa com `FORGE_MESH_PROJECTS=sploit` (backups `*.bak-20261217-update` no Casa); `safe-restart` ok. Conferido: Casa online/pilot no `/api/mesh`, `/api/all-projects` do Casa mostra s? `sploit` (Escrit?rio + Servidor), `/` = voz, `/classic` = cl?ssico com nav Projetos, `sw.js` v10, auto-update pausado por `voz-pwa`. Projetos locais do Casa (`sploit-codigo-fonte`, `segura`, `Natal_Kiosk_Casa`) preservados no `projects.json` local, fora da malha. Bit do Casa reabriu (4 janelas).

### 10. Combo Freefall-lab + ponte de voz + MCP sploit-forge no Casa — 17/12 (~15:10 UTC)

- **Instalado no Casa como combo único** (`freefall-lab\instalar-combo.ps1`): `C:\Users\Hp\freefall-lab` (fonte `freefall` 0.2.0 editável + `.venv` Python 3.13.3 com `freefall==0.2.0`, `edge-tts==7.4.2`, `mcp==1.30.0`, `pywin32==312`, `mss`, `pillow`), `C:\Users\Hp\Desktop\voz-orb-pwa` (PWA Voice Orb) e `C:\Users\Hp\freefall-lab\opencode-v2` (`@opencode/cli` 2.4.6). O instalador também grava no `C:\Users\Hp\.config\opencode\opencode.jsonc` os MCPs `freefall` (local `freefall.exe mcp`) e `sploit-forge` (remoto `http://127.0.0.1:7777/mcp`, Bearer do `.env` do Casa) juntos — nunca um sem o outro — preservando os providers existentes (`llama.cpp`, `colab`, `venice`, `opencode`) e `agents`. Backup: `opencode.jsonc.bak-instalar-combo`.
- **Serviços (usuário `Hp`, sessão 1)**: opencode v2 `serve --service` em `http://127.0.0.1:28894` (`C:\Users\Hp\.local\state\opencode\service.json`, versão 2.4.6); ponte `voz\server.mjs` em `127.0.0.1:8790`; brain Freefall em `ws://127.0.0.1:8765/v1/session` (`provider=fake:demo`) + `lab-client.py --mode drive` (via `voz-start.ps1` → `ensureBrain` → `lab-start.ps1`). `/api/mcp`: `freefall connected` e `sploit-forge connected`.
- **Portabilidade**: `server.mjs`/`lab-client.py`/`lab-start.ps1`/`voz-start.ps1` usam `USERPROFILE`/`PSScriptRoot` (sem caminho fixo do Escritório); `PC_NAME` vem de `device-name.txt` (`Casa`); `SETUP` v4. O node demo estático antigo que ocupava a 8765 desde 29/11 (app do `sploit-codigo-fonte`, sessão Claude) foi parado para o brain real subir.
- **Rede**: `tailscale serve` no Casa agora tem `/` → 7777 e `:8443` → `http://127.0.0.1:8790` (`https://desktop-tp8bnop-1.tail7ac2b.ts.net:8443/`).
- **Autostart**: tarefa agendada `SploitForgeVozAutostart` (AtLogOn `DESKTOP-TP8BNOP\Hp`, delay 20s, executa `voz-start.ps1`; idempotente). Tarefas one-off do deploy removidas.
- **Testes ao vivo pelo HTTPS 8443**: `/` 200 (Voice Orb); `/api/estado` ok/brain true; `/api/tts` 200 `audio/mpeg` (edge-tts pt-BR-FranciscaNeural); "Quanto é 7 vezes 8?" → "56" (0 tools, 3,9s); "Abra o Bloco de Notas e digite exatamente: teste casa combo" → ok (2 tools, 12,9s; inclui `tools.freefall.freefall_observe` via MCP `freefall` + shell SendKeys); "Feche o Bloco de Notas" → ok (1 tool, 7,4s); "Liste as máquinas online na malha Sploit" → 6 online via `sploit-forge_list_devices` (1 tool, 7,3s); "No bot Servidor, rode o comando hostname usando a malha" → `DESKTOP-VAA7RPI` via `sploit-forge_run_command` (1 tool, 2,9s).
- **Escritório**: ponte de voz reiniciada com o `server.mjs` portátil (8790/8765/28894 ativos; MCPs `freefall`, `memory`, `sploit-forge` conectados). Pendente: testar a PWA no celular com Tailscale ligado (microfone/áudio). Nada foi commitado/enviado ao GitHub.

## Orbe — Fase 1 no Servidor (chat PWA + ponte) — 19/12/2026

Visão: o PWA "Orbe" deixa de ser voz e vira app de conversa (estilo WhatsApp/ChatGPT) com o cérebro no Servidor (âncora sempre ligada): orbe pequeno no topo, balões, múltiplas conversas com histórico, PCs online e projetos da malha (só leitura, tocar = contexto), voz muda por padrão (▶ por balão). Terminal/editor/gerenciar projetos/`/classic` continuam só no PC clássico.

- **Código novo no repo** (`packages/opencode/src/cli/cmd/forge/app/orbe/`; commit `a98a413`, fix rename `42a3cb2`, start `421461c`, `dev` = `origin/dev`):
  - `server.mjs` — ponte Node ESM sem deps: serve `public/`, API de conversas = sessões do opencode do perfil isolado (`orbe\home`, porta 28895), SSE `/api/event` do opencode → `/api/eventos` (eventos `estado/delta/atualizar/fim/renomeada/lista/apagada`), `/api/tts` (SAPI `Microsoft Maria Desktop`, cache WAV, Range 206), `/api/malha` (cache 8s), `/api/estado`, `/health`, e `/mcp` hospedando `mcp-coordinator.js` (o `/mcp` do FORGE responde 501 com `HEADLESS=1` no Servidor). Auth Bearer/`?token=`/`x-forge-token` timing-safe.
  - `public/` — PWA de conversa (orbe canvas 44px com estados idle/listening/thinking/speaking, balões com markdown seguro + `<details>` de ferramentas: nome pt-BR, estado, duração, entrada, saída, arquivos/erros, botões ▶/■ e copiar, conversas criar/selecionar/renomear/apagar, chips de contexto por conversa até 8, ditado por Web Speech API pt-BR, sidebar com PCs online/offline e projetos da malha, SW `sploitforge-orbe-v1`).
  - `start-orbe.ps1` — sobe opencode 28895 (perfil `orbe\home`) + ponte 8790, idempotente.
- **Servidor (live)**: `C:\ProgramData\SploitForge\orbe\{server.mjs,start-orbe.ps1,public\,home\,data\}`; config `orbe\home\.config\opencode\opencode.jsonc` com `mcp.sploit-forge.url = http://127.0.0.1:8790/mcp` (Bearer do `.env` do FORGE); `/api/mcp` do opencode = `sploit-forge connected`; tarefa agendada **`SploitForgeOrbe`** (SYSTEM, AtStartup, testada); `tailscale serve --bg --https=8447 http://127.0.0.1:8790` (tailnet only) → **https://desktop-vaa7rpi-1.tail7ac2b.ts.net:8447/**.
- **Testes**: e2e pelo probe (`orbe\data\probe-orbe.cjs`): prompt → `sploit-forge_list_devices` via MCP (completed, 4,7s) → "Há 2 PCs online agora: Servidor e Escritorio"; SSE com `lista/renomeada/estado/atualizar/delta/fim`; título automático; TTS 200 WAV 121KB + Range 206; MCP initialize 200; `/api/malha` 17 PCs (2 online) + `sploit`. HTTPS 8447 do Escritório: `/` 200, `/api/estado` 401 sem token / ok com token, `/api/tts` 200, `/app.js` 200. Sessões de teste apagadas.
- **Pendente/próximo**: abrir no celular (Tailscale) com o token do Servidor e testar UI/mic/áudio; Fase 2 = tool de screenshot no MCP + imagens/arquivos inline no chat + Freefall (ainda não instalado no Servidor: sem Python) lendo tela; Fase 3 = Caderno; Fase 4 = FMM reflexo + vigias/rotinas. `assets.ts` (CLI) não regenerado.

## Orbe — Fase 2 (screenshot no MCP + imagens inline + shot-agent) — 20/12/2026

- **Código novo no repo** (`packages/opencode/src/cli/cmd/forge/app/`; commits `e658dc7`, `24e27fb`, `aefccec` em `dev` = `origin/dev`):
  - `mcp-coordinator.js` — tool MCP `screenshot({machine?, note?})` via `/api/run` (`SCREENSHOT_PS` com `CopyFromScreen`; fallback `shot-agent` 8791 com `x-shot-token`); `resolverMaquina` via `/api/mesh` normaliza nome (self "Servidor" → local; "Escritório"/caixa → hostname canônico); devolve texto + imagem PNG.
  - `orbe/server.mjs` — `salvarImagem`/`nomeImagem`/`mapToolContent`: content `image` ou `file` com data URI `data:image/...;base64` vira arquivo em `orbe\data\media\<hash24>.<ext>` (dedupe, ≤12MB); tool ganha `imagens`; anexo `{arquivo, imagem:true}`; rota `GET /api/media/<arquivo>` (auth); polling sem base64.
  - `orbe/shot-agent.mjs` — agente de captura na sessão interativa, `127.0.0.1:8791` (`/health`, `/shot`).
  - `orbe/instalar-shot-agent.ps1` — instala/atualiza o agente e a tarefa `SploitForgeShotAgent` (AtLogon do usuário interativo; idempotente; testado no Escritório).
  - `orbe/public/` — imagens inline nos balões (`.att-img` com link para o original); placeholder curto "Escreva ou fale…" para 320px; SW v2.
- **Live no Servidor**: `mcp-coordinator.js` em `C:\ProgramData\SploitForge\mcp-coordinator.js`; `orbe\{server.mjs,shot-agent.mjs,start-orbe.ps1,public\}` atualizados; tarefa `SploitForgeShotAgent` (Maxx interativo) além de `SploitForgeOrbe`; token em `orbe\data\shot-token.txt`; opencode 28895 reiniciado; ponte 8790; `/api/estado` ok; HTTPS 8447.
- **Live no Escritório**: `shot-agent.mjs` em `C:\ProgramData\SploitForge\orbe\` + tarefa `SploitForgeShotAgent` (Maxx, sessão 1, 8791) para contornar o serviço em sessão 0; captura 1280x720 ok.
- **Testes**: `screenshot` para `Servidor` (1366x768, via agente) e `Escritorio`/`Escritório` (1280x720, via agente do Escritório) → imagem inline no PWA via `/api/media` 200 `image/png`; o modelo `opencode/deepseek-v4.1-flash-free` leu as imagens e descreveu o conteúdo real das telas; UI Chrome headless mobile 420x900, 320x700 e desktop 1280x800 sem overflow/erros JS; conversas e mídias de teste apagadas.
- **Freefall no Servidor**: segue não instalado (sem Python); dispensável na Fase 2 porque o modelo do opencode tem visão e leu os prints inline; fica para olho/controle contínuo em fase futura (FMM/vigias) se necessário.
- **Pendente/próximo**: teste em celular físico (Tailscale + token; mic/▶ TTS); Fase 3 Caderno (perfil/preferências/skills); Fase 4 FMM reflexo/curador + vigias/rotinas. `assets.ts` não regenerado.

## Orbe - Fase 2b - Support Agent: mãos - 22/12/2026

Suporte remoto (plano em `docs/PLANO_SUPORTE_REMOTO.md`, Onda 1A): o `shot-agent` ganha mãos para o agente clicar/digitar na sessão interativa do usuário, sem dependência nova (Node + PowerShell já existentes), em cima do mesmo token/porta do `/shot`.

- **Código novo no repo** (`packages/opencode/src/cli/cmd/forge/app/orbe/shot-agent.mjs`, +479 linhas, aditivo):
  - `POST /act` (header `x-shot-token`, mesmo auth timing-safe do `/shot`; corpo ≤64KB): `{acao}` = `cursor` (lê posição), `move {x,y}`, `click {x?,y?,botao?:left|right|middle,vezes?:1..3}`, `drag {x1,y1,x2,y2,botao?,duracao_ms?:0..5000}`, `scroll {x?,y?,dy,dx?}` (±50 notches), `type {texto}` (Unicode, ≤4000), `key {teclas:[1..6 nomes]}` (acorde ctrl/shift/alt/win, enter, esc, tab, backspace, delete, space, home/end/page/arrows, f1..f12, a-z, 0-9), `wait {ms:0..5000}`; opcionais `dry:true` (valida/compila sem injetar) e `nota` (curta, vai só pra auditoria).
  - Validação estrita de tipos/faixas; coords de `move`/`click`/`drag`/`scroll` conferidas contra o virtual screen real antes de agir (PowerShell `VirtualScreen`, cache 5s). Payload validado vira JSON → base64 → payload lido por `ConvertFrom-Json` dentro de script fixo transmitido por `-EncodedCommand` UTF-16LE: texto do usuário **nunca** é interpolado em PowerShell/C#.
  - Input via `Add-Type` C# + user32 `SendInput` (`MOUSEEVENTF_*`/`KEYEVENTF_UNICODE`/VK) e `GetCursorPos`; `SendInput` retornando 0 vira erro claro (UIPI: janela elevada/sem permissão de entrada).
  - `SHOT_DRY=1` força dry em tudo; pausa global: existir `<HERE>/data/act-paused` faz `/act` responder 423 `pausado`; auditoria JSONL em `<HERE>/data/act-audit.jsonl` (ts, acao, resumo sem segredo — `type` grava só a contagem, ok, dry, ms, nota).
  - Intactos: `GET /health` (ganhou `acoes:true`), `GET /shot`, porta 8791, `data/shot-token.txt`, tarefa `SploitForgeShotAgent`, instalador, log. Sem deps novas; `lab-client.py`/Freefall/voz/`server.js`/`mcp-coordinator.js` não tocados; `assets.ts` não regenerado.
- **Testes locais (22/12, Casa; instância temporária em porta própria, `SHOT_DRY=1`, `node --check` ok)**: 20/20 PASS — 401 sem token/token errado (`/shot`, `/act`), 400 JSON inválido/ação desconhecida/move sem xy/move fora da tela (tela 1280x720)/botão inválido/tecla não permitida/type vazio/wait >5000, 423 com `act-paused`, 200 dry em cursor/move/click/drag/scroll/type/key/wait (C# compila de verdade), `/shot` real 200 (PNG 1280x720 ~110KB), auditoria sem token e sem o texto digitado. Artefatos de teste removidos.
- **Estado**: gate 1B VALIDADO na Casa (22/12 ~18:50 UTC): `instalar-shot-agent.ps1` rodado via `/api/run` do Forge local (SYSTEM) com `-Root C:\ProgramData\SploitForge\orbe -User DESKTOP-TP8BNOP\Hp` → tarefa `SploitForgeShotAgent` (interativa, AtLogon 15s, Limited) rodando como `Hp` em `127.0.0.1:8791` (token próprio em `orbe\data\shot-token.txt`; sobras `_test-shot-agent*` do agente que deu timeout removidas). Testes reais inofensivos PASS: `/health` `acoes:true`; `/shot` PNG 1280x720; `cursor`/`move` (cursor foi a 100,100 e voltou); `click` dentro do Bloco de Notas; `type` + `key ["shift","a"]` → texto lido de volta via Ctrl+A/Ctrl+C = `teste act ok 123A`; `scroll`; auditoria `act-audit.jsonl` sem texto digitado/token. Gate **1C** também concluído em 22/12 (um PC por vez, via `/api/run` do Forge da Casa como SYSTEM; backup `shot-agent.mjs.bak-20261222-maos` + `_backups\2026-12-22-maos\` em cada um; sha novo `E30340F7…` conferido):
- **Servidor** (usuário `Maxx`): antigo `4455` bytes (sha `88F09529…`) → novo `25082`; tarefa `SploitForgeShotAgent` parada/iniciada (porta 8791 fechou e voltou); `/health` `acoes:true`; `/shot` PNG 1366x768; `/act` dry ok; teste real inofensivo no Bloco de Notas maximizado (rodado na sessão do `Maxx` via tarefa temporária) → `click` + `type` + `key shift+a` + `ctrl+a/c` devolveu no clipboard `teste act servidor 789A`; `move`/`cursor` ok; auditoria `act-audit.jsonl` sem texto digitado; tarefas/arquivos temporários removidos, nenhum notepad do usuário fechado (só o PID criado).
- **Escritório** (usuário `Maxx`, ProtonVPN intocada): antigo `4361` bytes (sha `D58E8FE3…`) e tarefa estava **Pronta (fora do ar, 8791 fechada)** → novo instalado, tarefa iniciada (pid sessão 1, `acoes:true`); `/shot` 1280x720; `dry` ok; `cursor`/`move` ok; teste real no Bloco de Notas maximizado → clipboard `teste act escritorio 456A`; auditoria sem texto digitado; temporários removidos.
- **Próximo**: Onda 2 = tool MCP `act` no `mcp-coordinator.js` + hardening do Forge/MCP (pedido separado); quebra de segurança mapeada no plano (Onda 2).

## Orbe - Fase 2b - Onda 2: support_act no MCP + escopo realpath - 23/12/2026

Suporte remoto (plano `docs/PLANO_SUPORTE_REMOTO.md`, Onda 2): o coordenador MCP ganha a tool de ação (`support_act`) e o Forge expõe a rota autenticada `/api/support/act`, que fala com o `shot-agent` (8791) local ou do PC-alvo. Em cima do que já existia, sem deps novas.

- **`mcp-coordinator.js` (repo)**:
  - Tool `support_act` (mesmo padrão do `screenshot`): `machine?` (nome/acento/caixa/dnsName resolvidos por `resolverMaquina`), `acao` = `cursor|move|click|drag|scroll|type|key|wait` + campos correspondentes (`x,y,x1..y2,botao,vezes,duracao_ms,dx,dy,texto,teclas,ms`), `dry?`, `confirm?`, `nota?`. Respeita escopo: `scopeMachineError` agora compara com `normMaquina` (acento/caixa). **Ação real (sem `dry:true`) exige `confirm:true` no mesmo chamado**; sem isso devolve erro explicando testar antes com `dry:true` e conferir com `screenshot`. `texto` limitado a 4000 no cliente; `teclas` ≤6.
  - `pathInScope` com `realpath`: resolve symlink/junção do caminho (e, se o arquivo/pasta ainda não existe, sobe até o ancestral existente, resolve e recoloca os segmentos). `pathInScope`/`createMcpServer` exportados para teste.
- **`server.js` (bloco aditivo `POST /api/support/act`, dentro do `/api/*` autenticado)**: valida `acao` (whitelist), exige `confirm:true` se não `dry`; regex de campos (só whitelist, números finitos, `texto` ≤4000, `teclas` ≤6, `nota` ≤200). `machine` vazio/`local`/nomes desta máquina → lê `orbe/data/shot-token.txt` e chama `127.0.0.1:8791/act` (timeout 30s). Outro PC conhecido (`KNOWN`) → `https://<dnsName>/api/support/act` com o token dele (timeout 60s); relay/sem Tailscale → 501, desconhecido → 404. Token local divergente → 502 (não vaza 401 do agente). Toda tentativa vai para `support-act.log` (JSONL: ts, ip, machine, acao, dry, ok, ms, status/remoto/erro; **sem texto digitado e sem token**).
- **Testes**: `node --check` ok nos dois; 9/9 em `pathInScope` (interno, novo, pasta futura, fora, prefixo falso, junção pra fora inclusive subpasta nova, junção própria, sem escopo). Piloto na **Casa**: backup em `_backups\2026-12-23-onda2\` (`server.js.bak` sha `3F1512D4…`, `mcp-coordinator.js.bak` sha `0E547780…`); **atenção**: o `server.js` vivo da Casa tem a UI de voz local (`voz-pwa`/`LOCAL_VOZ_UI`) que o repo não tem — por isso **não** sobrescrever o arquivo inteiro pelo repo; o bloco novo foi extraído do repo e inserido no `server.js` vivo (preservando voz), `node --check` antes de trocar. `mcp-coordinator.js` do repo (mais novo, já com `screenshot`) copiado. Deployed: `server.js` sha `B1C4779D…`, `mcp-coordinator.js` sha `6E5C2716…`; serviço `sploitforge.exe` reiniciado via tarefa SYSTEM temporária (`Restart-Service`, tarefa removida), `/health` ok. Testes: `/api/support/act` dry `cursor` 200 `{ok,x:245,y:601}`, dry `wait` 200, sem `confirm` → 400, `acao` inválida → 400; MCP `/mcp` `tools/call` `support_act` dry `cursor` → ok; sem `confirm` → `isError:true` com orientação; e2e real no Bloco de Notas da sessão do `Hp` (PID próprio, fechado só o PID criado): `type` + `key ctrl+a` + `key ctrl+c` → clipboard `teste support_act casa 123A`; `support-act.log` e `act-audit.jsonl` sem o texto nem token. Temporários/tarefas removidos.
- **Hardening P0 adiado de propósito (precisa rollout coordenado, não é seguro num PC só)**: `/api/announce` sem auth (PCs antigos ainda anunciam sem token; exigir auth agora quebraria descoberta durante a transição), tokens em `/api/known-devices` e `/api/mesh` (o `/hub` e o próprio coordenador usam `d.token` pra falar com cada PC; trocar exige pairing/HMAC por dispositivo e atualizar todos os PCs + UIs) e tokens em query string (`/api/events` SSE). Plano: versão dual-mode (novos remetentes mandam credencial; receptor valida contra token já conhecido do hostname; só então exigir para novos) + tokens por dispositivo, em rollout Onda 5. Demais itens P0 já cobertos: `pathInScope` realpath, auditoria das ações (`support-act.log`), validação/whitelist em `support_act`.
- **Próximo**: levar o mesmo par (`mcp-coordinator.js` + bloco `/api/support/act` no `server.js` local, conferindo se cada um tem `voz-pwa`/diferenças vivas) ao **Servidor** e **Escritório** (backup + `node --check` + restart + e2e dry/real inofensivo, 1 PC por vez); depois hardening de malha coordenado. Onda 3/Remoto segue só com o Claude até liberação.
