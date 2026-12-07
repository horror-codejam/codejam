// WebGL renderer for the opening cutscene (scene 1). One full-screen quad, one fragment shader, two shots:
//   0 = the helm in the storm: the cabin and the sea outside move separately (the sea rolls, the cabin barely does),
//       rain runs down the glass and refracts the view, clouds drift, lightning lights the sky, the wave rises,
//       hits the glass and the boat goes under (murk, bubbles, tunnel to black).
//   1 = waking on the shore: soft curved eyelids, focus pull, double vision, the lighthouse light sweeping over you.
// Every value is driven per frame by intro.ts through IntroFrame. Images are uploaded as a 4-level blur pyramid made
// by canvas downscaling, so focus, fog and murk cost a couple of texture reads.
// Pixel geometry of the helm still (window frame, bow, mullion, posts, the dome) is in 1920 x 960 image px.

export interface IntroFrame {
  scene: 0 | 1;
  time: number; // seconds, drives noise and rain
  roll: number; // camera roll (rad)
  zoom: number;
  shiftX: number; shiftY: number; // camera offset (image px)
  worldRoll: number; worldX: number; worldY: number; // sea and sky relative to the cabin (rad, image px)
  fog: number; // wet-glass blur of the view outside, 0..1
  rain: number; // drops on the glass, 0..1
  flash: number; // lightning, 0..1
  bolt: number; boltX: number; boltSeed: number; // visible bolt strength, its x (image px), its shape
  rise: number; // the wave wall, 0..1
  wash: number; // water slamming the glass, 0..1
  sink: number; // underwater, 0..1
  blur: number; // 0..3
  bright: number; sat: number;
  dark: number; // tunnel to black, 0..1
  lid: number; // eye aperture, 0 closed, 1 open (scene 1)
  lidGlow: number; // light through closed eyelids, 0..1
  ghost: number; // double vision offset, fraction of the screen width
  beam: number; // lighthouse flare, 0..1
  lanternX: number; lanternY: number; // lantern on screen (px from the center)
  streaks: number; // falling rain (scene 1), 0..1
}

export function blankFrame(): IntroFrame {
  return {
    scene: 0, time: 0, roll: 0, zoom: 1, shiftX: 0, shiftY: 0, worldRoll: 0, worldX: 0, worldY: 0,
    fog: 0, rain: 0, flash: 0, bolt: 0, boltX: 900, boltSeed: 0, rise: 0, wash: 0, sink: 0,
    blur: 0, bright: 1, sat: 1, dark: 0, lid: 1, lidGlow: 0, ghost: 0, beam: 0, lanternX: 0, lanternY: 0, streaks: 0,
  };
}

// View framing per shot: center (fraction of the image) and image px per screen px at zoom 1.
// Shot 1 matches the old CSS crop of the title render (2016 px wide, lighthouse right of center).
export const SHOT: readonly { cx: number; cy: number; scale: (w: number, h: number) => number }[] = [
  { cx: 0.5, cy: 0.5, scale: (w, h) => Math.max(w / 1280, h / 720) },
  { cx: 0.683, cy: 0.34, scale: (w) => w / 2016 },
];
// The lantern of the title render, as a fraction of the image.
export const LANTERN = { x: 0.719, y: 0.146 };

const VERT = "attribute vec2 a; void main() { gl_Position = vec4(a, 0.0, 1.0); }";

