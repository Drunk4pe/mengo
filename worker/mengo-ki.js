/*
  Mengo KI-Helfer – Cloudflare Worker
  ------------------------------------
  Hält deinen Anthropic-API-Schlüssel sicher und lässt Claude für die App arbeiten:
  - Rezepte aus Text, Screenshot oder Link in saubere Zutaten + Zubereitung umwandeln
  - Lager-Fotos: erkennt sichtbare Lebensmittel und schlägt sie als Vorrat vor

  Version 2: zusätzlich Live-Räume (Durable Objects) für gemeinsames Planen.
  Wird automatisch per GitHub-Action aus dem Repo deployt (siehe wrangler.toml).
  Einmalig in Cloudflare gesetzt bleibt:
  - Secret ANTHROPIC_API_KEY (Schlüssel von console.anthropic.com)
  Optional: AI_DAY_LIMIT (Standard 400 KI-Aufrufe/Tag), AI_IP_LIMIT (60 pro Gerät/Tag)

  Kosten: Claude Haiku, ein Bruchteil eines Cents pro Rezept/Foto.
*/

const DEFAULT_ALLOW = [
  "https://drunk4pe.github.io",
  "http://localhost:8780",
  "http://localhost:8000",
  "http://localhost:8765"
];
const MODEL = "claude-haiku-5-5"; // bei Bedarf hier ein anderes Modell eintragen

function cors(origin, allow) {
  const ok = allow.includes(origin);
  return {
    "Access-Control-Allow-Origin": ok ? origin : allow[0],
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400"
  };
}

function json(data, status, headers) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: Object.assign({ "Content-Type": "application/json" }, headers || {})
  });
}

// Erste { … } oder [ … ] aus Claudes Antwort herausziehen (falls Fließtext drumherum)
function extractJson(txt) {
  if (!txt) return null;
  try { return JSON.parse(txt); } catch (e) {}
  const m = txt.match(/[\{\[][\s\S]*[\}\]]/);
  if (m) { try { return JSON.parse(m[0]); } catch (e) {} }
  return null;
}

async function askClaude(env, system, content, maxTokens) {
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json"
    },
    body: JSON.stringify({
      model: env.MODEL || MODEL,
      max_tokens: maxTokens || 1200,
      system: system,
      messages: [{ role: "user", content: content }]
    })
  });
  if (!r.ok) {
    const t = await r.text();
    throw new Error("Anthropic " + r.status + ": " + t.slice(0, 300));
  }
  const data = await r.json();
  return (data.content && data.content[0] && data.content[0].text) || "";
}

// Bild-Data-URL in Anthropic-Bildblock umwandeln
function imageBlock(dataUrl) {
  const m = String(dataUrl || "").match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
  if (!m) return null;
  return { type: "image", source: { type: "base64", media_type: m[1], data: m[2] } };
}

const RECIPE_SYS =
  "Du liest Kochrezepte und gibst NUR gültiges JSON zurück, ohne Erklärtext. " +
  "Schema: {\"name\": string, \"portions\": number|null, \"ingredients\": string[], \"steps\": string[]}. " +
  "ingredients: je eine Zutat als 'Menge Einheit Name' auf Deutsch (z. B. '500 g Mehl', '2 Zwiebeln', '1 Prise Salz'). " +
  "Keine Nährwerte, keine Werbung, keine Überschriften als Zutat. 'gehäuft'/'gestrichen' weglassen. " +
  "Eigelb und Eiweiß zu 'Eier' zusammenfassen (Anzahl der ganzen Eier). " +
  "steps: die Zubereitungsschritte als kurze Sätze. Fehlt etwas, nimm null bzw. leere Liste.";

const PANTRY_SYS =
  "Du erkennst Lebensmittel-Vorräte auf einem Foto (z. B. in einer Kiste, im Regal, auf dem Tisch) " +
  "und gibst NUR gültiges JSON zurück, ohne Erklärtext. " +
  "Schema: {\"items\": [{\"name\": string, \"amount\": number|null, \"unit\": string|null}]}. " +
  "name: kurzer, allgemeiner deutscher Name (z. B. 'Nudeln', 'Tomaten', 'Milch') – kein Markenname. " +
  "amount/unit nur wenn klar erkennbar (z. B. aus der Packung), sonst null. " +
  "Nur eindeutig erkennbare Lebensmittel aufnehmen, im Zweifel weglassen.";

