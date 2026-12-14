// Registra/remove o FORGE como Serviço do Windows de verdade (node-windows),
// substituindo o systemd do lado Linux. Serviço nativo: auto-start no boot,
// restart automático se cair, sem VM, sem truque de Startup/VBS. Requer
// executar como Administrador (o próprio Windows pede, não dá pra contornar
// -- registrar serviço é uma operação privilegiada por design).
//
// Uso: node win-service.js install   (ou) node win-service.js uninstall
//      node win-service.js safe-restart
//      node win-service.js do-restart   (uso interno, chamado pelo Task Scheduler)
//
// ARMADILHA CONFIRMADA NA PRÁTICA -- nunca rode `Restart-Service`/
// `Stop-Service` deste serviço de DENTRO de uma sessão de terminal que o
// próprio FORGE abriu (ou seja, de dentro do sessions-native.js): o
// comando de restart mata o processo node.exe (e com ele o pty/PowerShell
// que estava rodando o próprio comando) assim que a fase "stop" começa --
// a fase "start" nunca roda, porque quem ia chamá-la já morreu junto. O
// serviço fica parado (StartType continua Automatic, então um boot
// resolve, mas nada reinicia sozinho até lá). No lado Linux/tmux esse
// risco não existe: a sessão de terminal (tmux) é um processo separado
// do server.js, sobrevive ao restart dele.
//
// `safe-restart` existe por causa disso: agenda o restart via Task
// Scheduler (`schtasks /run`) em vez de chamar Restart-Service direto. O
// Task Scheduler é um serviço à parte do Windows -- o processo que ele
// dispara não é filho da nossa sessão/pty, então sobrevive sem problema a
// ela morrer no meio. É esse o comando certo pra rodar de dentro de um
// terminal do próprio FORGE; Restart-Service direto só é seguro vindo de
// uma sessão PowerShell externa (ex: RDP, ou fisicamente no PC).
//
// BUG CONFIRMADO EM 30/11 (Casa): a versão antiga chamava `schtasks /create
// ... /ru SYSTEM` com execFileSync SEM try/catch. Criar tarefa "como SYSTEM"
// exige privilégio pra ESPECIFICAR a conta; dependendo de como o serviço foi
// instalado/qual conta roda, o schtasks devolve "ERRO: Acesso negado", o
// execFileSync lança, este processo morre calado e o server.js antigo (que
// já tinha logado "reiniciando com segurança" e nunca checou o filho) segue
// rodando o código velho pra sempre. Correção em 3 camadas: (1) trata
// explicitamente cada schtasks (create/run) em vez de deixar a exceção
// matar o processo; (2) se /ru SYSTEM falhar, cai num fallback que NÃO
// depende dele -- sem /ru a tarefa roda como QUEM CHAMOU (o próprio serviço,
// normalmente LocalSystem), que é exatamente quem precisa de permissão pra
// reiniciar o serviço, sem exigir privilégio extra nenhum; e (3) o restart
// em si é feito por `do-restart` (chamado pela tarefa), que grava o
// resultado real (sucesso/falha do Restart-Service) no update.log.
const path = require('path')
const fs = require('fs')
const { execFileSync, spawn } = require('child_process')

const SERVICE_NAME = 'sploitforge.exe'
const UPDATE_LOG = path.join(__dirname, 'update.log')
const action = process.argv[2]

// binários do sistema por caminho absoluto -- quando o processo é disparado
// pelo Task Scheduler (conta/ambiente diferentes do terminal interativo) o
// PATH enxuto pode não ter `powershell`/`schtasks` resolvendo, mesma classe
// de bug já vista com `tailscale`/`npm` rodando a partir do Serviço.
function systemBin(name) {
  const root = /^[A-Za-z]:\\/.test(process.env.SystemRoot || '') ? process.env.SystemRoot : 'C:\\Windows'
  const full = name === 'powershell'
    ? path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : path.join(root, 'System32', name + '.exe')
  return fs.existsSync(full) ? full : name
}

