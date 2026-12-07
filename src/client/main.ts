import { connectRoomSocket, el } from "./common.js";
import { music } from "./music.js";
import { TurnAlerter } from "./turn-alerts.js";
import type { GameAction, PlayerView } from "../shared/types.js";
import { isOneEyedJack, isTwoEyedJack, rankOf, suitOf } from "../shared/types.js";

/* ---------- view types mirrored from the server ---------- */
interface SeatPublic {
  index: number;
  kind: "open" | "human" | "cpu";
  name: string;
  connected: boolean;
  team: number;
  avatar: string | null;
}
type CpuLevel = "easy" | "normal" | "hard";
interface RoomView {
  pin: string;
  status: "lobby" | "playing" | "finished";
  seatCount: number;
  youSeat: number;
  isHost: boolean;
  seats: SeatPublic[];
  game: PlayerView | null;
  log: string[];
  sequenceLines: number[][][] | null;
  cpuLevels: { partner: CpuLevel; opponent: CpuLevel };
}
interface SpectatorGame {
  seatCount: number;
  layout: PlayerView["layout"];
  chips: PlayerView["chips"];
  locked: boolean[];
  handCounts: number[];
  drawCount: number;
  current: number;
  phase: "playing" | "finished";
  winner: number | "draw" | null;
  sequences: number[];
}
interface TableView {
  spectator: true;
  pin: string;
  status: "lobby" | "playing" | "finished";
  seatCount: number;
  seats: SeatPublic[];
  game: SpectatorGame | null;
  log: string[];
  sequenceLines: number[][][] | null;
  cpuLevels: { partner: CpuLevel; opponent: CpuLevel };
}

const SUIT_GLYPH: Record<string, string> = { S: "♠", H: "♥", D: "♦", C: "♣" };
/** Side names by side index — the third side (green) exists only in 1v1v1. */
const SIDE_NAMES = ["Blue", "Red", "Green"];

let session: {
  pin: string;
  token: string;
  name: string;
  viewer?: boolean;
} | null = null;
let socket: { send: (m: unknown) => void; close: () => void } | null = null;
let view: RoomView | null = null;
let spectatorView: TableView | null = null;
let selectedCard = -1;
let myAvatar: string | null = null;

/**
 * Turn alerts (v4): vibration + chime + YOUR TURN pill/glow + tab
 * title flash + one idle reminder, fired by a DOM-free state machine
 * (turn-alerts.ts) fed from render(). The chime rides the music
 * module, so it follows the same on/off preference as the music.
 */
const turnAlerts = new TurnAlerter(
  {
    vibrate: (pattern) => {
      try {
        navigator.vibrate?.(pattern);
      } catch {
        /* unsupported platform (e.g. iOS Safari) — visuals still fire */
      }
    },
    chime: (kind) => music.chime(kind === "reminder"),
    pill: (on) => {
      const pill = document.getElementById("turn-pill");
      if (pill) pill.classList.toggle("show", on);
      document.getElementById("board")?.classList.toggle("turn-glow", on);
      document.getElementById("hand-wrap")?.classList.toggle("turn-glow", on);
    },
    setTitle: (t) => {
      document.title = t;
    },
    getTitle: () => document.title,
  },
  { isHidden: () => document.hidden || !document.hasFocus() },
);

function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

function avatarHtml(seat: SeatPublic, cls: string): string {
  if (seat.avatar) {
    return `<img class="${cls}" src="${seat.avatar}" alt="" />`;
  }
  return `<span class="${cls} initials team${seat.team}">${escapeHtml(initialsOf(seat.name))}</span>`;
}

function toast(msg: string): void {
  const t = el<HTMLDivElement>("toast");
  t.textContent = msg;
  t.classList.add("show");
  setTimeout(() => t.classList.remove("show"), 2600);
}

function showScreen(id: string): void {
  for (const s of ["screen-home", "screen-lobby", "screen-game", "screen-viewer"]) {
    el<HTMLDivElement>(s).style.display = s === id ? "" : "none";
  }
}

/* ---------- session / connection ---------- */

function saveSession(): void {
  if (session) localStorage.setItem("seq-session", JSON.stringify(session));
}

function clearSession(): void {
  session = null;
  localStorage.removeItem("seq-session");
}

