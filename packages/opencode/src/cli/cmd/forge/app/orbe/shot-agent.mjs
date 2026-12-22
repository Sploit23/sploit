// Agente de captura de tela do Orbe. Roda na sessão interativa do usuário
// (tarefa SploitForgeShotAgent, no logon), porque o FORGE como serviço roda na
// sessão 0 do Windows e não enxerga a área de trabalho. A ponte/coordinator
// chama http://127.0.0.1:8791/shot (header x-shot-token) quando a captura
// direta via /api/run falha. Só escuta em 127.0.0.1.
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.SHOT_PORT || 8791);
const TOKEN_FILE = process.env.SHOT_TOKEN_FILE || path.join(HERE, "data", "shot-token.txt");
const LOG = path.join(os.tmpdir(), "sploitforge-shot-agent.log");
const PS = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";

const CAPTURE_PS = `$ErrorActionPreference = 'Stop'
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
[pscustomobject]@{ ok = $true; width = $w; height = $h; png = $b64 } | ConvertTo-Json -Compress`;

function log(msg) {
  try { fs.appendFileSync(LOG, `${new Date().toISOString()} ${msg}\n`); } catch {}
}
function lerToken() {
  try { return fs.readFileSync(TOKEN_FILE, "utf8").trim(); } catch { return ""; }
}
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(body);
}
function autorizado(req) {
  const esperado = lerToken();
  const dado = String(req.headers["x-shot-token"] || "");
  if (!esperado || dado.length !== esperado.length) return false;
  try { return crypto.timingSafeEqual(Buffer.from(dado), Buffer.from(esperado)); } catch { return false; }
}
function capturar() {
  return new Promise((resolve, reject) => {
    execFile(PS, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", CAPTURE_PS], {
      timeout: 30000,
      maxBuffer: 48 * 1024 * 1024,
      windowsHide: true,
      encoding: "utf8",
    }, (err, stdout, stderr) => {
      if (err) return reject(new Error(String(stderr || err.message || err).trim().slice(0, 400)));
      const linhas = String(stdout || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      for (let i = linhas.length - 1; i >= 0; i--) {
        if (!linhas[i].startsWith("{")) continue;
        try { return resolve(JSON.parse(linhas[i])); } catch {}
      }
      reject(new Error("resposta inesperada do PowerShell: " + String(stdout || "").slice(0, 200)));
    });
  });
}

// --- POST /act: mãos do agente (mouse/teclado via SendInput), aditivo ao /shot. ---
// Nunca interpolamos texto do usuário no script: o payload validado vira JSON,
// depois base64 (alfabeto seguro em string PowerShell entre aspas), e só então
// o script inteiro (lógica fixa + base64 do payload) é transmitido via
// -EncodedCommand (UTF-16LE) — em nenhum momento texto arbitrário é concatenado
// no código PowerShell/C#.
const DRY_GLOBAL = process.env.SHOT_DRY === "1";
const AUDIT_FILE = path.join(HERE, "data", "act-audit.jsonl");
const PAUSE_FILE = path.join(HERE, "data", "act-paused");

const BOTOES = new Set(["left", "right", "middle"]);
const TECLAS_VK = {
  ctrl: 0x11, control: 0x11, shift: 0x10, alt: 0x12, win: 0x5b,
  enter: 0x0d, esc: 0x1b, escape: 0x1b, tab: 0x09, backspace: 0x08,
  delete: 0x2e, space: 0x20, home: 0x24, end: 0x23, pageup: 0x21, pagedown: 0x22,
  up: 0x26, down: 0x28, left: 0x25, right: 0x27,
  f1: 0x70, f2: 0x71, f3: 0x72, f4: 0x73, f5: 0x74, f6: 0x75,
  f7: 0x76, f8: 0x77, f9: 0x78, f10: 0x79, f11: 0x7a, f12: 0x7b,
};
for (let i = 0; i < 26; i++) TECLAS_VK[String.fromCharCode(97 + i)] = 0x41 + i;
for (let i = 0; i < 10; i++) TECLAS_VK[String(i)] = 0x30 + i;

