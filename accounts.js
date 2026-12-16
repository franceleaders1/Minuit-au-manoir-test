// Comptes joueurs + panneau d'administration de Minuit au Manoir. Aucune dépendance à installer.
// Stockage : fichier local (DATA_DIR, par défaut ./data) et, si SUPABASE_URL + SUPABASE_KEY sont définis,
// copie dans une base Supabase (indispensable sur Render gratuit, dont le disque est effacé à chaque mise à jour).
"use strict";
const fs = require("fs"), path = require("path"), crypto = require("crypto");

const DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const FILE = path.join(DIR, "db.json");
const SB_URL = (process.env.SUPABASE_URL || "").replace(/\/+$/, ""), SB_KEY = process.env.SUPABASE_KEY || "";
const FID = /^[A-Z0-9]{6}$/;
const MAXACC = 200000;
const FLAG_GOLD = +process.env.FLAG_GOLD || 1500, FLAG_XP = +process.env.FLAG_XP || 2500;
const sha = x => crypto.createHash("sha256").update(String(x)).digest("hex");
const NUM = ["gold", "xp", "pages", "streak", "ravens", "night"];

let db = { v: 1, accounts: {}, ipbans: {}, adminlog: [], recovery: {}, users: {} };
let H = { online: () => [], sendTo: () => {}, reports: () => [], bans: () => new Map(), count: () => 0 };
let remoteOk = !SB_URL;       // faux tant que la lecture de la base distante n'a pas réussi : on n'écrase jamais une base qu'on n'a pas lue
let timer = null, lastErr = "";

/* ---------- stockage ---------- */
async function sb(method, pathq, body) {
  const r = await fetch(SB_URL + "/rest/v1/" + pathq, {
    method, headers: { apikey: SB_KEY, Authorization: "Bearer " + SB_KEY, "Content-Type": "application/json", Prefer: "resolution=merge-duplicates,return=minimal" },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15000)
  });
  if (!r.ok) throw new Error("Supabase " + r.status + " " + (await r.text()).slice(0, 200));
  return method === "GET" ? r.json() : null;
}
async function load() {
  let got = null;
  if (SB_URL) {
    for (let i = 0; i < 4 && !got; i++) {
      try { const rows = await sb("GET", "minuit_state?id=eq.1&select=data"); remoteOk = true; got = rows[0] ? rows[0].data : false; }
      catch (e) { lastErr = e.message; console.log("COMPTES : lecture Supabase impossible (" + e.message + ")"); await new Promise(r => setTimeout(r, 1500)); }
    }
  }
  if (!got) { try { got = JSON.parse(fs.readFileSync(FILE, "utf8")); } catch (e) { /* première fois */ } }
  if (got && got.accounts) db = Object.assign(db, got);
  console.log("COMPTES : " + Object.keys(db.accounts).length + " compte(s) chargé(s)" + (SB_URL ? (remoteOk ? " depuis Supabase" : " — ATTENTION : Supabase injoignable, sauvegarde distante suspendue") : " depuis le disque"));
}
function dirty() { if (!timer) timer = setTimeout(() => { timer = null; flush(); }, 4000); }
async function flush() {
  const text = JSON.stringify(db);
  try { fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(FILE + ".tmp", text); fs.renameSync(FILE + ".tmp", FILE); } catch (e) { lastErr = "disque : " + e.message; }
  if (SB_URL && remoteOk) {
    try { await sb("POST", "minuit_state?on_conflict=id", [{ id: 1, data: db, updated: new Date().toISOString() }]); lastErr = ""; }
    catch (e) { lastErr = e.message; console.log("COMPTES : sauvegarde Supabase échouée (" + e.message + ")"); }
  }
}

