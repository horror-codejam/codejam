// Opening cutscene, scene 1 (the shipwreck). Self-contained: own DOM, own Web Audio synth, own timers.
// Usage: playIntro({ root: <stage overlay>, onDone }) -> { skip(), destroy() }. See prototype/INTRO_NOTES.md.
import "./intro.css";
import { artUrl } from "./art";
import { blankFrame, IntroRenderer, LANTERN, SHOT } from "./introGL";

export interface IntroOptions { root: HTMLElement; onDone: () => void; muted?: boolean }
export interface IntroHandle { skip(): void; destroy(): void }

// ---------------------------------------------------------------------------
// Frames (picked up automatically when scenes/01-shipwreck/intro/ is rendered)

const frameFiles = import.meta.glob("../../../scenes/01-shipwreck/intro/*.{png,webp}", { eager: true, import: "default" }) as Record<string, string>;
const blockoutFiles = import.meta.glob("../../../scenes/01-shipwreck/render_blockout.png", { eager: true, import: "default" }) as Record<string, string>;

const find = (m: Record<string, string>, suffix: string): string | null => {
  const hit = Object.entries(m).find(([p]) => p.endsWith(suffix));
  return hit ? hit[1] : null;
};

// ---------------------------------------------------------------------------
// Script and pure helpers

export type Speaker = "YOU" | "MATE" | "COAST GUARD";
export interface Beat { n: number; speaker?: Speaker; line?: string; minMs: number }

export const BEATS: Beat[] = [
  { n: 1, minMs: 3200 },
  { n: 2, speaker: "MATE", line: "Captain! The hull's cracked, we're taking on water!", minMs: 2800 },
  { n: 3, speaker: "YOU", line: "Get on the radio. Mayday!", minMs: 2400 },
  { n: 4, speaker: "COAST GUARD", line: "...copy your mayday. The storm has grounded every crew we have. Earliest we can reach you is five days.", minMs: 3600 },
  { n: 5, speaker: "YOU", line: "Five days? We won't last the night!", minMs: 2600 },
  { n: 6, speaker: "MATE", line: "Wave, starboard side!", minMs: 2400 },
  { n: 7, minMs: 4300 }, // the wave rises in the glass, hits, the boat goes under, tunnel to black
  { n: 8, minMs: 11000 }, // eyes open three times onto the lighthouse, its light sweeps over you, slow fade into the watch room
];

// Seconds into beat 7 when the wave hits the glass.
export const IMPACT_S = 2.35;

// Keyframed value at time t: [time, value] pairs, held before the first key and after the last.
// A monotone cubic through the keys: motion keeps its speed through a key on the way up or down (no stop at every key),
// eases at the ends and at turning points, and never overshoots a key.
export function track(t: number, keys: readonly (readonly [number, number])[]): number {
  const n = keys.length;
  if (t <= keys[0][0]) return keys[0][1];
  if (t >= keys[n - 1][0]) return keys[n - 1][1];
  let i = 1;
  while (keys[i][0] < t) i++;
  const slope = (k: number): number => (keys[k + 1][1] - keys[k][1]) / Math.max(1e-6, keys[k + 1][0] - keys[k][0]);
  const tangent = (k: number): number => {
    if (k <= 0 || k >= n - 1) return 0;
    const d0 = slope(k - 1), d1 = slope(k);
    if (d0 * d1 <= 0) return 0;
    const h0 = keys[k][0] - keys[k - 1][0], h1 = keys[k + 1][0] - keys[k][0];
    const w0 = 2 * h1 + h0, w1 = h1 + 2 * h0;
    return (w0 + w1) / (w0 / d0 + w1 / d1);
  };
  const [t0, v0] = keys[i - 1], [t1, v1] = keys[i];
  const h = t1 - t0;
  if (h <= 0) return v1;
  const s = (t - t0) / h, s2 = s * s, s3 = s2 * s;
  return (2 * s3 - 3 * s2 + 1) * v0 + (s3 - 2 * s2 + s) * h * tangent(i - 1) + (-2 * s3 + 3 * s2) * v1 + (s3 - s2) * h * tangent(i);
}

// Lightning brightness dt seconds after a strike: a fast flash, a dip, a second flicker, then a soft decay.
export function flashCurve(dt: number): number {
  if (dt < 0 || dt > 1.6) return 0;
  if (dt < 0.04) return dt / 0.04;
  if (dt < 0.09) return 1 - ((dt - 0.04) / 0.05) * 0.8;
  if (dt < 0.13) return 0.2 + ((dt - 0.09) / 0.04) * 0.65;
  return 0.85 * Math.exp(-(dt - 0.13) * 4.5);
}

// Reading time for a subtitle line.
export function readingMs(beat: Beat): number {
  const len = beat.line ? beat.line.length : 0;
  return Math.max(beat.minMs, beat.line ? 1000 + len * 45 : 0);
}

export function totalMs(): number {
  return BEATS.reduce((a, b) => a + readingMs(b), 0);
}

