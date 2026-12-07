/**
 * Shared types for the Sequence game (the Jax card-and-chip board game).
 *
 * Cards are plain string ids: rank + suit, e.g. "AS", "10H", "QD", "JC".
 * Suits: S = spades, H = hearts, D = diamonds, C = clubs.
 * Board cells are indexed 0..99, row-major (row = floor(i/10), col = i%10).
 * The four corners (0, 9, 90, 99) are FREE spaces.
 */

export type Suit = "S" | "H" | "D" | "C";
export type CardId = string;

export const SUITS: Suit[] = ["S", "H", "D", "C"];
export const RANKS = [
  "A", "2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K",
] as const;

export const FREE = "FREE" as const;
export type LayoutCell = CardId | typeof FREE;

export const CORNERS: readonly number[] = [0, 9, 90, 99];

export function isCorner(index: number): boolean {
  return index === 0 || index === 9 || index === 90 || index === 99;
}

export function rankOf(card: CardId): string {
  return card.slice(0, -1);
}

export function suitOf(card: CardId): Suit {
  return card.slice(-1) as Suit;
}

export function isJack(card: CardId): boolean {
  return rankOf(card) === "J";
}

/** Two-eyed Jacks (clubs, diamonds) are WILD: place a chip on any empty space. */
export function isTwoEyedJack(card: CardId): boolean {
  return card === "JC" || card === "JD";
}

/** One-eyed Jacks (hearts, spades) REMOVE one opponent chip (never a locked one). */
export function isOneEyedJack(card: CardId): boolean {
  return card === "JH" || card === "JS";
}

/** The 52 cards of one standard deck. */
export function fullDeck(): CardId[] {
  const out: CardId[] = [];
  for (const s of SUITS) for (const r of RANKS) out.push(`${r}${s}`);
  return out;
}

/** The 48 cards that appear on the board (everything except the Jacks). */
export function nonJackCards(): CardId[] {
  return fullDeck().filter((c) => !isJack(c));
}

/** Cards per hand by seat count (official Sequence deal). */
export const HAND_SIZES: Record<number, number> = { 2: 7, 3: 6, 4: 6, 6: 5 };

/**
 * Side ("team") of a seat. 1v1 and 1v1v1 are individual games — every
 * seat is its own side (side = seat, so FFA chips carry the seat's own
 * colour: blue, red, green). Team games (4/6 seats) alternate A,B,A,B…
 */
export function teamOfSeat(seat: number, seatCount: number): number {
  return seatCount === 2 || seatCount === 3 ? seat : seat % 2;
}

/** How many sides contest a game: 3 in 1v1v1, otherwise 2. */
export function sideCount(seatCount: number): number {
  return seatCount === 3 ? 3 : 2;
}

/**
 * Sequences needed to win (official Jax rules): TWO for 2 players /
 * 2 teams, but only ONE for 3 individual players (1v1v1 free-for-all).
 * Confirmed against Wikipedia's "Sequence (game)" winning section and
 * officialgamerules.org: "With 3 players or 3 teams, only one Sequence
 * is required to win."
 */
export function sequencesToWin(seatCount: number): number {
  return seatCount === 3 ? 1 : 2;
}

export interface Chip {
  team: number;
}

/** CPU difficulty. Difficulty comes from move quality only — never from
 *  seeing hidden information; every level gets the same PlayerView. */
export type CpuLevel = "easy" | "normal" | "hard";

export type GamePhase = "playing" | "finished";

export interface GameEvent {
  seat: number;
  kind: "place" | "remove" | "exchange" | "pass" | "win" | "draw";
  card?: CardId;
  cell?: number;
}

export interface GameState {
  seatCount: number;
  /** 100 cells: the card printed on each space, or FREE for corners. */
  layout: LayoutCell[];
  /** 100 cells: chip or null. Corners are always null. */
  chips: (Chip | null)[];
  hands: CardId[][];
  drawPile: CardId[];
  discardPile: CardId[];
  /** Seat index whose turn it is. */
  current: number;
  /** Whether the current player has already used the dead-card exchange this turn. */
  exchanged: boolean;
  consecutivePasses: number;
  phase: GamePhase;
  /** Winning side index, "draw", or null while playing. */
  winner: number | "draw" | null;
  /** Sequences per side (length = sideCount), recomputed after every action. */
  sequences: number[];
  /** Structured event log (server renders it with player names). */
  events: GameEvent[];
  turnNumber: number;
}

export type GameAction =
  | { kind: "place"; cardIndex: number; cell: number }
  | { kind: "remove"; cardIndex: number; cell: number }
  | { kind: "exchange"; cardIndex: number }
  | { kind: "pass" };

export interface PlayOption {
  cardIndex: number;
  card: CardId;
  kind: "place" | "remove";
  targets: number[];
}

/** Everything a player (human UI or CPU) is allowed to see. Never another hand. */
export interface PlayerView {
  seat: number;
  team: number;
  seatCount: number;
  layout: LayoutCell[];
  chips: (Chip | null)[];
  locked: boolean[];
  hand: CardId[];
  handCounts: number[];
  drawCount: number;
  current: number;
  /** Monotonic turn counter (1-based) — identifies each turn uniquely. */
  turnNumber: number;
  phase: GamePhase;
  winner: number | "draw" | null;
  sequences: number[];
  /** Legal options for the viewer, only when it is their turn. */
  moves: PlayOption[];
  deadCardIndices: number[];
  /** Whether the viewer has already used this turn's dead-card exchange. */
  exchanged: boolean;
  canExchange: boolean;
  canPass: boolean;
  isYourTurn: boolean;
}

/**
 * The broadcast (spectator) projection: PUBLIC table state only.
 * There is deliberately no hand, no move list and no dead-card data here —
 * a spectator payload cannot leak what it does not contain.
 */
export interface SpectatorView {
  seatCount: number;
  layout: LayoutCell[];
  chips: (Chip | null)[];
  locked: boolean[];
  handCounts: number[];
  drawCount: number;
  current: number;
  phase: GamePhase;
  winner: number | "draw" | null;
  sequences: number[];
}