async function handleRecipe(env, body) {
  let content;
  if (body.image) {
    const img = imageBlock(body.image);
    if (!img) return json({ error: "bad_image" }, 400);
    content = [img, { type: "text", text: "Lies das Rezept aus diesem Bild und gib das JSON zurück." }];
  } else if (body.url) {
    // Seite serverseitig holen (kein CORS-Problem), Text an Claude
    let pageText = "";
    try {
      const resp = await fetch(body.url, { headers: { "User-Agent": "Mozilla/5.0 MengoBot" }, cf: { cacheTtl: 300 } });
      const html = await resp.text();
      pageText = html
        .replace(/<script[\s\S]*?<\/script>/gi, " ")
        .replace(/<style[\s\S]*?<\/style>/gi, " ")
        .replace(/<\/(li|p|div|h\d|tr|br)>/gi, "\n")
        .replace(/<[^>]+>/g, " ")
        .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&")
        .replace(/[ \t]+/g, " ").replace(/\n{2,}/g, "\n").slice(0, 12000);
    } catch (e) {
      return json({ error: "fetch_failed" }, 502);
    }
    content = "Hier ist der Text einer Rezept-Webseite. Zieh das Rezept heraus und gib das JSON zurück:\n\n" + pageText;
  } else if (body.text) {
    content = "Hier ist ein Rezepttext. Mach sauberes JSON daraus:\n\n" + String(body.text).slice(0, 8000);
  } else {
    return json({ error: "no_input" }, 400);
  }
  const txt = await askClaude(env, RECIPE_SYS, content, 1400);
  const out = extractJson(txt);
  if (!out) return json({ error: "parse_failed", raw: txt.slice(0, 200) }, 502);
  return json(out);
}

// ---- Freizeit teilen (gemeinsames Bearbeiten über einen Code) ----
function cleanCode(c) { return String(c || "").replace(/[^A-Za-z0-9]/g, "").slice(0, 16); }

async function handleSharePut(env, body) {
  if (!env.SHARE_KV) return json({ error: "no_store", hint: "KV-Namespace als SHARE_KV binden" }, 500);
  const code = cleanCode(body.code);
  if (code.length < 6) return json({ error: "bad_code" }, 400);
  if (!body.data || typeof body.data !== "object") return json({ error: "no_data" }, 400);
  const raw = JSON.stringify(body.data);
  if (raw.length > 400000) return json({ error: "too_big" }, 413);
  let rev = 1;
  const cur = await env.SHARE_KV.get("fz:" + code);
  if (cur) { try { rev = (JSON.parse(cur).rev || 0) + 1; } catch (e) {} }
  const rec = { data: body.data, rev: rev, updated: Date.now(), by: String(body.by || "").slice(0, 30) };
  await env.SHARE_KV.put("fz:" + code, JSON.stringify(rec), { expirationTtl: 60 * 60 * 24 * 180 });
  return json({ ok: true, rev: rev, updated: rec.updated });
}

async function handleShareGet(env, body) {
  if (!env.SHARE_KV) return json({ error: "no_store" }, 500);
  const code = cleanCode(body.code);
  if (code.length < 6) return json({ error: "bad_code" }, 400);
  const cur = await env.SHARE_KV.get("fz:" + code);
  if (!cur) return json({ error: "not_found" }, 404);
  let rec; try { rec = JSON.parse(cur); } catch (e) { return json({ error: "corrupt" }, 500); }
  return json({ data: rec.data, rev: rec.rev, updated: rec.updated, by: rec.by || "" });
}