/** Remember the player's name on this device (sensible prefill). */
function rememberName(name: string): void {
  try {
    localStorage.setItem("seq-name", name);
  } catch {
    /* ignore */
  }
  if (session) {
    session.name = name;
    saveSession();
  }
}

async function createRoom(): Promise<void> {
  const name = el<HTMLInputElement>("name-input").value.trim() || "Host";
  rememberName(name);
  const resp = await fetch("/api/rooms", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, avatar: myAvatar }),
  });
  const data = await resp.json();
  if (!resp.ok) return toast(data.error ?? "could not create room");
  session = { pin: data.pin, token: data.token, name };
  saveSession();
  connect();
}

async function joinRoom(pin: string, token?: string): Promise<void> {
  const name = el<HTMLInputElement>("name-input").value.trim() || "Player";
  if (!token) rememberName(name);
  const resp = await fetch("/api/rooms/join", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(token ? { pin, token } : { pin, name, avatar: myAvatar }),
  });
  const data = await resp.json();
  if (!resp.ok) return toast(data.error ?? "could not join room");
  session = { pin: data.pin, token: data.token, name };
  saveSession();
  connect();
}

/** Join as a spectator: no seat, no hand — the broadcast table view. */
async function joinViewer(pin: string): Promise<void> {
  const name = el<HTMLInputElement>("name-input").value.trim() || "Viewer";
  const resp = await fetch("/api/rooms/join", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pin, name, viewer: true }),
  });
  const data = await resp.json();
  if (!resp.ok) return toast(data.error ?? "could not join as viewer");
  session = { pin: data.pin, token: data.token, name, viewer: true };
  saveSession();
  connect();
}

function connect(): void {
  if (!session) return;
  socket?.close();
  selectedCard = -1;
  music.configure(session.viewer ? "viewer" : "player");
  renderMusicButtons();
  socket = connectRoomSocket(session.pin, session.token, {
    onView: (v) => {
      if ((v as TableView).spectator) spectatorView = v as TableView;
      else view = v as RoomView;
      render();
    },
    onError: (e) => toast(e),
    onConnectionChange: (up) => {
      el<HTMLDivElement>("conn-dot").style.background = up ? "#43a047" : "#c62828";
    },
  });
}

function leaveRoom(): void {
  socket?.close();
  socket = null;
  view = null;
  spectatorView = null;
  music.sync(false);
  turnAlerts.dispose();
  clearSession();
  showScreen("screen-home");
}

function renderMusicButtons(): void {
  const label = music.isEnabled() ? "🔊 Music on" : "🔇 Music off";
  for (const id of ["music-btn", "viewer-music-btn"]) {
    const btn = document.getElementById(id) as HTMLButtonElement | null;
    if (btn) btn.textContent = label;
  }
}

function toggleMusic(): void {
  music.setEnabled(!music.isEnabled());
  renderMusicButtons();
}

/* ---------- rendering ---------- */

function render(): void {
  if (session?.viewer) {
    if (!spectatorView) return;
    showScreen("screen-viewer");
    renderViewer();
    // Viewer music: ON by default since v3 (an explicit toggle-off
    // on this device is still honoured — see music.ts).
    music.sync(
      spectatorView.status === "playing" &&
        spectatorView.game?.phase === "playing",
    );
    return;
  }
  if (!view) return;
  // Ambient music plays while a game is live; it fades out in the
  // lobby, on the end screen, and when leaving the room.
  music.sync(view.status === "playing" && view.game?.phase === "playing");
  if (view.status === "lobby") {
    // No live game: cancel any turn alert (also resets its memory,
    // so a rematch's restarted turn counter still alerts).
    turnAlerts.update(null, false);
    showScreen("screen-lobby");
    renderLobby();
  } else {
    showScreen("screen-game");
    renderGame();
  }
}

function teamChipClass(team: number): string {
  return team === 0 ? "chip-blue" : team === 2 ? "chip-green" : "chip-red";
}

/** Sides contesting a game, by seat count (3 in the 1v1v1 free-for-all). */
function sidesInPlay(seatCount: number): number[] {
  return seatCount === 3 ? [0, 1, 2] : [0, 1];
}

/** "Blue sequences: 1 · Red sequences: 0 · Draw pile: 42" (+ FFA note). */
function scoreText(
  sequences: number[],
  drawCount: number,
  seatCount: number,
  phase: string,
): string {
  const parts = sidesInPlay(seatCount).map(
    (s) => `${SIDE_NAMES[s]} sequences: ${sequences[s] ?? 0}`,
  );
  let text = `${parts.join(" · ")} · Draw pile: ${drawCount}`;
  if (seatCount === 3 && phase === "playing") {
    text += " · First sequence wins!";
  }
  return text;
}

