// CPU tests for Sequence (run after `npm run build`).
// Constructed positions pin the tactics per difficulty level:
// - Normal and Hard ALWAYS take a sequence completion and ALWAYS block a
//   one-ended four. Easy takes the win only sometimes (seeded rate).
// - Locked chips are never removal targets.
// - A CPU's decision provably does not depend on other players' hands.
import assert from "node:assert";
import {
  buildDeck,
  buildPlayerView,
  createGame,
  legalPlays,
  mulberry32,
} from "../dist/server/shared/engine.js";
import { chooseCpuAction } from "../dist/server/shared/cpu.js";

let checks = 0;
const ok = (cond, msg) => {
  assert.ok(cond, msg);
  checks++;
};
const eq = (a, b, msg) => {
  assert.strictEqual(a, b, msg);
  checks++;
};

function makeState(seatCount = 4, seed = 42) {
  const s = createGame(seatCount, mulberry32(seed));
  s.chips = new Array(100).fill(null);
  s.hands = Array.from({ length: seatCount }, () => []);
  s.drawPile = buildDeck(mulberry32(7));
  s.discardPile = [];
  s.current = 0;
  s.phase = "playing";
  s.winner = null;
  s.sequences = new Array(seatCount === 3 ? 3 : 2).fill(0);
  s.consecutivePasses = 0;
  s.exchanged = false;
  s.events = [];
  return s;
}
const chip = (s, idx, team) => (s.chips[idx] = { team });

/** A position where seat 0 (team 0) can complete a sequence at cell 35. */
function winPosition() {
  const s = makeState(4, 42);
  for (const i of [31, 32, 33, 34]) chip(s, i, 0); // four in a row, row 3
  const winCard = s.layout[35];
  // Filler cards whose spaces are open (not dead, not completing anything).
  const fillers = [s.layout[56], s.layout[67]];
  s.hands[0] = [winCard, ...fillers];
  s.current = 0;
  return { s, winCard, winCell: 35 };
}

for (const level of ["normal", "hard"]) {
  const { s, winCell } = winPosition();
  for (let seed = 1; seed <= 8; seed++) {
    const view = buildPlayerView(s, 0);
    const action = chooseCpuAction(view, mulberry32(seed), level);
    ok(
      action.kind === "place" && action.cell === winCell,
      `${level} always takes the sequence completion (seed ${seed})`,
    );
  }
}
{
  // Easy takes the win only sometimes.
  const { s, winCell } = winPosition();
  let taken = 0;
  const trials = 60;
  for (let seed = 1; seed <= trials; seed++) {
    const view = buildPlayerView(s, 0);
    const action = chooseCpuAction(view, mulberry32(seed * 31 + 5), "easy");
    if (action.kind === "place" && action.cell === winCell) taken++;
  }
  const rate = taken / trials;
  ok(rate > 0.3, `easy takes the win often enough (rate ${rate.toFixed(2)})`);
  ok(rate < 1.0, `easy sometimes misses the win (rate ${rate.toFixed(2)})`);
}
{
  // Hard also completes with a two-eyed Jack when that is the winning card.
  const s = makeState(4, 43);
  for (const i of [31, 32, 33, 34]) chip(s, i, 0);
  s.hands[0] = ["JC", s.layout[56], s.layout[67]];
  s.current = 0;
  const action = chooseCpuAction(buildPlayerView(s, 0), mulberry32(3), "hard");
  ok(
    action.kind === "place" && action.cell === 35,
    "hard spends the wild jack to complete the sequence",
  );
}
{
  // Hard conserves the two-eyed Jack when an ordinary card does fine.
  const s = makeState(4, 44);
  chip(s, 0 + 55, 0); // a lone team chip, no runs to extend
  const plain = s.layout[56];
  s.hands[0] = ["JD", plain];
  s.current = 0;
  const action = chooseCpuAction(buildPlayerView(s, 0), mulberry32(4), "hard");
  ok(
    action.kind === "place" && action.cardIndex === 1,
    "hard holds the wild jack and plays the ordinary card",
  );
}

/** Opponent (team 1) has four in a row at 51..54, open only at 55. */
function blockPosition() {
  const s = makeState(4, 45);
  for (const i of [51, 52, 53, 54]) chip(s, i, 1);
  chip(s, 50, 0); // the other end is already ours
  const blockCard = s.layout[55];
  s.hands[0] = [blockCard, s.layout[66], s.layout[77]];
  s.current = 0;
  return { s, blockCell: 55 };
}
for (const level of ["normal", "hard"]) {
  const { s, blockCell } = blockPosition();
  for (let seed = 1; seed <= 5; seed++) {
    const action = chooseCpuAction(buildPlayerView(s, 0), mulberry32(seed), level);
    ok(
      action.kind === "place" && action.cell === blockCell,
      `${level} always blocks the one-ended four (seed ${seed})`,
    );
  }
}

