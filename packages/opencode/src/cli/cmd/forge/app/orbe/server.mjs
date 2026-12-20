// Orbe — ponte do Sploit-Forge (âncora no Servidor).
// Serve a PWA de conversa (public/), conversa com o opencode (sessões = conversas
// persistidas no disco da âncora), expõe o MCP sploit-forge aos agentes, faz
// ponte de leitura da malha (PCs online + projetos) e TTS sob demanda (voz muda
// por padrão; o PWA toca quando o usuário aperta ▶ no balão).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ORBE_HOME = process.env.ORBE_HOME || HERE;
const PROFILE = process.env.ORBE_PROFILE || path.join(ORBE_HOME, 'home');
const PUBLIC = process.env.ORBE_PUBLIC || path.join(HERE, 'public');
const DATA = process.env.ORBE_DATA || path.join(ORBE_HOME, 'data');
const HOST = '127.0.0.1';
const PORT = Number(process.env.ORBE_PORT || process.env.VOZ_PORT || 8790);
const FORGE_PORT = Number(process.env.FORGE_PORT || 7777);
const FORGE_BASE = `http://127.0.0.1:${FORGE_PORT}`;
const MODELO = 'opencode/deepseek-v4.1-flash-free';
const TTS_VOICE = 'Microsoft Maria Desktop';
const LOG = path.join(DATA, 'orbe.log');
const MEDIA_DIR = path.join(DATA, 'media');
const OC_SERVICE = path.join(PROFILE, '.local', 'state', 'opencode', 'service.json');

fs.mkdirSync(MEDIA_DIR, { recursive: true });
try { if (fs.statSync(LOG).size > 5 * 1024 * 1024) fs.truncateSync(LOG, 0); } catch {}

function log(...parts) {
  const line = `${new Date().toISOString()} ${parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' ')}`;
  try { fs.appendFileSync(LOG, line + '\n'); } catch {}
  txt(line);
}
function txt(s) { try { process.stdout.write(s + '\n'); } catch {} }

process.on('uncaughtException', (e) => log('uncaughtException:', e && e.stack ? e.stack : String(e)));
process.on('unhandledRejection', (e) => log('unhandledRejection:', e && e.stack ? e.stack : String(e)));

// ---------------------------------------------------------------- envraiz (.env do FORGE)
function loadEnvFile(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (!m) continue;
      let v = m[2];
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      if (!process.env[m[1]]) process.env[m[1]] = v;
    }
  } catch {}
}
for (const f of [
  process.env.ORBE_ENV_FILE,
  path.join(ORBE_HOME, '..', '.env'),
  path.join(ORBE_HOME, '..', '..', '.env'),
  'C:\\ProgramData\\SploitForge\\.env',
]) { if (f) loadEnvFile(f); }

const TOKEN = String(process.env.FORGE_TOKEN || '').trim();
if (!TOKEN) { console.error('FORGE_TOKEN ausente'); process.exit(1); }

// MCP sploit-forge (mesmo coordenador do app; hospedado aqui para o opencode da âncora).
let mcpCoordinator = null;
for (const p of [
  process.env.ORBE_MCP_COORDINATOR,
  path.join(ORBE_HOME, '..', 'mcp-coordinator.js'),
  path.join(ORBE_HOME, 'mcp-coordinator.js'),
].filter(Boolean)) {
  try { mcpCoordinator = require(p); break; } catch {}
}
if (!mcpCoordinator) log('aviso: mcp-coordinator.js nao encontrado (MCP indisponivel)');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- opencode API (sessões = conversas)
function ocAuth() {
  const s = JSON.parse(fs.readFileSync(OC_SERVICE, 'utf8'));
  if (!s || !s.url || !s.password) throw new Error('service.json do opencode invalido');
  return {
    url: String(s.url).replace(/\/+$/, ''),
    headers: {
      Authorization: 'Basic ' + Buffer.from('opencode:' + s.password).toString('base64'),
      'Content-Type': 'application/json',
    },
  };
}

