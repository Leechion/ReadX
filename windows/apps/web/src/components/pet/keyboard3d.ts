import * as THREE from 'three';
import {
  getKeyboardLayout,
  resolveKeyByVk,
  resolveReadXKeyFromKuroSpec,
  type KeyboardLayoutId,
  type KeyboardOrientation,
  type KeySpec,
} from './keyboardLayout';
import type { PetRenderKeyInfo } from './petTypes';

export class Spring1D {
  public x: number;
  public v = 0;
  public hz: number;
  public damping: number;

  constructor(x = 0, hz = 2, damping = 0.7) {
    this.x = x;
    this.hz = hz;
    this.damping = damping;
  }

  public step(target: number, dt: number): number {
    const w = 2 * Math.PI * this.hz;
    const n = Math.max(1, Math.ceil(dt * 240));
    const h = dt / n;
    for (let i = 0; i < n; i++) {
      this.v += (w * w * (target - this.x) - 2 * this.damping * w * this.v) * h;
      this.x += this.v * h;
    }
    return this.x;
  }

  public kick(v: number): void {
    this.v += v;
  }

  public set(x: number): void {
    this.x = x;
    this.v = 0;
  }
}

export class Spring3D {
  public x: THREE.Vector3;
  public v = new THREE.Vector3();
  public hz: number;
  public damping: number;

  constructor(x: THREE.Vector3, hz = 3.2, damping = 0.78) {
    this.x = x.clone();
    this.hz = hz;
    this.damping = damping;
  }

  public step(target: THREE.Vector3, dt: number): THREE.Vector3 {
    const w = 2 * Math.PI * this.hz;
    const n = Math.max(1, Math.ceil(dt * 240));
    const h = dt / n;
    for (let i = 0; i < n; i++) {
      this.v.x += (w * w * (target.x - this.x.x) - 2 * this.damping * w * this.v.x) * h;
      this.v.y += (w * w * (target.y - this.x.y) - 2 * this.damping * w * this.v.y) * h;
      this.v.z += (w * w * (target.z - this.x.z) - 2 * this.damping * w * this.v.z) * h;
      this.x.x += this.v.x * h;
      this.x.y += this.v.y * h;
      this.x.z += this.v.z * h;
    }
    return this.x;
  }
}

export const approach = (rate: number, dt: number): number => 1 - Math.exp(-rate * dt);
export const clamp = (v: number, a: number, b: number): number => Math.max(a, Math.min(b, v));
export const mix = (a: number, b: number, t: number): number => a + (b - a) * t;
export const smoothstep = (a: number, b: number, x: number): number => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};

/**
 * Lightweight static BufferGeometry merger (position + normal + optional vertex color)
 * to collapse static multi-mesh props (headset, keyboard chassis, whiskers, mouse seams) into single draw calls.
 */
export function mergeStaticGeometries(
  parts: Array<{ geo: THREE.BufferGeometry; matrix?: THREE.Matrix4; color?: string }>,
): THREE.BufferGeometry {
  let totalVerts = 0;
  let totalIndices = 0;
  let hasColor = false;

  const prepared = parts.map(({ geo, matrix, color }) => {
    const g = geo.clone();
    if (matrix) g.applyMatrix4(matrix);
    if (!g.attributes.normal) g.computeVertexNormals();
    if (color !== undefined) hasColor = true;
    const pos = g.attributes.position!;
    const idx = g.getIndex();
    totalVerts += pos.count;
    totalIndices += idx ? idx.count : pos.count;
    return { g, color };
  });

  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);
  const colors = hasColor ? new Float32Array(totalVerts * 3) : null;
  const indices = totalVerts > 65535 ? new Uint32Array(totalIndices) : new Uint16Array(totalIndices);
  const tmpCol = new THREE.Color();

  let vOffset = 0;
  let iOffset = 0;
  for (const { g, color } of prepared) {
    const pos = g.attributes.position!;
    const nrm = g.attributes.normal!;
    const count = pos.count;
    for (let i = 0; i < count; i++) {
      const dst = (vOffset + i) * 3;
      positions[dst] = pos.getX(i);
      positions[dst + 1] = pos.getY(i);
      positions[dst + 2] = pos.getZ(i);
      normals[dst] = nrm.getX(i);
      normals[dst + 1] = nrm.getY(i);
      normals[dst + 2] = nrm.getZ(i);
    }
    if (colors) {
      tmpCol.set(color ?? '#ffffff');
      for (let i = 0; i < count; i++) {
        const dst = (vOffset + i) * 3;
        colors[dst] = tmpCol.r;
        colors[dst + 1] = tmpCol.g;
        colors[dst + 2] = tmpCol.b;
      }
    }
    const idx = g.getIndex();
    if (idx) {
      for (let i = 0; i < idx.count; i++) {
        indices[iOffset++] = idx.getX(i) + vOffset;
      }
    } else {
      for (let i = 0; i < count; i++) {
        indices[iOffset++] = vOffset + i;
      }
    }
    vOffset += count;
    g.dispose();
  }

  const merged = new THREE.BufferGeometry();
  merged.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  merged.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  if (colors) {
    merged.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  }
  merged.setIndex(new THREE.BufferAttribute(indices, 1));
  return merged;
}

/** Dynamic variable-radius 3D tube rebuilt cleanly in place each frame (zero GC churn, precomputed trig). */
export class TaperTube3D {
  public readonly mesh: THREE.Mesh;
  private readonly n: number;
  private readonly m: number;
  private readonly pts: THREE.Vector3[];
  private readonly cosTable: Float32Array;
  private readonly sinTable: Float32Array;
  private readonly T = new THREE.Vector3();
  private readonly N = new THREE.Vector3();
  private readonly B = new THREE.Vector3();
  private readonly tmp = new THREE.Vector3();

