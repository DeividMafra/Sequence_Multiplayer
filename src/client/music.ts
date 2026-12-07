/**
 * Ambient background music for the game screen — 100% procedural
 * WebAudio, no audio files. A slow, quiet loop: soft chord pads
 * (Am7 → Fmaj7 → Cmaj7 → G) with a sparse pentatonic melody figure
 * floating over a gentle echo. Designed to sit UNDER the game: low
 * volume, long attacks, nothing that demands attention.
 *
 * Autoplay policy: the context is only created/resumed from
 * start()/kick(), which the app calls after user gestures (creating
 * or joining a room, pressing Start) — never on page load.
 *
 * Preference: localStorage "seq-music" = "on" | "off". The stored
 * value is written ONLY by setEnabled() — i.e. by an explicit tap on
 * the music toggle — so a stored value is always an explicit user
 * choice and always wins. With NO stored preference, music defaults
 * ON for players and for the Viewer alike (v3: the broadcast screen
 * used to default off; the user asked for it on — joining the room is
 * a tap, and the pointerdown wake-up covers the rest of the browser
 * autoplay rules). The role is kept for API compatibility; it no
 * longer changes the default.
 */

export type MusicRole = "player" | "viewer";

const PREF_KEY = "seq-music";
/** v3: with no stored preference, music is ON for every role. */
export const MUSIC_DEFAULT_ON = true;
const BAR_SECONDS = 8;

// Chord pads as MIDI notes (low, warm voicings).
const PROGRESSION: number[][] = [
  [45, 52, 55, 60], // Am7:  A2 E3 G3 C4
  [41, 48, 52, 57], // Fmaj7: F2 C3 E3 A3
  [48, 55, 59, 64], // Cmaj7: C3 G3 B3 E4
  [43, 50, 59, 64], // G:    G2 D3 B3 E4
];
// Sparse melody: A-minor pentatonic, one octave up.
const MELODY_NOTES = [69, 72, 74, 76, 79, 81];

const midiHz = (m: number): number => 440 * Math.pow(2, (m - 69) / 12);

class AmbientMusic {
  private role: MusicRole = "player";
  private ctx: AudioContext | null = null;
  private bus: GainNode | null = null;
  private delaySend: GainNode | null = null;
  private scheduler: number | null = null;
  private nextBarAt = 0;
  private barIndex = 0;
  private wantPlay = false;
  private playing = false;
  private suspendTimer: number | null = null;

  configure(role: MusicRole): void {
    this.role = role;
  }

  isEnabled(): boolean {
    try {
      const pref = localStorage.getItem(PREF_KEY);
      if (pref === "on") return true;
      if (pref === "off") return false;
    } catch {
      /* storage unavailable — fall through to the default */
    }
    // No stored preference: default ON (players and Viewer alike).
    return MUSIC_DEFAULT_ON;
  }

  setEnabled(on: boolean): void {
    try {
      localStorage.setItem(PREF_KEY, on ? "on" : "off");
    } catch {
      /* ignore */
    }
    if (on) {
      if (this.wantPlay) this.start();
    } else {
      this.stop();
    }
  }

  /** The app calls this on every render: should music be audible now? */
  sync(shouldPlay: boolean): void {
    this.wantPlay = shouldPlay;
    if (shouldPlay && this.isEnabled()) this.start();
    else this.stop();
  }

  /** A user gesture happened — nudge a suspended context awake. */
  kick(): void {
    if (this.ctx && this.playing && this.ctx.state === "suspended") {
      void this.ctx.resume();
    }
  }

