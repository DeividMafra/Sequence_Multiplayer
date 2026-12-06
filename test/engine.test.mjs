// Engine unit tests for Sequence (run after `npm run build`).
// Pins the official rules: board generation, deck, deal, legal moves,
// sequence counting, locked chips, dead cards, winning, passing.
import assert from "node:assert";
import {
  buildDeck,
  buildPlayerView,
  canExchange,
  computeLocked,
  countAdjacencyViolations,
  countSequences,
  createGame,
  deadCardIndices,
  generateBoard,
  hasAnyPlay,
  isDeadCard,
  legalPlays,
  applyAction,
  mulberry32,
} from "../dist/server/shared/engine.js";
import {
  fullDeck,
  isJack,
  nonJackCards,
} from "../dist/server/shared/types.js";

let checks = 0;
const ok = (cond, msg) => {
  assert.ok(cond, msg);
  checks++;
};
const eq = (a, b, msg) => {
  assert.strictEqual(a, b, msg);
  checks++;
};

/* ---------- board generation ---------- */
{
  const rng = mulberry32(1234);
  for (let t = 0; t < 200; t++) {
    const layout = generateBoard(rng);
    eq(layout.length, 100, "board has 100 cells");
    for (const corner of [0, 9, 90, 99]) {
      eq(layout[corner], "FREE", "corners are free");
    }
    const counts = new Map();
    for (const cell of layout) {
      if (cell === "FREE") continue;
      ok(!isJack(cell), "no Jacks on the board");
      counts.set(cell, (counts.get(cell) ?? 0) + 1);
    }
    eq(counts.size, 48, "48 distinct cards on board");
    for (const card of nonJackCards()) {
      eq(counts.get(card), 2, `${card} appears exactly twice`);
    }
    eq(countAdjacencyViolations(layout), 0, "twin copies never orthogonally adjacent");
  }
}

/* ---------- deck ---------- */
{
  const deck = buildDeck(mulberry32(9));
  eq(deck.length, 104, "deck is 104 cards");
  const counts = new Map();
  for (const c of deck) counts.set(c, (counts.get(c) ?? 0) + 1);
  eq(counts.size, 52, "52 distinct cards in deck");
  for (const card of fullDeck()) eq(counts.get(card), 2, `${card} twice in deck`);
}

/* ---------- deal ---------- */
for (const [seats, handSize] of [[2, 7], [4, 6], [6, 5]]) {
  const s = createGame(seats, mulberry32(seats * 100 + 1));
  eq(s.hands.length, seats, `${seats} hands dealt`);
  for (const h of s.hands) eq(h.length, handSize, `${seats}p hands of ${handSize}`);
  eq(s.drawPile.length, 104 - seats * handSize, "draw pile is the remainder");
  const all = [...s.hands.flat(), ...s.drawPile];
  eq(all.length, 104, "all 104 cards accounted for");
  const counts = new Map();
  for (const c of all) counts.set(c, (counts.get(c) ?? 0) + 1);
  for (const [, n] of counts) ok(n <= 2, "no card appears more than twice");
}

/* ---------- helpers to build positions ---------- */
function makeState(seatCount = 4, seed = 42) {
  const s = createGame(seatCount, mulberry32(seed));
  s.chips = new Array(100).fill(null);
  s.hands = Array.from({ length: seatCount }, () => []);
  s.drawPile = buildDeck(mulberry32(7));
  s.discardPile = [];
  s.current = 0;
  s.phase = "playing";
  s.winner = null;
  s.sequences = [0, 0];
  s.consecutivePasses = 0;
  s.exchanged = false;
  s.events = [];
  return s;
}
const chip = (s, idx, team) => (s.chips[idx] = { team });
function cellsOf(s, card) {
  const out = [];
  s.layout.forEach((c, i) => { if (c === card) out.push(i); });
  return out;
}

/* ---------- legal moves: placement cards ---------- */
{
  const s = makeState();
  const card = s.layout[37];
  s.hands[0] = [card];
  let plays = legalPlays(s, 0);
  eq(plays.length, 1, "one playable card");
  eq(plays[0].targets.length, 2, "both copies are targets");
  chip(s, cellsOf(s, card)[0], 1);
  plays = legalPlays(s, 0);
  eq(plays[0].targets.length, 1, "occupied copy drops out");
  eq(plays[0].targets[0], cellsOf(s, card)[1], "the empty copy remains");
}