// grava no MESMO update.log que o server.js usa -- assim o resultado real do
// restart fica visível depois, mesmo que o processo que pediu já tenha morrido.
function appendLog(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`
  try {
    const prev = fs.existsSync(UPDATE_LOG) ? fs.readFileSync(UPDATE_LOG, 'utf8').split('\n').filter(Boolean) : []
    prev.push(line)
    fs.writeFileSync(UPDATE_LOG, prev.slice(-80).join('\n') + '\n')
  } catch {}
}

function errText(e) {
  return (((e && e.stderr && String(e.stderr)) || (e && e.stdout && String(e.stdout)) || (e && e.message) || String(e)) || '')
    .replace(/\s+/g, ' ').trim()
}

// roda a partir do Task Scheduler (agendado por `safe-restart`), num processo
// que NÃO é filho do serviço -- por isso sobrevive ao serviço parar no meio do
// Restart-Service. Espera ~1,2s pro `schtasks /run` e o safe-restart saírem de
// cena antes de derrubar o serviço. O resultado real vai pro update.log.
if (action === 'do-restart') {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1200)
  try {
    execFileSync(systemBin('powershell'), ['-NoProfile', '-Command', `Restart-Service -Name '${SERVICE_NAME}' -ErrorAction Stop`],
      { stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000, windowsHide: true })
    appendLog('restart executado com sucesso (Restart-Service ' + SERVICE_NAME + ')')
    process.exit(0)
  } catch (e) {
    const detail = errText(e)
    // achado em 14/12 (Escritório): PC onde o Forge roda solto (node.exe
    // server.js, sem nunca ter passado pelo `install` deste arquivo) nunca
    // tem o serviço "sploitforge.exe" pra reiniciar -- Restart-Service
    // falha sempre com esse erro, e sem fallback o processo velho nunca
    // troca (checkForUpdates fica reagendando pra sempre, "processo vivo
    // está mais antigo que o server.js em disco"). Mata o processo solto
    // (mesma função que o `install` já usa antes de registrar o serviço) e
    // sobe outro detached -- sem Service Control Manager nenhum, do jeito
    // que já estava rodando antes.
    if (/não é possível localizar|cannot find.*service|service.*does not exist/i.test(detail)) {
      try {
        killStrayServerProcesses()
        const child = spawn(process.execPath, [path.join(__dirname, 'server.js')], { cwd: __dirname, detached: true, stdio: 'ignore', windowsHide: true })
        child.unref()
        appendLog('restart executado com sucesso (fallback sem Serviço do Windows -- processo solto, igual já estava)')
        process.exit(0)
      } catch (e2) {
        appendLog('ERRO: fallback sem Serviço também falhou: ' + errText(e2).slice(0, 400))
        console.error('ERRO: fallback sem Serviço falhou: ' + errText(e2))
        process.exit(1)
      }
    }
    appendLog('ERRO: Restart-Service ' + SERVICE_NAME + ' FALHOU: ' + detail.slice(0, 400))
    console.error('ERRO: Restart-Service ' + SERVICE_NAME + ' falhou: ' + detail)
    process.exit(1)
  }
}

if (action === 'safe-restart') {
  const taskName = 'SploitForgeSafeRestart'
  // a tarefa chama ESTE arquivo de volta com `do-restart`: o Restart-Service
  // de verdade (e o resultado dele) fica no update.log por um processo
  // independente do serviço, sem depender de quoting aninhado de PowerShell
  // dentro do /tr.
  const taskCmd = `"${process.execPath}" "${path.join(__dirname, 'win-service.js')}" do-restart`
  const mkArgs = extra => ['/create', '/tn', taskName, '/tr', taskCmd, '/sc', 'once', '/st', '00:00', ...extra, '/f']
  // ordem de tentativa: primeiro o comportamento antigo (/ru SYSTEM); se
  // falhar (ex: Acesso negado), tenta /rl HIGHEST e por fim SEM /ru -- esta
  // última roda como QUEM CHAMOU e não exige privilégio pra especificar
  // conta nenhuma, o caso mais confiável num serviço.
  const attempts = [
    { label: '/ru SYSTEM', args: mkArgs(['/ru', 'SYSTEM']) },
    { label: '/rl HIGHEST', args: mkArgs(['/rl', 'HIGHEST']) },
    { label: 'conta atual (sem /ru)', args: mkArgs([]) },
  ]
  const schtasks = systemBin('schtasks')
  let created = null
  const errors = []
  for (const a of attempts) {
    try {
      execFileSync(schtasks, a.args, { stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000, windowsHide: true })
      created = a.label
      break
    } catch (e) {
      errors.push(a.label + ': ' + errText(e))
    }
  }
  if (!created) {
    const detail = errors.join(' | ')
    appendLog('ERRO: não consegui agendar o restart -- schtasks /create falhou em todas as tentativas. ' + detail.slice(0, 600))
    console.error('ERRO: falha ao agendar restart. ' + detail)
    process.exit(1)
  }
  try {
    execFileSync(schtasks, ['/run', '/tn', taskName], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000, windowsHide: true })
  } catch (e) {
    const detail = errText(e)
    appendLog('ERRO: tarefa agendada (' + created + ') mas schtasks /run falhou: ' + detail.slice(0, 400))
    console.error('ERRO: schtasks /run falhou: ' + detail)
    process.exit(1)
  }
  appendLog('restart agendado via Task Scheduler (' + created + ') -- roda em ~1s e registra o resultado real')
  console.log('==> Restart agendado via Task Scheduler (' + created + ').')
  process.exit(0)
}

// achado em 24/11: um reinstall podia deixar o processo node.exe ANTIGO
// vivo (zumbi -- não religava a porta, mas continuava rodando código
// desatualizado) enquanto svc.uninstall()+svc.install() subia um novo em
// cima. Garante terreno limpo ANTES de instalar/desinstalar: mata
// qualquer node.exe cuja linha de comando referencie este mesmo
// server.js. NUNCA chamar isso no caminho safe-restart acima -- essa
// chamada roda de dentro de uma sessão que o próprio server.js pode ter
// aberto (pty do Coordenador); matar o processo síncrono aqui mataria a
// própria sessão antes de ela conseguir agendar o restart via Task
// Scheduler, reproduzindo exatamente o bug que o safe-restart existe pra
// evitar (ver nota grande no topo do arquivo).
function killStrayServerProcesses() {
  const scriptPath = path.join(__dirname, 'server.js')
  try {
    const filter = scriptPath.replace(/'/g, "''")
    execFileSync(systemBin('powershell'), [
      '-NoProfile', '-Command',
      `Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*${filter}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
    ], { stdio: 'ignore', timeout: 10000 })
  } catch {}
}
killStrayServerProcesses()

