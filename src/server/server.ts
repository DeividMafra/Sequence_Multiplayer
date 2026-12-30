import express from "express";
import http from "http";
import path from "path";
import QRCode from "qrcode";
import { WebSocketServer, WebSocket } from "ws";
import { Room, RoomManager, cleanName, isValidAvatar } from "./rooms";
import type { GameAction } from "../shared/types";

const PORT = Number(process.env.PORT || 3000);
const manager = new RoomManager();

const app = express();
const server = http.createServer(app);
const {mountIdentity} = require("../../../identity/host.cjs");
const protectedMode = process.env.BSC_IDENTITY_APP_SSO === "true";
const wss = protectedMode
  ? new WebSocketServer({ noServer: true })
  : new WebSocketServer({ server, path: "/ws" });
const identityReady: Promise<void> = mountIdentity(app, server, protectedMode ? wss : undefined);

app.use(express.json());

const publicDir = path.join(__dirname, "../../public");
app.use(express.static(publicDir));
app.get("/", (_req, res) => res.sendFile(path.join(publicDir, "index.html")));
app.get("/healthz", (_req, res) => res.json({ ok: true }));

// Encode locally so join links never go to a third-party QR service
// (same pattern as the colour-session projects).
app.post("/api/qr", async (req, res) => {
  const url = req.body?.url;
  if (typeof url !== "string" || url.length > 2048 || !/^https?:\/\//.test(url)) {
    res.status(400).json({ error: "A valid URL is required." });
    return;
  }
  try {
    const svg = await QRCode.toString(url, {
      type: "svg",
      errorCorrectionLevel: "M",
      margin: 4,
      color: { dark: "#000000", light: "#ffffff" },
    });
    res.set("Cache-Control", "no-store").type("svg").send(svg);
  } catch {
    res.status(400).json({ error: "Could not generate this QR code." });
  }
});

function avatarFrom(body: Record<string, unknown>): string | null {
  return isValidAvatar(body?.avatar) ? (body.avatar as string) : null;
}

// Create a room: the caller becomes the host in seat 0.
app.post("/api/rooms", (req, res) => {
  const name = cleanName(req.body?.name);
  const { room, token } = manager.createRoom(name, avatarFrom(req.body ?? {}));
  res.json({ pin: room.pin, token, seat: 0 });
});

// Join a room by PIN: claim the first open seat as a player, join as a
// spectator (viewer: true — no seat, no hand, allowed any time), or
// reclaim a seat / spectator slot with a previously issued token.
app.post("/api/rooms/join", (req, res) => {
  const pin = String(req.body?.pin ?? "");
  const room = manager.get(pin);
  if (!room) {
    res.status(404).json({ error: "room not found — check the PIN" });
    return;
  }
  const token = String(req.body?.token ?? "");
  if (token) {
    const role = room.tokenRole(token);
    if (role?.kind === "seat") {
      res.json({ pin, token, seat: role.seat });
      return;
    }
    if (role?.kind === "viewer") {
      res.json({ pin, token, viewer: true });
      return;
    }
    res.status(403).json({ error: "invalid player token for this room" });
    return;
  }
  const name = cleanName(req.body?.name);
  if (req.body?.viewer === true) {
    const issued = room.addViewer(name);
    res.json({ pin, token: issued.token, viewer: true });
    return;
  }
  if (room.status !== "lobby") {
    res.status(409).json({ error: "that game has already started" });
    return;
  }
  const claim = room.claimSeat(name, avatarFrom(req.body ?? {}));
  if (!claim) {
    res.status(409).json({ error: "room is full" });
    return;
  }
  res.json({ pin, token: claim.token, seat: claim.seat });
});


function sendView(room: Room, ws: WebSocket, seat: number): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  const view = seat >= 0 ? room.viewFor(seat) : room.tableView();
  ws.send(JSON.stringify({ type: "view", view }));
}

function broadcast(room: Room): void {
  for (const [ws, seat] of room.clients) sendView(room, ws, seat);
}

wss.on("connection", (ws, req) => {
  const url = new URL(req.url ?? "", "http://localhost");
  const pin = url.searchParams.get("pin") ?? "";
  const token = url.searchParams.get("token") ?? "";
  const room = manager.get(pin);
  if (!room) {
    ws.close(4001, "room not found");
    return;
  }
  const role = room.tokenRole(token);
  if (!role) {
    ws.close(4001, "unauthorized");
    return;
  }
  const seat = role.kind === "seat" ? role.seat : -1;
  room.onChange = () => broadcast(room);
  room.attach(ws, seat);
  sendView(room, ws, seat);

  ws.on("message", (data) => {
    try {
      const msg = JSON.parse(String(data)) as {
        type?: string;
        action?: string;
        seatCount?: number;
        seat?: number;
        partner?: string;
        opponent?: string;
        name?: unknown;
        avatar?: unknown;
        gameAction?: GameAction;
      };
      let error: string | null = null;
      if (seat < 0) {
        error = "spectators cannot do that";
      } else if (msg.type === "profile") {
        // Post-entry profile update: AVATAR only. Names are set at
        // entry (create / join) and immutable afterwards, so a name
        // in this payload is ignored by design (see Room.setProfile).
        const profile: { avatar?: unknown } = {};
        if (msg.avatar !== undefined) profile.avatar = msg.avatar;
        error = room.setProfile(seat, profile);
      } else if (msg.type === "lobby") {
        if (msg.action === "setSeatCount") {
          error = room.setSeatCount(Number(msg.seatCount), seat);
        } else if (msg.action === "toggleCpu") {
          error = room.toggleCpu(Number(msg.seat), seat);
        } else if (msg.action === "setCpuLevels") {
          error = room.setCpuLevels(msg.partner, msg.opponent, seat);
        } else if (msg.action === "start") {
          error = room.start(seat);
        } else if (msg.action === "rematch") {
          error = room.rematch(seat);
        } else if (msg.action === "toLobby") {
          error = room.toLobby(seat);
        } else {
          error = "unknown lobby action";
        }
      } else if (msg.type === "move" && msg.gameAction) {
        error = room.playAction(seat, msg.gameAction);
      }
      if (error) {
        ws.send(JSON.stringify({ type: "error", error }));
      }
      broadcast(room);
    } catch {
      /* ignore malformed messages */
    }
  });

  ws.on("close", () => room.detach(ws));
});

setInterval(() => manager.sweep(), 60 * 1000).unref();

void identityReady.then(() => server.listen(PORT, () => {
  console.log(`sequence-game listening on http://localhost:${PORT}`);
})).catch(() => {
  console.error("Unable to initialize the application identity gate");
  process.exitCode = 1;
});