async function oc(method, pathname, body, timeoutMs = 60000) {
  const a = ocAuth();
  const res = await fetch(a.url + pathname, {
    method,
    headers: a.headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  if (!res.ok) {
    const msg = json?.message || json?.error?.message || (typeof json?.error === 'string' ? json.error : '') || text.slice(0, 300);
    const e = new Error(`opencode ${method} ${pathname} -> ${res.status}: ${msg}`);
    e.status = res.status;
    throw e;
  }
  return json;
}

// ---------------------------------------------------------------- estado do opencode / eventos (SSE)
let ocHealth = { at: 0, ok: false };
async function ocHealthy() {
  if (Date.now() - ocHealth.at < 4000) return ocHealth.ok;
  try {
    await oc('GET', '/api/config', undefined, 5000);
    ocHealth = { at: Date.now(), ok: true };
  } catch { ocHealth = { at: Date.now(), ok: false }; }
  return ocHealth.ok;
}

const subscribers = new Set();
function broadcast(obj) {
  const payload = `data: ${JSON.stringify(obj)}\n\n`;
  for (const res of subscribers) { try { res.write(payload); } catch {} }
}

function structuredMsg(err) {
  if (!err) return null;
  if (typeof err === 'string') return err;
  const t = err.type || err.name || '';
  const m = err.message || err.msg || '';
  if (t && m) return `${t}: ${m}`;
  return String(m || t || JSON.stringify(err).slice(0, 300));
}

function handleOcEvent(ev) {
  if (!ev || !ev.type) return;
  const d = ev.data || {};
  const sid = d.sessionID;
  switch (ev.type) {
    case 'session.execution.started':
      if (sid) broadcast({ tipo: 'estado', conversa: sid, estado: 'executando' });
      break;
    case 'session.text.delta':
      if (sid) broadcast({ tipo: 'delta', conversa: sid, mensagem: d.assistantMessageID || null });
      break;
    case 'session.step.started':
    case 'session.tool.input.started':
    case 'session.tool.called':
    case 'session.tool.success':
    case 'session.tool.failed':
      if (sid) broadcast({ tipo: 'atualizar', conversa: sid, mensagem: d.assistantMessageID || null });
      break;
    case 'session.execution.succeeded':
      if (sid) broadcast({ tipo: 'fim', conversa: sid, resultado: 'ok' });
      break;
    case 'session.execution.failed':
      if (sid) broadcast({ tipo: 'fim', conversa: sid, resultado: 'erro', erro: structuredMsg(d.error) });
      break;
    case 'session.execution.interrupted':
      if (sid) broadcast({ tipo: 'fim', conversa: sid, resultado: 'interrompido' });
      break;
    case 'session.inbox.enqueued':
      if (sid) broadcast({ tipo: 'estado', conversa: sid, estado: 'enviando' });
      break;
    case 'session.renamed':
      if (sid) broadcast({ tipo: 'renomeada', conversa: sid, titulo: d.title || '' });
      break;
    case 'session.created':
      broadcast({ tipo: 'lista' });
      break;
    case 'session.deleted':
      if (sid) broadcast({ tipo: 'apagada', conversa: sid });
      broadcast({ tipo: 'lista' });
      break;
  }
}

let sseConnected = false;
async function connectEvents() {
  let retry = 600;
  while (true) {
    try {
      const a = ocAuth();
      const ctrl = new AbortController();
      const res = await fetch(a.url + '/api/event', {
        headers: { Authorization: a.headers.Authorization, Accept: 'text/event-stream' },
        signal: ctrl.signal,
      });
      if (!res.ok || !res.body) throw new Error('status ' + res.status);
      sseConnected = true;
      log('eventos do opencode conectados');
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let data = '';
          for (const line of chunk.split('\n')) if (line.startsWith('data:')) data += line.slice(5).trim();
          if (!data) continue;
          let ev = null;
          try { ev = JSON.parse(data); } catch { continue; }
          try { handleOcEvent(ev); } catch (e) { log('evento erro:', String(e.message || e)); }
        }
      }
      throw new Error('stream encerrado');
    } catch (e) {
      if (sseConnected) log('eventos do opencode caiu:', String(e.message || e).slice(0, 160));
      sseConnected = false;
      await sleep(retry);
      retry = Math.min(retry * 2, 5000);
    }
  }
}

