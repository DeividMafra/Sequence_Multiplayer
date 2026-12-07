/**
 * Room manager: PIN rooms, lobbies, seat claims, CPU seats, reconnects.
 *
 * The server is authoritative: it owns the GameState and only ever sends a
 * client its own PlayerView (own hand; everyone else as card counts).
 * A disconnected human seat is played by the CPU until the player
 * reconnects with their token and reclaims it.
 */
import { randomBytes, randomInt } from "crypto";
import type { WebSocket } from "ws";
import {
  CpuLevel,
  GameAction,
  GameState,
  PlayerView,
  rankOf,
  sequencesToWin,
  suitOf,
  teamOfSeat,
} from "../shared/types";
import {
  applyAction,
  buildPlayerView,
  buildSpectatorView,
  createGame,
  mulberry32,
  sequenceLines,
} from "../shared/engine";
import { playCpuTurn } from "../shared/cpu";
import type { SpectatorView } from "../shared/types";

export type SeatKind = "open" | "human" | "cpu";

export interface Seat {
  kind: SeatKind;
  name: string;
  token: string | null;
  connected: boolean;
  /** Public profile photo (small JPEG/PNG data URL) or null = initials disc. */
  avatar: string | null;
}

export interface SeatPublic {
  index: number;
  kind: SeatKind;
  name: string;
  connected: boolean;
  team: number;
  avatar: string | null;
}

export interface RoomView {
  pin: string;
  status: "lobby" | "playing" | "finished";
  seatCount: number;
  youSeat: number;
  isHost: boolean;
  seats: SeatPublic[];
  game: PlayerView | null;
  log: string[];
  sequenceLines: number[][][] | null;
  /** Host-set CPU difficulty: partner = host's team, opponent = other team. */
  cpuLevels: { partner: CpuLevel; opponent: CpuLevel };
}

/** What a spectator (Viewer) client receives: public table state ONLY. */
export interface TableView {
  spectator: true;
  pin: string;
  status: "lobby" | "playing" | "finished";
  seatCount: number;
  seats: SeatPublic[];
  game: SpectatorView | null;
  log: string[];
  sequenceLines: number[][][] | null;
  cpuLevels: { partner: CpuLevel; opponent: CpuLevel };
}

/** Display names are capped at 24 characters (after cleaning). */
export const MAX_NAME_CHARS = 24;

/**
 * Clean a display name: strip control characters and trim. Returns ""
 * for non-strings and for names that are empty once cleaned — callers
 * decide the fallback (join: "Player N"; profile edit: keep previous).
 */
export function cleanName(raw: unknown): string {
  if (typeof raw !== "string") return "";
  // eslint-disable-next-line no-control-regex
  return raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim();
}

/** Avatars are client-downscaled to <=128x128 JPEG; cap the payload anyway. */
const MAX_AVATAR_CHARS = 100_000;
export function isValidAvatar(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= MAX_AVATAR_CHARS &&
    /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(value)
  );
}

const SUIT_GLYPH: Record<string, string> = {
  S: "♠",
  H: "♥",
  D: "♦",
  C: "♣",
};

export function cardLabel(card: string): string {
  return `${rankOf(card)}${SUIT_GLYPH[suitOf(card)] ?? ""}`;
}

const CPU_NAMES = ["Chip", "Ada", "Bo", "Cleo", "Dex", "Echo"];
const CPU_TURN_MS = 850;

export class Room {
  pin: string;
  status: "lobby" | "playing" | "finished" = "lobby";
  seatCount = 4;
  /** CPU difficulty set by the host in the lobby; locked once started. */
  cpuLevels: { partner: CpuLevel; opponent: CpuLevel } = {
    partner: "normal",
    opponent: "normal",
  };
  seats: Seat[] = [];
  /** Spectator tokens -> display name. Viewers hold no seat and no hand. */
  viewers = new Map<string, { name: string }>();
  game: GameState | null = null;
  log: string[] = [];
  /** ws -> seat index; -1 means a spectator connection. */
  clients = new Map<WebSocket, number>();
  createdAt = Date.now();
  lastActivity = Date.now();
  private cpuTimer: NodeJS.Timeout | null = null;
  private eventCursor = 0;
  onChange: (() => void) | null = null;