  constructor(segments: number, radial: number, material: THREE.Material, renderOrder = 0) {
    this.n = segments;
    this.m = radial;
    this.cosTable = new Float32Array(radial);
    this.sinTable = new Float32Array(radial);
    for (let j = 0; j < radial; j++) {
      const a = (j / radial) * Math.PI * 2;
      this.cosTable[j] = Math.cos(a);
      this.sinTable[j] = Math.sin(a);
    }

    const geo = new THREE.BufferGeometry();
    const count = (segments + 1) * radial;
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(count * 3), 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(count * 3), 3));
    geo.setAttribute(
      'along',
      new THREE.BufferAttribute(
        Float32Array.from({ length: count }, (_, k) => Math.floor(k / radial) / segments),
        1,
      ),
    );
    const index: number[] = [];
    for (let i = 0; i < segments; i++) {
      for (let j = 0; j < radial; j++) {
        const a = i * radial + j;
        const b = i * radial + ((j + 1) % radial);
        const c = a + radial;
        const d = b + radial;
        index.push(a, b, c, b, d, c);
      }
    }
    geo.setIndex(index);
    this.mesh = new THREE.Mesh(geo, material);
    this.mesh.renderOrder = renderOrder;
    this.mesh.frustumCulled = false;
    this.pts = Array.from({ length: segments + 1 }, () => new THREE.Vector3());
  }

  public update(
    point: (t: number, out: THREE.Vector3) => void,
    radius: (t: number) => number,
    grow: number | ((t: number) => number) = 0,
  ): void {
    const { n, m, pts, cosTable, sinTable, T, N, B, tmp } = this;
    for (let i = 0; i <= n; i++) point(i / n, pts[i]!);
    const posAttr = this.mesh.geometry.attributes.position!;
    const nrmAttr = this.mesh.geometry.attributes.normal!;
    const pos = posAttr.array as Float32Array;
    const nrm = nrmAttr.array as Float32Array;
    const isGrowFn = typeof grow === 'function';
    for (let i = 0; i <= n; i++) {
      T.subVectors(pts[Math.min(n, i + 1)]!, pts[Math.max(0, i - 1)]!).normalize();
      if (i === 0) {
        tmp.set(0, 1, 0);
        if (Math.abs(T.dot(tmp)) > 0.9) tmp.set(1, 0, 0);
        N.crossVectors(T, tmp).normalize();
      } else {
        B.crossVectors(N, T);
        N.crossVectors(T, B).normalize();
      }
      B.crossVectors(T, N).normalize();
      const u = i / n;
      const gVal = isGrowFn ? (grow as (t: number) => number)(u) : (grow as number);
      const r = Math.max(0.0008, radius(u) + gVal);
      const px = pts[i]!.x;
      const py = pts[i]!.y;
      const pz = pts[i]!.z;
      const nx = N.x;
      const ny = N.y;
      const nz = N.z;
      const bx = B.x;
      const by = B.y;
      const bz = B.z;
      for (let j = 0; j < m; j++) {
        const ca = cosTable[j]!;
        const sa = sinTable[j]!;
        const c = ca * r;
        const s = sa * r;
        const k = (i * m + j) * 3;
        pos[k] = px + nx * c + bx * s;
        pos[k + 1] = py + ny * c + by * s;
        pos[k + 2] = pz + nz * c + bz * s;
        nrm[k] = nx * ca + bx * sa;
        nrm[k + 1] = ny * ca + by * sa;
        nrm[k + 2] = nz * ca + bz * sa;
      }
    }
    posAttr.needsUpdate = true;
    nrmAttr.needsUpdate = true;
  }
}

export interface KeyEntry3D {
  spec: KeySpec;
  index: number;
  x: number;
  z: number;
  scaleX: number;
  scaleY: number;
  scaleZ: number;
  down: boolean;
  depth: number;
  glow: number;
}

interface KeyAtlasData {
  tex: THREE.CanvasTexture;
  rects: Map<string, [number, number, number, number]>;
}

const keyAtlasCache = new Map<string, KeyAtlasData>();
const miscTextureCache = new Map<string, THREE.CanvasTexture>();

export type KeyboardTheme = 'cat' | 'ggbond' | 'naiwa';

const GGBOND_GOLD_KEYS = new Set(['tab', 'enter', 'left', 'right']);

function isWarmHeroTheme(theme: KeyboardTheme): boolean {
  return theme === 'ggbond' || theme === 'naiwa';
}

function resolveKeyAccent(spec: KeySpec, theme: KeyboardTheme): 'base' | 'mod' | 'orange' {
  if (isWarmHeroTheme(theme)) {
    if (GGBOND_GOLD_KEYS.has(spec.id)) return 'orange';
    return spec.accent === 'mod' || spec.accent === 'orange' ? 'mod' : 'base';
  }
  return spec.accent === 'orange' ? 'orange' : spec.accent === 'mod' ? 'mod' : 'base';
}

