/*
  Mengo KI-Helfer – Cloudflare Worker
  ------------------------------------
  Hält deinen Anthropic-API-Schlüssel sicher und lässt Claude für die App arbeiten:
  - Rezepte aus Text, Screenshot oder Link in saubere Zutaten + Zubereitung umwandeln
  - Lager-Fotos: erkennt sichtbare Lebensmittel und schlägt sie als Vorrat vor
  - Einkaufs-Check (v5): gleicht Einkaufsliste und Lager ab und gibt Mengo-Tipps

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
const VISION_MODEL = "claude-sonnet-5-5"; // Fotos von Vorräten: genauer lesen und zählen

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

async function askClaude(env, system, content, maxTokens, model) {
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json"
    },
    body: JSON.stringify({
      model: model || env.MODEL || MODEL,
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
  // alle Text-Blöcke zusammennehmen – nicht nur den ersten (der kann auch ein anderer Block-Typ sein)
  const text = (Array.isArray(data.content) ? data.content : []).filter(b => b && b.type === "text" && typeof b.text === "string").map(b => b.text).join("\n").trim();
  if (!text) throw new Error("leer (" + (data.stop_reason || "?") + ")");
  return text;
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
  "Du hilfst einer Jugendfreizeit, ihr Vorratslager zu erfassen (Regal, Kiste, Kühlschrank, Tisch). " +
  "Schau dir das Foto genau an: lies Packungstexte, Mengenangaben (z. B. '500 g', '1 l', '6 x 1,5 l') und, wenn lesbar, das Mindesthaltbarkeitsdatum. " +
  "Zähle gleiche Packungen. Gib NUR gültiges JSON zurück, ohne Erklärtext. " +
  "Schema: {\"items\": [{\"name\": string, \"count\": number, \"size\": number|null, \"unit\": \"g\"|\"kg\"|\"ml\"|\"l\"|\"Stk\"|null, \"pack\": string|null, \"mhd\": string|null, \"open\": boolean, \"sure\": boolean}]}. " +
  "name: allgemeiner deutscher Lebensmittelname, so genau wie nötig, ohne Marke (z. B. 'Spaghetti', 'Passierte Tomaten', 'H-Milch 3,5 %', 'Haferflocken', 'Sonnenblumenöl'). " +
  "count: Anzahl gleicher Packungen/Stücke (mind. 1). size+unit: Inhalt EINER Packung, wenn auf der Packung lesbar oder sehr typisch (z. B. Nudeln 500 g), sonst null. " +
  "pack: Gebinde in einem Wort, z. B. 'Packung', 'Dose', 'Glas', 'Flasche', 'Tüte', 'Becher', 'Netz', sonst null. " +
  "mhd: nur wenn lesbar, Format 'JJJJ-MM-TT' oder 'JJJJ-MM'. open: true nur wenn sichtbar angebrochen. " +
  "sure: false, wenn du dir beim Produkt unsicher bist. Keine Nicht-Lebensmittel (Spülmittel, Geschirr) aufnehmen. Höchstens 40 Einträge.";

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
  let txt;
  try { txt = await askClaude(env, PANTRY_SYS, content, 2000, env.VISION_MODEL || VISION_MODEL); }
  catch (e) { txt = await askClaude(env, PANTRY_SYS, content, 2000); }
  const out = extractJson(txt);
  if (!out) return json({ error: "parse_failed" }, 502);
  return json(out);
}

// ---- Einkaufs-Check: Lager ↔ Einkaufsliste + Tipps von Mengo ----
const SHOP_SYS =
  "Du bist Mengo, eine freundliche Mango und Küchenhelfer für Jugendfreizeiten (Evangelische Jugend). " +
  "Du bekommst die Einkaufsliste einer Freizeit (items), das Vorratslager (inv) und die Gruppe (Personen, Essgewohnheiten). " +
  "AUFGABE 1 – matches: Finde für Einkaufsartikel passende Vorräte im Lager, auch wenn sie anders heißen " +
  "(z. B. 'Spaghetti' für 'Nudeln', 'Tomaten passiert' für 'Passierte Tomaten', 'veganer Aufschnitt' für 'vegetarischer Aufschnitt'). " +
  "Regeln: vegan passt für vegetarisch, laktosefrei und eifrei, aber nicht umgekehrt. Laktosefrei passt für normal, nicht umgekehrt. Glutenfrei passt für normal, nicht umgekehrt. " +
  "Pflanzliche Produkte (Soja-, Hafer-, Mandel-, Kokos-, Reis-, Erbsen-Produkte, Tofu) sind von Natur aus vegan und laktosefrei: 'Sojajoghurt' im Lager passt also für 'veganer Sojajoghurt' oder 'laktosefreier Joghurt', 'Haferdrink' für 'veganer Haferdrink'. " +
  "Melde jeden plausiblen Treffer – der Nutzer bestätigt ihn in der App selbst. Nur bei Allergien/Sonderessen keine unsicheren Treffer. " +
  "Artikel mit alt=true sind Sonderessen (Allergie/Essgewohnheit, steht in 'for'): dafür nur Vorräte, die diese Bedingung sicher erfüllen. " +
  "Nur echte Treffer, lieber keinen als einen falschen. Nichts Abgelaufenes (exp=true). " +
  "fit: 'reicht' wenn die Lagermenge sicher reicht, 'teilweise' wenn sicher zu wenig, sonst 'unklar'. why: max. 80 Zeichen, z. B. 'veganer Aufschnitt passt auch für Vegetarier'. " +
  "AUFGABE 2 – tips: höchstens 3 kurze, konkrete Tipps zur Liste, Du-Form, locker und freundlich, je max. 160 Zeichen. " +
  "Gute Tipps: Varianten zusammenlegen (z. B. statt vegetarischem UND veganem Aufschnitt gleich nur veganen für alle; stehen laktosefreie UND vegane Varianten derselben Sache da – z. B. laktosefreier Käse und veganer Käse, laktosefreier Joghurt und Sojajoghurt – kauft nur die vegane für beide), Lagerware nutzen, die bald abläuft (soon=true), " +
  "passende Lagerware statt neu kaufen, große Packungen statt vieler kleiner, auffällige Lücken (z. B. keine Getränke). " +
  "Verboten: Marken, Preise, erfundene Fakten, Gesundheits- oder Diättipps, alles was Allergien gefährdet, Tipps zu Dingen, die nicht auf der Liste oder im Lager stehen. " +
  "Wenn dir nichts Sinnvolles einfällt, gib weniger oder keine Tipps. " +
  "k = key des Artikels, um den es geht (oder null). " +
  "Gib NUR gültiges JSON zurück: {\"matches\":[{\"k\":string,\"ids\":[string],\"fit\":\"reicht\"|\"teilweise\"|\"unklar\",\"why\":string}],\"tips\":[{\"t\":string,\"k\":string|null}]}";

async function handleShopCheck(env, body) {
  const items = (Array.isArray(body.items) ? body.items : []).slice(0, 150).map(x => ({
    k: txt(x.k, 80), n: txt(x.n, 80), q: (typeof x.q === "number" && isFinite(x.q)) ? Math.round(x.q * 10) / 10 : null, u: txt(x.u, 12),
    alt: !!x.alt, for: txt(x.for, 80)
  })).filter(x => x.k && x.n);
  const inv = (Array.isArray(body.inv) ? body.inv : []).slice(0, 250).map(x => ({
    id: txt(x.id, 40), n: txt(x.n, 80), q: (typeof x.q === "number" && isFinite(x.q)) ? Math.round(x.q * 10) / 10 : null, u: txt(x.u, 16),
    soon: !!x.soon, exp: !!x.exp, open: !!x.open
  })).filter(x => x.id && x.n);
  if (!items.length) return json({ matches: [], tips: [] });
  const g = body.group || {};
  const info = { persons: Math.min(500, Math.max(1, parseInt(g.persons, 10) || 1)), diets: txt(g.diets, 300), dishes: txt(g.dishes, 400) };
  const content = "Gruppe: " + JSON.stringify(info) + "\nEinkaufsliste (items): " + JSON.stringify(items) + "\nLager (inv): " + JSON.stringify(inv) + "\nGib das JSON zurück.";
  const raw = await askClaude(env, SHOP_SYS, content, 2500);
  const out = extractJson(raw) || {};
  // Die KI hält sich nicht immer genau an das Format – nachsichtig auslesen:
  // Artikel per key ODER Name, Lagerware per id ODER Name, Tipps als Objekt ODER als reiner Text
  const lc = v => String(v == null ? "" : v).toLowerCase().trim();
  const keyOf = {}; items.forEach(x => { keyOf[lc(x.k)] = x.k; keyOf[lc(x.n)] = x.k; });
  const idOf = {}; inv.forEach(x => { idOf[lc(x.id)] = x.id; idOf[lc(x.n)] = x.id; });
  const findKey = m => keyOf[lc(m.k)] || keyOf[lc(m.key)] || keyOf[lc(m.n)] || keyOf[lc(m.name)] || keyOf[lc(m.item)] || null;
  const listIds = m => [].concat(m.ids || m.id || m.inv || m.lager || []).map(v => idOf[lc(v && typeof v === "object" ? (v.id || v.n || v.name) : v)]).filter(Boolean);
  const mlist = Array.isArray(out.matches) ? out.matches : (Array.isArray(out.treffer) ? out.treffer : []);
  const matches = mlist.filter(m => m && typeof m === "object").map(m => ({
    k: findKey(m), ids: Array.from(new Set(listIds(m))).slice(0, 6),
    fit: ["reicht", "teilweise", "unklar"].indexOf(lc(m.fit)) >= 0 ? lc(m.fit) : "unklar", why: txt(m.why || m.grund || m.note, 120)
  })).filter(m => m.k && m.ids.length);
  const tlist = Array.isArray(out.tips) ? out.tips : (Array.isArray(out.tipps) ? out.tipps : []);
  const tips = tlist.slice(0, 3).map(t => typeof t === "string" ? { t: txt(t, 200), k: null } : { t: txt(t && (t.t || t.text || t.tip || t.tipp), 200), k: t ? (keyOf[lc(t.k)] || null) : null }).filter(t => t.t.length > 5);
  const res = { matches, tips };
  if (body.debug === true) res.dbg = { raw: txt(raw, 3000), parsed: !!extractJson(raw) };   // nur für den Prüf-Ablauf
  return json(res);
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
    if ((await this.ctx.storage.get("kind")) === "acc") { try { await this.ctx.storage.setAlarm(Date.now() + 730 * 864e5); } catch (e) {} return st.rev; }
    const hl = await this.ctx.storage.get("hl");
    if (hl) {
      // Haus-Lager: bleibt, solange es genutzt wird (2 Jahre ohne Änderung → gelöscht). Eine Sicherung pro Tag, 14 Tage lang.
      try { await this.ctx.storage.setAlarm(Date.now() + 730 * 864e5); } catch (e) {}
      const day = new Date().toISOString().slice(0, 10);
      if (!(await this.ctx.storage.get("bk:" + day))) {
        await this.ctx.storage.put("bk:" + day, data);
        const bks = await this.ctx.storage.list({ prefix: "bk:" }); const keys = [...bks.keys()].sort();
        for (const k of keys.slice(0, Math.max(0, keys.length - 14))) await this.ctx.storage.delete(k);
      }
      const m = data && data.lgMeta;
      if (m && (txt(m.name, 40) !== hl.name || txt(m.where, 80) !== (hl.where || ""))) { hl.name = txt(m.name, 40) || hl.name; hl.where = txt(m.where, 80); await this.ctx.storage.put("hl", hl); await this.dirUpdate(); }
      return st.rev;
    }
    // Datensparsam: 180 Tage nach der letzten Änderung wird die geteilte Freizeit gelöscht
    try { await this.ctx.storage.setAlarm(Date.now() + 180 * 24 * 3600 * 1000); } catch (e) {}
    return st.rev;
  }
  async alarm() {
    if ((await this.ctx.storage.get("kind")) === "push") return this.pushAlarm();
    const hl = await this.ctx.storage.get("hl");
    if (hl) await this.dirCall({ op: "d_del", id: hl.id });
    await this.ctx.storage.deleteAll(); this.cache = null;
  }

  // ---- Haus-Lager (ein Raum "hl:<id>" pro Lager) ----
  // Jedes Gerät hat einen geheimen Geräte-Schlüssel; gespeichert wird nur dessen Prüfsumme (dk) + der selbst gewählte Name.
  // vis "all": alle App-Nutzer sehen das Lager in der Liste und können beitreten; "invite": nur mit Einladungslink.
  // Wer drin ist, bleibt drin, bis ein Verwalter ihn rauswirft.
  async dirCall(o) {
    try { const r = await this.env.ROOMS.get(this.env.ROOMS.idFromName("__hldir__")).fetch(new Request("https://room/", { method: "POST", body: JSON.stringify(o) })); return await r.json(); } catch (e) { return { error: "dir" }; }
  }
  async members() { const all = await this.ctx.storage.list({ prefix: "m:" }); const out = []; all.forEach((v, k) => out.push(Object.assign({ k: k.slice(2) }, v))); return out; }
  async dirUpdate() {
    const hl = await this.ctx.storage.get("hl"); if (!hl) return;
    const n = (await this.members()).length;
    await this.dirCall({ op: "d_put", e: { id: hl.id, name: hl.name, where: hl.where || "", vis: hl.vis, n, upd: Date.now() } });
  }
  async devKey(dev) { return /^[A-Za-z0-9]{16,64}$/.test(String(dev || "")) ? (await sha("mengo-dev:" + dev)).slice(0, 24) : ""; }
  kickSockets(dk, e) {
    this.ctx.getWebSockets().forEach(w => { try { const a = w.deserializeAttachment() || {}; if (!dk || a.dk === dk) { w.send(JSON.stringify({ t: "error", e })); w.close(4003, e); } } catch (x) {} });
  }
  async hlConnect(ws, url) {
    const st = this.ctx.storage;
    const fail = e => { try { ws.send(JSON.stringify({ t: "error", e })); ws.close(4003, e); } catch (x) {} };
    const dk = await this.devKey(url.searchParams.get("dev"));
    if (!dk) return fail("bad_dev");
    const hl = await st.get("hl"); if (!hl) return fail("not_found");
    if (await st.get("ban:" + dk)) return fail("banned");
    const name = txt(url.searchParams.get("name"), 30) || "Jemand";
    let m = await st.get("m:" + dk), fresh = false;
    if (!m) {
      if (hl.vis !== "all" && String(url.searchParams.get("k") || "") !== hl.inv) return fail("invite");
      m = { name, role: "member", ts: Date.now() }; fresh = true;
    }
    m.name = name; m.seen = Date.now();
    await st.put("m:" + dk, m);
    if (fresh) await this.dirUpdate();
    const id = Math.random().toString(36).slice(2, 10);
    ws.serializeAttachment({ id, name, color: color(url.searchParams.get("color")), tab: "", item: "", dk });
    const s2 = await this.load();
    ws.send(JSON.stringify({ t: "welcome", id, data: s2.data, rev: s2.rev, by: s2.by, people: this.people(), role: m.role, vis: hl.vis, n: (await this.members()).length }));
    this.broadcast({ t: "people", people: this.people() }, ws);
  }
  async hlOps(b) {
    const st = this.ctx.storage, now = Date.now();
    const dk = await this.devKey(b.dev); if (!dk) return { error: "bad_dev" };
    if (b.op === "h_create") {
      if (await st.get("hl")) return { error: "taken" };
      const d = b.data; if (!d || typeof d !== "object" || !d.lgMeta) return { error: "no_data" };
      if (JSON.stringify(d).length > 1500000) return { error: "too_big" };
      const hl = { id: txt(b.id, 30), name: txt(d.lgMeta.name, 40) || "Lager", where: txt(d.lgMeta.where, 80), vis: b.vis === "invite" ? "invite" : "all", inv: Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 8), created: now };
      await st.put({ kind: "hl", hl });
      await st.put("m:" + dk, { name: txt(b.name, 30) || "Jemand", role: "admin", ts: now, seen: now });
      await this.load(); const rev = await this.commit(d, txt(b.name, 30));
      await this.dirUpdate();
      return { ok: true, rev, inv: hl.inv, vis: hl.vis };
    }
    const hl = await st.get("hl"); if (!hl) return { error: "not_found" };
    const me = await st.get("m:" + dk);
    if (b.op === "h_peek") return { ok: true, name: hl.name, where: hl.where || "", vis: hl.vis, member: !!me, banned: !!(await st.get("ban:" + dk)), n: (await this.members()).length };
    if (!me) return { error: (await st.get("ban:" + dk)) ? "banned" : "not_member" };
    if (b.op === "h_info") {
      const ms = (await this.members()).sort((x, y) => (x.role === "admin" ? 0 : 1) - (y.role === "admin" ? 0 : 1) || x.ts - y.ts);
      return { ok: true, name: hl.name, where: hl.where || "", vis: hl.vis, role: me.role, inv: me.role === "admin" || hl.vis === "all" ? hl.inv : "",
        members: ms.map(x => ({ k: x.k.slice(0, 12), name: x.name, role: x.role, seen: x.seen || x.ts, me: x.k === dk })) };
    }
    if (b.op === "h_leave") {
      await st.delete("m:" + dk); this.kickSockets(dk, "left");
      const rest = await this.members();
      if (!rest.length) { await this.dirCall({ op: "d_del", id: hl.id }); await st.deleteAll(); this.cache = null; return { ok: true, gone: true }; }
      if (me.role === "admin" && !rest.some(x => x.role === "admin")) { const o = rest.sort((x, y) => x.ts - y.ts)[0]; await st.put("m:" + o.k, { name: o.name, role: "admin", ts: o.ts, seen: o.seen }); }
      await this.dirUpdate(); return { ok: true };
    }
    if (b.op === "h_admin") {
      if (me.role !== "admin") return { error: "not_admin" };
      const ms = await this.members(); const t = ms.filter(x => x.k.slice(0, 12) === String(b.target || ""))[0];
      if (b.act === "kick" || b.act === "role") {
        if (!t || t.k === dk) return { error: "bad_target" };
        if (b.act === "kick") { await st.delete("m:" + t.k); await st.put("ban:" + t.k, { name: t.name, ts: now }); this.kickSockets(t.k, "banned"); await this.dirUpdate(); }
        else await st.put("m:" + t.k, { name: t.name, role: b.role === "admin" ? "admin" : "member", ts: t.ts, seen: t.seen });
        return { ok: true };
      }
      if (b.act === "vis") { hl.vis = b.vis === "invite" ? "invite" : "all"; await st.put("hl", hl); await this.dirUpdate(); return { ok: true, vis: hl.vis }; }
      if (b.act === "newinv") { hl.inv = Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 8); await st.put("hl", hl); return { ok: true, inv: hl.inv }; }
      if (b.act === "delete") { this.kickSockets("", "deleted"); await this.dirCall({ op: "d_del", id: hl.id }); await st.deleteAll(); this.cache = null; return { ok: true }; }
      return { error: "bad_act" };
    }
    return { error: "bad_op" };
  }
  // ---- Umfrage (z. B. Bunter Abend: wer will was vom Buffet?) – Raum "sv:<code>" ----
  // Speichert nur die Auswahl, den freiwillig angegebenen Namen und einen Hinweis. Nach 120 Tagen wird alles gelöscht.
  cleanDef(d) {
    if (!d || typeof d !== "object") return null;
    const courses = (Array.isArray(d.courses) ? d.courses : []).slice(0, 6).map(c => ({
      k: txt(c && c.k, 8), l: txt(c && c.l, 30),
      opts: (Array.isArray(c && c.opts) ? c.opts : []).slice(0, 15).map(o => ({ id: txt(o && o.id, 40), n: txt(o && o.n, 60), e: txt(o && o.e, 8), t: txt(o && o.t, 80) })).filter(o => o.id && o.n)
    })).filter(c => c.k && c.opts.length);
    if (!courses.length) return null;
    return { title: txt(d.title, 80) || "Umfrage", sub: txt(d.sub, 120), courses };
  }
  async svOps(b) {
    const st = this.ctx.storage, now = Date.now();
    const sv = await st.get("sv");
    if (b.op === "v_create") {
      if (sv) return { error: "taken" };
      const dk = await this.devKey(b.dev); if (!dk) return { error: "bad_dev" };
      const def = this.cleanDef(b.def); if (!def) return { error: "no_options" };
      await st.put({ kind: "sv", sv: Object.assign(def, { open: true, owner: dk, created: now }) });
      try { await st.setAlarm(now + 120 * 864e5); } catch (e) {}
      return { ok: true };
    }
    if (!sv) return { error: "not_found" };
    const pub = () => ({ title: sv.title, sub: sv.sub, courses: sv.courses, open: sv.open });
    if (b.op === "v_get") {
      const out = { ok: true, def: pub(), n: (await st.list({ prefix: "vt:" })).size };
      const vk = await this.devKey(b.dev); if (vk) { const mine = await st.get("vt:" + vk); if (mine) out.mine = mine; }
      return out;
    }
    if (b.op === "v_vote") {
      if (!sv.open) return { error: "closed" };
      const vk = await this.devKey(b.dev); if (!vk) return { error: "bad_dev" };
      const known = !!(await st.get("vt:" + vk));
      if (!known && (await st.list({ prefix: "vt:" })).size >= 500) return { error: "full" };
      if (!known && !(await this.counter("vip:" + (await sha("ip:" + String(b.ip || ""))).slice(0, 12), 120))) return { error: "limit" };   // gegen Stimmen-Fluten von einem Anschluss (ein ganzes Freizeit-WLAN passt locker rein)
      const picks = {};
      sv.courses.forEach(c => { const ids = c.opts.map(o => o.id); const got = b.picks && Array.isArray(b.picks[c.k]) ? b.picks[c.k] : []; picks[c.k] = got.filter((x, i) => ids.indexOf(x) >= 0 && got.indexOf(x) === i); });
      await st.put("vt:" + vk, { name: txt(b.name, 30), note: txt(b.note, 160), picks, ts: now });
      try { await st.setAlarm(now + 120 * 864e5); } catch (e) {}
      return { ok: true };
    }
    if (b.op === "v_unvote") { const vk = await this.devKey(b.dev); if (!vk) return { error: "bad_dev" }; await st.delete("vt:" + vk); return { ok: true }; }
    const dk = await this.devKey(b.dev);
    if (!dk || dk !== sv.owner) return { error: "not_owner" };
    if (b.op === "v_results") { const all = await st.list({ prefix: "vt:" }); const votes = []; all.forEach(v => votes.push(v)); return { ok: true, def: pub(), votes }; }
    if (b.op === "v_update") {
      if (b.def) { const def = this.cleanDef(b.def); if (!def) return { error: "no_options" }; Object.assign(sv, def); }
      if (typeof b.open === "boolean") sv.open = b.open;
      await st.put("sv", sv); return { ok: true, open: sv.open };
    }
    if (b.op === "v_delete") { await st.deleteAll(); this.cache = null; return { ok: true }; }
    return { error: "bad_op" };
  }
  // ---- Anonyme Rückmeldung der Teilnehmenden am Ende der Freizeit (Raum "fb:<code>") ----
  // Antworten liegen unter einer Prüfsumme des Geräts (nur damit man seine Antwort ändern kann) – das Küchenteam
  // bekommt nur die Antworten selbst, ohne Geräte-Kennung und ohne Uhrzeit. Nach 120 Tagen wird alles gelöscht.
  async fbOps(b) {
    const st = this.ctx.storage, now = Date.now();
    const fb = await st.get("fb");
    const cleanFb = d => {
      if (!d || typeof d !== "object") return null;
      const dishes = (Array.isArray(d.dishes) ? d.dishes : []).slice(0, 40).map(o => ({ id: txt(o && o.id, 40), n: txt(o && o.n, 60), e: txt(o && o.e, 8) })).filter(o => o.id && o.n);
      return { title: txt(d.title, 80) || "Rückmeldung", dishes };
    };
    if (b.op === "f_create") {
      if (fb) return { error: "taken" };
      const dk = await this.devKey(b.dev); if (!dk) return { error: "bad_dev" };
      const def = cleanFb(b.def); if (!def) return { error: "bad_def" };
      await st.put({ kind: "fb", fb: Object.assign(def, { open: true, owner: dk, created: now }) });
      try { await st.setAlarm(now + 120 * 864e5); } catch (e) {}
      return { ok: true };
    }
    if (!fb) return { error: "not_found" };
    const pub = () => ({ title: fb.title, dishes: fb.dishes, open: fb.open });
    const ak = async () => { const dk = await this.devKey(b.dev); return dk ? "fa:" + (await sha("mengo-fb:" + dk)).slice(0, 24) : ""; };
    if (b.op === "f_get") { const k = await ak(); const out = { ok: true, def: pub() }; if (k) { const mine = await st.get(k); if (mine) out.mine = mine; } return out; }
    if (b.op === "f_send") {
      if (!fb.open) return { error: "closed" };
      const k = await ak(); if (!k) return { error: "bad_dev" };
      const known = !!(await st.get(k));
      if (!known && (await st.list({ prefix: "fa:" })).size >= 500) return { error: "full" };
      if (!known && !(await this.counter("fip:" + (await sha("ip:" + String(b.ip || ""))).slice(0, 12), 120))) return { error: "limit" };
      const a = b.ans && typeof b.ans === "object" ? b.ans : {};
      const n15 = v => { v = Math.round(Number(v)); return v >= 1 && v <= 5 ? v : 0; };
      const ids = fb.dishes.map(o => o.id);
      const ans = { f: n15(a.f), g: n15(a.g), m: [1, 2, 3].indexOf(Number(a.m)) >= 0 ? Number(a.m) : 0, fav: ids.indexOf(a.fav) >= 0 ? a.fav : "", gut: txt(a.gut, 400), bes: txt(a.bes, 400) };
      if (!ans.f && !ans.g && !ans.m && !ans.fav && !ans.gut && !ans.bes) return { error: "empty" };
      await st.put(k, ans);
      return { ok: true };
    }
    if (b.op === "f_unsend") { const k = await ak(); if (!k) return { error: "bad_dev" }; await st.delete(k); return { ok: true }; }
    const dk = await this.devKey(b.dev);
    if (!dk || dk !== fb.owner) return { error: "not_owner" };
    if (b.op === "f_results") { const all = await st.list({ prefix: "fa:" }); const ans = []; all.forEach(v => ans.push(v)); for (let i = ans.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); const t = ans[i]; ans[i] = ans[j]; ans[j] = t; } return { ok: true, def: pub(), ans }; }
    if (b.op === "f_update") {
      if (b.def) { const def = cleanFb(b.def); if (def) Object.assign(fb, def); }
      if (typeof b.open === "boolean") fb.open = b.open;
      await st.put("fb", fb); return { ok: true, open: fb.open };
    }
    if (b.op === "f_delete") { await st.deleteAll(); this.cache = null; return { ok: true }; }
    return { error: "bad_op" };
  }
  // ---- Gemeinsames Lernen (freiwillig, anonym): Raum "__learn__" ----
  // Pro Freizeit und Gerät ein Eintrag (Schlüssel = Prüfsumme, nicht umkehrbar) mit nur: Gericht, Altersgruppe, Verhältnis gegessen/geplant.
  // Ausgegeben werden nur Werte, zu denen mindestens 5 verschiedene Freizeiten beigetragen haben.
  async learnOps(b) {
    const st = this.ctx.storage, now = Date.now(), AP = ["kinder", "normal", "hungrig"];
    if (b.op === "l_add") {
      const dk = await this.devKey(b.dev); if (!dk) return { error: "bad_dev" };
      const pid = txt(b.pid, 40); if (!/^[A-Za-z0-9_-]{3,40}$/.test(pid)) return { error: "bad_pid" };
      const key = "lc:" + (await sha("mengo-learn:" + dk + ":" + pid)).slice(0, 24);
      const items = (Array.isArray(b.items) ? b.items : []).slice(0, 60).map(o => ({ rid: txt(o && o.rid, 40), ap: AP.indexOf(o && o.ap) >= 0 ? o.ap : "", r: Math.round(Number(o && o.r) * 100) / 100 }))
        .filter(o => /^[a-z0-9_-]{2,40}$/i.test(o.rid) && o.ap && o.r >= 0.3 && o.r <= 2);
      const known = !!(await st.get(key));
      if (!known) {
        if (!(await this.counter("lip:" + (await sha("ip:" + String(b.ip || ""))).slice(0, 12), 40))) return { error: "limit" };
        if ((await st.list({ prefix: "lc:", limit: 20001 })).size >= 20000) return { error: "full" };
      }
      if (!items.length) { await st.delete(key); } else await st.put(key, { items, ts: now });
      await st.delete("agg");
      return { ok: true, n: items.length };
    }
    if (b.op === "l_get") {
      let agg = await st.get("agg");
      if (!agg || now - agg.ts > 10 * 60000) {
        const sum = {};
        (await st.list({ prefix: "lc:" })).forEach(v => {
          const per = {};
          (v.items || []).forEach(o => { const k = o.rid + "|" + o.ap; (per[k] = per[k] || []).push(Math.log(o.r)); });
          Object.keys(per).forEach(k => { const a = per[k], m = a.reduce((x, y) => x + y, 0) / a.length; const t = sum[k] = sum[k] || [0, 0]; t[0] += m; t[1]++; });
        });
        const f = {};
        Object.keys(sum).forEach(k => { const t = sum[k]; if (t[1] >= 5) f[k] = [Math.round(Math.exp(t[0] / (t[1] + 2)) * 100) / 100, t[1]]; });
        agg = { ts: now, f };
        await st.put("agg", agg);
      }
      return { ok: true, f: agg.f };
    }
    return { error: "bad_op" };
  }
  // ---- Anonyme Nutzungsstatistik: Raum "__usage__" ----
  // Pro Gerät und Tag höchstens eine Meldung mit Zählern (welche Bereiche/Knöpfe wie oft). Keine Geräte-Kennung, keine Namen, keine Inhalte.
  async usageOps(b) {
    const st = this.ctx.storage, today = new Date().toISOString().slice(0, 10);
    if (b.op === "u_add") {
      const d = String(b.d || "");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || d > today || (Date.parse(today) - Date.parse(d)) > 4 * 864e5) return { error: "bad_day" };
      if (!(await this.counter("uip:" + (await sha("ip:" + String(b.ip || ""))).slice(0, 12), 25))) return { error: "limit" };
      const clean = (m, max) => { const o = {}; if (m && typeof m === "object") Object.keys(m).slice(0, max).forEach(k => { const n = Math.round(Number(m[k])); if (/^[a-zA-Z][a-zA-Z0-9]{1,23}$/.test(k) && n > 0 && n <= 20000) o[k] = n; }); return o; };
      const add = (to, from) => { Object.keys(from).forEach(k => { to[k] = (to[k] || 0) + from[k]; }); };
      const key = "u:" + d, cur = (await st.get(key)) || { n: 0, t: {}, a: {}, v: {}, p: {}, m: {}, f: {} };
      cur.n++;
      add(cur.t, clean(b.t, 60)); add(cur.a, clean(b.a, 300)); add(cur.m, clean(b.m, 10));
      const v = String(b.v || "").replace(/[^0-9.]/g, "").slice(0, 8); if (v) cur.v[v] = (cur.v[v] || 0) + 1;
      const pf = ["apk", "ios", "pwa", "web", "desktop"].indexOf(b.p) >= 0 ? b.p : "web"; cur.p[pf] = (cur.p[pf] || 0) + 1;
      const fz = Math.max(0, Math.min(20, Math.round(Number(b.fz) || 0))); const fk = fz >= 5 ? "5plus" : "f" + fz; cur.f[fk] = (cur.f[fk] || 0) + 1;
      if (Object.keys(cur.a).length > 600) return { error: "full" };
      await st.put(key, cur);
      if (Math.random() < 0.05) { const old = new Date(Date.now() - 400 * 864e5).toISOString().slice(0, 10); const all = await st.list({ prefix: "u:", end: "u:" + old }); const ks = [...all.keys()]; if (ks.length) await st.delete(ks.slice(0, 128)); }
      return { ok: true };
    }
    if (b.op === "u_get") {
      const days = Math.max(1, Math.min(400, Number(b.days) || 30));
      const from = new Date(Date.now() - (days - 1) * 864e5).toISOString().slice(0, 10);
      const all = await st.list({ prefix: "u:", start: "u:" + from });
      const out = []; all.forEach((v, k) => out.push(Object.assign({ d: k.slice(2) }, v)));
      return { ok: true, days: out };
    }
    return { error: "bad_op" };
  }
  // ---- Mengo-Konto ----
  // Anmelde-Raum "am:<Prüfsumme der E-Mail>": speichert NICHT die E-Mail, nur Konto-ID und gesalzene Prüfsummen von
  // Passwort-Schlüssel (der schon auf dem Gerät per PBKDF2 berechnet wird) und Wiederherstellungs-Code.
  // Daten-Raum "acc:<id>": der Datenstand (wie eine geteilte Freizeit) und die Anmelde-Schlüssel der Geräte.
  accStub(id) { return this.env.ROOMS.get(this.env.ROOMS.idFromName("acc:" + id)); }
  async accCall(id, o) { const r = await this.accStub(id).fetch(new Request("https://room/", { method: "POST", body: JSON.stringify(o) })); return r.json(); }
  async loginOps(b) {
    const st = this.ctx.storage, now = Date.now();
    const lg = await st.get("lg");
    const okKey = v => /^[0-9a-f]{64}$/.test(String(v || ""));
    if (b.op === "a_register") {
      if (lg) return { error: "exists" };
      if (!okKey(b.ph) || String(b.rc || "").length < 12) return { error: "bad_input" };
      const id = rnd(20), salt = rnd(24);
      const r = await this.accCall(id, { op: "c_init", data: b.data, label: b.label });
      if (r.error) return r;
      await st.put({ kind: "am", lg: { acc: id, salt, ph: await sha(salt + b.ph), rc: await sha(salt + String(b.rc).toUpperCase().replace(/[^A-Z0-9]/g, "")), created: now, fails: [] } });
      return { ok: true, acc: id, tok: r.tok };
    }
    if (!lg) return { error: "wrong" };   // gleiche Antwort wie falsches Passwort – verrät nicht, ob es die E-Mail gibt
    // Fehlversuche je Anschluss zählen (8 in 15 Min.) – so kann ein Fremder das Konto nicht für den Besitzer sperren.
    // Zusätzlich insgesamt höchstens 60 Fehlversuche in 15 Min. gegen verteiltes Durchprobieren.
    const ipk = (await sha("ip:" + String(b.ip || ""))).slice(0, 12);
    lg.fails = (Array.isArray(lg.fails) ? lg.fails : []).filter(f => f && now - f.t < 15 * 60000);
    if (lg.fails.filter(f => f.ip === ipk).length >= 8 || lg.fails.length >= 60) return { error: "locked" };
    const fail = async () => { lg.fails.push({ t: now, ip: ipk }); await st.put("lg", lg); return { error: "wrong" }; };
    if (b.op === "a_login") {
      if (!okKey(b.ph) || (await sha(lg.salt + b.ph)) !== lg.ph) return fail();
      const r = await this.accCall(lg.acc, { op: "c_tok", label: b.label }); if (r.error) return r;
      lg.fails = lg.fails.filter(f => f.ip !== ipk); await st.put("lg", lg);
      return { ok: true, acc: lg.acc, tok: r.tok };
    }
    if (b.op === "a_reset") {
      if (!okKey(b.ph) || (await sha(lg.salt + String(b.rc || "").toUpperCase().replace(/[^A-Z0-9]/g, ""))) !== lg.rc) return fail();
      lg.ph = await sha(lg.salt + b.ph); lg.fails = []; await st.put("lg", lg);
      await this.accCall(lg.acc, { op: "c_revoke" });   // alle Geräte abmelden (z. B. Handy verloren)
      const r = await this.accCall(lg.acc, { op: "c_tok", label: b.label });
      return { ok: true, acc: lg.acc, tok: r.tok };
    }
    if (b.op === "a_delete") {
      if (!okKey(b.ph) || (await sha(lg.salt + b.ph)) !== lg.ph) return fail();
      await this.accCall(lg.acc, { op: "c_delete" }); await st.deleteAll(); this.cache = null;
      return { ok: true };
    }
    return { error: "bad_op" };
  }
  async accOps(b) {
    const st = this.ctx.storage, now = Date.now();
    const newTok = async label => {
      const all = await st.list({ prefix: "tk:" });
      if (all.size >= 20) { const old = [...all.entries()].sort((x, y) => (x[1].seen || x[1].ts) - (y[1].seen || y[1].ts))[0]; await st.delete(old[0]); }
      const tok = rnd(32);
      await st.put("tk:" + (await sha("mengo-tok:" + tok)), { label: txt(label, 40) || "Gerät", ts: now, seen: now });
      return tok;
    };
    if (b.op === "c_init") {
      if (await st.get("kind")) return { error: "exists" };
      const d = b.data && typeof b.data === "object" ? b.data : {};
      if (JSON.stringify(d).length > 1800000) return { error: "too_big" };
      await st.put("kind", "acc"); await this.load(); await this.commit(d, "");
      return { ok: true, tok: await newTok(b.label) };
    }
    if ((await st.get("kind")) !== "acc") return { error: "not_found" };
    if (b.op === "c_tok") return { ok: true, tok: await newTok(b.label) };
    if (b.op === "c_revoke") { const all = await st.list({ prefix: "tk:" }); for (const k of all.keys()) await st.delete(k); this.kickSockets("", "auth"); return { ok: true }; }
    if (b.op === "c_delete") { this.kickSockets("", "deleted"); await st.deleteAll(); this.cache = null; return { ok: true }; }
    if (b.op === "c_logout" || b.op === "c_devices") {
      const th = await sha("mengo-tok:" + String(b.tok || "")); const me = await st.get("tk:" + th);
      if (!me) return { error: "auth" };
      if (b.op === "c_logout") { await st.delete("tk:" + th); return { ok: true }; }
      const all = await st.list({ prefix: "tk:" }); const out = []; all.forEach((v, k) => out.push({ label: v.label, seen: v.seen || v.ts, me: k === "tk:" + th }));
      return { ok: true, devices: out.sort((x, y) => y.seen - x.seen) };
    }
    return { error: "bad_op" };
  }
  // ---- Liste der für alle sichtbaren Haus-Lager (nur im Raum "__hldir__") ----
  async dirOps(b) {
    const st = this.ctx.storage;
    if (b.op === "d_put") { const e = b.e || {}; if (!/^[A-Za-z0-9]{3,30}$/.test(e.id || "")) return { error: "bad_id" }; if (e.vis === "all" && !(await st.get("hide:" + e.id))) await st.put("d:" + e.id, e); else await st.delete("d:" + e.id); return { ok: true }; }
    if (b.op === "d_del") { await st.delete("d:" + txt(b.id, 30)); return { ok: true }; }
    if (b.op === "d_hide") { await st.put("hide:" + txt(b.id, 30), 1); await st.delete("d:" + txt(b.id, 30)); return { ok: true }; }
    if (b.op === "d_list") { const all = await st.list({ prefix: "d:" }); const out = []; all.forEach(v => out.push(v)); out.sort((x, y) => String(x.name).localeCompare(String(y.name), "de")); return { ok: true, lager: out.slice(0, 300) }; }
    if (b.op === "d_cnt") { return { ok: await this.counter("hlc:" + txt(b.ip, 64), 5) }; }
    return { error: "bad_op" };
  }

  // ---- Erinnerungen per Web-Push (nur im Raum "__push__") ----
  // Gesendet wird ein Push OHNE Inhalt; der Service Worker holt sich den Text danach per push_poll.
  async vapid() {
    let k = await this.ctx.storage.get("vapid");
    if (!k) {
      const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
      const pub = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
      k = { priv: await crypto.subtle.exportKey("jwk", pair.privateKey), pub: b64u(pub) };
      await this.ctx.storage.put("vapid", k);
      await this.ctx.storage.put("kind", "push");
    }
    return k;
  }
  async pushOps(b) {
    const st = this.ctx.storage;
    await st.put("kind", "push");
    if (b.op === "p_key") return { ok: true, key: (await this.vapid()).pub };
    const ep = b.sub && typeof b.sub.endpoint === "string" ? b.sub.endpoint : String(b.endpoint || "");
    if (!/^https:\/\/[^\s]{10,600}$/.test(ep) && !(this.env && this.env.PUSH_DEV && /^http:\/\/localhost:\d+\//.test(ep))) return { error: "bad_endpoint" };
    const id = "s:" + (await sha(ep)).slice(0, 32);
    if (b.op === "p_sync") {
      const now = Date.now();
      const items = (Array.isArray(b.items) ? b.items : []).filter(x => x && x.at > now - 60000 && x.at < now + 21 * 864e5).slice(0, 300)
        .map(x => ({ at: Math.round(x.at), title: txt(x.title, 90), body: txt(x.body, 140), tag: txt(x.tag, 80), url: txt(x.url, 200) }));
      const old = (await st.get(id)) || {};
      const sent = (old.items || []).filter(x => x.sent && x.at > now - 3600000);
      const rooms = (Array.isArray(b.rooms) ? b.rooms : []).map(String).filter(c => /^[A-Z0-9]{6,16}$/.test(c)).slice(0, 20);
      await st.put(id, { ep, rooms, items: items.filter(x => !sent.some(s => s.tag === x.tag && s.at === x.at)).concat(sent), ts: now });
      await this.pushSchedule();
      return { ok: true, n: items.length };
    }
    if (b.op === "p_poll") {
      const r = await st.get(id); if (!r) return { ok: true, items: [] };
      const now = Date.now();
      const due = (r.items || []).filter(x => x.sent && !x.got && x.at > now - 3600000);
      due.forEach(x => { x.got = true; });
      await st.put(id, r);
      return { ok: true, items: due.map(x => ({ title: x.title, body: x.body, tag: x.tag, url: x.url })) };
    }
    if (b.op === "p_notify") {
      const room = String(b.room || "");
      if (!/^[A-Z0-9]{6,16}$/.test(room)) return { error: "bad_room" };
      const day = new Date().toISOString().slice(0, 10), ck = "n:" + day + ":" + room;
      const n = (await st.get(ck)) || 0; if (n >= 40) return { error: "limit" };
      await st.put(ck, n + 1);
      const all = await st.list({ prefix: "s:" }); const now = Date.now(); let cnt = 0;
      for (const [key, r] of all) {
        if (key === id || !(r.rooms || []).includes(room)) continue;
        r.items = (r.items || []).concat([{ at: now, title: txt(b.title, 90), body: txt(b.body, 140), tag: "n-" + room + "-" + now, url: txt(b.url, 200) }]);
        await st.put(key, r); cnt++;
      }
      if (cnt) await st.setAlarm(now + 200);
      return { ok: true, n: cnt };
    }
    if (b.op === "p_off") { await st.delete(id); return { ok: true }; }
    return { error: "bad_op" };
  }
  async pushSchedule() {
    const all = await this.ctx.storage.list({ prefix: "s:" });
    let next = 0; const now = Date.now();
    all.forEach(r => (r.items || []).forEach(x => { if (!x.sent && (!next || x.at < next)) next = x.at; }));
    if (next) await this.ctx.storage.setAlarm(Math.max(now + 1000, next));
  }
  async pushAlarm() {
    const st = this.ctx.storage, now = Date.now();
    const k = await this.vapid();
    const all = await st.list({ prefix: "s:" });
    for (const [key, r] of all) {
      const due = (r.items || []).filter(x => !x.sent && x.at <= now + 30000);
      if (!due.length) { if (r.ts < now - 30 * 864e5) await st.delete(key); continue; }
      due.forEach(x => { x.sent = now; });
      r.items = r.items.filter(x => !x.sent || x.at > now - 3600000);
      let gone = false;
      try {
        const res = await sendPush(r.ep, k);
        if (res.status === 404 || res.status === 410) gone = true;
      } catch (e) {}
      if (gone) await st.delete(key); else await st.put(key, r);
    }
    await this.pushSchedule();
  }
  people(except) {
    return this.ctx.getWebSockets().filter(w => w !== except).map(w => {
      try { const a = w.deserializeAttachment() || {}; return { id: a.id, name: a.name, color: a.color, tab: a.tab || "", item: a.item || "" }; } catch (e) { return null; }
    }).filter(Boolean);
  }
  broadcast(msg, except) {
    const s = JSON.stringify(msg);
    this.ctx.getWebSockets().forEach(w => { if (w === except) return; try { const a = w.deserializeAttachment() || {}; if (a.acc && !a.ok) return; w.send(s); } catch (e) {} });   // Konto: nur freigeschaltete Geräte bekommen Daten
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
      if (url.searchParams.get("acc")) server.serializeAttachment({ id: Math.random().toString(36).slice(2, 10), name: txt(url.searchParams.get("name"), 30) || "Gerät", color: "#2b7fff", tab: "", item: "", acc: 1 });
      else if (url.searchParams.get("hl")) await this.hlConnect(server, url);
      else await this.onConnect(server, code, url.searchParams.get("name"), url.searchParams.get("color"));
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
    if (body.op && body.op.indexOf("p_") === 0) return json(await this.pushOps(body));
    if (body.op && body.op.indexOf("h_") === 0) return json(await this.hlOps(body));
    if (body.op && body.op.indexOf("d_") === 0) return json(await this.dirOps(body));
    if (body.op && body.op.indexOf("v_") === 0) return json(await this.svOps(body));
    if (body.op && body.op.indexOf("f_") === 0) return json(await this.fbOps(body));
    if (body.op && body.op.indexOf("l_") === 0) return json(await this.learnOps(body));
    if (body.op && body.op.indexOf("u_") === 0) return json(await this.usageOps(body));
    if (body.op && body.op.indexOf("a_") === 0) return json(await this.loginOps(body));
    if (body.op && body.op.indexOf("c_") === 0) return json(await this.accOps(body));
    return json({ error: "bad_op" }, 400);
  }
  async webSocketMessage(ws, raw) {
    let m;
    try { m = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw)); } catch (e) { return; }
    if (!m || typeof m !== "object") return;
    const a = ws.deserializeAttachment() || {};
    if (a.acc && !a.ok) {   // Konto-Verbindung: erst mit dem Anmelde-Schlüssel freischalten
      if (m.t !== "auth") return;
      const tk = await this.ctx.storage.get("tk:" + (await sha("mengo-tok:" + String(m.tok || ""))));
      if (!tk) { try { ws.send(JSON.stringify({ t: "error", e: "auth" })); ws.close(4003, "auth"); } catch (e) {} return; }
      a.ok = true; a.th = await sha("mengo-tok:" + String(m.tok || "")); ws.serializeAttachment(a);
      await this.ctx.storage.put("tk:" + a.th, Object.assign(tk, { seen: Date.now() }));
      const s2 = await this.load();
      ws.send(JSON.stringify({ t: "welcome", id: a.id, data: s2.data, rev: s2.rev, by: s2.by, people: this.people() }));
      return;
    }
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
      if (a.dk && !(await this.ctx.storage.get("m:" + a.dk))) { try { ws.send(JSON.stringify({ t: "error", e: "banned" })); ws.close(4003, "banned"); } catch (e) {} return; }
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
function hlStub(env, id) { return env.ROOMS.get(env.ROOMS.idFromName("hl:" + id)); }
function cleanHl(v) { return String(v || "").replace(/[^A-Za-z0-9]/g, "").slice(0, 30); }
async function dirOp(env, o) { const r = await env.ROOMS.get(env.ROOMS.idFromName("__hldir__")).fetch(new Request("https://room/", { method: "POST", body: JSON.stringify(o) })); return r.json(); }
async function hlOp(env, id, o) { const r = await hlStub(env, id).fetch(new Request("https://room/", { method: "POST", body: JSON.stringify(o) })); return r.json(); }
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

// ---- Web-Push-Hilfen ----
function b64u(buf) { let s = ""; const a = new Uint8Array(buf); for (let i = 0; i < a.length; i++) s += String.fromCharCode(a[i]); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); }
function rnd(n) { const a = new Uint8Array(n); crypto.getRandomValues(a); return Array.from(a, x => "abcdefghijkmnpqrstuvwxyz23456789"[x % 32]).join(""); }
async function sha(s) { const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)); return b64u(h); }
async function sendPush(endpoint, k) {
  const aud = new URL(endpoint).origin;
  const head = b64u(new TextEncoder().encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64u(new TextEncoder().encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: "https://drunk4pe.github.io/mengo/" })));
  const key = await crypto.subtle.importKey("jwk", k.priv, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(head + "." + claims));
  const jwt = head + "." + claims + "." + b64u(sig);
  return fetch(endpoint, { method: "POST", headers: { "Authorization": "vapid t=" + jwt + ", k=" + k.pub, "TTL": "3600", "Urgency": "high", "Content-Length": "0" } });
}
async function pushOp(env, body) {
  const r = await env.ROOMS.get(env.ROOMS.idFromName("__push__")).fetch(new Request("https://room/", { method: "POST", body: JSON.stringify(body) }));
  return r.json();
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
  if (a === "admin_usage") return json(await (await env.ROOMS.get(env.ROOMS.idFromName("__usage__")).fetch(new Request("https://room/", { method: "POST", body: JSON.stringify({ op: "u_get", days: body.days }) }))).json());
  if (a === "admin_hl_hide") return json(await dirOp(env, { op: "d_hide", id: cleanHl(body.id) }));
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
      const accid = String(url.searchParams.get("acc") || "").replace(/[^a-z0-9]/g, "").slice(0, 30);
      if (accid) { if (accid.length < 10 || !env.ROOMS) return json({ error: "bad_id" }, 400, ch); return env.ROOMS.get(env.ROOMS.idFromName("acc:" + accid)).fetch(request); }
      const hlid = cleanHl(url.searchParams.get("hl"));
      if (hlid) { if (hlid.length < 3 || !env.ROOMS) return json({ error: "bad_id" }, 400, ch); return hlStub(env, hlid).fetch(request); }
      const code = cleanCode(url.searchParams.get("code"));
      if (code.length < 6) return json({ error: "bad_code" }, 400, ch);
      if (!env.ROOMS) return json({ error: "no_rooms" }, 500, ch);
      return roomStub(env, code).fetch(request);
    }

    if (request.method === "GET") return json({ ok: true, service: "mengo-ki", v: 13, nutzung: true, shopcheck: true, rueckmeldung: true, lernen: true, hauslager: true, umfrage: true, konto: true, live: !!env.ROOMS, push: !!env.ROOMS, feedback: !!env.ROOMS, admin: !!String(env.ADMIN_KEY || "").trim(), adminLen: String(env.ADMIN_KEY || "").trim().length >= 8 ? "ok" : "kurz" }, 200, ch);
    if (request.method !== "POST") return json({ error: "method" }, 405, ch);

    let body;
    try { body = await request.json(); } catch (e) { return json({ error: "bad_json" }, 400, ch); }

    const ip = request.headers.get("CF-Connecting-IP") || "?";
    const task = String(body.task || "");
    if (task.indexOf("push_") === 0) {
      if (origin && allow.indexOf(origin) < 0) return json({ error: "origin" }, 403, ch);
      if (!env.ROOMS) return json({ error: "no_rooms" }, 500, ch);
      const map = { push_key: "p_key", push_sync: "p_sync", push_poll: "p_poll", push_off: "p_off", push_notify: "p_notify" };
      if (!map[task]) return json({ error: "bad_task" }, 400, ch);
      try { return json(await pushOp(env, { op: map[task], sub: body.sub, endpoint: body.endpoint || "https://none.invalid/x0000000000", items: body.items, rooms: body.rooms, room: body.room, title: body.title, body: body.body, url: body.url }), 200, ch); }
      catch (e) { return json({ error: "server", message: String(e).slice(0, 200) }, 500, ch); }
    }
    if (task.indexOf("acc_") === 0) {
      if (origin && allow.indexOf(origin) < 0) return json({ error: "origin" }, 403, ch);
      if (!env.ROOMS) return json({ error: "no_rooms" }, 500, ch);
      try {
        let o;
        const em = String(body.email || "").trim().toLowerCase();
        const lgStub = () => env.ROOMS.get(env.ROOMS.idFromName("am:" + body._eh));
        const call = async (stub, x) => (await stub.fetch(new Request("https://room/", { method: "POST", body: JSON.stringify(x) }))).json();
        if (task === "acc_logout" || task === "acc_devices") {
          const id = String(body.acc || "").replace(/[^a-z0-9]/g, "").slice(0, 30);
          o = id.length < 10 ? { error: "bad_id" } : await call(env.ROOMS.get(env.ROOMS.idFromName("acc:" + id)), { op: task === "acc_logout" ? "c_logout" : "c_devices", tok: body.tok });
        } else {
          if (!/^[^@\s]{1,64}@[^@\s]{1,190}\.[^@\s]{2,}$/.test(em)) return json({ error: "bad_email" }, 400, ch);
          body._eh = await sha("mengo-mail:" + em);
          if (task === "acc_register") { const c = await dirOp(env, { op: "d_cnt", ip: "acc:" + ip }); o = c.ok ? await call(lgStub(), { op: "a_register", ph: body.ph, rc: body.rc, data: body.data, label: body.label }) : { error: "limit" }; }
          else if (task === "acc_login") o = await call(lgStub(), { op: "a_login", ph: body.ph, label: body.label, ip });
          else if (task === "acc_reset") o = await call(lgStub(), { op: "a_reset", ph: body.ph, rc: body.rc, label: body.label, ip });
          else if (task === "acc_delete") o = await call(lgStub(), { op: "a_delete", ph: body.ph, ip });
          else o = { error: "bad_task" };
        }
        return json(o, o.error ? (o.error === "limit" || o.error === "locked" ? 429 : 400) : 200, ch);
      } catch (e) { return json({ error: "server", message: String(e).slice(0, 200) }, 500, ch); }
    }
    if (task.indexOf("sv_") === 0) {
      if (origin && allow.indexOf(origin) < 0) return json({ error: "origin" }, 403, ch);
      if (!env.ROOMS) return json({ error: "no_rooms" }, 500, ch);
      const code = String(body.code || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 16);
      if (code.length < 6) return json({ error: "bad_code" }, 400, ch);
      const ops = { sv_unvote: "v_unvote", sv_create: "v_create", sv_get: "v_get", sv_vote: "v_vote", sv_results: "v_results", sv_update: "v_update", sv_delete: "v_delete" };
      if (!ops[task]) return json({ error: "bad_task" }, 400, ch);
      try {
        const r = await env.ROOMS.get(env.ROOMS.idFromName("sv:" + code)).fetch(new Request("https://room/", { method: "POST", body: JSON.stringify({ op: ops[task], dev: body.dev, def: body.def, picks: body.picks, name: body.name, note: body.note, open: body.open, ip }) }));
        const o = await r.json();
        return json(o, o.error ? 400 : 200, ch);
      } catch (e) { return json({ error: "server", message: String(e).slice(0, 200) }, 500, ch); }
    }
    if (task === "use_add") {
      if (origin && allow.indexOf(origin) < 0) return json({ error: "origin" }, 403, ch);
      if (!env.ROOMS) return json({ error: "no_rooms" }, 500, ch);
      try {
        const r = await env.ROOMS.get(env.ROOMS.idFromName("__usage__")).fetch(new Request("https://room/", { method: "POST", body: JSON.stringify({ op: "u_add", d: body.d, t: body.t, a: body.a, m: body.m, v: body.v, p: body.p, fz: body.fz, ip }) }));
        const o = await r.json(); return json(o, o.error ? (o.error === "limit" ? 429 : 400) : 200, ch);
      } catch (e) { return json({ error: "server" }, 500, ch); }
    }
    if (task === "learn_add" || task === "learn_get") {
      if (origin && allow.indexOf(origin) < 0) return json({ error: "origin" }, 403, ch);
      if (!env.ROOMS) return json({ error: "no_rooms" }, 500, ch);
      try {
        const r = await env.ROOMS.get(env.ROOMS.idFromName("__learn__")).fetch(new Request("https://room/", { method: "POST", body: JSON.stringify({ op: task === "learn_add" ? "l_add" : "l_get", dev: body.dev, pid: body.pid, items: body.items, ip }) }));
        const o = await r.json();
        return json(o, o.error ? (o.error === "limit" ? 429 : 400) : 200, ch);
      } catch (e) { return json({ error: "server", message: String(e).slice(0, 200) }, 500, ch); }
    }
    if (task.indexOf("fb_") === 0) {
      if (origin && allow.indexOf(origin) < 0) return json({ error: "origin" }, 403, ch);
      if (!env.ROOMS) return json({ error: "no_rooms" }, 500, ch);
      const code = String(body.code || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 16);
      if (code.length < 6) return json({ error: "bad_code" }, 400, ch);
      const ops = { fb_create: "f_create", fb_get: "f_get", fb_send: "f_send", fb_unsend: "f_unsend", fb_results: "f_results", fb_update: "f_update", fb_delete: "f_delete" };
      if (!ops[task]) return json({ error: "bad_task" }, 400, ch);
      try {
        const r = await env.ROOMS.get(env.ROOMS.idFromName("fb:" + code)).fetch(new Request("https://room/", { method: "POST", body: JSON.stringify({ op: ops[task], dev: body.dev, def: body.def, ans: body.ans, open: body.open, ip }) }));
        const o = await r.json();
        return json(o, o.error ? (o.error === "limit" ? 429 : 400) : 200, ch);
      } catch (e) { return json({ error: "server", message: String(e).slice(0, 200) }, 500, ch); }
    }
    if (task.indexOf("hl_") === 0) {
      if (origin && allow.indexOf(origin) < 0) return json({ error: "origin" }, 403, ch);
      if (!env.ROOMS) return json({ error: "no_rooms" }, 500, ch);
      try {
        let o;
        const id = cleanHl(body.id);
        if (task === "hl_list") o = await dirOp(env, { op: "d_list" });
        else if (id.length < 3) o = { error: "bad_id" };
        else if (task === "hl_create") { const c = await dirOp(env, { op: "d_cnt", ip }); o = c.ok ? await hlOp(env, id, { op: "h_create", id, dev: body.dev, name: body.name, data: body.data, vis: body.vis }) : { error: "limit" }; }
        else if (task === "hl_peek") o = await hlOp(env, id, { op: "h_peek", dev: body.dev });
        else if (task === "hl_info") o = await hlOp(env, id, { op: "h_info", dev: body.dev });
        else if (task === "hl_leave") o = await hlOp(env, id, { op: "h_leave", dev: body.dev });
        else if (task === "hl_admin") o = await hlOp(env, id, { op: "h_admin", dev: body.dev, act: body.act, target: body.target, vis: body.vis, role: body.role });
        else o = { error: "bad_task" };
        return json(o, o.error ? (o.error === "limit" ? 429 : 400) : 200, ch);
      } catch (e) { return json({ error: "server", message: String(e).slice(0, 200) }, 500, ch); }
    }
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
      else if (body.task === "shopcheck") res = await handleShopCheck(env, body);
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