  constructor(
    pin: string,
    hostName: string,
    hostToken: string,
    hostAvatar: string | null = null,
  ) {
    this.pin = pin;
    this.resetSeats();
    this.seats[0] = {
      kind: "human",
      name: cleanName(hostName).slice(0, MAX_NAME_CHARS) || "Host",
      token: hostToken,
      connected: false,
      avatar: hostAvatar,
    };
  }

  private resetSeats(): void {
    this.seats = Array.from({ length: this.seatCount }, (_, i) => ({
      kind: "open" as SeatKind,
      name: `Player ${i + 1}`,
      token: null,
      connected: false,
      avatar: null,
    }));
  }

  get hostSeat(): number {
    return 0;
  }

  seatByToken(token: string): number {
    return this.seats.findIndex((s) => s.token !== null && s.token === token);
  }

  /** Resolve a token to a seated player or a spectator. */
  tokenRole(
    token: string,
  ): { kind: "seat"; seat: number } | { kind: "viewer" } | null {
    const seat = this.seatByToken(token);
    if (seat >= 0) return { kind: "seat", seat };
    if (this.viewers.has(token)) return { kind: "viewer" };
    return null;
  }

  addViewer(name: string): { token: string } {
    const token = randomBytes(16).toString("hex");
    this.viewers.set(token, { name: name || "Viewer" });
    this.touch();
    return { token };
  }

  /** Set (or clear, with null) a seated player's public avatar photo. */
  setAvatar(seatIndex: number, avatar: unknown): string | null {
    return this.setProfile(seatIndex, { avatar });
  }

  /**
   * Update a seated player's PUBLIC profile — display name and/or
   * avatar photo. Display-only: it never touches seats, teams, hands
   * or turn state, so it is safe in the lobby and mid-game alike.
   *
   * Name rules: the value is cleaned (control characters stripped,
   * trimmed); empty after cleaning keeps the previous name; more than
   * MAX_NAME_CHARS characters is rejected. Avatar rules are unchanged
   * (small image data URL, or null to clear). A field that is absent
   * (undefined) is left alone; valid parts are applied even when the
   * other part is rejected, and the rejection is reported.
   */
  setProfile(
    seatIndex: number,
    profile: { name?: unknown; avatar?: unknown },
  ): string | null {
    const seat = this.seats[seatIndex];
    if (!seat || seat.kind !== "human") return "no such player seat";
    let error: string | null = null;
    let changed = false;
    if (profile.name !== undefined) {
      const cleaned = cleanName(profile.name);
      if (cleaned.length > MAX_NAME_CHARS) {
        error = `name must be at most ${MAX_NAME_CHARS} characters`;
      } else if (cleaned.length > 0 && cleaned !== seat.name) {
        seat.name = cleaned;
        changed = true;
      }
      // Empty/whitespace after cleaning: keep the previous name.
    }
    if (profile.avatar !== undefined) {
      if (profile.avatar !== null && !isValidAvatar(profile.avatar)) {
        error = error ?? "avatar must be a small image data URL";
      } else if (profile.avatar !== seat.avatar) {
        seat.avatar = profile.avatar as string | null;
        changed = true;
      }
    }
    if (changed) {
      this.touch();
      this.emit();
    }
    return error;
  }

  claimSeat(
    name: string,
    avatar: string | null = null,
  ): { seat: number; token: string } | null {
    const idx = this.seats.findIndex((s) => s.kind === "open");
    if (idx < 0) return null;
    const token = randomBytes(16).toString("hex");
    // Initial naming truncates to the cap (as the HTTP join always
    // did); only the profile-edit path rejects over-long names.
    const cleaned = cleanName(name).slice(0, MAX_NAME_CHARS);
    this.seats[idx] = {
      kind: "human",
      name: cleaned || `Player ${idx + 1}`,
      token,
      connected: false,
      avatar,
    };
    this.touch();
    return { seat: idx, token };
  }

