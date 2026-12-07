/**
 * The Sequence game engine: pure, transport-free rules.
 *
 * The server owns one GameState per room and mutates it only through
 * applyAction(), which validates first and mutates only on success.
 * CPUs and tests drive the same functions, so what is tested is what ships.
 */
import {
  CardId,
  Chip,
  GameAction,
  GameState,
  HAND_SIZES,
  LayoutCell,
  PlayOption,
  PlayerView,
  SpectatorView,
  FREE,
  fullDeck,
  isCorner,
  isJack,
  isOneEyedJack,
  isTwoEyedJack,
  nonJackCards,
  sequencesToWin,
  sideCount,
  teamOfSeat,
} from "./types";

export type RNG = () => number;

/** Deterministic PRNG for tests and simulations. */
export function mulberry32(seed: number): RNG {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffle<T>(arr: T[], rng: RNG): T[] {
  const out = arr.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

const rowOf = (i: number) => Math.floor(i / 10);
const colOf = (i: number) => i % 10;

/** Positions of both copies of every card on the board. */
function twinPositions(layout: LayoutCell[]): Map<CardId, number[]> {
  const map = new Map<CardId, number[]>();
  layout.forEach((cell, i) => {
    if (cell === FREE) return;
    const list = map.get(cell) ?? [];
    list.push(i);
    map.set(cell, list);
  });
  return map;
}

/** How many cards have their two copies orthogonally adjacent (must be 0). */
export function countAdjacencyViolations(layout: LayoutCell[]): number {
  let violations = 0;
  for (const positions of twinPositions(layout).values()) {
    if (positions.length !== 2) continue;
    const [a, b] = positions;
    const manhattan =
      Math.abs(rowOf(a) - rowOf(b)) + Math.abs(colOf(a) - colOf(b));
    if (manhattan === 1) violations++;
  }
  return violations;
}

function repairAdjacency(layout: LayoutCell[], rng: RNG): boolean {
  const playable: number[] = [];
  for (let i = 0; i < 100; i++) if (!isCorner(i)) playable.push(i);
  for (let step = 0; step < 600; step++) {
    const before = countAdjacencyViolations(layout);
    if (before === 0) return true;
    // Find a violating cell, then look for a swap that reduces violations.
    const twins = twinPositions(layout);
    let badPos = -1;
    for (const positions of twins.values()) {
      if (positions.length !== 2) continue;
      const [a, b] = positions;
      if (
        Math.abs(rowOf(a) - rowOf(b)) + Math.abs(colOf(a) - colOf(b)) ===
        1
      ) {
        badPos = a;
        break;
      }
    }
    if (badPos < 0) return true;
    let improved = false;
    for (let attempt = 0; attempt < 40 && !improved; attempt++) {
      const other = playable[Math.floor(rng() * playable.length)];
      if (other === badPos || layout[other] === layout[badPos]) continue;
      [layout[badPos], layout[other]] = [layout[other], layout[badPos]];
      if (countAdjacencyViolations(layout) < before) {
        improved = true;
      } else {
        [layout[badPos], layout[other]] = [layout[other], layout[badPos]];
      }
    }
    if (!improved) {
      // Random swap to escape a local minimum.
      const other = playable[Math.floor(rng() * playable.length)];
      [layout[badPos], layout[other]] = [layout[other], layout[badPos]];
    }
  }
  return countAdjacencyViolations(layout) === 0;
}

/**
 * Generate a fresh board layout: the 48 non-Jack cards, each exactly twice,
 * corners FREE, and the two copies of a card never orthogonally adjacent.
 */
export function generateBoard(rng: RNG): LayoutCell[] {
  const cards: CardId[] = [];
  for (const c of nonJackCards()) cards.push(c, c);
  const positions: number[] = [];
  for (let i = 0; i < 100; i++) if (!isCorner(i)) positions.push(i);
  for (let attempt = 0; attempt < 80; attempt++) {
    const shuffled = shuffle(cards, rng);
    const layout: LayoutCell[] = new Array<LayoutCell>(100).fill(FREE);
    positions.forEach((pos, i) => (layout[pos] = shuffled[i]));
    if (repairAdjacency(layout, rng)) return layout;
  }
  // Practically unreachable; the test suite proves the constraint holds.
  throw new Error("could not generate a valid board layout");
}

/** The 104-card deck: two standard 52-card decks, no jokers. */
export function buildDeck(rng: RNG): CardId[] {
  return shuffle([...fullDeck(), ...fullDeck()], rng);
}

export function createGame(seatCount: number, rng: RNG): GameState {
  const handSize = HAND_SIZES[seatCount];
  if (!handSize) throw new Error(`unsupported seat count ${seatCount}`);
  const layout = generateBoard(rng);
  const deck = buildDeck(rng);
  const hands: CardId[][] = [];
  for (let s = 0; s < seatCount; s++) {
    hands.push(deck.splice(0, handSize));
  }
  return {
    seatCount,
    layout,
    chips: new Array<Chip | null>(100).fill(null),
    hands,
    drawPile: deck,
    discardPile: [],
    current: 0,
    exchanged: false,
    consecutivePasses: 0,
    phase: "playing",
    winner: null,
    sequences: new Array<number>(sideCount(seatCount)).fill(0),
    events: [],
    turnNumber: 1,
  };
}

/** Is this cell "occupied" by the team (their chip, or a free corner)? */
export function occupiedBy(state: GameState, team: number, index: number): boolean {
  if (isCorner(index)) return true;
  const chip = state.chips[index];
  return chip !== null && chip.team === team;
}

const DIRECTIONS: ReadonlyArray<readonly [number, number]> = [
  [0, 1], // row
  [1, 0], // column
  [1, 1], // diagonal down
  [1, -1], // diagonal up
];

export interface Run {
  cells: number[];
  length: number;
}

/** All maximal runs of length >= 2 for a team, in all four directions. */
export function maximalRuns(state: GameState, team: number): Run[] {
  const runs: Run[] = [];
  for (let i = 0; i < 100; i++) {
    if (!occupiedBy(state, team, i)) continue;
    const r = rowOf(i);
    const c = colOf(i);
    for (const [dr, dc] of DIRECTIONS) {
      const pr = r - dr;
      const pc = c - dc;
      const prevIn =
        pr >= 0 && pr < 10 && pc >= 0 && pc < 10
          ? occupiedBy(state, team, pr * 10 + pc)
          : false;
      if (prevIn) continue; // not a run start
      const cells = [i];
      let nr = r + dr;
      let nc = c + dc;
      while (
        nr >= 0 && nr < 10 && nc >= 0 && nc < 10 &&
        occupiedBy(state, team, nr * 10 + nc)
      ) {
        cells.push(nr * 10 + nc);
        nr += dr;
        nc += dc;
      }
      if (cells.length >= 2) runs.push({ cells, length: cells.length });
    }
  }
  return runs;
}

/**
 * Sequence counting (official): a maximal run of 5-8 is ONE sequence, a run
 * of 9-10 is TWO (the middle chip is shared by two 5-windows). Crossing
 * lines count independently. Returns the count plus highlight lines.
 */
export function countSequences(
  state: GameState,
  team: number,
): { count: number; lines: number[][] } {
  let count = 0;
  const lines: number[][] = [];
  for (const run of maximalRuns(state, team)) {
    const len = run.length;
    if (len < 5) continue;
    if (len >= 9) {
      count += 2;
      lines.push(run.cells.slice(0, 5));
      lines.push(
        len === 9 ? run.cells.slice(4, 9) : run.cells.slice(5, 10),
      );
    } else {
      count += 1;
      lines.push(run.cells.slice());
    }
  }
  return { count, lines };
}

/** Sequence highlight lines per side: lines[side] = that side's lines. */
export function sequenceLines(state: GameState): number[][][] {
  const out: number[][][] = [];
  for (let side = 0; side < sideCount(state.seatCount); side++) {
    out.push(countSequences(state, side).lines);
  }
  return out;
}

/**
 * A chip is LOCKED if it belongs to at least one complete 5-window of its
 * team (corners count toward the window). Locked chips can never be removed.
 */
export function computeLocked(state: GameState): boolean[] {
  const locked = new Array<boolean>(100).fill(false);
  for (let team = 0; team < sideCount(state.seatCount); team++) {
    for (let i = 0; i < 100; i++) {
      const r = rowOf(i);
      const c = colOf(i);
      for (const [dr, dc] of DIRECTIONS) {
        const endR = r + 4 * dr;
        const endC = c + 4 * dc;
        if (endR < 0 || endR >= 10 || endC < 0 || endC >= 10) continue;
        let full = true;
        const windowCells: number[] = [];
        for (let k = 0; k < 5; k++) {
          const idx = (r + k * dr) * 10 + (c + k * dc);
          windowCells.push(idx);
          if (!occupiedBy(state, team, idx)) {
            full = false;
            break;
          }
        }
        if (full) {
          for (const idx of windowCells) {
            const chip = state.chips[idx];
            if (chip && chip.team === team) locked[idx] = true;
          }
        }
      }
    }
  }
  return locked;
}

/** Both board spaces of a card, or [] for Jacks / free spaces. */
export function boardCellsOf(state: GameState, card: CardId): number[] {
  if (isJack(card)) return [];
  const out: number[] = [];
  state.layout.forEach((cell, i) => {
    if (cell === card) out.push(i);
  });
  return out;
}

/** Dead card: a non-Jack whose BOTH board spaces are occupied by any chips. */
export function isDeadCard(state: GameState, card: CardId): boolean {
  const cells = boardCellsOf(state, card);
  if (cells.length !== 2) return false;
  return cells.every((i) => state.chips[i] !== null);
}

export function deadCardIndices(state: GameState, seat: number): number[] {
  const out: number[] = [];
  state.hands[seat].forEach((card, i) => {
    if (isDeadCard(state, card)) out.push(i);
  });
  return out;
}

/** All legal place/remove options for a seat in the current state. */
export function legalPlays(state: GameState, seat: number): PlayOption[] {
  if (state.phase !== "playing") return [];
  const team = teamOfSeat(seat, state.seatCount);
  const locked = computeLocked(state);
  const out: PlayOption[] = [];
  state.hands[seat].forEach((card, cardIndex) => {
    if (isTwoEyedJack(card)) {
      const targets: number[] = [];
      for (let i = 0; i < 100; i++) {
        if (!isCorner(i) && state.chips[i] === null) targets.push(i);
      }
      if (targets.length) out.push({ cardIndex, card, kind: "place", targets });
    } else if (isOneEyedJack(card)) {
      const targets: number[] = [];
      for (let i = 0; i < 100; i++) {
        const chip = state.chips[i];
        if (chip && chip.team !== team && !locked[i]) targets.push(i);
      }
      if (targets.length) out.push({ cardIndex, card, kind: "remove", targets });
    } else if (!isJack(card)) {
      const targets = boardCellsOf(state, card).filter(
        (i) => state.chips[i] === null,
      );
      if (targets.length) out.push({ cardIndex, card, kind: "place", targets });
    }
  });
  return out;
}

export function hasAnyPlay(state: GameState, seat: number): boolean {
  return legalPlays(state, seat).length > 0;
}

export function canExchange(state: GameState, seat: number): boolean {
  return (
    state.phase === "playing" &&
    seat === state.current &&
    !state.exchanged &&
    deadCardIndices(state, seat).length > 0
  );
}

function drawIntoHand(state: GameState, seat: number): void {
  const card = state.drawPile.pop();
  if (card) state.hands[seat].push(card);
}

function endTurn(state: GameState): void {
  state.current = (state.current + 1) % state.seatCount;
  state.exchanged = false;
  state.turnNumber++;
}

function refreshSequences(state: GameState): void {
  state.sequences = Array.from(
    { length: sideCount(state.seatCount) },
    (_, side) => countSequences(state, side).count,
  );
}

export interface ApplyResult {
  ok: boolean;
  error?: string;
}

/**
 * Validate and apply one action for the seat whose turn it is.
 * Mutates state only when the action is legal.
 */
export function applyAction(
  state: GameState,
  seat: number,
  action: GameAction,
): ApplyResult {
  if (state.phase !== "playing") return { ok: false, error: "game is over" };
  if (seat !== state.current)
    return { ok: false, error: "not your turn" };
  const team = teamOfSeat(seat, state.seatCount);
  const hand = state.hands[seat];

  if (action.kind === "exchange") {
    if (state.exchanged)
      return { ok: false, error: "exchange already used this turn" };
    const card = hand[action.cardIndex];
    if (card === undefined) return { ok: false, error: "no such card" };
    if (!isDeadCard(state, card))
      return { ok: false, error: "card is not dead" };
    hand.splice(action.cardIndex, 1);
    state.discardPile.push(card);
    drawIntoHand(state, seat);
    state.exchanged = true;
    state.events.push({ seat, kind: "exchange", card });
    return { ok: true };
  }

  if (action.kind === "pass") {
    if (hasAnyPlay(state, seat))
      return { ok: false, error: "you have a legal play" };
    state.events.push({ seat, kind: "pass" });
    state.consecutivePasses++;
    if (state.consecutivePasses >= state.seatCount) {
      refreshSequences(state);
      state.phase = "finished";
      // Most sequences wins; a tie at the top (incl. all-zero) is a draw.
      const best = Math.max(...state.sequences);
      const leaders = state.sequences.filter((n) => n === best).length;
      state.winner = leaders === 1 ? state.sequences.indexOf(best) : "draw";
      state.events.push({
        seat,
        kind: state.winner === "draw" ? "draw" : "win",
      });
      return { ok: true };
    }
    endTurn(state);
    return { ok: true };
  }

  // place / remove: find the matching legal option.
  const option = legalPlays(state, seat).find(
    (o) => o.cardIndex === action.cardIndex && o.kind === action.kind,
  );
  if (!option) return { ok: false, error: "card cannot be played that way" };
  if (!option.targets.includes(action.cell))
    return { ok: false, error: "illegal target" };

  const card = hand[action.cardIndex];
  hand.splice(action.cardIndex, 1);
  state.discardPile.push(card);
  if (action.kind === "place") {
    state.chips[action.cell] = { team };
    state.events.push({ seat, kind: "place", card, cell: action.cell });
  } else {
    state.chips[action.cell] = null;
    state.events.push({ seat, kind: "remove", card, cell: action.cell });
  }
  state.consecutivePasses = 0;
  refreshSequences(state);
  if (state.sequences[team] >= sequencesToWin(state.seatCount)) {
    state.phase = "finished";
    state.winner = team;
    state.events.push({ seat, kind: "win", card, cell: action.cell });
    return { ok: true };
  }
  drawIntoHand(state, seat);
  endTurn(state);
  return { ok: true };
}

/** The spectator projection: public table state only — no hands at all. */
export function buildSpectatorView(state: GameState): SpectatorView {
  return {
    seatCount: state.seatCount,
    layout: state.layout,
    chips: state.chips,
    locked: computeLocked(state),
    handCounts: state.hands.map((h) => h.length),
    drawCount: state.drawPile.length,
    current: state.current,
    phase: state.phase,
    winner: state.winner,
    sequences: state.sequences,
  };
}

/** The per-player projection: own hand only, everyone else as counts. */
export function buildPlayerView(state: GameState, seat: number): PlayerView {
  const isTurn = state.phase === "playing" && state.current === seat;
  return {
    seat,
    team: teamOfSeat(seat, state.seatCount),
    seatCount: state.seatCount,
    layout: state.layout,
    chips: state.chips,
    locked: computeLocked(state),
    hand: state.hands[seat].slice(),
    handCounts: state.hands.map((h) => h.length),
    drawCount: state.drawPile.length,
    current: state.current,
    turnNumber: state.turnNumber,
    phase: state.phase,
    winner: state.winner,
    sequences: state.sequences,
    moves: isTurn ? legalPlays(state, seat) : [],
    deadCardIndices: isTurn ? deadCardIndices(state, seat) : [],
    exchanged: state.exchanged,
    canExchange: canExchange(state, seat),
    canPass: isTurn && !hasAnyPlay(state, seat),
    isYourTurn: isTurn,
  };
}
