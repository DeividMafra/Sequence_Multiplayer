# Sequence — multiplayer board game app

The Jax **Sequence** card-and-chip board game as a web app: PIN rooms,
every player on their own phone, a server that owns the game state, CPU
seats with adjustable difficulty, and a broadcast-style Viewer screen
for a TV or tablet across the room.

## Run locally

```bash
npm install
npm run build
npm start            # http://localhost:3000  (PORT env to change)
```

For development you can also run `npm start` after a build; the server
serves the built client from `dist/public`.

## Deploy

The app is a single Node 20 service (Express + WebSocket) with in-memory
rooms — any host that runs a persistent Node process works. A
`Dockerfile` and a `render.yaml` are included.

- **Render**: New → Blueprint, point it at this repo (uses `render.yaml`),
  or New → Web Service with the Docker runtime.
- **Railway**: New Project → Deploy from repo; it picks up the
  `Dockerfile`. Set no special variables — `PORT` is provided.
- **Fly.io**: `fly launch` (Dockerfile detected), then `fly deploy`.

Notes: rooms live in server memory, so use ONE instance (no horizontal
scaling) and expect rooms to reset on redeploy/restart. The game needs
no database and no environment secrets.

## How to play

1. One player taps **Create a room** and shares the 6-digit PIN (the
   lobby also shows a QR code for the join link).
2. Everyone else enters the PIN and their name to claim a seat. The
   join screen asks for your **name and photo before you take the
   seat**, so you arrive in the lobby already set: the name field
   (prefilled with the last name you used on that device) and an
   **avatar photo** step with a big **📷 Take a picture** button
   (opens the camera directly on a phone) or **Choose from gallery**,
   with a preview and Retake/Remove. The photo is downsized on the
   phone to a small square before it is sent — and it is public at
   the table, like your face would be. **Your name is set when you
   enter the room and stays for the whole session** — there is no
   name editing in the lobby or on the game screen (that keeps the
   game screen clear for the game). Your **photo** you can still
   change later, from the lobby (the photo row, or tap your own
   avatar in the seat list); photo changes are display-only (they
   never touch seats, hands or turns) and reach every player and
   the TV view live. Names are capped at 24 characters.
3. The host picks the table size (2 / 3 / 4 / 6 seats), can fill any
   unclaimed seat with a CPU, sets the CPU difficulty (below), and
   starts when every seat is a joined human or a CPU.
4. On your turn: tap one of your cards, then tap a highlighted space.
   - A normal card places your team's chip on a matching empty space.
   - **Two-eyed Jacks (J♣ J♦) are wild** — place on any empty space.
   - **One-eyed Jacks (J♥ J♠) remove** one opponent chip — never a chip
     locked in a completed sequence (those show a gold ring and a ★).
   - Chips are **translucent** — you can read the card printed on a
     space right through the chip sitting on it. Locked chips keep
     their fully opaque gold ring and ★.
   - A **dead card** (both of its board spaces already covered) is
     marked DEAD in your hand; on your turn, before playing, you may
     exchange one dead card for a fresh draw (once per turn).
   - You draw back up automatically after playing.
5. First side to complete **two sequences** (five chips in a row —
   across, down, or diagonal; the four corner spaces are free and count
   for both teams) wins — except in **1v1v1**, where the first player
   to complete **one** sequence wins (the official rule for three
   individual players). If the deck runs out and everyone passes in
   turn, the side with more sequences wins; equal is a draw.

**Turn alerts**: when your turn begins, your device makes sure you
notice — a **vibration** double-pulse (on platforms that support it;
iOS Safari does not expose vibration to web pages, so it silently
skips it there), a short two-note **chime** (it follows the music
toggle: muted music means no chime, but the vibration and visuals
still fire), a big **YOUR TURN pill** with a soft pulsing glow on
the board and your hand, and — if the tab is in the background —
the **tab title flashes** until you come back. If you still haven't
played about 25 seconds into your turn, you get one gentle reminder
(vibration + a softer chime), never a nagging loop.

If your phone disconnects mid-game, a CPU plays your seat until you
rejoin with the same device (your seat is restored automatically).

**Hand sizes** (official rules — your hand returns to exactly this
size after every turn while the deck lasts; it only shrinks once the
draw pile is empty):

| Players | Cards each |
| ------- | ---------- |
| 2 (1v1) | 7 |
| 3 (1v1v1) | 6 |
| 4 (2v2, solo) | 6 |
| 6 (3v3) | 5 |

So in a 2v2 or solo game, six cards is correct — that's the rule, not
a bug. (The simulation test suite asserts this invariant on every
turn of every simulated game.)

**Music**: a gentle procedural ambient loop (soft pads and a sparse
melody, generated in code — there are no audio files) plays while a
game is live. It starts only after you have tapped something (browser
autoplay rules — joining the room counts), fades out on the end
screen and in the lobby, and has a 🔊/🔇 toggle on the game screen
and on the Viewer. Music defaults to **on for players and the Viewer
alike**; tapping the toggle stores an explicit choice on the device,
and a stored choice always wins over the default — if you turned the
Viewer off once, it stays off.

### Modes