function getKeycapAtlas(
  layoutId: KeyboardLayoutId,
  keys: readonly KeySpec[],
  rotated180: boolean,
  theme: KeyboardTheme = 'cat',
): KeyAtlasData {
  const cacheKey = `${layoutId}|${rotated180 ? 1 : 0}|${theme}`;
  const cached = keyAtlasCache.get(cacheKey);
  if (cached) return cached;

  for (const [oldKey, oldEntry] of keyAtlasCache) {
    if (oldKey !== cacheKey) {
      oldEntry.tex.dispose();
      keyAtlasCache.delete(oldKey);
    }
  }

  const unique: Array<{ key: string; label: string; accent: 'base' | 'mod' | 'orange' }> = [];
  const seen = new Set<string>();
  for (const spec of keys) {
    const accent = resolveKeyAccent(spec, theme);
    const label = spec.id === 'space' ? '' : spec.id === 'esc' ? 'Esc' : spec.label;
    const tk = `${label}|${accent}`;
    if (!seen.has(tk)) {
      seen.add(tk);
      unique.push({ key: tk, label, accent });
    }
  }

  const nonOrange = unique.filter((u) => u.accent !== 'orange');
  const orangeOnly = unique.filter((u) => u.accent === 'orange');

  const CELL = 96;
  const cols = nonOrange.length <= 56 ? 8 : 12;
  const nonOrangeRows = Math.ceil(nonOrange.length / cols);
  const totalRows = Math.max(1, nonOrangeRows + (orangeOnly.length > 0 ? 1 : 0));
  const atlasW = cols * CELL;
  const atlasH = totalRows * CELL;

  const c = document.createElement('canvas');
  c.width = atlasW;
  c.height = atlasH;
  const g = c.getContext('2d')!;
  const warmHero = isWarmHeroTheme(theme);
  g.fillStyle = warmHero ? '#faf6ee' : '#f9f8f3';
  g.fillRect(0, 0, atlasW, atlasH);

  const rects = new Map<string, [number, number, number, number]>();
  const PAD = 7.5;

  const paintTile = (
    item: { key: string; label: string; accent: 'base' | 'mod' | 'orange' },
    col: number,
    row: number,
  ) => {
    const ox = col * CELL;
    const oy = row * CELL;

    const isPixelNaiwa = theme === 'naiwa';
    if (isPixelNaiwa) {
      g.fillStyle = item.accent === 'orange' ? '#ffd228' : item.accent === 'mod' ? '#f5df9c' : '#fff8e2';
      g.fillRect(ox, oy, CELL, CELL);
      g.fillStyle = item.accent === 'orange' ? '#ffe854' : '#ffffff';
      g.fillRect(ox + PAD, oy + PAD, CELL - PAD * 2, 6);
      g.fillStyle = item.accent === 'orange' ? '#d48a10' : '#d6bb78';
      g.fillRect(ox + PAD, oy + CELL - PAD - 6, CELL - PAD * 2, 6);
      g.strokeStyle = '#3e290c';
      g.lineWidth = 4;
      g.strokeRect(ox + PAD + 2, oy + PAD + 2, CELL - PAD * 2 - 4, CELL - PAD * 2 - 4);
    } else {
      if (warmHero) {
        g.fillStyle =
          item.accent === 'orange' ? '#f7c93e' : item.accent === 'mod' ? '#f3ece0' : '#faf7f0';
      } else {
        g.fillStyle =
          item.accent === 'orange' ? '#f2f7f3' : item.accent === 'mod' ? '#edf5ef' : '#ffffff';
      }
      g.fillRect(ox, oy, CELL, CELL);

      const grad = g.createLinearGradient(0, oy + PAD, 0, oy + CELL - PAD);
      grad.addColorStop(0, 'rgba(255,255,255,0.38)');
      grad.addColorStop(
        1,
        warmHero
          ? (item.accent === 'orange' ? 'rgba(176,118,12,0.18)' : 'rgba(165,145,115,0.14)')
          : 'rgba(130,162,140,0.10)',
      );
      g.fillStyle = grad;
      g.fillRect(ox, oy, CELL, CELL);
    }

    if (item.label) {
      g.save();
      g.translate(ox + CELL * 0.5, oy + CELL * 0.5);
      if (rotated180) g.rotate(Math.PI);
      const len = item.label.length;
      const fontSize = len >= 4 ? 22 : len === 3 ? 26 : len === 2 ? 32 : 39;
      g.font = isPixelNaiwa
        ? `700 ${fontSize}px "JetBrains Mono", "Consolas", monospace`
        : `700 ${fontSize}px "Segoe UI", system-ui, sans-serif`;
      g.fillStyle =
        isPixelNaiwa
          ? '#2a1c08'
          : warmHero
            ? (item.accent === 'orange' ? '#4a2e06' : '#40342a')
            : '#2d4539';
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillText(item.label, 0, 1.5);
      g.restore();
    }

    const u0 = (ox + PAD) / atlasW;
    const du = (CELL - PAD * 2) / atlasW;
    const v0 = 1.0 - (oy + CELL - PAD) / atlasH;
    const dv = (CELL - PAD * 2) / atlasH;
    rects.set(item.key, [u0, v0, du, dv]);
  };

  for (let i = 0; i < nonOrange.length; i++) {
    paintTile(nonOrange[i]!, i % cols, Math.floor(i / cols));
  }
  if (orangeOnly.length > 0) {
    const orangeRow = totalRows - 1;
    g.fillStyle = '#f59b2e';
    g.fillRect(0, orangeRow * CELL, atlasW, CELL);
    for (let i = 0; i < orangeOnly.length; i++) {
      paintTile(orangeOnly[i]!, i % cols, orangeRow);
    }
  }

  const tex = new THREE.CanvasTexture(c);
  tex.generateMipmaps = false;
  tex.minFilter = theme === 'naiwa' ? THREE.NearestFilter : THREE.LinearFilter;
  tex.magFilter = theme === 'naiwa' ? THREE.NearestFilter : THREE.LinearFilter;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  const entry: KeyAtlasData = { tex, rects };
  keyAtlasCache.set(cacheKey, entry);
  return entry;
}

export function disposeKeyboardCaches(): void {
  for (const entry of keyAtlasCache.values()) {
    entry.tex.dispose();
  }
  keyAtlasCache.clear();
  for (const tex of miscTextureCache.values()) {
    tex.dispose();
  }
  miscTextureCache.clear();
}

function makeSoftShadowTexture(): THREE.CanvasTexture {
  const hit = miscTextureCache.get('shadow:desk');
  if (hit) return hit;
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 256;
  const g = c.getContext('2d')!;
  const grad = g.createRadialGradient(128, 128, 22, 128, 128, 122);
  grad.addColorStop(0, 'rgba(0, 0, 0, 0.44)');
  grad.addColorStop(0.55, 'rgba(0, 0, 0, 0.20)');
  grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, 256, 256);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  miscTextureCache.set('shadow:desk', tex);
  return tex;
}

function makeMouseLabelTexture(char: 'L' | 'R', rotated180: boolean): THREE.CanvasTexture {
  const key = `mouse:${char}:${rotated180 ? 1 : 0}`;
  const hit = miscTextureCache.get(key);
  if (hit) return hit;
  const c = document.createElement('canvas');
  c.width = 64;
  c.height = 64;
  const g = c.getContext('2d')!;
  g.save();
  g.translate(32, 32);
  if (rotated180) g.rotate(Math.PI);
  g.font = '800 36px "Segoe UI", system-ui, sans-serif';
  g.fillStyle = 'rgba(42, 46, 56, 0.56)';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText(char, 0, 2);
  g.restore();
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  miscTextureCache.set(key, tex);
  return tex;
}

function makeRoundedSlabGeo(w: number, d: number, h: number, r: number, y: number): THREE.ExtrudeGeometry {
  const s = new THREE.Shape();
  const x0 = -w / 2;
  const z0 = -d / 2;
  s.moveTo(x0 + r, z0);
  s.lineTo(x0 + w - r, z0);
  s.quadraticCurveTo(x0 + w, z0, x0 + w, z0 + r);
  s.lineTo(x0 + w, z0 + d - r);
  s.quadraticCurveTo(x0 + w, z0 + d, x0 + w - r, z0 + d);
  s.lineTo(x0 + r, z0 + d);
  s.quadraticCurveTo(x0, z0 + d, x0, z0 + d - r);
  s.lineTo(x0, z0 + r);
  s.quadraticCurveTo(x0, z0, x0 + r, z0);
  const g = new THREE.ExtrudeGeometry(s, { depth: h, bevelEnabled: false, curveSegments: 6 });
  g.rotateX(Math.PI / 2);
  g.translate(0, y + h, 0);
  return g;
}

function createInstancedKeyTopMaterial(atlasTex: THREE.CanvasTexture): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uAtlas: { value: atlasTex },
    },
    vertexShader: `
      attribute vec4 aUvRect;
      attribute vec3 aTint;
      varying vec2 vAtlasUv;
      varying vec3 vTint;
      void main() {
        vAtlasUv = aUvRect.xy + uv * aUvRect.zw;
        vTint = aTint;
        vec4 mvPosition = vec4(position, 1.0);
        #ifdef USE_INSTANCING
          mvPosition = instanceMatrix * mvPosition;
        #endif
        mvPosition = modelViewMatrix * mvPosition;
        gl_Position = projectionMatrix * mvPosition;
      }
    `,
    fragmentShader: `
      uniform sampler2D uAtlas;
      varying vec2 vAtlasUv;
      varying vec3 vTint;
      void main() {
        vec4 texel = texture2D(uAtlas, vAtlasUv);
        gl_FragColor = vec4(texel.rgb * vTint, 1.0);
        #include <colorspace_fragment>
      }
    `,
  });
}