/** Winner banner text: the winning PLAYER in FFA, the team otherwise. */
function winnerText(
  winner: number | "draw",
  seats: SeatPublic[],
  seatCount: number,
): string {
  if (winner === "draw") return "🤝 It's a draw!";
  if (seatCount === 3) return `🏆 ${seats[winner]?.name ?? "Someone"} wins!`;
  return `🏆 ${SIDE_NAMES[winner]} wins!`;
}

function renderLobby(): void {
  if (!view) return;
  const v = view;
  el<HTMLSpanElement>("lobby-pin").textContent = v.pin;
  const joinUrl = `${location.origin}/?pin=${v.pin}`;
  el<HTMLAnchorElement>("lobby-link").textContent = joinUrl;
  el<HTMLAnchorElement>("lobby-link").href = joinUrl;

  const seats = el<HTMLDivElement>("lobby-seats");
  seats.innerHTML = "";
  for (const seat of v.seats) {
    const row = document.createElement("div");
    row.className = "seat-row";
    const dot = seat.kind === "cpu" ? "🤖" : seat.kind === "open" ? "·" : seat.connected ? "🟢" : "⚪";
    const kind =
      seat.kind === "cpu" ? "CPU" : seat.kind === "open" ? "Open seat" : seat.index === v.youSeat ? "You" : "Player";
    // Your own avatar is a tap target: it reopens the camera picker,
    // and the change is broadcast to the whole room (players + viewer).
    const avatar =
      seat.index === v.youSeat
        ? `<label class="avatar-edit" for="avatar-input-camera" title="Change your photo">${avatarHtml(seat, "seat-avatar")}</label>`
        : avatarHtml(seat, "seat-avatar");
    row.innerHTML = `
      ${avatar}
      <span class="seat-team ${teamChipClass(seat.team)}"></span>
      <span class="seat-name">${escapeHtml(seat.name)}</span>
      <span class="seat-kind">${dot} ${kind}</span>`;
    if (v.isHost && seat.kind !== "human") {
      const btn = document.createElement("button");
      btn.className = "btn small";
      btn.textContent = seat.kind === "open" ? "Fill with CPU" : "Make open";
      btn.onclick = () =>
        socket?.send({ type: "lobby", action: "toggleCpu", seat: seat.index });
      row.appendChild(btn);
    }
    seats.appendChild(row);
  }

  const controls = el<HTMLDivElement>("lobby-host-controls");
  controls.style.display = v.isHost ? "" : "none";
  for (const btn of Array.from(
    document.querySelectorAll<HTMLButtonElement>(".seatcount-btn"),
  )) {
    btn.classList.toggle(
      "active",
      Number(btn.dataset.count) === v.seatCount,
    );
  }
  for (const btn of Array.from(
    document.querySelectorAll<HTMLButtonElement>(".level-btn"),
  )) {
    const group = btn.dataset.group as "partner" | "opponent";
    btn.classList.toggle("active", v.cpuLevels[group] === btn.dataset.level);
  }
  // In a 1v1v1 room there is no partner: the partner-level control is
  // hidden and every CPU plays at the opponent level (server-enforced).
  const partnerRow = document.getElementById("level-row-partner");
  if (partnerRow) partnerRow.style.display = v.seatCount === 3 ? "none" : "";
  el<HTMLParagraphElement>("lobby-levels-ro").textContent =
    v.seatCount === 3
      ? `CPU level (all CPUs in 1v1v1): ${v.cpuLevels.opponent}`
      : `CPU levels — your team's CPUs: ${v.cpuLevels.partner} · opposing CPUs: ${v.cpuLevels.opponent}`;

  const allReady = v.seats.every((s) => s.kind !== "open");
  el<HTMLButtonElement>("start-btn").disabled = !allReady;
  el<HTMLParagraphElement>("lobby-hint").textContent = v.isHost
    ? allReady
      ? "Everyone's in — start when you're ready."
      : "Fill every seat with a player or a CPU to start."
    : "Waiting for the host to start…";
}

