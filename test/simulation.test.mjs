// Simulation tests for Sequence (run after `npm run build`).
// Full CPU-vs-CPU games must ALWAYS terminate with a winner or the
// defined draw, with invariants held throughout: card conservation,
// no chips on corners, locked chips never removed. Includes random
// movers and a Hard-vs-Easy team batch (Hard must win a clear majority).
import assert from "node:assert";
import {
  applyAction,
  buildPlayerView,
  canExchange,
  computeLocked,
  createGame,
  deadCardIndices,
  legalPlays,
  mulberry32,
} from "../dist/server/shared/engine.js";
import { playCpuTurn } from "../dist/server/shared/cpu.js";

let checks = 0;
const ok = (cond, msg) => {
  assert.ok(cond, msg);
  checks++;
};

const CORNERS = [0, 9, 90, 99];

function checkInvariants(state, prevLocked, prevChipTeams, label) {
  const total =
    state.hands.reduce((n, h) => n + h.length, 0) +
    state.drawPile.length +
    state.discardPile.length;
  ok(total === 104, `${label}: card conservation (got ${total})`);
  for (const c of CORNERS) ok(state.chips[c] === null, `${label}: corner stays empty`);
  if (prevLocked) {
    for (let i = 0; i < 100; i++) {
      if (prevLocked[i]) {
        ok(
          state.chips[i] !== null && state.chips[i].team === prevChipTeams[i],
          `${label}: locked chip at ${i} was removed`,
        );
      }
    }
  }
  ok(
    state.current >= 0 && state.current < state.seatCount,
    `${label}: current seat valid`,
  );
}

function playRandomTurn(state, seat, rng) {
  if (canExchange(state, seat) && rng() < 0.5) {
    const dead = deadCardIndices(state, seat);
    const res = applyAction(state, seat, {
      kind: "exchange",
      cardIndex: dead[Math.floor(rng() * dead.length)],
    });
    assert.ok(res.ok, `random exchange failed: ${res.error}`);
  }
  const options = legalPlays(state, seat);
  if (options.length === 0) {
    const res = applyAction(state, seat, { kind: "pass" });
    assert.ok(res.ok, `random pass failed: ${res.error}`);
    return;
  }
  const option = options[Math.floor(rng() * options.length)];
  const cell = option.targets[Math.floor(rng() * option.targets.length)];
  const res = applyAction(state, seat, {
    kind: option.kind,
    cardIndex: option.cardIndex,
    cell,
  });
  assert.ok(res.ok, `random move failed: ${res.error}`);
}

function playGame(seatCount, seed, mover) {
  const state = createGame(seatCount, mulberry32(seed));
  const rng = mulberry32((seed ^ 0x9e3779b9) >>> 0);
  let turns = 0;
  let prevLocked = null;
  let prevChipTeams = null;
  while (state.phase === "playing") {
    ok(turns < 5000, `game (seed ${seed}) exceeded 5000 turns — no termination`);
    const seat = state.current;
    if (mover === "random") playRandomTurn(state, seat, rng);
    else {
      playCpuTurn(state, seat, buildPlayerView(state, seat), rng, mover(seat, state));
    }
    turns++;
    checkInvariants(state, prevLocked, prevChipTeams, `seed ${seed} turn ${turns}`);
    const locked = computeLocked(state);
    prevLocked = locked;
    prevChipTeams = state.chips.map((c) => (c ? c.team : -1));
  }
  ok(
    state.winner === 0 || state.winner === 1 || state.winner === "draw",
    `game ended with a defined result (winner=${state.winner})`,
  );
  if (state.winner !== "draw") {
    ok(
      state.sequences[state.winner] >= 1,
      "winner owns at least one sequence",
    );
  }
  return { turns, winner: state.winner };
}

/* ---------- heuristic batches across seat counts ---------- */
const levelPlans = [
  () => "normal",
  () => "hard",
  (seat) => (seat % 2 === 0 ? "normal" : "easy"),
  (seat) => (seat % 2 === 0 ? "hard" : "normal"),
];
let totalGames = 0;
let totalTurns = 0;
const tally = { team0: 0, team1: 0, draw: 0 };
for (const seats of [2, 4, 6]) {
  for (let g = 0; g < 50; g++) {
    const plan = levelPlans[g % levelPlans.length];
    const { turns, winner } = playGame(seats, 100000 + seats * 1000 + g * 131, plan);
    totalGames++;
    totalTurns += turns;
    if (winner === "draw") tally.draw++;
    else if (winner === 0) tally.team0++;
    else tally.team1++;
  }
}

/* ---------- random movers ---------- */
let randomGames = 0;
for (const seats of [2, 4, 6]) {
  for (let g = 0; g < 20; g++) {
    playGame(seats, 555000 + seats * 1000 + g * 77, "random");
    randomGames++;
    totalGames++;
  }
}

/* ---------- Hard team vs Easy team (4 seats) ---------- */
let hardWins = 0;
let easyWins = 0;
let draws = 0;
const HVE_GAMES = 48;
for (let g = 0; g < HVE_GAMES; g++) {
  const { winner } = playGame(
    4,
    777000 + g * 211,
    (seat, state) => (state.hands && seat % 2 === 0 ? "hard" : "easy"),
  );
  if (winner === 0) hardWins++;
  else if (winner === 1) easyWins++;
  else draws++;
}
const decisive = hardWins + easyWins;
const hardShare = decisive > 0 ? hardWins / decisive : 0;
ok(
  hardShare > 0.55,
  `hard team wins a clear majority of decisive games (share ${hardShare.toFixed(2)}, W${hardWins}/L${easyWins}/D${draws})`,
);

console.log(
  `simulation.test: ${checks} checks passed — ${totalGames} heuristic/random games ` +
    `(avg ${(totalTurns / Math.max(1, totalGames - randomGames)).toFixed(0)} turns, ` +
    `team0 ${tally.team0} / team1 ${tally.team1} / draws ${tally.draw}), ` +
    `hard-vs-easy: hard ${hardWins}W ${easyWins}L ${draws}D of ${HVE_GAMES}`,
);