// ---- Team-Kochbuch (globale, freizeitübergreifende Rezeptsammlung) ----
const BOOK_KEY = "book:v1";
const BOOK_HIDE = "book:hidden";
async function bookHidden(env) { try { return JSON.parse((await env.SHARE_KV.get(BOOK_HIDE)) || "[]") || []; } catch (e) { return []; } }
async function handleBookPut(env, body) {
  if (!env.SHARE_KV) return json({ error: "no_store", hint: "KV-Namespace als SHARE_KV binden" }, 500);
  const incoming = Array.isArray(body.recipes) ? body.recipes : [];
  if (!incoming.length) return json({ ok: true, count: 0 });
  let book = [];
  const cur = await env.SHARE_KV.get(BOOK_KEY);
  if (cur) { try { book = JSON.parse(cur) || []; } catch (e) {} }
  const byId = {}; book.forEach(r => { if (r && r.id) byId[r.id] = r; });
  const hid = await bookHidden(env);
  incoming.slice(0, 200).forEach(r => {
    if (r && typeof r === "object" && r.id && Array.isArray(r.ing) && hid.indexOf(r.id) < 0) byId[r.id] = Object.assign({}, r, { by: String(body.by || "").slice(0, 30) });
  });
  const merged = Object.keys(byId).map(k => byId[k]).slice(0, 1000);
  const raw = JSON.stringify(merged);
  if (raw.length > 2000000) return json({ error: "too_big" }, 413);
  await env.SHARE_KV.put(BOOK_KEY, raw);
  return json({ ok: true, count: merged.length });
}
async function handleBookGet(env) {
  if (!env.SHARE_KV) return json({ error: "no_store" }, 500);
  let book = [];
  const cur = await env.SHARE_KV.get(BOOK_KEY);
  if (cur) { try { book = JSON.parse(cur) || []; } catch (e) {} }
  const hid = await bookHidden(env);
  book = book.filter(r => r && hid.indexOf(r.id) < 0);
  return json({ recipes: book, count: book.length });
}

async function handlePantry(env, body) {
  const img = imageBlock(body.image);
  if (!img) return json({ error: "bad_image" }, 400);
  const content = [img, { type: "text", text: "Welche Lebensmittel sind hier zu sehen? Gib das JSON zurück." }];
  const txt = await askClaude(env, PANTRY_SYS, content, 900);
  const out = extractJson(txt);
  if (!out) return json({ error: "parse_failed" }, 502);
  return json(out);
}