function cardFace(card: string, mini = false): HTMLDivElement {
  const d = document.createElement("div");
  const red = suitOf(card) === "H" || suitOf(card) === "D";
  d.className = `cardface${mini ? " mini" : ""}${red ? " red" : ""}`;
  d.innerHTML = `<span class="rank">${rankOf(card)}</span><span class="suit">${SUIT_GLYPH[suitOf(card)]}</span>`;
  return d;
}

function renderGame(): void {
  if (!view || !view.game) return;
  const v = view;
  const g = view.game;

  // Turn alerts: feed the state machine on every render. The key
  // changes every turn, so the bundle fires exactly once per turn
  // even though views arrive on every broadcast.
  if (g.phase === "playing") {
    turnAlerts.update(`${v.pin}:${g.turnNumber}`, g.isYourTurn);
  } else {
    turnAlerts.update(null, false);
  }

  // Header strip: players + counts + turn.
  const strip = el<HTMLDivElement>("players-strip");
  strip.innerHTML = "";
  v.seats.forEach((seat, i) => {
    const p = document.createElement("div");
    p.className = `player-pill${g.current === i && g.phase === "playing" ? " on-turn" : ""}`;
    p.innerHTML = `${avatarHtml(seat, "pill-avatar")}<span class="seat-team ${teamChipClass(seat.team)}"></span>
      <span class="pill-name">${escapeHtml(seat.name)}${i === v.youSeat ? " (you)" : ""}</span>
      <span class="pill-count">🂠 ${g.handCounts[i]}</span>
      ${seat.kind === "human" && !seat.connected ? '<span class="pill-off">offline · CPU playing</span>' : ""}`;
    strip.appendChild(p);
  });
  el<HTMLDivElement>("score-line").textContent = scoreText(
    g.sequences,
    g.drawCount,
    v.seatCount,
    g.phase,
  );

  const banner = el<HTMLDivElement>("turn-banner");
  if (g.phase === "finished") {
    banner.textContent = winnerText(g.winner ?? "draw", v.seats, v.seatCount);
    banner.className = "turn-banner finished";
  } else if (g.isYourTurn) {
    // v5: the banner stays EMPTY on your turn — the turn pill
    // (turn-alerts.ts) is the single "your turn" indicator, and the
    // .turn-banner:empty rule hides the empty bar entirely. The
    // banner still speaks for the opponent's turn (below) and for
    // the finished game (above).
    banner.textContent = "";
    banner.className = "turn-banner";
  } else {
    banner.textContent = `${view.seats[g.current].name} is playing…`;
    banner.className = "turn-banner";
  }

  // Board.
  const inSequence = new Set<number>();
  if (view.sequenceLines) {
    for (const lines of view.sequenceLines)
      for (const line of lines) for (const cell of line) inSequence.add(cell);
  }
  const myMoves = new Map<number, { kind: string; targets: number[] }>();
  for (const m of g.moves) myMoves.set(m.cardIndex, m);
  const selected = myMoves.get(selectedCard);
  const targets = new Set<number>(selected?.targets ?? []);

  const board = el<HTMLDivElement>("board");
  board.innerHTML = "";
  g.layout.forEach((cellCard, i) => {
    const cell = document.createElement("div");
    cell.className = "cell";
    if (cellCard === "FREE") {
      cell.classList.add("free");
      cell.innerHTML = `<span class="free-star">★</span>`;
    } else {
      cell.appendChild(cardFace(cellCard, true));
    }
    if (targets.has(i)) {
      cell.classList.add(selected?.kind === "remove" ? "target-remove" : "target");
      cell.onclick = () => playSelected(i);
    }
    if (inSequence.has(i)) cell.classList.add("in-sequence");
    const chip = g.chips[i];
    if (chip) {
      const c = document.createElement("div");
      c.className = `chip ${teamChipClass(chip.team)}${g.locked[i] ? " locked" : ""}`;
      if (g.locked[i]) c.innerHTML = "<span>★</span>";
      cell.appendChild(c);
    }
    board.appendChild(cell);
  });

  // Hand.
  const hand = el<HTMLDivElement>("hand");
  hand.innerHTML = "";
  g.hand.forEach((card, idx) => {
    const wrap = document.createElement("div");
    wrap.className = "hand-card";
    const face = cardFace(card);
    const isDead = g.deadCardIndices.includes(idx);
    if (idx === selectedCard) face.classList.add("selected");
    if (isDead) face.classList.add("dead");
    face.onclick = () => {
      if (!g.isYourTurn) return;
      selectedCard = selectedCard === idx ? -1 : idx;
      renderGame();
    };
    wrap.appendChild(face);
    if (isTwoEyedJack(card)) wrap.insertAdjacentHTML("beforeend", `<div class="tag wild">WILD</div>`);
    else if (isOneEyedJack(card)) wrap.insertAdjacentHTML("beforeend", `<div class="tag remove">REMOVE</div>`);
    else if (isDead) wrap.insertAdjacentHTML("beforeend", `<div class="tag dead-tag">DEAD</div>`);
    if (isDead && g.canExchange) {
      const btn = document.createElement("button");
      btn.className = "btn small exchange-btn";
      btn.textContent = "⇄ Exchange";
      btn.onclick = () => sendMove({ kind: "exchange", cardIndex: idx });
      wrap.appendChild(btn);
    }
    hand.appendChild(wrap);
  });

  el<HTMLButtonElement>("pass-btn").style.display = g.canPass ? "" : "none";

  // Log.
  const log = el<HTMLDivElement>("move-log");
  log.innerHTML = view.log
    .slice()
    .reverse()
    .map((l) => `<div class="log-line">${escapeHtml(l)}</div>`)
    .join("");

  // End-of-game controls.
  const over = el<HTMLDivElement>("game-over");
  over.style.display = g.phase === "finished" ? "" : "none";
  el<HTMLDivElement>("host-over-controls").style.display = view.isHost
    ? ""
    : "none";
}