// Steady typing pace for every subtitle line (characters per second).
export const TYPE_CPS = 36;

// Typed-in prefix of a line after elapsedMs at cps characters per second.
export function typedText(line: string, elapsedMs: number, cps = TYPE_CPS): string {
  return line.slice(0, Math.max(0, Math.min(line.length, Math.floor((elapsedMs / 1000) * cps))));
}

// ---------------------------------------------------------------------------
// Web Audio synth

class Synth {
  ctx: AudioContext | null = null;
  private master!: GainNode;
  private bed!: GainNode;
  private bedLP!: BiquadFilterNode; // closes when the boat goes under, opens again on waking
  private muffle!: GainNode;
  private noise!: AudioBuffer;
  private live: AudioScheduledSourceNode[] = [];
  private roar: GainNode | null = null;
  private muffleOn = false;
  private onGesture = (): void => { void this.ctx?.resume(); };

  constructor(muted: boolean) {
    if (muted) return;
    try {
      const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new Ctor();
    } catch { this.ctx = null; return; }
    const c = this.ctx;
    this.master = c.createGain();
    this.master.gain.value = 0.4; // matches the game's MASTER_LEVEL
    this.master.connect(c.destination);
    this.bed = c.createGain();
    this.bed.gain.value = 0;
    this.bedLP = c.createBiquadFilter();
    this.bedLP.type = "lowpass";
    this.bedLP.frequency.value = 16000;
    this.bed.connect(this.bedLP).connect(this.master);
    this.muffle = c.createGain();
    this.muffle.gain.value = 0;
    this.muffle.connect(this.master);
    const len = c.sampleRate * 2;
    this.noise = c.createBuffer(1, len, c.sampleRate);
    const d = this.noise.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    if (c.state === "suspended") {
      void c.resume().catch(() => {});
      window.addEventListener("pointerdown", this.onGesture, true);
      window.addEventListener("keydown", this.onGesture, true);
    }
  }

  private src(loop: boolean): AudioBufferSourceNode {
    const s = this.ctx!.createBufferSource();
    s.buffer = this.noise;
    s.loop = loop;
    s.loopStart = Math.random();
    this.live.push(s);
    return s;
  }

  private osc(type: OscillatorType, f: number): OscillatorNode {
    const o = this.ctx!.createOscillator();
    o.type = type;
    o.frequency.value = f;
    this.live.push(o);
    return o;
  }

  // storm and rain bed, fades in
  startBed(): void {
    const c = this.ctx; if (!c) return;
    const rain = this.src(true);
    const hp = c.createBiquadFilter(); hp.type = "highpass"; hp.frequency.value = 1400;
    const rg = c.createGain(); rg.gain.value = 0.35;
    rain.connect(hp).connect(rg).connect(this.bed);
    rain.start();
    const wind = this.src(true);
    const lp = c.createBiquadFilter(); lp.type = "lowpass"; lp.frequency.value = 260;
    const wg = c.createGain(); wg.gain.value = 0.9;
    const lfo = this.osc("sine", 0.13); const lfoG = c.createGain(); lfoG.gain.value = 0.35;
    lfo.connect(lfoG).connect(wg.gain);
    lfo.start();
    wind.connect(lp).connect(wg).connect(this.bed);
    wind.start();
    this.bed.gain.setTargetAtTime(0.55, c.currentTime, 1.2);
  }