const TELA_PS = `$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
[pscustomobject]@{ ok = $true; x = $vs.Left; y = $vs.Top; w = $vs.Width; h = $vs.Height } | ConvertTo-Json -Compress`;

// Add-Type C# com user32 SendInput/GetCursorPos; template fixo, sem
// participação de entrada do usuário nesta definição.
const ACT_PS_HEADER = `$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Collections.Generic;

public static class SFInput {
    [StructLayout(LayoutKind.Sequential)]
    public struct POINT { public int X; public int Y; }

    [StructLayout(LayoutKind.Sequential)]
    struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)]
    struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)]
    struct HARDWAREINPUT { public uint uMsg; public ushort wParamL; public ushort wParamH; }

    [StructLayout(LayoutKind.Explicit)]
    struct INPUTUNION {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
        [FieldOffset(0)] public HARDWAREINPUT hi;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct INPUT { public uint type; public INPUTUNION u; }

    const uint INPUT_MOUSE = 0;
    const uint INPUT_KEYBOARD = 1;
    const uint MOUSEEVENTF_MOVE = 0x0001;
    const uint MOUSEEVENTF_ABSOLUTE = 0x8000;
    const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    const uint MOUSEEVENTF_LEFTUP = 0x0004;
    const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
    const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
    const uint MOUSEEVENTF_WHEEL = 0x0800;
    const uint MOUSEEVENTF_HWHEEL = 0x1000;
    const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
    const uint KEYEVENTF_KEYUP = 0x0002;
    const uint KEYEVENTF_UNICODE = 0x0004;

    [DllImport("user32.dll", SetLastError = true)]
    static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
    [DllImport("user32.dll")]
    static extern bool GetCursorPos(out POINT lpPoint);

    static INPUT MouseFlag(uint flags, int dx, int dy, uint data) {
        INPUT inp = new INPUT();
        inp.type = INPUT_MOUSE;
        inp.u.mi = new MOUSEINPUT { dx = dx, dy = dy, mouseData = data, dwFlags = flags, time = 0, dwExtraInfo = IntPtr.Zero };
        return inp;
    }

    public static POINT CursorPos() { POINT p; GetCursorPos(out p); return p; }

    public static uint MoveAbsoluto(int x, int y, int vx, int vy, int vw, int vh) {
        double nx = ((double)(x - vx) * 65535.0) / Math.Max(1, vw - 1);
        double ny = ((double)(y - vy) * 65535.0) / Math.Max(1, vh - 1);
        INPUT inp = MouseFlag(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, (int)Math.Round(nx), (int)Math.Round(ny), 0);
        return SendInput(1, new INPUT[] { inp }, Marshal.SizeOf(typeof(INPUT)));
    }

    public static uint Clique(string botao, int vezes) {
        uint down, up;
        if (botao == "right") { down = MOUSEEVENTF_RIGHTDOWN; up = MOUSEEVENTF_RIGHTUP; }
        else if (botao == "middle") { down = MOUSEEVENTF_MIDDLEDOWN; up = MOUSEEVENTF_MIDDLEUP; }
        else { down = MOUSEEVENTF_LEFTDOWN; up = MOUSEEVENTF_LEFTUP; }
        var lista = new List<INPUT>();
        for (int i = 0; i < vezes; i++) { lista.Add(MouseFlag(down, 0, 0, 0)); lista.Add(MouseFlag(up, 0, 0, 0)); }
        return SendInput((uint)lista.Count, lista.ToArray(), Marshal.SizeOf(typeof(INPUT)));
    }

    public static uint BotaoBaixo(string botao) {
        uint down = botao == "right" ? MOUSEEVENTF_RIGHTDOWN : (botao == "middle" ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_LEFTDOWN);
        return SendInput(1, new INPUT[] { MouseFlag(down, 0, 0, 0) }, Marshal.SizeOf(typeof(INPUT)));
    }

    public static uint BotaoCima(string botao) {
        uint up = botao == "right" ? MOUSEEVENTF_RIGHTUP : (botao == "middle" ? MOUSEEVENTF_MIDDLEUP : MOUSEEVENTF_LEFTUP);
        return SendInput(1, new INPUT[] { MouseFlag(up, 0, 0, 0) }, Marshal.SizeOf(typeof(INPUT)));
    }

    public static uint Roda(int notches, bool horizontal) {
        INPUT inp = MouseFlag(horizontal ? MOUSEEVENTF_HWHEEL : MOUSEEVENTF_WHEEL, 0, 0, (uint)(notches * 120));
        return SendInput(1, new INPUT[] { inp }, Marshal.SizeOf(typeof(INPUT)));
    }

    public static uint TypeUnicode(string texto) {
        var lista = new List<INPUT>();
        foreach (char c in texto) {
            INPUT down = new INPUT(); down.type = INPUT_KEYBOARD;
            down.u.ki = new KEYBDINPUT { wVk = 0, wScan = (ushort)c, dwFlags = KEYEVENTF_UNICODE, time = 0, dwExtraInfo = IntPtr.Zero };
            INPUT up = new INPUT(); up.type = INPUT_KEYBOARD;
            up.u.ki = new KEYBDINPUT { wVk = 0, wScan = (ushort)c, dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP, time = 0, dwExtraInfo = IntPtr.Zero };
            lista.Add(down); lista.Add(up);
        }
        if (lista.Count == 0) return 1;
        return SendInput((uint)lista.Count, lista.ToArray(), Marshal.SizeOf(typeof(INPUT)));
    }

    public static uint Tecla(ushort[] vks) {
        var lista = new List<INPUT>();
        foreach (ushort vk in vks) {
            INPUT d = new INPUT(); d.type = INPUT_KEYBOARD;
            d.u.ki = new KEYBDINPUT { wVk = vk, wScan = 0, dwFlags = 0, time = 0, dwExtraInfo = IntPtr.Zero };
            lista.Add(d);
        }
        for (int i = vks.Length - 1; i >= 0; i--) {
            INPUT u2 = new INPUT(); u2.type = INPUT_KEYBOARD;
            u2.u.ki = new KEYBDINPUT { wVk = vks[i], wScan = 0, dwFlags = KEYEVENTF_KEYUP, time = 0, dwExtraInfo = IntPtr.Zero };
            lista.Add(u2);
        }
        return SendInput((uint)lista.Count, lista.ToArray(), Marshal.SizeOf(typeof(INPUT)));
    }
}
'@ -Language CSharp
`;