/**
 * Clean 3D desktop mechanical keyboard + cordless split-plate L/R mini mouse:
 * - Matte-charcoal chassis merged into 1 draw call via mergeStaticGeometries
 * - All keycaps rendered with 2 InstancedMeshes + 1 CanvasTexture Atlas
 * - Cordless oval split-plate L/R mini mouse with engraved L/R & dual-color highlight
 */
export class KeyboardAndMouse3D {
  public readonly boardGroup = new THREE.Group();
  public readonly mouseGroup = new THREE.Group();
  public readonly deskGroup = new THREE.Group();

  private readonly capSideGeo: THREE.CylinderGeometry;
  private readonly capTopBaseGeo: THREE.PlaneGeometry;
  private readonly capSideMat = new THREE.MeshBasicMaterial({ color: '#ffffff' });
  private readonly chassisMat = new THREE.MeshBasicMaterial({ vertexColors: true });
  private readonly kbShadowMat: THREE.MeshBasicMaterial;
  private readonly shadowTex = makeSoftShadowTexture();

  private readonly sideColorBase = new THREE.Color('#c8d9cd');
  private readonly sideColorMod = new THREE.Color('#b8cdbf');
  private readonly sideColorOrange = new THREE.Color('#bfd4c5');
  private readonly ggbondSideBase = new THREE.Color('#e6e2da');
  private readonly ggbondSideMod = new THREE.Color('#dcd6ca');
  private readonly ggbondSideGold = new THREE.Color('#d69f1e');
  private readonly whiteColor = new THREE.Color('#ffffff');

  private keys = new Map<string, KeyEntry3D>();
  private keyByIndex: KeyEntry3D[] = [];
  private activeKeys = new Set<KeyEntry3D>();
  private sideInstanced: THREE.InstancedMesh | null = null;
  private topInstanced: THREE.InstancedMesh | null = null;
  private topTintAttr: THREE.InstancedBufferAttribute | null = null;
  private topTintArray: Float32Array | null = null;
  private boardDisposables: Array<{ dispose(): void }> = [];

  private layoutId: KeyboardLayoutId = '65';
  private orientation: KeyboardOrientation = 'cat';
  private theme: KeyboardTheme = 'cat';
  private hitColor = new THREE.Color('#d4f044');
  private rightBtnColor = new THREE.Color('#ff7b3b');
  private boardH = 0.115;
  private capH = 0.056;
  private boardWidth = 2.4;

  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpScale = new THREE.Vector3();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpMat = new THREE.Matrix4();
  private readonly tmpCol = new THREE.Color();

  private readonly mouseShape = new THREE.Group();
  private readonly mouseBodyMat: THREE.MeshBasicMaterial;
  private readonly leftBtnMat: THREE.MeshBasicMaterial;
  private readonly rightBtnMat: THREE.MeshBasicMaterial;
  private readonly wheelMat: THREE.MeshBasicMaterial;
  private readonly mouseLabelLMat: THREE.MeshBasicMaterial;
  private readonly mouseLabelRMat: THREE.MeshBasicMaterial;
  private readonly mouseHome = new THREE.Vector3(-1.16, 0.015, 0.96);
  private readonly mouseOffset = new THREE.Vector3();
  private readonly mouseTarget = new THREE.Vector3();
  private readonly mouseFollow = new Spring3D(new THREE.Vector3(), 5.5, 0.78);
  private leftPress = 0;
  private rightPress = 0;
  private wheelGlow = 0;
  private lastDeskHopY = Number.NaN;

  // 插画同款左上角 OLED 状态屏 + 右上角热咖啡杯
  private readonly oledCanvas: HTMLCanvasElement;
  private readonly oledTex: THREE.CanvasTexture;
  private lastOledKey = '';
  private mugGroup: THREE.Group | null = null;
  private mugBaseY = 0;
  private steamPuffs: THREE.Mesh[] = [];

