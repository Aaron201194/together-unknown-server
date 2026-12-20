const http = require("http");
const WebSocket = require("ws");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 8080;
const MAX_PLAYERS = 4;
const ROOMS_FILE = path.join(__dirname, "rooms.json");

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

const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("4-Player Room WebSocket Server is running.");
});

const wss = new WebSocket.Server({ server });
// Active sockets by room code: Map<code, Map<slotNumber(1-4), ws>>
const activeRooms = new Map();

function broadcast(code, payload, excludeWs = null) {
  const members = activeRooms.get(code);
  if (!members) return;
  for (const client of members.values()) {
    if (client !== excludeWs && client.readyState === WebSocket.OPEN) {
      client.send(payload);
    }
  }
}

function getRoomRoster(code) {
  const members = activeRooms.get(code);
  const roster = {};
  if (!members) return roster;
  for (const [slot, client] of members.entries()) {
    roster[slot] = {
      slot,
      name: client.username,
      ...client.state,
    };
  }
  return roster;
}

function broadcastRoster(code) {
  const roster = getRoomRoster(code);
  const count = Object.keys(roster).length;
  broadcast(code, `_players ${count} ${JSON.stringify(roster)}`);
}

function getOpenSlot(code) {
  const members = activeRooms.get(code);
  for (let i = 1; i <= MAX_PLAYERS; i++) {
    if (!members || !members.has(i)) return i;
  }
  return null;
}

function leaveCurrentRoom(ws) {
  const code = ws.roomCode;
  if (!code) return;
  const members = activeRooms.get(code);
  if (members && ws.slot) {
    members.delete(ws.slot);
    if (members.size === 0) activeRooms.delete(code);
  }
  const leftSlot = ws.slot;
  const leftName = ws.username;
  ws.roomCode = null;
  ws.slot = null;
  broadcast(code, `_left ${leftSlot} ${leftName}`);
  broadcastRoster(code);
}

wss.on("connection", (ws) => {
  ws.username = "Player";
  ws.roomCode = null;
  ws.slot = null;
  ws.state = { x: 0, y: 0, costume: "", skin: "", dir: 90 };

  ws.isAlive = true;
  ws.on("pong", () => (ws.isAlive = true));

  ws.on("message", (raw) => {
    const msg = raw.toString().trim();
    if (!msg) return;

    // ─── COMMANDS (start with "_") ───
    if (msg.startsWith("_")) {
      const spaceIdx = msg.indexOf(" ");
      const cmd = spaceIdx === -1 ? msg.slice(1) : msg.slice(1, spaceIdx);
      const rest = spaceIdx === -1 ? "" : msg.slice(spaceIdx + 1).trim();
      const args = rest ? rest.split(/\s+/) : [];

      if (cmd === "name") {
        ws.username = rest || "Player";
        ws.send(`_ok name ${ws.username}`);
        if (ws.roomCode) broadcastRoster(ws.roomCode);
        return;
      }

            if (cmd === "full") {
        // Usage: _full [optional_CODE]
        // Returns: _full <CODE> <true|false> <count>/<MAX_PLAYERS>
        const code = (args[0] || ws.roomCode || "").toUpperCase();
        if (!code) {
          ws.send("_error No room code");
          return;
        }
        const members = activeRooms.get(code);
        const count = members ? members.size : 0;
        const isFull = count >= MAX_PLAYERS;
        ws.send(`_full ${code} ${isFull} ${count}/${MAX_PLAYERS}`);
        return;
      }

      if (cmd === "create") {
        // Usage: _create [optional_password]
        leaveCurrentRoom(ws);
        let code = makeCode();
        while (savedRooms[code]) code = makeCode();
        const password = args[0] || "";

        savedRooms[code] = {
          code,
          password,
          host: ws.username,
          maxPlayers: MAX_PLAYERS,
          createdAt: new Date().toISOString(),
        };
        saveRoomsToDisk();

        const members = new Map();
        members.set(1, ws);
        activeRooms.set(code, members);
        ws.roomCode = code;
        ws.slot = 1;

        ws.send(`_created ${code} 1`);
        broadcastRoster(code);
        return;
      }

      if (cmd === "join") {
        // Usage: _join <CODE> [optional_password]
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

        const slot = getOpenSlot(code);
        if (!slot) {
          ws.send(`_error Room ${code} is full (4/4)`);
          return;
        }

        leaveCurrentRoom(ws);
        if (!activeRooms.has(code)) activeRooms.set(code, new Map());
        activeRooms.get(code).set(slot, ws);
        ws.roomCode = code;
        ws.slot = slot;

        ws.send(`_joined ${code} ${slot}`);
        broadcast(code, `_playerjoined ${slot} ${ws.username}`, ws);
        broadcastRoster(code);
        return;
      }

      if (cmd === "state") {
        // Usage: _state {"x":10,"y":20,"costume":"idle1","skin":"default","dir":90}
        if (!ws.roomCode || !ws.slot) return;
        try {
          const patch = JSON.parse(rest);
          ws.state = { ...ws.state, ...patch };
          broadcast(
            ws.roomCode,
            `_update ${ws.slot} ${JSON.stringify(ws.state)}`,
            ws
          );
        } catch {
          ws.send("_error Invalid state JSON");
        }
        return;
      }

      if (cmd === "players") {
        // Usage: _players [optional_room_code]
        const code = (args[0] || ws.roomCode || "").toUpperCase();
        if (!code) {
          ws.send("_error No room code");
          return;
        }
        const roster = getRoomRoster(code);
        const count = Object.keys(roster).length;
        ws.send(`_players ${count} ${JSON.stringify(roster)}`);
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
