# Memória da malha

Fatos e decisões que valem pra **qualquer projeto, qualquer PC, qualquer
engine** da malha Sploit-Forge — não só o projeto onde foram aprendidos.
Diferente do `.sploit-handoff.md` de cada projeto (que é local daquele
projeto), isto aqui é compartilhado: toda sessão, em qualquer PC, lê isto
antes de agir em algo que pareça mais amplo que o pedido atual, e
acrescenta uma linha aqui quando aprende algo reaproveitável — nunca
reescreve o arquivo inteiro, só acrescenta.

Ver a convenção completa em `AGENTS.md`/`CLAUDE.md` (bloco "Memória da
malha (Sploit-Forge)").

## Convenções gerais

- `opencode mcp add`/`claude mcp add --header` exige o formato
  `CHAVE=VALOR` (igual), não `Chave: Valor` (dois pontos) — o erro de
  sintaxe errada pode ecoar o valor do header de volta em texto puro na
  mensagem de erro, então nunca testar essa sintaxe com um segredo real
  sem necessidade.
- Git Bash/MSYS mangla path Windows (`C:\...`) quando vai dentro de um
  argumento de linha de comando (ex: JSON pro `curl -d`) — usar barra
  normal (`C:/...`) ou escrever o JSON num arquivo e mandar com
  `curl -d @arquivo.json`.
- PowerShell `-EncodedCommand` exige base64 **com padding** (`=`). Gerar
  base64 "sem padding" e completar com bytes NUL faz o script terminar com
  um comando `_x0000_` e sair com código ≠0. Sem console, o progresso do
  PowerShell vira CLIXML no stderr (`#< CLIXML`); para mensagem legível,
  extrair os `<S S="Error">` e usar `$ProgressPreference='SilentlyContinue'`.

- Forge (sploit): arquivos de `packages/opencode/src/cli/cmd/forge/app/` chegam aos PCs via `UPDATE_FILES` baixado de `raw.githubusercontent.com/Sploit23/sploit/dev/.../app/`, **não** via `assets.ts` (que só embute server.js/sessions-tmux.js/index.html/vendor/bit.js). Editar `mcp-coordinator.js` não exige regenerar assets.ts.
- Forge (sploit): Pedido sem agente escolhido na UI é roteado pelo TEXTO (`inferAgentFromText` em server.js, `runTask`): casa por palavra inteira contra nome do agente, `project` e `machine` (hostname/dnsName via KNOWN); vence o alias mais longo. Só funciona se já existir um agente cadastrado (`/api/agents`) cujo project/machine apareça na mensagem — hoje em produção só há o Bit (sploit/local).
- Forge (sploit): agentes dá pra criar/editar/remover pelo PWA (`POST /api/agents`, `PUT`/`DELETE /api/agents/:name`, mesma validação de nome; UI na tela Bots). `GET /api/agents` traz `machineRaw` (valor cru, ex: `local`) além de `machine` (nome de exibição) — use `machineRaw` ao editar, senão um agente local vira máquina inexistente.
- Forge (sploit): rodar `node server.js` direto do checkout fonte pra testar algo local é perigoso sem cuidado — o auto-update embutido (`checkForUpdates`, dispara no boot) compara com o `dev` do GitHub e, achando "mais novo" lá (óbvio, se você tem mudança não commitada), SOBRESCREVE os arquivos locais com a versão do GitHub, apagando o trabalho não commitado. Pra testar com segurança: comitar antes (nada a perder), ou comentar temporariamente a linha `if (WIN) { void checkForUpdates(); ... }` durante o teste. Dois obstáculos extras pra rodar `server.js` fonte localmente: o `package.json` do `packages/opencode` tem `"type":"module"`, então precisa de um `package.json` local em `app/` com `{"type":"commonjs"}` (temporário); e `node-pty` normalmente não está instalado no checkout fonte, então `sessions-native.js` precisa de um stub temporário (`module.exports = new Proxy({}, {get:()=>()=>{}})`) pra não quebrar o require — restaurar os dois (`git checkout --`/apagar) depois do teste.

## Peculiaridades de hardware/PC conhecidas

- Tailscale SSH (`tailscale set --ssh`) não é suportado no Windows —
  só em Linux/ARM. Confirmado testando direto (erro explícito do
  próprio `tailscale`), não é só falta de permissão/ACL de conta.
- O Serviço do Windows do FORGE roda como `LocalSystem` e não enxerga o
  Git Credential Manager do usuário: `git push` HTTPS pra GitHub trava
  esperando credencial (ou falha com "could not read Username") quando
  disparado pelo agente. Commit local funciona; push tem que ser feito
  no terminal do próprio usuário (ou com token explícito).

## APIs/serviços externos usados em mais de um projeto

- `raw.githubusercontent.com` (GitHub raw) serve versão em cache antiga
  às vezes — sempre anexar um query param anti-cache (`?v=<timestamp>`) e
  `Cache-Control: no-cache` em qualquer fetch que precise do conteúdo
  mais recente de verdade.
- Tailscale API: `POST https://api.tailscale.com/api/v2/tailnet/-/keys` (Basic auth `tskey-api-...:` com senha vazia; body `capabilities.devices.create` + `expirySeconds`, máx 90d/7776000s) gera auth key de uso único pra entrar no tailnet sem navegador/QR via `tailscale up --authkey=...`. Usado pelo `POST /api/invite` do FORGE (env `TAILSCALE_API_KEY` no `.env` do coordenador; sem ela cai no link manual).
- Tailscale: apesar do console só oferecer validade de 1–90 **dias** pra auth key, a API aceita `expirySeconds` curto — testado de verdade em 02/12/2026 com `3600` (1h) e a chave voltou com `expires` exatamente 1h depois. Bom pra convite de uso único. Revogar chave: `DELETE /api/v2/tailnet/{tailnet}/keys/{id}` (id vem no POST, campo `id`).
- Tailscale Funnel: `--set-path=/algo` NÃO isola por caminho dentro da MESMA porta — se já existir um `tailscale serve`/`funnel` mapeando `/` numa porta (ex: 443, pra malha inteira), rodar `tailscale funnel --https=443 --set-path=/algo ...` deixa TUDO naquela porta público junto (confirmado ao vivo, `tailscale funnel status` mostrava `/` e `/algo` os dois sob "Funnel on"). Pra expor só uma rota publicamente sem publicar o resto: usar uma **porta Funnel dedicada e separada** (ex: 8443) só pro recurso público, nunca adicionar path numa porta que já serve algo sensível. E: validar alcance público via WebFetch não é confiável pra IP no range 100.64.0.0/10 do Tailscale (shared address space reaproveitado por nuvem, dá falso positivo) — a validação que vale é um dispositivo real, de fora da malha, com o app do Tailscale DESLIGADO (dado móvel sozinho não prova nada — Tailscale funciona por cima de qualquer rede).

- Forge (sploit) onboarding de BOT (08/12/2026): `POST /api/invite` por padrão
  (modo `bot`) gera auth key **reutilizável** (`reusable:true`, `preauthorized`,
  `expirySeconds` até 90d) só pra bots, salva em `app/bot-join.json` (`0600`,
  gitignored) e reaproveita (mesmo link; `fresh:true` regenera). Devolve
  `installCommand` Windows (`-AuthKey … -Headless`) e `linuxCommand` (`curl |
  sudo FORGE_AUTHKEY=… FORGE_HEADLESS=1 bash`); `mode:'pilot'` mantém o convite
  de uso único (1h). Bots não têm MCP (HEADLESS ⇒ `mcpCoordinator=null`), por
  isso reusar o ingresso é seguro. `bootstrap.sh` passou a aceitar
  `FORGE_AUTHKEY` (antes só QR). A chave só é gerada pelo piloto que tiver
  `TAILSCALE_API_KEY` no `.env` — pra gerar de qualquer piloto, replicar essa
  var em todos. `TAILSCALE_BOT_KEY_EXPIRY` ajusta a validade (máx 7776000s).
- Windows/Tailscale: sem **Unattended Mode** o nó cai (`BackendState
  NoState`, some o IP 100.x) quando a bandeja/GUI (`tailscale-ipn`) fecha OU
  o usuário faz logoff — confirmado ao vivo (v1.104.2). `tailscale set
  --unattended` (ou `up --unattended`) faz o SERVIÇO (`tailscaled`, sessão 0)
  manter conectado sozinho. A bandeja é só UI, mas com unattended OFF é ela
  que sustenta o backend. Necessário pra qualquer bot/servidor Windows rodar
  sem bandeja e sobreviver a logoff.
- Forge: o "link do bot" é **único pra malha inteira** — uma chave reutilizável
  (90d) salva em `app/bot-join.json` em cada piloto. A partir do commit
  `d3b930aad7` o `/api/invite` serve essa chave salva **mesmo SEM
  `TAILSCALE_API_KEY`** (só GERAR/REGENERAR exige a key). Então pra um piloto
  mostrar o MESMO link basta copiar `bot-join.json` pra
  `C:\ProgramData\SploitForge\` dele (é lido a cada request, sem reiniciar).
  Regenerar: fazer no piloto que tem a API key (hoje a Casa) e re-copiar o
  arquivo pros outros. A Casa é a "emissora" canônica.
- Bloqueio conhecido (09/12/2026): o auto-update do Forge estava com
  `checagem falhou: fetch failed` (raw.githubusercontent.com inacessível/
  timeout) em alguns PCs — por isso `server.js` de produção fica atrás do
  `dev`. E o `run_command` remoto do Sploit-Forge falha (code 1, sem stdout),
  então provisionar/ reiniciar serviço em outro piloto pela malha não dá;
  tem que ser local enquanto isso não for corrigido.

## Espelhamento de projetos nos pilotos

- Todo projeto usado em operação deve existir **idêntico nos dois PCs pilotos** (Escritorio e Casa). O git remoto é a fonte da verdade; nenhum piloto é singular.
- Cada piloto registra sua cópia com **alias próprio**: `Natal_Kiosk` no Escritorio e `Natal_Kiosk_Casa` na Casa. Nunca usar o mesmo alias nas duas máquinas — a resolução do Coordenador fica ambígua.
- Antes de qualquer trabalho: `git pull --rebase` na pasta do projeto. Depois: atualizar `.sploit-handoff.md`, `git add`, `git commit` e `git push`.
- Se um piloto estiver fora, o outro assume sem depender dele. Nunca editar as duas cópias ao mesmo tempo sem sincronizar antes.
- `transfer_project` serve apenas para semear a cópia inicial; **não é sincronização contínua**.
- Arquivos com token (`.env`, `.mcp.json`, `opencode.json`) são locais por PC e nunca entram no git. Use `opencode.example.json` como modelo e copie para `opencode.json` em cada piloto, trocando o placeholder pelo token daquela máquina.
- Projetos na malha (PWA): `FORGE_MESH_PROJECTS` de cada piloto deve listar todos os aliases que ele deve ver, incluindo as cópias espelhadas.
- Alias canônico do motor local na malha: `FMM` (path `D:/FMM_MASTER_STABLE_V5.4_SLIM` no Escritorio), incluído no `FORGE_MESH_PROJECTS` dos pilotos e do Servidor.
- Ponte do modelo: usar o Servidor como endpoint OpenAI-compatible fixo (`/api/llm/v1/chat/completions`, modelo `fmm-local`); ele repassa a inferência pra máquina com GPU. O motor acorda só na primeira pergunta e dorme após 10 min parado, pra não atrapalhar o uso normal do PC.
- Quando um processo filho do Serviço do Windows precisa de CUDA (llama.cpp/FMM), o `PATH` enxuto do LocalSystem não serve: é preciso acrescentar explicitamente os diretórios `NVIDIA GPU Computing Toolkit\CUDA\bin` / `D:\CUDA\v*\bin`. Sem isso o erro é `Failed to load shared library 'llama.dll'`, não falta de DLL no venv.
- Antes de assumir que um bug num projeto espelhado (ex: Natal_Kiosk*) ainda não foi investigado, leia o `.sploit-handoff.md` daquela cópia primeiro — outra sessão/PC pode já ter achado a causa e até testado o fix, só falta decidir/commitar/dar deploy.

## Hardware da malha

- Impressora térmica USB (ex: Bematech MP-4200 TH) ligada por um HUB USB (não direto na placa-mãe) pode trocar de porta COM sozinha a cada reconexão/queda de energia — o Windows cria uma identidade de dispositivo nova por porta física do hub, e a impressora já configurada fica presa na porta antiga (status Error, fila travada). Sintoma: `Get-Printer` mostra `PrinterStatus: Error` com jobs acumulados; `Get-PnpDevice` mostra duas instâncias do mesmo modelo em portas COM diferentes com o mesmo `DEVPKEY_Device_Parent` (o hub). Conserto rápido (sintoma): `Set-Printer -PortName` pra porta viva + `Restart-Service Spooler -Force` (perde a fila presa). Conserto de causa: plugar direto na placa-mãe ou travar a porta física usada no hub — sem isso o problema volta.
- `PC_sincronia` — `sincronia-52.tail7ac2b.ts.net`, Windows nativo (Serviço SploitForge), adicionado em 30/11/2026. Renomeio feito via `PUT /api/device-name` com `{name, dnsName}` no FORGE local (token do `.env`); o nome é gravado no próprio device e propagado por announce.
- FUJIFILM ASK-300 no `PC_sincronia`: o Windows cria uma **porta USB virtual por porta física** (`...\6&12ecfdf8&0&2` → USB002, `...&0&3` → USB001), igual ao problema de COM do hub. Apareceu `FUJIFILM ASK-300 (Copiar 1)` em USB002 (device ausente) com job "Página de teste" travado em `Printing, Retained` — `Get-Printer` não listava a duplicata, mas `Get-CimInstance Win32_Printer` / `Win32_PrintJob` mostravam. Diagnóstico: comparar `HKLM:\SYSTEM\CurrentControlSet\Control\Print\Monitors\USB Monitor\Ports\USB00x` → `Device Id` com o `InstanceId` presente em `Get-PnpDevice -PresentOnly`. Correção: `Remove-PrintJob` + `Remove-Printer` da duplicata + `Remove-PrinterPort USB002` + `WScript.Network.SetDefaultPrinter('FUJIFILM ASK-300')`.
- A ASK-300 do `PC_sincronia` **alterna sozinha entre portas físicas 2 e 3 do mesmo root hub** (`USB\ROOT_HUB30\5&2475fdad&0&0`): em minutos o `VID_04CB&PID_5006` saiu de `...&0&3` (USB001) pra `...&0&2` (USB002), deixando a impressora presa na porta virtual morta e os jobs travados (`PrintOnProcFailed` 0x80004005). O Windows recria a porta USB00x automaticamente quando o device reaparece. Checar sempre `Get-PnpDevice -PresentOnly | ? InstanceId -match VID_04CB` contra o `Device Id` em `HKLM:\SYSTEM\CurrentControlSet\Control\Print\Monitors\USB Monitor\Ports\USB00x\*` e `Set-Printer -PortName` pra porta viva. Não há auto-rebind ainda — se o problema voltar, é isso; solução de causa é fixar o cabo/porta física.
- "Impressora off" no Windows pode ser só `WorkOffline=True` no WMI (`Get-CimInstance Win32_Printer`), enquanto `Get-Printer.PrinterStatus` ainda mostra `Normal`. Correção: `Set-CimInstance -InputObject (Get-CimInstance Win32_Printer -Filter "Name='...'") -Property @{ WorkOffline = $false }`. Depois disso um job .NET `PrintDocument` foi aceito e saiu da fila sem evento 372 (sucesso).
- Quando a USB da ASK-300 troca de porta, o PnP do Windows recria uma impressora `FUJIFILM ASK-300 (Copiar 1)` apontando pra mesma porta viva — por isso aparecem várias cópias no diálogo de impressão. Remover com `Remove-Printer` e deixar só a original como padrão. Job de 1 foto térmica levou ~48s para sair da fila (10:11:12 → 10:12:00) sem evento 372.
- Demora da ASK-300 no `PC_sincronia` medida com `Microsoft-Windows-PrintService/Operational` ligado (`wevtutil sl ... /e:true`): evento 800/801 (spool/criação) às 10:15:56, evento 842 (`winprint` enviou o job, erro 0x0) e 307 (1 página impressa) só às 10:16:43 — **47s entre criar e enviar**, com `JobStatus=Printing, Retained` o tempo todo e `PagesPrinted=0`. Ou seja o gargalo é o driver/monitor antes do envio, não o spooler. O printer tem `txTimeout=45000` e `PrinterDriverData\RemainPaper` **vazio** (na ASK-300 do Escritorio, que responde, o cache existe com 43 folhas) — suspeita: Bidi da impressora não responde (dormindo/sem papel) e o driver espera o timeout de ~45s por job. Confirmar acordando a impressora e repetindo o teste; reduzir `txTimeout` é workaround arriscado (pode cortar envio real).
- **CORREÇÃO da hipótese do WorkOffline/cache**: no Escritorio (Win10 19045, usbprint.sys 10.0.19041) imprime rápido (medido: `Print()` 285ms, 1 página em 3,4s, fila vazia 3,9s). No PC_sincronia (Win11 26200, usbprint.sys 10.0.26100) todo job levou ~45s (evento 800 10:24:51 → 842/307 10:25:36). **Testes que NÃO adiantaram**: copiar `RemainPaper` (=400/43), `txTimeout=5000`, `dnsTimeout=3000`, Attributes 3584 (bit 0x400) e 1536 (sem Bidi — este ainda deu erro 0x57 no evento 842), recriar impressora via `printui /if` e via `Add-Printer`, reiniciar o PC e imprimir no usuário logado (`teste_impressao.bat` na area de trabalho — log confirmou 45s, usuário `Usuario`). Diferença real é **compatibilidade do driver de 2017 com Windows 11**. Sempre conferir `Get-PnpDevice -PresentOnly | ? InstanceId -match VID_04CB` antes de testar: se o device USB sumir (impressora desligada/desconectada), o job fica preso em `Printing, Retained` indefinidamente, sem evento 842/307.
- ASK-300 não tem driver para Windows 11: site oficial Fujifilm só oferece `ASK300_Windows_printer_driver_WIN_7_8_10_Ver300_64bit.zip` (v3.0.0.0, 2017/2021). Para volume (3000 fotos), a saída é usar Windows 10 (como no Escritorio, onde sai em ~4s/foto) ou imprimir via um PC Win10 com a impressora ligada nele.
- Reinstalação do v3 oficial baixado de `asset.fujifilm.com/.../ASK300_Windows_printer_driver_WIN_7_8_10_Ver300_64bit.zip` em 10/11 confirmou: SHA256 dos 5 DLL/EXE idênticos aos já instalados; `pnputil /delete-driver oem25.inf /uninstall /force` não remove porque PnP ainda usa o INF; recriar printer continuou com ~45s. Reinstalar não resolve.
- Captura remota de webcam/microfone no FORGE funciona a partir do Serviço como `LocalSystem` (Session 0) via WinRT `Windows.Media.Capture.MediaCapture` (PowerShell + `System.Runtime.WindowsRuntime.dll`; aguardar `IAsyncOperation` via `WindowsRuntimeSystemExtensions.AsTask`). Áudio: `StreamingCaptureMode.Audio` + `StartRecordToStorageFileAsync` (m4a). Pra "ao vivo" no navegador, gravar em segmentos curtos (~1,5 s) em `%TEMP%\...` e publicar um `ready.txt` atômico com o número do segmento; o cliente faz polling e toca em sequência. `ffmpeg` não existe nessas máquinas — não depender dele.
- `schtasks /create ... /ru SYSTEM` só funciona quando quem chama é SYSTEM/admin; num contexto de usuário comum dá "ERRO: Acesso negado" (causa raiz do safe-restart do FORGE morrer calado em 30/11). Alternativa confiável: omitir `/ru` (a tarefa roda como QUEM CHAMOU) ou `/rl HIGHEST`. MAS quando quem chama é o próprio `LocalSystem` (sessão 0), omitir `/ru` falha com "Não foi feito mapeamento entre os nomes de conta" — nesse caso `/ru SYSTEM` é o que funciona. Regra: caller SYSTEM→`/ru SYSTEM`; caller usuário→sem `/ru`. O `win-service.js` do FORGE tenta nessa ordem.
- Projetos espelhados no `Servidor` (feature "guardar cópia no Servidor", 17/12/2026) vivem em `C:\ProgramData\SploitForge\projects\<nome>` — clone git canônico quando há remote ou pasta extraída de zip. O Servidor ganhou MinGit portátil em `C:\ProgramData\SploitForge\tools\git\cmd\git.exe` (o Serviço roda com PATH enxuto sem Git) e a rota `POST /api/mirror/import` (JSON `{name,git,branch}` para clonar/atualizar do GitHub, ou upload `bundle`/`zip`); o emissor é `POST /api/projects` com `mirror:true` / `POST /api/projects/:alias/mirror`. Git rodando como SYSTEM em pasta de outro usuário precisa de `safe.directory=*` (via `GIT_CONFIG_COUNT` no `GIT_ENV`). No Escritório, com a UI de voz instalada, `/` é a voz e a UI clássica (projetos/terminal) fica em `/classic` (link "PC · projetos e terminal" no rodapé do menu lateral da voz).
- Em 17/12/2026 o `Servidor` ficou s? com o clone can?nico do `sploit` em `projects\`: `Desktop`/`PortalEquipe` sa?ram s? da lista (`projects.json`), `Kauanne_Natal` e a pasta antiga `Natal_Kiosk` foram apagadas; `/api/all-projects` headless devolve os projetos locais filtrados por `MESH_PROJECTS`. No Escrit?rio, o Bit (terminal) ganhou a se??o PROJETOS e a voz o bloco "Projetos na malha" no menu lateral (mostra `mirror.machine`/`mirror.path` mesmo sem descoberta remota).
- Combo de voz no Casa (17/12/2026): `opencode v2` (`serve --service`, `28894`), brain Freefall (`8765`) e ponte (`8790`) rodam como `Hp` na sessão 1; autostart `SploitForgeVozAutostart` (AtLogOn Hp → `voz-start.ps1`); `tailscale serve :8443` → `8790`; MCPs `freefall` + `sploit-forge` no `opencode.jsonc` via `freefall-lab\instalar-combo.ps1`. A porta 8765 do Casa estava ocupada desde 29/11 por um node demo estático (sessão Claude, app do `sploit-codigo-fonte`) — parado para o brain subir; conferir com `Get-NetTCPConnection -LocalPort 8765` se o brain não responder.
