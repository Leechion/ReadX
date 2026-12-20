/**
 * Fullscreen WebGL2 Paper-Burn Workspace Transition Engine for ReadX
 * Adapted from LeiBox AccountBurnEngine (design reference: @kshvbgde).
 *
 * Renders the 5-layer burning-paper transition between two live DOM workspaces
 * (Research <-> 摸鱼界面):
 *  - Deterministic 4-octave FBM paper-edge noise synced identically between GLSL
 *    and a 96-vertex CSS `polygon(...)` clip-path on the top workspace DOM.
 *  - 256x256 RGBA16F WebGL2 Navier-Stokes fluid sim (curl, vorticity confinement,
 *    buoyancy, upward flame pillars, 14-iter Jacobi pressure solver, projection,
 *    semi-Lagrangian advection, heat/smoke dye injection).
 *  - Transparent-interior scorched paper rim + glowing combustion hairline +
 *    Voronoi charcoal ember cracks + curling Navier-Stokes smoke (so the live
 *    incoming workspace shows crystal-clear inside the burning hole).
 *  - 4-level Kawase HDR bloom pyramid (256 -> 128 -> 64 -> 32) blitted to the
 *    foreground bloom canvas.
 *  - Up to 780 Canvas2D tumbling jagged charred paper scraps, soot flecks, and
 *    white-hot glowing embers emitted along the live burning ring.
 *  - Full graceful fallback when WebGL2/EXT_color_buffer_float is unavailable,
 *    and immediate snap when `prefers-reduced-motion: reduce` is active.
 */

export type WorkspaceBurnDirection = 'to-slack' | 'to-research';

export interface WorkspaceBurnConfig {
  direction: WorkspaceBurnDirection;
  clipTarget: HTMLElement;
  baseCanvas: HTMLCanvasElement;
  bloomCanvas: HTMLCanvasElement;
  particlesCanvas: HTMLCanvasElement;
  /** Optional click origin in viewport pixels; nudges the burn center slightly while preserving full rising flame pillars. */
  origin?: { x: number; y: number } | null;
  /** Called right when the burn reaches 100% and the target workspace should become active & interactive. */
  onCommit: () => void;
  /** Called after lingering smoke/sparks dissipate and GPU resources can be unmounted. */
  onComplete: () => void;
}

export interface WorkspaceBurnController {
  cancel(): void;
  destroy(): void;
}

// ---------- Shared Deterministic Noise (Exact Sync Between WebGL2 & DOM Clip-Path) ----------
function fract(x: number): number {
  return x - Math.floor(x);
}

function hash2(x: number, y: number): number {
  return fract(Math.sin(x * 127.1 + y * 311.7) * 43758.5453123);
}

function vnoise(x: number, y: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const ux = fx * fx * (3.0 - 2.0 * fx);
  const uy = fy * fy * (3.0 - 2.0 * fy);
  const a = hash2(ix, iy);
  const b = hash2(ix + 1, iy);
  const c = hash2(ix, iy + 1);
  const d = hash2(ix + 1, iy + 1);
  return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
}

function fbm4JS(x: number, y: number): number {
  let v = 0.0;
  let a = 0.5;
  let px = x;
  let py = y;
  for (let i = 0; i < 4; i++) {
    v += a * vnoise(px, py);
    const nx = px * 1.94 - py * 0.49 + 11.3;
    const ny = px * 0.49 + py * 1.94 + 7.1;
    px = nx;
    py = ny;
    a *= 0.5;
  }
  return v;
}

export function burnEdgeDistJS(dx: number, dy: number, radius: number, time: number): number {
  const npX = dx * 1.45 + time * 0.035;
  const npY = dy * 1.45 - time * 0.055;
  const nLobe = fbm4JS(npX * 1.35 + 2.1, npY * 1.35 + 1.3);
  const nTear = fbm4JS(npX * 3.9 - time * 0.08, npY * 3.9 + 4.7);
  const nJag = fbm4JS(dx * 10.5 + 5.2, dy * 10.5 - time * 0.12);
  const ovalFactor = Math.max(0, 1.0 - radius * 1.65);
  const rx = 1.0 + ovalFactor * 0.36;
  const ry = 1.0 - ovalFactor * 0.24;
  const baseR = radius * Math.hypot(dx * rx, dy * ry);
  const scale = Math.min(1.0, radius * 2.5);
  const distort = ((nLobe - 0.5) * 0.22 + (nTear - 0.5) * 0.095 + (nJag - 0.5) * 0.034) * scale;
  return Math.max(0, baseR + distort);
}

// ---------- WebGL2 Shaders ----------
const VERT_300 = `#version 300 es
  in vec2 a_pos;
  out vec2 v_uv;
  void main() {
    v_uv = a_pos * 0.5 + 0.5;
    gl_Position = vec4(a_pos, 0.0, 1.0);
  }
`;

const GLSL_NOISE_300 = `
  float sq(float x) { return x * x; }
  float hash2(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
  }
  float vnoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(hash2(i), hash2(i + vec2(1.0, 0.0)), u.x),
      mix(hash2(i + vec2(0.0, 1.0)), hash2(i + vec2(1.0, 1.0)), u.x),
      u.y
    );
  }
  float fbm4(vec2 p) {
    float v = 0.0;
    float a = 0.5;
    for (int i = 0; i < 4; i++) {
      v += a * vnoise(p);
      p = vec2(p.x * 1.94 - p.y * 0.49 + 11.3, p.x * 0.49 + p.y * 1.94 + 7.1);
      a *= 0.5;
    }
    return v;
  }
  float voronoiCrack(vec2 p) {
    vec2 n = floor(p);
    vec2 f = fract(p);
    float md = 8.0, md2 = 8.0;
    for (int j = -1; j <= 1; j++) {
      for (int i = -1; i <= 1; i++) {
        vec2 g = vec2(float(i), float(j));
        vec2 o = vec2(hash2(n + g), hash2(n + g + vec2(17.3, 41.9)));
        vec2 r = g + o - f;
        float d = dot(r, r);
        if (d < md) { md2 = md; md = d; }
        else if (d < md2) { md2 = d; }
      }
    }
    return sqrt(md2) - sqrt(md);
  }
  float computeEdgeRadius(vec2 dir, vec2 p, float u_radius, float u_time) {
    vec2 np = dir * 1.45 + vec2(u_time * 0.035, -u_time * 0.055);
    float nLobe = fbm4(np * 1.35 + vec2(2.1, 1.3));
    float nTear = fbm4(np * 3.9 + vec2(-u_time * 0.08, 4.7));
    float nJag  = fbm4(dir * 10.5 + vec2(5.2, -u_time * 0.12));
    float nMicro = fbm4(p * 28.0 + vec2(u_time * 0.05, -u_time * 0.10));

    float ovalFactor = clamp(1.0 - u_radius * 1.65, 0.0, 1.0);
    vec2 scaledDir = vec2(dir.x * (1.0 + ovalFactor * 0.36), dir.y * (1.0 - ovalFactor * 0.24));
    float baseR = u_radius * length(scaledDir);
    float scale = min(1.0, u_radius * 2.5);
    float distort = ((nLobe - 0.5) * 0.22 + (nTear - 0.5) * 0.095 + (nJag - 0.5) * 0.034 + (nMicro - 0.5) * 0.020) * scale;
    return max(0.0, baseR + distort);
  }
`;

const ADVECT_FRAG = `#version 300 es
  precision highp float;
  in vec2 v_uv;
  out vec4 fragColor;
  uniform sampler2D u_vel;
  uniform sampler2D u_src;
  uniform vec2 u_texel;
  uniform float u_dt;
  uniform float u_dissipation;
  void main() {
    vec2 vel = texture(u_vel, v_uv).xy;
    vec2 coord = v_uv - u_dt * vel * u_texel;
    fragColor = texture(u_src, clamp(coord, vec2(0.001), vec2(0.999))) * u_dissipation;
  }
`;

