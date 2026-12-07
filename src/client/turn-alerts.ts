/**
 * Turn alerts — the "it's YOUR turn" bundle for the player whose turn
 * just began: a vibration pulse, a two-note chime, a popping YOUR TURN
 * pill with a soft glow, a flashing tab title while the tab is in the
 * background, and ONE idle reminder if the player still hasn't played
 * ~25 s into the turn.
 *
 * This module is deliberately DOM-free: every effect goes through the
 * injected hooks, and every timer through the injected timer
 * functions. main.ts wires in the real browser effects; the
 * integration suite drives the same compiled module in Node with fake
 * hooks and a fake clock, so the state machine itself is tested, not
 * just its wiring.
 *
 * The state machine is fed on EVERY rendered view (the client gets
 * frequent seat-state broadcasts). It fires exactly once per turn:
 * dedupe is by turn identity (the caller passes a key that changes
 * every turn), and a turn that stays "current" across re-renders —
 * including a dead-card exchange, which is part of the same turn —
 * never re-fires.
 */

export type ChimeKind = "turn" | "reminder";

export interface TurnAlertHooks {
  /** Fire a vibration pattern (no-op where the platform lacks it). */
  vibrate(pattern: number[]): void;
  /** Play the chime: "turn" at turn start, "reminder" for the nudge. */
  chime(kind: ChimeKind): void;
  /** Show/hide the YOUR TURN pill (and its glow) on the game screen. */
  pill(on: boolean): void;
  setTitle(title: string): void;
  getTitle(): string;
}

export interface TurnAlertOptions {
  /** Is the document hidden or unfocused right now? */
  isHidden?: () => boolean;
  /** Idle time before the single reminder fires. Default 25 s. */
  reminderMs?: number;
  /** Tab-title flash period. Default 1 s. */
  flashMs?: number;
  setTimeoutFn?: (cb: () => void, ms: number) => unknown;
  clearTimeoutFn?: (handle: unknown) => void;
  setIntervalFn?: (cb: () => void, ms: number) => unknown;
  clearIntervalFn?: (handle: unknown) => void;
}

/** Short double-pulse, e.g. buzz–buzz. */
export const TURN_VIBRATE_PATTERN: number[] = [120, 60, 120];
/** The flashing tab title shown while it is your turn in background. */
export const TURN_TITLE = "▶ Your turn! · Sequence";
export const REMINDER_MS = 25_000;
export const FLASH_MS = 1_000;

export class TurnAlerter {
  private hooks: TurnAlertHooks;
  private isHidden: () => boolean;
  private reminderMs: number;
  private flashMs: number;
  private setTimeoutFn: (cb: () => void, ms: number) => unknown;
  private clearTimeoutFn: (handle: unknown) => void;
  private setIntervalFn: (cb: () => void, ms: number) => unknown;
  private clearIntervalFn: (handle: unknown) => void;

  /** Turn whose effects are currently armed (null = no live turn). */
  private activeKey: string | null = null;
  /** Last turn that actually fired — guards re-fires after silencing. */
  private lastFiredKey: string | null = null;
  private effectsOn = false;
  private reminderTimer: unknown = null;
  private flashTimer: unknown = null;
  private baseTitle: string | null = null;
  private flashShowsAlert = false;

  constructor(hooks: TurnAlertHooks, options: TurnAlertOptions = {}) {
    this.hooks = hooks;
    this.isHidden = options.isHidden ?? (() => false);
    this.reminderMs = options.reminderMs ?? REMINDER_MS;
    this.flashMs = options.flashMs ?? FLASH_MS;
    this.setTimeoutFn =
      options.setTimeoutFn ?? ((cb, ms) => setTimeout(cb, ms));
    this.clearTimeoutFn =
      options.clearTimeoutFn ?? ((h) => clearTimeout(h as number));
    this.setIntervalFn =
      options.setIntervalFn ?? ((cb, ms) => setInterval(cb, ms));
    this.clearIntervalFn =
      options.clearIntervalFn ?? ((h) => clearInterval(h as number));
  }

  /**
   * Feed every rendered state. `turnKey` uniquely identifies the
   * current turn (null when there is no live game — lobby, finished,
   * left the room); `isMyTurn` says whether that turn is mine.
   */
  update(turnKey: string | null, isMyTurn: boolean): void {
    if (turnKey === null) {
      // No live game: full reset, so the NEXT game's first turn —
      // whose counter restarts — still alerts.
      this.stopEffects();
      this.activeKey = null;
      this.lastFiredKey = null;
      return;
    }
    if (!isMyTurn) {
      this.stopEffects();
      this.activeKey = null;
      return;
    }
    if (this.activeKey === null) {
      // Rising edge: my turn just began.
      this.activeKey = turnKey;
      if (turnKey !== this.lastFiredKey) {
        this.lastFiredKey = turnKey;
        this.fire();
      }
      return;
    }
    if (turnKey !== this.activeKey) {
      // Same logical turn, counter moved (e.g. the dead-card
      // exchange is part of the turn): adopt the new key silently.
      this.activeKey = turnKey;
      this.lastFiredKey = turnKey;
    }
  }

  /**
   * The local player just completed their play (place / remove /
   * pass — NOT the dead-card exchange, which is mid-turn): silence
   * everything immediately instead of waiting for the broadcast.
   */
  notifyPlayed(): void {
    this.stopEffects();
  }

  /** Leaving the room / tearing down: cancel everything. */
  dispose(): void {
    this.stopEffects();
    this.activeKey = null;
    this.lastFiredKey = null;
  }

  private fire(): void {
    this.effectsOn = true;
    this.hooks.vibrate([...TURN_VIBRATE_PATTERN]);
    this.hooks.chime("turn");
    this.hooks.pill(true);
    this.baseTitle = this.hooks.getTitle();
    this.flashShowsAlert = false;
    if (this.isHidden()) {
      this.flashShowsAlert = true;
      this.hooks.setTitle(TURN_TITLE);
    }
    this.flashTimer = this.setIntervalFn(() => this.flashTick(), this.flashMs);
    this.reminderTimer = this.setTimeoutFn(() => {
      this.reminderTimer = null;
      if (!this.effectsOn || this.activeKey === null) return;
      // One nudge only — this timer is never rescheduled.
      this.hooks.vibrate([...TURN_VIBRATE_PATTERN]);
      this.hooks.chime("reminder");
    }, this.reminderMs);
  }

  private flashTick(): void {
    if (!this.effectsOn || this.baseTitle === null) return;
    if (this.isHidden()) {
      this.flashShowsAlert = !this.flashShowsAlert;
      this.hooks.setTitle(this.flashShowsAlert ? TURN_TITLE : this.baseTitle);
    } else if (this.hooks.getTitle() !== this.baseTitle) {
      // Back in the foreground: leave the tab title normal.
      this.flashShowsAlert = false;
      this.hooks.setTitle(this.baseTitle);
    }
  }

  private stopEffects(): void {
    if (this.reminderTimer !== null) {
      this.clearTimeoutFn(this.reminderTimer);
      this.reminderTimer = null;
    }
    if (this.flashTimer !== null) {
      this.clearIntervalFn(this.flashTimer);
      this.flashTimer = null;
    }
    if (this.baseTitle !== null) {
      this.hooks.setTitle(this.baseTitle);
      this.baseTitle = null;
    }
    this.flashShowsAlert = false;
    if (this.effectsOn) {
      this.effectsOn = false;
      this.hooks.pill(false);
    }
  }
}