function rodarPowerShellEncoded(scriptPs, timeoutMs) {
  return new Promise((resolve, reject) => {
    const b64 = Buffer.from(scriptPs, "utf16le").toString("base64");
    execFile(PS, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", b64], {
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
      encoding: "utf8",
    }, (err, stdout, stderr) => {
      if (err) return reject(new Error(String(stderr || err.message || err).trim().slice(0, 500)));
      const linhas = String(stdout || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      for (let i = linhas.length - 1; i >= 0; i--) {
        if (!linhas[i].startsWith("{")) continue;
        try { return resolve(JSON.parse(linhas[i])); } catch {}
      }
      reject(new Error("resposta inesperada do PowerShell: " + String(stdout || "").slice(0, 300)));
    });
  });
}

let telaCache = null;
async function obterTelaVirtual() {
  const agora = Date.now();
  if (telaCache && agora - telaCache.ts < 5000) return telaCache;
  const r = await rodarPowerShellEncoded(TELA_PS, 10000);
  if (!r || !r.ok) throw new Error("não foi possível ler a tela virtual");
  telaCache = { vx: r.x, vy: r.y, vw: r.w, vh: r.h, ts: agora };
  return telaCache;
}
function dentroDaTela(x, y, tela) {
  return x >= tela.vx && x < tela.vx + tela.vw && y >= tela.vy && y < tela.vy + tela.vh;
}