  constructor(scene: THREE.Scene) {
    this.capSideGeo = new THREE.CylinderGeometry(Math.SQRT1_2 * 0.80, Math.SQRT1_2, 1, 4, 1, true);
    this.capSideGeo.rotateY(Math.PI / 4);
    this.capSideGeo.translate(0, 0.5, 0);

    this.capTopBaseGeo = new THREE.PlaneGeometry(0.80, 0.80);
    this.capTopBaseGeo.rotateX(-Math.PI / 2);
    this.capTopBaseGeo.translate(0, 1.0, 0);

    this.kbShadowMat = new THREE.MeshBasicMaterial({
      map: this.shadowTex,
      transparent: true,
      depthWrite: false,
      opacity: 0.72,
    });

    this.oledCanvas = document.createElement('canvas');
    this.oledCanvas.width = 192;
    this.oledCanvas.height = 52;
    this.oledTex = new THREE.CanvasTexture(this.oledCanvas);
    this.oledTex.colorSpace = THREE.SRGBColorSpace;
    this.updateOled(false, undefined);

    this.boardGroup.position.set(0.24, 0.015, 1.08);
    this.boardGroup.rotation.set(0.06, -0.042, 0);
    this.boardGroup.userData.petZone = 'desk';
    this.deskGroup.add(this.boardGroup);

    // Cordless Oval Split-Plate Mini Mouse
    this.mouseGroup.position.copy(this.mouseHome);
    this.mouseGroup.userData.petZone = 'desk';
    this.mouseShape.rotation.y = -0.10;
    this.mouseGroup.add(this.mouseShape);

    const MW = 0.165;
    const MH = 0.098;
    const ML = 0.228;
    const domeGeo = new THREE.SphereGeometry(1, 28, 16, 0, Math.PI * 2, 0, Math.PI / 2);
    const q = domeGeo.attributes.position!;
    const colors: number[] = [];
    const topC = new THREE.Color('#f7f7f2');
    const sideC = new THREE.Color('#cbc8be');
    const c = new THREE.Color();
    for (let i = 0; i < q.count; i++) {
      const x = q.getX(i);
      const y = q.getY(i);
      const z = q.getZ(i);
      q.setXYZ(i, x * (1 - 0.07 * z), y * (1 - 0.12 * z), z);
      c.copy(sideC).lerp(topC, smoothstep(0.08, 0.76, y));
      colors.push(c.r, c.g, c.b);
    }
    domeGeo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));

    const mouseShadow = new THREE.Mesh(
      new THREE.PlaneGeometry(MW * 3.1, ML * 2.8),
      new THREE.MeshBasicMaterial({ map: this.shadowTex, transparent: true, depthWrite: false, opacity: 0.78 }),
    );
    mouseShadow.rotation.x = -Math.PI / 2;
    mouseShadow.position.set(0, 0.002, 0.012);

    const baseSkirt = new THREE.Mesh(
      new THREE.CylinderGeometry(MW * 0.96, MW * 0.92, 0.018, 24),
      new THREE.MeshBasicMaterial({ color: '#b7b5ac' }),
    );
    baseSkirt.scale.set(1, 1, ML / MW);
    baseSkirt.position.y = 0.008;

    this.mouseBodyMat = new THREE.MeshBasicMaterial({ vertexColors: true, color: '#ffffff' });
    const dome = new THREE.Mesh(domeGeo, this.mouseBodyMat);
    dome.scale.set(MW, MH, ML);
    dome.position.y = 0.012;

    const onTop = (x: number, z: number) =>
      0.012 +
      MH *
        (1 - (0.12 * z) / ML) *
        Math.sqrt(Math.max(0, 1 - (x / (MW * (1 - (0.07 * z) / ML))) ** 2 - (z / ML) ** 2));

    const seamMat = new THREE.MeshBasicMaterial({ color: '#8e9099', depthTest: true });
    const vSeam = new TaperTube3D(12, 4, seamMat, 6);
    vSeam.update(
      (t, out) => {
        const z = mix(-0.01, ML * 0.95, t);
        out.set(0, onTop(0, z) + 0.003, z);
      },
      () => 0.0038,
    );
    const hSeam = new TaperTube3D(14, 4, seamMat, 6);
    hSeam.update(
      (t, out) => {
        const x = mix(-MW * 0.94, MW * 0.94, t);
        const z = -0.01 + 0.012 * Math.cos(Math.PI * (t - 0.5));
        out.set(x, onTop(x, z) + 0.003, z);
      },
      () => 0.0036,
    );
    const mergedSeamsGeo = mergeStaticGeometries([
      { geo: vSeam.mesh.geometry },
      { geo: hSeam.mesh.geometry },
    ]);
    vSeam.mesh.geometry.dispose();
    hSeam.mesh.geometry.dispose();
    const seamsMesh = new THREE.Mesh(mergedSeamsGeo, seamMat);
    seamsMesh.renderOrder = 6;

    this.wheelMat = new THREE.MeshBasicMaterial({ color: '#555966', depthTest: true });
    const wheel = new THREE.Mesh(new THREE.SphereGeometry(1, 14, 8), this.wheelMat);
    wheel.scale.set(0.016, 0.013, 0.036);
    wheel.position.set(0, onTop(0, ML * 0.44) + 0.005, ML * 0.44);
    wheel.renderOrder = 7;

    const makeBtnPatch = (sideSign: -1 | 1) => {
      const geo = new THREE.PlaneGeometry(1, 1, 8, 8);
      const pos = geo.attributes.position!;
      for (let i = 0; i < pos.count; i++) {
        const u = pos.getX(i) + 0.5;
        const v = pos.getY(i) + 0.5;
        const ang = (1 - v) * (Math.PI * 0.46);
        const rad = 0.08 + u * 0.85;
        const x = sideSign * Math.max(0.010, Math.cos(ang) * rad * MW * 0.92);
        const z = Math.max(0.004, Math.sin(ang) * rad * ML * 0.92);
        pos.setXYZ(i, x, onTop(x, z) + 0.004, z);
      }
      geo.computeVertexNormals();
      return geo;
    };

    this.leftBtnMat = new THREE.MeshBasicMaterial({
      color: '#d4f044',
      transparent: true,
      opacity: 0,
      depthTest: true,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    const leftBtn = new THREE.Mesh(makeBtnPatch(1), this.leftBtnMat);
    leftBtn.renderOrder = 5;
    leftBtn.visible = false;

    this.rightBtnMat = new THREE.MeshBasicMaterial({
      color: '#ff7b3b',
      transparent: true,
      opacity: 0,
      depthTest: true,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    const rightBtn = new THREE.Mesh(makeBtnPatch(-1), this.rightBtnMat);
    rightBtn.renderOrder = 5;
    rightBtn.visible = false;

    this.mouseLabelLMat = new THREE.MeshBasicMaterial({
      map: makeMouseLabelTexture('L', true),
      transparent: true,
      depthTest: true,
      depthWrite: false,
    });
    this.mouseLabelRMat = new THREE.MeshBasicMaterial({
      map: makeMouseLabelTexture('R', true),
      transparent: true,
      depthTest: true,
      depthWrite: false,
    });
    const lblGeo = new THREE.PlaneGeometry(0.068, 0.068);
    lblGeo.rotateX(-Math.PI / 2);
    const lblL = new THREE.Mesh(lblGeo, this.mouseLabelLMat);
    lblL.position.set(MW * 0.42, onTop(MW * 0.42, ML * 0.48) + 0.009, ML * 0.48);
    lblL.renderOrder = 8;
    const lblR = new THREE.Mesh(lblGeo, this.mouseLabelRMat);
    lblR.position.set(-MW * 0.42, onTop(-MW * 0.42, ML * 0.48) + 0.009, ML * 0.48);
    lblR.renderOrder = 8;

    this.mouseShape.add(
      mouseShadow,
      baseSkirt,
      dome,
      leftBtn,
      rightBtn,
      seamsMesh,
      wheel,
      lblL,
      lblR,
    );
    this.mouseShape.userData.leftBtn = leftBtn;
    this.mouseShape.userData.rightBtn = rightBtn;
    this.deskGroup.add(this.mouseGroup);

    scene.add(this.deskGroup);
    this.rebuildBoard('65', 'cat');
  }

  public setAccentColors(primaryHex: string, rightHex: string): void {
    this.hitColor.set(primaryHex);
    this.rightBtnColor.set(rightHex);
    this.leftBtnMat.color.set(primaryHex);
    this.rightBtnMat.color.set(rightHex);
  }

  public setStyle(style: '3d' | '2d'): void {
    const is3D = style === '3d';
    this.mouseBodyMat.vertexColors = is3D;
    this.mouseBodyMat.color.set(is3D ? '#ffffff' : '#f4f4f0');
    this.mouseBodyMat.needsUpdate = true;
  }

  public rebuildBoard(
    layoutId: KeyboardLayoutId,
    orientation: KeyboardOrientation,
    theme: KeyboardTheme = this.theme,
  ): void {
    if (this.sideInstanced && this.layoutId === layoutId && this.orientation === orientation && this.theme === theme) {
      return;
    }

    this.layoutId = layoutId;
    this.orientation = orientation;
    this.theme = theme;
    this.keys.clear();
    this.keyByIndex = [];
    this.activeKeys.clear();

    while (this.boardGroup.children.length > 0) {
      this.boardGroup.remove(this.boardGroup.children[0]!);
    }
    for (const d of this.boardDisposables) {
      d.dispose();
    }
    this.boardDisposables.length = 0;

    const layout = getKeyboardLayout(layoutId);
    const isCatFacing = orientation === 'cat';
    const isGgbond = isWarmHeroTheme(theme);

    this.mouseShape.rotation.y = -0.10;
    this.mouseLabelLMat.map = makeMouseLabelTexture('L', true);
    this.mouseLabelRMat.map = makeMouseLabelTexture('R', true);
    this.mouseLabelLMat.needsUpdate = true;
    this.mouseLabelRMat.needsUpdate = true;

    const U = 0.150;
    const CAP = U * 0.87;
    const W = layout.totalUnits * U + 0.16;
    const D = isGgbond ? layout.totalRows * U + 0.15 : layout.totalRows * U + 0.28;
    const keyOffsetZ = isGgbond ? 0.0 : 0.058;
    this.boardWidth = W;
    this.boardH = 0.112;
    this.capH = 0.056;

    this.boardGroup.position.set(isGgbond ? 0.18 : 0.18, 0.015, isGgbond ? 0.96 : 1.06);
    this.boardGroup.rotation.set(isGgbond ? 0.09 : 0.06, isGgbond ? -0.02 : -0.042, 0);
    this.mouseHome.set(isGgbond ? -1.24 : -1.22, 0.015, isGgbond ? 0.92 : 0.96);

    const kbShadowGeo = new THREE.PlaneGeometry(W * 1.18, D * 1.38);
    const kbShadow = new THREE.Mesh(kbShadowGeo, this.kbShadowMat);
    kbShadow.rotation.x = -Math.PI / 2;
    kbShadow.position.set(0, 0.002, 0.025);
    this.boardDisposables.push(kbShadowGeo);

    const baseGeo = makeRoundedSlabGeo(W, D, this.boardH, 0.072, 0);
    const bezelGeo = makeRoundedSlabGeo(W - 0.016, D - 0.016, 0.014, 0.064, this.boardH - 0.008);
    const plateGeo = makeRoundedSlabGeo(W - 0.068, layout.totalRows * U + 0.05, 0.008, 0.044, this.boardH + 0.004);
    plateGeo.translate(0, 0, keyOffsetZ);
    const chassisGeo = mergeStaticGeometries(
      isGgbond
        ? [
            { geo: baseGeo, color: '#1d2024' },
            { geo: bezelGeo, color: '#f0c43c' },
            { geo: plateGeo, color: '#ead27c' },
          ]
        : [
            { geo: baseGeo, color: '#b4cebc' },
            { geo: bezelGeo, color: '#dcebe0' },
            { geo: plateGeo, color: '#c4dbca' },
          ],
    );
    baseGeo.dispose();
    bezelGeo.dispose();
    plateGeo.dispose();
    const chassisMesh = new THREE.Mesh(chassisGeo, this.chassisMat);
    chassisMesh.userData.petZone = 'desk';
    this.boardDisposables.push(chassisGeo);
    this.boardGroup.add(kbShadow, chassisMesh);

    if (isGgbond) {
      this.mugGroup = null;
      this.steamPuffs = [];
    } else {
      // 左上角深绿 OLED 状态屏（在朝向猫视角时位于左上方，即 x=+W*0.33, z=-D*0.38）
      const oledGeo = new THREE.PlaneGeometry(0.42, 0.11);
      oledGeo.rotateX(-Math.PI / 2);
      const oledMat = new THREE.MeshBasicMaterial({ map: this.oledTex });
      const oledMesh = new THREE.Mesh(oledGeo, oledMat);
      oledMesh.position.set(isCatFacing ? W * 0.34 : -W * 0.34, this.boardH + 0.022, -D * 0.40);
      if (isCatFacing) oledMesh.rotation.y = Math.PI;
      this.boardDisposables.push(oledGeo, oledMat);
      this.boardGroup.add(oledMesh);

      // 右上角热咖啡杯（在朝向猫视角时位于右上方 x=-W*0.36, z=-D*0.41）
      this.mugGroup = new THREE.Group();
      this.mugBaseY = this.boardH + 0.020;
      this.mugGroup.position.set(isCatFacing ? -W * 0.37 : W * 0.37, this.mugBaseY, -D * 0.40);
      const cupGeo = new THREE.CylinderGeometry(0.115, 0.095, 0.13, 18);
      cupGeo.translate(0, 0.065, 0);
      const cupMat = new THREE.MeshBasicMaterial({ color: '#f7efe4' });
      const cupMesh = new THREE.Mesh(cupGeo, cupMat);
      const coffeeGeo = new THREE.CircleGeometry(0.095, 16);
      coffeeGeo.rotateX(-Math.PI / 2);
      coffeeGeo.translate(0, 0.132, 0);
      const coffeeMat = new THREE.MeshBasicMaterial({ color: '#9c6b45' });
      const coffeeMesh = new THREE.Mesh(coffeeGeo, coffeeMat);
      const handleGeo = new THREE.TorusGeometry(0.042, 0.013, 8, 14, Math.PI);
      handleGeo.rotateZ(-Math.PI / 2);
      handleGeo.translate(isCatFacing ? -0.112 : 0.112, 0.068, 0);
      const handleMat = new THREE.MeshBasicMaterial({ color: '#2b332e' });
      const handleMesh = new THREE.Mesh(handleGeo, handleMat);
      this.mugGroup.add(cupMesh, coffeeMesh, handleMesh);

      this.steamPuffs = [];
      const steamMat = new THREE.MeshBasicMaterial({ color: '#ffffff', transparent: true, opacity: 0.45, depthWrite: false });
      const steamGeo = new THREE.SphereGeometry(0.022, 8, 8);
      for (let sIdx = 0; sIdx < 3; sIdx++) {
        const puff = new THREE.Mesh(steamGeo, steamMat);
        puff.position.set((sIdx - 1) * 0.025, 0.16 + sIdx * 0.04, 0);
        this.mugGroup.add(puff);
        this.steamPuffs.push(puff);
      }
      this.boardDisposables.push(cupGeo, cupMat, coffeeGeo, coffeeMat, handleGeo, handleMat, steamGeo, steamMat);
      this.boardGroup.add(this.mugGroup);
    }

    const keyCount = layout.keys.length;
    const atlas = getKeycapAtlas(layoutId, layout.keys, isCatFacing, theme);

    const sideInst = new THREE.InstancedMesh(this.capSideGeo, this.capSideMat, keyCount);
    sideInst.frustumCulled = false;
    sideInst.userData.petZone = 'desk';

    const topGeo = this.capTopBaseGeo.clone();
    const uvRects = new Float32Array(keyCount * 4);
    const tints = new Float32Array(keyCount * 3);
    const uvAttr = new THREE.InstancedBufferAttribute(uvRects, 4);
    const tintAttr = new THREE.InstancedBufferAttribute(tints, 3);
    tintAttr.setUsage(THREE.DynamicDrawUsage);
    topGeo.setAttribute('aUvRect', uvAttr);
    topGeo.setAttribute('aTint', tintAttr);

    const topMat = createInstancedKeyTopMaterial(atlas.tex);
    const topInst = new THREE.InstancedMesh(topGeo, topMat, keyCount);
    topInst.frustumCulled = false;
    topInst.userData.petZone = 'desk';
    this.boardDisposables.push(topGeo, topMat);

    const sideBase = isGgbond ? this.ggbondSideBase : this.sideColorBase;
    const sideMod = isGgbond ? this.ggbondSideMod : this.sideColorMod;
    const sideOrange = isGgbond ? this.ggbondSideGold : this.sideColorOrange;

    const baseY = this.boardH + 0.008;
    for (let i = 0; i < keyCount; i++) {
      const spec = layout.keys[i]!;
      const rY = spec.rowY ?? spec.row;
      const rSpan = spec.rowSpan ?? 1;
      const uCenter = spec.uStart + spec.uWidth * 0.5;
      const rCenter = rY + rSpan * 0.5;

      const screenU = isCatFacing ? layout.totalUnits - uCenter : uCenter;
      const screenR = isCatFacing ? layout.totalRows - rCenter : rCenter;

      const x = (screenU - layout.totalUnits * 0.5) * U;
      const z = (screenR - layout.totalRows * 0.5) * U + keyOffsetZ;
      const scaleX = Math.max(0.06, spec.uWidth * U - (U - CAP));
      const scaleY = this.capH;
      const scaleZ = Math.max(0.06, rSpan * U - (U - CAP));

      this.tmpPos.set(x, baseY, z);
      this.tmpScale.set(scaleX, scaleY, scaleZ);
      this.tmpMat.compose(this.tmpPos, this.tmpQuat, this.tmpScale);
      sideInst.setMatrixAt(i, this.tmpMat);
      topInst.setMatrixAt(i, this.tmpMat);

      const accent = resolveKeyAccent(spec, theme);
      sideInst.setColorAt(
        i,
        accent === 'orange' ? sideOrange : accent === 'mod' ? sideMod : sideBase,
      );

      const legendText = spec.id === 'space' ? '' : spec.id === 'esc' ? 'Esc' : spec.label;
      const rect = atlas.rects.get(`${legendText}|${accent}`) ?? [0, 0, 0.1, 0.1];
      uvRects[i * 4] = rect[0];
      uvRects[i * 4 + 1] = rect[1];
      uvRects[i * 4 + 2] = rect[2];
      uvRects[i * 4 + 3] = rect[3];

      tints[i * 3] = 1;
      tints[i * 3 + 1] = 1;
      tints[i * 3 + 2] = 1;

      const entry: KeyEntry3D = {
        spec,
        index: i,
        x,
        z,
        scaleX,
        scaleY,
        scaleZ,
        down: false,
        depth: 0,
        glow: 0,
      };
      this.keys.set(spec.id, entry);
      this.keyByIndex[i] = entry;
    }

    sideInst.instanceMatrix.needsUpdate = true;
    if (sideInst.instanceColor) sideInst.instanceColor.needsUpdate = true;
    topInst.instanceMatrix.needsUpdate = true;
    this.sideInstanced = sideInst;
    this.topInstanced = topInst;
    this.topTintAttr = tintAttr;
    this.topTintArray = tints;
    this.boardGroup.add(sideInst, topInst);

    this.deskGroup.updateMatrixWorld(false);
    this.boardGroup.updateMatrixWorld(false);
  }

  public getLayoutId(): KeyboardLayoutId {
    return this.layoutId;
  }

  public getOrientation(): KeyboardOrientation {
    return this.orientation;
  }

  public getBoardWidth(): number {
    return this.boardWidth;
  }

  public resolveKey(vk: number): KeyEntry3D | null {
    const spec = resolveKeyByVk(vk, this.layoutId);
    if (!spec) return null;
    return this.keys.get(spec.id) || null;
  }

  public getKeyById(id: string): KeyEntry3D | null {
    return this.keys.get(id) || null;
  }

  public setKeyDown(id: string, down: boolean): void {
    const k = this.keys.get(id);
    if (!k) return;
    if (k.down !== down) {
      k.down = down;
      this.activeKeys.add(k);
    } else if (down) {
      this.activeKeys.add(k);
    }
  }

  public releaseAllKeys(): void {
    for (const k of this.keys.values()) {
      if (k.down) {
        k.down = false;
        this.activeKeys.add(k);
      }
    }
  }

  public keyTopWorld(id: string, out = new THREE.Vector3()): THREE.Vector3 {
    const k = this.keys.get(id);
    this.deskGroup.updateMatrixWorld(false);
    this.boardGroup.updateMatrixWorld(false);
    if (!k) return out.set(0.24, this.boardH + this.capH, 1.08);
    return out
      .set(k.x, this.boardH + 0.008 + this.capH - k.depth, k.z)
      .applyMatrix4(this.boardGroup.matrixWorld);
  }

  public isRightEdgeTailKey(id: string): boolean {
    const k = this.keys.get(id);
    if (!k) return false;
    return k.x >= this.boardWidth * 0.22;
  }

  public raycastKeycap(raycaster: THREE.Raycaster): PetRenderKeyInfo | null {
    if (!this.deskGroup.visible || !this.topInstanced) return null;
    const hits = raycaster.intersectObject(this.topInstanced, false);
    if (hits.length === 0) return null;
    const instanceId = hits[0]!.instanceId;
    if (instanceId === undefined) return null;
    const entry = this.keyByIndex[instanceId];
    if (!entry) return null;
    return resolveReadXKeyFromKuroSpec(entry.spec);
  }

  public setMouseNormalized(nx: number, ny: number): void {
    this.mouseTarget.set((nx - 0.5) * 0.22, 0, (ny - 0.5) * 0.14);
  }

  public pulseScrollWheel(): void {
    this.wheelGlow = 1;
  }

  public mouseTopWorld(out = new THREE.Vector3()): THREE.Vector3 {
    this.deskGroup.updateMatrixWorld(false);
    this.mouseGroup.updateMatrixWorld(false);
    this.mouseShape.updateMatrixWorld(false);
    return out.set(0, 0.115, -0.05).applyMatrix4(this.mouseShape.matrixWorld);
  }

  public update(
    dt: number,
    leftDown: boolean,
    rightDown: boolean,
    deskHopY: number,
    focusRunning = false,
    focusClock?: string,
    drinkMood = false,
    elapsedSec = 0,
  ): void {
    if (deskHopY !== this.lastDeskHopY) {
      this.deskGroup.position.y = deskHopY;
      this.lastDeskHopY = deskHopY;
    }

    this.updateOled(focusRunning, focusClock);
    if (this.mugGroup) {
      const mugLift = drinkMood ? Math.sin(elapsedSec * 12) * 0.035 + 0.06 : 0;
      this.mugGroup.position.y = this.mugBaseY + mugLift;
      this.mugGroup.rotation.z = drinkMood ? Math.sin(elapsedSec * 14) * 0.14 : 0;
      this.steamPuffs.forEach((puff, idx) => {
        const ph = (elapsedSec * 0.75 + idx * 0.33) % 1;
        puff.position.y = 0.15 + ph * 0.16;
        puff.position.x = Math.sin(elapsedSec * 3.0 + idx * 2.1) * 0.022;
        puff.scale.setScalar(0.65 + ph * 0.75);
      });
    }

    if (this.activeKeys.size > 0 && this.sideInstanced && this.topInstanced && this.topTintAttr && this.topTintArray) {
      let matrixDirty = false;
      let tintDirty = false;
      const baseY = this.boardH + 0.008;
      const kDownDepth = approach(62, dt);
      const kUpDepth = approach(24, dt);
      const kDownGlow = approach(44, dt);
      const kUpGlow = approach(6.5, dt);

      for (const k of this.activeKeys) {
        const targetDepth = k.down ? 0.032 : 0;
        k.depth += (targetDepth - k.depth) * (k.down ? kDownDepth : kUpDepth);
        k.glow += ((k.down ? 1 : 0) - k.glow) * (k.down ? kDownGlow : kUpGlow);

        const settled = !k.down && k.depth < 0.00025 && k.glow < 0.002;
        if (settled) {
          k.depth = 0;
          k.glow = 0;
          this.activeKeys.delete(k);
        }

        this.tmpPos.set(k.x, baseY - k.depth, k.z);
        this.tmpScale.set(k.scaleX, k.scaleY, k.scaleZ);
        this.tmpMat.compose(this.tmpPos, this.tmpQuat, this.tmpScale);
        this.sideInstanced.setMatrixAt(k.index, this.tmpMat);
        this.topInstanced.setMatrixAt(k.index, this.tmpMat);
        matrixDirty = true;

        this.tmpCol.copy(this.whiteColor).lerp(this.hitColor, k.glow * 0.90);
        const off = k.index * 3;
        this.topTintArray[off] = this.tmpCol.r;
        this.topTintArray[off + 1] = this.tmpCol.g;
        this.topTintArray[off + 2] = this.tmpCol.b;
        tintDirty = true;
      }

      if (matrixDirty) {
        this.sideInstanced.instanceMatrix.needsUpdate = true;
        this.topInstanced.instanceMatrix.needsUpdate = true;
      }
      if (tintDirty) {
        this.topTintAttr.needsUpdate = true;
      }
    }

    this.mouseTarget.multiplyScalar(1 - approach(1.6, dt));
    this.mouseOffset.copy(this.mouseFollow.step(this.mouseTarget, dt));
    this.mouseGroup.position.copy(this.mouseHome).add(this.mouseOffset);

    this.leftPress += ((leftDown ? 1 : 0) - this.leftPress) * approach(32, dt);
    this.rightPress += ((rightDown ? 1 : 0) - this.rightPress) * approach(32, dt);
    if (this.leftPress < 0.002 && !leftDown) this.leftPress = 0;
    if (this.rightPress < 0.002 && !rightDown) this.rightPress = 0;
    this.wheelGlow = Math.max(0, this.wheelGlow - dt * 3.8);

    const leftBtn = this.mouseShape.userData.leftBtn as THREE.Mesh | undefined;
    const rightBtn = this.mouseShape.userData.rightBtn as THREE.Mesh | undefined;
    this.leftBtnMat.opacity = 0.88 * this.leftPress;
    this.rightBtnMat.opacity = 0.88 * this.rightPress;
    if (leftBtn) leftBtn.visible = this.leftPress > 0.005;
    if (rightBtn) rightBtn.visible = this.rightPress > 0.005;

    this.wheelMat.color.set('#555966').lerp(this.hitColor, this.wheelGlow);

    const anyPress = Math.max(this.leftPress, this.rightPress);
    this.mouseShape.scale.set(1 + 0.03 * anyPress, 1 - 0.10 * anyPress, 1);
  }

  private updateOled(focusRunning: boolean, focusClock?: string): void {
    const key = focusRunning && focusClock ? `F:${focusClock}` : 'IDLE';
    if (key === this.lastOledKey) return;
    this.lastOledKey = key;

    const ctx = this.oledCanvas.getContext('2d');
    if (!ctx) return;
    ctx.fillStyle = '#254d3b';
    ctx.fillRect(0, 0, 192, 52);
    ctx.strokeStyle = '#14261e';
    ctx.lineWidth = 4;
    ctx.strokeRect(2, 2, 188, 48);

    if (focusRunning && focusClock) {
      ctx.fillStyle = '#e7f8ee';
      ctx.font = '700 28px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(focusClock, 96, 27);
    } else {
      ctx.fillStyle = '#7ce8a8';
      ctx.beginPath();
      ctx.arc(30, 26, 10, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = 'rgba(205, 238, 218, 0.78)';
      ctx.fillRect(52, 18, 114, 7);
      ctx.fillRect(52, 30, 78, 5);
    }
    this.oledTex.needsUpdate = true;
  }

  public dispose(): void {
    this.oledTex.dispose();
    this.deskGroup.traverse((obj: THREE.Object3D) => {
      const mesh = obj as THREE.Mesh;
      if (mesh.geometry) mesh.geometry.dispose();
      const mat = mesh.material;
      if (Array.isArray(mat)) {
        for (const m of mat) m.dispose();
      } else if (mat) {
        mat.dispose();
      }
    });
    for (const d of this.boardDisposables) {
      d.dispose();
    }
    this.boardDisposables.length = 0;
    this.capSideGeo.dispose();
    this.capTopBaseGeo.dispose();
    this.capSideMat.dispose();
    this.chassisMat.dispose();
    this.kbShadowMat.dispose();
    disposeKeyboardCaches();
  }
}