/* ---------- comptes ---------- */
const now = () => Date.now();
const nick = a => (a.sv && typeof a.sv.nick === "string" && a.sv.nick) || "";
function log(action, id, detail, by) {
  db.adminlog.push({ at: now(), action, id: id || "", detail: detail || "", by: by || "admin" });
  if (db.adminlog.length > 3000) db.adminlog.splice(0, db.adminlog.length - 3000);
  console.log("ADMIN " + action + " " + (id || "") + " " + (detail || ""));
}
function banInfo(fid, ip) {
  const a = db.accounts[fid], t = now();
  if (a && a.ban && (a.ban.perm || a.ban.until > t)) return { perm: !!a.ban.perm, minutes: a.ban.perm ? 0 : Math.ceil((a.ban.until - t) / 60000), reason: a.ban.reason || "", admin: true };
  const b = ip && db.ipbans[ip];
  if (b && (b.perm || b.until > t)) return { perm: !!b.perm, minutes: b.perm ? 0 : Math.ceil((b.until - t) / 60000), reason: b.reason || "", admin: true };
  return null;
}
function tellBan(c, info) {
  if (c.banSent && now() - c.banSent < 15000) return;
  c.banSent = now(); H.sendTo(c, Object.assign({ t: "banned" }, info));
}
function hello(c, m) {
  if (!FID.test(m.id) || typeof m.secret !== "string" || m.secret.length < 8 || m.secret.length > 64) return;
  const h = sha(m.secret);
  let a = db.accounts[m.id];
  if (a && a.h !== h) return H.sendTo(c, { t: "denied" });
  if (!a) {
    if (Object.keys(db.accounts).length >= MAXACC) return;
    a = db.accounts[m.id] = { id: m.id, h, created: now(), seen: now(), ips: [], sv: null, rev: 0, snaps: [], flags: [], ban: null, notes: [] };
    dirty();
  }
  a.seen = now();
  if (c.ip && !a.ips.includes(c.ip)) { a.ips.push(c.ip); if (a.ips.length > 10) a.ips.shift(); dirty(); }
  c.fid = m.id;
  const info = banInfo(a.id, c.ip);
  if (info) tellBan(c, info);
  H.sendTo(c, { t: "welcome", rev: a.rev, gid: process.env.GOOGLE_CLIENT_ID || "", email: a.email || "", google: !!a.gsub });
  // sauvegarde différente de celle de l'appareil (cadeau, correction, restauration) : l'appareil l'adopte
  if (a.sv && (typeof m.crev !== "number" || m.crev !== a.rev)) H.sendTo(c, { t: "cloud", rev: a.rev, sv: a.sv, notes: a.notes });
  else if (a.notes.length) H.sendTo(c, { t: "notes", notes: a.notes });
}
function flag(a, type, detail) {
  a.flags.push({ at: now(), type, detail });
  if (a.flags.length > 60) a.flags.shift();
}
function save(c, m) {
  const a = c.fid && db.accounts[c.fid];
  if (!a || !m.sv || typeof m.sv !== "object" || Array.isArray(m.sv)) return;
  if (c.lastSave && now() - c.lastSave < 1500) return;
  c.lastSave = now();
  // l'appareil n'a pas la dernière version (changement fait par l'administrateur) : on lui renvoie la nôtre
  if (a.sv && m.crev !== a.rev) return H.sendTo(c, { t: "cloud", rev: a.rev, sv: a.sv, notes: a.notes });
  let s;
  try { const txt = JSON.stringify(m.sv); if (txt.length > 80000) return; s = JSON.parse(txt); } catch (e) { return; }
  delete s.fsec;
  for (const k of NUM) if (s[k] !== undefined && !(typeof s[k] === "number" && isFinite(s[k]) && s[k] >= 0 && s[k] < 1e8)) { flag(a, "valeur", k + "=" + String(s[k]).slice(0, 20)); return; }
  if (s.owned !== undefined && !(Array.isArray(s.owned) && s.owned.length < 300 && s.owned.every(x => typeof x === "string" && x.length < 40))) { flag(a, "valeur", "owned"); return; }
  const p = a.sv;
  if (p) {
    const dg = (s.gold || 0) - (p.gold || 0), dx = (s.xp || 0) - (p.xp || 0), dn = (s.night || 0) - (p.night || 0);
    const dt = Math.max(1, (now() - (a.lastSave || now() - 60000)) / 60000);
    if (dg > FLAG_GOLD) flag(a, "or", "+" + dg + " en " + Math.round(dt) + " min");
    if (dx > FLAG_XP) flag(a, "xp", "+" + dx + " en " + Math.round(dt) + " min");
    if (dn > 6) flag(a, "nuits", "+" + dn);
    const gain = (s.owned || []).filter(x => !(p.owned || []).includes(x)).length;
    if (gain > 4) flag(a, "skins", "+" + gain + " d'un coup");
  }
  a.sv = s; a.rev++; a.lastSave = now(); a.seen = now();
  if (!a.lastSnap || now() - a.lastSnap > 600000) { a.lastSnap = now(); a.snaps.push({ at: now(), sv: s }); if (a.snaps.length > 8) a.snaps.shift(); }
  dirty();
  H.sendTo(c, { t: "saved", rev: a.rev });
}
function ackNotes(c) { const a = c.fid && db.accounts[c.fid]; if (a && a.notes.length) { a.notes = []; dirty(); } }
const clean = s => String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
function recover(c, m) {
  if ((c.rec = (c.rec || 0) + 1) > 6 || typeof m.secret !== "string" || m.secret.length < 8 || m.secret.length > 64) return H.sendTo(c, { t: "recovered", ok: false });
  const k = sha(clean(m.code)), r = db.recovery[k];
  if (!r || r.exp < now() || !db.accounts[r.id]) return H.sendTo(c, { t: "recovered", ok: false });
  const a = db.accounts[r.id];
  a.h = sha(m.secret); delete db.recovery[k]; c.fid = a.id; a.seen = now();
  if (c.ip && !a.ips.includes(c.ip)) a.ips.push(c.ip);
  log("recuperation", a.id, "code utilisé", "joueur");
  dirty();
  H.sendTo(c, { t: "recovered", ok: true, id: a.id, rev: a.rev, sv: a.sv, notes: a.notes });
}
/* ---------- connexion par email / Google ---------- */
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,200}\.[^\s@]{2,}$/;
const scrypt = (pw, salt) => new Promise((ok, ko) => crypto.scrypt(pw, salt, 32, { N: 16384 }, (e, k) => e ? ko(e) : ok(k)));
const reply = (c, op, o) => H.sendTo(c, Object.assign({ t: "authres", op }, o));
const bad = (c, op, error) => reply(c, op, { ok: false, error });
function login(c, op, a, m, extra) {   // l'appareil prend la main sur le compte a : nouvelle clé d'appareil
  a.h = sha(m.secret); c.fid = a.id; a.seen = now();
  if (c.ip && !a.ips.includes(c.ip)) { a.ips.push(c.ip); if (a.ips.length > 10) a.ips.shift(); }
  log("connexion " + op, a.id, "", "joueur"); dirty();
  reply(c, op, Object.assign({ ok: true, login: true, id: a.id, rev: a.rev, sv: a.sv, notes: a.notes, email: a.email || "", google: !!a.gsub }, extra));
}
async function auth(c, m) {
  const op = m.t;
  if ((c.auths = (c.auths || 0) + 1) > 15) return bad(c, op, "Trop d'essais. Réessaie plus tard.");
  if (typeof m.secret !== "string" || m.secret.length < 8 || m.secret.length > 64) return bad(c, op, "Erreur.");
  try {
    if (op === "register") {
      const a = c.fid && db.accounts[c.fid], em = String(m.email || "").trim().toLowerCase(), pw = String(m.password || "");
      if (!a) return bad(c, op, "Pas encore connecté au serveur. Réessaie dans un instant.");
      if (a.email) return bad(c, op, "Ce compte a déjà un email.");
      if (!EMAIL.test(em) || em.length > 120) return bad(c, op, "Email invalide.");
      if (pw.length < 8 || pw.length > 100) return bad(c, op, "Mot de passe : 8 caractères minimum.");
      if (db.users["e:" + em]) return bad(c, op, "Cet email est déjà utilisé.");
      if (Object.keys(db.users).length >= MAXACC) return bad(c, op, "Indisponible.");
      const salt = crypto.randomBytes(16);
      db.users["e:" + em] = { id: a.id, salt: salt.toString("hex"), key: (await scrypt(pw, salt)).toString("hex"), fails: 0, until: 0 };
      a.email = em; log("email lié", a.id, "", "joueur"); dirty();
      return reply(c, op, { ok: true, email: em });
    }
    if (op === "login") {
      const em = String(m.email || "").trim().toLowerCase(), u = db.users["e:" + em], pw = String(m.password || "").slice(0, 100);
      if (u && u.until > now()) return bad(c, op, "Trop d'essais pour ce compte. Réessaie dans " + Math.ceil((u.until - now()) / 60000) + " min.");
      const salt = Buffer.from(u ? u.salt : "00".repeat(16), "hex"), k = await scrypt(pw, salt);   // même coût que le compte existe ou non
      if (!u || !crypto.timingSafeEqual(k, Buffer.from(u.key, "hex")) || !db.accounts[u.id]) {
        if (u && ++u.fails >= 5) { u.fails = 0; u.until = now() + 10 * 60000; dirty(); }
        return bad(c, op, "Email ou mot de passe incorrect.");
      }
      u.fails = 0; return login(c, op, db.accounts[u.id], m);
    }
    if (op === "google") {
      const gid = process.env.GOOGLE_CLIENT_ID;
      if (!gid) return bad(c, op, "La connexion Google n'est pas configurée sur le serveur.");
      const r = await fetch((process.env.GOOGLE_TOKENINFO_URL || "https://oauth2.googleapis.com/tokeninfo") + "?id_token=" + encodeURIComponent(String(m.token || "").slice(0, 4000)), { signal: AbortSignal.timeout(8000) });
      const j = r.ok ? await r.json() : null;
      if (!j || j.aud !== gid || !j.sub || !/^(https:\/\/)?accounts\.google\.com$/.test(j.iss || "") || +j.exp * 1000 < now()) return bad(c, op, "Connexion Google refusée.");
      const key = "g:" + j.sub, u = db.users[key];
      if (m.mode === "login") {
        if (!u || !db.accounts[u.id]) return bad(c, op, "Aucun compte n'est lié à ce Google. Sur ton ancien téléphone, ouvre Paramètres → Compte et lie-le d'abord.");
        return login(c, op, db.accounts[u.id], m, { gmail: j.email || "" });
      }
      const a = c.fid && db.accounts[c.fid];
      if (!a) return bad(c, op, "Pas encore connecté au serveur. Réessaie dans un instant.");
      if (u && u.id !== a.id) return bad(c, op, "Ce Google est déjà lié à un autre compte. Utilise « Me connecter » pour le retrouver.");
      if (a.gsub && a.gsub !== j.sub) return bad(c, op, "Un autre Google est déjà lié à ce compte.");
      a.gsub = j.sub; a.gmail = String(j.email || "").slice(0, 120); db.users[key] = { id: a.id, email: a.gmail };
      log("google lié", a.id, "", "joueur"); dirty();
      return reply(c, op, { ok: true, google: true, gmail: a.gmail });
    }
  } catch (e) { console.log("AUTH erreur " + e.message); bad(c, op, "Erreur serveur, réessaie."); }
}
function deleteAccount(c) {
  const a = c.fid && db.accounts[c.fid]; if (!a) return;
  for (const [k, u] of Object.entries(db.users)) if (u.id === a.id) delete db.users[k];
  for (const [k, r] of Object.entries(db.recovery)) if (r.id === a.id) delete db.recovery[k];
  delete db.accounts[a.id]; log("suppression par le joueur", a.id, "", "joueur"); dirty();
  for (const d of H.online(a.id)) d.fid = null;
  H.sendTo(c, { t: "deleted" });
}
function push(a) { for (const d of H.online(a.id)) H.sendTo(d, { t: "cloud", rev: a.rev, sv: a.sv, notes: a.notes }); }