// =====================================================================
// Live-Räume: ein Durable Object pro geteilter Freizeit (Code)
// Änderungen kommen als kleine Patches, Präsenz (wer ist wo) live per WebSocket
// =====================================================================
const BAD_KEYS = ["__proto__", "constructor", "prototype"];
function okKey(k) { return typeof k === "string" && k.length < 80 && BAD_KEYS.indexOf(k) < 0; }
function clone(o) { return o == null ? o : JSON.parse(JSON.stringify(o)); }
// Patch-Format: {set:{k:v}, del:[k], sub:{k:{set:{},del:[]}}, sadd:{k:[..]}, srem:{k:[..]}}
function applyPatch(base, p) {
  const o = (base && typeof base === "object" && !Array.isArray(base)) ? clone(base) : {};
  if (!p || typeof p !== "object") return o;
  if (p.set && typeof p.set === "object") for (const k in p.set) if (okKey(k)) o[k] = p.set[k];
  if (Array.isArray(p.del)) p.del.forEach(k => { if (okKey(k)) delete o[k]; });
  if (p.sub && typeof p.sub === "object") for (const k in p.sub) {
    if (!okKey(k)) continue;
    const s = p.sub[k] || {};
    const t = (o[k] && typeof o[k] === "object" && !Array.isArray(o[k])) ? o[k] : {};
    if (s.set && typeof s.set === "object") for (const kk in s.set) if (okKey(kk)) t[kk] = s.set[kk];
    if (Array.isArray(s.del)) s.del.forEach(kk => { if (okKey(kk)) delete t[kk]; });
    o[k] = t;
  }
  if (p.sadd && typeof p.sadd === "object") for (const k in p.sadd) {
    if (!okKey(k) || !Array.isArray(p.sadd[k])) continue;
    const a = Array.isArray(o[k]) ? o[k] : [];
    p.sadd[k].forEach(v => { if (a.indexOf(v) < 0) a.push(v); });
    o[k] = a;
  }
  if (p.srem && typeof p.srem === "object") for (const k in p.srem) {
    if (!okKey(k) || !Array.isArray(p.srem[k]) || !Array.isArray(o[k])) continue;
    o[k] = o[k].filter(v => p.srem[k].indexOf(v) < 0);
  }
  return o;
}
function txt(v, n) { return String(v == null ? "" : v).replace(/[<>]/g, "").slice(0, n); }
function color(v) { return /^#[0-9a-fA-F]{6}$/.test(v || "") ? v : "#2b7fff"; }

export class Room {
  constructor(ctx, env) {
    this.ctx = ctx; this.env = env; this.cache = null;
    // Keep-alive ohne das Objekt aufzuwecken (spart Rechenzeit)
    try { ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"t":"ping"}', '{"t":"pong"}')); } catch (e) {}
  }
  async load(code) {
    if (this.cache) return this.cache;
    let data = await this.ctx.storage.get("data");
    let rev = (await this.ctx.storage.get("rev")) || 0;
    let by = (await this.ctx.storage.get("by")) || "";
    // Alte Freigaben (vor dem Live-Raum) einmalig aus dem KV übernehmen
    if (data === undefined && code && this.env.SHARE_KV) {
      const raw = await this.env.SHARE_KV.get("fz:" + code);
      if (raw) { try { const o = JSON.parse(raw); data = o.data; rev = o.rev || 1; by = o.by || ""; await this.ctx.storage.put({ data, rev, by }); } catch (e) {} }
    }
    this.cache = { data: data === undefined ? null : data, rev, by };
    return this.cache;
  }
  async commit(data, by) {
    const st = await this.load();
    st.data = data; st.rev = (st.rev || 0) + 1; st.by = by || "";
    await this.ctx.storage.put({ data: st.data, rev: st.rev, by: st.by, upd: Date.now() });
    // Datensparsam: 180 Tage nach der letzten Änderung wird die geteilte Freizeit gelöscht
    try { await this.ctx.storage.setAlarm(Date.now() + 180 * 24 * 3600 * 1000); } catch (e) {}
    return st.rev;
  }
  async alarm() { await this.ctx.storage.deleteAll(); this.cache = null; }
  people(except) {
    return this.ctx.getWebSockets().filter(w => w !== except).map(w => {
      try { const a = w.deserializeAttachment() || {}; return { id: a.id, name: a.name, color: a.color, tab: a.tab || "", item: a.item || "" }; } catch (e) { return null; }
    }).filter(Boolean);
  }
  broadcast(msg, except) {
    const s = JSON.stringify(msg);
    this.ctx.getWebSockets().forEach(w => { if (w !== except) { try { w.send(s); } catch (e) {} } });
  }
  async onConnect(ws, code, name, col) {
    const id = Math.random().toString(36).slice(2, 10);
    ws.serializeAttachment({ id, name: txt(name, 30) || "Jemand", color: color(col), tab: "", item: "" });
    const st = await this.load(code);
    ws.send(JSON.stringify({ t: "welcome", id, data: st.data, rev: st.rev, by: st.by, people: this.people() }));
    this.broadcast({ t: "people", people: this.people() }, ws);
  }
  async fetch(request) {
    const url = new URL(request.url);
    const code = (url.searchParams.get("code") || "").replace(/[^A-Za-z0-9]/g, "").slice(0, 16);
    if (request.headers.get("Upgrade") === "websocket") {
      const pair = new WebSocketPair();
      const client = pair[0], server = pair[1];
      this.ctx.acceptWebSocket(server);
      await this.onConnect(server, code, url.searchParams.get("name"), url.searchParams.get("color"));
      return new Response(null, { status: 101, webSocket: client });
    }
    let body = {};
    try { body = await request.json(); } catch (e) {}
    if (body.op === "get") {
      const st = await this.load(code);
      return st.data ? json({ data: st.data, rev: st.rev, by: st.by }) : json({ error: "not_found" }, 404);
    }
    if (body.op === "put") {
      if (!body.data || typeof body.data !== "object") return json({ error: "no_data" }, 400);
      if (JSON.stringify(body.data).length > 1500000) return json({ error: "too_big" }, 413);
      await this.load(code);
      const rev = await this.commit(body.data, txt(body.by, 30));
      this.broadcast({ t: "state", data: body.data, rev, by: txt(body.by, 30), from: "" });
      return json({ ok: true, rev });
    }
    if (body.op === "limit") return json(await this.limit(body));
    if (body.op === "stats") return json({ day: await this.ctx.storage.get("day"), tot: (await this.ctx.storage.get("tot")) || 0 });
    if (body.op && body.op.indexOf("t_") === 0) return json(await this.tickets(body));
    return json({ error: "bad_op" }, 400);
  }
  async webSocketMessage(ws, raw) {
    let m;
    try { m = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw)); } catch (e) { return; }
    if (!m || typeof m !== "object") return;
    const a = ws.deserializeAttachment() || {};
    if (m.t === "hello") {
      a.name = txt(m.name, 30) || a.name; a.color = color(m.color || a.color);
      ws.serializeAttachment(a); this.broadcast({ t: "people", people: this.people() }); return;
    }
    if (m.t === "presence") {
      a.tab = txt(m.tab, 20); a.item = txt(m.item, 60);
      ws.serializeAttachment(a); this.broadcast({ t: "people", people: this.people() }, ws); return;
    }
    if (m.t === "sync") {
      const st = await this.load();
      ws.send(JSON.stringify({ t: "state", data: st.data, rev: st.rev, by: st.by, from: "" })); return;
    }
    if (m.t === "patch" && m.patch && typeof m.patch === "object") {
      const st = await this.load();
      if (st.data === null && !m.init) { ws.send(JSON.stringify({ t: "error", e: "no_data" })); return; }
      const next = applyPatch(st.data || {}, m.patch);
      if (JSON.stringify(next).length > 1500000) { ws.send(JSON.stringify({ t: "error", e: "too_big" })); return; }
      const rev = await this.commit(next, a.name);
      this.broadcast({ t: "patch", patch: m.patch, rev, by: a.name, from: a.id, color: a.color });
    }
  }
  async webSocketClose(ws, code, reason) {
    try { ws.close(code, reason); } catch (e) {}
    this.broadcast({ t: "people", people: this.people(ws) }, ws);
  }
  async webSocketError(ws) { this.broadcast({ t: "people", people: this.people(ws) }, ws); }
  // ---- Feedback-Tickets (nur im Raum "__tickets__") ----
  async counter(key, max) {
    const day = new Date().toISOString().slice(0, 10);
    const k = "c:" + day + ":" + key;
    const n = (await this.ctx.storage.get(k)) || 0;
    if (n >= max) return false;
    await this.ctx.storage.put(k, n + 1);
    return true;
  }
  async allTickets() {
    const m = await this.ctx.storage.list({ prefix: "t:" });
    const out = []; m.forEach(v => out.push(v));
    out.sort((a, b) => b.ts - a.ts);
    return out;
  }
  async tickets(b) {
    const st = this.ctx.storage;
    if (b.op === "t_new") {
      if (!(await this.counter("new:" + txt(b.ip, 64), 15))) return { error: "limit" };
      const t = b.t || {};
      const text = String(t.text || "").replace(/[<>]/g, "").slice(0, 3000).trim();
      if (text.length < 3) return { error: "empty" };
      const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      const tok = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
      const cats = ["fehler", "idee", "frage", "lob"];
      const rec = { id, tok, ts: Date.now(), cat: cats.indexOf(t.cat) >= 0 ? t.cat : "frage", text,
        name: txt(t.name, 40), contact: txt(t.contact, 80), ver: txt(t.ver, 20), dev: txt(t.dev, 120),
        status: "neu", reply: "", rts: 0, seen: false };
      await st.put("t:" + id, rec);
      return { ok: true, id, tok };
    }
    if (b.op === "t_mine") {
      const list = Array.isArray(b.mine) ? b.mine.slice(0, 50) : [];
      const out = [];
      for (const m of list) {
        const r = m && (await st.get("t:" + txt(m.id, 20)));
        if (r && r.tok === m.tok) out.push({ id: r.id, ts: r.ts, cat: r.cat, text: r.text, status: r.status, reply: r.reply, rts: r.rts });
      }
      return { ok: true, tickets: out };
    }
    // Ab hier nur Admin (Schlüssel wurde im Worker schon geprüft)
    if (b.op === "t_fail") { const ok = await this.counter("fail:" + txt(b.ip, 64), 10); return { ok }; }
    if (b.op === "t_failcheck") {
      const day = new Date().toISOString().slice(0, 10);
      return { ok: ((await st.get("c:" + day + ":fail:" + txt(b.ip, 64))) || 0) < 10 };
    }
    if (b.op === "t_list") { const all = await this.allTickets(); return { ok: true, tickets: all.map(r => Object.assign({}, r, { tok: undefined })) }; }
    if (b.op === "t_update") {
      const r = await st.get("t:" + txt(b.id, 20));
      if (!r) return { error: "not_found" };
      if (["neu", "arbeit", "erledigt"].indexOf(b.status) >= 0) r.status = b.status;
      if (typeof b.reply === "string") { r.reply = b.reply.replace(/[<>]/g, "").slice(0, 2000); r.rts = Date.now(); }
      if (b.seen) r.seen = true;
      await st.put("t:" + r.id, r);
      return { ok: true };
    }
    if (b.op === "t_delete") { await st.delete("t:" + txt(b.id, 20)); return { ok: true }; }
    return { error: "bad_op" };
  }
  // Tageszähler für KI-Aufrufe (Schutz vor Missbrauch des API-Schlüssels)
  async limit(body) {
    const day = new Date().toISOString().slice(0, 10);
    if ((await this.ctx.storage.get("day")) !== day) { await this.ctx.storage.deleteAll(); await this.ctx.storage.put("day", day); }
    const tot = (await this.ctx.storage.get("tot")) || 0;
    const ipk = "ip:" + txt(body.ip, 64);
    const ipc = (await this.ctx.storage.get(ipk)) || 0;
    if (tot >= body.max || ipc >= body.ipmax) return { ok: false, tot, ipc };
    const upd = { tot: tot + 1 }; upd[ipk] = ipc + 1;
    await this.ctx.storage.put(upd);
    return { ok: true };
  }
}

