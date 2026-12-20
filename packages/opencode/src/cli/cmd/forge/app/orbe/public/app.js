(() => {
  "use strict";

  // ================================================================ helpers
  const $ = (id) => document.getElementById(id);
  const h = (tag, cls, text) => {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  };

  const ICONS = {
    play: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.6v12.8L19 12z" fill="currentColor" stroke="none"/></svg>',
    square: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" stroke="none"/></svg>',
    copy: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="10" height="10" rx="2.5"/><path d="M5 15V6.5A1.5 1.5 0 0 1 6.5 5H15"/></svg>',
    check: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>',
    chevron: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg>',
    plus: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
    pencil: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4l10.5-10.5a2.1 2.1 0 0 0-4-4L4 16v4z"/><path d="m13.5 6.5 4 4"/></svg>',
    trash: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V4.8h6V7M6.5 7l1 12.2h9l1-12.2M10 11v5M14 11v5"/></svg>',
    folder: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 7.5A1.5 1.5 0 0 1 5 6h4l2 2.2h8A1.5 1.5 0 0 1 20.5 9.7v7.8A1.5 1.5 0 0 1 19 19H5a1.5 1.5 0 0 1-1.5-1.5z"/></svg>',
  };

  // ================================================================ elementos
  const loginEl = $("login"), loginForm = $("loginForm"), loginToken = $("loginToken"), loginGo = $("loginGo"), loginErr = $("loginErr");
  const sidebar = $("sidebar"), sideScrim = $("sideScrim"), sideClose = $("sideClose");
  const convList = $("convList"), convCount = $("convCount");
  const newChatBtn = $("newChat"), newChatTop = $("newChatTop");
  const meshDot = $("meshDot"), meshStateText = $("meshStateText"), pcList = $("pcList"), pcCount = $("pcCount"), projList = $("projList"), projCount = $("projCount");
  const footDot = $("footDot"), footText = $("footText");
  const orbWrap = $("orbWrap"), canvas = $("orb"), ctx = canvas.getContext("2d"), caption = $("caption"), chatTitle = $("chatTitle");
  const menuButton = $("menuButton");
  const messagesEl = $("messages"), composerEl = $("composer"), inputEl = $("input"), micButton = $("micButton"), sendButton = $("sendButton"), stopButton = $("stopButton"), chipsEl = $("chips"), composerNote = $("composerNote");

  // ================================================================ estado
  let TOKEN = "";
  const TOKEN_COOKIE = "forge_token";
  let loginOpen = true;

  let conversas = [];
  let conversaAtual = null;
  let mensagens = [];
  let executando = false;
  let otimista = null;
  let enviando = false;
  let listaTimer = null, refreshTimer = null, pollTimer = null, ultimoRefresh = 0;

  let chips = [];
  let malha = { dispositivos: [], projetos: [], erro: null };
  let malhaOk = false, malhaBusy = false;
  let malhaTimer = null, estadoTimer = null;

  let es = null, sseOk = false, sseTimer = null;

  let ouvindo = false, rec = null, baseEscuta = "", textoFinalEscuta = "", textoInterimEscuta = "";
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;

  const player = new Audio();
  player.preload = "auto";
  let audioAtivo = false, audioTexto = "";

  const stepsAbertos = new Set();
  let notaTimer = null;

  // ================================================================ token / cookie
  function lerCookie(name) {
    try {
      const parts = ("; " + document.cookie).split("; " + name + "=");
      if (parts.length < 2) return "";
      return decodeURIComponent(parts[1].split(";")[0] || "");
    } catch { return ""; }
  }
  function salvarToken(t) {
    TOKEN = String(t || "").trim();
    try { if (TOKEN) localStorage.forge_token = TOKEN; else localStorage.removeItem("forge_token"); } catch {}
    try {
      const secure = location.protocol === "https:" ? "; Secure" : "";
      document.cookie = TOKEN_COOKIE + "=" + encodeURIComponent(TOKEN) + "; Path=/; Max-Age=" + (TOKEN ? 31536000 : 0) + "; SameSite=Lax" + secure;
    } catch {}
  }
  function limparToken() { salvarToken(""); }

  // ================================================================ orbe (canvas)
  let mode = "idle"; // idle | listening | thinking | speaking
  let width = 0, height = 0, dpr = 1, time = 0, energy = 0, impulse = 0;
  const TAU = Math.PI * 2;

  function resize() {
    const rect = canvas.getBoundingClientRect();
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    width = Math.max(24, rect.width || 44);
    height = Math.max(24, rect.height || 44);
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  if (window.ResizeObserver) {
    try { new ResizeObserver(resize).observe(canvas); } catch {}
  }
  window.addEventListener("resize", resize);
  resize();

  function blobPath(cx, cy, r, t, amp, phase = 0, points = 120) {
    ctx.beginPath();
    for (let i = 0; i <= points; i++) {
      const a = i / points * TAU;
      const wave =
        Math.sin(a * 3 + t * 1.15 + phase) * .42 +
        Math.sin(a * 5 - t * .83 + phase * 1.7) * .24 +
        Math.sin(a * 2 + t * .58) * .34;
      const rr = r * (1 + amp * wave);
      const x = cx + Math.cos(a) * rr;
      const y = cy + Math.sin(a) * rr;
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.closePath();
  }

  function draw() {
    const w = width, hh = height, cx = w / 2, cy = hh / 2;
    ctx.clearRect(0, 0, w, hh);
    time += mode === "speaking" ? .026 : mode === "thinking" ? .021 : mode === "listening" ? .017 : .0105;

    let target = .08;
    if (mode === "listening") {
      target = .30 + .18 * Math.sin(time * 2.4) + .12 * Math.sin(time * 5.9 + 1.1) + .07 * Math.sin(time * 10.7);
    } else if (mode === "thinking") {
      target = .24 + .12 * Math.sin(time * 4.4) + .07 * Math.sin(time * 7.3 + .5);
    } else if (mode === "speaking") {
      target = .42 + .28 * Math.sin(time * 7.8) * Math.sin(time * 2.6 + .4) + .16 * Math.sin(time * 14.2 + 1.2);
    }
    target = Math.max(0, Math.min(1, target)) + impulse * .6;
    energy += (target - energy) * .16;
    impulse *= .88;
    const e = Math.max(0, Math.min(1.2, energy));

    const base = Math.min(w, hh) * .385;
    const pulse = mode === "speaking" ? .05 + e * .05
      : mode === "listening" ? .03 + e * .035
      : mode === "thinking" ? .03
      : .018;
    const breathe = 1 + Math.sin(time * 1.3) * pulse + Math.sin(time * .53) * .012 + (mode === "idle" ? 0 : e * .03);
    const r = base * breathe;
    const blobAmp = mode === "speaking" ? .05 + e * .055
      : mode === "listening" ? .03 + e * .04
      : mode === "thinking" ? .03 + e * .02
      : .022;

    // brilho atmosférico
    const glow = ctx.createRadialGradient(cx, cy, r * .15, cx, cy, r * 1.45);
    glow.addColorStop(0, `rgba(43,150,255,${(.18 + e * .2).toFixed(3)})`);
    glow.addColorStop(.55, `rgba(23,104,202,${(.10 + e * .1).toFixed(3)})`);
    glow.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = glow; ctx.fillRect(0, 0, w, hh);

    // anéis sutis quando não está parado
    if (mode !== "idle") {
      ctx.save();
      const ring1 = r * (1.13 + .03 * Math.sin(time * 2.1));
      ctx.beginPath(); ctx.arc(cx, cy, ring1, 0, TAU);
      ctx.strokeStyle = `rgba(120,205,255,${(.07 + e * .16).toFixed(3)})`;
      ctx.lineWidth = Math.max(1, w * .022);
      ctx.stroke();
      if (mode === "speaking" || mode === "listening") {
        const ring2 = r * (1.24 + .06 * Math.sin(time * 1.5 + 1.4));
        ctx.beginPath(); ctx.arc(cx, cy, ring2, 0, TAU);
        ctx.strokeStyle = `rgba(83,170,255,${(.035 + e * .1).toFixed(3)})`;
        ctx.lineWidth = Math.max(.8, w * .015);
        ctx.stroke();
      }
      ctx.restore();
    }

    // silhueta orgânica
    ctx.save();
    blobPath(cx, cy, r, time, blobAmp, .4);
    const sphere = ctx.createRadialGradient(cx - r * .36, cy - r * .48, r * .05, cx + r * .08, cy + r * .12, r * 1.2);
    sphere.addColorStop(0, "#f5ffff");
    sphere.addColorStop(.18, "#d7f6ff");
    sphere.addColorStop(.38, "#83d8f6");
    sphere.addColorStop(.62, "#318bd2");
    sphere.addColorStop(.82, "#174b8c");
    sphere.addColorStop(1, "#081a39");
    ctx.fillStyle = sphere;
    ctx.shadowColor = `rgba(54,166,255,${(.35 + e * .3).toFixed(3)})`;
    ctx.shadowBlur = 10 + e * 14;
    ctx.fill();
    ctx.restore();

    // luzes internas
    ctx.save();
    blobPath(cx, cy, r, time, blobAmp, .4);
    ctx.clip();

    const light1 = ctx.createRadialGradient(
      cx - r * .45 + Math.sin(time * .7) * r * .16, cy - r * .48, r * .02,
      cx - r * .35, cy - r * .4, r * .95);
    light1.addColorStop(0, "rgba(255,255,255,.92)");
    light1.addColorStop(.2, "rgba(213,250,255,.55)");
    light1.addColorStop(.55, "rgba(71,190,255,.12)");
    light1.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = light1; ctx.fillRect(cx - r, cy - r, 2 * r, 2 * r);

    for (let i = 0; i < 5; i++) {
      const a = time * .34 + i * 1.27;
      const x = cx + Math.cos(a) * r * .45;
      const y = cy + Math.sin(a * 1.23) * r * .47;
      const rg = ctx.createRadialGradient(x, y, 0, x, y, r * (.38 + (i % 2) * .12));
      rg.addColorStop(0, "rgba(119,226,255,.24)");
      rg.addColorStop(.42, "rgba(37,145,245,.22)");
      rg.addColorStop(1, "rgba(15,52,123,0)");
      ctx.fillStyle = rg; ctx.fillRect(cx - r, cy - r, 2 * r, 2 * r);
    }

    ctx.globalCompositeOperation = "screen";
    const shine = ctx.createRadialGradient(cx - r * .43, cy - r * .52, 0, cx - r * .3, cy - r * .42, r * .58);
    shine.addColorStop(0, "rgba(255,255,255,.64)");
    shine.addColorStop(.22, "rgba(226,251,255,.25)");
    shine.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = shine; ctx.fillRect(cx - r, cy - r, 2 * r, 2 * r);
    ctx.restore();

    // aro fino
    ctx.save();
    blobPath(cx, cy, r, time, blobAmp, .4);
    ctx.strokeStyle = `rgba(180,235,255,${(.24 + e * .22).toFixed(3)})`;
    ctx.lineWidth = Math.max(.8, w * .02);
    ctx.shadowColor = "rgba(83,190,255,.55)";
    ctx.shadowBlur = 7 + e * 6;
    ctx.stroke();
    ctx.restore();

    requestAnimationFrame(draw);
  }
  requestAnimationFrame(draw);

  const ORB_LABELS = { idle: "pronto", listening: "ouvindo…", thinking: "pensando…", speaking: "falando…" };

  function setMode(next) {
    mode = next;
    orbWrap.dataset.mode = next;
    caption.textContent = ORB_LABELS[next] || "pronto";
  }
  function syncOrb() {
    const prox = audioAtivo ? "speaking" : (ouvindo ? "listening" : ((executando && conversaAtual) ? "thinking" : "idle"));
    if (prox !== mode) setMode(prox);
    else orbWrap.dataset.mode = mode;
  }

  // ================================================================ nota do composer
  function nota(text, warn) {
    composerNote.textContent = text || "";
    composerNote.classList.toggle("warn", !!warn);
    if (notaTimer) { clearTimeout(notaTimer); notaTimer = null; }
    if (text) notaTimer = setTimeout(() => { composerNote.textContent = ""; composerNote.classList.remove("warn"); notaTimer = null; }, warn ? 7000 : 3500);
  }

  // ================================================================ API
  async function api(method, path, body) {
    const headers = { Authorization: "Bearer " + TOKEN };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    let res;
    try {
      res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), cache: "no-store" });
    } catch (e) {
      const err = new Error("sem conexão com a âncora (" + (e.message || "rede") + ")");
      err.rede = true;
      throw err;
    }
    let j = null;
    try { j = await res.json(); } catch {}
    if (res.status === 401) {
      onUnauthorized();
      const err = new Error("token inválido ou expirado");
      err.status = 401;
      throw err;
    }
    if (!res.ok || (j && j.ok === false)) {
      const err = new Error((j && (j.erro || j.error)) || ("erro " + res.status));
      err.status = res.status;
      throw err;
    }
    return j || {};
  }

  async function validarToken(t) {
    try {
      const r = await fetch("/api/estado", { headers: { Authorization: "Bearer " + t }, cache: "no-store" });
      if (r.status === 401 || r.status === 403) return { ok: false, msg: "Token recusado." };
      if (!r.ok) return { ok: false, msg: "A âncora respondeu " + r.status + "." };
      const j = await r.json();
      if (!j || !j.ok) return { ok: false, msg: "Resposta inesperada da âncora." };
      return { ok: true, estado: j };
    } catch (e) {
      return { ok: false, msg: "Sem conexão: " + (e.message || e) };
    }
  }

  // ================================================================ markdown seguro
  function escHtml(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }
  function mdInline(s) {
    const codes = [];
    let out = s.replace(/`([^`\n]+)`/g, (_, c) => {
      codes.push(c);
      return "\u0000IC" + (codes.length - 1) + "\u0000";
    });
    out = out
      .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
      .replace(/__([^_\n]+)__/g, "<strong>$1</strong>")
      .replace(/(^|[\s(])\*([^*\n]+)\*/g, "$1<em>$2</em>")
      .replace(/(^|[\s(])_([^_\n]+)_/g, "$1<em>$2</em>")
      .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
      .replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, '$1<a href="$2" target="_blank" rel="noopener noreferrer">$2</a>');
    out = out.replace(/\u0000IC(\d+)\u0000/g, (_, i) => "<code>" + (codes[Number(i)] || "") + "</code>");
    return out;
  }
  function mdToHtml(src) {
    const texto = String(src || "").replace(/\r\n?/g, "\n");
    const blocos = [];
    let s = texto.replace(/```([^\n`]*)\n?([\s\S]*?)```/g, (_, lang, code) => {
      blocos.push(String(code || "").replace(/\n$/, ""));
      return "\u0000CB" + (blocos.length - 1) + "\u0000";
    });
    s = escHtml(s);
    const linhas = s.split("\n");
    const out = [];
    const ehLista = (l) => /^\s*[-*+]\s+/.test(l);
    const ehOrd = (l) => /^\s*\d+[.)]\s+/.test(l);
    const ehHr = (l) => /^(-{3,}|\*{3,}|_{3,})$/.test(l.trim());
    const ehQuote = (l) => /^\s*&gt;\s?/.test(l);
    let i = 0;
    while (i < linhas.length) {
      const linha = linhas[i];
      const t = linha.trim();
      if (!t) { i++; continue; }
      if (/^\u0000CB\d+\u0000$/.test(t)) { i++; continue; }
      if (/^#{1,6}\s+/.test(t)) { out.push("<h3>" + mdInline(t.replace(/^#{1,6}\s+/, "")) + "</h3>"); i++; continue; }
      if (ehHr(t)) { out.push("<hr>"); i++; continue; }
      if (ehLista(linha)) {
        const itens = [];
        while (i < linhas.length && ehLista(linhas[i])) { itens.push("<li>" + mdInline(linhas[i].replace(/^\s*[-*+]\s+/, "")) + "</li>"); i++; }
        out.push("<ul>" + itens.join("") + "</ul>");
        continue;
      }
      if (ehOrd(linha)) {
        const itens = [];
        while (i < linhas.length && ehOrd(linhas[i])) { itens.push("<li>" + mdInline(linhas[i].replace(/^\s*\d+[.)]\s+/, "")) + "</li>"); i++; }
        out.push("<ol>" + itens.join("") + "</ol>");
        continue;
      }
      if (ehQuote(linha)) {
        const partes = [];
        while (i < linhas.length && ehQuote(linhas[i])) { partes.push(mdInline(linhas[i].replace(/^\s*&gt;\s?/, ""))); i++; }
        out.push("<blockquote>" + partes.join("<br>") + "</blockquote>");
        continue;
      }
      const par = [];
      while (i < linhas.length) {
        const l = linhas[i];
        const tt = l.trim();
        if (!tt || /^\u0000CB\d+\u0000$/.test(tt) || /^#{1,6}\s+/.test(l) || ehLista(l) || ehOrd(l) || ehQuote(l) || ehHr(tt)) break;
        par.push(mdInline(l));
        i++;
      }
      if (par.length) out.push("<p>" + par.join("<br>") + "</p>");
      else i++;
    }
    return out.join("").replace(/\u0000CB(\d+)\u0000/g, (_, n) => "<pre><code>" + escHtml(blocos[Number(n)] || "") + "</code></pre>");
  }

  // ================================================================ formatação
  function horaCurta(ts) {
    try { return new Date(ts).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" }); } catch { return ""; }
  }
  function tempoRelativo(ts) {
    if (!ts) return "";
    const diff = Date.now() - ts;
    if (diff < 60000) return "agora";
    const min = Math.floor(diff / 60000);
    if (min < 60) return min + " min";
    const horas = Math.floor(min / 60);
    if (horas < 24) return horas + " h";
    const dias = Math.floor(horas / 24);
    if (dias === 1) return "ontem";
    if (dias < 7) return dias + " d";
    try { return new Date(ts).toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit" }); } catch { return ""; }
  }
  function formatDur(ms) {
    if (!Number.isFinite(ms) || ms < 0) return "";
    if (ms < 1000) return Math.round(ms) + " ms";
    if (ms < 60000) return (ms / 1000).toFixed(1).replace(".", ",") + " s";
    return Math.floor(ms / 60000) + "m " + Math.round((ms % 60000) / 1000) + "s";
  }
  function truncar(s, n) {
    const t = String(s == null ? "" : s);
    return t.length <= n ? t : t.slice(0, n) + "\n… (truncado)";
  }
  const TOOL_LABELS = {
    "sploit-forge_list_devices": "Ver PCs da malha",
    "sploit-forge_list_projects": "Listar projetos da malha",
    "sploit-forge_run_command": "Executar comando",
    "sploit-forge_read_file": "Ler arquivo",
    "sploit-forge_write_file": "Criar arquivo",
    "sploit-forge_edit_file": "Editar arquivo",
    "sploit-forge_list_dir": "Listar pasta",
    "sploit-forge_dispatch": "Despachar para projeto",
    "sploit-forge_transfer_project": "Transferir projeto",
    "sploit-forge_update_app": "Atualizar app",
    "sploit-forge_ask_local_model": "Perguntar ao modelo local",
    read: "Ler arquivo", write: "Criar arquivo", edit: "Editar arquivo", patch: "Editar arquivo",
    bash: "Terminal", shell: "Terminal", execute: "Executar código",
    glob: "Buscar arquivos", grep: "Buscar no código", webfetch: "Buscar na web", websearch: "Buscar na web",
    task: "Subtarefa", todowrite: "Planejar tarefas", todoread: "Ver tarefas", list: "Listar", skill: "Habilidade",
  };
  function rotuloFerramenta(nome) {
    const n = String(nome || "").trim();
    const low = n.toLowerCase();
    if (TOOL_LABELS[low]) return TOOL_LABELS[low];
    const m = low.match(/^sploit[-_]forge_(.+)$/);
    if (m) return m[1].replace(/_/g, " ");
    return n || "ferramenta";
  }
  function textoVisivelUsuario(t) {
    return String(t || "").replace(/\n\n\[Contexto selecionado pelo usuário: [\s\S]*?\]\s*$/, "");
  }

  // ================================================================ login
  function limparTimers() {
    if (malhaTimer) { clearInterval(malhaTimer); malhaTimer = null; }
    if (estadoTimer) { clearInterval(estadoTimer); estadoTimer = null; }
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
    if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = null; }
    if (listaTimer) { clearTimeout(listaTimer); listaTimer = null; }
    if (sseTimer) { clearTimeout(sseTimer); sseTimer = null; }
  }
  function fecharSidebar() {
    sidebar.classList.remove("open");
    sideScrim.classList.remove("on");
    sidebar.setAttribute("aria-hidden", "true");
  }
  function abrirSidebar() {
    sidebar.classList.add("open");
    sideScrim.classList.add("on");
    sidebar.setAttribute("aria-hidden", "false");
  }
  function mostrarLogin(msg) {
    if (loginOpen && !loginEl.classList.contains("hidden")) { if (msg) loginErr.textContent = msg; return; }
    loginOpen = true;
    loginErr.textContent = msg || "";
    try { pararFala(true); } catch {}
    try { pararEscuta(true); } catch {}
    fecharSidebar();
    limparTimers();
    desconectarEventos();
    loginEl.classList.remove("hidden");
    setTimeout(() => { try { loginToken.focus(); } catch {} }, 80);
  }
  function onUnauthorized() {
    if (loginOpen) return;
    limparToken();
    mostrarLogin("Sessão expirada — entre novamente com o token.");
  }

  loginForm.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    let v = loginToken.value.trim();
    if (!v) { loginErr.textContent = "Cole o token ou o link do QR do SploitForge."; return; }
    const mm = v.match(/[#?&]t=([^&\s]+)/);
    if (mm) { try { v = decodeURIComponent(mm[1]); } catch {} }
    loginGo.disabled = true;
    loginGo.textContent = "entrando…";
    loginErr.textContent = "";
    const r = await validarToken(v);
    loginGo.disabled = false;
    loginGo.textContent = "entrar";
    if (!r.ok) { loginErr.textContent = r.msg || "Não consegui entrar."; return; }
    salvarToken(v);
    loginOpen = false;
    loginToken.value = "";
    loginErr.textContent = "";
    loginEl.classList.add("hidden");
    iniciarApp(r.estado);
  });

  async function bom() {
    const r = await validarToken(TOKEN);
    if (!r.ok) {
      limparToken();
      mostrarLogin(r.msg || "Entre com o token.");
      return;
    }
    loginOpen = false;
    loginEl.classList.add("hidden");
    iniciarApp(r.estado);
  }

  // ================================================================ conversas
  function renderHeader() {
    const c = conversas.find((x) => x.id === conversaAtual);
    const titulo = (c && c.titulo) ? c.titulo : "Orbe";
    chatTitle.textContent = titulo;
    try { document.title = (conversaAtual && c ? titulo + " · " : "") + "Orbe · SploitForge"; } catch {}
  }

  function renderConversas() {
    convCount.textContent = conversas.length ? String(conversas.length) : "";
    convList.replaceChildren();
    if (!conversas.length) {
      convList.append(h("div", "conv-empty", "nenhuma conversa ainda"));
      return;
    }
    for (const c of conversas) {
      const row = h("div", "conv-row" + (c.id === conversaAtual ? " active" : ""));
      const pick = h("button", "conv-pick");
      pick.type = "button";
      const rodando = c.id === conversaAtual ? executando : !!c.executando;
      if (rodando) pick.append(h("span", "conv-run"));
      pick.append(h("span", "conv-title", c.titulo || "Nova conversa"));
      pick.title = c.titulo || "Nova conversa";
      pick.onclick = () => {
        fecharSidebar();
        if (c.id !== conversaAtual) selecionarConversa(c.id);
      };
      const acts = h("div", "conv-acts");
      const bRen = h("button", "conv-act");
      bRen.type = "button";
      bRen.title = "Renomear";
      bRen.setAttribute("aria-label", "Renomear conversa");
      bRen.innerHTML = ICONS.pencil;
      bRen.onclick = (ev) => { ev.stopPropagation(); renomearConversa(c); };
      const bDel = h("button", "conv-act");
      bDel.type = "button";
      bDel.title = "Apagar";
      bDel.setAttribute("aria-label", "Apagar conversa");
      bDel.innerHTML = ICONS.trash;
      bDel.onclick = (ev) => { ev.stopPropagation(); apagarConversa(c); };
      acts.append(bRen, bDel);
      row.append(pick, acts);
      convList.append(row);
    }
  }

  function agendarLista(ms) {
    if (listaTimer) return;
    listaTimer = setTimeout(() => { listaTimer = null; carregarConversas(); }, ms || 400);
  }

  async function carregarConversas() {
    if (!TOKEN || loginOpen) return;
    let lista;
    try {
      const j = await api("GET", "/api/conversas");
      lista = Array.isArray(j.data) ? j.data : [];
    } catch (e) {
      renderConversas();
      return;
    }
    conversas = lista.map((c) => ({ ...c, executando: c.id === conversaAtual ? (executando || !!c.executando) : !!c.executando }));
    renderConversas();
    if (!conversaAtual) {
      let salva = "";
      try { salva = localStorage.getItem("orbe_conv") || ""; } catch {}
      const alvo = conversas.find((c) => c.id === salva) || conversas[0] || null;
      if (alvo) await selecionarConversa(alvo.id);
      else { renderHeader(); renderMensagens(); syncOrb(); syncComposer(); }
      return;
    }
    if (!conversas.some((c) => c.id === conversaAtual)) {
      conversaAtual = null;
      mensagens = [];
      otimista = null;
      executando = false;
      try { localStorage.removeItem("orbe_conv"); } catch {}
      const prox = conversas[0] || null;
      if (prox) await selecionarConversa(prox.id);
      else { renderHeader(); renderMensagens(); syncOrb(); syncComposer(); }
      return;
    }
    renderHeader();
    syncOrb();
  }

  async function selecionarConversa(sid) {
    if (!sid) return;
    if (sid !== conversaAtual) {
      pararFala(true);
      if (ouvindo) pararEscuta(true);
      conversaAtual = sid;
      mensagens = [];
      otimista = null;
      executando = false;
      stepsAbertos.clear();
      try { localStorage.setItem("orbe_conv", sid); } catch {}
      carregarChips(sid);
    }
    renderConversas();
    renderHeader();
    messagesEl.replaceChildren();
    const carregando = h("div", "empty");
    carregando.append(h("p", "", "carregando conversa…"));
    messagesEl.append(carregando);
    syncOrb();
    syncComposer();
    await carregarMensagens(sid, true);
  }

  function focarInput() {
    setTimeout(() => { try { inputEl.focus(); } catch {} }, 60);
  }

  async function novaConversa() {
    fecharSidebar();
    if (!TOKEN || loginOpen) return;
    const vazia = conversas.find((c) => /^nova conversa$/i.test(String(c.titulo || "").trim()));
    if (vazia) {
      if (vazia.id !== conversaAtual) await selecionarConversa(vazia.id);
      focarInput();
      return;
    }
    try {
      const j = await api("POST", "/api/conversas", { titulo: "Nova conversa" });
      const c = j.data;
      if (!c || !c.id) throw new Error("a âncora não devolveu a conversa");
      pararFala(true);
      if (ouvindo) pararEscuta(true);
      conversas = [{ ...c, executando: false }, ...conversas.filter((x) => x.id !== c.id)];
      conversaAtual = c.id;
      mensagens = [];
      otimista = null;
      executando = false;
      stepsAbertos.clear();
      try { localStorage.setItem("orbe_conv", c.id); } catch {}
      carregarChips(c.id);
      renderConversas();
      renderHeader();
      renderMensagens();
      syncOrb();
      syncComposer();
      focarInput();
    } catch (e) {
      if (e.status !== 401) nota("Não consegui criar a conversa: " + e.message, true);
    }
  }

  async function renomearConversa(c) {
    const atual = c.titulo || "Nova conversa";
    const novo = window.prompt("Renomear conversa", atual);
    if (novo == null) return;
    const t = String(novo).replace(/\s+/g, " ").trim().slice(0, 80);
    if (!t || t === atual) return;
    try {
      await api("PATCH", "/api/conversas/" + c.id, { titulo: t });
      c.titulo = t;
      renderConversas();
      renderHeader();
    } catch (e) {
      if (e.status !== 401) nota("Não consegui renomear: " + e.message, true);
    }
  }

  async function apagarConversa(c) {
    if (!window.confirm('Apagar a conversa "' + (c.titulo || "sem título") + '"? Isso não pode ser desfeito.')) return;
    try {
      await api("DELETE", "/api/conversas/" + c.id);
      conversas = conversas.filter((x) => x.id !== c.id);
      if (conversaAtual === c.id) {
        pararFala(true);
        if (ouvindo) pararEscuta(true);
        conversaAtual = null;
        mensagens = [];
        otimista = null;
        executando = false;
        stepsAbertos.clear();
        try { localStorage.removeItem("orbe_conv"); } catch {}
        const prox = conversas[0] || null;
        renderConversas();
        if (prox) await selecionarConversa(prox.id);
        else { renderHeader(); renderMensagens(); syncOrb(); syncComposer(); }
      } else {
        renderConversas();
      }
    } catch (e) {
      if (e.status !== 401) nota("Não consegui apagar: " + e.message, true);
    }
  }

  // ================================================================ mensagens
  function agendarPoll() {
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = setTimeout(() => {
      pollTimer = null;
      if (conversaAtual) carregarMensagens(conversaAtual);
    }, 1300);
  }

  function agendarRefresh(atraso) {
    if (!conversaAtual) return;
    if (refreshTimer) return;
    const espera = Math.max(atraso || 220, 250 - (Date.now() - ultimoRefresh));
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      ultimoRefresh = Date.now();
      if (conversaAtual) carregarMensagens(conversaAtual);
    }, espera);
  }

  async function carregarMensagens(sid, inicial) {
    if (!sid || loginOpen) return;
    let j;
    try {
      j = await api("GET", "/api/conversas/" + sid + "/mensagens?limit=200");
    } catch (e) {
      if (sid === conversaAtual && e.status !== 401 && inicial) {
        mensagens = [];
        renderMensagens(true);
        nota("Não consegui carregar a conversa: " + e.message, true);
      }
      return;
    }
    if (sid !== conversaAtual) return;
    let lista = Array.isArray(j.data) ? j.data.slice() : [];
    if (otimista) {
      const achou = lista.some((m) => m.papel === "usuario" && String(m.texto || "").includes(otimista.texto));
      if (achou) otimista = null;
      else lista = lista.concat([{ id: otimista.id, papel: "usuario", texto: otimista.texto, criadoEm: otimista.criadoEm, anexos: [], local: true }]);
    }
    mensagens = lista;
    const antes = executando;
    const aindaEnviando = !!otimista && enviando;
    executando = aindaEnviando ? true : !!j.executando;
    const c = conversas.find((x) => x.id === sid);
    if (c) c.executando = executando;
    if (executando) agendarPoll();
    else if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
    renderMensagens(!!inicial);
    if (antes !== executando || inicial) { renderConversas(); syncOrb(); syncComposer(); }
    else syncOrb();
  }

  function renderMensagens(forcarFim) {
    const cont = messagesEl;
    const perto = cont.scrollHeight - cont.scrollTop - cont.clientHeight < 100;
    cont.replaceChildren();
    if (!mensagens.length) {
      if (executando) cont.append(renderDigitando());
      else cont.append(estadoVazio());
      return;
    }
    for (const m of mensagens) {
      const row = m.papel === "usuario" ? renderUsuario(m) : renderAssistente(m);
      if (row) cont.append(row);
    }
    if (executando) cont.append(renderDigitando());
    const ultima = mensagens[mensagens.length - 1];
    const deveRolar = !!forcarFim || perto || !!(ultima && (ultima.papel === "usuario" || ultima.local));
    if (deveRolar) requestAnimationFrame(() => { try { cont.scrollTop = cont.scrollHeight; } catch {} });
  }

  function estadoVazio() {
    const wrap = h("div", "empty");
    wrap.append(h("div", "empty-orb"));
    wrap.append(h("h1", "", "Oi, eu sou o Orbe"));
    wrap.append(h("p", "", "Pergunte o que quiser: eu penso aqui na âncora do Servidor, olho a malha e guardo o histórico das conversas. A voz fica muda — toque em ▶ para ouvir uma resposta."));
    const sug = h("div", "suggests");
    for (const s of ["Quais PCs estão online na malha?", "Me explique o que é o SploitForge", "Quais projetos existem na malha?"]) {
      const b = h("button", "suggest", s);
      b.type = "button";
      b.onclick = () => enviarTexto(s);
      sug.append(b);
    }
    wrap.append(sug);
    return wrap;
  }

  function renderUsuario(m) {
    const row = h("div", "row usuario");
    const b = h("div", "bubble");
    const visivel = textoVisivelUsuario(m.texto).trim();
    if (visivel) {
      const d = h("div", "md");
      d.innerHTML = mdToHtml(visivel);
      b.append(d);
    }
    const anexos = renderAnexos(m.anexos);
    if (anexos) b.append(anexos);
    row.append(b);
    return row;
  }

  function renderAssistente(m) {
    const row = h("div", "row assistente");
    const blocos = Array.isArray(m.blocos) && m.blocos.length ? m.blocos : (m.texto ? [{ tipo: "texto", texto: m.texto }] : []);
    const temTexto = !!(m.texto && String(m.texto).trim());
    const temErro = !!m.erro;
    const temPassos = blocos.some((x) => x && x.tipo === "ferramenta");
    const b = h("div", "bubble" + (temErro && !temTexto && !temPassos ? " erro" : ""));
    let temConteudo = false;
    let passos = [];
    const despejarPassos = () => {
      if (!passos.length) return;
      const wrap = h("div", "steps");
      for (const s of passos) wrap.append(renderPasso(s));
      b.append(wrap);
      passos = [];
    };
    for (const bl of blocos) {
      if (!bl) continue;
      if (bl.tipo === "texto") {
        const t = String(bl.texto || "").trim();
        if (!t) continue;
        despejarPassos();
        const d = h("div", "md");
        d.innerHTML = mdToHtml(t);
        b.append(d);
        temConteudo = true;
      } else if (bl.tipo === "ferramenta") {
        passos.push(bl);
        temConteudo = true;
      }
    }
    despejarPassos();
    if (temErro) {
      const e = h("div", "step-err", "⚠ " + m.erro);
      e.style.marginTop = temConteudo ? "6px" : "0";
      b.append(e);
      temConteudo = true;
    }
    const anexos = renderAnexos(m.anexos);
    if (anexos) {
      if (temConteudo) anexos.style.marginTop = "8px";
      b.append(anexos);
      temConteudo = true;
    }
    if (!temConteudo) return null;
    row.append(b);
    if (temTexto) {
      const acts = h("div", "bubble-actions");
      const play = h("button", "act");
      play.type = "button";
      play.dataset.play = "1";
      play._msg = m;
      play.innerHTML = ICONS.play;
      sincronizarBotaoPlay(play, m);
      play.onclick = () => { toggleFala(m); };
      const copy = h("button", "act");
      copy.type = "button";
      copy.title = "Copiar texto";
      copy.setAttribute("aria-label", "Copiar resposta");
      copy.innerHTML = ICONS.copy;
      copy.onclick = async () => {
        try {
          await navigator.clipboard.writeText(m.texto || "");
          copy.innerHTML = ICONS.check;
          setTimeout(() => { copy.innerHTML = ICONS.copy; }, 1500);
          nota("Resposta copiada.");
        } catch { nota("Não consegui copiar neste navegador.", true); }
      };
      acts.append(play, copy);
      if (m.criadoEm) acts.append(h("span", "meta-time", horaCurta(m.criadoEm)));
      row.append(acts);
    }
    return row;
  }

  function chipAnexo(a) {
    const nome = (a && (a.nome || a.descricao)) || "anexo";
    const uri = a && a.uri ? String(a.uri) : "";
    const link = /^(https?:|data:)/i.test(uri);
    const el = h(link ? "a" : "span", "att");
    if (link) { el.href = uri; el.target = "_blank"; el.rel = "noopener noreferrer"; }
    el.append(h("span", "", "📎 " + nome));
    return el;
  }

  function mediaUrl(a) {
    return "/api/media/" + encodeURIComponent(a.arquivo) + "?token=" + encodeURIComponent(TOKEN);
  }

  function renderAnexos(lista) {
    const arr = Array.isArray(lista) ? lista.filter(Boolean) : [];
    if (!arr.length) return null;
    const wrap = h("div", "att-wrap");
    const imgs = arr.filter((a) => (a.imagem || String(a.mime || "").startsWith("image/")) && (a.arquivo || /^data:image\//i.test(a.uri || "") || /^https?:/i.test(a.uri || "")));
    const outros = arr.filter((a) => !imgs.includes(a));
    if (imgs.length) {
      const grid = h("div", "att-imgs");
      for (const a of imgs) {
        const src = a.arquivo ? mediaUrl(a) : (a.uri || "");
        if (!src) continue;
        const link = document.createElement("a");
        link.className = "att-img";
        link.href = src;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.title = a.nome || "abrir imagem";
        const img = document.createElement("img");
        img.src = src;
        img.alt = a.nome || "imagem";
        img.loading = "lazy";
        img.decoding = "async";
        link.append(img);
        grid.append(link);
      }
      if (grid.childNodes.length) wrap.append(grid);
    }
    if (outros.length) {
      const al = h("div", "att-list");
      for (const a of outros) al.append(chipAnexo(a));
      wrap.append(al);
    }
    return wrap.childNodes.length ? wrap : null;
  }

  function renderPasso(s) {
    const id = String(s.id || ((s.nome || "tool") + ":" + (JSON.stringify(s.entrada || "").slice(0, 80))));
    const det = h("details", "step");
    if (stepsAbertos.has(id)) det.open = true;
    det.addEventListener("toggle", () => {
      if (det.open) stepsAbertos.add(id); else stepsAbertos.delete(id);
    });
    const est = String(s.estado || "");
    const stCls = est === "completed" ? " completed" : est === "error" ? " error"
      : (est === "running" || est === "streaming" || est === "pending" || est === "") ? " running" : "";
    const sum = h("summary");
    sum.append(h("span", "step-dot" + stCls));
    sum.append(h("span", "step-label", rotuloFerramenta(s.nome)));
    const dur = formatDur(Number(s.duracaoMs));
    if (dur) sum.append(h("span", "step-time", dur));
    const chev = h("span", "step-chev");
    chev.innerHTML = ICONS.chevron;
    sum.append(chev);
    det.append(sum);
    const body = h("div", "step-body");
    body.append(h("div", "step-k", "ferramenta · " + (s.nome || "?")));
    if (s.entrada != null && !(typeof s.entrada === "object" && !Array.isArray(s.entrada) && !Object.keys(s.entrada).length)) {
      body.append(h("div", "step-k", "entrada"));
      let entradaTxt = "";
      try { entradaTxt = JSON.stringify(s.entrada, null, 2); } catch { entradaTxt = String(s.entrada); }
      body.append(h("pre", "step-pre", truncar(entradaTxt, 2200)));
    }
    if (s.erro) body.append(h("p", "step-err", "⚠ " + s.erro));
    if (s.saida) {
      body.append(h("div", "step-k", "saída"));
      body.append(h("pre", "step-pre", truncar(s.saida, 5000)));
    } else if (stCls === " running") {
      body.append(h("div", "step-k", "executando…"));
    }
    if (Array.isArray(s.arquivos) && s.arquivos.length) {
      for (const a of s.arquivos) body.append(chipAnexo(a));
    }
    det.append(body);
    return det;
  }

  function renderDigitando() {
    const row = h("div", "row assistente typing-row");
    const b = h("div", "bubble");
    const tp = h("span", "typing");
    tp.setAttribute("aria-label", "pensando");
    tp.append(h("i"), h("i"), h("i"));
    b.append(tp);
    row.append(b);
    return row;
  }

  // ================================================================ TTS (voz sob demanda — mudo por padrão)
  function limparParaFala(texto) {
    let s = String(texto || "");
    s = s.replace(/```[\s\S]*?```/g, " bloco de código ");
    s = s.replace(/`([^`]*)`/g, "$1");
    s = s.replace(/!\[[^\]]*\]\([^)]*\)/g, " ");
    s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
    s = s.replace(/https?:\/\/\S+/g, " link ");
    s = s.replace(/^#{1,6}\s+/gm, "");
    s = s.replace(/^\s*[-*+]\s+/gm, "");
    s = s.replace(/^\s*\d+[.)]\s+/gm, "");
    s = s.replace(/[*_~>#|]+/g, " ");
    s = s.replace(/\s+/g, " ").trim();
    if (s.length > 1150) {
      const corte = s.slice(0, 1150);
      const fim = Math.max(corte.lastIndexOf(". "), corte.lastIndexOf("! "), corte.lastIndexOf("? "), corte.lastIndexOf("; "));
      s = (fim > 500 ? corte.slice(0, fim + 1) : corte) + "…";
    }
    return s;
  }

  function sincronizarBotaoPlay(btn, m) {
    const playing = !!(audioAtivo && m && audioTexto === m.texto);
    btn.classList.toggle("playing", playing);
    btn.innerHTML = playing ? ICONS.square : ICONS.play;
    btn.title = playing ? "Parar leitura" : "Ouvir resposta";
    btn.setAttribute("aria-label", playing ? "Parar leitura" : "Ouvir esta resposta em voz alta");
  }
  function atualizarBotoesPlay() {
    for (const btn of messagesEl.querySelectorAll("button[data-play]")) {
      if (btn._msg) sincronizarBotaoPlay(btn, btn._msg);
    }
  }
  function pararFala() {
    audioAtivo = false;
    audioTexto = "";
    try { player.pause(); player.removeAttribute("src"); player.load(); } catch {}
    atualizarBotoesPlay();
    syncOrb();
    syncComposer();
  }
  function toggleFala(m) {
    if (!m || !m.texto) return;
    if (audioAtivo && audioTexto === m.texto) { pararFala(); return; }
    pararFala();
    const fala = limparParaFala(m.texto);
    if (!fala) { nota("Nada para falar neste balão."); return; }
    audioTexto = m.texto;
    audioAtivo = true;
    try { player.src = "/api/tts?token=" + encodeURIComponent(TOKEN) + "&text=" + encodeURIComponent(fala); } catch {}
    let p = null;
    try { p = player.play(); } catch {}
    if (p && p.catch) p.catch(() => {
      if (!audioAtivo || audioTexto !== m.texto) return;
      pararFala();
      nota("Não consegui tocar a voz agora (TTS indisponível?).", true);
    });
    atualizarBotoesPlay();
    syncOrb();
    syncComposer();
  }
  player.addEventListener("ended", () => { if (audioAtivo) pararFala(); });
  player.addEventListener("error", () => {
    if (!audioAtivo) return;
    pararFala();
    nota("A voz do Orbe não respondeu (TTS indisponível?).", true);
  });

  // ================================================================ microfone (ditado)
  function pararEscuta(cancelar) {
    const r = rec;
    rec = null;
    if (r) {
      try { r.onend = null; r.onerror = null; r.onresult = null; r.onstart = null; if (cancelar) r.abort(); else r.stop(); } catch {}
    }
    if (ouvindo || cancelar) {
      ouvindo = false;
      micButton.classList.remove("listening");
      if (cancelar) { inputEl.value = baseEscuta.replace(/\s+$/, ""); ajustarAlturaInput(); }
      syncOrb();
      syncComposer();
    }
  }

  function iniciarEscuta() {
    if (!SR) { nota("Ditado por voz indisponível neste navegador — use o teclado do celular.", true); return; }
    if (ouvindo) { pararEscuta(false); return; }
    pararFala();
    try {
      const r = new SR();
      rec = r;
      baseEscuta = inputEl.value.trim() ? inputEl.value.trim() + " " : "";
      textoFinalEscuta = "";
      textoInterimEscuta = "";
      r.lang = "pt-BR";
      r.continuous = false;
      r.interimResults = true;
      r.maxAlternatives = 1;
      r.onstart = () => {
        if (rec !== r) return;
        ouvindo = true;
        micButton.classList.add("listening");
        nota("Ouvindo… toque no microfone de novo para parar.");
        syncOrb();
        syncComposer();
      };
      r.onresult = (ev) => {
        if (rec !== r) return;
        let fin = "", itm = "";
        for (let i = ev.resultIndex; i < ev.results.length; i++) {
          const res = ev.results[i];
          const t = (res && res[0] && res[0].transcript) || "";
          if (res && res.isFinal) fin += t; else itm += t;
        }
        if (fin) textoFinalEscuta = (textoFinalEscuta + " " + fin).trim();
        textoInterimEscuta = itm.trim();
        const juntos = [textoFinalEscuta, textoInterimEscuta].filter(Boolean).join(" ");
        inputEl.value = (baseEscuta + juntos).replace(/\s+/g, " ").trimStart();
        ajustarAlturaInput();
        syncComposer();
      };
      r.onerror = (ev) => {
        if (rec !== r) return;
        const er = (ev && ev.error) || "";
        if (er === "no-speech") nota("Não ouvi nada — toque no microfone e fale de novo.", true);
        else if (er === "not-allowed" || er === "service-not-allowed") nota("Microfone sem permissão neste navegador. Use o ditado do teclado.", true);
        else if (er === "aborted") { /* silencioso */ }
        else nota("Ditado indisponível agora (" + er + ").", true);
      };
      r.onend = () => {
        if (rec !== r) return;
        rec = null;
        ouvindo = false;
        micButton.classList.remove("listening");
        const final = textoFinalEscuta.trim();
        const texto = (baseEscuta + (final || textoInterimEscuta)).replace(/\s+/g, " ").trim();
        if (final && texto) {
          inputEl.value = "";
          ajustarAlturaInput();
          syncOrb();
          syncComposer();
          nota("");
          enviarTexto(texto);
        } else {
          inputEl.value = baseEscuta.replace(/\s+$/, "");
          ajustarAlturaInput();
          syncOrb();
          syncComposer();
        }
      };
      inputEl.value = baseEscuta.trimStart();
      ajustarAlturaInput();
      r.start();
    } catch (e) {
      rec = null;
      ouvindo = false;
      micButton.classList.remove("listening");
      nota("Não consegui iniciar o microfone: " + (e.message || e), true);
      syncOrb();
      syncComposer();
    }
  }

  // ================================================================ composer
  function ajustarAlturaInput() {
    try {
      inputEl.style.height = "auto";
      inputEl.style.height = Math.min(inputEl.scrollHeight || 24, 132) + "px";
    } catch {}
  }
  function syncComposer() {
    const rodando = !!(executando && conversaAtual);
    stopButton.hidden = !rodando;
    micButton.classList.toggle("listening", ouvindo);
    micButton.setAttribute("aria-label", ouvindo ? "Parar de ouvir" : "Falar (ditado por voz)");
    sendButton.disabled = !inputEl.value.trim();
  }
  function enviarDoInput() {
    const texto = inputEl.value.trim();
    if (!texto) return;
    if (ouvindo) pararEscuta(true);
    inputEl.value = "";
    ajustarAlturaInput();
    syncComposer();
    enviarTexto(texto);
  }

  // ================================================================ chips de contexto
  function lerMapaChips() {
    try {
      const j = JSON.parse(localStorage.getItem("orbe_ctx_v1") || "{}");
      return j && typeof j === "object" ? j : {};
    } catch { return {}; }
  }
  function salvarChips() {
    const mapa = lerMapaChips();
    const chave = conversaAtual || "__novo";
    if (chips.length) mapa[chave] = chips; else delete mapa[chave];
    try { localStorage.setItem("orbe_ctx_v1", JSON.stringify(mapa)); } catch {}
  }
  function carregarChips(sid) {
    const mapa = lerMapaChips();
    const arr = mapa[sid || "__novo"];
    chips = Array.isArray(arr) ? arr.filter((c) => c && c.chave && c.nome) : [];
    renderChips();
    renderMalha();
  }
  function renderChips() {
    chipsEl.replaceChildren();
    chipsEl.hidden = !chips.length;
    for (const c of chips) {
      const chip = h("span", "chip");
      chip.append(h("span", "chip-kind", c.tipo === "pc" ? "PC" : "PROJ"));
      chip.append(h("span", "chip-nome", c.nome));
      chip.title = c.detalhe || c.nome;
      const x = h("button", "chip-x", "×");
      x.type = "button";
      x.setAttribute("aria-label", "Remover contexto " + c.nome);
      x.onclick = () => {
        chips = chips.filter((k) => k.chave !== c.chave);
        salvarChips(); renderChips(); renderMalha();
      };
      chip.append(x);
      chipsEl.append(chip);
    }
  }
  function alternarChip(chip) {
    const i = chips.findIndex((c) => c.chave === chip.chave);
    if (i >= 0) chips.splice(i, 1);
    else {
      if (chips.length >= 8) { nota("Máximo de 8 contextos por conversa.", true); return; }
      chips.push(chip);
      nota((chip.tipo === "pc" ? "PC " : "Projeto ") + chip.nome + " adicionado ao contexto desta conversa.");
    }
    salvarChips();
    renderChips();
    renderMalha();
  }
  function contextoParaEnvio() {
    return chips.map((c) => (c.tipo === "pc" ? "PC " : "projeto ") + c.nome + (c.detalhe ? " (" + c.detalhe + ")" : ""));
  }

  // ================================================================ enviar
  async function enviarTexto(textoOriginal) {
    const texto = String(textoOriginal || "").trim();
    if (!texto || enviando) return;
    if (!TOKEN || loginOpen) return;
    if (ouvindo) pararEscuta(true);
    pararFala();
    enviando = true;
    syncComposer();
    try {
      if (!conversaAtual) {
        const jc = await api("POST", "/api/conversas", { titulo: "Nova conversa" });
        const c = jc.data;
        if (!c || !c.id) throw new Error("a âncora não devolveu a conversa");
        conversaAtual = c.id;
        mensagens = [];
        otimista = null;
        executando = false;
        const mapa = lerMapaChips();
        if (mapa.__novo) {
          if (chips.length) mapa[conversaAtual] = chips;
          delete mapa.__novo;
          try { localStorage.setItem("orbe_ctx_v1", JSON.stringify(mapa)); } catch {}
        }
        try { localStorage.setItem("orbe_conv", conversaAtual); } catch {}
        conversas = [{ ...c, executando: true }, ...conversas.filter((x) => x.id !== c.id)];
        renderConversas();
        renderHeader();
      }
      const sid = conversaAtual;
      if (!sid) throw new Error("nenhuma conversa aberta");
      const contexto = contextoParaEnvio();
      otimista = { id: "local-" + Date.now(), texto, criadoEm: Date.now() };
      mensagens = mensagens.filter((m) => !String(m.id || "").startsWith("local-")).concat([{
        id: otimista.id, papel: "usuario", texto, criadoEm: otimista.criadoEm, anexos: [], local: true,
      }]);
      executando = true;
      const c = conversas.find((x) => x.id === sid);
      if (c) c.executando = true;
      renderMensagens(false);
      renderConversas();
      renderHeader();
      syncOrb();
      syncComposer();
      nota("");
      try {
        await api("POST", "/api/conversas/" + sid + "/mensagens", { texto, contexto });
        agendarPoll();
        agendarRefresh(400);
      } catch (e) {
        if (e.status === 401) return;
        if (otimista && otimista.texto === texto) otimista = null;
        mensagens = mensagens.filter((m) => !String(m.id || "").startsWith("local-"));
        executando = false;
        const c2 = conversas.find((x) => x.id === sid);
        if (c2) c2.executando = false;
        if (!inputEl.value.trim()) { inputEl.value = texto; ajustarAlturaInput(); }
        renderMensagens(false);
        renderConversas();
        syncOrb();
        syncComposer();
        nota("Não consegui enviar: " + e.message, true);
      }
    } catch (e) {
      if (e.status !== 401) {
        nota("Não consegui abrir a conversa: " + e.message, true);
        if (!inputEl.value.trim()) { inputEl.value = texto; ajustarAlturaInput(); }
      }
    } finally {
      enviando = false;
      syncComposer();
    }
  }

  async function pararResposta() {
    const sid = conversaAtual;
    if (!sid) return;
    try {
      await api("POST", "/api/conversas/" + sid + "/parar");
      agendarRefresh(150);
      nota("Parando…");
    } catch (e) {
      if (e.status !== 401) nota("Não consegui parar: " + e.message, true);
    }
  }

  // ================================================================ eventos (SSE)
  function desconectarEventos() {
    sseOk = false;
    if (sseTimer) { clearTimeout(sseTimer); sseTimer = null; }
    if (es) { try { es.close(); } catch {} es = null; }
  }

  function conectarEventos() {
    desconectarEventos();
    if (!TOKEN || loginOpen) return;
    if (typeof EventSource === "undefined") return;
    try {
      es = new EventSource("/api/eventos?token=" + encodeURIComponent(TOKEN));
    } catch { es = null; return; }
    es.onopen = () => { sseOk = true; };
    es.onmessage = (ev) => {
      let e = null;
      try { e = JSON.parse(ev.data); } catch { return; }
      tratarEvento(e);
    };
    es.onerror = () => {
      sseOk = false;
      if (es && es.readyState === 2) {
        if (sseTimer) clearTimeout(sseTimer);
        sseTimer = setTimeout(() => { sseTimer = null; conectarEventos(); }, 3500);
      }
    };
  }

  function tratarEvento(e) {
    if (!e || !e.tipo) return;
    switch (e.tipo) {
      case "estado":
        if (e.conversa === conversaAtual && e.estado === "executando") {
          if (!executando) {
            executando = true;
            const c = conversas.find((x) => x.id === conversaAtual);
            if (c) c.executando = true;
            renderConversas();
            syncOrb();
            syncComposer();
          }
          agendarRefresh(140);
          agendarPoll();
        }
        break;
      case "delta":
      case "atualizar":
        if (e.conversa === conversaAtual) {
          if (!executando) {
            executando = true;
            syncOrb();
            syncComposer();
          }
          agendarRefresh(240);
          agendarPoll();
        }
        break;
      case "fim":
        if (e.conversa === conversaAtual) {
          executando = false;
          const c = conversas.find((x) => x.id === conversaAtual);
          if (c) c.executando = false;
          renderConversas();
          syncOrb();
          syncComposer();
          agendarRefresh(130);
        }
        break;
      case "renomeada": {
        const c = conversas.find((x) => x.id === e.conversa);
        if (c && e.titulo) {
          c.titulo = e.titulo;
          renderConversas();
          if (e.conversa === conversaAtual) renderHeader();
        }
        break;
      }
      case "lista":
        agendarLista(350);
        break;
      case "apagada":
        if (e.conversa === conversaAtual) agendarLista(120);
        break;
    }
  }

  // ================================================================ estado da âncora
  function aplicarEstado(j) {
    if (!j) return;
    const ok = !!j.opencode;
    footDot.className = "dot " + (ok ? "on" : "err");
    const partes = ["Orbe", "opencode " + (ok ? "ok" : "fora")];
    if (!j.mcp) partes.push("MCP off");
    if (!j.eventos) partes.push("eventos reconectando");
    footText.textContent = partes.join(" · ");
  }
  async function atualizarEstado() {
    if (!TOKEN || loginOpen) return;
    try { aplicarEstado(await api("GET", "/api/estado")); } catch {}
  }

  // ================================================================ malha (PCs e projetos, só leitura)
  function nomeLocal() {
    const self = malha.dispositivos.find((d) => d.self);
    return (self && self.nome) || "Servidor";
  }
  function rotuloMaquina(m) {
    if (!m || m === "local") return nomeLocal();
    const d = malha.dispositivos.find((x) => x.nome === m || x.endereco === m);
    return (d && d.nome) || String(m).split(".")[0] || String(m);
  }

  async function carregarMalha() {
    if (!TOKEN || loginOpen || malhaBusy) return;
    malhaBusy = true;
    try {
      const j = await api("GET", "/api/malha");
      malha = {
        dispositivos: Array.isArray(j.dispositivos) ? j.dispositivos : [],
        projetos: Array.isArray(j.projetos) ? j.projetos : [],
        erro: j.erro || null,
      };
      malhaOk = !j.erro || (malha.dispositivos.length + malha.projetos.length > 0);
    } catch (e) {
      if (e.status === 401) { malhaBusy = false; return; }
      malhaOk = false;
    } finally {
      malhaBusy = false;
    }
    renderMalha();
  }

  function renderMalha() {
    const devs = malha.dispositivos || [];
    const projs = malha.projetos || [];
    const online = devs.filter((d) => d.online === true);
    meshDot.className = "dot " + (malhaOk ? "on" : "err");
    pcCount.textContent = devs.length ? online.length + "/" + devs.length : "";
    if (!malhaOk) meshStateText.textContent = "sem conexão com a malha";
    else if (!devs.length) meshStateText.textContent = "nenhum PC na malha ainda";
    else meshStateText.textContent = online.length + " de " + devs.length + (devs.length === 1 ? " PC online" : " PCs online");
    renderPcList(devs, online);
    renderProjList(projs);
  }

  function renderPcList(devs, online) {
    pcList.replaceChildren();
    if (!devs.length) {
      pcList.append(h("div", "pc-empty", malhaOk ? "nenhum PC conhecido ainda" : "não consegui falar com a malha"));
      return;
    }
    const byName = (a, b) => String(a.nome || "").localeCompare(String(b.nome || ""), "pt-BR", { sensitivity: "base" });
    const on = online.slice().sort((a, b) => (Number(!!b.self) - Number(!!a.self)) || byName(a, b));
    const off = devs.filter((d) => d.online !== true).sort(byName);
    const grupo = (titulo, itens, ehOnline) => {
      if (!itens.length) return;
      const g = h("div", "side-group");
      g.append(h("span", "", titulo), h("b", "", String(itens.length)));
      pcList.append(g);
      for (const d of itens) {
        const chave = "pc:" + d.nome;
        const ativo = chips.some((c) => c.chave === chave);
        const meta = [];
        if (d.self) meta.push("este PC");
        if (d.pilot) meta.push("piloto"); else if (d.relay) meta.push("bot relay");
        if (ehOnline && Number.isFinite(d.ms) && !d.self) meta.push(Math.round(d.ms) + " ms");
        const detalhe = [ehOnline ? "online" : "offline", ...meta].join(", ");
        const b = h("button", "pc-item" + (ehOnline ? "" : " off") + (ativo ? " in-ctx" : ""));
        b.type = "button";
        b.title = ativo ? "Remover do contexto" : "Adicionar ao contexto da conversa";
        const dot = h("span", "pc-dot" + (ehOnline ? " on" : ""));
        const tx = h("span", "pc-text");
        tx.append(h("b", "pc-name", d.nome || "PC"));
        if (meta.length) tx.append(h("small", "pc-meta", meta.join(" · ")));
        const add = h("span", "add-ic");
        add.innerHTML = ativo ? ICONS.check : ICONS.plus;
        b.append(dot, tx, add);
        b.onclick = () => {
          alternarChip({ tipo: "pc", nome: d.nome || "PC", detalhe, chave });
          fecharSidebar();
        };
        pcList.append(b);
      }
    };
    grupo("Online", on, true);
    grupo("Offline", off, false);
  }

  function agruparProjetos(projs) {
    const mapa = new Map();
    for (const p of projs) {
      if (!p || !p.nome) continue;
      let g = mapa.get(p.nome);
      if (!g) { g = { nome: p.nome, entradas: [] }; mapa.set(p.nome, g); }
      g.entradas.push(p);
    }
    const temEspelho = (g) => (g.entradas.some((e) => e.git || e.commit) ? 1 : 0);
    return [...mapa.values()].sort((a, b) => (temEspelho(b) - temEspelho(a)) || a.nome.localeCompare(b.nome, "pt-BR", { sensitivity: "base" }));
  }

  function renderProjList(projs) {
    projList.replaceChildren();
    const grupos = agruparProjetos(projs);
    projCount.textContent = grupos.length ? String(grupos.length) : "";
    if (!grupos.length) {
      projList.append(h("div", "pc-empty", malhaOk ? "nenhum projeto na malha" : "não consegui falar com a malha"));
      return;
    }
    for (const g of grupos) {
      const maquinas = [];
      for (const e of g.entradas) {
        const rot = rotuloMaquina(e.maquina);
        if (maquinas.some((m) => m.rot === rot)) continue;
        const partes = [rot];
        if (e.branch) partes.push(e.branch + (e.commit ? " @ " + String(e.commit).slice(0, 7) : ""));
        maquinas.push({ rot, texto: partes.join(" ") });
      }
      const detalhe = maquinas.map((m) => m.texto).join(", ");
      const chave = "proj:" + g.nome;
      const ativo = chips.some((c) => c.chave === chave);
      const b = h("button", "proj-item" + (ativo ? " in-ctx" : ""));
      b.type = "button";
      b.title = ativo ? "Remover do contexto" : "Adicionar projeto ao contexto da conversa";
      const ic = h("span", "proj-ic");
      ic.innerHTML = ICONS.folder;
      const tx = h("span", "pc-text");
      tx.append(h("b", "pc-name", g.nome));
      tx.append(h("small", "pc-meta", detalhe || "—"));
      const add = h("span", "add-ic");
      add.innerHTML = ativo ? ICONS.check : ICONS.plus;
      b.append(ic, tx, add);
      b.onclick = () => {
        alternarChip({ tipo: "projeto", nome: g.nome, detalhe, chave });
        fecharSidebar();
      };
      projList.append(b);
    }
  }

  // ================================================================ iniciar app
  function iniciarApp(estado) {
    loginOpen = false;
    aplicarEstado(estado || {});
    if (!conversaAtual) carregarChips(null);
    renderHeader();
    renderMalha();
    conectarEventos();
    carregarConversas();
    carregarMalha();
    clearInterval(malhaTimer);
    malhaTimer = setInterval(() => { if (!document.hidden && !loginOpen) carregarMalha(); }, 20000);
    clearInterval(estadoTimer);
    estadoTimer = setInterval(() => { if (!document.hidden && !loginOpen) atualizarEstado(); }, 15000);
    syncOrb();
    syncComposer();
  }

  // ================================================================ listeners
  menuButton.addEventListener("click", abrirSidebar);
  sideClose.addEventListener("click", fecharSidebar);
  sideScrim.addEventListener("click", fecharSidebar);
  newChatBtn.addEventListener("click", novaConversa);
  newChatTop.addEventListener("click", novaConversa);
  micButton.addEventListener("click", () => { if (ouvindo) pararEscuta(false); else iniciarEscuta(); });
  stopButton.addEventListener("click", pararResposta);
  composerEl.addEventListener("submit", (ev) => { ev.preventDefault(); enviarDoInput(); });
  inputEl.addEventListener("input", () => { ajustarAlturaInput(); syncComposer(); });
  inputEl.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) { ev.preventDefault(); enviarDoInput(); }
  });
  if (!SR) micButton.hidden = true;

  document.addEventListener("visibilitychange", () => {
    if (document.hidden || loginOpen || !TOKEN) return;
    atualizarEstado();
    carregarMalha();
    if (!sseOk) conectarEventos();
    if (conversaAtual) carregarMensagens(conversaAtual);
  });

  window.addEventListener("online", () => {
    if (loginOpen || !TOKEN) return;
    conectarEventos();
    atualizarEstado();
  });

  // ================================================================ boot
  function iniciar() {
    const mm = location.hash.match(/[#&]t=([^&]+)/);
    if (mm) {
      try {
        salvarToken(decodeURIComponent(mm[1]));
        history.replaceState(null, "", location.pathname + location.search);
      } catch {}
    } else {
      let t = "";
      try { t = localStorage.forge_token || ""; } catch {}
      if (!t) t = lerCookie(TOKEN_COOKIE);
      if (t) salvarToken(t);
    }
    if ("serviceWorker" in navigator) {
      try {
        navigator.serviceWorker.register("/sw.js").catch(() => {});
      } catch {}
    }
    syncOrb();
    syncComposer();
    if (TOKEN) bom();
    else mostrarLogin("");
  }
  iniciar();
})();