  // The wave building: a low roar that swells until the impact while the storm ducks under it.
  waveRoar(sec: number): void {
    const c = this.ctx; if (!c || this.roar) return;
    const t = c.currentTime;
    const s = this.src(true);
    const lp = c.createBiquadFilter(); lp.type = "lowpass"; lp.Q.value = 0.8;
    lp.frequency.setValueAtTime(150, t); lp.frequency.exponentialRampToValueAtTime(1200, t + sec);
    const g = c.createGain();
    g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.85, t + sec);
    s.connect(lp).connect(g).connect(this.master);
    s.start(t);
    this.roar = g;
    this.bed.gain.cancelScheduledValues(t);
    this.bed.gain.setTargetAtTime(0.28, t, sec / 3);
  }

  // Under the water: the roar stops dead, the storm is muffled and sinks away, bubbles, the low rumble takes over.
  submerge(): void {
    const c = this.ctx; if (!c) return;
    const t = c.currentTime;
    if (this.roar) { this.roar.gain.cancelScheduledValues(t); this.roar.gain.setTargetAtTime(0, t, 0.06); this.roar = null; }
    this.bedLP.frequency.cancelScheduledValues(t);
    this.bedLP.frequency.setValueAtTime(Math.max(300, this.bedLP.frequency.value), t);
    this.bedLP.frequency.exponentialRampToValueAtTime(220, t + 0.3);
    this.bed.gain.cancelScheduledValues(t);
    this.bed.gain.setTargetAtTime(0, t + 0.25, 0.7);
    this.startMuffle();
    for (let k = 0; k < 10; k++) this.bubble(t + 0.12 + Math.random() * 1.8);
  }

  private bubble(at: number): void {
    const c = this.ctx; if (!c) return;
    const f = 280 + Math.random() * 520;
    const o = this.osc("sine", f);
    o.frequency.setValueAtTime(f, at); o.frequency.exponentialRampToValueAtTime(f * 2.3, at + 0.09);
    const g = c.createGain();
    g.gain.setValueAtTime(0.0001, at); g.gain.linearRampToValueAtTime(0.045, at + 0.012); g.gain.exponentialRampToValueAtTime(0.0001, at + 0.12);
    o.connect(g).connect(this.muffle);
    o.start(at); o.stop(at + 0.15);
  }

  // Coming to on the shore: the rumble recedes and the rain opens up out of it.
  surface(): void {
    const c = this.ctx; if (!c) return;
    const t = c.currentTime;
    this.muffle.gain.cancelScheduledValues(t); this.muffle.gain.setTargetAtTime(0.1, t, 1.2);
    this.bedLP.frequency.cancelScheduledValues(t);
    this.bedLP.frequency.setValueAtTime(260, t); this.bedLP.frequency.exponentialRampToValueAtTime(6000, t + 3.5);
    this.bed.gain.cancelScheduledValues(t); this.bed.gain.setTargetAtTime(0.3, t, 1.1);
  }

  thunder(): void {
    const c = this.ctx; if (!c) return;
    const t = c.currentTime;
    const s = this.src(false);
    const lp = c.createBiquadFilter(); lp.type = "lowpass";
    lp.frequency.setValueAtTime(900, t); lp.frequency.exponentialRampToValueAtTime(70, t + 2.5);
    const g = c.createGain();
    g.gain.setValueAtTime(0.0001, t); g.gain.linearRampToValueAtTime(1, t + 0.05);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 3);
    s.connect(lp).connect(g).connect(this.master);
    s.start(t); s.stop(t + 3.2);
  }

  creak(): void {
    const c = this.ctx; if (!c) return;
    const t = c.currentTime;
    const o = this.osc("sawtooth", 70 + Math.random() * 40);
    o.frequency.linearRampToValueAtTime(o.frequency.value * (1.3 + Math.random() * 0.4), t + 0.9);
    const bp = c.createBiquadFilter(); bp.type = "bandpass"; bp.frequency.value = 380; bp.Q.value = 9;
    const g = c.createGain();
    g.gain.setValueAtTime(0.0001, t); g.gain.linearRampToValueAtTime(0.16, t + 0.25); g.gain.linearRampToValueAtTime(0.0001, t + 1);
    o.connect(bp).connect(g).connect(this.master);
    o.start(t); o.stop(t + 1.1);
  }

  // radio static under the coast guard line
  static_(sec: number): void {
    const c = this.ctx; if (!c) return;
    const t = c.currentTime;
    const s = this.src(true);
    const bp = c.createBiquadFilter(); bp.type = "bandpass"; bp.frequency.value = 2400; bp.Q.value = 0.7;
    const g = c.createGain();
    g.gain.setValueAtTime(0.0001, t); g.gain.linearRampToValueAtTime(0.22, t + 0.1);
    for (let k = 0; k < sec * 8; k++) g.gain.linearRampToValueAtTime(0.1 + Math.random() * 0.25, t + 0.1 + k / 8);
    g.gain.linearRampToValueAtTime(0.0001, t + sec);
    s.connect(bp).connect(g).connect(this.master);
    s.start(t); s.stop(t + sec + 0.1);
    const b = this.osc("sine", 1000);
    const bg = c.createGain();
    bg.gain.setValueAtTime(0.0001, t); bg.gain.linearRampToValueAtTime(0.07, t + 0.03); bg.gain.linearRampToValueAtTime(0.0001, t + 0.25);
    b.connect(bg).connect(this.master);
    b.start(t); b.stop(t + 0.3);
  }

  waveImpact(): void {
    const c = this.ctx; if (!c) return;
    const t = c.currentTime;
    const s = this.src(false);
    const lp = c.createBiquadFilter(); lp.type = "lowpass";
    lp.frequency.setValueAtTime(2500, t); lp.frequency.exponentialRampToValueAtTime(90, t + 1.6);
    const g = c.createGain();
    g.gain.setValueAtTime(1.1, t); g.gain.exponentialRampToValueAtTime(0.0001, t + 1.8);
    s.connect(lp).connect(g).connect(this.master);
    s.start(t); s.stop(t + 1.9);
    const o = this.osc("sine", 60);
    o.frequency.exponentialRampToValueAtTime(28, t + 1.2);
    const og = c.createGain();
    og.gain.setValueAtTime(0.9, t); og.gain.exponentialRampToValueAtTime(0.0001, t + 1.4);
    o.connect(og).connect(this.master);
    o.start(t); o.stop(t + 1.5);
  }

  // low muffled underwater rumble for the blinks
  startMuffle(): void {
    const c = this.ctx; if (!c || this.muffleOn) return;
    this.muffleOn = true;
    const s = this.src(true);
    const lp = c.createBiquadFilter(); lp.type = "lowpass"; lp.frequency.value = 130;
    s.connect(lp).connect(this.muffle);
    s.start();
    const o = this.osc("sine", 41);
    o.connect(this.muffle);
    o.start();
    this.muffle.gain.setTargetAtTime(0.5, c.currentTime, 0.5);
  }

  heartbeat(): void {
    const c = this.ctx; if (!c) return;
    for (const [dt, a] of [[0, 1], [0.3, 0.7]] as const) {
      const t = c.currentTime + dt;
      const o = this.osc("sine", 62);
      o.frequency.exponentialRampToValueAtTime(38, t + 0.14);
      const g = c.createGain();
      g.gain.setValueAtTime(0.0001, t); g.gain.linearRampToValueAtTime(0.9 * a, t + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.22);
      o.connect(g).connect(this.master);
      o.start(t); o.stop(t + 0.25);
    }
  }

  fadeOut(sec: number): void {
    const c = this.ctx; if (!c) return;
    this.master.gain.setTargetAtTime(0, c.currentTime, sec / 3);
  }

  close(): void {
    window.removeEventListener("pointerdown", this.onGesture, true);
    window.removeEventListener("keydown", this.onGesture, true);
    for (const n of this.live) { try { n.stop(); } catch { /* not started or already stopped */ } }
    this.live = [];
    const c = this.ctx; this.ctx = null;
    if (c) void c.close().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Cutscene

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, parent?: HTMLElement): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  e.className = cls;
  parent?.appendChild(e);
  return e;
};