function playSelected(cell: number): void {
  if (!view?.game || selectedCard < 0) return;
  const move = view.game.moves.find((m) => m.cardIndex === selectedCard);
  if (!move) return;
  sendMove(
    move.kind === "place"
      ? { kind: "place", cardIndex: selectedCard, cell }
      : { kind: "remove", cardIndex: selectedCard, cell },
  );
  selectedCard = -1;
}

function sendMove(action: GameAction): void {
  // Completing a play silences the turn alert right away; the
  // dead-card exchange is mid-turn, so the alert stays armed for it.
  if (action.kind !== "exchange") turnAlerts.notifyPlayed();
  socket?.send({ type: "move", gameAction: action });
}

/* ---------- spectator (broadcast) screen ---------- */

/**
 * Panel placement around the table, per seat count — as CSS grid
 * areas (see #table-wrap in styles.css). Panels live in normal flow
 * in the areas around the board's centre cell; nothing is positioned
 * over the table, so the board is never covered at any size.
 */
const PANEL_AREA: Record<number, string[]> = {
  2: ["bottom", "top"],
  3: ["bottom", "tr", "tl"],
  4: ["bottom", "right", "top", "left"],
  6: ["bottom", "br", "tr", "top", "tl", "bl"],
};

function renderViewer(): void {
  const tv = spectatorView;
  if (!tv) return;
  const g = tv.game;

  const action = el<HTMLDivElement>("viewer-action");
  const score = el<HTMLDivElement>("viewer-score");
  if (tv.status === "lobby") {
    action.textContent = "⏳ In the lobby — waiting for the game to start…";
    score.textContent = `Room PIN ${tv.pin}`;
  } else if (g) {
    if (g.phase === "finished") {
      action.textContent =
        g.winner === "draw"
          ? "🤝 Game over — a draw!"
          : winnerText(g.winner ?? "draw", tv.seats, tv.seatCount);
    } else {
      const current = tv.seats[g.current];
      action.textContent = `${current.name} is playing…`;
    }
    score.textContent = scoreText(
      g.sequences,
      g.drawCount,
      tv.seatCount,
      g.phase,
    );
  }

  // Seat panels around the table (grid areas — never over the board).
  const wrap = el<HTMLDivElement>("table-wrap");
  wrap.querySelectorAll(".seat-panel").forEach((n) => n.remove());
  const areas = PANEL_AREA[tv.seatCount] ?? PANEL_AREA[4];
  tv.seats.forEach((seat, i) => {
    const area = areas[i % areas.length];
    const panel = document.createElement("div");
    panel.className = `seat-panel pos-${area}${g && g.phase === "playing" && g.current === i ? " on-turn" : ""}`;
    panel.innerHTML = `
      ${avatarHtml(seat, "panel-avatar")}
      <div class="panel-meta">
        <div class="panel-name">${escapeHtml(seat.name)}</div>
        <div class="panel-sub"><span class="seat-team ${teamChipClass(seat.team)}"></span>
        ${SIDE_NAMES[seat.team]} · 🂠 ${g ? g.handCounts[i] : 0}${seat.kind === "cpu" ? " · CPU" : ""}</div>
      </div>`;
    wrap.appendChild(panel);
  });

  // Board (public rendering only — no targets, no interaction).
  const board = el<HTMLDivElement>("viewer-board");
  board.innerHTML = "";
  if (g) {
    const inSequence = new Set<number>();
    if (tv.sequenceLines) {
      for (const lines of tv.sequenceLines)
        for (const line of lines) for (const cell of line) inSequence.add(cell);
    }
    g.layout.forEach((cellCard, i) => {
      const cell = document.createElement("div");
      cell.className = "cell";
      if (cellCard === "FREE") {
        cell.classList.add("free");
        cell.innerHTML = `<span class="free-star">★</span>`;
      } else {
        cell.appendChild(cardFace(cellCard, true));
      }
      if (inSequence.has(i)) cell.classList.add("in-sequence");
      const chip = g.chips[i];
      if (chip) {
        const c = document.createElement("div");
        c.className = `chip ${teamChipClass(chip.team)}${g.locked[i] ? " locked" : ""}`;
        if (g.locked[i]) c.innerHTML = "<span>★</span>";
        cell.appendChild(c);
      }
      board.appendChild(cell);
    });
  }

  const lastLine = el<HTMLDivElement>("viewer-last");
  lastLine.textContent = tv.log.length ? tv.log[tv.log.length - 1] : "";
  const log = el<HTMLDivElement>("viewer-log");
  log.innerHTML = tv.log
    .slice(-5)
    .reverse()
    .map((l) => `<div class="log-line">${escapeHtml(l)}</div>`)
    .join("");
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (ch) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!,
  );
}

