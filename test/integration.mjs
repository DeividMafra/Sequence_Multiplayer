// Integration tests: rooms over HTTP + WebSocket (self-contained —
// spawns the built server on a test port when BASE_URL is unset).
// Covers: PIN join + wrong-PIN rejection, lobby seat claims, host-only
// lobby controls, CPU difficulty settings (set in lobby, locked mid-game,
// seat mapping), per-player hand privacy, SPECTATOR privacy (the viewer
// payload must contain no hand data at all), avatars reaching the viewer,
// viewer observing turn changes, and token reconnect.
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 3217;
const BASE = process.env.BASE_URL ?? `http://127.0.0.1:${PORT}`;
const WS_BASE = BASE.replace(/^http/, "ws");

let serverProc = null;
let failures = 0;
let checks = 0;
function check(cond, label) {
  checks++;
  if (cond) console.log(`  ok ${label}`);
  else {
    failures++;
    console.log(`  FAIL ${label}`);
  }
}

async function waitForHealth() {
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(`${BASE}/healthz`);
      if (r.ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("server did not come up");
}

async function api(method, p, body) {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

/* ---------- privacy scanner ---------- */
const CARD_RE = /^(A|K|Q|J|10|[2-9])[SHDC]$/;
function scanPayload(payload, role, ownHand, violations, label) {
  const walk = (node, p) => {
    if (Array.isArray(node)) {
      if (
        node.length > 0 &&
        node.every((x) => typeof x === "string" && CARD_RE.test(x))
      ) {
        if (p === "view.game.layout" && node.length === 100) {
          // the public board layout — fine for everyone
        } else if (role === "player" && p === "view.game.hand") {
          if (JSON.stringify(node) !== JSON.stringify(ownHand)) {
            violations.push(`${label}: hand payload is not the client's own hand`);
          }
        } else {
          violations.push(`${label}: card array leaked at ${p} (len ${node.length})`);
        }
      }
      node.forEach((x, i) => walk(x, `${p}[${i}]`));
      return;
    }
    if (node && typeof node === "object") {
      for (const [k, v] of Object.entries(node)) {
        if (
          role === "viewer" &&
          ["hand", "moves", "deadCardIndices", "canExchange", "canPass"].includes(k)
        ) {
          violations.push(`${label}: spectator payload contains "${k}"`);
        }
        walk(v, p ? `${p}.${k}` : k);
      }
    }
  };
  walk(payload, "");
}

/* ---------- WS client harness ---------- */
class Client {
  constructor(name, role) {
    this.name = name;
    this.role = role; // "player" | "viewer"
    this.views = [];
    this.errors = [];
    this.violations = [];
    this.actedKeys = new Set();
  }
  connect(pin, token) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`${WS_BASE}/ws?pin=${pin}&token=${token}`);
      this.ws = ws;
      ws.on("open", resolve);
      ws.on("error", reject);
      ws.on("message", (data) => {
        const msg = JSON.parse(String(data));
        if (msg.type === "view") {
          this.views.push(msg.view);
          const ownHand = msg.view?.game?.hand ?? null;
          scanPayload(msg, this.role, ownHand, this.violations, this.name);
        } else if (msg.type === "error") {
          this.errors.push(msg.error);
        }
      });
    });
  }
  get view() {
    return this.views[this.views.length - 1];
  }
  send(obj) {
    this.ws.send(JSON.stringify(obj));
  }
  async waitFor(pred, label, timeoutMs = 15000) {
    const start = Date.now();
    for (;;) {
      const v = this.view;
      if (v && pred(v)) return v;
      if (Date.now() - start > timeoutMs) throw new Error(`timeout: ${label}`);
      await new Promise((r) => setTimeout(r, 60));
    }
  }
  close() {
    try { this.ws?.close(); } catch { /* ignore */ }
  }
}

const TINY_AVATAR =
  "data:image/jpeg;base64," +
  Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]).toString("base64");