function numFinito(v) {
  return typeof v === "number" && Number.isFinite(v);
}

// Validação estrita: tipos, faixas e lista de teclas permitida. Coordenadas são
// conferidas contra a tela virtual real pelo chamador (precisaTela).
function validarAcao(corpo) {
  if (!corpo || typeof corpo !== "object" || Array.isArray(corpo)) return { erro: "corpo JSON inválido" };
  const acao = corpo.acao;
  if (typeof acao !== "string") return { erro: "campo 'acao' obrigatório" };
  const dry = corpo.dry === true;
  const nota = typeof corpo.nota === "string" ? corpo.nota.slice(0, 200) : "";
  const base = { acao, dry, nota };

  switch (acao) {
    case "cursor":
      return { dados: base };
    case "move": {
      if (!numFinito(corpo.x) || !numFinito(corpo.y)) return { erro: "'x'/'y' numéricos obrigatórios" };
      return { dados: { ...base, x: Math.round(corpo.x), y: Math.round(corpo.y) }, precisaTela: true };
    }
    case "click": {
      const botao = corpo.botao === undefined ? "left" : corpo.botao;
      if (!BOTOES.has(botao)) return { erro: "'botao' deve ser left/right/middle" };
      const vezes = corpo.vezes === undefined ? 1 : corpo.vezes;
      if (!Number.isInteger(vezes) || vezes < 1 || vezes > 3) return { erro: "'vezes' deve ser 1..3" };
      const dados = { ...base, botao, vezes, temXY: false };
      if (corpo.x !== undefined || corpo.y !== undefined) {
        if (!numFinito(corpo.x) || !numFinito(corpo.y)) return { erro: "'x'/'y' numéricos quando informados" };
        dados.x = Math.round(corpo.x);
        dados.y = Math.round(corpo.y);
        dados.temXY = true;
      }
      return { dados, precisaTela: dados.temXY };
    }
    case "drag": {
      if (![corpo.x1, corpo.y1, corpo.x2, corpo.y2].every(numFinito)) return { erro: "'x1'/'y1'/'x2'/'y2' numéricos obrigatórios" };
      const botao = corpo.botao === undefined ? "left" : corpo.botao;
      if (!BOTOES.has(botao)) return { erro: "'botao' deve ser left/right/middle" };
      const duracao_ms = corpo.duracao_ms === undefined ? 300 : corpo.duracao_ms;
      if (!Number.isInteger(duracao_ms) || duracao_ms < 0 || duracao_ms > 5000) return { erro: "'duracao_ms' deve ser 0..5000" };
      return {
        dados: {
          ...base, botao, duracao_ms,
          x1: Math.round(corpo.x1), y1: Math.round(corpo.y1),
          x2: Math.round(corpo.x2), y2: Math.round(corpo.y2),
        },
        precisaTela: true,
      };
    }
    case "scroll": {
      if (!numFinito(corpo.dy)) return { erro: "'dy' numérico obrigatório" };
      const dy = Math.round(corpo.dy);
      const dx = corpo.dx === undefined ? 0 : Math.round(corpo.dx);
      if (Math.abs(dy) > 50 || Math.abs(dx) > 50) return { erro: "'dy'/'dx' fora do limite (±50 notches)" };
      const dados = { ...base, dy, dx, temXY: false };
      if (corpo.x !== undefined || corpo.y !== undefined) {
        if (!numFinito(corpo.x) || !numFinito(corpo.y)) return { erro: "'x'/'y' numéricos quando informados" };
        dados.x = Math.round(corpo.x);
        dados.y = Math.round(corpo.y);
        dados.temXY = true;
      }
      return { dados, precisaTela: dados.temXY };
    }
    case "type": {
      if (typeof corpo.texto !== "string" || corpo.texto.length === 0) return { erro: "'texto' obrigatório" };
      if (corpo.texto.length > 4000) return { erro: "'texto' excede 4000 caracteres" };
      return { dados: { ...base, texto: corpo.texto } };
    }
    case "key": {
      if (!Array.isArray(corpo.teclas) || corpo.teclas.length === 0 || corpo.teclas.length > 6) return { erro: "'teclas' deve ser lista de 1..6 nomes" };
      const vks = [];
      for (const t of corpo.teclas) {
        const nomeChave = String(t || "").toLowerCase();
        const vk = TECLAS_VK[nomeChave];
        if (!vk) return { erro: `tecla não permitida: ${nomeChave}` };
        vks.push(vk);
      }
      return { dados: { ...base, teclasVk: vks } };
    }
    case "wait": {
      if (!Number.isInteger(corpo.ms) || corpo.ms < 0 || corpo.ms > 5000) return { erro: "'ms' deve ser 0..5000" };
      return { dados: { ...base, ms: corpo.ms } };
    }
    default:
      return { erro: `ação desconhecida: ${acao}` };
  }
}

