// Integration tests: rooms over HTTP + WebSocket (self-contained —
// spawns the built server on a test port when BASE_URL is unset).
// Covers: PIN join + wrong-PIN rejection, lobby seat claims, host-only
// lobby controls, CPU difficulty settings (set in lobby, locked mid-game,
// seat mapping), per-player hand privacy, SPECTATOR privacy (the viewer
// payload must contain no hand data at all), avatars reaching the viewer,
// viewer observing turn changes, token reconnect, entry-only names
// (post-entry name payloads are ignored — v4), translucent chips (v4),
// and the turn-alert state machine driven in Node with fake timers (v4).
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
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

  // v4 static checks: names are entry-only (no name editor in the
  // lobby or on the game screen, no profile editor on the game
  // screen at all), photo editing stays in the lobby, and the game
  // screen ships the YOUR TURN alert pill.
  check(homeHtml.includes('id="name-input"'), "the name is collected on the entry (home) screen");
  check(
    !homeHtml.includes('id="lobby-name-input"') && !homeHtml.includes('id="game-name-input"'),
    "no name editor exists after entry (neither lobby nor game screen)",
  );
  check(
    !homeHtml.includes("profile-edit"),
    "the game screen carries no profile editor (more room for the game)",
  );
  check(
    homeHtml.includes('id="lobby-avatar-preview"'),
    "photo editing remains available in the lobby",
  );
  check(homeHtml.includes('id="turn-pill"'), "the game screen ships the YOUR TURN alert pill");

  // v4 translucent chips: every fill alpha in the three team chip
  // rules sits in the 0.35–0.45 band (the card beneath stays
  // readable), while the locked-chip gold ring and ★ stay opaque.
  for (const cls of ["chip-blue", "chip-red", "chip-green"]) {
    const rule = cssText.match(new RegExp(`\\.chip\\.${cls}\\s*\\{[^}]*\\}`))?.[0] ?? "";
    const bg = rule.match(/background:[^;]+;/)?.[0] ?? "";
    const alphas = [...bg.matchAll(/rgba\([^)]*?([\d.]+)\s*\)/g)].map((x) => Number(x[1]));
    check(
      alphas.length > 0 && alphas.every((a) => a >= 0.35 && a <= 0.45),
      `${cls} chip fill is translucent (alphas ${alphas.join("/") || "none"} within 0.35–0.45)`,
    );
  }
  check(
    /\.chip\.locked span\s*\{[^}]*opacity:\s*1[;\s}]/.test(cssText),
    "the locked-chip ★ marker stays fully opaque",
  );
  check(
    /\.chip\.locked\s*\{[^}]*border-color:\s*var\(--gold\)/.test(cssText),
    "locked chips keep their opaque gold ring",
  );

  // v3 static checks: viewer music default-on, and the no-overlap
  // viewer grid layout.
  check(
    homeHtml.includes('data-count="3"'),
    "lobby offers the 3-seat 1v1v1 free-for-all table",
  );
  const musicJs = await (await fetch(`${BASE}/js/client/music.js`)).text();
  check(musicJs.includes("seq-music"), "music preference key ships in the client");
  check(
    musicJs.includes("MUSIC_DEFAULT_ON = true"),
    "music defaults ON with no stored preference (players and viewer)",
  );
  check(
    !musicJs.includes('role === "player"'),
    "the old viewer-off role default is gone",
  );
  check(
    musicJs.includes("localStorage.setItem") && musicJs.includes("setEnabled"),
    "an explicit toggle writes the stored preference (stored choice wins)",
  );
  const mainJs = await (await fetch(`${BASE}/js/client/main.js`)).text();
  check(
    mainJs.includes("seat-panel pos-"),
    "viewer seat panels are placed by grid-area classes, not coordinates",
  );
  check(
    /#table-wrap\s*\{[^}]*display:\s*grid/.test(cssText),
    "viewer table is a CSS grid (panels in flow around the board)",
  );
  check(cssText.includes("grid-template-areas"), "viewer grid uses named areas");
  check(
    /#viewer-board\s*\{[^}]*grid-area:\s*board/.test(cssText),
    "the board owns the grid's centre cell",
  );
  check(
    !/\.seat-panel\s*\{[^}]*position:\s*absolute/.test(cssText),
    "seat panels are NOT absolutely positioned (they cannot cover the board)",
  );

  // v4 turn alerts: the client wires the alerter (vibration included)
  // and the module ships the flashing tab title.
  check(
    mainJs.includes("turn-alerts") && mainJs.includes("vibrate"),
    "the game client wires the turn alerter, vibration included",
  );
  const alertsJs = await (await fetch(`${BASE}/js/client/turn-alerts.js`)).text();
  check(alertsJs.includes("Your turn"), "the turn-alert module ships the flashing tab title");

  // v5 static checks: ONE your-turn indicator (the pill) and a hand
  // that always fits on one row.
  // (a) The banner no longer carries a your-turn state: the compiled
  // client never assigns the your-turn text or class to it, the
  // empty banner hides via CSS, and its other roles (the opponent's
  // turn, the finished-game message) still render.
  check(
    !mainJs.includes("⭐ Your turn!") && !mainJs.includes("turn-banner yours"),
    "the banner has no your-turn state left (the pill is the only your-turn indicator)",
  );
  check(
    /\.turn-banner:empty\s*\{[^}]*display:\s*none/.test(cssText),
    "an empty turn banner hides entirely (no stray bar on your turn)",
  );
  check(
    !cssText.includes(".turn-banner.yours"),
    "the dead .turn-banner.yours style is gone",
  );
  check(
    mainJs.includes("turn-banner finished") && mainJs.includes("winnerText"),
    "the finished-game banner still renders",
  );
  check(
    mainJs.includes("is playing…"),
    "the opponent-turn banner text still renders",
  );
  // (b) The hand never wraps and sizes to fit 7 cards at 360px:
  // nowrap row, hand columns that flex-shrink from the full-size
  // 62px basis, faces that fill their column — plus the arithmetic
  // on the shipped numbers (small-phone screen padding + hand gap).
  check(
    /#hand\s*\{[^}]*flex-wrap:\s*nowrap/.test(cssText),
    "the hand row never wraps (a wrapped card would hide off-screen)",
  );
  check(
    /\.hand-card\s*\{[^}]*flex:\s*0 1 62px/.test(cssText),
    "hand columns flex-shrink from the full 62px card size",
  );
  check(
    /\.hand-card \.cardface\s*\{[^}]*width:\s*100%/.test(cssText),
    "hand card faces fill their (possibly shrunken) column",
  );
  const smallPhoneBlock = cssText.match(/@media \(max-width: 560px\)\s*\{([\s\S]*?)\n\}/)?.[1] ?? "";
  const handGap = Number(smallPhoneBlock.match(/#hand\s*\{[^}]*gap:\s*([\d.]+)px/)?.[1] ?? NaN);
  const screenPad = Number(smallPhoneBlock.match(/\.screen\s*\{[^}]*padding:\s*[\d.]+px\s+([\d.]+)px/)?.[1] ?? NaN);
  const perCard360 = (360 - 2 * screenPad - 6 * handGap) / 7;
  check(
    Number.isFinite(perCard360) && perCard360 >= 40,
    `a 7-card hand fits one row at 360px (${perCard360.toFixed(1)}px per card ≥ 40px)`,
  );
  check(
    /\.tag\s*\{[^}]*font-size:\s*9px/.test(smallPhoneBlock),
    "hand tags step down a size on small phones (still legible in the narrower columns)",
  );

  // v6 static checks: the viewer board fills its table and the
  // table fills the screen. The board is sized by its grid cell
  // (height fills the cell, width follows via aspect-ratio) with
  // none of the old fixed caps left anywhere in the stylesheet;
  // the felt padding is a slim vmin rim; the table carries no
  // width cap; the viewer screen is the full viewport; and the
  // move log scrolls internally instead of shrinking the table.
  const boardRules = [...cssText.matchAll(/#viewer-board\s*\{[^}]*\}/g)].map((m) => m[0]);
  check(
    boardRules.some((r) => r.includes("aspect-ratio") && /height:\s*100%/.test(r)),
    "viewer board is sized by its grid cell (height-driven, aspect-ratio proportions)",
  );
  check(
    boardRules.every((r) => !/58vh|64vh|560px|680px/.test(r)),
    "the old fixed viewer board caps (58vh/560px, 64vh/680px) are gone",
  );
  const tableRule = cssText.match(/#table-wrap\s*\{[^}]*\}/)?.[0] ?? "";
  const feltPad = tableRule.match(/padding:\s*([\d.]+)vmin/)?.[1];
  check(
    feltPad !== undefined && Number(feltPad) >= 1.5 && Number(feltPad) <= 2.5,
    `the felt rim is a slim ${feltPad}vmin band (was a fixed 24px padding)`,
  );
  check(
    /width:\s*100%/.test(tableRule) && !cssText.includes("1020px") && !cssText.includes("1240px"),
    "the viewer table stretches to the screen (full width, no cap left)",
  );
  check(
    /\.screen\.tv\s*\{[^}]*max-width:\s*none/.test(cssText) &&
      /\.screen\.tv\s*\{[^}]*height:\s*100dvh/.test(cssText),
    "the viewer screen is the full viewport (no centred column, no blue room)",
  );
  check(
    /#viewer-log\s*\{[^}]*overflow-y:\s*auto/.test(cssText),
    "the viewer move log scrolls internally instead of pushing the table smaller",
  );

  // v4 turn-alert STATE MACHINE, driven in Node with fake hooks and
  // a fake clock (the module is DOM-free by design): fires once per
  // turn, flashes the title only while hidden, reminds once at ~25 s,
  // cancels on play / turn end / game over.
  const alertsPath = path.join(root, "dist/public/js/client/turn-alerts.js");
  check(existsSync(alertsPath), "the compiled turn-alert module exists for Node-level tests");
  if (existsSync(alertsPath)) {
    const { TurnAlerter, TURN_TITLE } = await import(pathToFileURL(alertsPath).href);
    class FakeClock {
      constructor() { this.t = 0; this.timers = new Map(); this.nextId = 1; }
      setTimeout = (cb, ms) => { const id = this.nextId++; this.timers.set(id, { at: this.t + ms, cb, interval: 0 }); return id; };
      setInterval = (cb, ms) => { const id = this.nextId++; this.timers.set(id, { at: this.t + ms, cb, interval: ms }); return id; };
      clearTimeout = (id) => { this.timers.delete(id); };
      clearInterval = (id) => { this.timers.delete(id); };
      advance(ms) {
        const end = this.t + ms;
        for (;;) {
          let best = null;
          for (const [id, tm] of this.timers) {
            if (tm.at <= end && (best === null || tm.at < best.tm.at)) best = { id, tm };
          }
          if (!best) break;
          this.t = best.tm.at;
          if (best.tm.interval) best.tm.at += best.tm.interval;
          else this.timers.delete(best.id);
          best.tm.cb();
        }
        this.t = end;
      }
    }
    const clock = new FakeClock();
    const calls = { vibrate: [], chime: [], pill: [] };
    let title = "Sequence — PIN Rooms";
    let hidden = false;
    const alerter = new TurnAlerter(
      {
        vibrate: (p) => calls.vibrate.push(p),
        chime: (k) => calls.chime.push(k),
        pill: (on) => calls.pill.push(on),
        setTitle: (t) => { title = t; },
        getTitle: () => title,
      },
      {
        isHidden: () => hidden,
        setTimeoutFn: clock.setTimeout,
        clearTimeoutFn: clock.clearTimeout,
        setIntervalFn: clock.setInterval,
        clearIntervalFn: clock.clearInterval,
      },
    );
    alerter.update("room:1", true);
    alerter.update("room:1", true);
    alerter.update("room:1", true);
    check(
      calls.vibrate.length === 1 && JSON.stringify(calls.vibrate[0]) === "[120,60,120]",
      "turn alert vibrates exactly once per turn (double-pulse pattern)",
    );
    check(
      JSON.stringify(calls.chime) === '["turn"]' && calls.pill[calls.pill.length - 1] === true,
      "turn alert plays the turn chime once and shows the pill",
    );
    clock.advance(3000);
    check(title === "Sequence — PIN Rooms", "tab title is untouched while the tab is visible");
    hidden = true;
    clock.advance(1000);
    check(title === TURN_TITLE, "tab title flashes to the turn alert while the tab is hidden");
    clock.advance(1000);
    check(title === "Sequence — PIN Rooms", "tab title alternates back to normal while hidden");
    hidden = false;
    clock.advance(1000);
    check(title === "Sequence — PIN Rooms", "tab title is normal again once the tab is focused");
    clock.advance(25000);
    check(
      calls.vibrate.length === 2 && calls.chime[calls.chime.length - 1] === "reminder",
      "one idle reminder (vibration + softer chime) fires ~25 s into the turn",
    );
    clock.advance(60000);
    check(calls.vibrate.length === 2, "the idle reminder never repeats (no nagging loop)");
    alerter.update("room:1", false);
    check(
      calls.pill[calls.pill.length - 1] === false && title === "Sequence — PIN Rooms",
      "alerts cancel when the turn passes (pill off, title restored)",
    );
    clock.advance(60000);
    check(calls.vibrate.length === 2, "no alert timers survive the end of the turn");
    alerter.update("room:2", true);
    check(
      calls.vibrate.length === 3 && calls.chime[calls.chime.length - 1] === "turn",
      "the next turn alerts again",
    );
    alerter.notifyPlayed();
    check(
      calls.pill[calls.pill.length - 1] === false,
      "completing a play silences the alert immediately",
    );
    alerter.update("room:2", true);
    clock.advance(30000);
    check(calls.vibrate.length === 3, "a silenced turn does not re-fire or remind");
    alerter.update(null, false);
    alerter.update("room:1", true);
    check(calls.vibrate.length === 4, "after game over, a new game's first turn alerts again");
    alerter.dispose();
  }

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

  // Name in a post-entry profile message (v4): IGNORED, silently.
  // Names are set only when entering the room (create / PIN join);
  // the seat keeps its entry name for the whole session.
  ben.send({ type: "profile", name: "Benny" });
  await new Promise((r) => setTimeout(r, 400));
  check(
    ana.view.seats[1].name === "Ben",
    "a name in a post-entry profile message is ignored (names are entry-only)",
  );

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
  check(
    tv.view.seats[1].name === "Ben",
    "viewer sees the entry name (the ignored edit changed nothing)",
  );

  // Post-entry name payloads (v4) are ignored wholesale: over-long,
  // whitespace-only and control-character names all leave the entry
  // name untouched, and none of them produces an error. (Cleaning
  // still happens where names ARE set — at entry, in the HTTP
  // create/join handlers — that path is unchanged from v3.)
  const nameErrMark = ben.errors.length;
  ben.send({ type: "profile", name: "X".repeat(30) });
  ben.send({ type: "profile", name: "   " });
  ben.send({ type: "profile", name: "Be\u0007n" });
  await new Promise((r) => setTimeout(r, 500));
  check(
    ana.view.seats[1].name === "Ben",
    "over-long / whitespace / control-char name payloads never change the entry name",
  );
  check(
    ben.errors.length === nameErrMark,
    "ignored name payloads are silent (no error comes back)",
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

  // Name payload MID-GAME (v4): ignored — the entry name stands for
  // the other player and the viewer, and the game is undisturbed.
  // (The game screen has no profile editor at all now; this drives
  // the raw socket message a modified client could still send.
  // Avatar updates over the same path DO still work mid-game —
  // that is the photo-only lobby feature exercised above.)
  const anaHandBefore = ana.view.game.hand.slice();
  ana.send({ type: "profile", name: "Ana Maria" });
  await new Promise((r) => setTimeout(r, 400));
  check(
    ben.view.seats[0].name === "Ana" && tv.view.seats[0].name === "Ana",
    "a mid-game name payload changes nothing (the entry name stands)",
  );
  check(
    JSON.stringify(ana.view.game.hand) === JSON.stringify(anaHandBefore) &&
      ana.view.game.phase === "playing",
    "the game itself is untouched by the ignored payload",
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

  // Joiner profile (v3): a player entering an existing room by PIN
  // arrives with BOTH name and photo already set — the host and a
  // viewer must see them from the very first lobby view.
  const pin2 = room2.data.pin;
  const cleoJoin = await api("POST", "/api/rooms/join", {
    pin: pin2,
    name: "Cleo",
    avatar: TINY_AVATAR,
  });
  check(cleoJoin.status === 200 && cleoJoin.data.seat === 1, "joiner claims a seat with her profile attached");
  const host2 = new Client("Host2", "player");
  const cleo = new Client("Cleo", "player");
  const tv2 = new Client("TV2", "viewer");
  await host2.connect(pin2, room2.data.token);
  await cleo.connect(pin2, cleoJoin.data.token);
  const viewer2Join = await api("POST", "/api/rooms/join", { pin: pin2, name: "TV2", viewer: true });
  await tv2.connect(pin2, viewer2Join.data.token);
  await host2.waitFor(
    (v) => v.seats[1]?.name === "Cleo" && v.seats[1]?.avatar === TINY_AVATAR,
    "joiner profile in host view",
  );
  check(true, "joiner arrives in the lobby with name + photo already set (host sees both)");
  await tv2.waitFor(
    (v) => v.seats[1]?.name === "Cleo" && v.seats[1]?.avatar === TINY_AVATAR,
    "joiner profile in viewer state",
  );
  check(true, "joiner arrives in the lobby with name + photo already set (viewer sees both)");
  host2.close();
  cleo.close();
  tv2.close();

  // 1v1v1 free-for-all (v3): a 3-seat room — host + one joiner + a
  // CPU-filled seat. No teams: three sides (blue/red/green), 6 cards
  // each, and the viewer watches all three colours.
  const room3 = await api("POST", "/api/rooms", { name: "FfaHost" });
  const pin3 = room3.data.pin;
  const piaJoin = await api("POST", "/api/rooms/join", { pin: pin3, name: "Pia" });
  check(piaJoin.status === 200 && piaJoin.data.seat === 1, "FFA: joiner claims seat 1");
  const ffaHost = new Client("FfaHost", "player");
  const pia = new Client("Pia", "player");
  const tv3 = new Client("TV3", "viewer");
  await ffaHost.connect(pin3, room3.data.token);
  await pia.connect(pin3, piaJoin.data.token);
  ffaHost.send({ type: "lobby", action: "setSeatCount", seatCount: 3 });
  await ffaHost.waitFor((v) => v.seatCount === 3, "FFA seat count 3");
  check(true, "host can set a 3-seat (1v1v1) table");
  ffaHost.send({ type: "lobby", action: "toggleCpu", seat: 2 });
  await ffaHost.waitFor((v) => v.seats[2].kind === "cpu", "FFA cpu seat filled");
  const viewer3Join = await api("POST", "/api/rooms/join", { pin: pin3, name: "TV3", viewer: true });
  await tv3.connect(pin3, viewer3Join.data.token);
  await tv3.waitFor((v) => v.spectator === true, "FFA spectator lobby view");
  check(
    JSON.stringify(tv3.view.seats.map((s) => s.team)) === "[0,1,2]",
    "viewer sees three sides in FFA (blue / red / green)",
  );
  ffaHost.send({ type: "lobby", action: "start" });
  await ffaHost.waitFor((v) => v.status === "playing" && v.game, "FFA game started");
  check(ffaHost.view.game.hand.length === 6, "FFA deals 6 cards each (host)");
  check(pia.view.game.hand.length === 6, "FFA deals 6 cards each (joiner)");
  check(
    Array.isArray(ffaHost.view.game.sequences) && ffaHost.view.game.sequences.length === 3,
    "FFA tracks sequences for three sides",
  );
  // Play: the two humans act from their views; the CPU seat answers
  // on its own. Wait for the CPU's turn to come around AND for a
  // green (third-side) chip to land on the board.
  const ffaCurrents = new Set();
  let ffaMoves = 0;
  const actFfa = (client) => {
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
      ffaMoves++;
    } else if (v.game.canPass) {
      client.send({ type: "move", gameAction: { kind: "pass" } });
      ffaMoves++;
    }
  };
  const ffaDeadline = Date.now() + 60000;
  let greenOnBoard = false;
  while (Date.now() < ffaDeadline) {
    actFfa(ffaHost);
    actFfa(pia);
    if (tv3.view?.game) {
      ffaCurrents.add(tv3.view.game.current);
      greenOnBoard = tv3.view.game.chips.some((c) => c && c.team === 2);
    }
    if (ffaMoves >= 3 && ffaCurrents.has(2) && greenOnBoard) break;
    await new Promise((r) => setTimeout(r, 120));
  }
  check(ffaMoves >= 3, `FFA humans played turns over WS (${ffaMoves} moves)`);
  check(ffaCurrents.has(2), "the CPU-filled third seat takes its turns in FFA");
  check(greenOnBoard, "green (third-side) chips appear on the board");
  ffaHost.close();
  pia.close();
  tv3.close();

  // Privacy verdict across every payload captured.
  const allViolations = [
    ...ana.violations,
    ...ben.violations,
    ...tv.violations,
    ...late.violations,
    ...ana2.violations,
    ...host2.violations,
    ...cleo.violations,
    ...tv2.violations,
    ...ffaHost.violations,
    ...pia.violations,
    ...tv3.violations,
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
