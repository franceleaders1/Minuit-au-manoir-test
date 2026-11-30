// Relais minimal pour "Minuit au Manoir" : sert le jeu + fait circuler les messages du salon
// (positions, "prêt", lancement de partie, et signalisation du chat vocal WebRTC).
// Usage : npm install && npm start   puis ouvrir http://localhost:3000
const http = require("http"), fs = require("fs"), path = require("path");
const { WebSocketServer } = require("ws");
const PORT = process.env.PORT || 3000;
const GAME = path.join(__dirname, "index.html");

const server = http.createServer((req, res) => {
  if (req.url === "/" || req.url.startsWith("/?") || req.url === "/index.html") {
    fs.readFile(GAME, (err, data) => {
      if (err) { res.writeHead(404); return res.end("Place le jeu ici sous le nom index.html"); }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(data);
    });
  } else { res.writeHead(404); res.end(); }
});

const wss = new WebSocketServer({ server, path: "/salon" });
const rooms = new Map(); // code du salon -> Set de sockets

wss.on("connection", (ws) => {
  ws.room = null;
  ws.on("message", (raw) => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m.room !== "string" || m.room.length > 16) return;
    if (ws.room !== m.room) {                       // le premier message fait entrer dans le salon
      if (ws.room) rooms.get(ws.room)?.delete(ws);
      ws.room = m.room;
      if (!rooms.has(ws.room)) rooms.set(ws.room, new Set());
      rooms.get(ws.room).add(ws);
    }
    const msg = raw.toString();
    for (const peer of rooms.get(ws.room)) if (peer !== ws && peer.readyState === 1) peer.send(msg);
  });
  ws.on("close", () => {
    if (!ws.room) return;
    const set = rooms.get(ws.room);
    if (set) { set.delete(ws); if (!set.size) rooms.delete(ws.room); }
  });
});

server.listen(PORT, () => console.log("Minuit au Manoir : http://localhost:" + PORT));