/* ---------- locked chips are never targeted ---------- */
{
  const s = makeState(4, 46);
  for (const i of [11, 12, 13, 14, 15]) chip(s, i, 1); // locked team-1 line
  chip(s, 60, 1); // the only removable chip
  s.hands[0] = ["JH"];
  s.current = 0;
  for (const level of ["easy", "normal", "hard"]) {
    const action = chooseCpuAction(buildPlayerView(s, 0), mulberry32(6), level);
    ok(
      action.kind === "remove" && action.cell === 60,
      `${level} removes the unlocked chip, never a locked one`,
    );
  }
  // And with ONLY locked chips available, the jack cannot be played.
  const s2 = makeState(4, 47);
  for (const i of [11, 12, 13, 14, 15]) chip(s2, i, 1);
  s2.hands[0] = ["JH"];
  s2.current = 0;
  eq(legalPlays(s2, 0).length, 0, "no legal removal against locked chips");
  const action = chooseCpuAction(buildPlayerView(s2, 0), mulberry32(6), "normal");
  eq(action.kind, "pass", "cpu passes when its only card cannot be played");
}

/* ---------- the CPU cannot see other hands (structural) ---------- */
{
  const base = makeState(4, 48);
  for (const i of [31, 32, 33]) chip(base, i, 0); // partner-built line
  chip(base, 70, 1);
  base.hands[2] = [base.layout[56], base.layout[67], base.layout[78]];
  base.hands[0] = [base.layout[41], base.layout[42]];
  base.hands[1] = [base.layout[43], base.layout[44], base.layout[45], base.layout[46]];
  base.hands[3] = [base.layout[47], base.layout[48]];
  base.current = 2;
  const viewA = buildPlayerView(base, 2);
  const actionA = chooseCpuAction(viewA, mulberry32(99), "normal");

  // Swap every other hand for completely different cards (same counts).
  const variant = makeState(4, 48);
  for (const i of [31, 32, 33]) chip(variant, i, 0);
  chip(variant, 70, 1);
  variant.hands[2] = [base.layout[56], base.layout[67], base.layout[78]];
  variant.hands[0] = ["AH", "KD"];
  variant.hands[1] = ["QS", "JC", "9D", "4C"];
  variant.hands[3] = ["3H", "8S"];
  variant.current = 2;
  const viewB = buildPlayerView(variant, 2);
  const actionB = chooseCpuAction(viewB, mulberry32(99), "normal");
  assert.deepStrictEqual(
    actionB,
    actionA,
    "partner/opponent hands must not change the CPU's decision",
  );
  checks++;
  // The view itself contains no other hand.
  eq(viewA.handCounts.length, 4, "view carries counts for all seats");
  ok(!("hands" in viewA), "view has no hands array");
}

/* ---------- 1v1v1 free-for-all tactics (v3) ---------- */
{
  // FFA: seat 0 completes its (game-winning) sequence at cell 35.
  const s = makeState(3, 71);
  for (const i of [31, 32, 33, 34]) chip(s, i, 0);
  const winCard = s.layout[35];
  s.hands[0] = [winCard, s.layout[56], s.layout[67]];
  s.current = 0;
  for (const level of ["normal", "hard"]) {
    for (let seed = 1; seed <= 5; seed++) {
      const action = chooseCpuAction(buildPlayerView(s, 0), mulberry32(seed), level);
      ok(
        action.kind === "place" && action.cell === 35,
        `FFA ${level} takes the winning completion (seed ${seed})`,
      );
    }
  }
}
{
  // FFA: with two opponents threatening, block the MOST dangerous —
  // side 1's one-ended four (ends at 55) beats side 2's open three.
  const s = makeState(3, 72);
  for (const i of [51, 52, 53, 54]) chip(s, i, 1); // side 1 four…
  chip(s, 50, 2); // …with the far end already taken by side 2
  for (const i of [71, 72, 73]) chip(s, i, 2); // side 2 open three
  const blockCard = s.layout[55];
  s.hands[0] = [blockCard, s.layout[66], s.layout[77]];
  s.current = 0;
  for (const level of ["normal", "hard"]) {
    for (let seed = 1; seed <= 5; seed++) {
      const action = chooseCpuAction(buildPlayerView(s, 0), mulberry32(seed), level);
      ok(
        action.kind === "place" && action.cell === 55,
        `FFA ${level} blocks the leading opponent's open four (seed ${seed})`,
      );
    }
  }
}
{
  // FFA: a removal is aimed at the strongest opposing line, whichever
  // opponent owns it — side 1's four beats side 2's pair.
  const s = makeState(3, 73);
  for (const i of [51, 52, 53, 54]) chip(s, i, 1);
  for (const i of [71, 72]) chip(s, i, 2);
  s.hands[0] = ["JH"];
  s.current = 0;
  for (const level of ["normal", "hard"]) {
    const action = chooseCpuAction(buildPlayerView(s, 0), mulberry32(6), level);
    ok(
      action.kind === "remove" && [51, 52, 53, 54].includes(action.cell),
      `FFA ${level} removes from the strongest opposing line`,
    );
  }
}

console.log(`cpu.test: ${checks} checks passed`);
