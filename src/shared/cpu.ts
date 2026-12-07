/**
 * Tactical CPU for Sequence.
 *
 * The CPU receives ONLY a PlayerView (its own hand + public state) — the
 * exact same projection a human client gets. It structurally cannot see a
 * partner's or opponent's cards; the test suite proves its decisions do
 * not change when other hands are swapped.
 *
 * Strategy (Normal): use the dead-card exchange whenever a dead card is
 * held, then score every legal play by simulating it on a scratch copy of
 * the board: completing sequences dominates, then blocking an opponent's
 * open four, then building the team's best lines (which automatically
 * builds on the partner's chips, since scoring is team-based). Two-eyed
 * Jacks carry a holding cost so they are spent on completions and
 * emergency blocks, not burned on ordinary spaces. One-eyed Jacks are
 * valued by the damage the removal does to the opponent's best lines.
 *
 * Levels: Easy plays casually (mostly random, loose Jacks, unreliable
 * blocks). Hard is Normal plus two-way-threat valuation, harder-targeted
 * removals, stricter two-eyed conservation, and a second-sequence drive.
 *
 * Free-for-all (1v1v1): there is no partner — the same scoring runs
 * per side, blocking targets the most threatening opponent, and a
 * removal is valued against the side that owns the chip.
 */
import {
  CpuLevel,
  GameAction,
  GameState,
  PlayerView,
  sequencesToWin,
} from "./types";
import {
  RNG,
  applyAction,
  buildPlayerView,
  canExchange,
  countSequences,
  deadCardIndices,
  legalPlays,
  maximalRuns,
} from "./engine";
import { isCorner } from "./types";

/** Scratch state for simulating one action (chips + sequences only). */
function scratchFrom(view: PlayerView): GameState {
  return {
    seatCount: view.seatCount,
    layout: view.layout,
    chips: view.chips.map((c) => (c ? { ...c } : null)),
    hands: view.handCounts.map((n, seat) =>
      seat === view.seat ? view.hand.slice() : new Array<string>(n).fill(""),
    ),
    drawPile: new Array<string>(view.drawCount).fill(""),
    discardPile: [],
    current: view.seat,
    exchanged: view.exchanged,
    consecutivePasses: 0,
    phase: "playing",
    winner: null,
    sequences: view.sequences,
    events: [],
    turnNumber: 1,
  };
}

const RUN_SCORE: Record<number, [number, number, number]> = {
  // length -> [open 0 ends, open 1 end, open 2 ends]
  1: [0, 1, 2],
  2: [0, 8, 18],
  3: [0, 45, 100],
  4: [0, 300, 520],
};

function openEnds(state: GameState, cells: number[]): [number, number] {
  // Direction from first to last cell.
  const first = cells[0];
  const last = cells[cells.length - 1];
  const dr = Math.sign(Math.floor(last / 10) - Math.floor(first / 10));
  const dc = Math.sign((last % 10) - (first % 10));
  const ends: number[] = [];
  const beforeR = Math.floor(first / 10) - dr;
  const beforeC = (first % 10) - dc;
  if (beforeR >= 0 && beforeR < 10 && beforeC >= 0 && beforeC < 10) {
    ends.push(beforeR * 10 + beforeC);
  }
  const afterR = Math.floor(last / 10) + dr;
  const afterC = (last % 10) + dc;
  if (afterR >= 0 && afterR < 10 && afterC >= 0 && afterC < 10) {
    ends.push(afterR * 10 + afterC);
  }
  let open = 0;
  for (const idx of ends) {
    if (state.chips[idx] === null && !isCorner(idx)) open++;
    else if (isCorner(idx)) open++; // corner is always "open" (counts as ours)
  }
  return [open, ends.length];
}

/** Development potential of a team's sub-sequence runs (length 1-4). */
export function teamPotential(state: GameState, team: number): number {
  let total = 0;
  for (const run of maximalRuns(state, team)) {
    if (run.length >= 5) continue; // sequences are scored separately
    const [open] = openEnds(state, run.cells);
    const table = RUN_SCORE[run.length];
    if (table) total += table[Math.min(open, 2)];
  }
  return total;
}

