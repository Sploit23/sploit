# Instala/atualiza o agente de captura de tela do Orbe (shot-agent.mjs) NESTA
# maquina: copia o agente para <Root>, garante o token em <Root>\data\shot-token.txt,
# registra a tarefa agendada (AtLogon do usuario, sessao interativa) e inicia.
# Rode como o usuario da sessao grafica (o mesmo que abrira a sessao), com
# privilegio de administrador para criar a tarefa. Idempotente.
param(
  [string]$Root = 'C:\ProgramData\SploitForge\orbe',
  [string]$TaskName = 'SploitForgeShotAgent',
  [string]$User = "$env:USERDOMAIN\$env:USERNAME",
  [int]$Port = 8791,
  [switch]$NoStart
)
$ErrorActionPreference = 'Stop'
$Here = if ($PSScriptRoot) { $PSScriptRoot } else { Split-Path -Parent $MyInvocation.MyCommand.Path }
$src = Join-Path $Here 'shot-agent.mjs'
if (-not (Test-Path $src)) { throw "shot-agent.mjs nao encontrado em $Here" }

New-Item -ItemType Directory -Force -Path (Join-Path $Root 'data') | Out-Null
Copy-Item -LiteralPath $src -Destination (Join-Path $Root 'shot-agent.mjs') -Force

$tok = Join-Path $Root 'data\shot-token.txt'
if (-not (Test-Path $tok)) {
  $bytes = New-Object byte[] 24
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $txt = [Convert]::ToBase64String($bytes).Replace('+', '-').Replace('/', '_').TrimEnd('=')
  [IO.File]::WriteAllText($tok, $txt, (New-Object Text.UTF8Encoding($false)))
}

$node = 'C:\Program Files\nodejs\node.exe'
if (-not (Test-Path $node)) {
  $g = Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($g) { $node = $g.Source } else { throw 'node.exe nao encontrado' }
}

$action = New-ScheduledTaskAction -Execute $node -Argument ('"' + (Join-Path $Root 'shot-agent.mjs') + '"') -WorkingDirectory $Root
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $User
try { $trigger.Delay = 'PT15S' } catch {}
$principal = New-ScheduledTaskPrincipal -UserId $User -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit (New-TimeSpan -Seconds 0) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
  -MultipleInstances IgnoreNew -StartWhenAvailable
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null

if (-not $NoStart -and -not (Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue)) {
  Start-ScheduledTask -TaskName $TaskName
  for ($i = 0; $i -lt 20; $i++) { Start-Sleep -Milliseconds 500; if (Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue) { break } }
}

if (-not (Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue)) {
  throw "shot-agent nao subiu na porta $Port"
}
if (-not $NoStart) {
  $h = Invoke-RestMethod -Uri ("http://127.0.0.1:$Port/health") -TimeoutSec 5
  "shot-agent ok: porta=$Port pid=$($h.pid) usuario=$($h.usuario) tarefa=$TaskName"
}