function montarScriptAct(dados) {
  const payloadB64 = Buffer.from(JSON.stringify(dados), "utf8").toString("base64");
  const corpo = `
$payloadB64 = "` + payloadB64 + `"
$d = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($payloadB64)) | ConvertFrom-Json
$dry = [bool]$d.dry
try {
  switch ($d.acao) {
    'cursor' {
      $p = [SFInput]::CursorPos()
      $r = [pscustomobject]@{ ok = $true; x = $p.X; y = $p.Y }
    }
    'move' {
      if (-not $dry) {
        $res = [SFInput]::MoveAbsoluto([int]$d.x, [int]$d.y, [int]$d.vx, [int]$d.vy, [int]$d.vw, [int]$d.vh)
        if ($res -eq 0) { throw 'SendInput retornou 0 (UIPI: janela/sessão de destino sem permissão de entrada, ou elevada)' }
      }
      $r = [pscustomobject]@{ ok = $true; x = [int]$d.x; y = [int]$d.y; dry = $dry }
    }
    'click' {
      if ($d.temXY -and -not $dry) {
        $res = [SFInput]::MoveAbsoluto([int]$d.x, [int]$d.y, [int]$d.vx, [int]$d.vy, [int]$d.vw, [int]$d.vh)
        if ($res -eq 0) { throw 'SendInput retornou 0 ao mover (UIPI/elevada)' }
      }
      if (-not $dry) {
        $res = [SFInput]::Clique([string]$d.botao, [int]$d.vezes)
        if ($res -eq 0) { throw 'SendInput retornou 0 (UIPI: janela de destino elevada ou sem foco de entrada)' }
      }
      $r = [pscustomobject]@{ ok = $true; botao = $d.botao; vezes = $d.vezes; dry = $dry }
    }
    'drag' {
      if (-not $dry) {
        $res = [SFInput]::MoveAbsoluto([int]$d.x1, [int]$d.y1, [int]$d.vx, [int]$d.vy, [int]$d.vw, [int]$d.vh)
        if ($res -eq 0) { throw 'SendInput retornou 0 ao mover ao ponto inicial (UIPI/elevada)' }
        $res = [SFInput]::BotaoBaixo([string]$d.botao)
        if ($res -eq 0) { throw 'SendInput retornou 0 ao pressionar o botão (UIPI/elevada)' }
        Start-Sleep -Milliseconds ([int][Math]::Max(1, $d.duracao_ms / 2))
        $res = [SFInput]::MoveAbsoluto([int]$d.x2, [int]$d.y2, [int]$d.vx, [int]$d.vy, [int]$d.vw, [int]$d.vh)
        if ($res -eq 0) { throw 'SendInput retornou 0 ao mover ao ponto final (UIPI/elevada)' }
        Start-Sleep -Milliseconds ([int][Math]::Max(1, $d.duracao_ms / 2))
        $res = [SFInput]::BotaoCima([string]$d.botao)
        if ($res -eq 0) { throw 'SendInput retornou 0 ao soltar o botão (UIPI/elevada)' }
      }
      $r = [pscustomobject]@{ ok = $true; x1 = $d.x1; y1 = $d.y1; x2 = $d.x2; y2 = $d.y2; dry = $dry }
    }
    'scroll' {
      if ($d.temXY -and -not $dry) {
        $res = [SFInput]::MoveAbsoluto([int]$d.x, [int]$d.y, [int]$d.vx, [int]$d.vy, [int]$d.vw, [int]$d.vh)
        if ($res -eq 0) { throw 'SendInput retornou 0 ao mover (UIPI/elevada)' }
      }
      if (-not $dry) {
        if ([int]$d.dx -ne 0) {
          $res = [SFInput]::Roda([int]$d.dx, $true)
          if ($res -eq 0) { throw 'SendInput retornou 0 (UIPI/elevada)' }
        }
        if ([int]$d.dy -ne 0) {
          $res = [SFInput]::Roda([int]$d.dy, $false)
          if ($res -eq 0) { throw 'SendInput retornou 0 (UIPI/elevada)' }
        }
      }
      $r = [pscustomobject]@{ ok = $true; dy = $d.dy; dx = $d.dx; dry = $dry }
    }
    'type' {
      if (-not $dry) {
        $res = [SFInput]::TypeUnicode([string]$d.texto)
        if ($res -eq 0) { throw 'SendInput retornou 0 (UIPI: janela de destino elevada ou sem foco de entrada)' }
      }
      $r = [pscustomobject]@{ ok = $true; caracteres = ([string]$d.texto).Length; dry = $dry }
    }
    'key' {
      $vks = [uint16[]]@($d.teclasVk | ForEach-Object { [uint16]$_ })
      if (-not $dry) {
        $res = [SFInput]::Tecla($vks)
        if ($res -eq 0) { throw 'SendInput retornou 0 (UIPI: janela de destino elevada ou sem foco de entrada)' }
      }
      $r = [pscustomobject]@{ ok = $true; teclas = $vks.Count; dry = $dry }
    }
    'wait' {
      if (-not $dry) { Start-Sleep -Milliseconds ([int]$d.ms) }
      $r = [pscustomobject]@{ ok = $true; ms = $d.ms; dry = $dry }
    }
    default { throw "ação desconhecida: $($d.acao)" }
  }
} catch {
  $r = [pscustomobject]@{ ok = $false; erro = $_.Exception.Message }
}
$r | ConvertTo-Json -Compress
`;
  return ACT_PS_HEADER + corpo;
}