/** Best opponent run length that a placement on `cell` would block, or 0. */
function blockValue(
  state: GameState,
  opponentTeam: number,
  cell: number,
): number {
  let best = 0;
  for (const run of maximalRuns(state, opponentTeam)) {
    if (run.length < 3) continue;
    const [open] = openEnds(state, run.cells);
    if (open === 0) continue;
    // Is `cell` one of the run's open ends?
    const first = run.cells[0];
    const last = run.cells[run.cells.length - 1];
    const dr = Math.sign(Math.floor(last / 10) - Math.floor(first / 10));
    const dc = Math.sign((last % 10) - (first % 10));
    const beforeR = Math.floor(first / 10) - dr;
    const beforeC = (first % 10) - dc;
    const afterR = Math.floor(last / 10) + dr;
    const afterC = (last % 10) + dc;
    const ends: number[] = [];
    if (beforeR >= 0 && beforeR < 10 && beforeC >= 0 && beforeC < 10)
      ends.push(beforeR * 10 + beforeC);
    if (afterR >= 0 && afterR < 10 && afterC >= 0 && afterC < 10)
      ends.push(afterR * 10 + afterC);
    if (!ends.includes(cell)) continue;
    if (run.length === 4) best = Math.max(best, 50000);
    else if (run.length === 3 && open === 2) best = Math.max(best, 350);
  }
  return best;
}

/** Length of the longest run (either team) passing through a cell's chip. */
function runLengthThrough(state: GameState, team: number, cell: number): number {
  let best = 0;
  for (const run of maximalRuns(state, team)) {
    if (run.cells.includes(cell)) best = Math.max(best, run.length);
  }
  return best;
}

/** All maximal runs of a team that include a given cell. */
function runsThrough(
  state: GameState,
  team: number,
  cell: number,
): { cells: number[]; length: number }[] {
  return maximalRuns(state, team).filter((r) => r.cells.includes(cell));
}

export interface CpuChoice {
  action: GameAction;
  score: number;
}

/**
 * Easy: casual play. Usually takes an immediate sequence completion
 * (~80%), otherwise picks a uniformly random legal play — so blocks are
 * mostly luck, Jacks get spent loosely, and removals are unplanned.
 * Sometimes even forgets the dead-card exchange.
 */
function chooseEasyAction(view: PlayerView, rng: RNG): GameAction {
  const scratch = scratchFrom(view);
  const seat = view.seat;
  if (canExchange(scratch, seat) && rng() < 0.6) {
    const dead = deadCardIndices(scratch, seat);
    return { kind: "exchange", cardIndex: dead[0] };
  }
  const options = legalPlays(scratch, seat);
  if (options.length === 0) return { kind: "pass" };
  const plays: GameAction[] = [];
  for (const option of options) {
    for (const cell of option.targets) {
      plays.push(
        option.kind === "place"
          ? { kind: "place", cardIndex: option.cardIndex, cell }
          : { kind: "remove", cardIndex: option.cardIndex, cell },
      );
    }
  }
  const baseSeq = countSequences(scratch, view.team).count;
  const winners = plays.filter((p) => {
    if (p.kind !== "place") return false;
    const sim = scratchFrom(view);
    sim.chips[p.cell] = { team: view.team };
    return countSequences(sim, view.team).count > baseSeq;
  });
  if (winners.length > 0 && rng() < 0.8) {
    return winners[Math.floor(rng() * winners.length)];
  }
  return plays[Math.floor(rng() * plays.length)];
}

/**
 * The scored decision used by Normal and Hard.
 * Hard differences: open-ended (two-way) runs are worth much more,
 * removals are aimed harder at the opponent's most dangerous lines,
 * the two-eyed Jack is conserved for decisive plays (completion,
 * stopping an immediate win, or building toward the second sequence),
 * and once the team owns one sequence all building is valued extra.
 */