/* ---------- legal moves: wild jack ---------- */
{
  const s = makeState();
  s.hands[0] = ["JD"];
  const plays = legalPlays(s, 0);
  eq(plays.length, 1, "wild jack is playable");
  eq(plays[0].targets.length, 96, "wild jack targets every empty non-corner space");
  chip(s, 50, 0);
  eq(legalPlays(s, 0)[0].targets.length, 95, "occupied spaces excluded");
  ok(!legalPlays(s, 0)[0].targets.includes(0), "corners are never targets");
}

/* ---------- legal moves: one-eyed jack & locked protection ---------- */
{
  const s = makeState();
  // Team 1 run of five at 11..15 -> those chips are locked.
  for (const i of [11, 12, 13, 14, 15]) chip(s, i, 1);
  chip(s, 60, 1); // an unlocked team-1 chip
  chip(s, 61, 0); // own chip
  const locked = computeLocked(s);
  for (const i of [11, 12, 13, 14, 15]) ok(locked[i], `chip ${i} locked`);
  ok(!locked[60], "isolated chip is not locked");
  s.hands[0] = ["JH"];
  const plays = legalPlays(s, 0);
  eq(plays.length, 1, "one-eyed jack playable");
  eq(plays[0].kind, "remove", "one-eyed jack removes");
  ok(plays[0].targets.includes(60), "unlocked opponent chip is removable");
  ok(!plays[0].targets.includes(11), "locked chips are protected");
  ok(!plays[0].targets.includes(61), "own chips are not removable");
  // Removing a locked chip through applyAction is refused.
  const res = applyAction(s, 0, { kind: "remove", cardIndex: 0, cell: 11 });
  eq(res.ok, false, "applyAction refuses locked removal");
  ok(s.chips[11] !== null, "locked chip still there");
}

/* ---------- sequence counting ---------- */
{
  const s = makeState();
  for (const i of [11, 12, 13, 14, 15]) chip(s, i, 0);
  eq(countSequences(s, 0).count, 1, "row of five = 1 sequence");
  eq(countSequences(s, 1).count, 0, "other team has none");
}
{
  const s = makeState();
  for (const i of [1, 2, 3, 4]) chip(s, i, 0); // corner 0 completes the line
  eq(countSequences(s, 0).count, 1, "corner-assisted line counts");
  const locked = computeLocked(s);
  for (const i of [1, 2, 3, 4]) ok(locked[i], "corner-line chips are locked");
}
{
  const s = makeState();
  // Crossing lines sharing cell 44.
  for (const i of [42, 43, 44, 45, 46, 14, 24, 34, 54]) chip(s, i, 0);
  eq(countSequences(s, 0).count, 2, "crossing lines count as two sequences");
}
{
  const s = makeState();
  for (let i = 20; i <= 28; i++) chip(s, i, 0); // run of 9
  eq(countSequences(s, 0).count, 2, "run of 9 = 2 sequences");
  const s2 = makeState();
  for (let i = 30; i <= 35; i++) chip(s2, i, 0); // run of 6
  eq(countSequences(s2, 0).count, 1, "run of 6 = 1 sequence");
  const s3 = makeState();
  for (let i = 40; i <= 47; i++) chip(s3, i, 1); // run of 8
  eq(countSequences(s3, 1).count, 1, "run of 8 = 1 sequence");
  const s4 = makeState();
  for (const i of [0 + 11, 22, 33, 44, 55]) chip(s4, i, 0); // diagonal 11,22,33,44,55
  eq(countSequences(s4, 0).count, 1, "diagonal counts");
}