// ---------------------------------------------------------------- conversas / mensagens
const DEFAULT_TITLE_RE = /^(nova conversa|new session|new conversation|untitled|conversa|session)$/i;

function mapFile(f) {
  if (!f) return null;
  return {
    nome: f.name || f.filename || '',
    mime: f.mime || '',
    uri: f.uri || '',
    descricao: f.description || '',
  };
}

// Imagens que chegam de ferramentas MCP (ex.: screenshot) vêm em base64 no
// content do tool. Salva em disco (dedupe por hash) para o PWA exibir inline
// via /api/media/<arquivo> sem carregar o base64 em cada polling de mensagens.
const IMG_EXT = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/jpg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif' };
function salvarImagem(b64, mime) {
  try {
    const m = String(mime || 'image/png').toLowerCase().split(';')[0].trim();
    const ext = IMG_EXT[m] || '.png';
    const buf = Buffer.from(String(b64 || ''), 'base64');
    if (!buf.length || buf.length > 12 * 1024 * 1024) return null;
    const arquivo = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 24) + ext;
    const file = path.join(MEDIA_DIR, arquivo);
    if (!fs.existsSync(file)) fs.writeFileSync(file, buf);
    return { arquivo, mime: IMG_EXT[m] ? m : 'image/png' };
  } catch { return null; }
}

function nomeImagem(img, dado) {
  const base = dado && (dado.filename || dado.name) ? String(dado.filename || dado.name).trim() : '';
  return base || ('print-' + img.arquivo.slice(0, 6) + img.arquivo.slice(img.arquivo.lastIndexOf('.')));
}

function mapToolContent(parts) {
  const out = { texto: '', arquivos: [], imagens: [] };
  for (const x of parts || []) {
    if (!x) continue;
    if (x.type === 'text') out.texto += (out.texto ? '\n' : '') + (x.text || '');
    else if (x.type === 'image' && x.data) {
      const img = salvarImagem(x.data, x.mimeType || x.mime);
      if (img) out.imagens.push({ nome: nomeImagem(img, x), mime: img.mime, arquivo: img.arquivo });
    } else if (x.type === 'file') {
      const f = mapFile(x);
      const mime = String(x.mime || f?.mime || '').toLowerCase();
      const uri = String(f?.uri || '');
      // opencode às vezes entrega imagens de tools MCP como file com data URI
      if (mime.startsWith('image/') && uri.startsWith('data:image/')) {
        const idx = uri.indexOf(';base64,');
        const img = idx >= 0 ? salvarImagem(uri.slice(idx + 8), mime) : null;
        if (img) out.imagens.push({ nome: nomeImagem(img, x), mime: img.mime, arquivo: img.arquivo });
      } else if (f && (f.nome || f.uri) && !uri.startsWith('data:')) out.arquivos.push(f);
    }
  }
  out.texto = out.texto.trim();
  return out;
}