const FRAG = `
precision highp float;
uniform vec2 uRes;
uniform sampler2D uT0; uniform sampler2D uT1; uniform sampler2D uT2; uniform sampler2D uT3;
uniform vec2 uImg;
uniform float uScene, uTime, uReady;
uniform vec2 uCenter, uShift;
uniform float uScale, uZoom, uRoll;
uniform vec3 uWorld;
uniform float uFog, uRain;
uniform vec4 uFlash;
uniform float uRise, uWash, uSink;
uniform float uBlur, uBright, uSat, uDark;
uniform float uLid, uLidGlow, uGhost, uBeam, uStreaks;
uniform vec2 uLantern;

float h12(vec2 p) { p = fract(p * vec2(233.34, 851.73)); p += dot(p, p + 23.45); return fract(p.x * p.y); }
float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(h12(i), h12(i + vec2(1.0, 0.0)), f.x), mix(h12(i + vec2(0.0, 1.0)), h12(i + vec2(1.0, 1.0)), f.x), f.y);
}
float fbm(vec2 p) {
  float a = 0.5, s = 0.0;
  for (int i = 0; i < 4; i++) { s += a * vnoise(p); p = p * 2.03 + 17.1; a *= 0.5; }
  return s;
}

// Image sample at image px p with blur b (0 sharp .. 3 very soft), blending the pyramid levels.
vec3 lvl(vec2 p, float b) {
  vec2 uv = p / uImg;
  if (b <= 0.01) return texture2D(uT0, uv).rgb;
  if (b < 1.0) return mix(texture2D(uT0, uv).rgb, texture2D(uT1, uv).rgb, b);
  if (b < 2.0) return mix(texture2D(uT1, uv).rgb, texture2D(uT2, uv).rgb, b - 1.0);
  return mix(texture2D(uT2, uv).rgb, texture2D(uT3, uv).rgb, min(b - 2.0, 1.0));
}

vec2 rot(vec2 v, float a) { float c = cos(a), s = sin(a); return vec2(c * v.x - s * v.y, s * v.x + c * v.y); }
vec2 toImg(vec2 s) { return uCenter + uShift + rot(s, uRoll) * (uScale / uZoom); }

// --- helm still geometry (1920 x 960 px) ---
float bottomEdge(float x) {
  float b = mix(700.0, 552.0, smoothstep(1355.0, 1395.0, x)); // sill, then the dashboard
  // the foredeck and its rail seen through the glass move with the boat: a vertical edge at x 450, a peak at x 815
  float bow = x < 815.0 ? mix(628.0, 472.0, (x - 450.0) / 365.0) : mix(472.0, 585.0, (x - 815.0) / 585.0);
  bow += (1.0 - smoothstep(446.0, 452.0, x)) * 300.0;
  if (x < 1400.0) b = min(b, bow);
  return b;
}
float leftEdge(float y) { return 38.0 + 58.0 * clamp(y / 700.0, 0.0, 1.0); }
float topEdge(float x) { return 8.0 + 0.018 * x; }
vec2 postEdges(float y) { float t = clamp((y - 30.0) / 530.0, 0.0, 1.0); return vec2(mix(1738.0, 1712.0, t), mix(1872.0, 1792.0, t)); }
const vec2 DOME = vec2(298.0, 716.0);

float worldMask(vec2 p) {
  float m = smoothstep(-3.0, 3.0, p.x - leftEdge(p.y));
  m *= smoothstep(-3.0, 3.0, p.y - topEdge(p.x));
  m *= smoothstep(-3.0, 3.0, bottomEdge(p.x) - p.y);
  m *= smoothstep(-2.0, 2.0, abs(p.x - 812.0) - 24.0);
  vec2 pe = postEdges(p.y);
  m *= 1.0 - smoothstep(-3.0, 3.0, p.x - pe.x) * smoothstep(-3.0, 3.0, pe.y - p.x);
  m *= smoothstep(-3.0, 3.0, length(p - DOME) - 100.0);
  return m;
}

// The sea and sky never sample the cabin: points that land on the frame, bow, posts or dome are mirrored back out.
vec2 cleanWorld(vec2 q) {
  float l = leftEdge(q.y) + 4.0;
  if (q.x < l) q.x = 2.0 * l - q.x;
  float t = topEdge(q.x) + 4.0;
  if (q.y < t) q.y = 2.0 * t - q.y;
  float b = bottomEdge(q.x) - 6.0;
  if (q.y > b) q.y = max(2.0 * b - q.y, 345.0);
  float dm = q.x - 812.0;
  if (abs(dm) < 30.0) q.x = 812.0 + sign(dm + 0.001) * (60.0 - abs(dm));
  vec2 pe = postEdges(q.y) + vec2(-5.0, 5.0);
  if (q.x > pe.x && q.x < pe.y) q.x = q.x < 0.5 * (pe.x + pe.y) ? 2.0 * pe.x - q.x : 2.0 * pe.y - q.x;
  vec2 dc = q - DOME; float dl = length(dc);
  if (dl < 106.0) q = DOME + dc / max(dl, 1.0) * (212.0 - dl);
  return clamp(q, vec2(2.0), uImg - 2.0);
}

vec2 toWorld(vec2 p) { vec2 pivot = vec2(960.0, 480.0); return pivot + rot(p - pivot, uWorld.x) - uWorld.yz; }

// --- rain on the glass (cabin px). xy: refraction offset in px, z: how clear the glass is there (drops and trails) ---
vec3 beads(vec2 p, float cell, float seed, float t) {
  vec2 g = p / cell;
  vec2 id = floor(g);
  vec2 f = fract(g) - 0.5;
  float h = h12(id + seed), h2 = h12(id + seed + 3.7), h3 = h12(id + seed + 9.1);
  if (h3 > uRain) return vec3(0.0);
  vec2 c = (vec2(h, h2) - 0.5) * 0.45;
  float life = fract(t * (0.03 + 0.07 * h2) + h);
  float r = mix(0.1, 0.3, h * h) * smoothstep(0.0, 0.05, life) * smoothstep(1.0, 0.8, life);
  vec2 d = f - c;
  float k = 1.0 - dot(d, d) / (r * r + 1e-4);
  if (k <= 0.0) return vec3(0.0);
  float m = smoothstep(0.0, 0.35, k);
  return vec3(-d * cell * 1.8 * m, m);
}

vec3 runs(vec2 p, float cw, float seed, float t) {
  float col = floor(p.x / cw);
  float h = h12(vec2(col, seed)), h2 = h12(vec2(col, seed + 5.3)), h3 = h12(vec2(col, seed + 11.7));
  if (h3 > uRain * 0.95) return vec3(0.0);
  float period = 900.0 + 1100.0 * h2;
  float v = 45.0 + 90.0 * h;
  float w = 1.5 + 2.5 * h2;
  float y = v * (t + 0.9 / w * sin(w * t + h * 6.283)) + h * period; // stop and go, never backwards
  float yd = mod(y, period) - 120.0;
  float x0 = (col + 0.5 + (h2 - 0.5) * 0.3) * cw;
  float R = cw * (0.15 + 0.1 * h);
  float xd = x0 + sin(yd * 0.045 + h * 20.0) * cw * 0.08;
  vec2 d = vec2(p.x - xd, (p.y - yd) * 0.85);
  vec3 o = vec3(0.0);
  float k = 1.0 - dot(d, d) / (R * R);
  if (k > 0.0) { float m = smoothstep(0.0, 0.3, k); o = vec3(-d * 1.6 * m, m); }
  float above = yd - p.y;
  if (above > 0.0 && above < 300.0) {
    float fade = 1.0 - above / 300.0;
    float dx = p.x - (x0 + sin(p.y * 0.045 + h * 20.0) * cw * 0.08);
    float tw = R * 0.5 * fade;
    o.z = max(o.z, smoothstep(tw, tw * 0.2, abs(dx)) * 0.7 * fade);
    float bs = R * 1.4;
    float bh = h12(vec2(col, floor(p.y / bs) + seed));
    if (bh > 0.45) {
      vec2 bd = vec2(dx, (fract(p.y / bs) - 0.5) * bs);
      float br = R * 0.32 * fade * (0.6 + 0.4 * bh);
      float bk = 1.0 - dot(bd, bd) / (br * br + 1e-3);
      if (bk > 0.0) { float bm = smoothstep(0.0, 0.4, bk); o.xy += -bd * 1.5 * bm; o.z = max(o.z, bm); }
    }
  }
  return o;
}

vec3 glass(vec2 p, float t) {
  vec3 a = beads(p, 26.0, 1.0, t);
  vec3 b = beads(p + 13.0, 14.0, 7.0, t);
  vec3 c = runs(p, 62.0, 3.0, t);
  vec3 d = runs(p + vec2(31.0, 0.0), 96.0, 8.0, t * 0.8);
  return vec3(a.xy + b.xy + c.xy + d.xy, max(max(a.z, b.z), max(c.z, d.z)));
}

float bubbles(vec2 s, float t) {
  float acc = 0.0;
  for (int i = 0; i < 2; i++) {
    float fi = float(i);
    float cw = 70.0 + fi * 55.0;
    float col = floor((s.x + 640.0) / cw);
    float h = h12(vec2(col, fi * 13.1)), h2 = h12(vec2(col, fi * 13.1 + 4.2));
    if (h2 < 0.35) continue;
    float yb = 420.0 - mod(t * (150.0 + 170.0 * h) + h * 900.0, 1000.0);
    float xb = (col + 0.5) * cw - 640.0 + sin(t * 3.0 + h * 10.0) * cw * 0.18;
    float r = 3.0 + 9.0 * h2 * h2 + fi * 3.0;
    float d = length(s - vec2(xb, yb));
    float ring = smoothstep(r, r - 1.5, d) - 0.75 * smoothstep(r - 1.5, r - 3.5, d);
    float spec = smoothstep(r * 0.35, 0.0, length(s - vec2(xb - r * 0.35, yb - r * 0.35)));
    acc += (ring * 0.35 + spec * 0.5) * (0.6 + 0.4 * h);
  }
  return acc;
}

float streaks(vec2 s, float t) {
  float acc = 0.0;
  for (int i = 0; i < 3; i++) {
    float fi = float(i);
    vec2 q = s * (1.0 + fi * 0.6);
    q.x += q.y * 0.16;
    q.y -= t * (950.0 + fi * 250.0);
    vec2 cell = vec2(15.0, 95.0);
    vec2 id = floor(q / cell);
    vec2 f = fract(q / cell);
    float h = h12(id + fi * 7.0);
    if (h > 0.22) continue;
    float line = smoothstep(0.1, 0.0, abs(f.x - 0.5 + (h - 0.11) * 2.0)) * smoothstep(0.0, 0.3, f.y) * smoothstep(1.0, 0.55, f.y);
    acc += line * (0.55 - fi * 0.13);
  }
  return acc;
}

vec3 storm(vec2 s) {
  if (uSink > 0.0) s += vec2(sin(s.y * 0.018 + uTime * 2.1) * 9.0, cos(s.x * 0.014 + uTime * 1.7) * 7.0) * uSink;
  vec2 p = toImg(s);
  vec3 col = lvl(p, uBlur);
  col *= 1.0 + uFlash.x * 0.45 * vec3(0.72, 0.84, 1.0); // the cabin catches the flash
  float wm = worldMask(p);
  if (wm > 0.0) {
    vec3 g = glass(p, uTime);
    // Water slamming the glass: sheets streaming down, bending the view, foam in streaks.
    float sheet = 0.0, foam = 0.0;
    if (uWash > 0.0) {
      sheet = fbm(p * vec2(0.011, 0.0022) + vec2(uTime * 0.2, -uTime * 1.9));
      float n2 = fbm(p * 0.009 + vec2(3.0, -uTime * 2.8));
      g.xy += (vec2(sheet, n2) - 0.5) * 160.0 * uWash;
      g.z = max(g.z, uWash);
      foam = smoothstep(0.5, 0.86, sheet + 0.25 * (n2 - 0.5)) * uWash;
    }
    vec2 q = toWorld(p + g.xy);
    vec3 w = lvl(cleanWorld(q), uBlur + uFog * (1.0 - g.z) * 1.3);
    float sky = smoothstep(355.0, 295.0, q.y);
    float n = fbm(q * 0.0035 + vec2(uTime * 0.025, uTime * 0.004));
    w += sky * (n - 0.45) * 0.07;
    float fl = uFlash.x;
    w += fl * (sky * (0.16 + 0.75 * n) + (1.0 - sky) * 0.07) * vec3(0.72, 0.84, 1.0);
    if (uFlash.w > 0.0) {
      float bx = uFlash.y + 80.0 * (fbm(vec2(q.y * 0.011, uFlash.z)) - 0.5) + 24.0 * (vnoise(vec2(q.y * 0.09, uFlash.z * 3.1)) - 0.5);
      float dist = abs(q.x - bx);
      float br = bx + 30.0 + (q.y - 140.0) * 0.55 + 30.0 * (fbm(vec2(q.y * 0.02, uFlash.z + 5.0)) - 0.5);
      float db = abs(q.x - br) + step(q.y, 140.0) * 1e4 + step(260.0, q.y) * 1e4;
      float bolt = (exp(-dist / 2.2) + 0.35 * exp(-dist / 28.0) + 0.5 * exp(-db / 1.8)) * smoothstep(345.0, 300.0, q.y);
      w += bolt * uFlash.w * vec3(0.85, 0.9, 1.0);
    }
    if (uRise > 0.0) {
      float crest = mix(400.0, -40.0, uRise) + 30.0 * sin(q.x * 0.005 + uTime * 1.1) + 14.0 * sin(q.x * 0.013 - uTime * 1.9)
        + 46.0 * (fbm(vec2(q.x * 0.004, uTime * 0.4)) - 0.5);
      float body = smoothstep(crest - 4.0, crest + 14.0, q.y);
      float wn = fbm(q * vec2(0.006, 0.02) + vec2(0.0, uTime * 0.6));
      float below = max(q.y - crest, 0.0);
      vec3 wc = vec3(0.012, 0.03, 0.034) * (0.6 + 0.8 * wn);
      wc += vec3(0.02, 0.06, 0.062) * exp(-below / 90.0) * (0.6 + 0.6 * wn); // the lip is thin enough to glow
      wc += vec3(0.02, 0.032, 0.035) * smoothstep(0.45, 0.8, fbm(vec2(q.x * 0.03, q.y * 0.004 - uTime * 0.5))); // spray running down the face
      wc *= 0.75 + 0.5 * smoothstep(crest + 700.0, crest, q.y); // darker toward the trough
      float foam = exp(-below / 30.0) * smoothstep(0.35, 0.75, wn) * body;
      wc += foam * vec3(0.12, 0.15, 0.16);
      wc += uFlash.x * (0.1 + 0.5 * foam + 0.2 * exp(-below / 120.0)) * vec3(0.6, 0.75, 0.85);
      w = mix(w, wc, body * smoothstep(0.0, 0.08, uRise));
    }
    w *= 1.0 + 0.28 * g.z;
    if (uWash > 0.0) {
      vec3 under = mix(w * vec3(0.55, 0.75, 0.8), vec3(0.03, 0.07, 0.08), 0.55);
      w = mix(w, under + foam * vec3(0.3, 0.35, 0.37) + uFlash.x * 0.15 * vec3(0.6, 0.75, 0.85), uWash);
    }
    col = mix(col, w, wm);
  }
  if (uSink > 0.0) {
    col = mix(col, vec3(0.008, 0.04, 0.05) + col * vec3(0.15, 0.45, 0.5), uSink);
    float shafts = (0.5 + 0.5 * sin(s.x * 0.012 + uTime * 0.7 + sin(s.y * 0.01 + uTime))) * smoothstep(360.0, -360.0, s.y);
    col += uSink * (1.0 - uDark) * (shafts * vec3(0.03, 0.09, 0.09) + bubbles(s, uTime) * vec3(0.35, 0.5, 0.5));
  }
  return col;
}

vec3 shore(vec2 s) {
  vec2 p = toImg(s);
  vec3 col = lvl(p, uBlur);
  if (uGhost > 0.0) col = mix(col, lvl(p + vec2(uGhost * 1280.0, uGhost * 220.0) * uScale, uBlur), 0.42);
  col += streaks(s, uTime) * uStreaks * vec3(0.55, 0.62, 0.7) * 0.2;
  vec2 dl = s - uLantern;
  float spread = 1.0 + uBlur * 0.8;
  float d = length(dl);
  float fl = exp(-d / (40.0 * spread)) * 1.0 + exp(-d / (220.0 * spread)) * 0.3 + exp(-abs(dl.y) / (4.0 * spread)) * exp(-abs(dl.x) / 380.0) * 0.35;
  col += uBeam * (fl + 0.035) * vec3(1.0, 0.86, 0.62);
  return col;
}

float lidMask(vec2 s, float a) {
  if (a >= 0.999) return 1.0;
  vec2 n = vec2(s.x, -s.y) / 360.0;
  float A = 0.95 * a + 1.95 * a * a * a * a;
  float xx = n.x / 1.9;
  float f = 0.04 + 0.12 * abs(xx) + 0.06 * (1.0 - a);
  float top = A * (1.0 - 0.55 * xx * xx) - f;
  float bot = -A * 0.85 * (1.0 - 0.45 * xx * xx) + f;
  return smoothstep(top + f, top - f, n.y) * smoothstep(bot - f, bot + f, n.y);
}

void main() {
  vec2 s = vec2((gl_FragCoord.x / uRes.x - 0.5) * 1280.0, (0.5 - gl_FragCoord.y / uRes.y) * 720.0);
  if (uReady < 0.5) { gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0); return; }
  vec3 col = uScene < 0.5 ? storm(s) : shore(s);
  float l = dot(col, vec3(0.299, 0.587, 0.114));
  col = mix(vec3(l), col, uSat) * uBright;
  float rr = length(s / vec2(640.0, 360.0));
  col *= 1.0 - 0.42 * smoothstep(0.55, 1.4, rr);
  col += (h12(gl_FragCoord.xy + fract(uTime * 7.31) * 517.0) - 0.5) * 0.035;
  if (uScene > 0.5) {
    float m = lidMask(s, uLid);
    col = mix(vec3(0.07, 0.016, 0.01) * uLidGlow, col * (0.5 + 0.5 * m), m);
  }
  float edge = mix(2.2, -0.2, uDark);
  col *= (1.0 - smoothstep(edge - 0.6, edge, rr)) * (1.0 - uDark * uDark);
  gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
`;