function chooseScoredAction(
  view: PlayerView,
  rng: RNG,
  level: "normal" | "hard",
): GameAction {
  const scratch = scratchFrom(view);
  const seat = view.seat;
  const team = view.team;
  // Every other side is an opponent: one in team games, two in the
  // 1v1v1 free-for-all. Blocking targets the MOST threatening of them;
  // removals are valued against the side that owns the chip.
  const opponents: number[] = [];
  for (let s = 0; s < view.sequences.length; s++) {
    if (s !== team) opponents.push(s);
  }
  const hard = level === "hard";

  if (canExchange(scratch, seat)) {
    const dead = deadCardIndices(scratch, seat);
    return { kind: "exchange", cardIndex: dead[0] };
  }

  const options = legalPlays(scratch, seat);
  if (options.length === 0) return { kind: "pass" };

  const baseOwnPotential = teamPotential(scratch, team);
  const baseSeq = countSequences(scratch, team).count;
  // "Hunting the second sequence" only exists where two are needed.
  const huntingSecond =
    sequencesToWin(view.seatCount) > 1 && view.sequences[team] >= 1;

  let best: CpuChoice | null = null;
  const consider = (action: GameAction, score: number) => {
    const jitter = rng() * 3;
    if (!best || score + jitter > best.score) {
      best = { action, score: score + jitter };
    }
  };

  for (const option of options) {
    for (const cell of option.targets) {
      const sim = scratchFrom(view);
      if (option.kind === "place") {
        sim.chips[cell] = { team };
        const seqGain = countSequences(sim, team).count - baseSeq;
        const potentialGain = teamPotential(sim, team) - baseOwnPotential;
        let score =
          seqGain * 100000 +
          potentialGain * (hard && huntingSecond ? 15 : 10);
        // Block whichever opponent this cell hurts most (in FFA, the
        // one with the longest open run through the cell).
        score += Math.max(
          0,
          ...opponents.map((o) => blockValue(scratch, o, cell)),
        );
        if (hard) {
          // Two-way threats: a run the opponent cannot fully block.
          for (const run of runsThrough(sim, team, cell)) {
            if (run.length >= 5) continue;
            const [open] = openEnds(sim, run.cells);
            if (open === 2 && run.length === 4) score += 15000;
            else if (open === 2 && run.length === 3) score += 1500;
          }
        }
        // Two-eyed Jacks are precious: charge a holding cost unless the
        // move completes a sequence or stops an immediate loss. Hard
        // charges more, but waives it when the placement builds a 4+
        // run toward the team's second sequence.
        const isWild = option.card === "JC" || option.card === "JD";
        if (isWild && seqGain === 0 && score < 50000) {
          const buildsTowardSecond =
            hard &&
            huntingSecond &&
            runsThrough(sim, team, cell).some((r) => r.length >= 4);
          if (!buildsTowardSecond) score -= hard ? 6000 : 2000;
        }
        consider(
          { kind: "place", cardIndex: option.cardIndex, cell },
          score,
        );
      } else {
        // Removal: value = damage to the development of the side that
        // OWNS the chip (in FFA that may be either opponent).
        const owner = scratch.chips[cell]?.team ?? opponents[0];
        const beforePotential = teamPotential(scratch, owner);
        const runLen = runLengthThrough(scratch, owner, cell);
        const runOpen =
          runsThrough(scratch, owner, cell).some(
            (r) => openEnds(scratch, r.cells)[0] === 2,
          );
        sim.chips[cell] = null;
        const afterPotential = teamPotential(sim, owner);
        let score =
          (beforePotential - afterPotential) * (hard ? 20 : 12);
        if (runLen >= 4) score += hard ? 60000 : 40000;
        else if (runLen === 3) score += hard ? 8000 : 5000;
        else if (runLen === 2) score += 300;
        else score += 20;
        if (hard && runOpen && runLen >= 3) score += 4000;
        consider(
          { kind: "remove", cardIndex: option.cardIndex, cell },
          score,
        );
      }
    }
  }

  if (best) return (best as CpuChoice).action;
  return { kind: "pass" };
}

/**
 * Choose ONE action for the seat in the view, at the given difficulty.
 * Every level receives exactly the same PlayerView — difficulty is move
 * quality, never extra information.
 */
export function chooseCpuAction(
  view: PlayerView,
  rng: RNG,
  level: CpuLevel = "normal",
): GameAction {
  if (level === "easy") return chooseEasyAction(view, rng);
  return chooseScoredAction(view, rng, level);
}

/**
 * Play a CPU seat's FULL turn on a real state (exchange first if chosen,
 * then the play/pass). Returns the actions taken, in order.
 */
export function playCpuTurn(
  state: GameState,
  seat: number,
  view: PlayerView,
  rng: RNG,
  level: CpuLevel = "normal",
): GameAction[] {
  const taken: GameAction[] = [];
  let action = chooseCpuAction(view, rng, level);
  if (action.kind === "exchange") {
    const res = applyAction(state, seat, action);
    if (res.ok) {
      taken.push(action);
      // Rebuild the view after the exchange and choose the play.
      action = chooseCpuAction(buildPlayerView(state, seat), rng, level);
    }
  }
  let res = applyAction(state, seat, action);
  if (!res.ok) {
    // Recovery: re-choose from a fresh view (never wedge a live turn).
    action = chooseCpuAction(buildPlayerView(state, seat), rng, level);
    res = applyAction(state, seat, action);
  }
  if (res.ok) {
    taken.push(action);
    return taken;
  }
  // Last resorts: any legal play, else a pass.
  const options = legalPlays(state, seat);
  if (options.length > 0) {
    const o = options[0];
    const fallback: GameAction = {
      kind: o.kind,
      cardIndex: o.cardIndex,
      cell: o.targets[0],
    };
    if (applyAction(state, seat, fallback).ok) taken.push(fallback);
  } else if (applyAction(state, seat, { kind: "pass" }).ok) {
    taken.push({ kind: "pass" });
  }
  return taken;
}