function roomStub(env, code) { return env.ROOMS.get(env.ROOMS.idFromName("fz:" + code)); }
async function roomOp(env, code, op, extra) {
  const req = new Request("https://room/?code=" + encodeURIComponent(code), { method: "POST", body: JSON.stringify(Object.assign({ op }, extra || {})) });
  return roomStub(env, code).fetch(req);
}
async function aiAllowed(env, request) {
  if (!env.ROOMS) return true;
  const ip = request.headers.get("CF-Connecting-IP") || "?";
  const max = parseInt(env.AI_DAY_LIMIT || "400", 10), ipmax = parseInt(env.AI_IP_LIMIT || "60", 10);
  const req = new Request("https://room/", { method: "POST", body: JSON.stringify({ op: "limit", ip, max, ipmax }) });
  const r = await env.ROOMS.get(env.ROOMS.idFromName("__limits__")).fetch(req);
  const o = await r.json();
  return !!o.ok;
}

// ---- Feedback & Admin ----
async function ticketOp(env, body) {
  const r = await env.ROOMS.get(env.ROOMS.idFromName("__tickets__")).fetch(new Request("https://room/", { method: "POST", body: JSON.stringify(body) }));
  return r.json();
}
function sameKey(a, b) {
  a = String(a || ""); b = String(b || "");
  if (!a || !b || a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
async function handleAdmin(env, body, ip) {
  const AK = String(env.ADMIN_KEY || "").trim();
  if (!AK) return json({ error: "no_admin_key", hint: "ADMIN_KEY als Secret setzen" }, 500);
  if (!(await ticketOp(env, { op: "t_failcheck", ip })).ok) return json({ error: "locked", hint: "Zu viele Fehlversuche – morgen wieder" }, 429);
  if (!sameKey(String(body.key || "").trim(), AK)) { await ticketOp(env, { op: "t_fail", ip }); return json({ error: "wrong_key" }, 403); }
  const a = body.task;
  if (a === "admin_check") return json({ ok: true });
  if (a === "admin_tickets") return json(await ticketOp(env, { op: "t_list" }));
  if (a === "admin_ticket") return json(await ticketOp(env, { op: "t_update", id: body.id, status: body.status, reply: body.reply, seen: body.seen }));
  if (a === "admin_ticket_del") return json(await ticketOp(env, { op: "t_delete", id: body.id }));
  if (a === "admin_stats") {
    const lim = await (await env.ROOMS.get(env.ROOMS.idFromName("__limits__")).fetch(new Request("https://room/", { method: "POST", body: JSON.stringify({ op: "stats" }) }))).json();
    let book = 0, hidden = 0;
    if (env.SHARE_KV) {
      try { book = (JSON.parse((await env.SHARE_KV.get(BOOK_KEY)) || "[]") || []).length; } catch (e) {}
      try { hidden = (JSON.parse((await env.SHARE_KV.get(BOOK_HIDE)) || "[]") || []).length; } catch (e) {}
    }
    return json({ ok: true, aiToday: lim.day === new Date().toISOString().slice(0, 10) ? lim.tot : 0, aiLimit: parseInt(env.AI_DAY_LIMIT || "400", 10), book, hidden, hasAi: !!env.ANTHROPIC_API_KEY });
  }
  if (a === "admin_book_hide") {
    if (!env.SHARE_KV) return json({ error: "no_store" }, 500);
    let h = []; try { h = JSON.parse((await env.SHARE_KV.get(BOOK_HIDE)) || "[]") || []; } catch (e) {}
    const id = txt(body.id, 60); if (id && h.indexOf(id) < 0) h.push(id);
    await env.SHARE_KV.put(BOOK_HIDE, JSON.stringify(h.slice(-2000)));
    return json({ ok: true });
  }
  return json({ error: "bad_task" }, 400);
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const allow = (env.ALLOW_ORIGIN ? env.ALLOW_ORIGIN.split(",").map(s => s.trim()) : DEFAULT_ALLOW);
    const ch = cors(origin, allow);
    const url = new URL(request.url);

    if (request.method === "OPTIONS") return new Response(null, { headers: ch });

    // Live-Raum (WebSocket)
    if (url.pathname === "/room") {
      if (request.headers.get("Upgrade") !== "websocket") return json({ error: "expected_websocket" }, 426, ch);
      if (origin && allow.indexOf(origin) < 0) return json({ error: "origin" }, 403, ch);
      const code = cleanCode(url.searchParams.get("code"));
      if (code.length < 6) return json({ error: "bad_code" }, 400, ch);
      if (!env.ROOMS) return json({ error: "no_rooms" }, 500, ch);
      return roomStub(env, code).fetch(request);
    }

    if (request.method === "GET") return json({ ok: true, service: "mengo-ki", v: 3, live: !!env.ROOMS, feedback: !!env.ROOMS, admin: !!String(env.ADMIN_KEY || "").trim(), adminLen: String(env.ADMIN_KEY || "").trim().length >= 8 ? "ok" : "kurz" }, 200, ch);
    if (request.method !== "POST") return json({ error: "method" }, 405, ch);

    let body;
    try { body = await request.json(); } catch (e) { return json({ error: "bad_json" }, 400, ch); }

    const ip = request.headers.get("CF-Connecting-IP") || "?";
    const task = String(body.task || "");
    if (task === "feedback" || task === "feedback_mine" || task.indexOf("admin_") === 0) {
      if (origin && allow.indexOf(origin) < 0) return json({ error: "origin" }, 403, ch);
      if (!env.ROOMS) return json({ error: "no_rooms" }, 500, ch);
      let res;
      try {
        if (task === "feedback") { const o = await ticketOp(env, { op: "t_new", ip, t: body.ticket }); res = json(o, o.ok ? 200 : (o.error === "limit" ? 429 : 400)); }
        else if (task === "feedback_mine") res = json(await ticketOp(env, { op: "t_mine", mine: body.mine }));
        else res = await handleAdmin(env, body, ip);
      } catch (e) { res = json({ error: "server", message: String(e).slice(0, 300) }, 500); }
      const h = new Headers(res.headers); Object.keys(ch).forEach(k => h.set(k, ch[k]));
      return new Response(res.body, { status: res.status, headers: h });
    }

    const storeTasks = ["share_put", "share_get", "book_put", "book_get"];
    const isStore = storeTasks.indexOf(body.task) >= 0;
    if (!isStore) {
      if (origin && allow.indexOf(origin) < 0) return json({ error: "origin" }, 403, ch);
      if (!env.ANTHROPIC_API_KEY) return json({ error: "no_key", hint: "ANTHROPIC_API_KEY als Secret setzen" }, 500, ch);
      if (!(await aiAllowed(env, request))) return json({ error: "limit", hint: "Tageslimit für KI erreicht – morgen wieder" }, 429, ch);
    }

    try {
      let res;
      const code = cleanCode(body.code);
      if (body.task === "pantry") res = await handlePantry(env, body);
      else if (body.task === "share_put") res = (env.ROOMS && code.length >= 6) ? await roomOp(env, code, "put", { data: body.data, by: body.by }) : await handleSharePut(env, body);
      else if (body.task === "share_get") res = (env.ROOMS && code.length >= 6) ? await roomOp(env, code, "get") : await handleShareGet(env, body);
      else if (body.task === "book_put") res = await handleBookPut(env, body);
      else if (body.task === "book_get") res = await handleBookGet(env);
      else res = await handleRecipe(env, body); // Standard: Rezept
      const h = new Headers(res.headers); Object.keys(ch).forEach(k => h.set(k, ch[k]));
      return new Response(res.body, { status: res.status, headers: h });
    } catch (e) {
      return json({ error: "server", message: String(e).slice(0, 300) }, 500, ch);
    }
  }
};