  setSeatCount(count: number, bySeat: number): string | null {
    if (bySeat !== this.hostSeat) return "only the host can change seats";
    if (this.status !== "lobby") return "game already started";
    if (![2, 3, 4, 6].includes(count)) return "seat count must be 2, 3, 4 or 6";
    // Refuse to shrink away a joined human.
    for (let i = count; i < this.seats.length; i++) {
      if (this.seats[i].kind === "human")
        return "a player is seated beyond that size";
    }
    this.seatCount = count;
    const next: Seat[] = [];
    for (let i = 0; i < count; i++) {
      next.push(
        this.seats[i] ?? {
          kind: "open",
          name: `Player ${i + 1}`,
          token: null,
          connected: false,
          avatar: null,
        },
      );
    }
    this.seats = next;
    this.touch();
    return null;
  }

  toggleCpu(seatIndex: number, bySeat: number): string | null {
    if (bySeat !== this.hostSeat) return "only the host can assign CPUs";
    if (this.status !== "lobby") return "game already started";
    const seat = this.seats[seatIndex];
    if (!seat) return "no such seat";
    if (seat.kind === "human") return "seat is taken by a player";
    if (seat.kind === "open") {
      seat.kind = "cpu";
      seat.name = `CPU ${CPU_NAMES[seatIndex % CPU_NAMES.length]}`;
    } else {
      seat.kind = "open";
      seat.name = `Player ${seatIndex + 1}`;
    }
    this.touch();
    return null;
  }

  private allSeatsReady(): boolean {
    return this.seats.every((s) => s.kind === "human" || s.kind === "cpu");
  }

  /** Host-only, lobby-only: set the two CPU difficulty levels. */
  setCpuLevels(
    partner: unknown,
    opponent: unknown,
    bySeat: number,
  ): string | null {
    if (bySeat !== this.hostSeat) return "only the host can set CPU levels";
    if (this.status !== "lobby")
      return "CPU levels are locked once the game starts";
    const valid = (v: unknown): v is CpuLevel =>
      v === "easy" || v === "normal" || v === "hard";
    if (!valid(partner) || !valid(opponent))
      return "level must be easy, normal or hard";
    this.cpuLevels = { partner, opponent };
    this.touch();
    this.emit();
    return null;
  }

  /**
   * The difficulty that drives a seat when a CPU plays it: CPUs on the
   * host's team use the partner level, the rest use the opponent level.
   * In a 1v1v1 room there is no partner — EVERY CPU-driven seat uses
   * the opponent level (the partner setting is inapplicable there).
   */
  levelForSeat(seatIndex: number): CpuLevel {
    if (this.seatCount === 3) return this.cpuLevels.opponent;
    const hostTeam = teamOfSeat(this.hostSeat, this.seatCount);
    return teamOfSeat(seatIndex, this.seatCount) === hostTeam
      ? this.cpuLevels.partner
      : this.cpuLevels.opponent;
  }

  start(bySeat: number): string | null {
    if (bySeat !== this.hostSeat) return "only the host can start";
    if (this.status === "playing") return "game already running";
    if (!this.allSeatsReady())
      return "every seat must be a player or a CPU";
    this.game = createGame(this.seatCount, Math.random);
    this.status = "playing";
    this.eventCursor = 0;
    this.log = [`Game started — ${this.seatCount} players. Good luck!`];
    this.drainEvents();
    this.touch();
    this.scheduleCpu();
    return null;
  }

  rematch(bySeat: number): string | null {
    if (bySeat !== this.hostSeat) return "only the host can rematch";
    if (this.status !== "finished") return "game is not finished";
    return this.start(bySeat);
  }