/** Wait until a client receives a NEW error (past index `since`) matching `re`. */
async function waitForErrorSince(client, re, since, label) {
  const start = Date.now();
  for (;;) {
    if (client.errors.slice(since).some((e) => re.test(e))) return;
    if (Date.now() - start > 5000) throw new Error(`timeout: ${label}`);
    await new Promise((r) => setTimeout(r, 60));
  }
}

async function main() {
  if (!process.env.BASE_URL) {
    serverProc = spawn("node", ["dist/server/server/server.js"], {
      cwd: root,
      env: { ...process.env, PORT: String(PORT) },
      stdio: "ignore",
    });
  }
  await waitForHealth();
  console.log("integration: server up");

  // Wrong PIN is rejected (no rooms exist yet on a fresh server).
  const wrong = await api("POST", "/api/rooms/join", { pin: "000000", name: "X" });
  check(wrong.status === 404, "join with a wrong PIN is rejected (404)");

  // QR endpoint (used by the lobby for the join link).
  const qr = await fetch(`${BASE}/api/qr`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url: "http://example.test/?pin=123456" }),
  });
  const qrText = await qr.text();
  check(qr.ok && qrText.includes("<svg"), "QR endpoint returns an SVG");

  // Static front-end checks (v2): viewport, camera-first avatar picker,
  // music toggles, and the fluid/responsive CSS rules. (No headless
  // browser exists here — these assert the rules ship; visual checks
  // on real devices remain the user's.)
  const homeHtml = await (await fetch(`${BASE}/`)).text();
  check(homeHtml.includes('name="viewport"'), "page ships a viewport meta");
  check(
    homeHtml.includes('capture="user"'),
    "avatar picker is camera-first (capture=\"user\" input present)",
  );
  check(
    homeHtml.includes('id="avatar-input-gallery"'),
    "avatar picker also offers a gallery option",
  );
  check(
    homeHtml.includes('id="music-btn"') && homeHtml.includes('id="viewer-music-btn"'),
    "music toggle exists on the game screen and the viewer screen",
  );
  const cssText = await (await fetch(`${BASE}/styles.css`)).text();
  check(cssText.includes("@media (max-width: 560px)"), "stylesheet has a small-phone media query");
  check(cssText.includes("min(94vw"), "player board sizes fluidly from viewport width (min(94vw, …))");
  check(cssText.includes("clamp("), "stylesheet uses clamp() for fluid sizing");
  check(cssText.includes("@media (min-width: 1400px)"), "stylesheet scales the viewer up for big TVs");

  // Create + join.
  const created = await api("POST", "/api/rooms", { name: "Ana" });
  check(created.status === 200 && /^\d{6}$/.test(created.data.pin), "room created with a 6-digit PIN");
  const pin = created.data.pin;
  const anaToken = created.data.token;
  check(created.data.seat === 0, "host takes seat 0");

  const joined = await api("POST", "/api/rooms/join", { pin, name: "Ben" });
  check(joined.status === 200 && joined.data.seat === 1, "second player claims seat 1");
  const benToken = joined.data.token;

  const ana = new Client("Ana", "player");
  const ben = new Client("Ben", "player");
  await ana.connect(pin, anaToken);
  await ben.connect(pin, benToken);
  await ana.waitFor((v) => v.status === "lobby", "ana lobby view");
  await ben.waitFor((v) => v.status === "lobby", "ben lobby view");
  check(ana.view.seats[0].name === "Ana" && ana.view.isHost, "lobby shows host in seat 0");
  check(ben.view.isHost === false, "guest is not host");

  // Avatar UPDATE path (v2): a player changes their photo from the
  // lobby via {type:"profile"} — it must reach the other players live.
  ben.send({ type: "profile", avatar: TINY_AVATAR });
  await ana.waitFor((v) => v.seats[1].avatar === TINY_AVATAR, "ben lobby avatar in ana's view");
  check(true, "avatar set via the lobby update path reaches another player");

  // Lobby controls are host-only.
  ben.send({ type: "lobby", action: "setSeatCount", seatCount: 2 });
  await new Promise((r) => setTimeout(r, 400));
  check(ben.errors.some((e) => /host/i.test(e)), "non-host seat-count change is refused");
  ana.send({ type: "lobby", action: "setSeatCount", seatCount: 4 });
  await ana.waitFor((v) => v.seatCount === 4, "seat count 4");

  // CPU difficulty: set in the lobby, reflected in views.
  ana.send({ type: "lobby", action: "setCpuLevels", partner: "easy", opponent: "hard" });
  await ana.waitFor(
    (v) => v.cpuLevels.partner === "easy" && v.cpuLevels.opponent === "hard",
    "cpu levels in view",
  );
  check(true, "host sets CPU levels in the lobby (partner=easy, opponent=hard)");

  // Fill the remaining seats with CPUs and start.
  ana.send({ type: "lobby", action: "toggleCpu", seat: 2 });
  ana.send({ type: "lobby", action: "toggleCpu", seat: 3 });
  await ana.waitFor(
    (v) => v.seats[2].kind === "cpu" && v.seats[3].kind === "cpu",
    "cpu seats filled",
  );

  // A viewer joins before the game starts.
  const viewerJoin = await api("POST", "/api/rooms/join", { pin, name: "TV", viewer: true });
  check(viewerJoin.status === 200 && viewerJoin.data.viewer === true, "viewer joins with the same PIN");
  const tv = new Client("TV", "viewer");
  await tv.connect(pin, viewerJoin.data.token);
  await tv.waitFor((v) => v.spectator === true, "spectator lobby view");
  check(tv.view.game === null, "spectator lobby view has no game yet");
  check(
    tv.view.seats[1].avatar === TINY_AVATAR,
    "viewer sees the avatar set via the lobby update path",
  );

  ana.send({ type: "lobby", action: "start" });
  await ana.waitFor((v) => v.status === "playing" && v.game, "game started (ana)");
  await tv.waitFor((v) => v.game && v.game.phase === "playing", "game started (viewer)");
  check(ana.view.game.hand.length === 6, "ana was dealt 6 cards (4 players)");
  check(ben.view.game.hand.length === 6, "ben was dealt 6 cards");
  check(tv.view.game.handCounts.length === 4, "viewer sees card counts for all seats");
  check(!("hand" in tv.view.game), "viewer game state has no hand field");

  // Avatar: set over the socket, must appear for players AND the viewer.
  ana.send({ type: "profile", avatar: TINY_AVATAR });
  await ben.waitFor((v) => v.seats[0].avatar === TINY_AVATAR, "avatar in ben's view");
  await tv.waitFor((v) => v.seats[0].avatar === TINY_AVATAR, "avatar in viewer state");
  check(true, "player avatar appears in the spectator state");

  // Avatar validation: garbage and oversize updates are rejected with
  // an error, and the previously set avatar survives untouched.
  let errMark = ana.errors.length;
  ana.send({ type: "profile", avatar: "not-a-data-url" });
  await waitForErrorSince(ana, /avatar/i, errMark, "invalid avatar rejected");
  check(true, "invalid avatar data URL is rejected");
  errMark = ana.errors.length;
  ana.send({
    type: "profile",
    avatar: "data:image/jpeg;base64," + "A".repeat(100_100),
  });
  await waitForErrorSince(ana, /avatar/i, errMark, "oversize avatar rejected");
  check(true, "oversize avatar (>100 KB) is rejected");
  await new Promise((r) => setTimeout(r, 400));
  check(
    ben.view.seats[0].avatar === TINY_AVATAR && tv.view.seats[0].avatar === TINY_AVATAR,
    "the valid avatar survives the rejected updates",
  );

  // CPU levels are locked once the game has started.
  ana.errors.length = 0;
  ana.send({ type: "lobby", action: "setCpuLevels", partner: "hard", opponent: "easy" });
  await new Promise((r) => setTimeout(r, 400));
  check(ana.errors.some((e) => /locked/i.test(e)), "CPU levels cannot change mid-game");
  check(
    ana.view.cpuLevels.partner === "easy" && ana.view.cpuLevels.opponent === "hard",
    "CPU levels unchanged after the refused change",
  );

  // Play: humans act from their own views; CPUs play themselves.
  const viewerCurrents = new Set();
  let humanMoves = 0;
  const deadline = Date.now() + 90000;
  const actFor = (client) => {
    const v = client.view;
    if (!v?.game || v.game.phase !== "playing" || !v.game.isYourTurn) return;
    const key = JSON.stringify([v.game.chips, v.game.hand, v.game.exchanged]);
    if (client.actedKeys.has(key)) return;
    client.actedKeys.add(key);
    if (v.game.canExchange && v.game.deadCardIndices.length > 0) {
      client.send({
        type: "move",
        gameAction: { kind: "exchange", cardIndex: v.game.deadCardIndices[0] },
      });
      return;
    }
    if (v.game.moves.length > 0) {
      const m = v.game.moves[0];
      client.send({
        type: "move",
        gameAction: { kind: m.kind, cardIndex: m.cardIndex, cell: m.targets[0] },
      });
      humanMoves++;
    } else if (v.game.canPass) {
      client.send({ type: "move", gameAction: { kind: "pass" } });
      humanMoves++;
    }
  };
  while (Date.now() < deadline) {
    actFor(ana);
    actFor(ben);
    if (tv.view?.game) viewerCurrents.add(tv.view.game.current);
    if (humanMoves >= 4 && viewerCurrents.size >= 2) break;
    await new Promise((r) => setTimeout(r, 120));
  }
  check(humanMoves >= 4, `humans played several turns over WS (${humanMoves} moves)`);
  check(viewerCurrents.size >= 2, "viewer observed turn changes");
  const chipsOnBoard = tv.view.game.chips.filter(Boolean).length;
  check(chipsOnBoard > 0, `game progressed — ${chipsOnBoard} chips on the board`);
  check(
    tv.view.log.length > 0 && tv.view.log.every((l) => typeof l === "string"),
    "viewer receives the public move log",
  );

  // A viewer can also join a game already in progress.
  const lateViewer = await api("POST", "/api/rooms/join", { pin, name: "Late TV", viewer: true });
  check(lateViewer.status === 200, "viewer joins a running game");
  const late = new Client("LateTV", "viewer");
  await late.connect(pin, lateViewer.data.token);
  await late.waitFor((v) => v.game && v.game.phase === "playing", "late viewer state");
  check(true, "late viewer receives the live table state");
  late.close();

  // Reconnect: Ana drops and reclaims seat 0 with her token.
  ana.close();
  await new Promise((r) => setTimeout(r, 300));
  const reclaim = await api("POST", "/api/rooms/join", { pin, token: anaToken });
  check(reclaim.status === 200 && reclaim.data.seat === 0, "token reclaim returns seat 0");
  const ana2 = new Client("Ana2", "player");
  await ana2.connect(pin, anaToken);
  await ana2.waitFor((v) => v.youSeat === 0 && v.game, "ana reconnected view");
  check(true, "reconnected player receives her seat view again");
  ana2.close();

  // A second room coexists, with a different PIN.
  const room2 = await api("POST", "/api/rooms", { name: "Solo" });
  check(room2.status === 200 && room2.data.pin !== pin, "second room gets its own PIN");

  // Privacy verdict across every payload captured.
  const allViolations = [
    ...ana.violations,
    ...ben.violations,
    ...tv.violations,
    ...late.violations,
    ...ana2.violations,
  ];
  check(
    allViolations.length === 0,
    `no hand data leaked to any client (${allViolations.length} violations)` +
      (allViolations.length ? `: ${allViolations[0]}` : ""),
  );

  ben.close();
  tv.close();
  console.log(`integration: ${checks} checks, ${failures} failures`);
  if (failures > 0) process.exitCode = 1;
}

main()
  .catch((err) => {
    console.error("integration error:", err);
    process.exitCode = 1;
  })
  .finally(() => {
    if (serverProc) serverProc.kill();
  });