- **Solo**: create a 4-seat room, keep one seat for yourself, CPU-fill
  the other three — you + a CPU partner vs two CPUs.
- **2v2 / 3v3 humans**: 4 or 6 seats; friends join by PIN; any seat left
  open can be CPU-filled by the host.
- **1v1 vs CPU**: 2 seats, CPU-fill the other seat.
- **1v1v1 free-for-all**: 3 seats, no teams — everyone plays for
  themselves with their own chip colour (**Blue, Red, Green** — the
  three chip colours of the physical game). Deal is 6 cards each and
  the **first player to complete one sequence wins** (the official
  rule for three individual players — see the rules sources below).
  A one-eyed Jack removes a chip belonging to *either* opponent
  (never your own, never a locked chip). If everyone passes in turn,
  the player with the most sequences wins; a tie is a draw.

Seats alternate teams around the table in team modes (Blue, Red,
Blue, …), so partners sit opposite each other. Blue moves first.

### CPU difficulty (host sets it in the lobby)

Two settings, locked once the game starts:

- **CPU partner level** — the CPUs on the **host's team**.
- **CPU opponent level** — the CPUs on the **opposing team**.

In solo mode that is exactly: *partner level = your CPU partner,
opponent level = the two opposing CPUs.* In 1v1, the single CPU uses
the opponent level. In **1v1v1** there is no partner, so the
**opponent level applies to every CPU seat** and the partner-level
control is hidden in the lobby for 3-seat rooms. In free-for-all the
CPU builds its own lines, blocks the most threatening opponent, and
aims removals at whichever opposing line is strongest.

- **Easy** — casual play for kids and learning games: usually takes an
  immediate win, but picks most other moves at random, misses blocks,
  and spends Jacks loosely.
- **Normal** — the tactical heuristic: takes wins, blocks open fours,
  builds on its team's (and its partner's) lines, spends Jacks sensibly.
- **Hard** — Normal plus: values open-ended (two-way) runs, aims
  removals at the opponent's most dangerous line, conserves the
  two-eyed Jack for decisive plays, and once its team has one sequence
  it builds deliberately toward the second.

Difficulty is move quality only: every level sees exactly the same
information a human at that seat would — its own hand plus the public
board. A CPU partner never sees your cards.

### Viewer (broadcast screen)

Anyone with the PIN can **Watch as viewer** instead of taking a seat —
from the home screen, or mid-game. The viewer is a poker-broadcast
table: the board in the middle, the players arranged around it with
their avatar, name, team colour and card count, the player whose turn
it is glowing gold, the last action called out in large type, the move
log, the draw-pile count, and the winning lines at the end. It is built
to sit on a TV or tablet across the room. The layout is a grid — the
board owns the centre and the player panels sit in the space around
it, so a panel can never cover the board, on a phone or a TV. In a
1v1v1 game the three panels sit below the board and in the two top
corners, with green chips and a green panel for the third player.

The viewer receives **public state only** — by construction its data
contains no hand, no legal-move list and no dead-card information for
any player, and the UI shows no hints or suggested plays. (This is
verified by an automated payload scan in the integration tests.)

## Tests

```bash
npm run build
npm test                 # engine + cpu + simulation suites
npm run test:integration # rooms over HTTP/WS (spawns its own server)
```

- **Engine**: board generation (each non-Jack exactly twice, corners
  free, twins never orthogonally adjacent — over 200 boards), deck and
  deal counts, legal moves, sequence counting (crossing lines, corner
  lines, runs of 9 = two sequences), locked chips, dead-card exchange,
  win and pass-out endings — plus the 1v1v1 rules (6-card deal, win at
  one sequence, removals against either opponent, per-side counting,
  FFA pass-out).
- **CPU**: constructed positions — Normal/Hard always take a completion
  and always block a one-ended four; Easy takes the win only sometimes;
  locked chips are never targeted; a CPU's decision is provably
  independent of the other players' hands — plus free-for-all tactics
  (takes the FFA win, blocks the most threatening opponent, removes
  from the strongest opposing line).
- **Simulation**: 250+ full CPU games across 2/3/4/6 seats (heuristic
  and random movers) — every game terminates with a winner or the
  defined draw, with card conservation, corner, locked-chip and
  **hand-size** invariants checked after every turn; plus a
  Hard-team vs Easy-team batch.
- **Integration**: room lifecycle over HTTP/WS, host-only controls,
  difficulty settings applied and locked, per-player hand privacy,
  spectator payload privacy, avatars reaching players and the viewer
  (at join and via the lobby update path), invalid/oversize-avatar
  handling, entry-only names (post-entry name payloads — lobby or
  mid-game, well-formed or not — are ignored and change nothing),
  translucent-chip CSS (fill alphas in the 0.35–0.45 band, locked
  marker opaque), the turn-alert state machine driven in Node with
  fake timers (fires once per turn, title flash only while hidden,
  one ~25 s reminder, clean cancellation), a live 1v1v1 game with a
  CPU-filled seat, viewer turn tracking, token reconnect, and static
  front-end checks (viewport, camera-first avatar input, music
  defaults and toggles, the viewer grid layout, responsive CSS
  rules).