const CURL_FRAG = `#version 300 es
  precision highp float;
  in vec2 v_uv;
  out vec4 fragColor;
  uniform sampler2D u_vel;
  uniform vec2 u_texel;
  void main() {
    float L = texture(u_vel, v_uv - vec2(u_texel.x, 0.0)).y;
    float R = texture(u_vel, v_uv + vec2(u_texel.x, 0.0)).y;
    float T = texture(u_vel, v_uv + vec2(0.0, u_texel.y)).x;
    float B = texture(u_vel, v_uv - vec2(0.0, u_texel.y)).x;
    fragColor = vec4(0.5 * ((R - L) - (T - B)), 0.0, 0.0, 1.0);
  }
`;

const FORCES_FRAG = `#version 300 es
  precision highp float;
  in vec2 v_uv;
  out vec4 fragColor;
  uniform sampler2D u_vel;
  uniform sampler2D u_curl;
  uniform sampler2D u_dye;
  uniform vec2 u_texel;
  uniform vec2 u_center;
  uniform float u_aspect;
  uniform float u_dt;
  uniform float u_time;
  uniform float u_radius;
  uniform float u_mode;
  ${GLSL_NOISE_300}
  void main() {
    vec2 vel = texture(u_vel, v_uv).xy;
    float L = abs(texture(u_curl, v_uv - vec2(u_texel.x, 0.0)).x);
    float R = abs(texture(u_curl, v_uv + vec2(u_texel.x, 0.0)).x);
    float T = abs(texture(u_curl, v_uv + vec2(0.0, u_texel.y)).x);
    float B = abs(texture(u_curl, v_uv - vec2(0.0, u_texel.y)).x);
    float C = texture(u_curl, v_uv).x;
    vec2 grad = vec2(T - B, R - L);
    grad /= (length(grad) + 1e-4);
    grad *= vec2(1.0, -1.0);
    vel += grad * C * 22.0 * u_dt;

    vec4 dye = texture(u_dye, v_uv);
    vel.y += min(dye.r, 1.8) * 34.0 * u_dt;
    vel.y += dye.g * 5.5 * u_dt;

    vec2 p = (v_uv - u_center) * vec2(u_aspect, 1.0);
    float nA = fbm4(p * 3.8 + vec2(u_time * 0.24, -u_time * 0.38));
    float nB = fbm4(p * 3.8 + vec2(-u_time * 0.20 + 5.1, u_time * 0.16));
    vec2 turb = vec2(nA - 0.5, nB - 0.5) * 15.0;

    // Active burn rim: upward flame pillars + radial expansion/retraction push
    if (u_radius > 0.005 && ((u_mode > 0.5 && u_mode < 1.5) || u_mode > 2.5)) {
      float dist = length(p);
      vec2 dir = dist > 0.0001 ? p / dist : vec2(1.0, 0.0);
      float edgeR = computeEdgeRadius(dir, p, u_radius, u_time);
      float sd = dist - edgeR;
      float rim = exp(-sq(sd / 0.036));
      float bottomWeight = (1.0 - smoothstep(-0.85, 0.05, dir.y));
      float upJet = 16.0 + 52.0 * bottomWeight;
      float radialDir = u_mode > 2.5 ? -10.0 : 12.0;
      vel += (vec2(0.0, upJet) + dir * radialDir + turb * 2.2) * rim * u_dt;
    }

    vel += turb * (dye.g * 0.85) * u_dt;
    fragColor = vec4(vel, 0.0, 1.0);
  }
`;

const DIV_FRAG = `#version 300 es
  precision highp float;
  in vec2 v_uv;
  out vec4 fragColor;
  uniform sampler2D u_vel;
  uniform vec2 u_texel;
  void main() {
    float L = texture(u_vel, v_uv - vec2(u_texel.x, 0.0)).x;
    float R = texture(u_vel, v_uv + vec2(u_texel.x, 0.0)).x;
    float T = texture(u_vel, v_uv + vec2(0.0, u_texel.y)).y;
    float B = texture(u_vel, v_uv - vec2(0.0, u_texel.y)).y;
    fragColor = vec4(0.5 * ((R - L) + (T - B)), 0.0, 0.0, 1.0);
  }
`;

const PRESSURE_FRAG = `#version 300 es
  precision highp float;
  in vec2 v_uv;
  out vec4 fragColor;
  uniform sampler2D u_pressure;
  uniform sampler2D u_div;
  uniform vec2 u_texel;
  void main() {
    float L = texture(u_pressure, v_uv - vec2(u_texel.x, 0.0)).x;
    float R = texture(u_pressure, v_uv + vec2(u_texel.x, 0.0)).x;
    float T = texture(u_pressure, v_uv + vec2(0.0, u_texel.y)).x;
    float B = texture(u_pressure, v_uv - vec2(0.0, u_texel.y)).x;
    float div = texture(u_div, v_uv).x;
    fragColor = vec4((L + R + B + T - div) * 0.25, 0.0, 0.0, 1.0);
  }
`;

const GRAD_SUB_FRAG = `#version 300 es
  precision highp float;
  in vec2 v_uv;
  out vec4 fragColor;
  uniform sampler2D u_pressure;
  uniform sampler2D u_vel;
  uniform vec2 u_texel;
  void main() {
    float L = texture(u_pressure, v_uv - vec2(u_texel.x, 0.0)).x;
    float R = texture(u_pressure, v_uv + vec2(u_texel.x, 0.0)).x;
    float T = texture(u_pressure, v_uv + vec2(0.0, u_texel.y)).x;
    float B = texture(u_pressure, v_uv - vec2(0.0, u_texel.y)).x;
    vec2 vel = texture(u_vel, v_uv).xy;
    vel -= 0.5 * vec2(R - L, T - B);
    fragColor = vec4(vel, 0.0, 1.0);
  }
`;

const DYE_INJECT_FRAG = `#version 300 es
  precision highp float;
  in vec2 v_uv;
  out vec4 fragColor;
  uniform sampler2D u_dye;
  uniform vec2 u_center;
  uniform float u_aspect;
  uniform float u_dt;
  uniform float u_time;
  uniform float u_radius;
  uniform float u_flare;
  uniform float u_mode;
  uniform float u_postSmoke;
  uniform float u_maxR;
  ${GLSL_NOISE_300}
  void main() {
    vec4 dye = texture(u_dye, v_uv);
    vec2 p = (v_uv - u_center) * vec2(u_aspect, 1.0);
    float n = fbm4(p * 6.5 + vec2(u_time * 0.35, -u_time * 0.85));

    // Ignition candle flame at center
    if (u_flare > 0.002) {
      float nozzle = exp(-sq(p.x * 16.0)) * exp(-sq((p.y - 0.015) * 18.0)) * pow(u_flare, 1.1);
      dye.r += nozzle * (0.85 + 0.45 * n) * 5.8 * u_dt * 3.8;
    }

    // Active burn rim fire tongues + curling smoke
    if (u_radius > 0.0005 && ((u_mode > 0.5 && u_mode < 1.5) || u_mode > 2.5)) {
      float dist = length(p);
      vec2 dir = dist > 0.0001 ? p / dist : vec2(1.0, 0.0);
      float edgeR = computeEdgeRadius(dir, p, u_radius, u_time);
      float sd = dist - edgeR;
      float edgeFade = smoothstep(0.0, 0.045, u_radius) * (1.0 - smoothstep(u_maxR * 0.86, u_maxR * 1.04, u_radius));
      float rim = exp(-sq((sd + 0.002) / 0.026)) * edgeFade;

      float pillarPattern = smoothstep(0.32, 0.74, fbm4(vec2(p.x * 10.5 + u_time * 0.22, p.y * 2.8 - u_time * 1.15)));
      float bottomWeight = (1.0 - smoothstep(-0.75, 0.22, dir.y));
      float injectStrength = mix(0.42, 2.05 * (0.4 + 1.2 * pillarPattern), bottomWeight);
      if (u_mode > 2.5) {
        injectStrength *= mix(1.05, 1.45, bottomWeight);
      }

      dye.r += rim * injectStrength * (0.6 + 0.65 * n) * u_dt * 5.0;
      dye.g += rim * (0.28 + 0.5 * n) * u_dt * (u_mode > 2.5 ? 2.1 : 0.75);

      // Keep the deep interior crystal-clear so the revealed workspace stays legible
      float deepInterior = (1.0 - smoothstep(-0.22, -0.10, sd));
      dye.r *= (1.0 - deepInterior * min(1.0, u_dt * 15.0));
    }

    if (u_postSmoke > 0.01 && u_mode < 0.5) {
      float wispSrc = exp(-sq(p.x * 11.0)) * exp(-sq((p.y + 0.03) * 14.0)) * u_postSmoke;
      dye.g += wispSrc * (0.5 + 0.8 * n) * u_dt * 2.4;
    }

    dye.r = max(0.0, dye.r - u_dt * 4.2);
    dye.g = max(0.0, dye.g - u_dt * 0.42);
    dye = clamp(dye, 0.0, 2.6);
    fragColor = dye;
  }
`;

