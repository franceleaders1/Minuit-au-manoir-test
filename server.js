// Serveur de Minuit au Manoir : sert le jeu et relaie les messages entre les joueurs d'un même code.
// Aucune dépendance à installer.
"use strict";
const http = require("http"), fs = require("fs"), path = require("path"), crypto = require("crypto"), zlib = require("zlib");
let GZ = null;
const acc = require("./accounts");
const PORT = process.env.PORT || 3000, MAX = 256 * 1024;
const PAGE = ["index.html", "Minuit_au_Manoir_meilleur.html"].map(f => path.join(__dirname, f)).find(f => fs.existsSync(f));
const clients = new Set();

const server = http.createServer((req, res) => {
  const url = req.url.split("?")[0];
  if (url === "/admin" || url.startsWith("/admin/")) return acc.route(req, res).catch(() => { try { res.writeHead(500); res.end(); } catch (e) {} });
  if (url === "/" || url === "/index.html") {
    if (!PAGE) { res.writeHead(500); return res.end("index.html manquant"); }
    const st = fs.statSync(PAGE);
    if (!GZ || GZ.t !== st.mtimeMs) GZ = { t: st.mtimeMs, buf: zlib.gzipSync(fs.readFileSync(PAGE), { level: 9 }) };
    if (/\bgzip\b/.test(req.headers["accept-encoding"] || "")) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache", "Content-Encoding": "gzip", "Vary": "Accept-Encoding", "Content-Length": GZ.buf.length });
      return res.end(GZ.buf);
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" });
    return fs.createReadStream(PAGE).pipe(res);
  }
  if (url === "/signalements") return adminPage(req, res);
  res.writeHead(404); res.end();
});

function frame(op, data) {
  const n = data.length;
  const head = n < 126 ? Buffer.from([0x80 | op, n])
    : n < 65536 ? Buffer.from([0x80 | op, 126, n >> 8, n & 255])
    : Buffer.concat([Buffer.from([0x80 | op, 127, 0, 0, 0, 0]), Buffer.from([n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255])]);
  return Buffer.concat([head, data]);
}
function relay(from, text) {
  const out = frame(1, Buffer.from(text));
  for (const c of clients) if (c !== from && c.room === from.room && c.socket.writable) c.socket.write(out);
}
/* ---------- Amis : le serveur transmet les demandes et garde celles des absents ---------- */
const secrets = new Map();   // code ami -> empreinte de la clé de son propriétaire
const boxes = new Map();     // code ami -> messages en attente (un par expéditeur)
const FID = /^[A-Z0-9]{6}$/;
let seq = 0;
const sendTo = (c, m) => { if (c.socket.writable) c.socket.write(frame(1, Buffer.from(JSON.stringify(m)))); };
const online = id => [...clients].filter(c => c.fid === id);
function friends(c, m) {
  if (m.t === "hello") {
    acc.hello(c, m);
    if (c.fid) for (const x of (boxes.get(c.fid) || new Map()).values()) sendTo(c, x);
    return;
  }
  if (m.t === "register" || m.t === "login" || m.t === "google") { acc.auth(c, m).then(() => { if (c.fid) for (const x of (boxes.get(c.fid) || new Map()).values()) sendTo(c, x); }); return; }
  if (m.t === "delacct") return acc.deleteAccount(c);
  if (m.t === "recover") { acc.recover(c, m); if (c.fid) for (const x of (boxes.get(c.fid) || new Map()).values()) sendTo(c, x); return; }
  if (!c.fid) return;
  if (m.t === "save") return acc.save(c, m);
  if (m.t === "notesok") return acc.ackNotes(c);
  if (m.t === "who" && Array.isArray(m.ids)) return sendTo(c, { t: "who", online: m.ids.slice(0, 100).filter(id => online(id).length) });
  if (m.t === "ack") {
    const box = boxes.get(c.fid), x = box && box.get(m.from);
    if (x && x.seq === m.seq) box.delete(m.from);
    return;
  }
  if (m.t === "finv" && FID.test(m.to) && /^[A-Z0-9]{1,8}$/.test(m.code)) {
    // invitation dans un salon : seulement vers un joueur connecté, jamais gardée
    for (const d of online(m.to)) sendTo(d, { t: "finv", from: c.fid, n: String(m.n || "").slice(0, 16), code: m.code });
    return;
  }
  if (!["freq", "fans", "fdel", "fcancel"].includes(m.t) || !FID.test(m.to) || m.to === c.fid) return;
  if (!boxes.has(m.to)) { if (boxes.size >= 5000) return; boxes.set(m.to, new Map()); }
  const box = boxes.get(m.to);
  if (box.size >= 50 && !box.has(c.fid)) return;
  const out = { t: m.t, from: c.fid, n: String(m.n || "").slice(0, 16), skin: String(m.skin || "").slice(0, 20), ok: !!m.ok, seq: ++seq };
  box.set(c.fid, out);
  for (const d of online(m.to)) sendTo(d, out);
}