/* ---------- wiring ---------- */

/** Downscale a picked photo to a <=128x128 JPEG data URL (server-capped). */
function downscaleAvatar(file: File): void {
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.onload = () => {
    const size = 128;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const scale = Math.max(size / img.width, size / img.height);
    const w = img.width * scale;
    const h = img.height * scale;
    ctx.drawImage(img, (size - w) / 2, (size - h) / 2, w, h);
    URL.revokeObjectURL(url);
    myAvatar = canvas.toDataURL("image/jpeg", 0.85);
    localStorage.setItem("seq-avatar", myAvatar);
    renderAvatarPreview();
    if (socket && session && !session.viewer) {
      socket.send({ type: "profile", avatar: myAvatar });
    }
  };
  img.onerror = () => {
    URL.revokeObjectURL(url);
    toast("Could not read that photo — try another one");
  };
  img.src = url;
}

/** Remove the photo everywhere: local preview, storage, and the room. */
function clearAvatar(): void {
  myAvatar = null;
  try {
    localStorage.removeItem("seq-avatar");
  } catch {
    /* ignore */
  }
  renderAvatarPreview();
  if (socket && session && !session.viewer) {
    socket.send({ type: "profile", avatar: null });
  }
}

function renderAvatarPreview(): void {
  for (const id of ["avatar-preview", "lobby-avatar-preview"]) {
    const prev = document.getElementById(id) as HTMLDivElement | null;
    if (!prev) continue;
    if (myAvatar) {
      prev.innerHTML = `<img src="${myAvatar}" alt="" />`;
    } else {
      prev.textContent = "?";
    }
  }
  for (const id of ["avatar-remove", "lobby-avatar-remove"]) {
    const btn = document.getElementById(id) as HTMLButtonElement | null;
    if (btn) btn.style.display = myAvatar ? "" : "none";
  }
}