function lerCorpoJson(req, limite = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const partes = [];
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > limite) {
        req.destroy();
        reject(new Error("corpo excede o limite"));
        return;
      }
      partes.push(chunk);
    });
    req.on("end", () => {
      try {
        const texto = Buffer.concat(partes).toString("utf8").trim();
        resolve(texto ? JSON.parse(texto) : {});
      } catch {
        reject(new Error("JSON inválido"));
      }
    });
    req.on("error", reject);
  });
}

function resumirAcao(d) {
  switch (d.acao) {
    case "move": return `move (${d.x},${d.y})`;
    case "click": return `click ${d.botao} x${d.vezes}` + (d.temXY ? ` em (${d.x},${d.y})` : "");
    case "drag": return `drag ${d.botao} (${d.x1},${d.y1})->(${d.x2},${d.y2})`;
    case "scroll": return `scroll dy=${d.dy} dx=${d.dx}`;
    case "type": return `type ${d.texto.length} caractere(s)`;
    case "key": return `key ${d.teclasVk.length} tecla(s)`;
    case "wait": return `wait ${d.ms}ms`;
    case "cursor": return "cursor";
    default: return String(d.acao);
  }
}

function auditar(entrada) {
  try {
    fs.mkdirSync(path.dirname(AUDIT_FILE), { recursive: true });
    fs.appendFileSync(AUDIT_FILE, JSON.stringify(entrada) + "\n");
  } catch (e) {
    log("auditoria /act falhou: " + String(e.message || e).slice(0, 200));
  }
}
function pausado() {
  try { return fs.existsSync(PAUSE_FILE); } catch { return false; }
}