/* ---------- Recherche de partie avec des inconnus ---------- */
const WAIT = +process.env.MATCH_WAIT || 20000, SEATS = 10;
const publics = new Map();   // code "*XXXX" -> { map, started, deadline, coming: id -> expiration }
const inRoom = code => [...clients].filter(c => c.room === code);
// joueurs présents + ceux à qui on vient d'attribuer la salle et qui n'y sont pas encore
function taken(code, r) {
  const here = new Set(inRoom(code).map(c => c.id));
  for (const [id, until] of r.coming) if (here.has(id) || until < Date.now()) r.coming.delete(id);
  return here.size + r.coming.size;
}
function find(c, m) {
  const me = fidOf(m.id), until = bans.get(me), ab = acc.banned(c.fid || me, c.ip);
  if (ab) return acc.tellBan(c, ab);
  if (until > Date.now()) return sendTo(c, { t: "banned", minutes: Math.ceil((until - Date.now()) / 60000) });
  const mine = new Set((Array.isArray(m.block) ? m.block : []).slice(0, 200).filter(x => typeof x === "string" && FID.test(x)));
  if (blocks.size < 20000 || blocks.has(me)) blocks.set(me, mine);
  // jamais deux joueurs dont l'un a bloqué l'autre
  const clash = (code, r) => [...inRoom(code).map(x => x.id), ...r.coming.keys()].map(fidOf).some(o => mine.has(o) || (blocks.get(o) || new Set()).has(me));
  let best = null, most = -1;
  for (const [code, r] of publics) {
    const n = taken(code, r);
    if (!r.started && n < SEATS && n > most && !clash(code, r)) { best = code; most = n; }
  }
  if (!best) {
    if (publics.size >= 500) return;
    do best = "*" + crypto.randomBytes(3).toString("hex").toUpperCase(); while (publics.has(best));
    publics.set(best, { map: m.map >= 1 && m.map <= 15 ? m.map | 0 : 0, started: false, deadline: 0, coming: new Map(), seen: new Map() });
  }
  const r = publics.get(best);
  r.coming.set(m.id, Date.now() + 8000);
  sendTo(c, { t: "match", code: best, map: r.map });
}
setInterval(() => {
  const now = Date.now();
  for (const [code, r] of publics) {
    const all = inRoom(code);
    if (!taken(code, r)) { publics.delete(code); continue; }
    if (r.started) continue;
    // le compte à rebours démarre à 2 joueurs ; salle pleine : départ presque immédiat
    if (all.length < 2) r.deadline = 0;
    else r.deadline = Math.min(r.deadline || now + WAIT, all.length >= SEATS ? now + 3000 : Infinity);
    const left = r.deadline ? Math.max(0, Math.ceil((r.deadline - now) / 1000)) : -1;
    // un seul joueur désigné pour lancer : actif de préférence, remplacé s'il ne lance pas en 6 s
    const ids = all.map(c => c.id).sort();
    const active = all.filter(c => now - c.last < 2500).map(c => c.id).sort();
    const stuck = left === 0 && r.zero && now - r.zero > 6000;
    if (!ids.includes(r.host) || stuck || (active.length && !active.includes(r.host))) {
      const pool = (active.length ? active : ids).filter(i => !stuck || i !== r.host);
      r.host = pool[0] || ids[0];
      r.zero = 0;
    }
    if (left !== 0) r.zero = 0; else r.zero = r.zero || now;
    for (const c of all) sendTo(c, { t: "mm", room: code, id: "@srv", n: all.length, left, host: r.host, ids });
  }
}, 1000);

