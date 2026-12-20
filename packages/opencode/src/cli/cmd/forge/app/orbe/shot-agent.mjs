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

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    if (req.method === "GET" && (u.pathname === "/health" || u.pathname === "/")) {
      return sendJson(res, 200, { ok: true, servico: "shot-agent", usuario: process.env.USERNAME || "", pid: process.pid });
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
    return sendJson(res, 404, { ok: false, erro: "não encontrado" });
  } catch (e) {
    return sendJson(res, 500, { ok: false, erro: String(e.message || e).slice(0, 200) });
  }
});
server.listen(PORT, "127.0.0.1", () => {
  log(`shot-agent em 127.0.0.1:${PORT} (usuario=${process.env.USERNAME || "?"}, pid=${process.pid})`);
});