  /**
   * A short two-note turn-alert chime, played through its own gain
   * straight to the destination so it is independent of the ambient
   * loop's fade state. Governed by the SAME preference as the music:
   * a player who muted the music hears no chime (the vibration and
   * the visual pill still fire — see turn-alerts.ts). The turn chime
   * is a bright E5→A5; the idle reminder is a softer, lower C5→E5.
   */
  chime(soft = false): void {
    if (!this.isEnabled()) return;
    const ctx = this.ensureGraph();
    if (!ctx) return;
    void ctx.resume();
    const out = ctx.createGain();
    out.gain.value = 1;
    out.connect(ctx.destination);
    const t0 = ctx.currentTime + 0.03;
    const notes = soft ? [523.25, 659.25] : [659.25, 880.0];
    const peak = soft ? 0.05 : 0.09;
    notes.forEach((freq, i) => {
      const at = t0 + i * 0.16;
      const osc = ctx.createOscillator();
      osc.type = "sine";
      osc.frequency.value = freq;
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0, at);
      gain.gain.linearRampToValueAtTime(peak, at + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0008, at + 0.55);
      osc.connect(gain);
      gain.connect(out);
      osc.start(at);
      osc.stop(at + 0.6);
    });
  }

  private ensureGraph(): AudioContext | null {
    if (this.ctx) return this.ctx;
    const AC =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext })
        .webkitAudioContext;
    if (!AC) return null;
    const ctx = new AC();
    this.ctx = ctx;

    // Master bus: the single volume knob. Kept low by design.
    const bus = ctx.createGain();
    bus.gain.value = 0;
    bus.connect(ctx.destination);
    this.bus = bus;

    // A touch of echo for the melody only.
    const delay = ctx.createDelay(1.0);
    delay.delayTime.value = 0.42;
    const feedback = ctx.createGain();
    feedback.gain.value = 0.3;
    const wet = ctx.createGain();
    wet.gain.value = 0.25;
    const send = ctx.createGain();
    send.gain.value = 1;
    send.connect(delay);
    delay.connect(feedback);
    feedback.connect(delay);
    delay.connect(wet);
    wet.connect(bus);
    this.delaySend = send;
    return ctx;
  }

  start(): void {
    if (this.playing) {
      this.kick();
      return;
    }
    const ctx = this.ensureGraph();
    if (!ctx || !this.bus) return;
    if (this.suspendTimer !== null) {
      clearTimeout(this.suspendTimer);
      this.suspendTimer = null;
    }
    void ctx.resume();
    const now = ctx.currentTime;
    this.bus.gain.cancelScheduledValues(now);
    this.bus.gain.setValueAtTime(this.bus.gain.value, now);
    this.bus.gain.linearRampToValueAtTime(0.9, now + 1.6); // soft fade-in
    this.playing = true;
    this.nextBarAt = now + 0.1;
    this.barIndex = 0;
    const tick = () => {
      if (!this.playing || !this.ctx) return;
      while (this.nextBarAt < this.ctx.currentTime + 1.2) {
        this.scheduleBar(this.nextBarAt, this.barIndex);
        this.nextBarAt += BAR_SECONDS;
        this.barIndex++;
      }
    };
    tick();
    this.scheduler = window.setInterval(tick, 250);
  }

  stop(): void {
    if (!this.playing) return;
    this.playing = false;
    if (this.scheduler !== null) {
      clearInterval(this.scheduler);
      this.scheduler = null;
    }
    if (this.ctx && this.bus) {
      const now = this.ctx.currentTime;
      this.bus.gain.cancelScheduledValues(now);
      this.bus.gain.setValueAtTime(this.bus.gain.value, now);
      this.bus.gain.linearRampToValueAtTime(0, now + 1.4); // soft fade-out
      const ctx = this.ctx;
      this.suspendTimer = window.setTimeout(() => {
        if (!this.playing) void ctx.suspend();
      }, 1600);
    }
  }

  private scheduleBar(at: number, bar: number): void {
    const ctx = this.ctx;
    if (!ctx || !this.bus) return;
    const chord = PROGRESSION[bar % PROGRESSION.length];
    for (const note of chord) this.padNote(midiHz(note), at);
    // Sparse melody: 2–3 gentle notes per bar at wandering offsets.
    const melodyCount = 2 + (bar % 2);
    for (let i = 0; i < melodyCount; i++) {
      const offset = 0.6 + ((bar * 2.39 + i * 3.17) % 6.4);
      const note =
        MELODY_NOTES[(bar * 3 + i * 2 + ((bar + i) % 3)) % MELODY_NOTES.length];
      this.melodyNote(midiHz(note), at + offset);
    }
  }

  private padNote(freq: number, at: number): void {
    const ctx = this.ctx;
    if (!ctx || !this.bus) return;
    const filter = ctx.createBiquadFilter();
    filter.type = "lowpass";
    filter.frequency.value = 850;
    filter.connect(this.bus);
    for (const type of ["triangle", "sine"] as OscillatorType[]) {
      const osc = ctx.createOscillator();
      osc.type = type;
      osc.frequency.value = freq;
      osc.detune.value = type === "triangle" ? 4 : -3;
      const gain = ctx.createGain();
      const peak = type === "triangle" ? 0.016 : 0.022;
      // Long attack, long release, overlapping the next bar: a pad wash.
      gain.gain.setValueAtTime(0, at);
      gain.gain.linearRampToValueAtTime(peak, at + 2.6);
      gain.gain.setValueAtTime(peak, at + BAR_SECONDS - 0.5);
      gain.gain.linearRampToValueAtTime(0, at + BAR_SECONDS + 2.2);
      osc.connect(gain);
      gain.connect(filter);
      osc.start(at);
      osc.stop(at + BAR_SECONDS + 2.4);
    }
  }

  private melodyNote(freq: number, at: number): void {
    const ctx = this.ctx;
    if (!ctx || !this.bus || !this.delaySend) return;
    const osc = ctx.createOscillator();
    osc.type = "sine";
    osc.frequency.value = freq;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0, at);
    gain.gain.linearRampToValueAtTime(0.045, at + 0.03);
    gain.gain.exponentialRampToValueAtTime(0.0008, at + 2.4);
    osc.connect(gain);
    gain.connect(this.bus);
    gain.connect(this.delaySend);
    osc.start(at);
    osc.stop(at + 2.6);
  }
}

export const music = new AmbientMusic();
