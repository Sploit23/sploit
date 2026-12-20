# SploitForge Orbe — sobe o servico da ancora (opencode 28895 + ponte 8790).
# Idempotente: so inicia o que nao estiver escutando na porta. Usado pela tarefa
# agendada SploitForgeOrbe (SYSTEM, no boot) e para reiniciar a mao.
$ErrorActionPreference = 'Continue'
$Root = if ($PSScriptRoot) { $PSScriptRoot } else { Split-Path -Parent $MyInvocation.MyCommand.Path }
$HomeDir = Join-Path $Root 'home'
$DataDir = Join-Path $Root 'data'
New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
$Log = Join-Path $DataDir 'start.log'

function Write-Log([string]$m) {
  try { Add-Content -Path $Log -Value ("{0} {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m) -Encoding UTF8 } catch {}
}
function Test-Port([int]$p) {
  return [bool](Get-NetTCPConnection -State Listen -LocalPort $p -ErrorAction SilentlyContinue)
}

# ---- opencode do perfil isolado (conversas = sessoes persistidas no disco da ancora)
if (-not (Test-Port 28895)) {
  $env:HOME = $HomeDir
  $env:USERPROFILE = $HomeDir
  $env:XDG_CONFIG_HOME = Join-Path $HomeDir '.config'
  $env:XDG_DATA_HOME = Join-Path $HomeDir '.local\share'
  $env:XDG_STATE_HOME = Join-Path $HomeDir '.local\state'
  $env:XDG_CACHE_HOME = Join-Path $HomeDir '.cache'
  $env:APPDATA = Join-Path $HomeDir 'AppData\Roaming'
  $exe = 'C:\Users\Maxx\AppData\Roaming\npm\node_modules\@opencode\cli\bin\opencode.exe'
  if (Test-Path $exe) {
    Write-Log 'subindo opencode (porta 28895)'
    Start-Process -FilePath $exe -ArgumentList 'serve', '--port', '28895', '--service' `
      -WorkingDirectory $HomeDir -WindowStyle Hidden `
      -RedirectStandardOutput (Join-Path $HomeDir 'oc.out') -RedirectStandardError (Join-Path $HomeDir 'oc.err') | Out-Null
    for ($i = 0; $i -lt 40 -and -not (Test-Port 28895); $i++) { Start-Sleep -Milliseconds 750 }
    Write-Log ('opencode 28895: ' + [bool](Test-Port 28895))
  } else {
    Write-Log ("opencode.exe nao encontrado: " + $exe)
  }
}

# ---- token do agente de captura de tela (sessao do usuario) + agente no ar
$shotTokFile = Join-Path $DataDir 'shot-token.txt'
if (-not (Test-Path $shotTokFile)) {
  $bytes = New-Object byte[] 24
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  [IO.File]::WriteAllText($shotTokFile, [Convert]::ToBase64String($bytes).Replace('+', '-').Replace('/', '_').TrimEnd('='), (New-Object Text.UTF8Encoding($false)))
  Write-Log 'token do shot-agent criado'
}
if (Test-Path (Join-Path $Root 'shot-agent.mjs')) {
  if (Get-ScheduledTask -TaskName 'SploitForgeShotAgent' -ErrorAction SilentlyContinue) {
    $shotPort = [bool](Get-NetTCPConnection -State Listen -LocalPort 8791 -ErrorAction SilentlyContinue)
    if (-not $shotPort) {
      try { Start-ScheduledTask -TaskName 'SploitForgeShotAgent'; Write-Log 'shot-agent iniciado pela tarefa SploitForgeShotAgent' } catch { Write-Log ('shot-agent: ' + $_.Exception.Message) }
    }
  }
}

# ---- ponte Orbe (PWA + API + MCP + TTS)
if (-not (Test-Port 8790)) {
  $node = 'C:\Program Files\nodejs\node.exe'
  if (Test-Path $node) {
    Write-Log 'subindo ponte orbe (porta 8790)'
    Start-Process -FilePath $node -ArgumentList ('"' + (Join-Path $Root 'server.mjs') + '"') `
      -WorkingDirectory $Root -WindowStyle Hidden `
      -RedirectStandardOutput (Join-Path $DataDir 'orbe.out') -RedirectStandardError (Join-Path $DataDir 'orbe.err') | Out-Null
    for ($i = 0; $i -lt 20 -and -not (Test-Port 8790); $i++) { Start-Sleep -Milliseconds 500 }
    Write-Log ('ponte orbe 8790: ' + [bool](Test-Port 8790))
  } else {
    Write-Log ("node.exe nao encontrado: " + $node)
  }
}