function mapMessages(raw) {
  const list = Array.isArray(raw) ? raw.slice() : [];
  list.sort((a, b) => (a.time?.created || 0) - (b.time?.created || 0) || String(a.id).localeCompare(String(b.id)));
  const out = [];
  let cur = null; // balão do assistente em construção (agrupa mensagens assistant consecutivas)
  let pendenteErro = null;

  const flush = () => {
    if (!cur) return;
    if (cur.erro == null && pendenteErro) cur.erro = pendenteErro;
    cur.texto = cur.blocosTexto.join('\n\n').trim();
    cur.temFerramentas = cur.blocos.some((b) => b.tipo === 'ferramenta');
    const { blocosTexto, ...rest } = cur;
    out.push(rest);
    cur = null;
  };

  for (const m of list) {
    if (m.type === 'user') {
      flush();
      out.push({
        id: m.id,
        papel: 'usuario',
        texto: m.text || '',
        criadoEm: m.time?.created || null,
        anexos: (m.files || []).map(mapFile).filter((f) => f && (f.nome || f.uri)),
      });
      continue;
    }
    if (m.type === 'assistant') {
      if (!cur) {
        cur = {
          id: m.id,
          papel: 'assistente',
          texto: '',
          blocos: [],
          blocosTexto: [],
          anexos: [],
          criadoEm: m.time?.created || null,
          concluida: false,
          erro: m.error ? structuredMsg(m.error) : null,
          modelo: m.model ? (m.model.providerID ? m.model.providerID + '/' : '') + (m.model.id || '') : null,
        };
      }
      cur.id = m.id;
      if (m.model) cur.modelo = (m.model.providerID ? m.model.providerID + '/' : '') + (m.model.id || '');
      cur.concluida = !!m.time?.completed;
      if (m.error) cur.erro = structuredMsg(m.error);
      for (const c of m.content || []) {
        if (c.type === 'text') {
          const t = String(c.text || '').trim();
          if (t) { cur.blocosTexto.push(t); cur.blocos.push({ tipo: 'texto', texto: c.text || '' }); }
        } else if (c.type === 'tool') {
          const st = c.state || {};
          const tc = mapToolContent(st.content);
          cur.blocos.push({
            tipo: 'ferramenta',
            id: c.id || st.id || '',
            nome: c.name || 'ferramenta',
            estado: st.status || 'desconhecido',
            entrada: st.input || null,
            saida: tc.texto,
            arquivos: tc.arquivos.slice(0, 8),
            imagens: tc.imagens.slice(0, 6),
            erro: st.status === 'error' ? structuredMsg(st.error) : null,
            duracaoMs: c.time?.completed && c.time?.ran ? c.time.completed - c.time.ran : null,
          });
          for (const f of tc.arquivos) cur.anexos.push(f);
          for (const im of tc.imagens) cur.anexos.push({ ...im, imagem: true });
        }
        // reasoning não é exibido na conversa
      }
      continue;
    }
    if (m.type === 'idle') {
      if (m.outcome === 'failed' || m.outcome === 'interrupted' || m.error) {
        const err = m.error ? structuredMsg(m.error) : (m.outcome === 'interrupted' ? 'interrompido' : 'execução falhou');
        if (cur) { if (!cur.erro) cur.erro = err; pendenteErro = null; }
        else pendenteErro = err;
      }
      // o idle encerra o turno: próximo assistant (se houver) já é outro turno
      if (cur) { flush(); }
      if (pendenteErro) {
        out.push({ id: m.id, papel: 'assistente', texto: '', blocos: [], anexos: [], criadoEm: m.time?.created || null, concluida: true, erro: pendenteErro, modelo: null });
        pendenteErro = null;
      }
      continue;
    }
    // outros tipos (compaction, system, model-switched...) ficam de fora da conversa
  }
  flush();
  if (pendenteErro) out.push({ id: 'erro-' + Date.now(), papel: 'assistente', texto: '', blocos: [], anexos: [], criadoEm: null, concluida: true, erro: pendenteErro, modelo: null });
  return out;
}