/* ---------- dead cards & exchange ---------- */
{
  const s = makeState();
  const card = s.layout[23];
  for (const i of cellsOf(s, card)) chip(s, i, 1);
  ok(isDeadCard(s, card), "both spaces covered = dead");
  const other = s.layout[24];
  ok(!isDeadCard(s, other), "open card is not dead");
  s.hands[0] = [card, other];
  eq(deadCardIndices(s, 0).length, 1, "one dead card in hand");
  ok(canExchange(s, 0), "exchange available");
  const before = s.hands[0].length;
  const res = applyAction(s, 0, { kind: "exchange", cardIndex: 0 });
  ok(res.ok, "exchange applies");
  eq(s.hands[0].length, before, "hand size restored by the draw");
  ok(s.discardPile.includes(card), "dead card went to the discard pile");
  eq(s.current, 0, "exchange does not end the turn");
  // A second exchange in the same turn is refused, even with a dead card.
  const card2 = s.layout[25];
  for (const i of cellsOf(s, card2)) chip(s, i, 0);
  s.hands[0].push(card2);
  const res2 = applyAction(s, 0, {
    kind: "exchange",
    cardIndex: s.hands[0].indexOf(card2),
  });
  eq(res2.ok, false, "only one exchange per turn");
  // Regression: the player view must report the spent exchange, so a CPU
  // deciding from the view never attempts a second one.
  const viewAfter = buildPlayerView(s, 0);
  eq(viewAfter.exchanged, true, "view reports the exchange as used");
  eq(viewAfter.canExchange, false, "view offers no second exchange");
  // Exchanging a live card is refused.
  const s2 = makeState();
  s2.hands[0] = [s2.layout[30]];
  const res3 = applyAction(s2, 0, { kind: "exchange", cardIndex: 0 });
  eq(res3.ok, false, "cannot exchange a live card");
}

/* ---------- playing a card: draw, turn advance, win ---------- */
{
  const s = makeState(2, 5);
  // Team 0 (seat 0) already owns a sequence at 11..15.
  for (const i of [11, 12, 13, 14, 15]) chip(s, i, 0);
  // Four more at 21..24; the card on 25 completes the second sequence.
  for (const i of [21, 22, 23, 24]) chip(s, i, 0);
  const winCard = s.layout[25];
  s.hands[0] = [winCard, s.layout[40], s.layout[41]];
  s.current = 0;
  const res = applyAction(s, 0, {
    kind: "place",
    cardIndex: 0,
    cell: 25,
  });
  ok(res.ok, "winning placement applies");
  eq(s.phase, "finished", "game ends at two sequences");
  eq(s.winner, 0, "team 0 wins");
}
{
  const s = makeState(4, 6);
  const card = s.layout[37];
  s.hands[0] = [card];
  const pileBefore = s.drawPile.length;
  const res = applyAction(s, 0, {
    kind: "place",
    cardIndex: 0,
    cell: cellsOf(s, card)[0],
  });
  ok(res.ok, "placement applies");
  eq(s.chips[cellsOf(s, card)[0]].team, 0, "chip belongs to seat 0's team");
  eq(s.hands[0].length, 1, "card replaced from the draw pile");
  eq(s.drawPile.length, pileBefore - 1, "draw pile shrinks");
  eq(s.current, 1, "turn advances");
  // Wrong seat cannot play.
  const res2 = applyAction(s, 0, { kind: "pass" });
  eq(res2.ok, false, "out-of-turn action refused");
}

/* ---------- passing & the full-round end ---------- */
{
  const s = makeState(2, 8);
  // Both players hold only a one-eyed jack and there are no chips to remove.
  s.hands[0] = ["JS"];
  s.hands[1] = ["JH"];
  ok(!hasAnyPlay(s, 0), "no legal play exists");
  const view = buildPlayerView(s, 0);
  ok(view.canPass, "view offers the pass");
  let res = applyAction(s, 0, { kind: "pass" });
  ok(res.ok, "pass applies");
  eq(s.phase, "playing", "one pass does not end the game");
  res = applyAction(s, 1, { kind: "pass" });
  ok(res.ok, "second pass applies");
  eq(s.phase, "finished", "a full round of passes ends the game");
  eq(s.winner, "draw", "no sequences either side = draw");
}
{
  // Passing while a play exists is refused.
  const s = makeState(2, 9);
  s.hands[0] = [s.layout[37]];
  const res = applyAction(s, 0, { kind: "pass" });
  eq(res.ok, false, "cannot pass with a legal play");
}
{
  // Full-round pass with unequal sequences: more sequences wins.
  const s = makeState(2, 10);
  for (const i of [11, 12, 13, 14, 15]) chip(s, i, 1); // team 1 has one
  s.hands[0] = ["JS"];
  s.hands[1] = ["JH"];
  // Seat 1's one-eyed jack CAN remove... nothing of team 0 (no chips) -> pass.
  // Seat 0's jack likewise has no team-1 chip it may remove? 11..15 are locked.
  applyAction(s, 0, { kind: "pass" });
  const res = applyAction(s, 1, { kind: "pass" });
  ok(res.ok, "final pass applies");
  eq(s.winner, 1, "team with more sequences wins the pass-out");
}

console.log(`engine.test: ${checks} checks passed`);