async function tratarAct(req, res) {
  if (!autorizado(req)) return sendJson(res, 401, { ok: false, erro: "não autorizado" });
  if (pausado()) return sendJson(res, 423, { ok: false, erro: "pausado" });

  let corpo;
  try {
    corpo = await lerCorpoJson(req);
  } catch (e) {
    return sendJson(res, 400, { ok: false, erro: String(e.message || e).slice(0, 200) });
  }

  const { dados, erro, precisaTela } = validarAcao(corpo);
  if (erro) return sendJson(res, 400, { ok: false, erro });

  dados.dry = DRY_GLOBAL || dados.dry;

  if (precisaTela) {
    let tela;
    try {
      tela = await obterTelaVirtual();
    } catch (e) {
      return sendJson(res, 500, { ok: false, erro: "falha ao ler a tela virtual: " + String(e.message || e).slice(0, 200) });
    }
    const alvos = [];
    if (dados.x !== undefined) alvos.push([dados.x, dados.y]);
    if (dados.x1 !== undefined) alvos.push([dados.x1, dados.y1], [dados.x2, dados.y2]);
    for (const [x, y] of alvos) {
      if (!dentroDaTela(x, y, tela)) {
        return sendJson(res, 400, { ok: false, erro: `coordenadas fora da tela virtual (${tela.vx},${tela.vy} ${tela.vw}x${tela.vh})` });
      }
    }
    dados.vx = tela.vx;
    dados.vy = tela.vy;
    dados.vw = tela.vw;
    dados.vh = tela.vh;
  }

  const inicio = Date.now();
  let resultado;
  try {
    resultado = await rodarPowerShellEncoded(montarScriptAct(dados), 15000);
  } catch (e) {
    resultado = { ok: false, erro: String(e.message || e).slice(0, 300) };
  }

  const ok = !!(resultado && resultado.ok);
  auditar({
    ts: new Date().toISOString(),
    acao: dados.acao,
    resumo: resumirAcao(dados),
    ok,
    dry: dados.dry,
    ms: Date.now() - inicio,
    nota: dados.nota || "",
  });

  if (!ok) {
    log(`act erro (${dados.acao}): ` + String((resultado && resultado.erro) || "?").slice(0, 300));
    return sendJson(res, 500, { ok: false, erro: (resultado && resultado.erro) || "falha desconhecida" });
  }
  return sendJson(res, 200, resultado);
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    if (req.method === "GET" && (u.pathname === "/health" || u.pathname === "/")) {
      return sendJson(res, 200, { ok: true, servico: "shot-agent", usuario: process.env.USERNAME || "", pid: process.pid, acoes: true });
    }
    if (req.method === "GET" && u.pathname === "/shot") {
      if (!autorizado(req)) return sendJson(res, 401, { ok: false, erro: "não autorizado" });
      try {
        const r = await capturar();
        return sendJson(res, 200, r);
      } catch (e) {
        log("shot erro: " + String(e.message || e).slice(0, 300));
        return sendJson(res, 500, { ok: false, erro: String(e.message || e).slice(0, 300) });
      }
    }
    if (req.method === "POST" && u.pathname === "/act") {
      return await tratarAct(req, res);
    }
    return sendJson(res, 404, { ok: false, erro: "não encontrado" });
  } catch (e) {
    return sendJson(res, 500, { ok: false, erro: String(e.message || e).slice(0, 200) });
  }
});
server.listen(PORT, "127.0.0.1", () => {
  log(`shot-agent em 127.0.0.1:${PORT} (usuario=${process.env.USERNAME || "?"}, pid=${process.pid})`);
});