// HDR Fire Extraction: Deep Crimson-Orange -> Molten Amber-Gold -> Blinding White-Hot Core
// Tuned for rich visibility over both crystal-white Light Mode and obsidian Dark Mode workspaces
const BLOOM_EXTRACT_FRAG = `#version 300 es
  precision highp float;
  in vec2 v_uv;
  out vec4 fragColor;
  uniform sampler2D u_dye;
  uniform vec2 u_res;
  uniform vec2 u_center;
  uniform float u_time;
  uniform float u_radius;
  uniform float u_mode;
  uniform float u_maxR;
  ${GLSL_NOISE_300}
  void main() {
    vec4 dye = texture(u_dye, v_uv);
    float heat = dye.r;

    float aspect = u_res.x / max(u_res.y, 1.0);
    vec2 p = (v_uv - u_center) * vec2(aspect, 1.0);
    float dist = length(p);
    vec2 dir = dist > 0.0001 ? p / dist : vec2(1.0, 0.0);

    float rimBoost = 0.0;
    if (u_radius > 0.0005 && ((u_mode > 0.5 && u_mode < 1.5) || u_mode > 2.5)) {
      float edgeR = computeEdgeRadius(dir, p, u_radius, u_time);
      float sd = dist - edgeR;
      float startRamp = smoothstep(0.0, 0.045, u_radius);
      float edgeFade = startRamp * (1.0 - smoothstep(u_maxR * 0.86, u_maxR * 1.04, u_radius));
      float rimZone = smoothstep(-0.13, -0.015, sd) * (1.0 - smoothstep(0.025, 0.14, sd));
      float maskBlend = smoothstep(0.06, 0.22, u_radius);
      heat *= mix(1.0, rimZone, maskBlend);

      float lipNoise = 0.5 + 0.85 * fbm4(p * 7.5 + vec2(u_time * 0.22, -u_time * 0.65));
      rimBoost = exp(-sq((sd + 0.002) / 0.013)) * edgeFade * lipNoise * 1.05;
    }

    if (u_mode > 1.5 && u_mode < 2.5) {
      rimBoost = 0.0;
    }

    float totalH = heat + rimBoost;

    // Fiery spectrum: crimson-ember outer -> molten orange-amber -> warm magenta hint -> blinding white-gold core
    vec3 cDark = vec3(0.82, 0.18, 0.08);
    vec3 cMid  = vec3(1.28, 0.56, 0.16);
    vec3 cHot  = vec3(1.55, 0.96, 0.42);
    vec3 cCore = vec3(2.48, 2.40, 2.26);

    vec3 col = mix(vec3(0.0), cDark, smoothstep(0.06, 0.26, totalH));
    col      = mix(col,       cMid,  smoothstep(0.22, 0.52, totalH));
    col      = mix(col,       cHot,  smoothstep(0.46, 0.82, totalH));
    col      = mix(col,       cCore, smoothstep(0.74, 1.22, totalH));

    float a = clamp(smoothstep(0.06, 0.58, totalH), 0.0, 1.0);
    fragColor = vec4(col * a, a);
  }
`;

const KAWASE_FRAG = `#version 300 es
  precision highp float;
  in vec2 v_uv;
  out vec4 fragColor;
  uniform sampler2D u_tex;
  uniform vec2 u_texel;
  uniform float u_offset;
  void main() {
    vec2 d = u_texel * u_offset;
    vec4 s = texture(u_tex, v_uv) * 4.0;
    s += texture(u_tex, v_uv + vec2(-d.x, -d.y));
    s += texture(u_tex, v_uv + vec2( d.x, -d.y));
    s += texture(u_tex, v_uv + vec2(-d.x,  d.y));
    s += texture(u_tex, v_uv + vec2( d.x,  d.y));
    fragColor = s / 8.0;
  }
`;

const BLOOM_COMPOSITE_FRAG = `#version 300 es
  precision highp float;
  in vec2 v_uv;
  out vec4 fragColor;
  uniform sampler2D u_hdr0;
  uniform sampler2D u_hdr1;
  uniform sampler2D u_hdr2;
  uniform sampler2D u_hdr3;
  void main() {
    vec4 b0 = texture(u_hdr0, v_uv);
    vec4 b1 = texture(u_hdr1, v_uv);
    vec4 b2 = texture(u_hdr2, v_uv);
    vec4 b3 = texture(u_hdr3, v_uv);

    vec3 hdr = b0.rgb * 0.80 + b1.rgb * 0.36 + b2.rgb * 0.16 + b3.rgb * 0.06;
    float lum = max(hdr.r, max(hdr.g, hdr.b));

    vec3 mapped = hdr / (1.0 + hdr * 0.30);
    float alpha = clamp(smoothstep(0.04, 0.82, lum * 0.98), 0.0, 0.96);

    fragColor = vec4(mapped * alpha, alpha);
  }
`;