// Storm strength per beat (1 = a heavy sea). The wave beat goes past it.
const STORM: Record<number, number> = { 1: 0.45, 2: 0.75, 3: 0.8, 4: 0.88, 5: 0.95, 6: 1.1, 7: 1.4, 8: 0 };
// Heartbeats while waking (seconds into beat 8). The blinks open on them.
const HEART = [1.0, 2.9, 5.1, 6.0];
// Waking on the shore, seconds into beat 8: three blinks, each wider, sharper and straighter, the last one stays open.
const WAKE = {
  lid: [[0, 0], [1.0, 0], [1.35, 0.28], [1.8, 0.24], [2.05, 0], [2.9, 0], [3.5, 0.55], [4.1, 0.5], [4.4, 0], [5.1, 0], [5.5, 0.42], [5.75, 0.36], [7.0, 1]],
  blur: [[0, 2.9], [2.0, 2.6], [3.0, 2.2], [4.4, 1.8], [5.1, 1.7], [8.4, 0]],
  tilt: [[0, -12], [2.0, -11], [2.9, -8], [4.4, -7], [5.1, -7], [8.6, 0]],
  zoom: [[0, 1.45], [2.9, 1.36], [5.1, 1.34], [9.6, 1.12]],
  bright: [[0, 0.25], [1.2, 0.32], [3.2, 0.5], [5.1, 0.55], [8.0, 0.95]],
  ghost: [[0, 0.035], [3.0, 0.025], [5.1, 0.02], [7.6, 0]],
  sat: [[0, 0.35], [5.1, 0.5], [8.0, 0.9]],
} as const;

