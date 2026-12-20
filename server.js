const http = require("http");
const WebSocket = require("ws");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 8080;
const ROOMS_FILE = path.join(__dirname, "rooms.json");

// Load saved rooms from JSON (or start empty)
let savedRooms = {};
if (fs.existsSync(ROOMS_FILE)) {
  try {
    savedRooms = JSON.parse(fs.readFileSync(ROOMS_FILE, "utf8"));
  } catch {
    savedRooms = {};
  }
}

function saveRoomsToDisk() {
  fs.writeFileSync(ROOMS_FILE, JSON.stringify(savedRooms, null, 2));
}

function makeCode(len = 6) {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let out = "";
  for (let i = 0; i < len; i++) {
    out += chars[Math.floor(Math.random() * chars.length)];
  }
  return out;
}

// HTTP server so Render health checks return 200 OK
const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("Room WebSocket Server is running.");
});

// Attach WebSocket server to the HTTP server
const wss = new WebSocket.Server({ server });
const activeRooms = new Map();

function broadcast(code, payload, excludeWs = null) {
  const members = activeRooms.get(code);
  if (!members) return;
  for (const client of members) {
    if (client !== excludeWs && client.readyState === WebSocket.OPEN) {
      client.send(payload);
    }
  }
}

function leaveCurrentRoom(ws) {
  const code = ws.roomCode;
  if (!code) return;
  const members = activeRooms.get(code);
  if (members) {
    members.delete(ws);
    if (members.size === 0) activeRooms.delete(code);
  }
  broadcast(code, `_left ${ws.username}`);
  ws.roomCode = null;
}

wss.on("connection", (ws) => {
  ws.username = "Player";
  ws.roomCode = null;

  // Heartbeat keep-alive
  ws.isAlive = true;
  ws.on("pong", () => (ws.isAlive = true));

  ws.on("message", (raw) => {
    const msg = raw.toString().trim();
    if (!msg) return;

    // ─── COMMANDS (start with "_") ───
    if (msg.startsWith("_")) {
      const [cmd, ...args] = msg.slice(1).split(" ");

      if (cmd === "name") {
        ws.username = args.join(" ") || "Player";
        ws.send(`_ok name ${ws.username}`);
        return;
      }

      if (cmd === "create") {
        leaveCurrentRoom(ws);
        let code = makeCode();
        while (savedRooms[code]) code = makeCode();
        const password = args[0] || "";

        savedRooms[code] = {
          code,
          password,
          host: ws.username,
          createdAt: new Date().toISOString(),
        };
        saveRoomsToDisk();

        activeRooms.set(code, new Set([ws]));
        ws.roomCode = code;
        ws.send(`_created ${code}`);
        return;
      }

      if (cmd === "join") {
        const code = (args[0] || "").toUpperCase();
        const password = args[1] || "";
        const room = savedRooms[code];

        if (!room) {
          ws.send(`_error Room ${code} not found`);
          return;
        }
        if (room.password && room.password !== password) {
          ws.send(`_error Wrong password`);
          return;
        }

        leaveCurrentRoom(ws);
        if (!activeRooms.has(code)) activeRooms.set(code, new Set());
        activeRooms.get(code).add(ws);
        ws.roomCode = code;

        ws.send(`_joined ${code}`);
        broadcast(code, `_playerjoined ${ws.username}`, ws);
        return;
      }

      if (cmd === "leave") {
        leaveCurrentRoom(ws);
        ws.send("_ok left");
        return;
      }

      if (cmd === "delete") {
        const code = (args[0] || ws.roomCode || "").toUpperCase();
        if (savedRooms[code]) {
          delete savedRooms[code];
          saveRoomsToDisk();
          ws.send(`_deleted ${code}`);
        } else {
          ws.send(`_error Room ${code} not found`);
        }
        return;
      }

      if (cmd === "list") {
        ws.send(`_rooms ${Object.keys(savedRooms).join(",")}`);
        return;
      }

      ws.send(`_error Unknown command _${cmd}`);
      return;
    }

    // ─── NORMAL TEXT MESSAGE (broadcast to room) ───
    if (!ws.roomCode) {
      ws.send("_error Join or create a room first");
      return;
    }
    broadcast(ws.roomCode, msg, ws);
  });

  ws.on("close", () => leaveCurrentRoom(ws));
});

// Ping every 30s to drop dead connections
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) return ws.terminate();
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Server listening on port ${PORT}`);
});
