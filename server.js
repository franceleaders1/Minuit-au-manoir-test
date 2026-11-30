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
        c.room = m.room; c.id = m.id;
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