type Uniform = number | readonly number[];

export class IntroRenderer {
  private readonly prog: WebGLProgram;
  private readonly loc = new Map<string, WebGLUniformLocation | null>();
  private readonly shots: { tex: WebGLTexture[]; w: number; h: number }[] = [];
  private lost = false;

  // null when WebGL or the shader is unavailable: the caller keeps the DOM version.
  static create(canvas: HTMLCanvasElement): IntroRenderer | null {
    try {
      const gl = canvas.getContext("webgl", { alpha: false, antialias: false, depth: false, stencil: false, powerPreference: "high-performance" });
      return gl ? new IntroRenderer(canvas, gl) : null;
    } catch {
      return null;
    }
  }

  private constructor(private readonly canvas: HTMLCanvasElement, private readonly gl: WebGLRenderingContext) {
    const sh = (type: number, src: string): WebGLShader => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? "shader");
      return s;
    };
    const p = gl.createProgram()!;
    gl.attachShader(p, sh(gl.VERTEX_SHADER, VERT));
    gl.attachShader(p, sh(gl.FRAGMENT_SHADER, FRAG));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) ?? "link");
    this.prog = p;
    gl.useProgram(p);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const a = gl.getAttribLocation(p, "a");
    gl.enableVertexAttribArray(a);
    gl.vertexAttribPointer(a, 2, gl.FLOAT, false, 0, 0);
    ["uT0", "uT1", "uT2", "uT3"].forEach((n, i) => gl.uniform1i(gl.getUniformLocation(p, n), i));
    canvas.addEventListener("webglcontextlost", (e) => { e.preventDefault(); this.lost = true; });
  }

  // Upload one shot's image as a blur pyramid: sharp, about 3 px, 12 px and 40 px soft.
  setImage(shot: 0 | 1, img: HTMLImageElement): void {
    const gl = this.gl;
    const w = img.naturalWidth, h = img.naturalHeight;
    const halves: HTMLCanvasElement[] = [];
    let src: CanvasImageSource = img, sw = w, sh = h;
    while (sw > 32 && halves.length < 6) {
      const c = document.createElement("canvas");
      c.width = Math.max(1, Math.round(sw / 2));
      c.height = Math.max(1, Math.round(sh / 2));
      const x = c.getContext("2d")!;
      x.imageSmoothingQuality = "high";
      x.drawImage(src, 0, 0, c.width, c.height);
      halves.push(c);
      src = c; sw = c.width; sh = c.height;
    }
    // Scale a small level back up in steps of two, so the GPU only ever stretches an already smooth image.
    const soft = (from: HTMLCanvasElement, upTo: number): HTMLCanvasElement => {
      let cur = from;
      while (cur.width * 2 <= upTo) {
        const c = document.createElement("canvas");
        c.width = cur.width * 2; c.height = cur.height * 2;
        const x = c.getContext("2d")!;
        x.imageSmoothingQuality = "high";
        x.drawImage(cur, 0, 0, c.width, c.height);
        cur = c;
      }
      return cur;
    };
    const pick = (i: number): HTMLCanvasElement => halves[Math.min(i, halves.length - 1)];
    const levels: TexImageSource[] = [img, soft(pick(1), w / 2), soft(pick(3), w / 4), soft(pick(5), w / 8)];
    const tex = levels.map((lv) => {
      const t = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, lv);
      return t;
    });
    this.shots[shot] = { tex, w, h };
  }

  ready(shot: 0 | 1): boolean { return !!this.shots[shot]; }

  size(shot: 0 | 1): { w: number; h: number } | null {
    const s = this.shots[shot];
    return s ? { w: s.w, h: s.h } : null;
  }

  resize(w: number, h: number): void {
    if (this.canvas.width !== w || this.canvas.height !== h) { this.canvas.width = w; this.canvas.height = h; }
  }

  render(f: IntroFrame): void {
    if (this.lost) return;
    const gl = this.gl;
    const shot = this.shots[f.scene];
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    const set = (name: string, v: Uniform): void => {
      if (!this.loc.has(name)) this.loc.set(name, gl.getUniformLocation(this.prog, name));
      const l = this.loc.get(name)!;
      if (!l) return;
      if (typeof v === "number") gl.uniform1f(l, v);
      else if (v.length === 2) gl.uniform2f(l, v[0], v[1]);
      else if (v.length === 3) gl.uniform3f(l, v[0], v[1], v[2]);
      else gl.uniform4f(l, v[0], v[1], v[2], v[3]);
    };
    set("uRes", [this.canvas.width, this.canvas.height]);
    set("uReady", shot ? 1 : 0);
    if (shot) {
      shot.tex.forEach((t, i) => { gl.activeTexture(gl.TEXTURE0 + i); gl.bindTexture(gl.TEXTURE_2D, t); });
      const v = SHOT[f.scene];
      set("uImg", [shot.w, shot.h]);
      set("uCenter", [v.cx * shot.w, v.cy * shot.h]);
      set("uScale", v.scale(shot.w, shot.h));
    }
    set("uScene", f.scene);
    set("uTime", f.time);
    set("uShift", [f.shiftX, f.shiftY]);
    set("uZoom", f.zoom);
    set("uRoll", f.roll);
    set("uWorld", [f.worldRoll, f.worldX, f.worldY]);
    set("uFog", f.fog);
    set("uRain", f.rain);
    set("uFlash", [f.flash, f.boltX, f.boltSeed, f.bolt]);
    set("uRise", f.rise);
    set("uWash", f.wash);
    set("uSink", f.sink);
    set("uBlur", f.blur);
    set("uBright", f.bright);
    set("uSat", f.sat);
    set("uDark", f.dark);
    set("uLid", f.lid);
    set("uLidGlow", f.lidGlow);
    set("uGhost", f.ghost);
    set("uBeam", f.beam);
    set("uLantern", [f.lanternX, f.lanternY]);
    set("uStreaks", f.streaks);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  destroy(): void {
    const gl = this.gl;
    for (const s of this.shots) if (s) for (const t of s.tex) gl.deleteTexture(t);
    gl.deleteProgram(this.prog);
    gl.getExtension("WEBGL_lose_context")?.loseContext();
  }
}
