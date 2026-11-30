'use strict';
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const DIR = __dirname;
const PORT = +process.env.PORT || 7777;
const MCP_URL = `http://127.0.0.1:${PORT}/mcp`;

function getToken() {
  if (process.env.FORGE_TOKEN) return process.env.FORGE_TOKEN;
  try {
    const line = fs.readFileSync(path.join(DIR, '.env'), 'utf8').split(/\r?\n/).find(x => x.startsWith('FORGE_TOKEN='));
    if (line) return line.slice('FORGE_TOKEN='.length).trim();
  } catch {}
  return '';
}

async function post(msg) {
  const r = await fetch(MCP_URL, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + getToken(),
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify(msg),
  });
  const txt = await r.text();
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${txt.slice(0, 200)}`);
  try { return JSON.parse(txt) } catch {}
  const data = txt.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).find(Boolean);
  if (data) return JSON.parse(data);
  throw new Error('resposta MCP inesperada');
}

let chain = Promise.resolve();
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', line => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line) } catch { return }
  if (msg.id === undefined) return;
  chain = chain.then(async () => {
    try {
      const out = await post(msg);
      process.stdout.write(JSON.stringify(out) + '\n');
    } catch (e) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: String(e.message || e).slice(0, 300) } }) + '\n');
    }
  });
});