  toLobby(bySeat: number): string | null {
    if (bySeat !== this.hostSeat) return "only the host can do that";
    this.status = "lobby";
    this.game = null;
    this.clearCpuTimer();
    this.touch();
    return null;
  }

  /** Is this seat currently driven by a CPU (a CPU seat, or a human who dropped)? */
  private seatIsCpuDriven(seatIndex: number): boolean {
    const seat = this.seats[seatIndex];
    if (!seat) return false;
    if (seat.kind === "cpu") return true;
    if (seat.kind === "human" && !seat.connected) return true;
    return false;
  }

  private clearCpuTimer(): void {
    if (this.cpuTimer) {
      clearTimeout(this.cpuTimer);
      this.cpuTimer = null;
    }
  }

  private scheduleCpu(delay = CPU_TURN_MS): void {
    this.clearCpuTimer();
    if (this.status !== "playing" || !this.game) return;
    const seat = this.game.current;
    if (!this.seatIsCpuDriven(seat)) return;
    this.cpuTimer = setTimeout(() => {
      this.cpuTimer = null;
      this.runCpuStep();
    }, delay);
  }

  private runCpuStep(): void {
    if (this.status !== "playing" || !this.game) return;
    const seat = this.game.current;
    if (!this.seatIsCpuDriven(seat)) return;
    const view = buildPlayerView(this.game, seat);
    const rng = mulberry32(
      (Date.now() ^ (seat * 2654435761)) >>> 0,
    );
    // playCpuTurn applies the full turn (exchange + play) and always
    // makes progress, so a CPU can never stall the game.
    playCpuTurn(this.game, seat, view, rng, this.levelForSeat(seat));
    this.drainEvents();
    this.touch();
    this.emit();
    this.scheduleCpu(CPU_TURN_MS);
  }

  /** A connected human plays an action for their own seat. */
  playAction(seatIndex: number, action: GameAction): string | null {
    if (this.status !== "playing" || !this.game)
      return "no game in progress";
    const seat = this.seats[seatIndex];
    if (!seat || seat.kind !== "human" || !seat.connected)
      return "seat is not controlled by you right now";
    const result = applyAction(this.game, seatIndex, action);
    if (!result.ok) return result.error ?? "illegal move";
    this.drainEvents();
    this.touch();
    this.emit();
    this.scheduleCpu();
    return null;
  }

  private drainEvents(): void {
    if (!this.game) return;
    const events = this.game.events;
    for (; this.eventCursor < events.length; this.eventCursor++) {
      const ev = events[this.eventCursor];
      const name = this.seats[ev.seat]?.name ?? `Seat ${ev.seat + 1}`;
      if (ev.kind === "place" && ev.card) {
        this.pushLog(`${name} placed ${cardLabel(ev.card)}`);
      } else if (ev.kind === "remove" && ev.card) {
        this.pushLog(`${name} removed a chip with ${cardLabel(ev.card)}`);
      } else if (ev.kind === "exchange" && ev.card) {
        this.pushLog(`${name} exchanged a dead ${cardLabel(ev.card)}`);
      } else if (ev.kind === "pass") {
        this.pushLog(`${name} had no play and passed`);
      } else if (ev.kind === "win") {
        const winnerTeam = this.game.winner;
        if (typeof winnerTeam === "number") {
          const winners = this.seats
            .filter((_, i) => teamOfSeat(i, this.seatCount) === winnerTeam)
            .map((s) => s.name)
            .join(" & ");
          // 1v1v1 is won with ONE sequence (official rule for 3
          // individual players); every other mode needs two.
          if (sequencesToWin(this.seatCount) === 1) {
            this.pushLog(`🏆 ${winners} wins with a sequence!`);
          } else {
            this.pushLog(`🏆 ${winners} win with two sequences!`);
          }
        }
        this.status = "finished";
      } else if (ev.kind === "draw") {
        this.pushLog("🤝 Game over — a draw.");
        this.status = "finished";
      }
    }
  }