function init(): void {
  try {
    myAvatar = localStorage.getItem("seq-avatar");
  } catch {
    myAvatar = null;
  }
  renderAvatarPreview();
  // Camera-first avatar picking: one input opens the camera directly
  // (capture="user"), the other opens the photo gallery. Both live on
  // the home screen's DOM, so the lobby's labels can trigger them too.
  for (const id of ["avatar-input-camera", "avatar-input-gallery"]) {
    el<HTMLInputElement>(id).onchange = (ev) => {
      const input = ev.target as HTMLInputElement;
      const file = input.files?.[0];
      input.value = "";
      if (file) downscaleAvatar(file);
    };
  }
  el<HTMLButtonElement>("avatar-remove").onclick = clearAvatar;
  el<HTMLButtonElement>("lobby-avatar-remove").onclick = clearAvatar;
  // Names are edited ONLY on the home (entry) screen — there is no
  // name field in the lobby or on the game screen (v4).
  // Prefill the home name field with the last name used on this device.
  try {
    const savedName = localStorage.getItem("seq-name");
    if (savedName) el<HTMLInputElement>("name-input").value = savedName;
  } catch {
    /* ignore */
  }
  el<HTMLButtonElement>("music-btn").onclick = toggleMusic;
  el<HTMLButtonElement>("viewer-music-btn").onclick = toggleMusic;
  renderMusicButtons();
  // Any tap is a user gesture: wake the music context if it should play.
  document.addEventListener("pointerdown", () => music.kick());
  el<HTMLButtonElement>("create-btn").onclick = () => void createRoom();
  el<HTMLButtonElement>("join-btn").onclick = () => {
    const pin = el<HTMLInputElement>("pin-input").value.trim();
    if (/^\d{6}$/.test(pin)) void joinRoom(pin);
    else toast("Enter the 6-digit PIN");
  };
  el<HTMLButtonElement>("watch-btn").onclick = () => {
    const pin = el<HTMLInputElement>("pin-input").value.trim();
    if (/^\d{6}$/.test(pin)) void joinViewer(pin);
    else toast("Enter the 6-digit PIN");
  };
  el<HTMLButtonElement>("leave-btn").onclick = leaveRoom;
  el<HTMLButtonElement>("leave-btn-2").onclick = leaveRoom;
  el<HTMLButtonElement>("leave-btn-3").onclick = leaveRoom;
  for (const btn of Array.from(
    document.querySelectorAll<HTMLButtonElement>(".level-btn"),
  )) {
    btn.onclick = () => {
      if (!view) return;
      const group = btn.dataset.group as "partner" | "opponent";
      const next = { ...view.cpuLevels, [group]: btn.dataset.level };
      socket?.send({
        type: "lobby",
        action: "setCpuLevels",
        partner: next.partner,
        opponent: next.opponent,
      });
    };
  }
  for (const btn of Array.from(
    document.querySelectorAll<HTMLButtonElement>(".seatcount-btn"),
  )) {
    btn.onclick = () =>
      socket?.send({
        type: "lobby",
        action: "setSeatCount",
        seatCount: Number(btn.dataset.count),
      });
  }
  el<HTMLButtonElement>("start-btn").onclick = () =>
    socket?.send({ type: "lobby", action: "start" });
  el<HTMLButtonElement>("rematch-btn").onclick = () =>
    socket?.send({ type: "lobby", action: "rematch" });
  el<HTMLButtonElement>("tolobby-btn").onclick = () =>
    socket?.send({ type: "lobby", action: "toLobby" });
  el<HTMLButtonElement>("pass-btn").onclick = () =>
    sendMove({ kind: "pass" });

  // QR for the lobby join link.
  const qrImg = el<HTMLImageElement>("lobby-qr");
  const params = new URLSearchParams(location.search);
  const pinFromUrl = params.get("pin");
  if (pinFromUrl) el<HTMLInputElement>("pin-input").value = pinFromUrl;

  const showQr = async (pin: string) => {
    const url = `${location.origin}/?pin=${pin}`;
    const resp = await fetch("/api/qr", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
    });
    if (resp.ok) {
      const svg = await resp.text();
      qrImg.src = `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
      qrImg.style.display = "";
    }
  };
  // Refresh the QR whenever the lobby renders with a PIN.
  setInterval(() => {
    if (view && view.status === "lobby" && qrImg.dataset.pin !== view.pin) {
      qrImg.dataset.pin = view.pin;
      void showQr(view.pin);
    }
  }, 800);

  // Resume a previous session if we have a token.
  try {
    const saved = localStorage.getItem("seq-session");
    if (saved) {
      const parsed = JSON.parse(saved) as { pin: string; token: string; name: string };
      session = parsed;
      void (async () => {
        const resp = await fetch("/api/rooms/join", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ pin: parsed.pin, token: parsed.token }),
        });
        if (resp.ok) connect();
        else clearSession();
      })();
    }
  } catch {
    /* fresh start */
  }
}

document.addEventListener("DOMContentLoaded", init);