// Transparent-Interior Paper-Burn Ring:
// - Outside the hole (sd > 0): curling grey Navier-Stokes smoke + toasted brown/black scorch gradient
// - Right along the cut (sd ≈ 0): razor-sharp white-gold/orange incandescent combustion hairline
// - Narrow inner bevel (-0.042 < sd < 0): dark charred ash lip + Voronoi orange-crimson ember cracks
// - Deep interior (sd < -0.045): 100% transparent (alpha = 0) so the live incoming workspace shines through!
const BASE_COMPOSITE_FRAG = `#version 300 es
  precision highp float;
  in vec2 v_uv;
  out vec4 fragColor;
  uniform sampler2D u_dye;
  uniform vec2 u_res;
  uniform vec2 u_center;
  uniform float u_time;
  uniform float u_radius;
  uniform float u_mode;
  uniform float u_maxR;
  ${GLSL_NOISE_300}
  void main() {
    float aspect = u_res.x / max(u_res.y, 1.0);
    vec2 p = (v_uv - u_center) * vec2(aspect, 1.0);
    float dist = length(p);
    vec2 dir = dist > 0.0001 ? p / dist : vec2(1.0, 0.0);

    vec4 dye = texture(u_dye, v_uv);
    vec3 col = vec3(0.0);
    float alpha = 0.0;

    // Silky low-temperature grey-charcoal smoke (never orange)
    float s = smoothstep(0.02, 0.85, dye.g);
    float smokeA = clamp(s * 0.36, 0.0, 0.42);
    col = vec3(0.24, 0.24, 0.26);
    alpha = smokeA;

    if (u_radius > 0.002 && ((u_mode > 0.5 && u_mode < 1.5) || u_mode > 2.5)) {
      float isRev = u_mode > 2.5 ? 1.0 : 0.0;
      float edgeR = computeEdgeRadius(dir, p, u_radius, u_time);
      float sd = dist - edgeR;
      float edgeFade = (1.0 - smoothstep(u_maxR * 0.86, u_maxR * 1.04, u_radius)) * smoothstep(0.0, 0.024, u_radius);
      float nFine = fbm4(p * 18.0 + vec2(u_time * 0.06, -u_time * 0.14));

      // Damp smoke deep inside the revealed hole
      float smokeInteriorMask = smoothstep(-0.08, 0.02, sd);
      alpha *= smokeInteriorMask;

      // 1) Outer toasted/charred paper scorch band (sd > 0)
      float revTopSide = mix(0.45, 1.15, smoothstep(-0.6, 0.5, dir.y));
      float scorchSpan = mix(0.026, 0.115 * revTopSide, isRev);
      float scorchMask = (1.0 - smoothstep(0.001, scorchSpan, sd)) * smoothstep(-0.006, 0.003, sd) * edgeFade;
      float scorchStreak = mix(0.88 + 0.24 * nFine, 0.5 + 0.8 * fbm4(vec2(p.x * 7.0, p.y * 2.5 - u_time * 0.35)), isRev);
      float scorchA = clamp(scorchMask * scorchStreak * 0.96, 0.0, 0.96);

      vec3 toastLight = vec3(0.82, 0.56, 0.26);
      vec3 toastMid   = vec3(0.40, 0.19, 0.06);
      vec3 toastDark  = vec3(0.08, 0.04, 0.02);
      float st = clamp(sd / max(scorchSpan, 0.001), 0.0, 1.0);
      vec3 scorchCol = mix(toastDark, mix(toastMid, toastLight, smoothstep(0.25, 0.85, st)), smoothstep(0.0, 0.72, st));

      // 2) Narrow charred inner rim + Voronoi glowing ember cracks (-0.038 < sd < 0.004)
      float charRim = smoothstep(-0.034, -0.007, sd) * (1.0 - smoothstep(-0.001, 0.005, sd)) * edgeFade;
      float innerDropShadow = smoothstep(-0.056, -0.012, sd) * (1.0 - smoothstep(-0.005, 0.002, sd)) * edgeFade * 0.42;

      float vEdge = voronoiCrack(p * 42.0 + vec2(0.0, -u_time * 0.03));
      float crack = (1.0 - smoothstep(0.0, 0.065, vEdge)) * smoothstep(0.30, 0.70, nFine);
      float crackBand = smoothstep(-0.036, -0.009, sd) * (1.0 - smoothstep(-0.003, 0.003, sd)) * edgeFade;
      vec3 crackCol = mix(vec3(0.78, 0.16, 0.18), vec3(1.0, 0.52, 0.14), nFine) * crack * crackBand * 0.92;

      // 3) Razor-sharp incandescent combustion hairline (sd ≈ 0)
      float hairline = exp(-sq((sd - 0.0005) / 0.0065)) * edgeFade;
      vec3 hairlineCol = mix(vec3(1.0, 0.56, 0.16), vec3(1.0, 0.98, 0.92), clamp(hairline * 1.45, 0.0, 1.0));

      float rimAlpha = clamp(max(scorchA, max(charRim * 0.94, max(innerDropShadow, hairline * 0.98))), 0.0, 1.0);
      vec3 rimCol = mix(vec3(0.06, 0.035, 0.03), scorchCol, smoothstep(-0.003, 0.004, sd));
      rimCol += crackCol;
      rimCol += hairlineCol * hairline * 1.05;

      col = mix(col, rimCol, rimAlpha);
      alpha = max(alpha, rimAlpha);
    }

    fragColor = vec4(col * alpha, alpha);
  }
`;

interface FBO {
  tex: WebGLTexture;
  fb: WebGLFramebuffer;
  w: number;
  h: number;
}

interface DoubleFBO {
  w: number;
  h: number;
  read: FBO;
  write: FBO;
  swap(): void;
}

interface CompiledProg {
  program: WebGLProgram;
  loc(name: string): WebGLUniformLocation | null;
}

interface ScrapPoint {
  x: number;
  y: number;
}

interface Particle {
  type: 'scrap' | 'soot' | 'spark';
  x: number;
  y: number;
  vx: number;
  vy: number;
  size: number;
  rot: number;
  vrot: number;
  tilt: number;
  vtilt: number;
  life: number;
  maxLife: number;
  glowing?: boolean;
  hollow?: boolean;
  whiteHot?: boolean;
  shape: ScrapPoint[] | null;
}

const FORWARD_TOTAL = 1.95; // seconds for paper burn expand (Research -> 摸鱼)
const RESTORE_STORM = 0.24; // seconds for inward ash gather
const RESTORE_TOTAL = 1.92; // total seconds for restore burn (摸鱼 -> Research)
const TAIL_MAX = 0.92;      // max seconds for lingering smoke/embers after commit
const MAX_PARTICLES = 780;