/* ---------- administration ---------- */
const sessions = new Map(), tries = new Map();
const ADMIN_KEY = () => process.env.ADMIN_KEY || "";
function b32d(s) { const al = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"; let bits = ""; const out = []; for (const ch of String(s).toUpperCase().replace(/[^A-Z2-7]/g, "")) bits += al.indexOf(ch).toString(2).padStart(5, "0"); for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2)); return Buffer.from(out); }
function b32e(buf) { const al = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"; let bits = "", out = ""; for (const b of buf) bits += b.toString(2).padStart(8, "0"); for (let i = 0; i + 5 <= bits.length; i += 5) out += al[parseInt(bits.slice(i, i + 5), 2)]; return out; }
function totp(secret, step) { const buf = Buffer.alloc(8); buf.writeBigUInt64BE(BigInt(step)); const h = crypto.createHmac("sha1", b32d(secret)).update(buf).digest(), o = h[19] & 15; return String((((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1e6).padStart(6, "0"); }
function totpOk(code) { const s = process.env.ADMIN_TOTP; if (!s) return true; const st = Math.floor(now() / 30000); return [-1, 0, 1].some(d => totp(s, st + d) === String(code || "").replace(/\s/g, "")); }
const same = (a, b) => { const x = Buffer.from(sha(a)), y = Buffer.from(sha(b)); return crypto.timingSafeEqual(x, y); };
const ipOf = req => sha(String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.socket.remoteAddress);
function cookie(req, n) { const m = (req.headers.cookie || "").split(/;\s*/).find(x => x.startsWith(n + "=")); return m ? m.slice(n.length + 1) : ""; }
function session(req) {
  const s = sessions.get(cookie(req, "adm"));
  if (!s || s.exp < now() || s.ip !== ipOf(req)) return null;
  return s;
}
function json(res, code, o) { res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(o)); }
function body(req) { return new Promise(ok => { let d = ""; req.on("data", c => { d += c; if (d.length > 20000) req.destroy(); }); req.on("end", () => { try { ok(JSON.parse(d || "{}")); } catch (e) { ok({}); } }); req.on("error", () => ok({})); }); }
function summary(a) {
  const s = a.sv || {}, ban = banInfo(a.id, null);
  return { id: a.id, nick: nick(a), seen: a.seen, created: a.created, gold: s.gold || 0, xp: s.xp || 0, night: s.night || 0, flags: a.flags.length, banned: !!ban, perm: ban && ban.perm, hasSave: !!a.sv, ips: a.ips.length };
}
function detail(a) {
  const s = a.sv || {};
  return Object.assign(summary(a), {
    pages: s.pages || 0, streak: s.streak || 0, ravens: s.ravens || 0, skin: s.skin || "", owned: s.owned || [], feats: Object.keys(s.feats || {}), friends: (s.friends || []).length,
    email: a.email || "", google: a.gmail || (a.gsub ? "oui" : ""), flagList: a.flags.slice().reverse(), ban: a.ban, ipList: a.ips, snaps: a.snaps.map(x => ({ at: x.at, gold: x.sv.gold || 0, xp: x.sv.xp || 0, night: x.sv.night || 0, owned: (x.sv.owned || []).length })), notes: a.notes,
    online: H.online(a.id).length, history: db.adminlog.filter(l => l.id === a.id).slice(-30).reverse(), rev: a.rev
  });
}
async function api(req, res, url, q) {
  const s = session(req);
  if (!s) return json(res, 401, { error: "session" });
  if (req.headers["x-admin"] !== "1") return json(res, 403, { error: "csrf" });
  const get = req.method === "GET", b = get ? {} : await body(req);
  const acct = id => db.accounts[String(id || "").toUpperCase()];
  const reason = String(b.reason || "").slice(0, 200);
  if (url === "/admin/api/stats") {
    const all = Object.values(db.accounts), t = now();
    return json(res, 200, { accounts: all.length, today: all.filter(a => t - a.seen < 86400000).length, online: H.count(), banned: all.filter(a => banInfo(a.id, null)).length, flagged: all.filter(a => a.flags.length).length, ipbans: Object.keys(db.ipbans).length, storage: SB_URL ? (remoteOk ? "Supabase" : "Supabase INJOIGNABLE") : "disque (effacé à chaque mise à jour sur Render gratuit)", err: lastErr, totp: !!process.env.ADMIN_TOTP });
  }
  if (url === "/admin/api/accounts") {
    const t = String(q.get("q") || "").trim().toLowerCase(), f = q.get("f") || "";
    let all = Object.values(db.accounts);
    if (t) all = all.filter(a => a.id.toLowerCase().startsWith(t) || nick(a).toLowerCase().includes(t) || a.ips.some(i => i.startsWith(t)));
    if (f === "flag") all = all.filter(a => a.flags.length); if (f === "ban") all = all.filter(a => banInfo(a.id, null));
    all.sort((x, y) => y.seen - x.seen);
    return json(res, 200, { total: all.length, list: all.slice(0, 60).map(summary) });
  }
  if (url === "/admin/api/account") { const a = acct(q.get("id")); return a ? json(res, 200, detail(a)) : json(res, 404, { error: "inconnu" }); }
  if (url === "/admin/api/reports") {
    const bans = [...H.bans()].filter(([, t]) => t > now()).map(([id, t]) => ({ id, until: t }));
    return json(res, 200, { reports: H.reports().slice(-200).reverse(), bans, ipbans: Object.entries(db.ipbans).map(([ip, b]) => Object.assign({ ip }, b)) });
  }
  if (url === "/admin/api/log") return json(res, 200, { log: db.adminlog.slice(-300).reverse() });
  if (url === "/admin/api/backup") { res.writeHead(200, { "Content-Type": "application/json", "Content-Disposition": 'attachment; filename="minuit-sauvegarde-' + new Date().toISOString().slice(0, 10) + '.json"', "Cache-Control": "no-store" }); log("sauvegarde", "", "téléchargement"); return res.end(JSON.stringify(db)); }
  if (url === "/admin/api/totp-new") return json(res, 200, { secret: b32e(crypto.randomBytes(20)) });
  if (get) return json(res, 404, { error: "?" });

  if (url === "/admin/api/ipban") {
    const ip = String(b.ip || ""); if (!/^[a-f0-9]{8,64}$/.test(ip)) return json(res, 400, { error: "ip" });
    const min = Math.max(0, Math.min(525600, +b.minutes || 0)); db.ipbans[ip] = { at: now(), perm: !min, until: now() + min * 60000, reason };
    log("ban-ip", "", ip.slice(0, 10) + " " + (min ? min + " min" : "définitif") + " " + reason); dirty(); return json(res, 200, { ok: true });
  }
  if (url === "/admin/api/ipunban") { delete db.ipbans[String(b.ip || "")]; log("deban-ip", "", String(b.ip || "").slice(0, 10)); dirty(); return json(res, 200, { ok: true }); }
  const a = acct(b.id);
  if (!a) return json(res, 404, { error: "inconnu" });
  if (url === "/admin/api/ban") {
    const min = Math.max(0, Math.min(525600, +b.minutes || 0));
    a.ban = { at: now(), perm: !min, until: now() + min * 60000, reason };
    log("ban", a.id, (min ? min + " min" : "définitif") + " " + reason);
    for (const d of H.online(a.id)) tellBan(d, banInfo(a.id, null));
    if (b.ips) for (const ip of a.ips) db.ipbans[ip] = { at: now(), perm: !min, until: now() + min * 60000, reason: "lié à " + a.id };
    dirty(); return json(res, 200, { ok: true });
  }
  if (url === "/admin/api/unban") {
    a.ban = null; for (const ip of a.ips) if (db.ipbans[ip] && /^lié à /.test(db.ipbans[ip].reason || "")) delete db.ipbans[ip];
    log("deban", a.id, reason); dirty(); return json(res, 200, { ok: true });
  }
  if (url === "/admin/api/clearflags") { a.flags = []; log("alertes effacées", a.id, ""); dirty(); return json(res, 200, { ok: true }); }
  if (url === "/admin/api/recovery") {
    const code = Array.from(crypto.randomBytes(10), v => "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[v % 32]).join("");
    for (const [k, r] of Object.entries(db.recovery)) if (r.id === a.id || r.exp < now()) delete db.recovery[k];
    db.recovery[sha(code)] = { id: a.id, exp: now() + 48 * 3600000 };
    log("code de récupération", a.id, "valable 48 h"); dirty();
    return json(res, 200, { code: code.slice(0, 5) + "-" + code.slice(5) });
  }
  // les modifications ci-dessous touchent à la sauvegarde du joueur
  if (!a.sv) return json(res, 409, { error: "Ce compte n'a pas encore de sauvegarde en ligne (le joueur doit se connecter une fois)." });
  if (url === "/admin/api/gift") {
    const g = n => Math.max(0, Math.min(1e6, Math.floor(+n || 0)));
    const gold = g(b.gold), xp = g(b.xp), pages = g(b.pages), skins = (Array.isArray(b.skins) ? b.skins : String(b.skins || "").split(/[\s,;]+/)).map(x => String(x).trim()).filter(x => /^[a-zA-Z0-9_-]{1,30}$/.test(x)).slice(0, 20);
    if (!gold && !xp && !pages && !skins.length) return json(res, 400, { error: "Rien à offrir." });
    a.sv.gold = (a.sv.gold || 0) + gold; a.sv.xp = (a.sv.xp || 0) + xp; a.sv.pages = (a.sv.pages || 0) + pages;
    a.sv.owned = a.sv.owned || []; for (const k of skins) if (!a.sv.owned.includes(k)) a.sv.owned.push(k);
    const parts = []; if (gold) parts.push(gold + " pièces"); if (xp) parts.push(xp + " XP"); if (pages) parts.push(pages + " pages"); if (skins.length) parts.push(skins.length + " personnage(s)");
    a.notes.push({ at: now(), msg: "🎁 Cadeau : " + parts.join(", ") + (b.msg ? " — " + String(b.msg).slice(0, 160) : "") });
    a.rev++; log("cadeau", a.id, parts.join(", ") + " " + reason); push(a); dirty(); return json(res, 200, { ok: true });
  }
  if (url === "/admin/api/set") {
    const f = String(b.field || ""), v = Math.floor(+b.value);
    if (!NUM.includes(f) || !isFinite(v) || v < 0 || v > 1e7) return json(res, 400, { error: "valeur" });
    const old = a.sv[f]; a.sv[f] = v; a.rev++;
    log("modification", a.id, f + " : " + old + " → " + v + " " + reason); push(a); dirty(); return json(res, 200, { ok: true });
  }
  if (url === "/admin/api/note") {
    const msg = String(b.msg || "").slice(0, 200); if (!msg) return json(res, 400, { error: "vide" });
    a.notes.push({ at: now(), msg }); log("message", a.id, msg); push(a); dirty(); return json(res, 200, { ok: true });
  }
  if (url === "/admin/api/restore") {
    const sn = a.snaps[+b.index]; if (!sn) return json(res, 404, { error: "introuvable" });
    a.snaps.push({ at: now(), sv: a.sv }); if (a.snaps.length > 8) a.snaps.shift();
    a.sv = JSON.parse(JSON.stringify(sn.sv)); a.rev++; a.notes.push({ at: now(), msg: "🛠️ Ta sauvegarde a été restaurée par l'équipe." });
    log("restauration", a.id, "sauvegarde du " + new Date(sn.at).toISOString() + " " + reason); push(a); dirty(); return json(res, 200, { ok: true });
  }
  return json(res, 404, { error: "?" });
}

async function route(req, res) {
  const u = new URL(req.url, "http://x"), url = u.pathname.replace(/\/+$/, "") || "/";
  res.setHeader("X-Frame-Options", "DENY"); res.setHeader("Referrer-Policy", "no-referrer"); res.setHeader("X-Content-Type-Options", "nosniff");
  if (!ADMIN_KEY()) { res.writeHead(404); return res.end(); }
  if (url === "/admin/login" && req.method === "POST") {
    const ip = ipOf(req), t = tries.get(ip) || { n: 0, until: 0 };
    if (t.until > now()) return json(res, 429, { error: "Trop d'essais. Réessaie dans " + Math.ceil((t.until - now()) / 60000) + " min." });
    const b = await body(req);
    if (typeof b.key === "string" && same(b.key, ADMIN_KEY()) && totpOk(b.code)) {
      tries.delete(ip);
      const id = crypto.randomBytes(24).toString("hex"); sessions.set(id, { exp: now() + 2 * 3600000, ip });
      if (sessions.size > 50) for (const [k, s] of sessions) if (s.exp < now()) sessions.delete(k);
      res.setHeader("Set-Cookie", "adm=" + id + "; HttpOnly; SameSite=Strict; Path=/admin; Max-Age=7200" + (req.headers["x-forwarded-proto"] === "https" ? "; Secure" : ""));
      log("connexion", "", "ok", "admin"); return json(res, 200, { ok: true });
    }
    t.n++; if (t.n >= 5) { t.until = now() + 15 * 60000; t.n = 0; } tries.set(ip, t);
    console.log("ADMIN ECHEC DE CONNEXION " + ip.slice(0, 8));
    return json(res, 401, { error: "Identifiants incorrects." });
  }
  if (url === "/admin/logout") { sessions.delete(cookie(req, "adm")); res.setHeader("Set-Cookie", "adm=; Path=/admin; Max-Age=0"); return json(res, 200, { ok: true }); }
  if (url.startsWith("/admin/api/")) return api(req, res, url, u.searchParams);
  if (url === "/admin") { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'" }); return res.end(PAGE); }
  res.writeHead(404); res.end();
}

const PAGE = `<!doctype html><html lang=fr><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><meta name=robots content=noindex><title>Administration</title>
<style>
:root{color-scheme:dark}*{box-sizing:border-box}body{margin:0;font:15px system-ui,sans-serif;background:#14101c;color:#eee}
header{display:flex;gap:8px;align-items:center;padding:10px 12px;background:#221a33;position:sticky;top:0;z-index:5;flex-wrap:wrap}
header b{flex:1;color:#ffd86b}main{padding:12px;max-width:900px;margin:auto}
button,input,select,textarea{font:inherit;color:#eee;background:#2c2342;border:1px solid #4a3d6b;border-radius:8px;padding:9px 11px}
button{cursor:pointer;background:#3a2d5c}button.red{background:#7a2230;border-color:#a33}button.grn{background:#1f5a3a;border-color:#3a8}button.sm{padding:5px 9px;font-size:13px}
input,select,textarea{width:100%;margin:3px 0}.row{display:flex;gap:8px;flex-wrap:wrap}.row>*{flex:1;min-width:120px}
.card{background:#1d1630;border:1px solid #3a2d5c;border-radius:12px;padding:12px;margin:10px 0}
.kpi{display:grid;grid-template-columns:repeat(auto-fill,minmax(120px,1fr));gap:8px}.kpi div{background:#1d1630;border:1px solid #3a2d5c;border-radius:10px;padding:8px}.kpi b{display:block;font-size:20px;color:#ffd86b}
table{width:100%;border-collapse:collapse}td,th{padding:6px;border-bottom:1px solid #3a2d5c;text-align:left;font-size:13px;vertical-align:top}
.tag{display:inline-block;padding:1px 7px;border-radius:9px;font-size:12px;background:#4a3d6b;margin:1px}.tag.r{background:#7a2230}.tag.o{background:#8a5a14}.tag.g{background:#1f5a3a}
.hit{cursor:pointer}.hit:hover{background:#2c2342}small,.mut{color:#a99bc8}h3{margin:14px 0 6px}.err{color:#ff8a8a}.ok{color:#8aff9a}pre{white-space:pre-wrap;word-break:break-all;background:#0e0a16;padding:8px;border-radius:8px}
</style><body><div id=app></div><script>
var $=function(s){return document.querySelector(s)};
function h(tag,attrs,kids){var e=document.createElement(tag);for(var k in (attrs||{})){if(k==="on")for(var ev in attrs.on)e.addEventListener(ev,attrs.on[ev]);else if(k==="cls")e.className=attrs[k];else e.setAttribute(k,attrs[k])}
 (kids||[]).forEach(function(c){if(c==null)return;e.appendChild(typeof c==="object"?c:document.createTextNode(String(c)))});return e}
function T(s,c){return h("span",{cls:c||""},[s])}
function D(t){return t?new Date(t).toLocaleString("fr-FR",{timeZone:"Europe/Paris"}):"—"}
function ago(t){var s=(Date.now()-t)/1000;return s<90?"à l'instant":s<5400?Math.round(s/60)+" min":s<129600?Math.round(s/3600)+" h":Math.round(s/86400)+" j"}
function call(path,body){var o={method:body?"POST":"GET",headers:{"X-Admin":"1"}};if(body){o.headers["Content-Type"]="application/json";o.body=JSON.stringify(body)}
 return fetch(path,o).then(function(r){if(r.status===401){login();throw new Error("session")}return r.json().then(function(j){if(!r.ok)throw new Error(j.error||r.status);return j})})}
function login(msg){var app=$("#app");app.innerHTML="";var k=h("input",{type:"password",placeholder:"Mot de passe administrateur",autocomplete:"current-password"}),c=h("input",{placeholder:"Code à 6 chiffres (si activé)",inputmode:"numeric",autocomplete:"one-time-code"}),e=h("div",{cls:"err"},[msg||""]);
 function go(){fetch("/admin/login",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({key:k.value,code:c.value})}).then(function(r){return r.json().then(function(j){if(r.ok)start();else e.textContent=j.error||"Erreur"})})}
 k.addEventListener("keydown",function(ev){if(ev.key==="Enter")go()});c.addEventListener("keydown",function(ev){if(ev.key==="Enter")go()});
 app.appendChild(h("main",{},[h("h2",{},["🔐 Administration"]),k,c,h("button",{on:{click:go}},["Entrer"]),e]))}
var tab="accounts",sel=null;
function start(){var app=$("#app");app.innerHTML="";
 var bar=h("header",{},[h("b",{},["Minuit au Manoir · admin"])]);
 [["accounts","👥 Comptes"],["reports","🚩 Signalements"],["log","📜 Journal"],["sec","🛡️ Sécurité"]].forEach(function(t){bar.appendChild(h("button",{cls:"sm",on:{click:function(){tab=t[0];sel=null;draw()}}},[t[1]]))});
 bar.appendChild(h("button",{cls:"sm",on:{click:function(){fetch("/admin/logout",{method:"POST",headers:{"X-Admin":"1"}}).then(function(){login()})}}},["Quitter"]));
 app.appendChild(bar);app.appendChild(h("main",{id:"main"}));draw()}
function draw(){var m=$("#main");m.innerHTML="";({accounts:pAccounts,reports:pReports,log:pLog,sec:pSec})[tab](m)}
function flash(el,t,bad){var s=h("div",{cls:bad?"err":"ok"},[t]);el.appendChild(s);setTimeout(function(){s.remove()},4000)}
function pAccounts(m){
 if(sel)return pDetail(m);
 call("/admin/api/stats").then(function(s){var k=h("div",{cls:"kpi"},[["Comptes",s.accounts],["Actifs 24 h",s.today],["En ligne",s.online],["Bannis",s.banned],["Alertes",s.flagged]].map(function(x){return h("div",{},[h("b",{},[x[1]]),x[0]])}));m.insertBefore(k,m.firstChild);
  if(/disque/.test(s.storage)||s.err)m.insertBefore(h("div",{cls:"card err"},["Stockage : "+s.storage+(s.err?" · "+s.err:"")]),k.nextSibling)});
 var q=h("input",{placeholder:"Chercher : code ami, pseudo ou empreinte IP"}),f=h("select",{},[h("option",{value:""},["Tous"]),h("option",{value:"flag"},["Avec alertes"]),h("option",{value:"ban"},["Bannis"])]),box=h("div");
 function load(){call("/admin/api/accounts?q="+encodeURIComponent(q.value)+"&f="+f.value).then(function(r){box.innerHTML="";
  var t=h("table",{},[h("tr",{},["Code","Pseudo","Vu","Or","XP","Nuit",""].map(function(x){return h("th",{},[x])}))]);
  r.list.forEach(function(a){var tr=h("tr",{cls:"hit",on:{click:function(){sel=a.id;draw()}}},[h("td",{},[a.id]),h("td",{},[a.nick||"—"]),h("td",{},[ago(a.seen)]),h("td",{},[a.gold]),h("td",{},[a.xp]),h("td",{},[a.night]),h("td",{},[a.banned?h("span",{cls:"tag r"},[a.perm?"banni":"suspendu"]):null,a.flags?h("span",{cls:"tag o"},["⚠"+a.flags]):null,a.hasSave?null:h("span",{cls:"tag"},["sans sauv."])])]);t.appendChild(tr)});
  box.appendChild(h("small",{},[r.total+" compte(s)"+(r.total>60?" (60 affichés)":"")]));box.appendChild(t)})}
 q.addEventListener("input",function(){clearTimeout(q._t);q._t=setTimeout(load,250)});f.addEventListener("change",load);
 m.appendChild(h("div",{cls:"row"},[q,f]));m.appendChild(box);load()}
function field(label,el){return h("label",{},[h("small",{},[label]),el])}
function pDetail(m){
 m.appendChild(h("button",{cls:"sm",on:{click:function(){sel=null;draw()}}},["← Retour"]));
 call("/admin/api/account?id="+sel).then(function(a){
  var msg=h("div");
  function act(path,body,ok){return call(path,body).then(function(r){flash(msg,ok||"Fait ✔");return r}).then(function(r){setTimeout(function(){draw()},700);return r}).catch(function(e){flash(msg,e.message,1)})}
  m.appendChild(h("h2",{},[a.nick||"Sans pseudo",T("  "+a.id,"mut")]));
  var tags=h("div");if(a.banned)tags.appendChild(h("span",{cls:"tag r"},[a.perm?"BANNI DÉFINITIVEMENT":"SUSPENDU jusqu'au "+D(a.ban.until)]));if(a.online)tags.appendChild(h("span",{cls:"tag g"},["en ligne"]));if(!a.hasSave)tags.appendChild(h("span",{cls:"tag"},["pas de sauvegarde"]));m.appendChild(tags);if(a.email||a.google)m.appendChild(h("div",{},[T("Connexion liée : "+(a.email?"email "+a.email:"")+(a.email&&a.google?" · ":"")+(a.google?"Google "+a.google:""),"mut")]));
  m.appendChild(h("div",{cls:"card"},[h("div",{cls:"kpi"},[["Or",a.gold],["XP",a.xp],["Pages",a.pages],["Nuit",a.night],["Série",a.streak],["Corbeaux",a.ravens],["Amis",a.friends],["Persos",a.owned.length]].map(function(x){return h("div",{},[h("b",{},[x[1]]),x[0]])})),
   h("small",{},["Créé le "+D(a.created)+" · vu "+ago(a.seen)+" · personnage actuel : "+(a.skin||"—")+" · "+a.ips+" appareil(s)/réseau(x) · version "+a.rev]),h("br"),h("small",{},["Persos : "+(a.owned.join(", ")||"—")]),h("br"),h("small",{},["Succès : "+(a.feats.join(", ")||"—")])]));
  m.appendChild(msg);
  if(a.flagList.length){var c=h("div",{cls:"card"},[h("h3",{},["⚠ Alertes de triche possible"])]);a.flagList.forEach(function(f){c.appendChild(h("div",{},[T(D(f.at)+" · ","mut"),T(f.type+" "),T(f.detail,"mut")]))});c.appendChild(h("button",{cls:"sm",on:{click:function(){act("/admin/api/clearflags",{id:a.id})}}},["Effacer les alertes"]));m.appendChild(c)}
  // cadeau
  var gold=h("input",{type:"number",min:0,placeholder:"Pièces"}),xp=h("input",{type:"number",min:0,placeholder:"XP"}),pg=h("input",{type:"number",min:0,placeholder:"Pages"}),sk=h("input",{placeholder:"Identifiants de personnages, séparés par des virgules"}),gm=h("input",{placeholder:"Message pour le joueur (facultatif)"});
  m.appendChild(h("div",{cls:"card"},[h("h3",{},["🎁 Offrir un cadeau"]),h("div",{cls:"row"},[gold,xp,pg]),sk,gm,h("button",{cls:"grn",on:{click:function(){act("/admin/api/gift",{id:a.id,gold:gold.value,xp:xp.value,pages:pg.value,skins:sk.value,msg:gm.value},"Cadeau envoyé (reçu à sa prochaine connexion ou tout de suite s'il est en ligne)")}}},["Offrir"])]));
  // correction
  var fld=h("select",{},[["gold","Pièces"],["xp","XP"],["pages","Pages"],["night","Nuit"],["streak","Série"],["ravens","Corbeaux"]].map(function(x){return h("option",{value:x[0]},[x[1]])})),val=h("input",{type:"number",min:0,placeholder:"Nouvelle valeur"}),why=h("input",{placeholder:"Raison (gardée dans le journal)"});
  m.appendChild(h("div",{cls:"card"},[h("h3",{},["✏️ Corriger une valeur (récupération, triche…)"]),h("div",{cls:"row"},[fld,val]),why,h("button",{on:{click:function(){act("/admin/api/set",{id:a.id,field:fld.value,value:val.value,reason:why.value})}}},["Appliquer"])]));
  // message
  var nt=h("input",{placeholder:"Message affiché au joueur à sa prochaine connexion"});
  m.appendChild(h("div",{cls:"card"},[h("h3",{},["💬 Message au joueur"]),nt,h("button",{on:{click:function(){act("/admin/api/note",{id:a.id,msg:nt.value})}}},["Envoyer"])]));
  // récupération
  var rc=h("div");
  m.appendChild(h("div",{cls:"card"},[h("h3",{},["🔑 Récupération de compte"]),h("small",{},["Un joueur a perdu ses données ? Génère un code, donne-le lui : il le saisit dans « Amis » → « Récupérer mon compte » et retrouve tout. Valable 48 h, à usage unique."]),h("br"),h("button",{on:{click:function(){call("/admin/api/recovery",{id:a.id}).then(function(r){rc.innerHTML="";rc.appendChild(h("pre",{},[r.code]))}).catch(function(e){flash(msg,e.message,1)})}}},["Générer un code"]),rc]));
  // sauvegardes
  if(a.snaps.length){var c2=h("div",{cls:"card"},[h("h3",{},["🕑 Sauvegardes automatiques"])]);a.snaps.forEach(function(s,i){c2.appendChild(h("div",{cls:"row"},[T(D(s.at)+" — or "+s.gold+", XP "+s.xp+", nuit "+s.night+", "+s.owned+" persos"),h("button",{cls:"sm",on:{click:function(){if(confirm("Restaurer cette sauvegarde ?"))act("/admin/api/restore",{id:a.id,index:i,reason:why.value})}}},["Restaurer"])]))});m.appendChild(c2)}
  // ban
  var mins=h("select",{},[["60","1 heure"],["1440","1 jour"],["10080","1 semaine"],["43200","30 jours"],["0","Définitif"]].map(function(x){return h("option",{value:x[0]},[x[1]])})),br=h("input",{placeholder:"Motif (visible par le joueur)"}),ip=h("input",{type:"checkbox"});
  var bc=h("div",{cls:"card"},[h("h3",{},["🔨 Sanction"])]);
  if(a.banned)bc.appendChild(h("div",{},[h("div",{},["Motif actuel : "+(a.ban&&a.ban.reason||"—")]),h("button",{cls:"grn",on:{click:function(){act("/admin/api/unban",{id:a.id})}}},["Lever la sanction"])]));
  else{bc.appendChild(mins);bc.appendChild(br);bc.appendChild(h("label",{},[ip," bannir aussi ses réseaux connus (risque de toucher un autre joueur au même foyer)"]));bc.appendChild(h("button",{cls:"red",on:{click:function(){if(confirm("Bannir "+(a.nick||a.id)+" ?"))act("/admin/api/ban",{id:a.id,minutes:mins.value,reason:br.value,ips:ip.checked})}}},["Bannir"]))}
  m.appendChild(bc);
  if(a.ipList.length)m.appendChild(h("div",{cls:"card"},[h("h3",{},["Réseaux (empreintes anonymisées)"]),h("small",{},[a.ipList.map(function(x){return x.slice(0,10)}).join(" · ")+" — pour chercher d'autres comptes sur le même réseau, tape l'empreinte dans la recherche."])]));
  if(a.history.length){var c3=h("div",{cls:"card"},[h("h3",{},["Historique des actions"])]);a.history.forEach(function(l){c3.appendChild(h("div",{},[T(D(l.at)+" · ","mut"),T(l.action+" "),T(l.detail,"mut")]))});m.appendChild(c3)}
 }).catch(function(e){if(e.message!=="session")m.appendChild(h("div",{cls:"err"},[e.message]))})}
function pReports(m){call("/admin/api/reports").then(function(r){
 m.appendChild(h("h3",{},["Exclusions automatiques en cours"]));r.bans.forEach(function(b){m.appendChild(h("div",{cls:"hit",on:{click:function(){tab="accounts";sel=b.id;draw()}}},[b.id+" jusqu'au "+D(b.until)]))});if(!r.bans.length)m.appendChild(h("small",{},["Aucune"]));
 m.appendChild(h("h3",{},["Bannissements de réseau"]));r.ipbans.forEach(function(b){m.appendChild(h("div",{},[b.ip.slice(0,12)+" · "+(b.perm?"définitif":"jusqu'au "+D(b.until))+" · "+(b.reason||""),h("button",{cls:"sm",on:{click:function(){call("/admin/api/ipunban",{ip:b.ip}).then(draw)}}},["Lever"])]))});if(!r.ipbans.length)m.appendChild(h("small",{},["Aucun"]));
 m.appendChild(h("h3",{},["Signalements ("+r.reports.length+")"]));var t=h("table",{},[h("tr",{},["Date","Signalé","Pseudo","Motif","Par"].map(function(x){return h("th",{},[x])}))]);
 r.reports.forEach(function(x){t.appendChild(h("tr",{cls:"hit",on:{click:function(){tab="accounts";sel=x.target;draw()}}},[h("td",{},[D(x.at)]),h("td",{},[x.target]),h("td",{},[x.name]),h("td",{},[x.reason]),h("td",{},[x.by])]))});m.appendChild(t)})}
function pLog(m){call("/admin/api/log").then(function(r){var t=h("table",{},[h("tr",{},["Date","Action","Compte","Détail"].map(function(x){return h("th",{},[x])}))]);r.log.forEach(function(l){t.appendChild(h("tr",{},[h("td",{},[D(l.at)]),h("td",{},[l.action]),h("td",{},[l.id]),h("td",{},[l.detail])]))});m.appendChild(t)})}
function pSec(m){call("/admin/api/stats").then(function(s){
 m.appendChild(h("div",{cls:"card"},[h("h3",{},["Stockage"]),h("div",{},[s.storage]),s.err?h("div",{cls:"err"},[s.err]):null,h("br"),h("a",{href:"/admin/api/backup",style:"color:#ffd86b"},["⬇ Télécharger une sauvegarde complète"]),h("br"),h("small",{},["Garde-la : elle contient tous les comptes. (Le lien ne marche que connecté.)"])]));
 var out=h("div");m.appendChild(h("div",{cls:"card"},[h("h3",{},["Double authentification : "+(s.totp?"ACTIVÉE ✔":"non activée ⚠")]),h("small",{},["Génère une clé, ajoute-la dans une appli d'authentification (Google Authenticator, Aegis…) avec « saisir une clé de configuration », puis colle-la dans la variable ADMIN_TOTP de Render. Ensuite, la connexion demandera le mot de passe ET le code."]),h("br"),h("button",{on:{click:function(){call("/admin/api/totp-new").then(function(r){out.innerHTML="";out.appendChild(h("pre",{},[r.secret]));out.appendChild(h("small",{},["Ne la montre à personne. Variable Render : ADMIN_TOTP = cette clé."]))})}}},["Générer une clé"]),out]))})}
fetch("/admin/api/stats",{headers:{"X-Admin":"1"}}).then(function(r){r.status===401?login():start()});
</script></html>`;

module.exports = {
  init: h2 => { H = Object.assign(H, h2); },
  load, flush, hello, save, ackNotes, recover, route, auth, deleteAccount,
  banned: (fid, ip) => banInfo(fid, ip), tellBan,
  has: id => !!db.accounts[id]
};
