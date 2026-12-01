// Serveur de Minuit au Manoir : sert le jeu et relaie les messages entre les joueurs d'un même code.
// Aucune dépendance à installer.
"use strict";
const http = require("http"), fs = require("fs"), path = require("path"), crypto = require("crypto");
const PORT = process.env.PORT || 3000, MAX = 256 * 1024;
const PAGE = ["index.html", "Minuit_au_Manoir_meilleur.html"].map(f => path.join(__dirname, f)).find(f => fs.existsSync(f));
const clients = new Set();

const server = http.createServer((req, res) => {
  const url = req.url.split("?")[0];
  if (url === "/" || url === "/index.html") {
    if (!PAGE) { res.writeHead(500); return res.end("index.html manquant"); }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" });
    return fs.createReadStream(PAGE).pipe(res);
  }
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
    if (!FID.test(m.id) || typeof m.secret !== "string") return;
    const h = crypto.createHash("sha256").update(m.secret).digest("hex");
    if (secrets.has(m.id) && secrets.get(m.id) !== h) return sendTo(c, { t: "denied" });
    if (!secrets.has(m.id) && secrets.size >= 20000) return;
    secrets.set(m.id, h); c.fid = m.id;
    sendTo(c, { t: "welcome" });
    for (const x of (boxes.get(c.fid) || new Map()).values()) sendTo(c, x);
    return;
  }
  if (!c.fid) return;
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
const WAIT = +process.env.MATCH_WAIT || 20000, SEATS = 8;
const publics = new Map();   // code "*XXXX" -> { map, started, deadline, coming: id -> expiration }
const inRoom = code => [...clients].filter(c => c.room === code);
// joueurs présents + ceux à qui on vient d'attribuer la salle et qui n'y sont pas encore
function taken(code, r) {
  const here = new Set(inRoom(code).map(c => c.id));
  for (const [id, until] of r.coming) if (here.has(id) || until < Date.now()) r.coming.delete(id);
  return here.size + r.coming.size;
}
function find(c, m) {
  let best = null, most = -1;
  for (const [code, r] of publics) {
    const n = taken(code, r);
    if (!r.started && n < SEATS && n > most) { best = code; most = n; }
  }
  if (!best) {
    if (publics.size >= 500) return;
    do best = "*" + crypto.randomBytes(3).toString("hex").toUpperCase(); while (publics.has(best));
    publics.set(best, { map: m.map ? 1 : 0, started: false, deadline: 0, coming: new Map() });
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
    for (const c of all) sendTo(c, { t: "mm", room: code, id: "@srv", n: all.length, left });
  }
}, 1000);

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
  const c = { socket, room: null, id: null, alive: true };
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
        if (m.t === "mm") continue;   // réservé au serveur
        c.room = m.room; c.id = m.id;
        const pub = publics.get(m.room);
        if (pub && m.t === "go" && !m.to) pub.started = true;   // partie lancée : plus de nouveaux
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

server.listen(PORT, () => console.log("Minuit au Manoir sur le port " + PORT));