export function startWorkspaceBurnTransition(config: WorkspaceBurnConfig): WorkspaceBurnController {
  const { direction, clipTarget, baseCanvas, bloomCanvas, particlesCanvas, origin, onCommit, onComplete } = config;

  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
  if (reduced) {
    clipTarget.style.clipPath = direction === 'to-slack' ? '' : 'circle(0px at 50% 50%)';
    onCommit();
    onComplete();
    return { cancel() {}, destroy() {} };
  }

  let destroyed = false;
  let committed = false;
  let raf: number | null = null;
  let lastTs = performance.now();
  let elapsedTime = 0;
  let burnClock = 0;
  let tailClock = 0;
  let burnRadius = 0;
  let flareAmount = direction === 'to-slack' ? 1.0 : 0.0;
  let postSmoke = 0;
  let width = window.innerWidth || 1280;
  let height = window.innerHeight || 800;
  let burnCenterPx = { x: width * 0.5, y: height * 0.52 };

  const baseCtx = baseCanvas.getContext('2d');
  const bloomCtx = bloomCanvas.getContext('2d');
  const pCtx = particlesCanvas.getContext('2d');

  // ---------- Offscreen WebGL2 Context ----------
  const glCanvas = document.createElement('canvas');
  const gl = glCanvas.getContext('webgl2', {
    alpha: true,
    antialias: false,
    depth: false,
    stencil: false,
    premultipliedAlpha: true,
    preserveDrawingBuffer: true,
  });
  const hasFloatFBO = gl ? !!gl.getExtension('EXT_color_buffer_float') : false;
  if (gl) gl.getExtension('OES_texture_float_linear');

  const gpu = {
    shaders: [] as WebGLShader[],
    programs: [] as WebGLProgram[],
    textures: [] as WebGLTexture[],
    framebuffers: [] as WebGLFramebuffer[],
    buffers: [] as WebGLBuffer[],
    vaos: [] as WebGLVertexArrayObject[],
  };

  let fluidReady = false;
  let quadVAO: WebGLVertexArrayObject | null = null;
  let programs: Record<string, CompiledProg> = {};
  let fbos: {
    vel: DoubleFBO;
    dye: DoubleFBO;
    pressure: DoubleFBO;
    curl: FBO;
    div: FBO;
    hdr0: FBO;
    hdr1: FBO;
    hdr2: FBO;
    hdr3: FBO;
  } | null = null;

  function compileProg(fragSrc: string, uniformList: string[]): CompiledProg | null {
    if (!gl) return null;
    const compile = (type: number, src: string): WebGLShader | null => {
      const s = gl.createShader(type);
      if (!s) return null;
      gpu.shaders.push(s);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
        return null;
      }
      return s;
    };
    const vs = compile(gl.VERTEX_SHADER, VERT_300);
    const fs = compile(gl.FRAGMENT_SHADER, fragSrc);
    if (!vs || !fs) return null;
    const prog = gl.createProgram();
    if (!prog) return null;
    gpu.programs.push(prog);
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      return null;
    }
    const u: Record<string, WebGLUniformLocation | null> = {};
    for (const name of uniformList) {
      u[name] = gl.getUniformLocation(prog, name);
    }
    return { program: prog, loc: (name: string) => u[name] ?? null };
  }

  function createFBO(w: number, h: number): FBO | null {
    if (!gl) return null;
    const tex = gl.createTexture();
    const fb = gl.createFramebuffer();
    if (!tex || !fb) return null;
    gpu.textures.push(tex);
    gpu.framebuffers.push(fb);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);

    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      return null;
    }
    gl.viewport(0, 0, w, h);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    return { tex, fb, w, h };
  }

  function createDoubleFBO(w: number, h: number): DoubleFBO | null {
    const a = createFBO(w, h);
    const b = createFBO(w, h);
    if (!a || !b) return null;
    return {
      w,
      h,
      read: a,
      write: b,
      swap() {
        const t = this.read;
        this.read = this.write;
        this.write = t;
      },
    };
  }

  function initFluidEngine(): boolean {
    if (!gl || !hasFloatFBO) return false;
    quadVAO = gl.createVertexArray();
    const vbo = gl.createBuffer();
    if (!quadVAO || !vbo) return false;
    gpu.vaos.push(quadVAO);
    gpu.buffers.push(vbo);
    gl.bindVertexArray(quadVAO);
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    const compiled: Record<string, CompiledProg | null> = {
      advect: compileProg(ADVECT_FRAG, ['u_vel', 'u_src', 'u_texel', 'u_dt', 'u_dissipation']),
      curl: compileProg(CURL_FRAG, ['u_vel', 'u_texel']),
      forces: compileProg(FORCES_FRAG, ['u_vel', 'u_curl', 'u_dye', 'u_texel', 'u_center', 'u_aspect', 'u_dt', 'u_time', 'u_radius', 'u_mode']),
      div: compileProg(DIV_FRAG, ['u_vel', 'u_texel']),
      pressure: compileProg(PRESSURE_FRAG, ['u_pressure', 'u_div', 'u_texel']),
      gradSub: compileProg(GRAD_SUB_FRAG, ['u_pressure', 'u_vel', 'u_texel']),
      dyeInject: compileProg(DYE_INJECT_FRAG, ['u_dye', 'u_center', 'u_aspect', 'u_dt', 'u_time', 'u_radius', 'u_flare', 'u_mode', 'u_postSmoke', 'u_maxR']),
      bloomExtract: compileProg(BLOOM_EXTRACT_FRAG, ['u_dye', 'u_res', 'u_center', 'u_time', 'u_radius', 'u_mode', 'u_maxR']),
      kawase: compileProg(KAWASE_FRAG, ['u_tex', 'u_texel', 'u_offset']),
      bloomComp: compileProg(BLOOM_COMPOSITE_FRAG, ['u_hdr0', 'u_hdr1', 'u_hdr2', 'u_hdr3']),
      baseComp: compileProg(BASE_COMPOSITE_FRAG, ['u_dye', 'u_res', 'u_center', 'u_time', 'u_radius', 'u_mode', 'u_maxR']),
    };
    for (const key of Object.keys(compiled)) {
      if (!compiled[key]) return false;
    }
    programs = compiled as Record<string, CompiledProg>;

    const simRes = 256;
    const vel = createDoubleFBO(simRes, simRes);
    const dye = createDoubleFBO(simRes, simRes);
    const pressure = createDoubleFBO(simRes, simRes);
    const curl = createFBO(simRes, simRes);
    const div = createFBO(simRes, simRes);
    const hdr0 = createFBO(256, 256);
    const hdr1 = createFBO(128, 128);
    const hdr2 = createFBO(64, 64);
    const hdr3 = createFBO(32, 32);
    if (!vel || !dye || !pressure || !curl || !div || !hdr0 || !hdr1 || !hdr2 || !hdr3) return false;

    fbos = { vel, dye, pressure, curl, div, hdr0, hdr1, hdr2, hdr3 };
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return true;
  }

  fluidReady = initFluidEngine();
  baseCanvas.dataset.renderer = fluidReady ? 'webgl2' : 'fallback';

  function bindTex(unit: number, tex: WebGLTexture) {
    if (!gl) return;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, tex);
  }

  function drawTo(fbo: FBO | null) {
    if (!gl || !quadVAO) return;
    if (fbo) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo.fb);
      gl.viewport(0, 0, fbo.w, fbo.h);
    } else {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, glCanvas.width, glCanvas.height);
    }
    gl.bindVertexArray(quadVAO);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
  }

  function computeCenter() {
    const cxDefault = width * 0.5;
    const cyDefault = height * 0.52;
    if (origin && Number.isFinite(origin.x) && Number.isFinite(origin.y)) {
      const nudgedX = cxDefault + (origin.x - cxDefault) * 0.14;
      const nudgedY = cyDefault + (origin.y - cyDefault) * 0.12;
      burnCenterPx = {
        x: Math.min(width * 0.62, Math.max(width * 0.38, nudgedX)),
        y: Math.min(height * 0.58, Math.max(height * 0.44, nudgedY)),
      };
    } else {
      burnCenterPx = { x: cxDefault, y: cyDefault };
    }
  }

  function getMaxCornerDist(): number {
    const aspect = width / Math.max(height, 1);
    const cxNorm = burnCenterPx.x / Math.max(width, 1);
    const cyNorm = 1.0 - burnCenterPx.y / Math.max(height, 1);
    return Math.hypot(Math.max(cxNorm, 1 - cxNorm) * aspect, Math.max(cyNorm, 1 - cyNorm)) + 0.32;
  }

  function resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    width = window.innerWidth || 1280;
    height = window.innerHeight || 800;
    const rw = Math.max(1, Math.floor(width * dpr));
    const rh = Math.max(1, Math.floor(height * dpr));

    baseCanvas.width = rw;
    baseCanvas.height = rh;
    glCanvas.width = rw;
    glCanvas.height = rh;
    bloomCanvas.width = rw;
    bloomCanvas.height = rh;
    particlesCanvas.width = rw;
    particlesCanvas.height = rh;
    pCtx?.setTransform(dpr, 0, 0, dpr, 0, 0);

    computeCenter();
  }

  resize();

  const maxInitR = getMaxCornerDist();
  if (direction === 'to-research') {
    burnRadius = maxInitR + 0.08;
    clipTarget.style.clipPath = 'none';
  } else {
    burnRadius = 0;
    clipTarget.style.clipPath = `circle(0px at ${burnCenterPx.x.toFixed(1)}px ${burnCenterPx.y.toFixed(1)}px)`;
  }

  // ---------- 96-Point Deterministic FBM Clip-Path ----------
  function updateWorkspaceClip(radiusNorm: number, maxR: number) {
    if (radiusNorm <= 0.002) {
      clipTarget.style.clipPath = `circle(0px at ${burnCenterPx.x.toFixed(1)}px ${burnCenterPx.y.toFixed(1)}px)`;
      return;
    }
    if (radiusNorm >= maxR * 0.96) {
      clipTarget.style.clipPath = 'none';
      return;
    }
    const segments = 96;
    const pts: string[] = new Array(segments);
    for (let i = 0; i < segments; i++) {
      const theta = (i / segments) * Math.PI * 2;
      const dx = Math.cos(theta);
      const dy = Math.sin(theta);
      const edgeR = Math.max(0, burnEdgeDistJS(dx, dy, radiusNorm, elapsedTime) - 0.002);
      const px = burnCenterPx.x + dx * edgeR * height;
      const py = burnCenterPx.y - dy * edgeR * height;
      pts[i] = `${px.toFixed(1)}px ${py.toFixed(1)}px`;
    }
    clipTarget.style.clipPath = `polygon(${pts.join(',')})`;
  }

  // ---------- Fallback 2D Glowing Edge (when WebGL2 float FBO is unavailable) ----------
  function drawFallbackBurnRing(radiusNorm: number, maxR: number) {
    if (!baseCtx) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    baseCtx.save();
    baseCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    baseCtx.clearRect(0, 0, width, height);
    if (radiusNorm <= 0.003 || radiusNorm >= maxR * 0.96) {
      baseCtx.restore();
      return;
    }
    const segments = 96;
    baseCtx.beginPath();
    for (let i = 0; i <= segments; i++) {
      const theta = ((i % segments) / segments) * Math.PI * 2;
      const dx = Math.cos(theta);
      const dy = Math.sin(theta);
      const edgeR = burnEdgeDistJS(dx, dy, radiusNorm, elapsedTime);
      const px = burnCenterPx.x + dx * edgeR * height;
      const py = burnCenterPx.y - dy * edgeR * height;
      if (i === 0) baseCtx.moveTo(px, py);
      else baseCtx.lineTo(px, py);
    }
    baseCtx.closePath();
    baseCtx.lineJoin = 'round';
    baseCtx.strokeStyle = 'rgba(42, 18, 6, 0.78)';
    baseCtx.lineWidth = 14;
    baseCtx.stroke();
    baseCtx.strokeStyle = 'rgba(255, 118, 28, 0.92)';
    baseCtx.lineWidth = 5;
    baseCtx.stroke();
    baseCtx.strokeStyle = 'rgba(255, 248, 224, 0.96)';
    baseCtx.lineWidth = 1.8;
    baseCtx.stroke();
    baseCtx.restore();
  }

  // ---------- Canvas2D Particles (780 Charred Scraps, Soot & Glowing Sparks) ----------
  const particles: Particle[] = [];

  function createJaggedScrap(sides: number, radius: number): ScrapPoint[] {
    const pts: ScrapPoint[] = [];
    for (let i = 0; i < sides; i++) {
      const a = (i / sides) * Math.PI * 2 + (Math.random() - 0.5) * 0.52;
      const r = radius * (0.42 + Math.random() * 0.78);
      pts.push({ x: Math.cos(a) * r, y: Math.sin(a) * r });
    }
    return pts;
  }

  function spawnParticle(x: number, y: number, type: Particle['type'], vxBias = 0, vyBias = 0) {
    if (particles.length >= MAX_PARTICLES) return;
    const a = Math.random() * Math.PI * 2;
    if (type === 'scrap') {
      const size = 1.8 + Math.random() * 4.2;
      const sides = 5 + Math.floor(Math.random() * 4);
      particles.push({
        type: 'scrap',
        x,
        y,
        vx: vxBias + (Math.random() - 0.5) * 44 + Math.cos(a) * 18,
        vy: vyBias - 24 - Math.random() * 76,
        size,
        rot: Math.random() * Math.PI * 2,
        vrot: (Math.random() - 0.5) * 4.8,
        tilt: Math.random() * Math.PI * 2,
        vtilt: (Math.random() - 0.5) * 5.6,
        life: 0,
        maxLife: 0.75 + Math.random() * 1.15,
        glowing: Math.random() < 0.72,
        hollow: Math.random() < 0.45,
        shape: createJaggedScrap(sides, size),
      });
    } else if (type === 'soot') {
      const size = 0.8 + Math.random() * 2.1;
      particles.push({
        type: 'soot',
        x,
        y,
        vx: vxBias + (Math.random() - 0.5) * 62,
        vy: vyBias - 42 - Math.random() * 104,
        size,
        rot: Math.random() * Math.PI * 2,
        vrot: (Math.random() - 0.5) * 6.0,
        tilt: Math.random() * Math.PI,
        vtilt: (Math.random() - 0.5) * 5.0,
        life: 0,
        maxLife: 0.55 + Math.random() * 0.95,
        shape: createJaggedScrap(4, size),
      });
    } else {
      const size = 0.7 + Math.random() * 1.8;
      particles.push({
        type: 'spark',
        x,
        y,
        vx: vxBias + (Math.random() - 0.5) * 68 + Math.cos(a) * 26,
        vy: vyBias - 44 - Math.random() * 116,
        size,
        rot: 0,
        vrot: 0,
        tilt: 0,
        vtilt: 0,
        life: 0,
        maxLife: 0.45 + Math.random() * 0.85,
        whiteHot: Math.random() < 0.4,
        shape: null,
      });
    }
  }

  function emitAlongBurnRing(count: number, radiusNorm: number, isReverse: boolean) {
    for (let i = 0; i < count; i++) {
      const theta = Math.random() * Math.PI * 2;
      const dx = Math.cos(theta);
      const dy = Math.sin(theta);
      const edgeR = burnEdgeDistJS(dx, dy, radiusNorm, elapsedTime);
      const jitter = (Math.random() - 0.45) * 0.04;
      const rPx = (edgeR + jitter) * height;
      const px = burnCenterPx.x + dx * rPx;
      const py = burnCenterPx.y - dy * rPx;
      if (px < -40 || px > width + 40 || py < -40 || py > height + 40) continue;

      const isTopArc = dy > 0.15;
      const r = Math.random();
      if (isTopArc && r < 0.65) {
        spawnParticle(px, py, 'soot', dx * 22, -48);
      } else if (r < 0.76) {
        spawnParticle(px, py, 'scrap', isReverse ? -dx * 24 : dx * 18, -18);
      } else {
        spawnParticle(px, py, 'spark', isReverse ? -dx * 30 : dx * 24, -34);
      }
    }
  }

  function updateAndDrawParticles(dt: number) {
    if (!pCtx) return;
    pCtx.clearRect(0, 0, width, height);

    for (let i = particles.length - 1; i >= 0; i--) {
      const p = particles[i]!;
      p.life += dt;
      if (p.life >= p.maxLife) {
        particles.splice(i, 1);
        continue;
      }

      const t = p.life / p.maxLife;
      const curlX = Math.sin(elapsedTime * 2.2 + p.y * 0.015 + p.x * 0.005) * 28;
      const curlY = Math.cos(elapsedTime * 1.7 + p.x * 0.012) * 10;
      p.x += (p.vx + curlX) * dt;
      p.y += (p.vy + curlY) * dt;
      p.vx *= 1 - dt * 0.55;
      p.rot += p.vrot * dt;
      p.tilt += p.vtilt * dt;

      const alphaEnv = Math.min(1, t * 5.5) * Math.pow(1.0 - t, 1.3);
      if (alphaEnv <= 0.01) continue;

      if (p.type === 'scrap' && p.shape) {
        pCtx.save();
        pCtx.translate(p.x, p.y);
        pCtx.rotate(p.rot);
        const sy = 0.24 + 0.76 * Math.abs(Math.cos(p.tilt));
        pCtx.scale(1, sy);

        const pts = p.shape;
        pCtx.beginPath();
        pCtx.moveTo(pts[0]!.x, pts[0]!.y);
        for (let j = 1; j < pts.length; j++) pCtx.lineTo(pts[j]!.x, pts[j]!.y);
        pCtx.closePath();

        if (p.hollow && p.glowing && t < 0.75) {
          pCtx.fillStyle = `rgba(36, 20, 14, ${alphaEnv * 0.75})`;
          pCtx.fill();
          pCtx.strokeStyle = `rgba(255, 192, 88, ${alphaEnv * (1 - t * 0.6)})`;
          pCtx.lineWidth = 1.6;
          pCtx.stroke();
          pCtx.beginPath();
          pCtx.arc(0, 0, p.size * 0.34, 0, Math.PI * 2);
          pCtx.fillStyle = `rgba(255, 240, 200, ${alphaEnv * (1 - t) * 0.85})`;
          pCtx.fill();
        } else {
          pCtx.fillStyle = `rgba(18, 13, 12, ${alphaEnv * 0.94})`;
          pCtx.fill();
          if (p.glowing && t < 0.78) {
            const eg = (1.0 - t / 0.78) * alphaEnv;
            pCtx.strokeStyle = `rgba(255, 165, 58, ${eg * 0.98})`;
            pCtx.lineWidth = 1.3;
            pCtx.stroke();
          }
        }
        pCtx.restore();
      } else if (p.type === 'soot' && p.shape) {
        pCtx.save();
        pCtx.translate(p.x, p.y);
        pCtx.rotate(p.rot);
        const sy = 0.3 + 0.7 * Math.abs(Math.cos(p.tilt));
        pCtx.scale(1, sy);
        const pts = p.shape;
        pCtx.beginPath();
        pCtx.moveTo(pts[0]!.x, pts[0]!.y);
        for (let j = 1; j < pts.length; j++) pCtx.lineTo(pts[j]!.x, pts[j]!.y);
        pCtx.closePath();
        pCtx.fillStyle = `rgba(20, 16, 15, ${alphaEnv * 0.88})`;
        pCtx.fill();
        pCtx.restore();
      } else {
        const glowR = p.size * 2.6;
        const grad = pCtx.createRadialGradient(p.x, p.y, 0, p.x, p.y, glowR);
        if (p.whiteHot) {
          grad.addColorStop(0, `rgba(255, 254, 245, ${alphaEnv})`);
          grad.addColorStop(0.38, `rgba(255, 212, 125, ${alphaEnv * 0.88})`);
          grad.addColorStop(1, 'rgba(255, 110, 30, 0)');
        } else {
          grad.addColorStop(0, `rgba(255, 228, 138, ${alphaEnv})`);
          grad.addColorStop(0.45, `rgba(255, 132, 34, ${alphaEnv * 0.82})`);
          grad.addColorStop(1, 'rgba(220, 48, 15, 0)');
        }
        pCtx.fillStyle = grad;
        pCtx.beginPath();
        pCtx.arc(p.x, p.y, glowR, 0, Math.PI * 2);
        pCtx.fill();
      }
    }
  }

  // ---------- Navier-Stokes Fluid + 4-Level Kawase HDR Bloom Step ----------
  function stepFluidAndRender(dt: number, modeId: number, maxR: number) {
    if (!fluidReady || !gl || !fbos || !baseCtx || !bloomCtx) {
      drawFallbackBurnRing(burnRadius, maxR);
      bloomCtx?.clearRect(0, 0, bloomCanvas.width, bloomCanvas.height);
      return;
    }

    const aspect = width / Math.max(height, 1);
    const cxNorm = burnCenterPx.x / Math.max(width, 1);
    const cyNorm = 1.0 - burnCenterPx.y / Math.max(height, 1);
    const simTexelX = 1.0 / fbos.vel.w;
    const simTexelY = 1.0 / fbos.vel.h;

    gl.disable(gl.BLEND);

    // 1. Curl
    {
      const p = programs.curl!;
      gl.useProgram(p.program);
      bindTex(0, fbos.vel.read.tex);
      gl.uniform1i(p.loc('u_vel'), 0);
      gl.uniform2f(p.loc('u_texel'), simTexelX, simTexelY);
      drawTo(fbos.curl);
    }

    // 2. Forces
    {
      const p = programs.forces!;
      gl.useProgram(p.program);
      bindTex(0, fbos.vel.read.tex);
      bindTex(1, fbos.curl.tex);
      bindTex(2, fbos.dye.read.tex);
      gl.uniform1i(p.loc('u_vel'), 0);
      gl.uniform1i(p.loc('u_curl'), 1);
      gl.uniform1i(p.loc('u_dye'), 2);
      gl.uniform2f(p.loc('u_texel'), simTexelX, simTexelY);
      gl.uniform2f(p.loc('u_center'), cxNorm, cyNorm);
      gl.uniform1f(p.loc('u_aspect'), aspect);
      gl.uniform1f(p.loc('u_dt'), dt);
      gl.uniform1f(p.loc('u_time'), elapsedTime);
      gl.uniform1f(p.loc('u_radius'), burnRadius);
      gl.uniform1f(p.loc('u_mode'), modeId);
      drawTo(fbos.vel.write);
      fbos.vel.swap();
    }

    // 3. Divergence
    {
      const p = programs.div!;
      gl.useProgram(p.program);
      bindTex(0, fbos.vel.read.tex);
      gl.uniform1i(p.loc('u_vel'), 0);
      gl.uniform2f(p.loc('u_texel'), simTexelX, simTexelY);
      drawTo(fbos.div);
    }

    // 4. 14-iteration Jacobi Pressure Solver
    {
      const p = programs.pressure!;
      gl.useProgram(p.program);
      bindTex(1, fbos.div.tex);
      gl.uniform1i(p.loc('u_div'), 1);
      gl.uniform2f(p.loc('u_texel'), simTexelX, simTexelY);
      for (let i = 0; i < 14; i++) {
        bindTex(0, fbos.pressure.read.tex);
        gl.uniform1i(p.loc('u_pressure'), 0);
        drawTo(fbos.pressure.write);
        fbos.pressure.swap();
      }
    }

    // 5. Gradient Subtract
    {
      const p = programs.gradSub!;
      gl.useProgram(p.program);
      bindTex(0, fbos.pressure.read.tex);
      bindTex(1, fbos.vel.read.tex);
      gl.uniform1i(p.loc('u_pressure'), 0);
      gl.uniform1i(p.loc('u_vel'), 1);
      gl.uniform2f(p.loc('u_texel'), simTexelX, simTexelY);
      drawTo(fbos.vel.write);
      fbos.vel.swap();
    }

    // 6. Advect Velocity
    {
      const p = programs.advect!;
      gl.useProgram(p.program);
      bindTex(0, fbos.vel.read.tex);
      bindTex(1, fbos.vel.read.tex);
      gl.uniform1i(p.loc('u_vel'), 0);
      gl.uniform1i(p.loc('u_src'), 1);
      gl.uniform2f(p.loc('u_texel'), simTexelX, simTexelY);
      gl.uniform1f(p.loc('u_dt'), dt);
      gl.uniform1f(p.loc('u_dissipation'), 0.972);
      drawTo(fbos.vel.write);
      fbos.vel.swap();
    }

    // 7. Advect Dye
    {
      const p = programs.advect!;
      gl.useProgram(p.program);
      bindTex(0, fbos.vel.read.tex);
      bindTex(1, fbos.dye.read.tex);
      gl.uniform1i(p.loc('u_vel'), 0);
      gl.uniform1i(p.loc('u_src'), 1);
      gl.uniform2f(p.loc('u_texel'), simTexelX, simTexelY);
      gl.uniform1f(p.loc('u_dt'), dt);
      gl.uniform1f(p.loc('u_dissipation'), 0.988);
      drawTo(fbos.dye.write);
      fbos.dye.swap();
    }

    // 8. Inject Dye
    {
      const p = programs.dyeInject!;
      gl.useProgram(p.program);
      bindTex(0, fbos.dye.read.tex);
      gl.uniform1i(p.loc('u_dye'), 0);
      gl.uniform2f(p.loc('u_center'), cxNorm, cyNorm);
      gl.uniform1f(p.loc('u_aspect'), aspect);
      gl.uniform1f(p.loc('u_dt'), dt);
      gl.uniform1f(p.loc('u_time'), elapsedTime);
      gl.uniform1f(p.loc('u_radius'), burnRadius);
      gl.uniform1f(p.loc('u_flare'), flareAmount);
      gl.uniform1f(p.loc('u_mode'), modeId);
      gl.uniform1f(p.loc('u_postSmoke'), postSmoke);
      gl.uniform1f(p.loc('u_maxR'), maxR);
      drawTo(fbos.dye.write);
      fbos.dye.swap();
    }

    // 9. HDR Extract + 4-Level Kawase Pyramid
    {
      const pe = programs.bloomExtract!;
      gl.useProgram(pe.program);
      bindTex(0, fbos.dye.read.tex);
      gl.uniform1i(pe.loc('u_dye'), 0);
      gl.uniform2f(pe.loc('u_res'), baseCanvas.width, baseCanvas.height);
      gl.uniform2f(pe.loc('u_center'), cxNorm, cyNorm);
      gl.uniform1f(pe.loc('u_time'), elapsedTime);
      gl.uniform1f(pe.loc('u_radius'), burnRadius);
      gl.uniform1f(pe.loc('u_mode'), modeId);
      gl.uniform1f(pe.loc('u_maxR'), maxR);
      drawTo(fbos.hdr0);

      const pk = programs.kawase!;
      gl.useProgram(pk.program);
      const levels = [fbos.hdr0, fbos.hdr1, fbos.hdr2, fbos.hdr3];
      for (let i = 0; i < 3; i++) {
        bindTex(0, levels[i]!.tex);
        gl.uniform1i(pk.loc('u_tex'), 0);
        gl.uniform2f(pk.loc('u_texel'), 1.0 / levels[i]!.w, 1.0 / levels[i]!.h);
        gl.uniform1f(pk.loc('u_offset'), 1.3 + i * 0.65);
        drawTo(levels[i + 1]!);
      }
    }

    // 10. Foreground HDR Bloom -> hardware blit to bloomCanvas
    {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, glCanvas.width, glCanvas.height);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);

      const p = programs.bloomComp!;
      gl.useProgram(p.program);
      bindTex(0, fbos.hdr0.tex);
      bindTex(1, fbos.hdr1.tex);
      bindTex(2, fbos.hdr2.tex);
      bindTex(3, fbos.hdr3.tex);
      gl.uniform1i(p.loc('u_hdr0'), 0);
      gl.uniform1i(p.loc('u_hdr1'), 1);
      gl.uniform1i(p.loc('u_hdr2'), 2);
      gl.uniform1i(p.loc('u_hdr3'), 3);
      drawTo(null);

      bloomCtx.clearRect(0, 0, bloomCanvas.width, bloomCanvas.height);
      bloomCtx.drawImage(glCanvas, 0, 0, bloomCanvas.width, bloomCanvas.height);
    }

    // 11. Transparent-Interior Burn Edge & Smoke -> hardware blit to baseCanvas
    {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, glCanvas.width, glCanvas.height);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);

      const p = programs.baseComp!;
      gl.useProgram(p.program);
      bindTex(0, fbos.dye.read.tex);
      gl.uniform1i(p.loc('u_dye'), 0);
      gl.uniform2f(p.loc('u_res'), baseCanvas.width, baseCanvas.height);
      gl.uniform2f(p.loc('u_center'), cxNorm, cyNorm);
      gl.uniform1f(p.loc('u_time'), elapsedTime);
      gl.uniform1f(p.loc('u_radius'), burnRadius);
      gl.uniform1f(p.loc('u_mode'), modeId);
      gl.uniform1f(p.loc('u_maxR'), maxR);
      drawTo(null);

      baseCtx.clearRect(0, 0, baseCanvas.width, baseCanvas.height);
      baseCtx.drawImage(glCanvas, 0, 0, baseCanvas.width, baseCanvas.height);
    }
  }

  // ---------- Main Loop ----------
  function tick(now: number) {
    raf = null;
    if (destroyed) return;
    if (document.hidden) return;

    const timelineDt = Math.max(0, (now - lastTs) / 1000);
    const dt = Math.min(0.033, Math.max(0.001, timelineDt));
    lastTs = now;
    elapsedTime += timelineDt;

    const maxR = getMaxCornerDist();
    let modeId = 0.0;

    if (!committed) {
      if (direction === 'to-slack') {
        modeId = 1.0;
        burnClock += timelineDt;
        flareAmount = Math.max(0, flareAmount - dt * 2.2);

        const p = Math.min(1, burnClock / FORWARD_TOTAL);
        const eased = Math.pow(p, 1.72);
        burnRadius = eased * maxR;
        updateWorkspaceClip(burnRadius, maxR);

        if (p > 0.02 && p < 0.94) {
          const emitCount = Math.round((8 + p * 22) * (dt * 60));
          emitAlongBurnRing(Math.min(emitCount, 28), burnRadius, false);
        }

        if (burnClock >= FORWARD_TOTAL) {
          committed = true;
          clipTarget.style.clipPath = '';
          burnRadius = maxR + 0.25;
          flareAmount = 0;
          onCommit();
        }
      } else {
        modeId = 3.0;
        burnClock += timelineDt;

        if (burnClock <= RESTORE_STORM) {
          burnRadius = maxR + 0.08;
          const stormT = burnClock / RESTORE_STORM;
          const stormCount = Math.round((8 + stormT * 20) * (dt * 60));
          for (let i = 0; i < Math.min(stormCount, 26); i++) {
            const sx = Math.random() * width;
            const sy = Math.random() * height;
            const toCx = (burnCenterPx.x - sx) * 0.28;
            const toCy = (burnCenterPx.y - sy) * 0.28;
            spawnParticle(sx, sy, Math.random() < 0.65 ? 'spark' : 'scrap', toCx, toCy - 18);
          }
        } else {
          const p = Math.min(1, (burnClock - RESTORE_STORM) / (RESTORE_TOTAL - RESTORE_STORM));
          const eased = 1.0 - Math.pow(p, 0.88);
          burnRadius = eased * maxR;
          updateWorkspaceClip(burnRadius, maxR);

          if (p < 0.96) {
            const emitCount = Math.round(18 * (1.0 - p * 0.45) * (dt * 60));
            emitAlongBurnRing(Math.min(emitCount, 24), burnRadius, true);
          }
        }

        if (burnClock >= RESTORE_TOTAL) {
          committed = true;
          clipTarget.style.clipPath = `circle(0px at ${burnCenterPx.x.toFixed(1)}px ${burnCenterPx.y.toFixed(1)}px)`;
          burnRadius = 0;
          postSmoke = 0.85;
          onCommit();
        }
      }
    } else {
      tailClock += timelineDt;
      modeId = direction === 'to-slack' ? 2.0 : 0.0;
      postSmoke = Math.max(0, postSmoke - dt * 1.15);
    }

    stepFluidAndRender(dt, modeId, maxR);
    updateAndDrawParticles(dt);

    if (!committed || (tailClock < TAIL_MAX && (particles.length > 0 || postSmoke > 0.02))) {
      raf = requestAnimationFrame(tick);
    } else {
      finishAndCleanup();
    }
  }

  function finishAndCleanup() {
    if (destroyed) return;
    destroy();
    onComplete();
  }

  const onVisibility = () => {
    if (destroyed) return;
    if (document.hidden) {
      if (raf !== null) {
        cancelAnimationFrame(raf);
        raf = null;
      }
    } else {
      lastTs = performance.now();
      if (raf === null) raf = requestAnimationFrame(tick);
    }
  };

  const onContextLost = (e: Event) => {
    e.preventDefault();
    fluidReady = false;
    baseCanvas.dataset.renderer = 'fallback';
    bloomCtx?.clearRect(0, 0, bloomCanvas.width, bloomCanvas.height);
  };

  window.addEventListener('resize', resize);
  document.addEventListener('visibilitychange', onVisibility);
  glCanvas.addEventListener('webglcontextlost', onContextLost);

  lastTs = performance.now();
  raf = requestAnimationFrame(tick);

  function cleanupGpuAndCanvases() {
    if (raf !== null) {
      cancelAnimationFrame(raf);
      raf = null;
    }
    window.removeEventListener('resize', resize);
    document.removeEventListener('visibilitychange', onVisibility);
    glCanvas.removeEventListener('webglcontextlost', onContextLost);
    particles.length = 0;
    clipTarget.style.clipPath = '';

    if (gl) {
      gpu.textures.forEach((t) => gl.deleteTexture(t));
      gpu.framebuffers.forEach((f) => gl.deleteFramebuffer(f));
      gpu.buffers.forEach((b) => gl.deleteBuffer(b));
      gpu.vaos.forEach((v) => gl.deleteVertexArray(v));
      gpu.programs.forEach((p) => gl.deleteProgram(p));
      gpu.shaders.forEach((s) => gl.deleteShader(s));
      gpu.textures.length = 0;
      gpu.framebuffers.length = 0;
      gpu.buffers.length = 0;
      gpu.vaos.length = 0;
      gpu.programs.length = 0;
      gpu.shaders.length = 0;
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    }

    for (const c of [baseCanvas, bloomCanvas, particlesCanvas, glCanvas]) {
      c.width = 1;
      c.height = 1;
    }
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    cleanupGpuAndCanvases();
  }

  function cancel() {
    if (destroyed) return;
    destroyed = true;
    cleanupGpuAndCanvases();
  }

  return { cancel, destroy };
}