function textoComContexto(texto, contexto) {
  const itens = (Array.isArray(contexto) ? contexto : [])
    .map((c) => String(c || '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .slice(0, 8);
  if (!itens.length) return texto;
  return `${texto}\n\n[Contexto selecionado pelo usuário: ${itens.join('; ')}]`;
}

function makeTitle(text) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (!t) return 'Nova conversa';
  return t.length > 60 ? t.slice(0, 59).trimEnd() + '…' : t;
}

function mapSession(s) {
  return {
    id: s.id,
    titulo: s.title || 'Nova conversa',
    criadaEm: s.time?.created || null,
    atualizadaEm: s.time?.updated || s.time?.created || null,
    arquivada: s.time?.archived != null,
  };
}

async function listConversas() {
  const j = await oc('GET', '/api/session?limit=100&order=desc');
  const arr = Array.isArray(j?.data) ? j.data : [];
  let ativos = {};
  try { const a = await oc('GET', '/api/session/active', undefined, 4000); ativos = a?.data || {}; } catch {}
  return arr
    .filter((s) => !s.parentID)
    .map((s) => ({ ...mapSession(s), executando: !!ativos[s.id] }))
    .sort((a, b) => (b.atualizadaEm || 0) - (a.atualizadaEm || 0));
}

// ---------------------------------------------------------------- malha (leitura: PCs online + projetos)
let malhaCache = { at: 0, data: null, err: null, refreshing: null };

async function forgeGet(pathname, timeoutMs = 30000) {
  const res = await fetch(FORGE_BASE + pathname, {
    headers: { Authorization: 'Bearer ' + TOKEN },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`forge ${pathname} -> ${res.status}`);
  return res.json();
}

async function refreshMalha() {
  if (malhaCache.refreshing) return malhaCache.refreshing;
  malhaCache.refreshing = (async () => {
    try {
      const [mesh, projetos] = await Promise.all([
        forgeGet('/api/mesh', 30000),
        forgeGet('/api/all-projects', 30000).catch(() => []),
      ]);
      const dispositivos = (Array.isArray(mesh) ? mesh : []).map((d) => ({
        nome: d.hostname || '',
        online: !!d.online,
        ms: Number.isFinite(d.ms) ? d.ms : null,
        self: !!d.self,
        pilot: !!d.pilot,
        relay: !!d.relay,
        relayVia: d.relayVia || null,
        endereco: d.dnsName || null,
      })).filter((d) => d.nome);
      const projs = (Array.isArray(projetos) ? projetos : []).map((p) => ({
        nome: p.alias || p.name || '',
        maquina: p.machine || 'local',
        caminho: p.directory || p.path || '',
        branch: p.mirror?.branch || p.branch || null,
        commit: p.mirror?.commit || p.commit || null,
        git: p.mirror?.git || p.git || null,
        sujo: Number.isFinite(p.dirty) ? p.dirty : 0,
      })).filter((p) => p.nome);
      malhaCache = { at: Date.now(), data: { dispositivos, projetos: projs }, err: null, refreshing: null };
      return malhaCache.data;
    } catch (e) {
      malhaCache = { at: Date.now() - 6000, data: malhaCache.data, err: String(e.message || e), refreshing: null };
      return malhaCache.data;
    }
  })();
  return malhaCache.refreshing;
}

async function getMalha(forcar) {
  const idade = Date.now() - malhaCache.at;
  if (malhaCache.data && !forcar) {
    if (idade > 8000) refreshMalha().catch(() => {});
    return { ...malhaCache.data, atualizadoEm: malhaCache.at, erro: malhaCache.err, atualizando: idade > 8000 };
  }
  const d = await refreshMalha();
  if (!d) return { dispositivos: [], projetos: [], atualizadoEm: null, erro: malhaCache.err || 'malha indisponível', atualizando: false };
  if (forcar) await refreshMalha();
  return { ...(malhaCache.data || d), atualizadoEm: malhaCache.at, erro: malhaCache.err, atualizando: false };
}

// ---------------------------------------------------------------- TTS (SAPI local, cache em disco)
const TTS_DIR = path.join(DATA, 'tts');

async function getTts(text) {
  fs.mkdirSync(TTS_DIR, { recursive: true });
  const hash = crypto.createHash('sha1').update(TTS_VOICE + '\n' + text).digest('hex').slice(0, 24);
  const wav = path.join(TTS_DIR, hash + '.wav');
  if (fs.existsSync(wav) && fs.statSync(wav).size > 500) return wav;
  const tmp = `${wav}.${process.pid}.${Date.now()}.part.wav`;
  const ps = "Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; "
    + `try { $s.SelectVoice('${TTS_VOICE.replace(/'/g, "''")}') } catch {}; `
    + "$s.Rate = 0; $s.SetOutputToWaveFile($env:ORBE_TTS_OUT); $s.Speak($env:ORBE_TTS_TEXT); $s.Dispose()";
  try {
    await execFileAsync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps],
      { timeout: 25000, windowsHide: true, env: { ...process.env, ORBE_TTS_OUT: tmp, ORBE_TTS_TEXT: text }, maxBuffer: 1 << 20 });
    if (!fs.existsSync(tmp) || fs.statSync(tmp).size < 200) throw new Error('TTS não gerou áudio');
    fs.renameSync(tmp, wav);
    log('tts gerado:', JSON.stringify(text.slice(0, 40)));
    return wav;
  } finally {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
  }
}