/* ---------- Signalements ---------- */
const LIMIT = +process.env.REPORT_LIMIT || 3, DAY = 86400000;
const BAN_MINUTES = +process.env.BAN_MINUTES || 2;   // durée de l'exclusion (à augmenter plus tard si besoin)
const REASONS = { insulte: "Insultes ou harcèlement", choquant: "Propos sexuels ou choquants", pseudo: "Pseudo inapproprié", triche: "Triche", autre: "Autre" };
const reports = [], bans = new Map(), blocks = new Map();   // en mémoire : effacés au redémarrage (les journaux gardent une trace)
const fidOf = id => String(id).slice(0, 6);
const hash = x => crypto.createHash("sha256").update(String(x)).digest("hex");
function report(c, m) {
  const r = publics.get(c.room), answer = ok => sendTo(c, { t: "reported", id: "@srv", room: c.room, ok });
  if (!r || m.room !== c.room || typeof m.target !== "string" || !Object.hasOwn(REASONS, m.reason)) return answer(false);
  const by = fidOf(c.id), target = fidOf(m.target), seen = r.seen.get(target);
  // on ne peut signaler que quelqu'un qu'on a réellement croisé dans cette salle
  if (!seen || !r.seen.has(by) || by === target || (c.reports = (c.reports || 0) + 1) > 20) return answer(false);
  const now = Date.now();
  if (reports.some(x => x.by === by && x.target === target && now - x.at < DAY)) return answer(true);
  const x = { at: now, by, ip: c.ip, target, name: seen.n, reason: m.reason, room: c.room };
  reports.push(x); if (reports.length > 2000) reports.shift();
  console.log("SIGNALEMENT " + JSON.stringify({ date: new Date(now).toISOString(), par: by, contre: target, pseudo: x.name, motif: REASONS[x.reason] }));
  // plusieurs personnes différentes en 24 h : exclusion temporaire de la recherche de partie
  const recent = reports.filter(o => o.target === target && now - o.at < DAY);
  if (new Set(recent.map(o => o.by)).size >= LIMIT && new Set(recent.map(o => o.ip)).size >= LIMIT && !(bans.get(target) > now)) {
    bans.set(target, now + BAN_MINUTES * 60000);
    console.log("EXCLUSION " + BAN_MINUTES + " min " + target);
  }
  answer(true);
}
// page de suivi : https://ton-site/signalements (mot de passe = variable ADMIN_KEY)
function adminPage(req, res) {
  const key = process.env.ADMIN_KEY;
  if (!key) { res.writeHead(404); return res.end(); }
  const given = Buffer.from((req.headers.authorization || "").replace(/^Basic /, ""), "base64").toString().split(":").slice(1).join(":");
  if (hash(given) !== hash(key)) { res.writeHead(401, { "WWW-Authenticate": 'Basic realm="Signalements", charset="UTF-8"' }); return res.end(); }
  const esc = v => String(v).replace(/[&<>"']/g, ch => "&#" + ch.charCodeAt(0) + ";");
  const date = t => new Date(t).toLocaleString("fr-FR", { timeZone: "Europe/Paris" });
  const row = cells => "<tr>" + cells.map(v => "<td>" + esc(v) + "</td>").join("") + "</tr>";
  const banned = [...bans].filter(([, t]) => t > Date.now());
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end("<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width'><title>Signalements</title><style>body{font:14px system-ui;margin:16px}table{border-collapse:collapse;width:100%}td,th{border:1px solid #ccc;padding:5px;text-align:left}</style>"
    + "<h2>Exclusions en cours (" + banned.length + ")</h2><table><tr><th>Joueur</th><th>Jusqu'au</th></tr>" + banned.map(([f, t]) => row([f, date(t)])).join("") + "</table>"
    + "<h2>Signalements (" + reports.length + ")</h2><table><tr><th>Date</th><th>Signalé</th><th>Pseudo</th><th>Motif</th><th>Par</th></tr>"
    + [...reports].reverse().map(x => row([date(x.at), x.target, x.name, REASONS[x.reason], x.by])).join("") + "</table>");
}

function drop(c) {
  if (!clients.delete(c)) return;
  if (c.room) relay(c, JSON.stringify({ t: "left", id: c.id, room: c.room }));
  c.socket.destroy();
}

server.on("upgrade", (req, socket) => {
  const key = req.headers["sec-websocket-key"];
  if (req.url.split("?")[0] !== "/salon" || !key) return socket.destroy();
  const accept = crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n");
  socket.setNoDelay(true);
  const ip = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || socket.remoteAddress;
  const c = { socket, room: null, id: null, alive: true, ip: hash(ip) };
  clients.add(c);
  let buf = Buffer.alloc(0), parts = [], size = 0;
  socket.on("data", d => {
    c.alive = true;
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 2) {
      const fin = buf[0] & 0x80, op = buf[0] & 15, masked = buf[1] & 0x80;
      let len = buf[1] & 127, at = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); at = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); at = 10; }
      if (!masked || len > MAX) return drop(c);
      if (buf.length < at + 4 + len) return;
      const mask = buf.subarray(at, at + 4), data = Buffer.from(buf.subarray(at + 4, at + 4 + len));
      for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
      buf = buf.subarray(at + 4 + len);
      if (op === 8) return drop(c);
      if (op === 9) { socket.write(frame(10, data)); continue; }
      if (op === 10) continue;
      parts.push(data); size += data.length;
      if (size > MAX) return drop(c);
      if (!fin) continue;
      const text = Buffer.concat(parts).toString("utf8"); parts = []; size = 0;
      try {
        const m = JSON.parse(text);
        if (typeof m.room !== "string" || typeof m.id !== "string") continue;
        if (m.room === "@amis") { friends(c, m); continue; }
        if (m.room === "@match") { if (m.t === "find") find(c, m); continue; }
        if (m.t === "mm" || m.t === "reported" || m.t === "banned" || m.t === "cloud" || m.t === "saved") continue;
        { const ab = acc.banned(c.fid || fidOf(m.id), c.ip); if (ab) { acc.tellBan(c, ab); continue; } }   // réservés au serveur
        if (m.t === "flag") { report(c, m); continue; }   // signalement d'un joueur
        c.room = m.room; c.id = m.id; c.last = Date.now();
        const pub = publics.get(m.room);
        if (pub && FID.test(fidOf(m.id)) && pub.seen.size < 64) {
          const old = pub.seen.get(fidOf(m.id));
          pub.seen.set(fidOf(m.id), { n: m.t === "st" ? String(m.n || "").slice(0, 16) : old ? old.n : "" });
        }
        // avant de lancer, on demande le feu vert : un seul joueur l'obtient (redonné s'il ne lance pas en 6 s)
        if (m.t === "launch") {
          if (pub && !pub.started && (!pub.starter || pub.starter === m.id || Date.now() - pub.grant > 6000)) {
            if (pub.starter !== m.id) { pub.starter = m.id; pub.grant = Date.now(); }
            sendTo(c, { t: "launch", id: "@srv", room: m.room });
          }
          continue;
        }
        if (pub && m.t === "go" && !m.to) {
          if (pub.starter && pub.starter !== m.id) { sendTo(c, { t: "late", id: "@srv", room: m.room }); continue; }   // une seule partie par salle
          pub.started = true; pub.starter = m.id;   // partie lancée : plus de nouveaux
        }
        relay(c, text);
      } catch (e) { /* message illisible : ignoré */ }
    }
  });
  socket.on("close", () => drop(c));
  socket.on("error", () => drop(c));
});

// détecte les joueurs disparus (téléphone éteint, réseau coupé)
setInterval(() => {
  for (const c of clients) {
    if (!c.alive) { drop(c); continue; }
    c.alive = false; c.socket.write(frame(9, Buffer.alloc(0)));
  }
}, 20000);

acc.init({
  online, sendTo, reports: () => reports, bans: () => bans, count: () => new Set([...clients].filter(c => c.fid).map(c => c.fid)).size
});
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => { acc.flush().finally(() => process.exit(0)); setTimeout(() => process.exit(0), 8000).unref(); });
setInterval(() => acc.flush(), 300000).unref();
acc.load().then(() => server.listen(PORT, () => console.log("Minuit au Manoir sur le port " + PORT)));