export function playIntro(opts: IntroOptions): IntroHandle {
  const { root, onDone } = opts;
  // New helm still (game style). Without it the old helm frame and its lightning frame are used, as before.
  const finalHelm = find(frameFiles, "intro_helm_final.webp");
  // The waking-up shot is the game's own lighthouse render (the title plate), so the opening matches everything after it.
  const titleUrl = artUrl("title_bg");
  const shoreUrl = titleUrl ?? find(frameFiles, "intro_05_blink_3.png");
  const url = {
    helm: finalHelm ?? find(frameFiles, "intro_01_helm.png"),
    lightning: finalHelm ? null : find(frameFiles, "intro_02_lightning.png"),
    blockout: find(blockoutFiles, "render_blockout.png"),
  };
  const bg = (u: string | null): string => (u ? `url("${u}")` : "none");

  // DOM. The canvas is the WebGL version; the .view shots below are the fallback when WebGL is missing.
  const layer = el("div", "intro", root);
  const canvas = el("canvas", "glview", layer);
  const view = el("div", "view", layer);
  const helm = el("div", "pic", view);
  helm.style.backgroundImage = bg(url.helm ?? url.blockout);
  const lightning = el("div", "pic lightning", view);
  if (url.lightning) lightning.style.backgroundImage = bg(url.lightning);
  const shore = el("div", "pic shore", view);
  shore.style.backgroundImage = bg(shoreUrl);
  const water = el("div", "water", view); // black water edge that rises over the frame in beat 7
  const wake = el("div", "wake", layer); // cold rain tint over the waking shot
  const rain = el("div", "rain", layer);
  if (finalHelm) rain.style.display = "none"; // the new still already has rain on the glass
  const flash = el("div", "flash", layer);
  el("div", "vignette", layer);
  el("div", "grain", layer);
  const lidTop = el("div", "lid top", layer);
  const lidBot = el("div", "lid bot", layer);
  const sub = el("div", "sub", layer);
  const who = el("span", "who", sub);
  const typed = el("span", "typed", sub);
  const rest = el("span", "rest", sub);
  const hint = el("div", "hint", layer);
  hint.textContent = "space";
  const black = el("div", "black", layer);

  const gl = finalHelm ? IntroRenderer.create(canvas) : null;
  if (gl) layer.classList.add("gl");
  else canvas.remove();
  const calm = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

  void document.fonts?.load('25px "VT323"').catch(() => {});
  const synth = new Synth(!!opts.muted);

  // timers
  const all = new Set<number>();
  let beatTimers: number[] = [];
  const later = (fn: () => void, ms: number, beatScoped = true): number => {
    const id = window.setTimeout(() => { all.delete(id); fn(); }, ms);
    all.add(id);
    if (beatScoped) beatTimers.push(id);
    return id;
  };
  const clearBeat = (): void => { for (const id of beatTimers) { clearTimeout(id); all.delete(id); } beatTimers = []; };
  const anims: Animation[] = [];
  const animate = (e: HTMLElement, kf: Keyframe[], o: KeyframeAnimationOptions): Animation | null => {
    try { const a = e.animate(kf, o); anims.push(a); return a; } catch { return null; /* no WAAPI */ }
  };

  // state
  let index = -1;
  let finished = false;
  let destroyed = false;
  let typeTimer = 0;
  let pushAnim: Animation | null = null;

  // ---- WebGL: images, canvas size and the per-frame values ----
  const T0 = performance.now();
  const now = (): number => (performance.now() - T0) / 1000;
  const fx = blankFrame();
  const st = { I: 0.35, target: 0.35, kicks: [] as { t: number; a: number }[], flashT: -99, bolt: false, beatT: 0 };
  const kick = (a: number): void => { if (!calm) st.kicks.push({ t: now(), a }); };
  const load = (shot: 0 | 1, src: string | null): void => {
    if (!gl || !src) return;
    const img = new Image();
    img.src = src;
    img.decode().then(() => { if (!finished) gl.setImage(shot, img); }).catch(() => {});
  };
  load(0, finalHelm);
  later(() => load(1, shoreUrl), 1200, false); // after the opening fade, so building its blur levels never hitches the start
  // Canvas pixels: the stage's real size on screen, 960 to 1920 wide, lowered further if the GPU cannot keep up.
  let quality = 1;
  const fit = (): void => {
    if (!gl) return;
    const r = layer.getBoundingClientRect();
    const w = Math.round(Math.max(720, Math.min(1920, Math.max(960, r.width * (window.devicePixelRatio || 1))) * quality));
    gl.resize(w, Math.round((w * 9) / 16));
  };
  fit();
  window.addEventListener("resize", fit);

  // The helm: the boat rolls and pitches under you. The cabin moves with your head (a little), the sea and sky outside
  // move with the boat (a lot), the hits kick both. In beat 7 the boat heels over, the wave fills the glass, hits, and
  // everything goes murky and dark.
  const stormFrame = (t: number, dt: number, u: number, n: number): void => {
    st.I += (st.target - st.I) * (1 - Math.exp(-dt / 1.4));
    const I = st.I * (calm ? 0.35 : 1);
    st.kicks = st.kicks.filter((q) => t - q.t < 5);
    let k = 0;
    for (const q of st.kicks) { const a = t - q.t; if (a >= 0) k += q.a * Math.exp(-a * 1.5) * Math.sin(a * 6); }
    const boatRoll = I * (0.055 * Math.sin(0.52 * t + 0.6) + 0.022 * Math.sin(1.13 * t + 2.0) + 0.008 * Math.sin(2.4 * t)) + k;
    Object.assign(fx, {
      scene: 0, roll: boatRoll * 0.22 + I * 0.003 * Math.sin(3.3 * t + 1), zoom: 1.07 + Math.min(t, 40) * 0.0016,
      shiftX: I * 6 * Math.sin(0.33 * t + 0.4), shiftY: I * 8 * Math.sin(0.61 * t + 0.5) + k * 90,
      worldRoll: -boatRoll, worldX: I * 12 * Math.sin(0.29 * t + 2), worldY: I * (44 * Math.sin(0.41 * t + 1.1) + 16 * Math.sin(0.97 * t + 0.3)),
      fog: 0.55, rain: 0.8, rise: 0, wash: 0, sink: 0, blur: 0, bright: 1, sat: 1, dark: 0,
      lid: 1, lidGlow: 0, ghost: 0, beam: 0, streaks: 0,
    });
    const fl = flashCurve(t - st.flashT);
    fx.flash = fl;
    fx.bolt = st.bolt && t - st.flashT < 0.35 ? fl : 0;
    if (n === 7) {
      const heel = track(u, [[0, 0], [IMPACT_S, 0.3], [4.3, 0.75]]);
      fx.worldRoll -= heel;
      fx.roll += heel * 0.35;
      fx.worldY += track(u, [[0, 0], [IMPACT_S, -60]]);
      fx.rise = track(u, [[0, 0], [0.3, 0.03], [1.3, 0.35], [IMPACT_S - 0.05, 1]]); // the wave towers up, faster and faster
      fx.wash = track(u, [[IMPACT_S - 0.07, 0], [IMPACT_S + 0.05, 1], [IMPACT_S + 0.8, 0.7], [IMPACT_S + 1.5, 0.3]]);
      fx.sink = track(u, [[IMPACT_S, 0], [IMPACT_S + 0.55, 0.85], [IMPACT_S + 1.25, 1]]);
      fx.blur = track(u, [[0, 0], [IMPACT_S - 0.15, 0.35], [IMPACT_S + 0.15, 1.7], [IMPACT_S + 1.1, 2.8]]);
      fx.dark = track(u, [[IMPACT_S + 0.35, 0], [4.2, 1]]);
      fx.zoom *= track(u, [[IMPACT_S, 1], [4.3, 1.12]]);
    }
  };

  // The shore: eyelids, focus, double vision, the head straightening, the lighthouse light sweeping across.
  const wakeFrame = (u: number): void => {
    let pulse = 0;
    for (const h of HEART) for (const [d, a] of [[0, 1], [0.3, 0.7]]) { const x = u - h - d; if (x >= 0) pulse += a * Math.exp(-x * 6); }
    const zoom = track(u, WAKE.zoom) * (1 + 0.006 * pulse);
    const roll = (track(u, WAKE.tilt) * Math.PI) / 180 + (calm ? 0 : 0.01 * Math.sin(0.6 * u));
    const shiftX = calm ? 0 : 10 * Math.sin(0.4 * u), shiftY = calm ? 0 : 6 * Math.sin(0.5 * u + 1);
    Object.assign(fx, {
      scene: 1, roll, zoom, shiftX, shiftY, worldRoll: 0, worldX: 0, worldY: 0, fog: 0, rain: 0, flash: 0, bolt: 0,
      rise: 0, wash: 0, sink: 0, dark: 0, streaks: 1,
      lid: track(u, WAKE.lid), blur: track(u, WAKE.blur), bright: track(u, WAKE.bright), sat: track(u, WAKE.sat), ghost: track(u, WAKE.ghost),
      lidGlow: Math.min(1, 0.15 + 0.85 * pulse) * track(u, [[0, 0.2], [1.0, 0.8]]),
      beam: titleUrl ? Math.pow(0.5 + 0.5 * Math.cos((2 * Math.PI * (u - 7.6)) / 6.4), 12) : 0,
    });
    const size = gl?.size(1);
    if (size) {
      const v = SHOT[1];
      const sc = v.scale(size.w, size.h);
      const dx = ((LANTERN.x - v.cx) * size.w - shiftX) * (zoom / sc), dy = ((LANTERN.y - v.cy) * size.h - shiftY) * (zoom / sc);
      const c = Math.cos(roll), s = Math.sin(roll);
      fx.lanternX = c * dx + s * dy;
      fx.lanternY = -s * dx + c * dy;
    }
  };

  let raf = 0;
  let lastT = 0;
  let lastFrame = 0;
  let slow = 0;
  const frame = (ts: number): void => {
    raf = requestAnimationFrame(frame);
    // Frames slower than about 40 fps for a while: draw fewer pixels (down to 0.6 of the size), keep the motion smooth.
    if (lastFrame && ts - lastFrame < 200) slow = ts - lastFrame > 25 ? slow + 1 : Math.max(0, slow - 1);
    lastFrame = ts;
    if (slow > 24 && quality > 0.6) { quality *= 0.8; slow = 0; fit(); }
    draw();
  };
  const draw = (): void => {
    if (!gl || finished) return;
    const t = now();
    const dt = Math.min(0.1, Math.max(0, t - lastT));
    lastT = t;
    const n = BEATS[Math.max(0, Math.min(index, BEATS.length - 1))].n;
    fx.time = t;
    if (n < 8) stormFrame(t, dt, t - st.beatT, n);
    else wakeFrame(t - st.beatT);
    gl.render(fx);
  };

  // ---- DOM fallback helpers ----
  const show = (...which: HTMLElement[]): void => {
    for (const p of [helm, shore]) p.classList.toggle("on", which.includes(p));
  };
  const lids = (open: boolean): void => { lidTop.classList.toggle("open", open); lidBot.classList.toggle("open", open); };

  // lightning: a flash with a second flicker and a soft tail, sometimes a bolt in the sky; thunder after a delay
  const strike = (flashOnly = false): void => {
    if (gl) {
      st.flashT = now();
      st.bolt = Math.random() < 0.7;
      fx.boltX = 250 + Math.random() * 1350;
      fx.boltSeed = Math.random() * 100;
    } else {
      const seq = [0, 1, 0.15, 0.85, 0];
      animate(flash, seq.map((o) => ({ opacity: o * 0.6 })), { duration: 380, easing: "steps(5, end)" });
      if (url.lightning) animate(lightning, seq.map((o) => ({ opacity: o })), { duration: 380, easing: "steps(5, end)" });
      else if (!flashOnly) animate(helm, seq.map((o) => ({ filter: `brightness(${1 + o * 1.6})` })), { duration: 380, easing: "steps(5, end)" });
    }
    later(() => synth.thunder(), 350 + Math.random() * 900, false);
  };

  let stormOn = false;
  const lightningLoop = (): void => {
    if (!stormOn) return;
    later(() => { if (stormOn) { strike(); lightningLoop(); } }, 4500 + Math.random() * 4000, false);
  };
  const creakLoop = (): void => {
    if (!stormOn) return;
    later(() => { if (stormOn) { synth.creak(); creakLoop(); } }, 2500 + Math.random() * 3500, false);
  };

  const typeLine = (b: Beat): void => {
    clearInterval(typeTimer);
    typed.textContent = "";
    rest.textContent = "";
    who.textContent = "";
    if (!b.line) { sub.className = "sub"; return; }
    sub.className = "sub on" + (b.speaker === "COAST GUARD" ? " radio" : "");
    who.textContent = b.speaker!;
    rest.textContent = b.line; // the untyped rest stays in the layout (hidden) so wrapping never reflows
    const t0 = performance.now();
    typeTimer = window.setInterval(() => {
      const t = typedText(b.line!, performance.now() - t0);
      typed.textContent = t;
      rest.textContent = b.line!.slice(t.length);
      if (t.length >= b.line!.length) clearInterval(typeTimer);
    }, 30);
  };

  const enter = (i: number): void => {
    clearBeat();
    clearInterval(typeTimer);
    index = i;
    if (i >= BEATS.length) { finish(); return; }
    const b = BEATS[i];
    const dur = readingMs(b);
    st.beatT = now();
    st.target = STORM[b.n] ?? 1;
    typeLine(b);
    later(() => enter(i + 1), dur);

    switch (b.n) {
      case 1:
        if (!gl) {
          show(helm);
          lids(true);
          pushAnim = animate(helm, [{ transform: "scale(1) translate(0,0)" }, { transform: "scale(1.09) translate(-8px,-5px)" }], { duration: 46000, fill: "forwards", easing: "linear" });
        }
        synth.startBed();
        stormOn = true;
        creakLoop();
        later(() => strike(), 2600);
        later(() => { stormOn && lightningLoop(); }, 3000);
        break;
      case 2:
        if (!gl) view.classList.add("sway");
        synth.creak();
        kick(0.035); // the hull cracks
        break;
      case 4:
        synth.static_(dur / 1000 * 0.8);
        break;
      case 6:
        // the wave is coming: lightning shows it, then its roar swells until it hits in beat 7
        later(() => { strike(); kick(0.03); }, 900);
        later(() => synth.waveRoar((dur - 900) / 1000 + IMPACT_S), 900);
        break;
      case 7: {
        stormOn = false;
        synth.waveRoar(IMPACT_S); // no-op if it is already swelling
        later(() => strike(true), 1000);
        later(() => { synth.waveImpact(); synth.submerge(); kick(0.09); }, IMPACT_S * 1000);
        if (!gl) {
          // Fallback: the helm still tilts, darkens and blurs while the black water rises and covers it on the impact.
          view.classList.remove("sway");
          show(helm);
          const from = getComputedStyle(helm).transform;
          pushAnim?.cancel();
          animate(helm, [
            { transform: from && from !== "none" ? from : "none", filter: "brightness(1) blur(0px)" },
            { transform: "rotate(-24deg) scale(1.5)", filter: "brightness(0.25) blur(7px)" },
          ], { duration: 2400, fill: "forwards", easing: "cubic-bezier(0.3, 0, 0.8, 0.8)" });
          animate(water, [{ transform: "translateY(105%)" }, { transform: "translateY(-12%)" }], { duration: 1850, delay: 500, fill: "both", easing: "cubic-bezier(0.35, 0, 0.85, 0.75)" });
          later(() => { show(); view.style.visibility = "hidden"; }, IMPACT_S * 1000 + 100); // already hidden by the water
        }
        break;
      }
      case 8: {
        // Waking on the shore: muffled rumble in the dark, heartbeats, three blinks onto the lighthouse, the rain opens
        // up out of the rumble, then it all sinks to black and the watch room desk fades up out of that black.
        synth.startMuffle();
        for (const h of HEART) later(() => synth.heartbeat(), h * 1000);
        later(() => synth.surface(), 5100);
        later(() => synth.fadeOut(1.5), dur - 2000);
        later(() => animate(black, [{ opacity: 0 }, { opacity: 1 }], { duration: 1400, fill: "forwards", easing: "ease-in" }), dur - 1600);
        if (!gl) {
          view.style.visibility = "visible";
          view.style.animation = "none";
          water.style.display = "none";
          for (const a of anims) { try { a.cancel(); } catch { /* done */ } }
          anims.length = 0;
          lids(false);
          show(shore);
          wake.classList.add("on");
          const looks = [
            { blur: 18, light: 0.3, tilt: -11, scale: 1.45 },
            { blur: 9, light: 0.55, tilt: -7, scale: 1.34 },
          ];
          const setLook = (l: { blur: number; light: number; tilt: number; scale: number }): void => {
            shore.style.filter = `blur(${l.blur}px) brightness(${l.light})`;
            shore.style.transform = `rotate(${l.tilt}deg) scale(${l.scale})`;
          };
          setLook(looks[0]);
          const blink = (t: number, openMs: number, look: (typeof looks)[number]): void => {
            later(() => { setLook(look); lids(true); }, t);
            later(() => lids(false), t + openMs);
          };
          blink(1000, 800, looks[0]);
          blink(2900, 1200, looks[1]);
          later(() => {
            // the last look: the eyes stay open and the world comes into focus
            animate(shore, [
              { filter: "blur(9px) brightness(0.55)", transform: "rotate(-7deg) scale(1.34)" },
              { filter: "blur(0px) brightness(0.95)", transform: "rotate(0deg) scale(1.1)" },
            ], { duration: 3600, fill: "forwards", easing: "cubic-bezier(0.25, 0.1, 0.25, 1)" });
            lids(true);
          }, 5100);
        }
        break;
      }
    }
    if (!gl) rain.classList.toggle("off", b.n === 7);
  };

  const advance = (): void => { if (!finished && index < BEATS.length) enter(index + 1); };

  const teardown = (): void => {
    clearBeat();
    for (const id of all) clearTimeout(id);
    all.clear();
    clearInterval(typeTimer);
    clearTimeout(hintTimer);
    clearTimeout(hintTimer2);
    cancelAnimationFrame(raf);
    stormOn = false;
    for (const a of anims) { try { a.cancel(); } catch { /* done */ } }
    window.removeEventListener("keydown", onKey, true);
    window.removeEventListener("resize", fit);
    layer.removeEventListener("pointerdown", onClick);
    synth.close();
    gl?.destroy();
    layer.remove();
  };

  const finish = (): void => {
    if (finished) return;
    finished = true;
    teardown();
    onDone();
  };

  const swallowKeyup = (e: KeyboardEvent): void => {
    if (e.code === "Space" || e.code === "Escape") { e.preventDefault(); e.stopPropagation(); }
  };

  const onKey = (e: KeyboardEvent): void => {
    const skipKey = e.code === "Space" || e.code === "Escape";
    if (!skipKey && e.code !== "Enter") return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    if (e.repeat) return;
    if (skipKey) {
      // eat the matching keyup too, so the game never sees the half of the keypress that skipped
      window.addEventListener("keyup", swallowKeyup, true);
      setTimeout(() => window.removeEventListener("keyup", swallowKeyup, true), 600);
      finish();
    } else advance();
  };
  const onClick = (e: Event): void => { e.stopPropagation(); void synth.ctx?.resume(); advance(); };

  window.addEventListener("keydown", onKey, true);
  layer.addEventListener("pointerdown", onClick);
  const hintTimer = window.setTimeout(() => hint.classList.add("on"), 2000);
  const hintTimer2 = window.setTimeout(() => hint.classList.remove("on"), 6500);

  // Fade up out of black so the cut from the title is not a cut.
  animate(black, [{ opacity: 1 }, { opacity: 0 }], { duration: 1500, easing: "ease-out" });
  enter(0);
  raf = requestAnimationFrame(frame);
  // Dev only, to tune a shot without replaying it: introSeek(beat, secondsIntoBeat) jumps there; introShot(beat, seconds)
  // jumps, draws one frame now (also in a background tab, where animation frames stop) and returns it as a JPEG data URL.
  if (import.meta.env.DEV) {
    const seek = (n: number, u = 0): void => { enter(BEATS.findIndex((b) => b.n === n)); st.beatT = now() - u; };
    Object.assign(window, {
      introSeek: seek,
      introShot: (n: number, u = 0, flashAgo?: number): string => {
        seek(n, u);
        if (flashAgo !== undefined) { st.flashT = now() - flashAgo; st.bolt = true; }
        draw();
        return canvas.toDataURL("image/jpeg", 0.88);
      },
    });
  }

  return {
    skip: () => finish(),
    destroy: () => { if (destroyed) return; destroyed = true; if (!finished) { finished = true; teardown(); } },
  };
}