  private pushLog(line: string): void {
    this.log.push(line);
    if (this.log.length > 30) this.log.splice(0, this.log.length - 30);
  }

  /** seatIndex >= 0 for players, -1 for spectators. */
  attach(ws: WebSocket, seatIndex: number): void {
    this.clients.set(ws, seatIndex);
    if (seatIndex >= 0) {
      const seat = this.seats[seatIndex];
      if (seat && seat.kind === "human") seat.connected = true;
    }
    this.touch();
    this.emit();
    this.scheduleCpu();
  }

  detach(ws: WebSocket): void {
    const seatIndex = this.clients.get(ws);
    this.clients.delete(ws);
    if (seatIndex !== undefined && seatIndex >= 0) {
      const stillConnected = [...this.clients.values()].includes(seatIndex);
      const seat = this.seats[seatIndex];
      if (seat && seat.kind === "human" && !stillConnected) {
        seat.connected = false;
      }
    }
    this.touch();
    this.emit();
    // If the disconnected seat is on turn, the CPU takes over.
    this.scheduleCpu();
  }

  private seatsPublic(): SeatPublic[] {
    return this.seats.map((s, i) => ({
      index: i,
      kind: s.kind,
      name: s.name,
      connected: s.kind === "cpu" ? true : s.connected,
      team: teamOfSeat(i, this.seatCount),
      avatar: s.avatar,
    }));
  }

  viewFor(seatIndex: number): RoomView {
    let game: PlayerView | null = null;
    let lines: number[][][] | null = null;
    if (this.game && this.status !== "lobby") {
      game = buildPlayerView(this.game, seatIndex);
      lines = sequenceLines(this.game);
    }
    return {
      pin: this.pin,
      status: this.status,
      seatCount: this.seatCount,
      youSeat: seatIndex,
      isHost: seatIndex === this.hostSeat,
      seats: this.seatsPublic(),
      game,
      log: this.log.slice(-10),
      sequenceLines: lines,
      cpuLevels: this.cpuLevels,
    };
  }

  /** The spectator projection: public table state only, no hands anywhere. */
  tableView(): TableView {
    let game: SpectatorView | null = null;
    let lines: number[][][] | null = null;
    if (this.game && this.status !== "lobby") {
      game = buildSpectatorView(this.game);
      lines = sequenceLines(this.game);
    }
    return {
      spectator: true,
      pin: this.pin,
      status: this.status,
      seatCount: this.seatCount,
      seats: this.seatsPublic(),
      game,
      log: this.log.slice(-10),
      sequenceLines: lines,
      cpuLevels: this.cpuLevels,
    };
  }

  private touch(): void {
    this.lastActivity = Date.now();
  }

  private emit(): void {
    this.onChange?.();
  }

  /** Rooms with nobody connected for a long while are cleaned up. */
  isAbandoned(now: number): boolean {
    if (this.clients.size > 0) return false;
    const idle = now - this.lastActivity;
    if (this.status === "finished") return idle > 10 * 60 * 1000;
    return idle > 45 * 60 * 1000;
  }
}

export class RoomManager {
  rooms = new Map<string, Room>();

  createRoom(
    hostName: string,
    hostAvatar: string | null = null,
  ): { room: Room; token: string } {
    let pin = "";
    do {
      pin = String(randomInt(100000, 1000000));
    } while (this.rooms.has(pin));
    const token = randomBytes(16).toString("hex");
    const room = new Room(pin, hostName || "Host", token, hostAvatar);
    this.rooms.set(pin, room);
    return { room, token };
  }

  get(pin: string): Room | undefined {
    return this.rooms.get(pin);
  }

  sweep(): void {
    const now = Date.now();
    for (const [pin, room] of this.rooms) {
      if (room.isAbandoned(now)) this.rooms.delete(pin);
    }
  }
}