function serveAudio(req, res, file) {
  const stat = fs.statSync(file);
  const headers = { 'Content-Type': 'audio/wav', 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=86400' };
  const range = req.headers.range;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (m) {
      let start = m[1] ? parseInt(m[1], 10) : 0;
      let end = m[2] ? parseInt(m[2], 10) : stat.size - 1;
      if (isNaN(start) || isNaN(end) || start > end || start >= stat.size) {
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
        return res.end();
      }
      end = Math.min(end, stat.size - 1);
      res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${stat.size}`, 'Content-Length': end - start + 1 });
      return fs.createReadStream(file, { start, end }).pipe(res);
    }
  }
  res.writeHead(200, { ...headers, 'Content-Length': stat.size });
  return fs.createReadStream(file).pipe(res);
}

// ---------------------------------------------------------------- HTTP
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req, limit = 1 << 20) {
  return new Promise((resolve, reject) => {
    let n = 0;
    const chunks = [];
    req.on('data', (c) => {
      n += c.length;
      if (n > limit) { reject(new Error('corpo grande demais')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const raw = await readBody(req);
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { const e = new Error('JSON inválido'); e.status = 400; throw e; }
}

function tokenFromReq(req, u) {
  const h = String(req.headers.authorization || '');
  const m = /^Bearer\s+(.+)$/i.exec(h);
  if (m) return m[1].trim();
  const q = u.searchParams.get('token');
  if (q) return q;
  const x = req.headers['x-forge-token'];
  if (x) return String(x);
  return '';
}

function autenticado(req, u) {
  const t = tokenFromReq(req, u);
  if (!t || t.length !== TOKEN.length) return false;
  try { return crypto.timingSafeEqual(Buffer.from(t), Buffer.from(TOKEN)); } catch { return false; }
}

function serveStatic(req, res, u) {
  let p;
  try { p = decodeURIComponent(u.pathname); } catch { p = '/'; }
  if (p === '/') p = '/index.html';
  const root = path.resolve(PUBLIC);
  const file = path.resolve(root, '.' + p);
  const inRoot = file === root || file.toLowerCase().startsWith((root + path.sep).toLowerCase());
  if (inRoot && fs.existsSync(file) && fs.statSync(file).isFile()) {
    const ext = path.extname(file).toLowerCase();
    const base = path.basename(file);
    const isShell = ext === '.html' || base === 'sw.js' || base === 'manifest.webmanifest';
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': isShell ? 'no-store' : 'no-cache',
    };
    if (base === 'sw.js') headers['Service-Worker-Allowed'] = '/';
    res.writeHead(200, headers);
    return res.end(fs.readFileSync(file));
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('não encontrado');
}

// Stream SSE para o PWA: eventos filtrados por conversa (opcional).
function attachEvents(req, res, u) {
  const conversa = u.searchParams.get('conversa') || '';
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 2500\n\n');
  const wrapped = {
    write(chunk) {
      try {
        res.write(chunk);
      } catch {}
    },
    end() { try { res.end(); } catch {} },
  };
  // Filtro leve: repassa eventos do PWA; o cliente ignora conversas que não são a ativa.
  const entry = { res: wrapped, conversa, ping: null };
  subscribers.add(wrapped);
  entry.ping = setInterval(() => { try { res.write(': ping\n\n'); } catch {} }, 20000);
  const cleanup = () => { clearInterval(entry.ping); subscribers.delete(wrapped); };
  req.on('close', cleanup);
  res.on('error', cleanup);
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;

    // MCP sploit-forge (para o opencode da âncora). O SDK controla req/res.
    if (p === '/mcp') {
      if (!autenticado(req, u)) return sendJson(res, 401, { error: 'não autorizado' });
      if (!mcpCoordinator) return sendJson(res, 501, { error: 'MCP indisponível nesta âncora' });
      return await mcpCoordinator.handleMcpRequest(req, res, { token: TOKEN, port: FORGE_PORT });
    }

    if (req.method === 'GET' && (p === '/health' || p === '/api/ping')) {
      return sendJson(res, 200, { ok: true, servico: 'orbe', agora: Date.now() });
    }

    if (!p.startsWith('/api/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { ok: false, erro: 'método não permitido' });
      if (p === '/favicon.ico' && !fs.existsSync(path.join(PUBLIC, 'favicon.ico'))) {
        const icon = path.join(PUBLIC, 'icon.svg');
        if (fs.existsSync(icon)) { res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-cache' }); return res.end(fs.readFileSync(icon)); }
        res.writeHead(204); return res.end();
      }
      return serveStatic(req, res, u);
    }

    if (!autenticado(req, u)) return sendJson(res, 401, { ok: false, erro: 'não autorizado' });

    // ---- estado
    if (req.method === 'GET' && p === '/api/estado') {
      const opencode = await ocHealthy();
      return sendJson(res, 200, {
        ok: true,
        opencode,
        eventos: sseConnected,
        mcp: !!mcpCoordinator,
        modelo: MODELO,
        agora: Date.now(),
      });
    }

    // ---- imagens/anexos salvos (ex.: prints de tela das tools)
    const mMedia = /^\/api\/media\/([a-f0-9]{8,40}\.(?:png|jpg|jpeg|webp|gif))$/.exec(p);
    if (req.method === 'GET' && mMedia) {
      const file = path.join(MEDIA_DIR, mMedia[1]);
      if (!fs.existsSync(file)) return sendJson(res, 404, { ok: false, erro: 'não encontrado' });
      const ext = path.extname(file).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Content-Length': fs.statSync(file).size,
        'Cache-Control': 'private, max-age=604800, immutable',
      });
      return res.end(fs.readFileSync(file));
    }

    // ---- malha (leitura)
    if (req.method === 'GET' && p === '/api/malha') {
      const forcar = u.searchParams.get('refresh') === '1';
      return sendJson(res, 200, { ok: true, ...(await getMalha(forcar)) });
    }

    // ---- TTS
    if (req.method === 'GET' && p === '/api/tts') {
      const text = String(u.searchParams.get('text') || '').replace(/\s+/g, ' ').trim().slice(0, 1500);
      if (!text) return sendJson(res, 400, { ok: false, erro: 'texto vazio' });
      try {
        const file = await getTts(text);
        return serveAudio(req, res, file);
      } catch (e) {
        log('tts erro:', String(e.message || e).slice(0, 200));
        return sendJson(res, 503, { ok: false, erro: 'TTS indisponível: ' + String(e.message || e).slice(0, 120) });
      }
    }

    // ---- eventos (SSE para o PWA)
    if (req.method === 'GET' && p === '/api/eventos') {
      return attachEvents(req, res, u);
    }

    // ---- conversas (sessões do opencode)
    if (req.method === 'GET' && p === '/api/conversas') {
      try {
        return sendJson(res, 200, { ok: true, data: await listConversas() });
      } catch (e) {
        return sendJson(res, e.status || 503, { ok: false, erro: String(e.message || e) });
      }
    }

    if (req.method === 'POST' && p === '/api/conversas') {
      const body = await readJson(req);
      const titulo = String(body.titulo || '').trim().slice(0, 80) || 'Nova conversa';
      try {
        const j = await oc('POST', '/api/session', { title: titulo });
        return sendJson(res, 200, { ok: true, data: mapSession(j.data || {}) });
      } catch (e) {
        return sendJson(res, e.status || 502, { ok: false, erro: String(e.message || e) });
      }
    }

    const mConversa = /^\/api\/conversas\/([A-Za-z0-9_-]+)(\/.*)?$/.exec(p);
    if (mConversa) {
      const sid = mConversa[1];
      const sub = mConversa[2] || '';

      if (req.method === 'PATCH' && sub === '') {
        const body = await readJson(req);
        const titulo = String(body.titulo || '').replace(/\s+/g, ' ').trim().slice(0, 80);
        if (!titulo) return sendJson(res, 400, { ok: false, erro: 'título vazio' });
        try {
          const j = await oc('PATCH', `/api/session/${sid}`, { title: titulo });
          return sendJson(res, 200, { ok: true, data: mapSession((j && j.data) || { id: sid, title: titulo }) });
        } catch (e) {
          return sendJson(res, e.status || 502, { ok: false, erro: String(e.message || e) });
        }
      }

      if (req.method === 'DELETE' && sub === '') {
        try {
          await oc('DELETE', `/api/session/${sid}`);
          return sendJson(res, 200, { ok: true });
        } catch (e) {
          return sendJson(res, e.status || 502, { ok: false, erro: String(e.message || e) });
        }
      }

      if (req.method === 'GET' && sub === '/mensagens') {
        const limit = Math.max(1, Math.min(400, Number(u.searchParams.get('limit') || 200)));
        try {
          const j = await oc('GET', `/api/session/${sid}/message?order=desc&limit=${limit}`);
          const raw = Array.isArray(j?.data) ? j.data.slice().reverse() : [];
          let executando = false;
          try { const a = await oc('GET', '/api/session/active', undefined, 4000); executando = !!(a?.data && a.data[sid]); } catch {}
          return sendJson(res, 200, { ok: true, data: mapMessages(raw), executando, total: raw.length });
        } catch (e) {
          return sendJson(res, e.status || 502, { ok: false, erro: String(e.message || e) });
        }
      }

      if (req.method === 'POST' && sub === '/mensagens') {
        const body = await readJson(req);
        const texto = String(body.texto ?? body.text ?? '').trim();
        if (!texto) return sendJson(res, 400, { ok: false, erro: 'mensagem vazia' });
        if (texto.length > 4000) return sendJson(res, 400, { ok: false, erro: 'mensagem longa demais' });
        try {
          // título automático na primeira mensagem
          try {
            const s = await oc('GET', `/api/session/${sid}`, undefined, 8000);
            const t = String(s?.data?.title || '').trim();
            if (!t || DEFAULT_TITLE_RE.test(t)) await oc('PATCH', `/api/session/${sid}`, { title: makeTitle(texto) }, 8000);
          } catch {}
          const j = await oc('POST', `/api/session/${sid}/prompt`, { text: textoComContexto(texto, body.contexto) });
          return sendJson(res, 202, { ok: true, id: j?.data?.id || null });
        } catch (e) {
          return sendJson(res, e.status || 502, { ok: false, erro: String(e.message || e) });
        }
      }

      if (req.method === 'POST' && sub === '/parar') {
        try {
          await oc('POST', `/api/session/${sid}/interrupt`, undefined, 10000);
          return sendJson(res, 200, { ok: true });
        } catch (e) {
          return sendJson(res, e.status || 502, { ok: false, erro: String(e.message || e) });
        }
      }
    }

    return sendJson(res, 404, { ok: false, erro: 'não encontrado' });
  } catch (e) {
    log('http erro:', String(e.stack || e));
    if (!res.headersSent) sendJson(res, e.status || 500, { ok: false, erro: String(e.message || e) });
    else { try { res.end(); } catch {} }
  }
});

server.listen(PORT, HOST, () => {
  log(`orbe em http://${HOST}:${PORT} (home=${ORBE_HOME}, public=${PUBLIC})`);
  connectEvents();
});