const { Service } = require('node-windows')

const svc = new Service({
  name: 'SploitForge',
  description: 'FORGE (controle remoto do opencode/claude pelo celular)',
  script: path.join(__dirname, 'server.js'),
  env: Object.entries(process.env)
    .filter(([k]) => ['FORGE_TOKEN', 'FORGE_ROOT', 'PORT', 'HOST', 'OPENCODE_BIN', 'CLAUDE_BIN', 'FORGE_USER_PROFILE'].includes(k))
    .map(([name, value]) => ({ name, value })),
})

svc.on('install', () => {
  console.log('==> Serviço instalado, iniciando...')
  svc.start()
})
svc.on('start', () => console.log('==> SploitForge rodando como Serviço do Windows.'))
svc.on('alreadyinstalled', () => {
  // node-windows grava env/caminho na config do serviço só na hora do
  // install -- um 'restart' simples reaplicaria a config VELHA (token/porta
  // antigos). Desinstala e reinstala do zero pra sempre pegar o que foi
  // passado nesta chamada.
  console.log('==> Já instalado, removendo pra reinstalar com a configuração atual...')
  svc.uninstall()
})
svc.on('uninstall', () => {
  if (action === 'uninstall') {
    console.log('==> Serviço removido.')
    return
  }
  console.log('==> Reinstalando...')
  svc.install()
})
svc.on('error', (e) => console.error('erro:', e))

if (action === 'uninstall') svc.uninstall()
else svc.install()
