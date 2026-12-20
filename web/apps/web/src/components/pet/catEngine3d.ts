import * as THREE from 'three';
import type { PetAccessory, PetPeekEdge, PetSkinId } from '@cbct/shared';
import {
  resolveCatContour,
  skinConfigForReadX,
  type CatContourResolved,
  type CatEarShape,
  type CatSkinConfig,
} from './catSkins';
import {
  FurShaderSystem,
  resolveFurPalette3D,
  type FurPalette3D,
  type RenderStyle3D,
} from './furShader3d';
import {
  KeyboardAndMouse3D,
  Spring1D,
  Spring3D,
  TaperTube3D,
  approach,
  clamp,
  mergeStaticGeometries,
  mix,
  smoothstep,
} from './keyboard3d';
import { resolveKuroKeyIdFromReadX } from './keyboardLayout';
import type { PetHitZone, PetRenderKeyInfo, PetRenderState } from './petTypes';
import { GgbondRig3D } from './ggbondModel3d';
import { NaiwaRig3D } from './naiwaModel3d';
import type { CustomSpriteRig3D } from './spriteRig3d';

export { Spring1D, Spring3D, TaperTube3D };

export const EYE_MAX_RX = 0.175;
export const EYE_MAX_RY = 0.160;
const Z_SCALE = 0.82;
const BODY_H = 1.98;
const HEAD_CY = 1.56;

interface PawTrack3D {
  side: -1 | 1;
  pos: THREE.Vector3;
  from: THREE.Vector3;
  last: THREE.Vector3;
  spring: Spring3D;
  keyId: string | null;
  t0: number;
  dur: number;
  down: boolean;
  lastActive: number;
  tuckWeight: number;
}

interface Popup3D {
  keyId: string;
  sprite: THREE.Sprite;
  baseW: number;
  baseH: number;
  t0: number;
  upAt: number | null;
  side: -1 | 1;
}

interface Fx3D {
  sprite: THREE.Sprite;
  kind: 'bang' | 'dust' | 'z' | 'heart' | 'sparkle' | 'sneeze' | 'drop' | 'anger' | 'note';
  vel: THREE.Vector3;
  t0: number;
  dur: number;
  size: number;
  baseX: number;
}

interface IdleAct3D {
  kind: 'tilt' | 'ear' | 'slowBlink' | 'look' | 'tail' | 'doze' | 'yawn' | 'stretch' | 'groom' | 'knead';
  t0: number;
  dur: number;
  side: -1 | 1;
}

interface SimpleLimb3D {
  fill: TaperTube3D;
  caps: THREE.Mesh[];
  update(point: (t: number, out: THREE.Vector3) => void, radius: (t: number) => number): void;
}

function createCapGeometry(along: number): THREE.SphereGeometry {
  const geo = new THREE.SphereGeometry(1, 10, 8);
  const count = geo.attributes.position!.count;
  geo.setAttribute('along', new THREE.BufferAttribute(new Float32Array(count).fill(along), 1));
  return geo;
}

function createCleanLimb(
  parent: THREE.Object3D,
  opts: {
    segments: number;
    radial: number;
    fill: THREE.Material;
    capGeoStart: THREE.BufferGeometry;
    capGeoEnd: THREE.BufferGeometry;
    order?: number;
    capStart?: boolean;
    capEnd?: boolean;
  },
): SimpleLimb3D {
  const order = opts.order ?? 0;
  const fill = new TaperTube3D(opts.segments, opts.radial, opts.fill, order);
  parent.add(fill.mesh);

  const caps: THREE.Mesh[] = [];
  const capTs: number[] = [];
  if (opts.capStart !== false) capTs.push(0);
  if (opts.capEnd !== false) capTs.push(1);
  for (let i = 0; i < capTs.length; i++) {
    const cap = new THREE.Mesh(capTs[i]! >= 1 ? opts.capGeoEnd : opts.capGeoStart, opts.fill);
    cap.renderOrder = order;
    parent.add(cap);
    caps.push(cap);
  }
  const tmp = new THREE.Vector3();

  return {
    fill,
    caps,
    update(point, radius) {
      fill.update(point, radius);
      capTs.forEach((t, idx) => {
        point(t, tmp);
        const r = Math.max(0.002, radius(t));
        caps[idx]!.position.copy(tmp);
        caps[idx]!.scale.setScalar(r);
      });
    },
  };
}

function withTowardEye(mat: THREE.Material, lift: number): THREE.Material {
  mat.onBeforeCompile = (s) => {
    s.vertexShader = s.vertexShader.replace(
      '#include <project_vertex>',
      `vec4 mvPosition = vec4(transformed, 1.0);
      #ifdef USE_INSTANCING
        mvPosition = instanceMatrix * mvPosition;
      #endif
      mvPosition = modelViewMatrix * mvPosition;
      mvPosition.xyz -= normalize(mvPosition.xyz) * ${lift.toFixed(4)};
      gl_Position = projectionMatrix * mvPosition;`,
    );
  };
  return mat;
}

const spriteTexCache = new Map<string, { tex: THREE.CanvasTexture; aspect: number }>();
const MAX_POPUP_TEX_CACHE = 48;

function disposeSpriteTexCache(): void {
  for (const entry of spriteTexCache.values()) {
    entry.tex.dispose();
  }
  spriteTexCache.clear();
}

function getPopupTexture(text: string, warmGold = false): { tex: THREE.CanvasTexture; aspect: number } {
  const key = `pop:${warmGold ? 'g:' : ''}${text}`;
  const hit = spriteTexCache.get(key);
  if (hit) return hit;

  if (spriteTexCache.size >= MAX_POPUP_TEX_CACHE) {
    for (const [oldKey, oldEntry] of spriteTexCache) {
      if (oldKey.startsWith('pop:')) {
        oldEntry.tex.dispose();
        spriteTexCache.delete(oldKey);
        break;
      }
    }
  }

  const h = 110;
  const font = '800 48px "Segoe UI", system-ui, sans-serif';
  const probe = document.createElement('canvas').getContext('2d')!;
  probe.font = font;
  const w = Math.max(114, Math.ceil(probe.measureText(text).width) + 52);

  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const g = c.getContext('2d')!;
  const r = 24;
  g.fillStyle = warmGold ? '#fffdf5' : '#fbfaf3';
  g.strokeStyle = warmGold ? '#ebb82d' : '#24262e';
  g.lineWidth = warmGold ? 7 : 6;
  g.beginPath();
  g.moveTo(r + 4, 5);
  g.lineTo(w - r - 4, 5);
  g.quadraticCurveTo(w - 4, 5, w - 4, r + 5);
  g.lineTo(w - 4, h - r - 5);
  g.quadraticCurveTo(w - 4, h - 5, w - r - 4, h - 5);
  g.lineTo(r + 4, h - 5);
  g.quadraticCurveTo(4, h - 5, 4, h - r - 5);
  g.lineTo(4, r + 5);
  g.quadraticCurveTo(4, 5, r + 4, 5);
  g.closePath();
  g.fill();
  g.stroke();

  g.fillStyle = warmGold ? '#442b08' : '#181a20';
  g.font = font;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText(text, w / 2, h / 2 + 2);

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  const entry = { tex, aspect: w / h };
  spriteTexCache.set(key, entry);
  return entry;
}

function getFxTexture(kind: 'z' | 'anger' | 'bang' | 'dust' | 'heart' | 'sparkle' | 'sneeze' | 'drop' | 'note'): THREE.CanvasTexture {
  const key = `fx:${kind}`;
  const hit = spriteTexCache.get(key);
  if (hit) return hit.tex;

  const c = document.createElement('canvas');
  c.width = 128;
  c.height = 128;
  const g = c.getContext('2d')!;
  if (kind === 'z') {
    g.font = '800 84px "Segoe UI", system-ui, sans-serif';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.lineJoin = 'round';
    g.lineWidth = 14;
    g.strokeStyle = '#15161c';
    g.strokeText('Z', 64, 68);
    g.fillStyle = '#f8f8f2';
    g.fillText('Z', 64, 68);
  } else if (kind === 'anger') {
    g.lineCap = 'round';
    const drawArcs = () => {
      for (const [cx, cy, a0, a1] of [
        [24, 24, 0.1, 1.45],
        [104, 24, 1.7, 3.05],
        [104, 104, 3.25, 4.6],
        [24, 104, 4.82, 6.18],
      ] as const) {
        g.beginPath();
        g.arc(cx, cy, 31, a0, a1);
        g.stroke();
      }
    };
    g.strokeStyle = '#14151a';
    g.lineWidth = 28;
    drawArcs();
    g.stroke();
    g.strokeStyle = '#e5483d';
    g.lineWidth = 14;
    drawArcs();
    g.stroke();
  } else if (kind === 'bang') {
    g.beginPath();
    for (let i = 0; i < 20; i++) {
      const a = (i / 20) * Math.PI * 2;
      const r = i % 2 ? 26 : 58;
      if (i === 0) g.moveTo(64 + Math.cos(a) * r, 64 + Math.sin(a) * r);
      else g.lineTo(64 + Math.cos(a) * r, 64 + Math.sin(a) * r);
    }
    g.closePath();
    g.fillStyle = '#fbfaf3';
    g.fill();
    g.strokeStyle = '#1d1d1b';
    g.lineWidth = 7;
    g.stroke();
  } else if (kind === 'heart') {
    g.beginPath();
    g.moveTo(64, 108);
    g.bezierCurveTo(6, 62, 16, 12, 64, 42);
    g.bezierCurveTo(112, 12, 122, 62, 64, 108);
    g.closePath();
    g.fillStyle = '#ffcb52';
    g.fill();
    g.strokeStyle = '#241f1c';
    g.lineWidth = 9;
    g.lineJoin = 'round';
    g.stroke();
  } else if (kind === 'sparkle') {
    g.beginPath();
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2;
      const r = i % 2 === 0 ? 54 : 15;
      if (i === 0) g.moveTo(64 + Math.cos(a) * r, 64 + Math.sin(a) * r);
      else g.lineTo(64 + Math.cos(a) * r, 64 + Math.sin(a) * r);
    }
    g.closePath();
    g.fillStyle = '#fff5b8';
    g.fill();
    g.strokeStyle = '#332e22';
    g.lineWidth = 6;
    g.lineJoin = 'round';
    g.stroke();
  } else if (kind === 'note') {
    g.font = '800 84px "Segoe UI", system-ui, sans-serif';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.lineJoin = 'round';
    g.lineWidth = 14;
    g.strokeStyle = '#18201c';
    g.strokeText('♫', 64, 66);
    g.fillStyle = '#5fa876';
    g.fillText('♫', 64, 66);
  } else if (kind === 'drop') {
    g.beginPath();
    g.moveTo(64, 18);
    g.quadraticCurveTo(106, 70, 64, 108);
    g.quadraticCurveTo(22, 70, 64, 18);
    g.closePath();
    g.fillStyle = '#5eb0e5';
    g.fill();
    g.strokeStyle = '#18201c';
    g.lineWidth = 7;
    g.stroke();
  } else if (kind === 'sneeze') {
    g.beginPath();
    g.arc(64, 64, 38, 0, Math.PI * 2);
    g.fillStyle = '#e7f5ff';
    g.fill();
    g.strokeStyle = '#fbfaf3';
    g.lineWidth = 10;
    g.stroke();
  } else {
    g.beginPath();
    g.arc(64, 64, 44, 0, Math.PI * 2);
    g.fillStyle = '#f4f1e6';
    g.fill();
    g.strokeStyle = '#b9b4a4';
    g.lineWidth = 8;
    g.stroke();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  spriteTexCache.set(key, { tex, aspect: 1 });
  return tex;
}

function makeSoftShadowTex(): THREE.CanvasTexture {
  const key = 'shadow:cat';
  const hit = spriteTexCache.get(key);
  if (hit) return hit.tex;
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 256;
  const g = c.getContext('2d')!;
  const grad = g.createRadialGradient(128, 128, 28, 128, 128, 122);
  grad.addColorStop(0, 'rgba(0, 0, 0, 0.50)');
  grad.addColorStop(0.55, 'rgba(0, 0, 0, 0.22)');
  grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, 256, 256);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  spriteTexCache.set(key, { tex, aspect: 1 });
  return tex;
}

function makeBlushTexture(): THREE.CanvasTexture {
  const key = 'blush:soft';
  const hit = spriteTexCache.get(key);
  if (hit) return hit.tex;
  const c = document.createElement('canvas');
  c.width = 64;
  c.height = 64;
  const g = c.getContext('2d')!;
  const grad = g.createRadialGradient(32, 32, 4, 32, 32, 30);
  grad.addColorStop(0, 'rgba(255, 255, 255, 1)');
  grad.addColorStop(0.55, 'rgba(255, 255, 255, 0.52)');
  grad.addColorStop(1, 'rgba(255, 255, 255, 0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, 64, 64);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  spriteTexCache.set(key, { tex, aspect: 1 });
  return tex;
}

function createEyeShaderMaterial(side: -1 | 1): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uSide: { value: side },
      uScale: { value: new THREE.Vector2(0.156 / EYE_MAX_RX, 0.136 / EYE_MAX_RY) },
      uTilt: { value: side * -0.09 },
      uEyeTop: { value: new THREE.Color('#d7f346') },
      uEyeBottom: { value: new THREE.Color('#bde62c') },
      uPupilCol: { value: new THREE.Color('#0c0d0f') },
      uLashCol: { value: new THREE.Color('#0b0c10') },
      uPupilCenter: { value: new THREE.Vector2(0, 0) },
      uPupilRad: { value: new THREE.Vector2(0.43, 0.67) },
      uPupilShape: { value: 0 },
      uCross: { value: 0 },
      uRestSquint: { value: 0 },
      uCurious: { value: 0 },
      uShineAmt: { value: 0 },
      uIs3D: { value: 1 },
      uLimbalAmt: { value: 0.28 },
    },
    transparent: true,
    depthTest: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
    side: THREE.FrontSide,
    vertexShader: `
      varying vec2 vEye;
      void main() {
        vEye = uv * 2.0 - 1.0;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform float uSide;
      uniform vec2 uScale;
      uniform float uTilt;
      uniform vec3 uEyeTop;
      uniform vec3 uEyeBottom;
      uniform vec3 uPupilCol;
      uniform vec3 uLashCol;
      uniform vec2 uPupilCenter;
      uniform vec2 uPupilRad;
      uniform float uPupilShape;
      uniform float uCross;
      uniform float uRestSquint;
      uniform float uCurious;
      uniform float uShineAmt;
      uniform float uIs3D;
      uniform float uLimbalAmt;
      varying vec2 vEye;

      void main() {
        float ct = cos(uTilt);
        float st = sin(uTilt);
        vec2 rotEye = vec2(vEye.x * ct - vEye.y * st, vEye.x * st + vEye.y * ct);
        vec2 p = rotEye / max(uScale, vec2(0.05));

        float r = length(p);
        float aa = max(fwidth(r), 0.016);
        float outerMask = 1.0 - smoothstep(1.0 - aa, 1.0 + aa, r);
        if (outerMask < 0.004) discard;

        float lidAlpha = 1.0;
        float lashMask = 0.0;
        float lidShadow = 0.0;
        if (uCross > 0.01 || uRestSquint > 0.01) {
          float crossY = uCross > 0.01 ? (mix(1.18, 0.22, uCross) + uSide * p.x * 0.34 * uCross) : 2.0;
          float restY = uRestSquint > 0.01 ? mix(1.06, -0.08, uRestSquint) : 2.0;
          float lidY = min(crossY, restY);
          float lidAmt = max(uCross, uRestSquint);
          float lashH = 0.105 * smoothstep(0.05, 0.32, lidAmt);
          float lidDist = p.y - lidY;
          if (lidDist > lashH + aa) discard;
          lidAlpha = 1.0 - smoothstep(lashH - aa, lashH + aa, lidDist);
          lashMask = smoothstep(-aa, aa, lidDist);
          lidShadow = smoothstep(-0.24, 0.0, lidDist) * 0.22 * lidAmt;
        }

        float ty = clamp(0.5 - p.y * 0.5, 0.0, 1.0);
        vec3 col = mix(uEyeTop, uEyeBottom, ty);
        if (uIs3D > 0.5) {
          col *= mix(1.0, 0.88, smoothstep(0.26, 0.94, p.y));
          float crescent = smoothstep(0.08, 0.85, -p.y) * (1.0 - smoothstep(0.68, 0.94, r));
          col = mix(col, min(col * 1.18 + vec3(0.04), vec3(1.0)), crescent * 0.36);
        }
        float limbal = smoothstep(0.84, 0.98, r);
        col = mix(col, col * 0.50 + vec3(0.01), limbal * uLimbalAmt);

        vec2 pd = (p - uPupilCenter) / max(uPupilRad, vec2(0.05));
        float pr;
        if (uPupilShape > 1.5 && uPupilShape < 2.5) {
          float pinch = max(0.24, 1.0 - 0.66 * clamp(pd.y * pd.y, 0.0, 1.0));
          pr = length(vec2(pd.x / pinch, pd.y));
        } else {
          pr = length(pd);
        }
        float paa = max(fwidth(pr), 0.032);
        float pupilMask = (1.0 - smoothstep(1.0 - paa, 1.0 + paa, pr)) * (1.0 - smoothstep(0.90, 0.96, r));
        col = mix(col, uPupilCol, pupilMask);

        if (uPupilShape > 3.5) {
          vec2 sp = abs(pd) * 1.18;
          float starR = pow(pow(sp.x, 0.52) + pow(sp.y, 0.52), 1.92);
          float starMask = (1.0 - smoothstep(0.68, 0.84, starR)) * pupilMask;
          col = mix(col, vec3(1.0), starMask * 0.92);
        }

        col *= (1.0 - lidShadow);

        if (uShineAmt > 0.02) {
          float sAmt = clamp(uShineAmt, 0.0, 1.35);
          vec2 d1 = p - (uPupilCenter * 0.42 + vec2(-0.28, 0.32));
          float r1 = 0.205 * sAmt;
          float h1 = 1.0 - smoothstep(r1 - 0.026, r1 + 0.020, length(d1));

          vec2 d2 = p - (uPupilCenter * 0.34 + vec2(0.29, -0.30));
          float r2 = 0.10 * sAmt;
          float h2 = 1.0 - smoothstep(r2 - 0.022, r2 + 0.018, length(d2));

          float h3 = 0.0;
          if (uCurious > 0.15) {
            vec2 d3 = p - (uPupilCenter * 0.30 + vec2(-0.36, -0.17));
            float r3 = 0.085 * uCurious;
            h3 = 1.0 - smoothstep(r3 - 0.020, r3 + 0.016, length(d3));
          }
          float hi = clamp(max(h1, max(h2, h3)), 0.0, 1.0) * (1.0 - smoothstep(0.90, 0.97, r));
          col = mix(col, vec3(1.0), hi * min(1.0, uShineAmt * 1.15));
        }

        col = mix(col, uLashCol, lashMask);

        float alpha = outerMask * lidAlpha;
        if (alpha < 0.008) discard;
        gl_FragColor = vec4(col, alpha);
        #include <colorspace_fragment>
      }
    `,
  });
}

function createHeadsetMaterial(
  hexColor: string,
  specStrength = 0.22,
  rimStrength = 0.24,
  rimHex = '#8ea2c4',
): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uBase: { value: new THREE.Color(hexColor) },
      uRim: { value: new THREE.Color(rimHex) },
      uSpec: { value: specStrength },
      uRimAmt: { value: rimStrength },
      uIs3D: { value: 1 },
    },
    vertexShader: `
      varying vec3 vNormalV;
      varying vec3 vViewPos;
      void main() {
        vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
        vViewPos = -mvPos.xyz;
        vNormalV = normalize(normalMatrix * normal);
        gl_Position = projectionMatrix * mvPos;
      }
    `,
    fragmentShader: `
      uniform vec3 uBase;
      uniform vec3 uRim;
      uniform float uSpec;
      uniform float uRimAmt;
      uniform float uIs3D;
      varying vec3 vNormalV;
      varying vec3 vViewPos;
      void main() {
        vec3 col = uBase;
        if (uIs3D > 0.5) {
          vec3 N = normalize(vNormalV);
          vec3 V = normalize(vViewPos);
          vec3 L = normalize(vec3(-0.35, 0.72, 0.60));
          float ndl = dot(N, L);
          float wrap = clamp(ndl * 0.52 + 0.58, 0.22, 1.15);
          col = uBase * mix(0.62, 1.18, wrap);
          vec3 H = normalize(L + V);
          float spec = pow(max(dot(N, H), 0.0), 26.0) * uSpec;
          float fres = pow(1.0 - max(dot(N, V), 0.0), 2.4) * uRimAmt;
          col += vec3(spec) + uRim * fres;
        }
        gl_FragColor = vec4(col, 1.0);
        #include <colorspace_fragment>
      }
    `,
  });
}

const WORKING_DEMO_KEYS: readonly string[] = [
  'f', 'j', 'd', 'k', 'e', 'i', 's', 'space', 'r', 'l', 'a', 'enter',
];

/**
 * KuroCat 3D 程序化建模引擎（移植自 KuroCat 并深度适配 ReadX 伴侣协议）：
 * - 14 点 CatmullRomCurve3 轮廓经 LatheGeometry 旋转成无缝麻薯身体，Z_SCALE=0.82 烘进顶点；
 * - FurShaderSystem GPU 顶点变形 + 16 斑点花纹 + 丝绒工作室光照；
 * - 曲面贴合 GLSL SDF 大眼 + 懒洋洋眯眼缝 + 睡眠弯弧 + 腮红；
 * - 机械键盘 InstancedMesh + 字符图集 + 无线分体鼠标 + 游戏耳机弹簧戴入 + 丰富摸鱼/互动物理状态。
 */
export class CatEngine3D {
  public showKeyBubbles = true;

  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera: THREE.PerspectiveCamera;
  private readonly desk: KeyboardAndMouse3D;
  private readonly furSystem = new FurShaderSystem();

  private readonly catRoot = new THREE.Group();
  private readonly homePos = new THREE.Vector3(0.02, 0, -0.02);
  private readonly capGeoStart = createCapGeometry(0);
  private readonly capGeoEnd = createCapGeometry(1);
  private bodyGeo: THREE.LatheGeometry;
  private earGeo: THREE.BufferGeometry;
  private disposed = false;
  private readonly bodyMesh: THREE.Mesh;
  private outlineSamplePts: THREE.Vector3[];
  private currentContour: CatContourResolved = resolveCatContour(null);
  private lastContourKey = '';
  private tailFluffy = false;
  private earMountX = 0.295;
  private earMountY = 0.255;
  private eyePatchRx = EYE_MAX_RX;
  private eyePatchRy = EYE_MAX_RY;
  private noseBaseY = -0.042;
  private mouthEnabled = true;
  private whiskerMesh!: THREE.Mesh;
  private eyebrowMesh!: THREE.Mesh;
  private noseMesh!: THREE.Mesh;
  private mouthTube!: TaperTube3D;
  private blepMesh!: THREE.Mesh;
  private readonly eyebrowMat = new THREE.MeshBasicMaterial({
    color: '#4a3d35',
    depthTest: true,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  private readonly blepMat = new THREE.MeshBasicMaterial({
    color: '#f489a0',
    depthTest: true,
    polygonOffset: true,
    polygonOffsetFactor: -3,
    polygonOffsetUnits: -3,
  });
  private readonly yawnGroup = new THREE.Group();
  private readonly happyMouthMesh!: THREE.Mesh;
  private readonly lickTongueMesh!: THREE.Mesh;
  private readonly sleepMaskGroup = new THREE.Group();
  private readonly sleepPillowMesh!: THREE.Mesh;
  private readonly bananaPropGroup = new THREE.Group();
  private activeCustomRig: CustomSpriteRig3D | null = null;
  private readonly ggbondRig = new GgbondRig3D();
  private readonly naiwaRig = new NaiwaRig3D();
  private rigCombo = 0;
  private rigComboAt = -100;
  private rigNewKeyPulse = false;
  private rigLastKeySide: -1 | 1 = 1;
  private rigWorking = false;
  private readonly catShadow!: THREE.Mesh;
  private readonly hindPaws: Array<{ mesh: THREE.Mesh; baseX: number; baseY: number; baseZ: number }> = [];
  private readonly tailHitMeshes: THREE.Object3D[] = [];

  private readonly headMount = new THREE.Group();
  private readonly headsetGroup = new THREE.Group();
  private readonly headsetShaderMats: THREE.ShaderMaterial[] = [];
  private readonly headsetLedMat = new THREE.MeshBasicMaterial({ color: '#d4f53d' });
  private readonly headsetMicLedMat = new THREE.MeshBasicMaterial({ color: '#52f7d4' });
  private readonly sHeadset = new Spring1D(0, 5.4, 0.70);
  private headsetOn = false;

  // ReadX 项圈与多样化书房配饰
  private readonly collarGroup = new THREE.Group();
  private readonly collarMat: THREE.MeshBasicMaterial;
  private readonly bellGroup = new THREE.Group();
  private readonly bowtieGroup = new THREE.Group();
  private readonly scarfGroup = new THREE.Group();
  private readonly fruitcapGroup = new THREE.Group();
  private readonly fruitLeavesGroup = new THREE.Group();
  private readonly gradcapGroup = new THREE.Group();
  private readonly gradTasselGroup = new THREE.Group();
  private readonly glassesGroup = new THREE.Group();
  private readonly collarY = 1.32;
  private readonly collarR: number;

  private readonly ears: Array<{ group: THREE.Group; mesh: THREE.Mesh; s: -1 | 1; tilt: number }> = [];
  private readonly eyes: Array<{
    s: -1 | 1;
    mesh: THREE.Mesh;
    mat: THREE.ShaderMaterial;
    closedArc: THREE.Mesh;
    closedArcTube: TaperTube3D;
    squintSlit: THREE.Mesh;
    squintSlitTube: TaperTube3D;
    happyArc: THREE.Mesh;
    happyArcTube: TaperTube3D;
    blush: THREE.Mesh;
  }> = [];
  private readonly faceGroup = new THREE.Group();

  private readonly pawMat: THREE.ShaderMaterial;
  private readonly toeMat = new THREE.MeshBasicMaterial({ color: '#343640', depthTest: true });
  private readonly lidArcMat = new THREE.MeshBasicMaterial({
    color: '#d4f044',
    depthTest: true,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  private readonly squintMat = new THREE.MeshBasicMaterial({
    color: '#d4f044',
    depthTest: true,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  private readonly whiskerMat = new THREE.MeshBasicMaterial({
    color: '#d4d8e0',
    transparent: true,
    opacity: 0.62,
    depthTest: true,
    depthWrite: false,
  });
  private readonly noseMat = new THREE.MeshBasicMaterial({
    color: '#ee8e9e',
    depthTest: true,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  private readonly mouthMat = new THREE.MeshBasicMaterial({
    color: '#5c524c',
    depthTest: true,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  private readonly blushMat = new THREE.MeshBasicMaterial({
    color: '#f4889e',
    map: makeBlushTexture(),
    transparent: true,
    opacity: 0,
    depthTest: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  });

  private readonly arms: Array<{
    s: -1 | 1;
    limb: SimpleLimb3D;
    paw: THREE.Mesh;
    beans: THREE.Group;
    shoulderLocal: THREE.Vector3;
    shoulder: THREE.Vector3;
    c1: THREE.Vector3;
    c2: THREE.Vector3;
    hand: THREE.Vector3;
  }> = [];
  private readonly tailLimb: SimpleLimb3D;
  private readonly tailCurve: THREE.CatmullRomCurve3;
  private readonly tailRestPts = [
    new THREE.Vector3(0.56, 0.24, -0.14),
    new THREE.Vector3(0.84, 0.16, -0.18),
    new THREE.Vector3(1.10, 0.24, -0.20),
    new THREE.Vector3(1.26, 0.42, -0.18),
    new THREE.Vector3(1.36, 0.56, -0.16),
    new THREE.Vector3(1.48, 0.62, -0.14),
  ];
  private readonly tailSleepPts = [
    new THREE.Vector3(0.56, 0.12, -0.14),
    new THREE.Vector3(0.96, 0.10, 0.02),
    new THREE.Vector3(1.14, 0.10, 0.30),
    new THREE.Vector3(1.04, 0.10, 0.58),
    new THREE.Vector3(0.82, 0.10, 0.72),
    new THREE.Vector3(0.56, 0.10, 0.76),
  ];
  private readonly tailThumpPts = [
    new THREE.Vector3(0.56, 0.24, -0.14),
    new THREE.Vector3(0.84, 0.12, -0.12),
    new THREE.Vector3(1.08, 0.06, -0.02),
    new THREE.Vector3(1.26, 0.05, 0.10),
    new THREE.Vector3(1.42, 0.05, 0.18),
    new THREE.Vector3(1.56, 0.06, 0.22),
  ];
  private readonly tailStretchPts = [
    new THREE.Vector3(0.54, 0.28, -0.16),
    new THREE.Vector3(0.76, 0.56, -0.24),
    new THREE.Vector3(0.92, 0.92, -0.28),
    new THREE.Vector3(0.98, 1.24, -0.26),
    new THREE.Vector3(0.90, 1.46, -0.20),
    new THREE.Vector3(0.76, 1.54, -0.14),
  ];
  private readonly tailScruffPts = [
    new THREE.Vector3(0.50, 0.14, -0.16),
    new THREE.Vector3(0.68, -0.06, -0.18),
    new THREE.Vector3(0.78, -0.26, -0.16),
    new THREE.Vector3(0.82, -0.44, -0.12),
    new THREE.Vector3(0.76, -0.56, -0.06),
    new THREE.Vector3(0.66, -0.62, 0.0),
  ];
  private readonly tailRecoilPts = [
    new THREE.Vector3(0.52, 0.16, -0.12),
    new THREE.Vector3(0.68, 0.12, 0.04),
    new THREE.Vector3(0.72, 0.10, 0.22),
    new THREE.Vector3(0.62, 0.10, 0.36),
    new THREE.Vector3(0.46, 0.10, 0.42),
    new THREE.Vector3(0.32, 0.10, 0.42),
  ];

  private readonly angerSprite: THREE.Sprite;
  private readonly popups: Popup3D[] = [];
  private readonly fxList: Fx3D[] = [];
  private readonly petMeshes: THREE.Object3D[] = [];
  private readonly raycaster = new THREE.Raycaster();

  private readonly sShift = new Spring1D(0, 1.85, 0.72);
  private readonly sHunch = new Spring1D(0, 1.75, 0.78);
  private readonly sSquash = new Spring1D(0, 2.3, 0.54);
  private readonly sYaw = new Spring1D(0, 2.8, 0.72);
  private readonly sPitch = new Spring1D(-0.04, 2.6, 0.70);
  private readonly sRoll = new Spring1D(0, 2.4, 0.62);
  private readonly sGazeX = new Spring1D(0, 9.2, 0.94);
  private readonly sGazeY = new Spring1D(0, 9.2, 0.94);
  private readonly sEars = new Spring1D(0, 5.2, 0.36);
  private readonly sCross = new Spring1D(0, 1.8, 0.88);
  private readonly sCurious = new Spring1D(0, 3.6, 0.74);
  private readonly sDeskHop = new Spring1D(0, 9.2, 0.34);
  private readonly sScruff = new Spring1D(0, 5.0, 0.72);
  private readonly sScruffSwing = new Spring1D(0, 2.9, 0.24);
  private readonly sTailRecoil = new Spring1D(0, 7.6, 0.42);
  private readonly sPeek = new Spring1D(0, 4.4, 0.72);
  private readonly sPeekHover = new Spring1D(0, 5.8, 0.74);

  private orbitAzimuthTarget = 0;
  private orbitElevTarget = 24.5;
  private readonly sOrbitAz = new Spring1D(0, 4.2, 0.86);
  private readonly sOrbitEl = new Spring1D(24.5, 4.2, 0.86);
  private readonly camAnchor = new THREE.Vector3(0.06, 0.82, 0.36);

  private currentPalette: FurPalette3D | null = null;
  private currentSkinId: PetSkinId | null = null;
  private currentAccessory: PetAccessory | null = null;
  private renderStyle: RenderStyle3D = '3d';
  private bend = { x: 0, z: 0, squash: 0, bellySwell: 0 };
  private headRot = { pitch: -0.04, yaw: 0, roll: 0 };

  private paws: { L: PawTrack3D; R: PawTrack3D };
  private tailTap = {
    keyId: null as string | null,
    t0: -100,
    dur: 0.17,
    from: 0,
    down: false,
    landAt: -100,
    reach: 0,
    hover: 0.12,
    tip: new THREE.Vector3(),
  };

  private prevNow = performance.now();
  private lastW = 0;
  private lastH = 0;
  private lastDpr = 0;
  private lastCamKey = '';
  private elapsed = 0;
  private lastInput = 0;
  private lastKey = -100;
  private lastMouse = -100;
  private cursorNdc = new THREE.Vector2(0, 0);
  private cursorActiveAt = -100;
  private lastCursorX = -9999;
  private lastCursorY = -9999;
  private lastTrackedKeyPulseAt = -10000;
  private lastTrackedPetAt = -10000;
  private lastTrackedTailSlapAt = -10000;
  private lastWorkingStepAt = -10000;
  private workingStepIndex = 0;
  private lastWorkingKeyId: string | null = null;
  private prevActiveKeyIds = new Set<string>();

  private petting = false;
  private petUntil = -100;
  private petX = 0;
  private rub = 0;
  private squintAmt = 0;
  private asleep = false;
  private sleepAmt = 0;
  private wakeAt = -100;
  private nextBlink = 2.8;
  private nextZ = 0;

  private strokes: number[] = [];
  private excite = 0;
  private tailPhase = 0;
  private isCross = false;
  private crossHuffDir: -1 | 1 = -1;
  private thumpPhase = 0;
  private thumpLift = 0;
  private thumpLash = 0;
  private lastSlam = -100;
  private curiousUntil = -100;
  private idleAct: IdleAct3D | null = null;
  private nextIdleAct = 4.5;

  private dozeLidClose = 0;
  private dozeNod = 0;
  private yawnAmt = 0;
  private stretchAmt = 0;
  private groomAmt = 0;
  private groomLickAmt = 0;
  private groomEarPressL = 0;
  private groomEarPressR = 0;
  private groomSparkleFired = false;
  private kneadAmt = 0;
  private kneadPhase = 0;

  private isDragging = false;
  private dropHover = false;
  private waveGoal = 0;
  private lastNoteFxAt = -100;
  private focusRunning = false;
  private focusClock: string | undefined;
  private drinkMood = false;
  private scruffAmt = 0;
  private scruffSwing = 0;
  private chinUntil = -100;
  private chinAmt = 0;
  private nextHeartAt = 0;
  private tailRecoil = 0;
  private tailGlanceUntil = -100;
  private tailGlanceAmt = 0;
  private peekEdge: PetPeekEdge = 'none';
  private peekVisualEdge: 'left' | 'right' = 'left';
  private peekAmt = 0;
  private peekHover = 0;

  private readonly tmpV1 = new THREE.Vector3();
  private readonly tmpV2 = new THREE.Vector3();
  private readonly tmpV3 = new THREE.Vector3();
  private readonly tmpTailAttached = new THREE.Vector3();
  private readonly tmpTailLoose = new THREE.Vector3();
  private readonly tmpTailScratch = new THREE.Vector3();
  private readonly tmpTailPath = [
    new THREE.Vector3(),
    new THREE.Vector3(),
    new THREE.Vector3(),
    new THREE.Vector3(),
  ];
  private readonly tmpPawLocal = new THREE.Vector3();
  private readonly tmpArmOff = new THREE.Vector3();
  private readonly tmpFxPos = new THREE.Vector3();
  private readonly tmpMat4 = new THREE.Matrix4();
  private readonly tmpPeekC1 = new THREE.Vector3();
  private readonly tmpPeekC2 = new THREE.Vector3();

  constructor(canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      alpha: true,
      stencil: false,
      premultipliedAlpha: true,
      powerPreference: 'low-power',
    });
    this.renderer.setPixelRatio(Math.min(1.75, window.devicePixelRatio || 1));
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;

    this.camera = new THREE.PerspectiveCamera(22, 1.35, 0.1, 100);
    this.desk = new KeyboardAndMouse3D(this.scene);
    this.pawMat = this.furSystem.createMaterial('PAW');

    // 1) 一体化麻薯猫身（14 控制点 CatmullRomCurve3 + LatheGeometry + 烘焙 Z_SCALE=0.82）
    this.catRoot.position.copy(this.homePos);
    this.catRoot.scale.setScalar(0.90);
    this.scene.add(this.catRoot);

    this.catShadow = new THREE.Mesh(
      new THREE.PlaneGeometry(2.15, 1.75),
      new THREE.MeshBasicMaterial({
        map: makeSoftShadowTex(),
        transparent: true,
        depthWrite: false,
        opacity: 0.78,
      }),
    );
    this.catShadow.rotation.x = -Math.PI / 2;
    this.catShadow.position.set(0, 0.003, 0.02);
    this.catRoot.add(this.catShadow);

    const bodyCurve = new THREE.CatmullRomCurve3(
      [
        [0.0, 0.0],
        [0.46, 0.006],
        [0.60, 0.06],
        [0.74, 0.19],
        [0.80, 0.43],
        [0.76, 0.67],
        [0.68, 0.91],
        [0.60, 1.12],
        [0.57, 1.32],
        [0.65, 1.50],
        [0.61, 1.69],
        [0.52, 1.87],
        [0.34, 1.948],
        [0.0, BODY_H],
      ].map(([r, y]) => new THREE.Vector3(r, y, 0)),
      false,
      'centripetal',
    );
    this.outlineSamplePts = bodyCurve.getSpacedPoints(360);
    const profile = bodyCurve
      .getSpacedPoints(48)
      .map((q) => new THREE.Vector2(Math.max(0, q.x), q.y));
    profile[0]!.x = 0;
    profile[profile.length - 1]!.x = 0;

    this.bodyGeo = new THREE.LatheGeometry(profile, 56);
    const bPos = this.bodyGeo.attributes.position!;
    for (let i = 0; i < bPos.count; i++) {
      bPos.setZ(i, bPos.getZ(i) * Z_SCALE);
    }
    this.bodyGeo.computeVertexNormals();
    this.bodyGeo.setAttribute('rest', bPos.clone());

    this.bodyMesh = new THREE.Mesh(this.bodyGeo, this.furSystem.createMaterial('CAT_BODY'));
    this.bodyMesh.frustumCulled = false;
    this.catRoot.add(this.bodyMesh);
    this.petMeshes.push(this.bodyMesh);

    // 2) 蹲坐后爪（拎起后颈时下垂晃动）
    const pawGeo = this.makePlushPawGeo();
    for (const s of [-1, 1] as const) {
      const hp = new THREE.Mesh(pawGeo, this.pawMat);
      hp.scale.set(0.185, 0.11, 0.165);
      const bx = s * 0.56;
      const by = 0.065;
      const bz = 0.34;
      hp.position.set(bx, by, bz);
      hp.rotation.y = s * 0.24;
      this.catRoot.add(hp);
      this.hindPaws.push({ mesh: hp, baseX: bx, baseY: by, baseZ: bz });
    }

    // 3) 项圈与铃铛/领结/围巾
    this.collarR = this.radiusAtY(this.collarY);
    const COLLAR_LIFT = 0.055;
    this.collarMat = withTowardEye(
      new THREE.MeshBasicMaterial({ color: '#2e6e54' }),
      COLLAR_LIFT,
    ) as THREE.MeshBasicMaterial;
    const bellMat = withTowardEye(new THREE.MeshBasicMaterial({ color: '#edb938' }), COLLAR_LIFT);
    const band = createCleanLimb(this.collarGroup, {
      segments: 38,
      radial: 8,
      fill: this.collarMat,
      capGeoStart: this.capGeoStart,
      capGeoEnd: this.capGeoEnd,
      order: 2,
    });
    band.update(
      (t, out) => {
        const a = mix(-1.35, 1.35, t);
        out.set(
          Math.sin(a) * (this.collarR + 0.012),
          0.012 * (1 - Math.cos(a)),
          Math.cos(a) * (this.collarR + 0.012) * Z_SCALE,
        );
      },
      (t) => 0.032 * (0.28 + 0.72 * smoothstep(0, 0.22, Math.min(t, 1 - t))),
    );
    {
      const RB = 0.068;
      const ball = new THREE.Mesh(new THREE.SphereGeometry(RB, 20, 14), bellMat);
      const makeDecal = (color: string) =>
        withTowardEye(new THREE.MeshBasicMaterial({ color, depthTest: false }), COLLAR_LIFT + 0.01);
      const slit = new THREE.Mesh(new THREE.PlaneGeometry(0.068, 0.012), makeDecal('#1d1d1b'));
      slit.position.set(0, -0.020, Math.sqrt(RB * RB - 0.02 * 0.02) + 0.002);
      slit.rotation.x = -0.33;
      const glint = new THREE.Mesh(new THREE.CircleGeometry(0.014, 12), makeDecal('#fff6d8'));
      glint.position.set(-0.020, 0.022, Math.sqrt(RB * RB - 0.02 * 0.02 - 0.022 * 0.022) + 0.002);
      glint.rotation.set(-0.35, -0.35, 0);
      const loop = new THREE.Mesh(
        new THREE.TorusGeometry(0.019, 0.006, 8, 16),
        withTowardEye(new THREE.MeshBasicMaterial({ color: '#1d1d1b' }), COLLAR_LIFT),
      );
      loop.position.y = RB + 0.009;
      const hang = new THREE.Group();
      hang.position.y = -(RB + 0.016);
      hang.add(ball, slit, glint, loop);
      this.bellGroup.add(hang);
      this.bellGroup.position.set(0, -0.012, (this.collarR + 0.044) * Z_SCALE);
    }
    // 墨绿领结（随项圈联动）
    const bowMat = withTowardEye(new THREE.MeshBasicMaterial({ color: '#2e6e54' }), COLLAR_LIFT);
    for (const s of [-1, 1] as const) {
      const wing = new THREE.Mesh(new THREE.ConeGeometry(0.088, 0.16, 12), bowMat);
      wing.scale.set(0.85, 1, 0.42);
      wing.rotation.z = s * (Math.PI / 2);
      wing.position.set(s * 0.085, 0, 0);
      this.bowtieGroup.add(wing);
    }
    const knot = new THREE.Mesh(new THREE.SphereGeometry(0.042, 12, 12), bellMat);
    this.bowtieGroup.add(knot);
    this.bowtieGroup.position.set(0, -0.02, (this.collarR + 0.042) * Z_SCALE);

    // 暖红围巾
    const scarfMat = withTowardEye(new THREE.MeshBasicMaterial({ color: '#c84d44' }), COLLAR_LIFT);
    const scarfBand = createCleanLimb(this.scarfGroup, {
      segments: 34,
      radial: 8,
      fill: scarfMat,
      capGeoStart: this.capGeoStart,
      capGeoEnd: this.capGeoEnd,
      order: 2,
    });
    scarfBand.update(
      (t, out) => {
        const a = mix(-1.42, 1.42, t);
        out.set(
          Math.sin(a) * (this.collarR + 0.028),
          0.012 * (1 - Math.cos(a)),
          Math.cos(a) * (this.collarR + 0.028) * Z_SCALE,
        );
      },
      () => 0.056,
    );
    const scarfTail = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.28, 0.06), scarfMat);
    scarfTail.position.set(0.16, -0.15, (this.collarR + 0.04) * Z_SCALE);
    scarfTail.rotation.z = 0.12;
    this.scarfGroup.add(scarfTail);

    this.collarGroup.add(this.bellGroup, this.bowtieGroup, this.scarfGroup);
    this.collarGroup.visible = false;
    this.catRoot.add(this.collarGroup);

    // 4) 头部挂载点（位于一体麻薯内部 HEAD_CY=1.56）
    this.headMount.position.set(0, HEAD_CY, 0);
    this.catRoot.add(this.headMount);

    // ReadX 头戴配饰：小黄叶帽、博士帽、金丝眼镜
    this.buildReadXHeadAccessories();

    // 原画帧角色模型挂载（猪猪侠 / 奶娃与共享机械键盘复用）
    for (const rig of [this.ggbondRig, this.naiwaRig]) {
      this.catRoot.add(rig.torsoRoot);
      this.headMount.add(rig.headRoot);
      this.scene.add(rig.leftGlove, rig.rightGlove);
      this.petMeshes.push(...rig.hitMeshes);
      rig.setVisible(false);
    }

    // 5) 紧凑圆润 3D 猫耳
    this.earGeo = this.buildEarGeometry('cat');
    for (const s of [-1, 1] as const) {
      const g = new THREE.Group();
      g.position.set(s * 0.295, 0.255, -0.015);
      g.rotation.set(-0.06, 0, -s * 0.06);
      g.scale.set(1.0, 1.04, 1.0);
      const mesh = new THREE.Mesh(this.earGeo, this.furSystem.createMaterial('EAR', s));
      mesh.scale.set(1, 1, 0.56);
      g.add(mesh);
      this.headMount.add(g);
      this.ears.push({ group: g, mesh, s, tilt: 0.06 });
      this.petMeshes.push(mesh);
    }

    // 6) 曲面贴合 GLSL SDF 大眼 + 睡眠弯弧 + 摸头眯眼缝 + 开心弧 + 腮红
    for (const s of [-1, 1] as const) {
      const lx = s * 0.232;
      const ly = 0.105;

      const eyeGeo = this.makeCurvedFacePatchGeo(lx, ly, EYE_MAX_RX, EYE_MAX_RY, 0.024, 20);
      const eyeMat = createEyeShaderMaterial(s);
      const eyeMesh = new THREE.Mesh(eyeGeo, eyeMat);
      eyeMesh.renderOrder = 10;

      const closedArc = new TaperTube3D(18, 6, this.lidArcMat, 14);
      closedArc.update(
        (t, out) => {
          const x = lx + mix(-0.132, 0.132, t);
          const y = ly - 0.042 * Math.sin(t * Math.PI);
          out.set(x, y, this.surfaceZ(x, y) + 0.028);
        },
        (t) => 0.012 + 0.005 * Math.sin(t * Math.PI),
      );
      closedArc.mesh.visible = false;

      const squintSlit = new TaperTube3D(18, 6, this.squintMat, 14);
      squintSlit.update(
        (t, out) => {
          const x = lx + mix(-0.132, 0.132, t);
          const y = ly - 0.012 * Math.sin(t * Math.PI) - s * (t - 0.5) * 0.016;
          out.set(x, y, this.surfaceZ(x, y) + 0.028);
        },
        (t) => 0.011 + 0.004 * Math.sin(t * Math.PI),
      );
      squintSlit.mesh.visible = false;

      const happyArc = new TaperTube3D(18, 6, this.lidArcMat, 14);
      happyArc.update(
        (t, out) => {
          const x = lx + mix(-0.128, 0.128, t);
          const y = ly - 0.014 + 0.050 * Math.sin(t * Math.PI);
          out.set(x, y, this.surfaceZ(x, y) + 0.028);
        },
        (t) => 0.012 + 0.005 * Math.sin(t * Math.PI),
      );
      happyArc.mesh.visible = false;

      const blushGeo = this.makeCurvedFacePatchGeo(lx + s * 0.06, ly - 0.155, 0.10, 0.056, 0.016, 8);
      const blush = new THREE.Mesh(blushGeo, this.blushMat);
      blush.renderOrder = 9;
      blush.visible = false;

      this.headMount.add(blush, eyeMesh, closedArc.mesh, squintSlit.mesh, happyArc.mesh);
      this.eyes.push({
        s,
        mesh: eyeMesh,
        mat: eyeMat,
        closedArc: closedArc.mesh,
        closedArcTube: closedArc,
        squintSlit: squintSlit.mesh,
        squintSlitTube: squintSlit,
        happyArc: happyArc.mesh,
        happyArcTube: happyArc,
        blush,
      });
    }

    // 7) 短萌胡须（mergeStaticGeometries 合批）
    this.whiskerMesh = new THREE.Mesh(this.buildWhiskersGeometry(), this.whiskerMat);
    this.whiskerMesh.renderOrder = 12;
    this.eyebrowMesh = new THREE.Mesh(new THREE.BufferGeometry(), this.eyebrowMat);
    this.eyebrowMesh.renderOrder = 13;
    this.eyebrowMesh.visible = false;
    this.headMount.add(this.whiskerMesh, this.eyebrowMesh);

    // 8) 3D 鼻尖、ω 嘴、哈欠嘴与舔毛舌头
    {
      const NY = -0.042;
      this.noseMesh = new THREE.Mesh(this.buildNoseGeometry('cat', 1.0), this.noseMat);
      this.noseMesh.position.set(0, NY, this.surfaceZ(0, NY) + 0.024);
      this.noseMesh.renderOrder = 12;

      this.mouthTube = new TaperTube3D(24, 4, this.mouthMat, 12);
      this.updateMouthTube('w', 1.0, NY, 0.0);

      const blepShape = new THREE.Shape();
      blepShape.moveTo(-0.024, 0.0);
      blepShape.bezierCurveTo(-0.028, -0.052, 0.028, -0.052, 0.024, 0.0);
      blepShape.closePath();
      this.blepMesh = new THREE.Mesh(new THREE.ShapeGeometry(blepShape, 10), this.blepMat);
      this.blepMesh.position.set(0, NY - 0.036, this.surfaceZ(0, NY - 0.046) + 0.022);
      this.blepMesh.renderOrder = 11;
      this.blepMesh.visible = false;

      this.faceGroup.add(this.noseMesh, this.mouthTube.mesh, this.blepMesh);
      this.headMount.add(this.faceGroup);

      const yawnY = -0.092;
      const yawnZ = Math.max(this.surfaceZ(0, yawnY), this.surfaceZ(0, yawnY - 0.06)) + 0.030;
      const yawnShape = new THREE.Shape();
      yawnShape.moveTo(0, -0.008);
      yawnShape.quadraticCurveTo(0.036, 0.005, 0.068, -0.014);
      yawnShape.bezierCurveTo(0.082, -0.048, 0.058, -0.104, 0, -0.104);
      yawnShape.bezierCurveTo(-0.058, -0.104, -0.082, -0.048, -0.068, -0.014);
      yawnShape.quadraticCurveTo(-0.036, 0.005, 0, -0.008);
      const yawnOuter = new THREE.Mesh(
        new THREE.ShapeGeometry(yawnShape, 18),
        new THREE.MeshBasicMaterial({
          color: '#6d2c3e',
          depthTest: true,
          polygonOffset: true,
          polygonOffsetFactor: -3,
          polygonOffsetUnits: -3,
        }),
      );
      yawnOuter.renderOrder = 15;

      const tongueShape = new THREE.Shape();
      tongueShape.moveTo(-0.046, -0.064);
      tongueShape.quadraticCurveTo(0, -0.045, 0.046, -0.064);
      tongueShape.bezierCurveTo(0.042, -0.097, -0.042, -0.097, -0.046, -0.064);
      const yawnTongue = new THREE.Mesh(
        new THREE.ShapeGeometry(tongueShape, 14),
        new THREE.MeshBasicMaterial({
          color: '#ff9bb3',
          depthTest: true,
          polygonOffset: true,
          polygonOffsetFactor: -4,
          polygonOffsetUnits: -4,
        }),
      );
      yawnTongue.position.set(0, 0, 0.004);
      yawnTongue.renderOrder = 16;
      this.yawnGroup.add(yawnOuter, yawnTongue);
      this.yawnGroup.position.set(0, yawnY, yawnZ);
      this.yawnGroup.rotation.x = 0.14;
      this.yawnGroup.visible = false;
      this.headMount.add(this.yawnGroup);

      this.lickTongueMesh = new THREE.Mesh(
        new THREE.CircleGeometry(0.040, 16),
        new THREE.MeshBasicMaterial({
          color: '#ff9bb3',
          depthTest: true,
          polygonOffset: true,
          polygonOffsetFactor: -4,
          polygonOffsetUnits: -4,
        }),
      );
      this.lickTongueMesh.scale.set(0.88, 1.08, 1);
      this.lickTongueMesh.position.set(0, -0.112, this.surfaceZ(0, -0.112) + 0.032);
      this.lickTongueMesh.renderOrder = 16;
      this.lickTongueMesh.visible = false;
      this.headMount.add(this.lickTongueMesh);

      // 打招呼开心张嘴粉色半圆笑脸
      const happyShape = new THREE.Shape();
      happyShape.moveTo(-0.068, 0);
      happyShape.lineTo(0.068, 0);
      happyShape.absarc(0, 0, 0.068, 0, Math.PI, true);
      happyShape.closePath();
      this.happyMouthMesh = new THREE.Mesh(
        new THREE.ShapeGeometry(happyShape, 16),
        new THREE.MeshBasicMaterial({
          color: '#f29aa5',
          depthTest: true,
          polygonOffset: true,
          polygonOffsetFactor: -4,
          polygonOffsetUnits: -4,
        }),
      );
      this.happyMouthMesh.position.set(0, -0.078, this.surfaceZ(0, -0.088) + 0.028);
      this.happyMouthMesh.renderOrder = 15;
      this.happyMouthMesh.visible = false;
      this.headMount.add(this.happyMouthMesh);

      // 极客小憩：明黄香蕉印花眼罩 + 弹力绑带
      const maskC = document.createElement('canvas');
      maskC.width = 256;
      maskC.height = 96;
      const mCtx = maskC.getContext('2d');
      if (mCtx) {
        mCtx.fillStyle = '#fbd338';
        mCtx.fillRect(0, 0, 256, 96);
        mCtx.strokeStyle = '#d49018';
        mCtx.lineWidth = 6;
        mCtx.lineCap = 'round';
        for (const bx of [68, 188]) {
          mCtx.beginPath();
          mCtx.arc(bx, 48, 22, 0.2 * Math.PI, 0.9 * Math.PI);
          mCtx.stroke();
        }
      }
      const maskTex = new THREE.CanvasTexture(maskC);
      maskTex.colorSpace = THREE.SRGBColorSpace;
      const maskGeo = new THREE.CylinderGeometry(0.645, 0.645, 0.22, 24, 1, true, -Math.PI * 0.34, Math.PI * 0.68);
      maskGeo.scale(1, 1, Z_SCALE);
      const maskMesh = new THREE.Mesh(maskGeo, new THREE.MeshBasicMaterial({ map: maskTex }));
      maskMesh.position.set(0, 0.105, 0.01);
      const strapGeo = new THREE.TorusGeometry(0.635, 0.02, 8, 32);
      strapGeo.rotateX(Math.PI / 2);
      strapGeo.scale(1, 1, Z_SCALE);
      const strapMesh = new THREE.Mesh(strapGeo, new THREE.MeshBasicMaterial({ color: '#d8a21b' }));
      strapMesh.position.set(0, 0.105, 0);
      this.sleepMaskGroup.add(maskMesh, strapMesh);
      this.sleepMaskGroup.visible = false;
      this.headMount.add(this.sleepMaskGroup);
    }

    // 极客小憩：黄色圆软枕
    const pillowGeo = new THREE.CylinderGeometry(0.14, 0.14, 0.42, 16);
    pillowGeo.rotateZ(Math.PI / 2);
    this.sleepPillowMesh = new THREE.Mesh(
      pillowGeo,
      createHeadsetMaterial('#fbd338', 0.12, 0.18, '#fff2b2'),
    );
    this.sleepPillowMesh.position.set(-0.34, 0.24, 0.72);
    this.sleepPillowMesh.rotation.y = 0.28;
    this.sleepPillowMesh.visible = false;
    this.scene.add(this.sleepPillowMesh);

    // 搬运香蕉：曲身明黄电路纹理香蕉（拖拽 / 拖入文献悬停时展示）
    {
      const banC = document.createElement('canvas');
      banC.width = 256;
      banC.height = 128;
      const bCtx = banC.getContext('2d');
      if (bCtx) {
        bCtx.fillStyle = '#fbd338';
        bCtx.fillRect(0, 0, 256, 128);
        bCtx.strokeStyle = '#3b8c59';
        bCtx.lineWidth = 4;
        bCtx.beginPath();
        bCtx.moveTo(20, 32);
        bCtx.lineTo(75, 32);
        bCtx.lineTo(95, 52);
        bCtx.moveTo(185, 92);
        bCtx.lineTo(225, 92);
        bCtx.stroke();
        bCtx.fillStyle = '#2e6e54';
        bCtx.font = '800 30px sans-serif';
        bCtx.textAlign = 'center';
        bCtx.textBaseline = 'middle';
        bCtx.fillText('BANANA', 128, 66);
      }
      const banTex = new THREE.CanvasTexture(banC);
      banTex.colorSpace = THREE.SRGBColorSpace;
      const banCurve = new THREE.CatmullRomCurve3([
        new THREE.Vector3(-0.62, -0.34, 0.10),
        new THREE.Vector3(-0.18, -0.14, 0.04),
        new THREE.Vector3(0.24, 0.18, 0.0),
        new THREE.Vector3(0.50, 0.62, -0.02),
      ]);
      const banLimb = createCleanLimb(this.bananaPropGroup, {
        segments: 20,
        radial: 12,
        fill: new THREE.MeshBasicMaterial({ map: banTex }),
        capGeoStart: this.capGeoStart,
        capGeoEnd: this.capGeoEnd,
        order: 16,
      });
      banLimb.update(
        (u, out) => banCurve.getPoint(u, out),
        (u) => 0.16 * Math.sin(u * Math.PI * 0.85 + 0.24),
      );
      const stemGeo = new THREE.CylinderGeometry(0.04, 0.055, 0.14, 10);
      const stemMesh = new THREE.Mesh(stemGeo, new THREE.MeshBasicMaterial({ color: '#5bb06b' }));
      stemMesh.position.set(0.52, 0.70, -0.02);
      stemMesh.rotation.z = -0.32;
      this.bananaPropGroup.add(stemMesh);
      this.bananaPropGroup.position.set(0.02, 0.72, 0.54);
      this.bananaPropGroup.visible = false;
      this.catRoot.add(this.bananaPropGroup);
    }

    // 8b) 电竞耳机（语音播放时弹簧滑落戴上）
    this.buildGamingHeadset();

    // 9) 锥形 3D 优雅猫尾
    this.tailCurve = new THREE.CatmullRomCurve3(
      this.tailRestPts.map((q) => q.clone()),
      false,
      'catmullrom',
      0.5,
    );
    this.tailLimb = createCleanLimb(this.scene, {
      segments: 22,
      radial: 10,
      fill: this.furSystem.createMaterial('TAIL'),
      capGeoStart: this.capGeoStart,
      capGeoEnd: this.capGeoEnd,
      capStart: false,
    });
    this.tailHitMeshes.push(this.tailLimb.fill.mesh, ...this.tailLimb.caps);

    // 10) 软萌猫臂 + 双趾爪（闲置时乖巧收在肚前）
    const singleToeGeo = new THREE.PlaneGeometry(0.024, 0.28);
    singleToeGeo.rotateX(-Math.PI / 2);
    const mergedToesGeo = mergeStaticGeometries([
      { geo: singleToeGeo, matrix: new THREE.Matrix4().makeTranslation(-0.28, 0.68, 0.70) },
      { geo: singleToeGeo, matrix: new THREE.Matrix4().makeTranslation(0.28, 0.68, 0.70) },
    ]);
    singleToeGeo.dispose();

    const beanPadMat = new THREE.MeshBasicMaterial({ color: '#f29ca6' });
    const mainBeanGeo = new THREE.SphereGeometry(0.32, 10, 8);
    mainBeanGeo.scale(1.25, 0.45, 1.0);
    mainBeanGeo.translate(0, -0.45, 0.0);
    const toeBeanGeo = new THREE.SphereGeometry(0.15, 8, 8);
    toeBeanGeo.scale(1.0, 0.45, 1.0);
    const mergedBeansGeo = mergeStaticGeometries([
      { geo: mainBeanGeo },
      { geo: toeBeanGeo, matrix: new THREE.Matrix4().makeTranslation(-0.36, -0.42, 0.36) },
      { geo: toeBeanGeo, matrix: new THREE.Matrix4().makeTranslation(0, -0.42, 0.48) },
      { geo: toeBeanGeo, matrix: new THREE.Matrix4().makeTranslation(0.36, -0.42, 0.36) },
    ]);
    mainBeanGeo.dispose();
    toeBeanGeo.dispose();

    for (const s of [-1, 1] as const) {
      const limb = createCleanLimb(this.scene, {
        segments: 16,
        radial: 10,
        fill: this.furSystem.createMaterial('ARM', s),
        capGeoStart: this.capGeoStart,
        capGeoEnd: this.capGeoEnd,
        order: 18,
      });
      const paw = new THREE.Mesh(pawGeo, this.pawMat);
      paw.renderOrder = 20;
      const toes = new THREE.Mesh(mergedToesGeo, this.toeMat);
      toes.renderOrder = 21;
      paw.add(toes);
      const beans = new THREE.Group();
      const beansMesh = new THREE.Mesh(mergedBeansGeo, beanPadMat);
      beansMesh.renderOrder = 22;
      beans.add(beansMesh);
      beans.visible = false;
      paw.add(beans);
      this.scene.add(paw);
      this.arms.push({
        s,
        limb,
        paw,
        beans,
        shoulderLocal: new THREE.Vector3(s * 0.54, 0.78, 0.22),
        shoulder: new THREE.Vector3(),
        c1: new THREE.Vector3(),
        c2: new THREE.Vector3(),
        hand: new THREE.Vector3(),
      });
    }

    const mkTrack = (side: -1 | 1): PawTrack3D => {
      const pos = new THREE.Vector3(side * 0.28, 0.34, 0.62);
      return {
        side,
        pos,
        from: pos.clone(),
        last: pos.clone(),
        spring: new Spring3D(pos, 3.6, 0.78),
        keyId: null,
        t0: -100,
        dur: 0.08,
        down: false,
        lastActive: -100,
        tuckWeight: 1,
      };
    };
    this.paws = { L: mkTrack(-1), R: mkTrack(1) };

    // 11) 漫画生气标记 💢
    this.angerSprite = new THREE.Sprite(
      new THREE.SpriteMaterial({ map: getFxTexture('anger'), depthTest: false, transparent: true }),
    );
    this.angerSprite.renderOrder = 45;
    this.angerSprite.visible = false;
    this.scene.add(this.angerSprite);

    this.setCatSkin(skinConfigForReadX('kuro'));
  }

  private buildReadXHeadAccessories(): void {
    // 1. 小黄叶帽（圆润弧形果帽贴合额顶，双耳从帽后自然竖起，顶戴两片翠绿嫩叶）
    const capMat = createHeadsetMaterial('#fbd338', 0.14, 0.20, '#fff2ad');
    const capGeo = new THREE.SphereGeometry(0.655, 28, 16, 0, Math.PI * 2, 0, Math.PI * 0.44);
    capGeo.scale(1.01, 0.68, Z_SCALE * 1.01);
    const capMesh = new THREE.Mesh(capGeo, capMat);
    capMesh.position.set(0, 0.02, -0.02);
    capMesh.rotation.x = -0.28;
    this.fruitcapGroup.add(capMesh);

    const leafMat1 = createHeadsetMaterial('#5bb06b', 0.12, 0.16, '#b7f2c2');
    const leafMat2 = createHeadsetMaterial('#479458', 0.12, 0.16, '#9ce0ab');
    this.headsetShaderMats.push(capMat, leafMat1, leafMat2);
    this.fruitLeavesGroup.position.set(0, 0.44, -0.04);
    const leafGeo = new THREE.SphereGeometry(0.11, 12, 10);
    leafGeo.scale(1.5, 0.52, 0.35);
    const leafL = new THREE.Mesh(leafGeo, leafMat1);
    leafL.position.set(-0.11, 0.07, 0);
    leafL.rotation.z = -0.45;
    const leafR = new THREE.Mesh(leafGeo.clone(), leafMat2);
    leafR.position.set(0.12, 0.08, 0);
    leafR.rotation.z = 0.5;
    this.fruitLeavesGroup.add(leafL, leafR);
    this.fruitcapGroup.add(this.fruitLeavesGroup);
    this.fruitcapGroup.visible = false;
    this.headMount.add(this.fruitcapGroup);

    // 2. 博士学士帽
    const gradMat = createHeadsetMaterial('#24352e', 0.15, 0.18, '#6a8f7e');
    const goldMat = createHeadsetMaterial('#f5c23b', 0.35, 0.25, '#fff3b8');
    this.headsetShaderMats.push(gradMat, goldMat);
    const board = new THREE.Mesh(new THREE.BoxGeometry(0.76, 0.045, 0.76), gradMat);
    board.rotation.y = Math.PI / 4;
    board.position.set(0, 0.46, 0);
    const crown = new THREE.Mesh(new THREE.CylinderGeometry(0.24, 0.28, 0.14, 16), gradMat);
    crown.position.set(0, 0.38, 0);
    this.gradTasselGroup.position.set(0.32, 0.45, 0.05);
    const cord = new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.012, 0.24, 8), goldMat);
    cord.position.set(0, -0.12, 0);
    const bead = new THREE.Mesh(new THREE.SphereGeometry(0.036, 10, 10), goldMat);
    bead.position.set(0, -0.24, 0);
    this.gradTasselGroup.add(cord, bead);
    this.gradcapGroup.add(board, crown, this.gradTasselGroup);
    this.gradcapGroup.visible = false;
    this.headMount.add(this.gradcapGroup);

    // 3. 学者金丝眼镜
    const glassMat = createHeadsetMaterial('#e2be68', 0.45, 0.3, '#fff7cc');
    this.headsetShaderMats.push(glassMat);
    const glassParts: Array<{ geo: THREE.BufferGeometry; matrix?: THREE.Matrix4 }> = [];
    for (const s of [-1, 1] as const) {
      const frame = new THREE.TorusGeometry(0.165, 0.014, 8, 22);
      const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, s * 0.24, 0));
      const m = new THREE.Matrix4().compose(
        new THREE.Vector3(s * 0.232, 0.105, this.surfaceZ(s * 0.232, 0.105) + 0.04),
        q,
        new THREE.Vector3(1, 1, 1),
      );
      glassParts.push({ geo: frame, matrix: m });
    }
    const bridge = new THREE.CylinderGeometry(0.011, 0.011, 0.14, 8);
    const bq = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0, Math.PI / 2));
    const bm = new THREE.Matrix4().compose(
      new THREE.Vector3(0, 0.105, this.surfaceZ(0, 0.105) + 0.055),
      bq,
      new THREE.Vector3(1, 1, 1),
    );
    glassParts.push({ geo: bridge, matrix: bm });
    this.glassesGroup.add(new THREE.Mesh(mergeStaticGeometries(glassParts), glassMat));
    for (const p of glassParts) p.geo.dispose();
    this.glassesGroup.visible = false;
    this.headMount.add(this.glassesGroup);
  }

  private buildGamingHeadset(): void {
    const shellMat = createHeadsetMaterial('#242934', 0.28, 0.28, '#8da4c9');
    const padMat = createHeadsetMaterial('#384050', 0.12, 0.16, '#7f8da6');
    const metalMat = createHeadsetMaterial('#a2afc4', 0.58, 0.34, '#e6f0ff');
    const boomMat = createHeadsetMaterial('#202530', 0.20, 0.20, '#7889a6');
    this.headsetShaderMats.push(shellMat, padMat, metalMat, boomMat);

    const shellParts: Array<{ geo: THREE.BufferGeometry; matrix?: THREE.Matrix4 }> = [];
    const padParts: Array<{ geo: THREE.BufferGeometry; matrix?: THREE.Matrix4 }> = [];
    const metalParts: Array<{ geo: THREE.BufferGeometry; matrix?: THREE.Matrix4 }> = [];
    const ledParts: Array<{ geo: THREE.BufferGeometry; matrix?: THREE.Matrix4 }> = [];
    const disposeLater: THREE.BufferGeometry[] = [];

    const makeLocalMat = (
      pos: [number, number, number],
      rot: [number, number, number],
      scl: [number, number, number],
    ) => {
      const m = new THREE.Matrix4();
      const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(rot[0], rot[1], rot[2]));
      m.compose(new THREE.Vector3(...pos), q, new THREE.Vector3(...scl));
      return m;
    };

    const archCurve = new THREE.CatmullRomCurve3(
      [
        new THREE.Vector3(-0.675, 0.09, -0.015),
        new THREE.Vector3(-0.635, 0.33, -0.068),
        new THREE.Vector3(-0.36, 0.495, -0.106),
        new THREE.Vector3(0.0, 0.535, -0.114),
        new THREE.Vector3(0.36, 0.495, -0.106),
        new THREE.Vector3(0.635, 0.33, -0.068),
        new THREE.Vector3(0.675, 0.09, -0.015),
      ],
      false,
      'centripetal',
    );
    const bandGeo = new THREE.TubeGeometry(archCurve, 28, 0.046, 10, false);
    const bPos = bandGeo.attributes.position!;
    for (let i = 0; i < bPos.count; i++) {
      const z = bPos.getZ(i);
      const y = bPos.getY(i);
      const crownW = smoothstep(0.18, 0.52, y);
      bPos.setZ(i, z - crownW * 0.012);
    }
    bandGeo.computeVertexNormals();
    shellParts.push({ geo: bandGeo });
    disposeLater.push(bandGeo);

    const padPts: THREE.Vector3[] = [];
    for (let i = 0; i <= 12; i++) {
      const u = mix(0.24, 0.76, i / 12);
      const p = archCurve.getPoint(u);
      padPts.push(new THREE.Vector3(p.x * 0.96, p.y - 0.036, p.z + 0.012));
    }
    const innerPadGeo = new THREE.TubeGeometry(
      new THREE.CatmullRomCurve3(padPts, false, 'centripetal'),
      16,
      0.032,
      8,
      false,
    );
    padParts.push({ geo: innerPadGeo });
    disposeLater.push(innerPadGeo);

    for (const s of [-1, 1] as const) {
      const sliderPts = [
        archCurve.getPoint(s < 0 ? 0.02 : 0.98),
        archCurve.getPoint(s < 0 ? 0.09 : 0.91),
        archCurve.getPoint(s < 0 ? 0.16 : 0.84),
      ];
      const sliderGeo = new THREE.TubeGeometry(
        new THREE.CatmullRomCurve3(sliderPts),
        8,
        0.052,
        8,
        false,
      );
      metalParts.push({ geo: sliderGeo });
      disposeLater.push(sliderGeo);
    }

    const cushionGeo = new THREE.TorusGeometry(0.145, 0.058, 12, 20);
    cushionGeo.rotateY(Math.PI / 2);
    const shellGeo = new THREE.SphereGeometry(0.185, 16, 12);
    const rimGeo = new THREE.TorusGeometry(0.155, 0.022, 10, 20);
    rimGeo.rotateY(Math.PI / 2);
    const ledRingGeo = new THREE.TorusGeometry(0.112, 0.015, 8, 22);
    ledRingGeo.rotateY(Math.PI / 2);
    const centerCapGeo = new THREE.CylinderGeometry(0.068, 0.078, 0.032, 14);
    centerCapGeo.rotateZ(Math.PI / 2);
    const dotGeo = new THREE.SphereGeometry(0.024, 10, 8);
    const yokeGeo = new THREE.CylinderGeometry(0.036, 0.042, 0.09, 10);
    disposeLater.push(cushionGeo, shellGeo, rimGeo, ledRingGeo, centerCapGeo, dotGeo, yokeGeo);

    for (const s of [-1, 1] as const) {
      const cupMat = makeLocalMat([s * 0.652, 0.045, 0.012], [0, s * 0.08, -s * 0.10], [1, 1, 1]);
      const pushCup = (
        arr: Array<{ geo: THREE.BufferGeometry; matrix?: THREE.Matrix4 }>,
        geo: THREE.BufferGeometry,
        pos: [number, number, number],
        rot: [number, number, number],
        scl: [number, number, number],
      ) => {
        arr.push({ geo, matrix: cupMat.clone().multiply(makeLocalMat(pos, rot, scl)) });
      };

      pushCup(padParts, cushionGeo, [0, 0, 0], [0, 0, 0], [0.95, 1.18, 0.94]);
      pushCup(shellParts, shellGeo, [s * 0.048, 0, 0], [0, 0, 0], [0.56, 1.12, 0.90]);
      pushCup(metalParts, rimGeo, [s * 0.068, 0, 0], [0, 0, 0], [0.85, 1.12, 0.91]);
      pushCup(metalParts, centerCapGeo, [s * 0.132, 0, 0], [0, 0, 0], [1.0, 1.08, 0.92]);
      pushCup(ledParts, ledRingGeo, [s * 0.138, 0, 0], [0, 0, 0], [1.0, 1.10, 0.92]);
      pushCup(ledParts, dotGeo, [s * 0.150, 0, 0], [0, 0, 0], [0.45, 1.0, 1.0]);
      pushCup(metalParts, yokeGeo, [s * 0.032, 0.195, -0.025], [0, 0, s * 0.16], [1, 1, 1]);
    }

    const micCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(-0.64, -0.065, 0.075),
      new THREE.Vector3(-0.585, -0.148, 0.31),
      new THREE.Vector3(-0.415, -0.168, 0.495),
      new THREE.Vector3(-0.235, -0.132, 0.562),
    ]);
    const micArm = new THREE.Mesh(new THREE.TubeGeometry(micCurve, 16, 0.017, 8, false), boomMat);
    this.headsetGroup.add(micArm);

    const micJointGeo = new THREE.SphereGeometry(0.032, 10, 8);
    metalParts.push({
      geo: micJointGeo,
      matrix: makeLocalMat([-0.645, -0.062, 0.072], [0, 0, 0], [1, 1, 1]),
    });
    disposeLater.push(micJointGeo);

    const micTipGeo = new THREE.SphereGeometry(0.044, 12, 10);
    padParts.push({
      geo: micTipGeo,
      matrix: makeLocalMat([-0.222, -0.128, 0.568], [0, -0.35, 0.22], [1.32, 0.88, 0.88]),
    });
    disposeLater.push(micTipGeo);

    this.headsetGroup.add(
      new THREE.Mesh(mergeStaticGeometries(shellParts), shellMat),
      new THREE.Mesh(mergeStaticGeometries(padParts), padMat),
      new THREE.Mesh(mergeStaticGeometries(metalParts), metalMat),
      new THREE.Mesh(mergeStaticGeometries(ledParts), this.headsetLedMat),
    );
    for (const g of disposeLater) g.dispose();

    const micLed = new THREE.Mesh(new THREE.SphereGeometry(0.014, 8, 6), this.headsetMicLedMat);
    micLed.position.set(-0.172, -0.118, 0.588);
    this.headsetGroup.add(micLed);

    this.headsetGroup.visible = false;
    this.headMount.add(this.headsetGroup);
  }

  private makePlushPawGeo(): THREE.SphereGeometry {
    const g = new THREE.SphereGeometry(1, 18, 12);
    const q = g.attributes.position!;
    for (let i = 0; i < q.count; i++) {
      const x = q.getX(i);
      const y = q.getY(i);
      const z = q.getZ(i);
      q.setXYZ(i, x * (1 + 0.10 * z), y < 0 ? y * 0.48 : y, z);
    }
    g.computeVertexNormals();
    return g;
  }

  private radiusAtY(y: number): number {
    const cy = clamp(y, 0, BODY_H);
    const pts = this.outlineSamplePts;
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i]!;
      const b = pts[i + 1]!;
      if ((cy >= a.y && cy <= b.y) || (cy <= a.y && cy >= b.y)) {
        const span = b.y - a.y;
        const t = Math.abs(span) > 1e-6 ? clamp((cy - a.y) / span, 0, 1) : 0;
        return mix(a.x, b.x, t);
      }
    }
    return pts[pts.length - 1]!.x;
  }

  private buildNoseGeometry(shape: CatContourResolved['noseShape'], scale: number): THREE.BufferGeometry {
    const sc = Math.max(0.45, Math.min(1.9, scale));
    const s = new THREE.Shape();
    if (shape === 'round') {
      s.absellipse(0, 0, 0.042 * sc, 0.032 * sc, 0, Math.PI * 2, false, 0);
    } else if (shape === 'wide') {
      s.moveTo(-0.060 * sc, 0.014 * sc);
      s.quadraticCurveTo(0, 0.028 * sc, 0.060 * sc, 0.014 * sc);
      s.quadraticCurveTo(0.054 * sc, -0.022 * sc, 0, -0.030 * sc);
      s.quadraticCurveTo(-0.054 * sc, -0.022 * sc, -0.060 * sc, 0.014 * sc);
    } else if (shape === 'small') {
      s.absellipse(0, 0, 0.025 * sc, 0.019 * sc, 0, Math.PI * 2, false, 0);
    } else {
      s.moveTo(-0.040 * sc, 0.011 * sc);
      s.quadraticCurveTo(0, 0.023 * sc, 0.040 * sc, 0.011 * sc);
      s.quadraticCurveTo(0.044 * sc, 0.003 * sc, 0.011 * sc, -0.022 * sc);
      s.quadraticCurveTo(0, -0.028 * sc, -0.011 * sc, -0.022 * sc);
      s.quadraticCurveTo(-0.044 * sc, 0.003 * sc, -0.040 * sc, 0.011 * sc);
    }
    return new THREE.ShapeGeometry(s, 10);
  }

  private updateMouthTube(
    shape: CatContourResolved['mouthShape'],
    scale: number,
    noseY: number,
    offsetY: number,
  ): void {
    const sc = Math.max(0.5, Math.min(1.8, scale));
    const baseY = noseY - 0.032 - offsetY * 0.048;
    const halfW = 0.064 * sc;
    const thick = 0.0050 * Math.max(0.8, Math.sqrt(sc));
    if (shape === 'smile') {
      this.mouthTube.update(
        (t, out) => {
          const x = mix(-halfW * 1.05, halfW * 1.05, t);
          const y = baseY + 0.006 - 0.034 * sc * Math.sin(t * Math.PI);
          out.set(x, y, this.surfaceZ(x, y) + 0.024);
        },
        () => thick,
      );
    } else if (shape === 'flat') {
      this.mouthTube.update(
        (t, out) => {
          const x = mix(-halfW * 0.95, halfW * 0.95, t);
          const y = baseY - 0.008 + 0.004 * Math.sin(t * Math.PI);
          out.set(x, y, this.surfaceZ(x, y) + 0.024);
        },
        () => thick,
      );
    } else if (shape === 'open') {
      const rx = 0.030 * sc;
      const ry = 0.034 * sc;
      const cy = baseY - 0.018 * sc;
      this.mouthTube.update(
        (t, out) => {
          const a = t * Math.PI * 2;
          const x = Math.cos(a) * rx;
          const y = cy + Math.sin(a) * ry;
          out.set(x, y, this.surfaceZ(x, y) + 0.024);
        },
        () => thick * 1.05,
      );
    } else {
      this.mouthTube.update(
        (t, out) => {
          const x = mix(-halfW, halfW, t);
          const y = baseY - 0.020 * sc * Math.sin((Math.abs(x) / Math.max(0.01, halfW)) * Math.PI);
          out.set(x, y, this.surfaceZ(x, y) + 0.024);
        },
        () => thick,
      );
    }
  }

  private buildEarGeometry(shape: CatEarShape): THREE.BufferGeometry {
    let earPts: Array<[number, number]>;
    switch (shape) {
      case 'round':
        earPts = [
          [0.16, -0.04], [0.21, 0.02], [0.22, 0.09], [0.20, 0.16],
          [0.155, 0.215], [0.09, 0.252], [0.032, 0.268], [0.0, 0.272],
        ];
        break;
      case 'tall':
        earPts = [
          [0.19, -0.05], [0.18, 0.06], [0.155, 0.18], [0.12, 0.30],
          [0.072, 0.40], [0.032, 0.455], [0.010, 0.472], [0.0, 0.478],
        ];
        break;
      default:
        earPts = [
          [0.23, -0.05], [0.21, 0.03], [0.18, 0.12], [0.135, 0.21],
          [0.082, 0.28], [0.036, 0.322], [0.012, 0.336], [0.0, 0.340],
        ];
        break;
    }
    const earSplinePts = [
      new THREE.Vector2(0, earPts[0]![1]),
      ...earPts.map(([r, y]) => new THREE.Vector2(r, y)),
    ];
    const geo = new THREE.LatheGeometry(new THREE.SplineCurve(earSplinePts).getSpacedPoints(20), 26);
    geo.setAttribute('rest', geo.attributes.position!.clone());
    return geo;
  }

  private buildWhiskersGeometry(): THREE.BufferGeometry {
    const hw = this.currentContour.headWidth;
    const wLen = this.currentContour.whiskerLength;
    if (wLen <= 0.01) return new THREE.BufferGeometry();
    const xBase = 0.38 * mix(1.0, hw, 0.55);
    const whiskerGeos: Array<{ geo: THREE.BufferGeometry }> = [];
    for (const s of [-1, 1] as const) {
      for (let i = 0; i < 3; i++) {
        const tube = new TaperTube3D(8, 4, this.whiskerMat, 12);
        const y0 = -0.085 - i * 0.048;
        const x0 = s * xBase;
        const z0 = this.surfaceZ(x0, y0) + 0.012;
        const a = new THREE.Vector3(x0, y0, z0);
        const c = new THREE.Vector3(s * (xBase + 0.10 * wLen), y0 - (0.008 + i * 0.006) * wLen, z0 - 0.03 * wLen);
        const b = new THREE.Vector3(s * (xBase + 0.20 * wLen), y0 - (0.022 + i * 0.016) * wLen, z0 - 0.09 * wLen);
        tube.update(
          (t, out) => {
            const u = 1 - t;
            out.set(
              u * u * a.x + 2 * u * t * c.x + t * t * b.x,
              u * u * a.y + 2 * u * t * c.y + t * t * b.y,
              u * u * a.z + 2 * u * t * c.z + t * t * b.z,
            );
          },
          (t) => 0.0042 * (1 - 0.35 * t),
        );
        whiskerGeos.push({ geo: tube.mesh.geometry });
      }
    }
    const merged = mergeStaticGeometries(whiskerGeos);
    for (const w of whiskerGeos) w.geo.dispose();
    return merged;
  }

  private applyContourGeometry(skin: CatSkinConfig): void {
    const contour = resolveCatContour(skin);
    this.currentContour = contour;
    this.tailFluffy = Boolean(skin.tailFluffy);
    const nextCustomRig = skin.id === 'ggbond' || skin.id === 'naiwa';

    const key = [
      skin.id,
      contour.faceShape,
      contour.headWidth.toFixed(3),
      contour.earShape,
      contour.eyeScale.toFixed(3),
      contour.whiskerLength.toFixed(2),
    ].join('|');
    if (key === this.lastContourKey) return;
    this.lastContourKey = key;

    const hw = contour.headWidth;
    const chubby = contour.bodyChubbiness;
    const ctrlPts: Array<[number, number]> = [
      [0.0, 0.0],
      [0.46 * mix(1, chubby, 0.65), 0.006],
      [0.60 * chubby, 0.06],
      [0.74 * chubby, 0.19],
      [0.80 * chubby, 0.43],
      [0.76 * chubby, 0.67],
      [0.68 * chubby, 0.91],
      [0.60 * mix(chubby, hw, 0.25), 1.12],
      [0.57 * mix(chubby, hw, 0.55), 1.32],
      [0.65 * hw, 1.50],
      [0.61 * hw, 1.69],
      [0.52 * hw, 1.87],
      [0.34 * hw, 1.948],
      [0.0, BODY_H],
    ];

    const bodyCurve = new THREE.CatmullRomCurve3(
      ctrlPts.map(([r, y]) => new THREE.Vector3(r, y, 0)),
      false,
      'centripetal',
    );
    this.outlineSamplePts = bodyCurve.getSpacedPoints(360);
    const profile = bodyCurve
      .getSpacedPoints(48)
      .map((q) => new THREE.Vector2(Math.max(0, q.x), q.y));
    profile[0]!.x = 0;
    profile[profile.length - 1]!.x = 0;

    const nextBodyGeo = new THREE.LatheGeometry(profile, 56);
    const bPos = nextBodyGeo.attributes.position!;
    for (let i = 0; i < bPos.count; i++) {
      bPos.setZ(i, bPos.getZ(i) * Z_SCALE);
    }
    nextBodyGeo.computeVertexNormals();
    nextBodyGeo.setAttribute('rest', bPos.clone());
    const oldBodyGeo = this.bodyGeo;
    this.bodyGeo = nextBodyGeo;
    this.bodyMesh.geometry = nextBodyGeo;
    oldBodyGeo.dispose();

    const nextEarGeo = this.buildEarGeometry(contour.earShape);
    const oldEarGeo = this.earGeo;
    this.earGeo = nextEarGeo;
    this.earMountX = nextCustomRig ? 0.46 : 0.295;
    this.earMountY = nextCustomRig ? 0.095 : 0.255;
    for (const e of this.ears) {
      e.mesh.geometry = nextEarGeo;
      e.tilt = nextCustomRig ? 1.08 : 0.06;
      e.group.scale.setScalar(contour.earScale);
    }
    oldEarGeo.dispose();

    const oldWhiskers = this.whiskerMesh.geometry;
    this.whiskerMesh.geometry = this.buildWhiskersGeometry();
    oldWhiskers.dispose();
    this.whiskerMesh.visible = contour.whiskerLength > 0.01;
  }

  private surfaceZ(x: number, y: number): number {
    const ly = HEAD_CY + y;
    const R = Math.max(0.05, this.radiusAtY(ly));
    const ux = clamp(x / R, -0.985, 0.985);
    return R * Z_SCALE * Math.sqrt(Math.max(0, 1 - ux * ux));
  }

  private makeCurvedFacePatchGeo(
    cx: number,
    cy: number,
    rx: number,
    ry: number,
    zOffset: number,
    segs = 16,
  ): THREE.PlaneGeometry {
    const geo = new THREE.PlaneGeometry(2, 2, segs, segs);
    const pos = geo.attributes.position!;
    for (let i = 0; i < pos.count; i++) {
      const u = pos.getX(i);
      const v = pos.getY(i);
      const x = cx + u * rx;
      const y = cy + v * ry;
      pos.setXYZ(i, x, y, this.surfaceZ(x, y) + zOffset);
    }
    geo.computeVertexNormals();
    geo.computeBoundingSphere();
    return geo;
  }

  private spineWeight(y: number): number {
    return smoothstep(0.14, 1.75, y) ** 1.45;
  }

  private sinkWeight(y: number): number {
    return smoothstep(0.18, BODY_H, y);
  }

  private attachLocal(local: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    const w = this.spineWeight(local.y);
    const swell =
      1 +
      this.bend.bellySwell * smoothstep(1.30, 0.65, local.y) * smoothstep(0.0, 0.25, local.y);
    return out
      .set(
        local.x * swell + this.bend.x * w,
        local.y * (1 - this.bend.squash * this.sinkWeight(local.y)),
        local.z * swell + this.bend.z * w,
      )
      .applyMatrix4(this.catRoot.matrixWorld);
  }

  private deformCatBody(): void {
    this.furSystem.setBodyDeform(
      this.bend.x,
      this.bend.z,
      this.bend.squash,
      this.bend.bellySwell,
      this.headRot.pitch,
      this.headRot.yaw,
      this.headRot.roll,
    );
  }

  private placeHeadAndCollar(): void {
    const wHead = this.spineWeight(HEAD_CY);
    const sHead = this.sinkWeight(HEAD_CY);
    this.headMount.position.set(
      this.bend.x * wHead,
      HEAD_CY * (1 - this.bend.squash * sHead),
      this.bend.z * wHead,
    );
    this.headMount.rotation.set(this.headRot.pitch, this.headRot.yaw, this.headRot.roll, 'YXZ');

    if (!this.collarGroup.visible) return;
    const y = this.collarY - 0.18 * clamp(this.headRot.pitch + 0.06, 0, 0.45);
    const s = this.radiusAtY(y) / Math.max(0.05, this.collarR);
    this.collarGroup.scale.set(s, 1, s);
    const w = this.spineWeight(y);
    const dw = (this.spineWeight(y + 0.01) - this.spineWeight(y - 0.01)) / 0.02;
    this.collarGroup.position.set(
      this.bend.x * w,
      y * (1 - this.bend.squash * this.sinkWeight(y)),
      this.bend.z * w,
    );
    const tx = clamp(Math.atan(this.bend.z * dw) * 0.45, -0.16, 0.16);
    const tz = clamp(-Math.atan(this.bend.x * dw) * 0.45, -0.16, 0.16);
    this.collarGroup.rotation.set(tx, 0, tz);
    this.bellGroup.rotation.set(-tx, 0, -tz);
  }

  public setCatSkin(skin: CatSkinConfig): void {
    this.activeCustomRig = skin.id === 'ggbond'
      ? this.ggbondRig
      : skin.id === 'naiwa'
        ? this.naiwaRig
        : null;
    const isCustom = this.activeCustomRig !== null;
    this.applyContourGeometry(skin);
    const p = resolveFurPalette3D(skin, this.renderStyle);
    this.currentPalette = p;
    this.furSystem.applyPalette(p, skin.spots || []);
    const kbTheme = skin.id === 'ggbond' ? 'ggbond' : skin.id === 'naiwa' ? 'naiwa' : 'cat';
    this.desk.rebuildBoard('65', isCustom ? 'user' : 'cat', kbTheme);
    this.desk.setAccentColors(
      skin.id === 'ggbond' ? '#ffe047' : skin.id === 'naiwa' ? '#6cc474' : p.accent,
      skin.id === 'ggbond' ? '#ff7043' : skin.id === 'naiwa' ? '#f7cf46' : p.accentRight,
    );
    this.desk.setStyle(this.renderStyle);

    // 原画帧角色（猪猪侠 / 奶娃）模式下隐藏通用猫身/猫臂/猫耳/猫眼/猫爪，保留真实 3D 映射键盘
    this.bodyMesh.visible = !isCustom;
    for (const e of this.ears) e.group.visible = !isCustom;
    for (const h of this.hindPaws) h.mesh.visible = !isCustom;
    for (const a of this.arms) {
      a.limb.fill.mesh.visible = !isCustom;
      for (const cap of a.limb.caps) cap.visible = !isCustom;
      a.paw.visible = !isCustom;
      a.shoulderLocal.set(a.s * 0.54, 0.78, 0.22);
    }
    this.ggbondRig.setVisible(skin.id === 'ggbond');
    this.naiwaRig.setVisible(skin.id === 'naiwa');

    this.toeMat.color.set(p.toe);
    this.whiskerMat.color.set(p.whisker);
    this.whiskerMat.opacity = p.whiskerOpacity;
    this.blushMat.color.set(p.blush || '#f4889e');
    this.lidArcMat.color.set(p.lid);
    this.squintMat.color.set(p.squintLine);

    const showNose = Boolean(p.nose) && this.currentContour.noseShape !== 'none';
    this.mouthEnabled = Boolean(p.mouth) && this.currentContour.mouthShape !== 'none';
    this.faceGroup.visible = !isCustom && (showNose || this.mouthEnabled);
    this.noseMesh.visible = !isCustom && showNose;
    this.mouthTube.mesh.visible = !isCustom && this.mouthEnabled;
    this.blepMesh.visible = !isCustom && this.mouthEnabled && this.currentContour.mouthShape === 'blep';
    this.updateMouthTube(this.currentContour.mouthShape, this.currentContour.mouthScale, this.noseBaseY, this.currentContour.mouthOffsetY);
    if (p.nose) this.noseMat.color.set(p.nose);
    if (p.mouth) this.mouthMat.color.set(p.mouth);
    this.eyebrowMat.color.set(p.eyebrow || p.lid);

    const lashCol = p.isDarkFur ? '#0b0c10' : p.lid;
    for (const e of this.eyes) {
      const topCol = e.s === 1 && p.rightEyeTop ? p.rightEyeTop : p.eyeTop;
      const botCol = e.s === 1 && p.rightEyeBottom ? p.rightEyeBottom : p.eyeBottom;
      (e.mat.uniforms.uEyeTop!.value as THREE.Color).set(topCol);
      (e.mat.uniforms.uEyeBottom!.value as THREE.Color).set(botCol);
      (e.mat.uniforms.uPupilCol!.value as THREE.Color).set(p.pupil);
      (e.mat.uniforms.uLashCol!.value as THREE.Color).set(lashCol);
      e.mat.uniforms.uRestSquint!.value = this.currentContour.eyeSquint;
      e.mat.uniforms.uIs3D!.value = this.renderStyle === '3d' ? 1.0 : 0.0;
      e.mat.uniforms.uLimbalAmt!.value = p.isDarkFur ? 0.22 : 0.56;
    }
  }

  public spawnBurst(kind: 'heart' | 'sparkle' | 'z' | 'anger' | 'drop' | 'note', _cx: number, _cy: number, count = 4): void {
    this.headMount.updateMatrixWorld(false);
    for (let i = 0; i < count; i++) {
      const pos = new THREE.Vector3(
        (Math.random() - 0.5) * 0.72,
        0.16 + (Math.random() - 0.5) * 0.24,
        0.34,
      ).applyMatrix4(this.headMount.matrixWorld);
      this.spawnFx(
        kind,
        pos,
        new THREE.Vector3((Math.random() - 0.5) * 0.28, 0.34 + Math.random() * 0.22, 0.04),
        kind === 'heart' || kind === 'z' || kind === 'note' ? 0.24 : 0.20,
        1.25,
      );
    }
  }

  public hitZoneAt(
    localX: number,
    localY: number,
    width: number,
    height: number,
    showKeymap = true,
  ): PetHitZone {
    if (width < 4 || height < 4) return null;
    const nx = (localX / width) * 2 - 1;
    const ny = -((localY / height) * 2 - 1);
    this.raycaster.setFromCamera(new THREE.Vector2(nx, ny), this.camera);

    if (this.peekAmt < 0.50 && !this.activeCustomRig) {
      const tailHits = this.raycaster.intersectObjects(this.tailHitMeshes, false);
      if (tailHits.length > 0) return 'tail';
    }

    const bodyHits = this.raycaster
      .intersectObjects(this.petMeshes, false)
      .filter((h) => h.object.visible);
    if (bodyHits.length > 0) {
      this.headMount.updateMatrixWorld(true);
      const localPt = bodyHits[0]!.point.clone();
      this.headMount.worldToLocal(localPt);
      return localPt.y >= (this.activeCustomRig ? -0.35 : -0.05) ? 'head' : 'body';
    }

    if (showKeymap && this.desk.deskGroup.visible) {
      const deskHits = this.raycaster.intersectObject(this.desk.deskGroup, true);
      if (deskHits.length > 0) return 'desk';
    }
    return null;
  }

  public hitTest(
    localX: number,
    localY: number,
    width: number,
    height: number,
    showKeymap = true,
  ): boolean {
    return this.hitZoneAt(localX, localY, width, height, showKeymap) !== null;
  }

  public keycapAt(
    localX: number,
    localY: number,
    width: number,
    height: number,
    showKeymap = true,
  ): PetRenderKeyInfo | null {
    if (!showKeymap || width < 4 || height < 4) return null;
    const nx = (localX / width) * 2 - 1;
    const ny = -((localY / height) * 2 - 1);
    this.raycaster.setFromCamera(new THREE.Vector2(nx, ny), this.camera);
    return this.desk.raycastKeycap(this.raycaster);
  }

  private triggerKeyById(kuroKeyId: string, bubbleLabel?: string, preferredHand?: 'left' | 'right'): void {
    const k = this.desk.getKeyById(kuroKeyId);
    if (!k) return;
    this.lastInput = this.elapsed;
    this.lastKey = this.elapsed;
    if (this.asleep) {
      this.asleep = false;
      this.wakeAt = this.elapsed;
      this.sSquash.kick(-0.9);
    }

    this.strokes.push(this.elapsed);

    if (this.activeCustomRig) {
      if (this.elapsed - this.rigComboAt < 1.85) {
        this.rigCombo += 1;
      } else {
        this.rigCombo = 1;
      }
      this.rigComboAt = this.elapsed;
      if (this.rigCombo === 4 || (this.rigCombo >= 8 && this.rigCombo % 8 === 0)) {
        this.headMount.updateMatrixWorld(false);
        for (let i = 0; i < 4; i++) {
          const spPos = new THREE.Vector3(
            (Math.random() - 0.5) * 0.78,
            0.78 + (Math.random() - 0.5) * 0.22,
            0.34,
          ).applyMatrix4(this.headMount.matrixWorld);
          this.spawnFx(
            'sparkle',
            spPos,
            new THREE.Vector3((Math.random() - 0.5) * 0.42, 0.26 + Math.random() * 0.20, 0.04),
            0.18,
            0.68,
          );
        }
      }
    }

    const useTail = !this.activeCustomRig && !this.isCross && (this.desk.isRightEdgeTailKey(k.spec.id) || k.spec.id === 'enter');
    if (useTail) {
      this.triggerTailKey(k.spec.id, bubbleLabel || k.spec.bubble || k.spec.label || k.spec.id);
      return;
    }

    const mousingNow = this.activeCustomRig
      ? this.isMousing() && this.elapsed - this.lastKey > 0.45
      : this.isMousing();
    const isLeftSideScreen = k.spec.id === 'space' && preferredHand
      ? preferredHand === 'left'
      : k.x < 0.05;
    if (this.activeCustomRig) {
      this.rigNewKeyPulse = true;
      this.rigLastKeySide = isLeftSideScreen ? -1 : 1;
    }
    const pawKey: 'L' | 'R' = mousingNow ? 'R' : isLeftSideScreen ? 'L' : 'R';
    const paw = this.paws[pawKey];
    paw.from.copy(paw.pos);
    paw.keyId = k.spec.id;
    paw.t0 = this.elapsed;
    paw.lastActive = this.elapsed;
    const keyWorld = this.desk.keyTopWorld(k.spec.id, this.tmpV1);
    if (k.spec.id === 'space') {
      keyWorld.x += paw.side * 0.18;
    }
    paw.dur = clamp(paw.pos.distanceTo(keyWorld) * 0.082, 0.045, 0.090);
    paw.down = true;
    this.desk.setKeyDown(k.spec.id, true);

    this.sSquash.kick(0.32);
    this.sPitch.kick(0.75);
    if (this.showKeyBubbles) {
      this.spawnKeyPopup(k.spec.id, bubbleLabel || k.spec.bubble || k.spec.label || k.spec.id, paw.side);
    }
    if (!this.activeCustomRig && this.elapsed - this.lastNoteFxAt > 0.72) {
      this.lastNoteFxAt = this.elapsed;
      this.headMount.updateMatrixWorld(false);
      const nPos = this.tmpFxPos.set(0.48, 0.34, 0.14).applyMatrix4(this.headMount.matrixWorld).clone();
      this.spawnFx('note', nPos, new THREE.Vector3(0.12, 0.34, 0.04), 0.23, 1.35);
    }
  }

  private releaseKeyById(kuroKeyId: string): void {
    const k = this.desk.getKeyById(kuroKeyId);
    if (!k) return;
    if (this.tailTap.keyId === k.spec.id) this.tailTap.down = false;
    this.desk.setKeyDown(k.spec.id, false);
    if (this.paws.L.keyId === k.spec.id) this.paws.L.down = false;
    if (this.paws.R.keyId === k.spec.id) this.paws.R.down = false;
    for (const p of this.popups) {
      if (p.keyId === k.spec.id && p.upAt === null) p.upAt = this.elapsed;
    }
  }

  private syncReadXState(width: number, height: number, state: PetRenderState, now: number): void {
    // 1. 皮肤切换
    if (state.skin !== this.currentSkinId) {
      this.currentSkinId = state.skin;
      this.setCatSkin(skinConfigForReadX(state.skin));
    }

    // 2. 配饰同步（none 时保持纯净 KuroCat；其它配饰随 ReadX 设置显示）
    const acc = state.accessory ?? 'none';
    if (acc !== this.currentAccessory) {
      this.currentAccessory = acc;
    }
    const isCustom = this.activeCustomRig !== null;
    const showCollar = !isCustom && acc !== 'none';
    this.collarGroup.visible = showCollar;
    this.bowtieGroup.visible = acc === 'bowtie' && !isCustom;
    this.bellGroup.visible = acc === 'fruitcap' && !isCustom;
    this.scarfGroup.visible = acc === 'scarf' && !isCustom;
    this.fruitcapGroup.visible = acc === 'fruitcap' && !isCustom;
    this.gradcapGroup.visible = acc === 'gradcap' && !isCustom;
    this.glassesGroup.visible = (acc === 'glasses' || state.mood === 'thinking') && !isCustom;
    this.rigWorking = state.mood === 'working';
    if (showCollar) {
      this.collarMat.color.set(acc === 'scarf' ? '#c84d44' : '#2e6e54');
    }

    // 3. 耳机 & 拖拽 & 贴边偷看 & 桌面专注状态
    if (state.voicePlaying !== this.headsetOn) {
      this.headsetOn = state.voicePlaying;
      if (this.headsetOn) this.sHeadset.kick(1.8);
    }
    this.isDragging = state.dragging;
    this.dropHover = state.dropHover;
    this.focusRunning = state.focusRunning;
    this.focusClock = state.focusClock;
    this.drinkMood = state.mood === 'drink';
    this.peekEdge = state.peekEdge;
    if (state.peekEdge !== 'none') this.peekVisualEdge = state.peekEdge;

    // 4. 情绪状态同步
    this.waveGoal = state.mood === 'done' || state.mood === 'petted' || state.mood === 'waiting' ? 1 : 0;
    if (state.mood === 'sleeping') {
      if (!this.asleep) {
        this.asleep = true;
        this.isCross = false;
        this.idleAct = null;
        this.nextZ = this.elapsed + 0.45;
      }
    } else if (this.asleep) {
      this.asleep = false;
      this.wakeAt = this.elapsed;
      this.sSquash.kick(-0.9);
    }

    if (state.mood === 'angry' || state.mood === 'error') {
      if (!this.isCross) {
        this.isCross = true;
        this.crossHuffDir = this.cursorNdc.x >= 0 ? -1 : 1;
        this.thumpPhase = 0;
        this.curiousUntil = -100;
        this.idleAct = null;
      }
    } else {
      this.isCross = false;
    }

    if (state.lastPetAt !== this.lastTrackedPetAt) {
      this.lastTrackedPetAt = state.lastPetAt;
      this.petting = true;
      this.petUntil = this.elapsed + 1.5;
      this.sSquash.kick(0.32);
    }
    if (state.mood === 'petted' || state.mood === 'done') {
      this.chinUntil = Math.max(this.chinUntil, this.elapsed + 0.35);
    }
    if (state.lastTailSlapAt !== this.lastTrackedTailSlapAt) {
      this.lastTrackedTailSlapAt = state.lastTailSlapAt;
      this.sTailRecoil.kick(5.0);
      this.tailGlanceUntil = this.elapsed + 1.55;
      this.sSquash.kick(-0.35);
      this.sYaw.kick(1.2);
    }

    // 5. 光标追踪与无线鼠标跟随
    if (state.cursor) {
      if (Math.hypot(state.cursor.x - this.lastCursorX, state.cursor.y - this.lastCursorY) > 1.5) {
        this.lastCursorX = state.cursor.x;
        this.lastCursorY = state.cursor.y;
        const nx = clamp(state.cursor.x / Math.max(1, width), 0, 1);
        const ny = clamp(state.cursor.y / Math.max(1, height), 0, 1);
        this.cursorNdc.set(nx * 2 - 1, -(ny * 2 - 1));
        this.cursorActiveAt = this.elapsed;
        if (this.elapsed - this.lastKey > 0.55) {
          this.desk.setMouseNormalized(nx, ny);
          this.lastMouse = this.elapsed;
          this.paws.L.lastActive = this.elapsed;
        }
      }
    }

    // 6. 真实键盘映射脉冲 + 后台处理自动敲击演示
    if (state.lastKeyPulseAt !== this.lastTrackedKeyPulseAt) {
      this.lastTrackedKeyPulseAt = state.lastKeyPulseAt;
      if (this.lastWorkingKeyId) {
        this.releaseKeyById(this.lastWorkingKeyId);
        this.lastWorkingKeyId = null;
      }
      const kuroId = resolveKuroKeyIdFromReadX(state.lastKey?.keyId, state.lastKey?.hand);
      this.triggerKeyById(kuroId, state.lastKey?.label, state.lastKey?.hand);
    }

    // 同步松开的键
    const currentKuroActive = new Set<string>();
    for (const rKeyId of state.activeKeyIds) {
      currentKuroActive.add(resolveKuroKeyIdFromReadX(rKeyId));
    }
    for (const prevId of this.prevActiveKeyIds) {
      if (!currentKuroActive.has(prevId)) {
        this.releaseKeyById(prevId);
      }
    }
    this.prevActiveKeyIds = currentKuroActive;

    const userTyping = now - state.lastKeyPulseAt < 720 || state.activeKeysCount > 0;
    if (state.showKeymap && state.mood === 'working' && !userTyping) {
      if (now - this.lastWorkingStepAt >= 200) {
        this.lastWorkingStepAt = now;
        if (this.lastWorkingKeyId) this.releaseKeyById(this.lastWorkingKeyId);
        const kId = WORKING_DEMO_KEYS[this.workingStepIndex % WORKING_DEMO_KEYS.length]!;
        this.workingStepIndex = (this.workingStepIndex + 1) % WORKING_DEMO_KEYS.length;
        this.lastWorkingKeyId = kId;
        this.triggerKeyById(kId);
      }
    } else if (this.lastWorkingKeyId && (userTyping || state.mood !== 'working')) {
      this.releaseKeyById(this.lastWorkingKeyId);
      this.lastWorkingKeyId = null;
    }

    // 控制桌面键鼠显隐
    if (!state.showKeymap && this.peekAmt < 0.05) {
      this.desk.deskGroup.visible = false;
    }
  }

  public render(width: number, height: number, state: PetRenderState, now: number): void {
    if (this.disposed) return;
    const dt = Math.min(0.05, Math.max(0.001, (now - this.prevNow) / 1000));
    this.prevNow = now;

    const w = Math.max(1, Math.round(width));
    const h = Math.max(1, Math.round(height));
    const dpr = Math.min(1.75, window.devicePixelRatio || 1);
    if (w !== this.lastW || h !== this.lastH || dpr !== this.lastDpr) {
      this.lastW = w;
      this.lastH = h;
      this.lastDpr = dpr;
      this.renderer.setPixelRatio(dpr);
      this.renderer.setSize(w, h, false);
      this.camera.aspect = w / h;
      this.camera.updateProjectionMatrix();
      this.lastCamKey = '';
    }

    this.syncReadXState(w, h, state, now);
    this.update(dt, state.showKeymap);
    this.renderer.render(this.scene, this.camera);
  }

  private triggerTailKey(keyId: string, bubbleLabel: string): void {
    this.tailTap.keyId = keyId;
    this.tailTap.from = this.tailTap.reach;
    this.tailTap.t0 = this.elapsed;
    this.tailTap.dur = 0.135;
    this.tailTap.down = true;
    this.tailTap.landAt = this.elapsed;
    this.desk.setKeyDown(keyId, true);
    this.sSquash.kick(0.24);
    if (this.showKeyBubbles) {
      this.spawnKeyPopup(keyId, bubbleLabel, 1);
    }
  }

  private spawnKeyPopup(keyId: string, label: string, side: -1 | 1): void {
    if (this.peekAmt > 0.35) return;
    const clean = label.length > 6 ? label.slice(0, 6) : label;
    const { tex, aspect } = getPopupTexture(clean, this.activeCustomRig !== null);
    const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false });
    const sprite = new THREE.Sprite(mat);
    const baseH = 0.25;
    const baseW = baseH * aspect;
    sprite.scale.set(baseW, baseH, 1);
    sprite.renderOrder = 40;
    const kp = this.desk.keyTopWorld(keyId, this.tmpV2);
    sprite.position.set(kp.x, kp.y + 0.14, kp.z);
    this.scene.add(sprite);
    this.popups.push({
      keyId,
      sprite,
      baseW,
      baseH,
      t0: this.elapsed,
      upAt: null,
      side,
    });
    if (this.popups.length > 5) {
      const old = this.popups.shift()!;
      this.scene.remove(old.sprite);
      old.sprite.material.dispose();
    }
  }

  private spawnFx(
    kind: Fx3D['kind'],
    pos: THREE.Vector3,
    vel: THREE.Vector3,
    size: number,
    dur: number,
  ): void {
    const mat = new THREE.SpriteMaterial({
      map: getFxTexture(kind),
      transparent: true,
      depthTest: false,
    });
    const sprite = new THREE.Sprite(mat);
    sprite.position.copy(pos);
    sprite.scale.set(size, size, 1);
    sprite.renderOrder = 44;
    this.scene.add(sprite);
    this.fxList.push({ sprite, kind, vel, t0: this.elapsed, dur, size, baseX: pos.x });
  }

  private spawnSlamFx(): void {
    this.lastSlam = this.elapsed;
    this.sDeskHop.kick(0.70);
    this.sSquash.kick(0.32);
    const impact = this.tailCurve.points[this.tailCurve.points.length - 1]!;
    this.spawnFx('bang', new THREE.Vector3(impact.x, impact.y + 0.08, impact.z + 0.04), new THREE.Vector3(0, 0.08, 0), 0.34, 0.22);
    for (const side of [-1, 1] as const) {
      this.spawnFx(
        'dust',
        new THREE.Vector3(impact.x + side * 0.07, impact.y + 0.05, impact.z + 0.06),
        new THREE.Vector3(side * 0.45, 0.36, 0.16),
        0.13,
        0.38,
      );
    }
  }

  private frustumEdgeX(targetNdcX: number, worldY: number, worldZ: number): number {
    this.tmpMat4.multiplyMatrices(this.camera.projectionMatrix, this.camera.matrixWorldInverse);
    const e = this.tmpMat4.elements;
    const denom = e[0]! - targetNdcX * e[3]!;
    if (Math.abs(denom) < 1e-6) return this.camAnchor.x;
    const num =
      (targetNdcX * e[7]! - e[4]!) * worldY +
      (targetNdcX * e[11]! - e[8]!) * worldZ +
      (targetNdcX * e[15]! - e[12]!);
    return num / denom;
  }

  private isMousing(): boolean {
    return !this.asleep && this.elapsed - this.lastMouse < 1.35;
  }

  private update(dt: number, showKeymap: boolean): void {
    this.elapsed += dt;
    const t = this.elapsed;

    // 1) 相机居中框选（24.5° 俯角展现麻薯猫 + 机械键盘 + 无线鼠标）
    const az = (this.sOrbitAz.step(this.orbitAzimuthTarget, dt) * Math.PI) / 180;
    const el = (this.sOrbitEl.step(this.orbitElevTarget, dt) * Math.PI) / 180;
    const effAz = az * (1 - clamp(this.peekAmt, 0, 1));
    const camKey = `${effAz.toFixed(4)}|${el.toFixed(4)}|${this.camera.aspect.toFixed(4)}`;
    if (camKey !== this.lastCamKey) {
      this.lastCamKey = camKey;
      const baseDist = 8.1;
      const reqHalfW = 1.56;
      const tanHalfFov = Math.tan((this.camera.fov * Math.PI) / 360);
      const aspectFitDist = reqHalfW / (tanHalfFov * Math.max(0.55, this.camera.aspect));
      const dist = Math.max(baseDist, aspectFitDist);
      this.camera.position.set(
        this.camAnchor.x + Math.sin(effAz) * Math.cos(el) * dist,
        this.camAnchor.y + Math.sin(el) * dist,
        this.camAnchor.z + Math.cos(effAz) * Math.cos(el) * dist,
      );
      this.camera.lookAt(this.camAnchor);
    }

    // 2) 情绪与互动弹簧状态机
    this.strokes = this.strokes.filter((s) => t - s < 1.0);
    this.excite += (Math.min(1, this.strokes.length / 7.5) - this.excite) * approach(7.5, dt);

    const scruffWanted = this.isDragging;
    const peekWanted = this.peekEdge !== 'none' && !scruffWanted;
    this.peekAmt = clamp(this.sPeek.step(peekWanted ? 1 : 0, dt), 0, 1.06);
    const peek = clamp(this.peekAmt, 0, 1);
    this.peekHover = clamp(this.sPeekHover.step(peekWanted && this.petting ? 1 : 0, dt), 0, 1);

    this.scruffAmt = clamp(this.sScruff.step(scruffWanted ? 1 : 0, dt), 0, 1.12);
    const scruff = clamp(this.scruffAmt, 0, 1);
    const targetScruffSwing = scruffWanted ? Math.sin(t * 3.9) * 0.44 : 0;
    this.scruffSwing = clamp(this.sScruffSwing.step(targetScruffSwing, dt), -2.2, 2.2);

    const chinActive = !this.isCross && !scruffWanted && t < this.chinUntil;
    this.chinAmt += ((chinActive ? 1 : 0) - this.chinAmt) * approach(10, dt);
    if (this.chinAmt < 0.004 && !chinActive) this.chinAmt = 0;
    if (chinActive && this.chinAmt > 0.42 && t >= this.nextHeartAt) {
      this.nextHeartAt = t + 0.55 + Math.random() * 0.25;
      this.headMount.updateMatrixWorld(false);
      const side = Math.random() < 0.5 ? -1 : 1;
      const hPos = this.tmpFxPos
        .set(side * (0.42 + Math.random() * 0.14), 0.06 + Math.random() * 0.12, 0.26)
        .applyMatrix4(this.headMount.matrixWorld)
        .clone();
      this.spawnFx('heart', hPos, new THREE.Vector3(side * 0.08, 0.44, 0.02), 0.22, 1.45);
    }

    this.tailRecoil = clamp(this.sTailRecoil.step(0, dt), 0, 1.2);
    const tailGlanceNow = !this.isCross && !scruffWanted && t < this.tailGlanceUntil;
    this.tailGlanceAmt += ((tailGlanceNow ? 1 : 0) - this.tailGlanceAmt) * approach(12, dt);

    const wantSleep = this.asleep && !scruffWanted ? 1 : 0;
    this.sleepAmt += (wantSleep - this.sleepAmt) * approach(wantSleep ? 1.5 : 6.5, dt);
    if (this.sleepAmt < 0.002 && !wantSleep) this.sleepAmt = 0;

    if (this.petting && t > this.petUntil) {
      this.petting = false;
    }
    const petActive = this.petting && !this.isCross && !scruffWanted;

    const curiousNow = !this.asleep && !this.isCross && !scruffWanted && t < this.curiousUntil;
    const curious = clamp(this.sCurious.step(curiousNow ? 1 : 0, dt), 0, 1);
    const cross = clamp(this.sCross.step(this.isCross ? 1 : 0, dt), 0, 1);

    // 自主小动作（歪头、抖耳、慢眨眼、四处张望、舔爪洗脸、打哈欠、伸懒腰、踩奶）
    if (this.idleAct && t > this.idleAct.t0 + this.idleAct.dur) this.idleAct = null;
    if (
      !this.idleAct &&
      !this.asleep &&
      !scruffWanted &&
      !peekWanted &&
      !chinActive &&
      !petActive &&
      !this.isCross &&
      !curiousNow &&
      t >= this.nextIdleAct &&
      t - this.lastInput > 2.8
    ) {
      const pool: IdleAct3D['kind'][] = ['tilt', 'ear', 'slowBlink', 'look', 'tail', 'groom', 'stretch', 'knead', 'yawn'];
      const kind = pool[Math.floor(Math.random() * pool.length)]!;
      const durMap: Record<IdleAct3D['kind'], number> = {
        tilt: 1.9, ear: 0.46, slowBlink: 1.45, look: 2.1, tail: 1.1,
        doze: 3.5, yawn: 2.5, stretch: 2.7, groom: 3.4, knead: 3.8,
      };
      this.groomSparkleFired = false;
      this.kneadPhase = 0;
      this.idleAct = { kind, t0: t, dur: durMap[kind], side: Math.random() < 0.5 ? -1 : 1 };
      this.nextIdleAct = t + durMap[kind] + 3.6 + Math.random() * 4.4;
    }
    const act = this.idleAct;
    const actU = act ? clamp((t - act.t0) / act.dur, 0, 1) : 0;
    const actEnv = act ? smoothstep(0, 0.25, actU) * (1 - smoothstep(0.7, 1, actU)) : 0;

    let targetDozeLid = 0;
    let targetDozeNod = 0;
    let targetYawn = 0;
    let targetStretch = 0;
    let targetGroom = 0;
    let targetGroomLick = 0;
    let targetEarPressL = 0;
    let targetEarPressR = 0;
    let targetKnead = 0;
    let groomPitch = 0;
    let groomRoll = 0;
    let dozeRoll = 0;

    if (act && act.kind === 'yawn') {
      targetYawn = smoothstep(0.06, 0.34, actU) * (1 - smoothstep(0.68, 0.94, actU));
    } else if (act && act.kind === 'stretch') {
      targetStretch = smoothstep(0.06, 0.28, actU) * (1 - smoothstep(0.74, 0.96, actU));
    } else if (act && act.kind === 'groom') {
      targetGroom = smoothstep(0.0, 0.14, actU) * (1 - smoothstep(0.86, 1.0, actU));
      if (actU >= 0.12 && actU < 0.44) {
        const lp = ((actU - 0.12) / 0.32) * 2;
        const beat = Math.sin((lp % 1) * Math.PI);
        targetGroomLick = beat;
        groomPitch = 0.16 * beat;
        groomRoll = act.side * 0.14;
      } else if (actU >= 0.44 && actU < 0.84) {
        const wp = ((actU - 0.44) / 0.40) * 2;
        const frac = wp % 1;
        const earContact = Math.sin(smoothstep(0.18, 0.78, frac) * Math.PI);
        if (act.side < 0) targetEarPressL = earContact;
        else targetEarPressR = earContact;
        groomRoll = act.side * (-0.12 + Math.sin(frac * Math.PI) * 0.18);
      } else if (actU >= 0.84 && !this.groomSparkleFired) {
        this.groomSparkleFired = true;
        this.headMount.updateMatrixWorld(false);
        for (const k of [0, 1]) {
          const sPos = this.tmpFxPos
            .set(act.side * (0.44 + k * 0.14), 0.16 - k * 0.16, 0.32)
            .applyMatrix4(this.headMount.matrixWorld)
            .clone();
          this.spawnFx('sparkle', sPos, new THREE.Vector3(act.side * 0.12, 0.26, 0.04), 0.22 - k * 0.04, 0.65);
        }
      }
    } else if (act && act.kind === 'knead') {
      targetKnead = smoothstep(0.0, 0.14, actU) * (1 - smoothstep(0.84, 1.0, actU));
      this.kneadPhase += dt * 4.4;
    }

    this.dozeLidClose += (targetDozeLid - this.dozeLidClose) * approach(12, dt);
    this.dozeNod += (targetDozeNod - this.dozeNod) * approach(9, dt);
    this.yawnAmt += (targetYawn - this.yawnAmt) * approach(12, dt);
    this.stretchAmt += (targetStretch - this.stretchAmt) * approach(8, dt);
    this.groomAmt += (targetGroom - this.groomAmt) * approach(12, dt);
    this.groomLickAmt += (targetGroomLick - this.groomLickAmt) * approach(18, dt);
    this.groomEarPressL += (targetEarPressL - this.groomEarPressL) * approach(16, dt);
    this.groomEarPressR += (targetEarPressR - this.groomEarPressR) * approach(16, dt);
    this.kneadAmt += (targetKnead - this.kneadAmt) * approach(9, dt);

    const anyCozySquint = (petActive || this.chinAmt > 0.25 || this.kneadAmt > 0.30) && !this.isCross && !scruffWanted;
    this.squintAmt += ((anyCozySquint ? 1 : 0) - this.squintAmt) * approach(12, dt);

    // 3) 键盘与无线鼠标更新
    const deskHopY = this.sDeskHop.step(0, dt);
    this.desk.update(dt, false, false, deskHopY, this.focusRunning, this.focusClock, this.drinkMood, t);
    this.desk.deskGroup.position.y = -peek * 1.65;
    this.desk.deskGroup.visible = showKeymap && peek < 0.85;
    this.catShadow.visible = peek < 0.35;

    // 搬运香蕉道具 & 极客小憩睡眠眼罩/枕头同步
    const carryingBanana = this.isDragging || this.dropHover;
    this.bananaPropGroup.visible = carryingBanana;
    if (carryingBanana) {
      this.bananaPropGroup.rotation.z = Math.sin(t * 5.2) * 0.08;
    }
    this.sleepMaskGroup.visible = !this.activeCustomRig && this.sleepAmt > 0.45;
    this.sleepPillowMesh.visible = !this.activeCustomRig && this.sleepAmt > 0.45 && showKeymap && peek < 0.35;

    // 4) 脊柱倾仰、压扁与呼吸
    const mousing = this.isMousing();
    const typingActive = t - this.lastKey < 0.65 || this.paws.L.down || this.paws.R.down;
    const striking =
      this.paws.L.down && (!this.paws.R.down || this.paws.L.t0 >= this.paws.R.t0)
        ? this.paws.L
        : this.paws.R.down
          ? this.paws.R
          : null;

    const peekCalm = 1 - peek;
    let targetShift = 0;
    if (scruff > 0.08) targetShift = -this.scruffSwing * 0.19 * scruff;
    else if (peekWanted) targetShift = 0;
    else if (mousing) targetShift = -0.24;
    else if (striking && striking.keyId) {
      const kt = this.desk.keyTopWorld(striking.keyId, this.tmpV1);
      targetShift = clamp((kt.x - 0.14) * 0.15, -0.22, 0.22);
    } else if (this.tailTap.reach > 0.1) {
      targetShift = 0.08 * this.tailTap.reach;
    } else if (this.kneadAmt > 0.05) {
      targetShift = Math.sin(this.kneadPhase) * 0.06 * this.kneadAmt;
    }

    const targetHunch = scruff > 0.1
      ? -0.04 * scruff
      : peekWanted
        ? 0
        : typingActive
          ? 0.09 + 0.08 * this.excite
          : curious * 0.07 + this.stretchAmt * 0.16 + this.kneadAmt * 0.06 + (petActive ? -0.05 : 0);
    const targetSquash =
      (this.sleepAmt * 0.20 +
        (petActive ? 0.06 : 0) +
        this.dozeNod * 0.07 -
        curious * 0.04 -
        this.yawnAmt * 0.06 -
        this.stretchAmt * 0.12 -
        scruff * 0.07) *
        peekCalm +
      (petActive ? 0.025 * peek : 0) +
      Math.sin(t * 2.0) * 0.014;

    this.bend.x = this.sShift.step(targetShift * peekCalm, dt) * peekCalm;
    this.bend.z = this.sHunch.step(targetHunch * peekCalm, dt) * peekCalm;
    this.bend.squash = this.sSquash.step(targetSquash, dt);
    this.bend.bellySwell =
      (this.sleepAmt * 0.095 + (typingActive ? 0.035 : 0) - scruff * 0.16 - this.stretchAmt * 0.05) * peekCalm;

    const baseRotZ = clamp(scruff * this.scruffSwing * 0.21, -0.38, 0.38);
    const baseRootX = this.homePos.x + Math.sin(baseRotZ) * 1.32;
    const baseRootY = this.homePos.y + scruff * 0.08 + (1 - Math.cos(baseRotZ)) * 0.55;
    const baseRootZ = this.homePos.z;

    const peekEdgeSign = this.peekVisualEdge === 'left' ? -1 : 1;
    const peekInwardDir = -peekEdgeSign;
    const peekHeadY = this.camAnchor.y + 0.08;
    const peekZPlane = this.homePos.z + 0.35;

    if (peek > 0.004) {
      this.camera.updateMatrixWorld(false);
      const hWorld = HEAD_CY * this.catRoot.scale.y;
      const extraPop = this.peekHover * 0.12;
      const headBorderX = this.frustumEdgeX(peekEdgeSign, peekHeadY, peekZPlane);
      const goalRotZ = peekEdgeSign * 1.28;
      const wantHeadX = headBorderX + peekInwardDir * (0.34 + extraPop);

      const goalRootX = wantHeadX + Math.sin(goalRotZ) * hWorld;
      const goalRootY = peekHeadY - Math.cos(goalRotZ) * hWorld;
      this.catRoot.position.set(
        mix(baseRootX, goalRootX, peek),
        mix(baseRootY, goalRootY, peek),
        mix(baseRootZ, peekZPlane, peek),
      );
      this.catRoot.rotation.z = mix(baseRotZ, goalRotZ, peek);
      this.catRoot.updateMatrixWorld(true);
    } else {
      this.catRoot.position.set(baseRootX, baseRootY, baseRootZ);
      this.catRoot.rotation.z = baseRotZ;
    }

    const scruffSwingClamped = clamp(this.scruffSwing, -1.6, 1.6);
    for (const hp of this.hindPaws) {
      hp.mesh.visible = !this.activeCustomRig && peek < 0.30;
      hp.mesh.position.set(
        hp.baseX * (1 - scruff * 0.28) + scruff * scruffSwingClamped * 0.04,
        hp.baseY - scruff * 0.10 + Math.abs(scruffSwingClamped) * scruff * 0.015,
        hp.baseZ + scruff * 0.05,
      );
      hp.mesh.rotation.x = scruff * 0.45;
      hp.mesh.rotation.z = scruff * scruffSwingClamped * 0.14;
    }

    // 5) 头部旋转与丝滑视线追踪
    const gx = Math.tanh(this.cursorNdc.x * 1.45);
    const gy = Math.tanh(this.cursorNdc.y * 1.35);
    const lookCursor = t - this.cursorActiveAt < 2.5;

    let targetYaw = 0;
    let targetPitch = -0.03;
    let targetRoll = 0;
    let targetGazeX = 0;
    let targetGazeY = 0;

    if (this.asleep) {
      targetPitch = 0.16;
      targetRoll = 0.08;
    } else if (scruff > 0.15) {
      targetPitch = -0.08;
      targetRoll = -this.scruffSwing * 0.10 * scruff;
      targetGazeX = clamp(this.scruffSwing * 0.45, -0.75, 0.75);
      targetGazeY = 0.15;
    } else if (this.chinAmt > 0.2) {
      this.rub += dt * 3.6;
      targetPitch = -0.22 * this.chinAmt;
      targetRoll = Math.sin(this.rub) * 0.11 * this.chinAmt;
    } else if (petActive) {
      this.rub += dt * 4.5;
      targetYaw = this.petX * 0.16;
      targetPitch = -0.10;
      targetRoll = Math.sin(this.rub) * 0.14;
    } else if (lookCursor && (curiousNow || t - this.lastKey > 0.65)) {
      targetYaw = gx * (0.20 + curious * 0.14);
      targetPitch = -0.04 - gy * 0.14;
      targetRoll = gx * (0.05 + curious * 0.13);
      targetGazeX = gx;
      targetGazeY = gy;
    } else if (striking && striking.keyId) {
      const kt = this.desk.keyTopWorld(striking.keyId, this.tmpV1);
      const bias = clamp((kt.x - 0.12) * 0.42, -1, 1);
      targetYaw = bias * 0.18;
      targetPitch = 0.04;
      targetRoll = bias * 0.07;
      targetGazeX = bias * 0.68;
      targetGazeY = -0.52;
    }

    if (act) {
      if (act.kind === 'tilt') targetRoll += act.side * 0.19 * actEnv;
      if (act.kind === 'look') {
        targetYaw += act.side * 0.22 * actEnv;
        targetGazeX = mix(targetGazeX, act.side * 0.85, actEnv);
      }
      if (act.kind === 'yawn') {
        targetPitch -= this.yawnAmt * 0.22;
        targetRoll += dozeRoll;
      }
      if (act.kind === 'stretch') {
        targetPitch -= this.stretchAmt * 0.16;
      }
      if (act.kind === 'groom') {
        targetPitch += groomPitch;
        targetRoll += groomRoll;
      }
      if (act.kind === 'knead') {
        targetPitch += 0.06 * this.kneadAmt;
        targetRoll += Math.sin(this.kneadPhase) * 0.08 * this.kneadAmt;
      }
    }
    if (this.tailGlanceAmt > 0.05) {
      targetYaw = mix(targetYaw, 0.30, this.tailGlanceAmt * 0.82);
      targetGazeX = mix(targetGazeX, 0.90, this.tailGlanceAmt * 0.85);
      targetGazeY = mix(targetGazeY, -0.32, this.tailGlanceAmt * 0.6);
    }
    if (cross > 0.05) {
      targetYaw = mix(targetYaw, this.crossHuffDir * 0.20, cross * 0.65);
      targetGazeX = mix(targetGazeX, this.crossHuffDir * 0.72, cross * 0.65);
    }

    const wakeEl = t - this.wakeAt;
    const wakeShake = wakeEl >= 0 && wakeEl < 0.55 ? Math.sin(wakeEl * 36) * 0.20 * (1 - wakeEl / 0.55) : 0;

    this.headRot.pitch = this.sPitch.step(targetPitch, dt);
    this.headRot.yaw = this.sYaw.step(targetYaw, dt);
    this.headRot.roll = this.sRoll.step(targetRoll, dt) + wakeShake;

    this.deformCatBody();
    this.placeHeadAndCollar();

    if (this.activeCustomRig) {
      this.yawnGroup.visible = false;
      this.happyMouthMesh.visible = false;
      this.lickTongueMesh.visible = false;
      this.faceGroup.visible = false;
    } else {
      const showHappyFace = !this.asleep && !this.isCross && this.waveGoal > 0.5 && this.yawnAmt <= 0.04;
      if (this.yawnAmt > 0.04) {
        this.yawnGroup.visible = true;
        this.happyMouthMesh.visible = false;
        const y = Math.min(1, this.yawnAmt);
        this.yawnGroup.scale.set(0.45 + 0.55 * y, 0.14 + 0.86 * y, 1);
        const showRestMouth = this.mouthEnabled && this.yawnAmt < 0.18;
        this.mouthTube.mesh.visible = showRestMouth;
        this.blepMesh.visible = showRestMouth && this.currentContour.mouthShape === 'blep';
      } else if (showHappyFace) {
        this.yawnGroup.visible = false;
        this.happyMouthMesh.visible = true;
        this.mouthTube.mesh.visible = false;
        this.blepMesh.visible = false;
      } else {
        this.yawnGroup.visible = false;
        this.happyMouthMesh.visible = false;
        this.mouthTube.mesh.visible = this.mouthEnabled;
        this.blepMesh.visible = this.mouthEnabled && this.currentContour.mouthShape === 'blep';
      }
      if (this.groomLickAmt > 0.08) {
        this.lickTongueMesh.visible = true;
        const ls = 0.4 + 0.65 * Math.min(1, this.groomLickAmt);
        this.lickTongueMesh.scale.set(0.88 * ls, 1.08 * ls, 1);
      } else {
        this.lickTongueMesh.visible = false;
      }
      if (this.noseMesh) {
        this.noseMesh.position.y = this.noseBaseY + this.yawnAmt * 0.014;
      }
    }

    // ReadX 头戴配饰微动
    this.fruitLeavesGroup.rotation.z = Math.sin(t * 4.0) * 0.08;
    this.gradTasselGroup.rotation.z = Math.sin(t * 5.0) * 0.12;

    // 5b) 电竞耳机弹簧滑落与呼吸 RGB 灯效
    const hsVal = clamp(this.sHeadset.step(this.headsetOn ? 1 : 0, dt), 0, 1.18);
    if (hsVal > 0.015 && !this.activeCustomRig) {
      this.headsetGroup.visible = true;
      const settled = Math.min(1, hsVal);
      const dropOffset = (1 - settled) * 0.42;
      const sc = mix(0.84, 1.0, settled) + Math.max(0, hsVal - 1) * 0.14;
      this.headsetGroup.position.set(0, dropOffset, 0);
      this.headsetGroup.scale.setScalar(sc);
      const rgbMix = 0.5 + 0.5 * Math.sin(t * 2.3 + this.excite * 2.0);
      const pulse = 0.88 + 0.12 * Math.sin(t * 5.2) + this.excite * 0.16;
      this.headsetLedMat.color.setRGB(
        clamp(mix(0.83, 0.24, rgbMix * 0.58) * pulse, 0, 1),
        clamp(mix(0.96, 0.95, rgbMix * 0.58) * pulse, 0, 1),
        clamp(mix(0.24, 0.92, rgbMix * 0.58) * pulse, 0, 1),
      );
      const micPulse = 0.78 + 0.22 * Math.sin(t * 3.8);
      this.headsetMicLedMat.color.setRGB(0.22 * micPulse, 0.97 * micPulse, 0.82 * micPulse);
    } else {
      this.headsetGroup.visible = false;
    }

    const gazeX = this.sGazeX.step(targetGazeX, dt);
    const gazeY = this.sGazeY.step(targetGazeY, dt);

    // 6) 耳朵联动（好奇立耳 / 生气飞机耳 / 洗脸压耳）
    const earTarget =
      0.12 * this.excite * (1 - cross) +
      0.16 * curious +
      0.14 * peek * (0.4 + 0.6 * this.peekHover) -
      (petActive ? 0.15 : 0) -
      0.56 * cross -
      0.22 * scruff -
      0.24 * this.yawnAmt -
      0.20 * this.stretchAmt -
      0.10 * this.sleepAmt;
    const earState = this.sEars.step(earTarget, dt);
    const earFlick = act && act.kind === 'ear' ? Math.sin(actU * Math.PI * 2) * 0.22 : 0;
    for (const e of this.ears) {
      const flick = act && act.kind === 'ear' && act.side === e.s ? earFlick : 0;
      const groomPress = e.s < 0 ? this.groomEarPressL : this.groomEarPressR;
      const airplaneFold = cross * 0.56 + scruff * 0.16 + groomPress * 0.52;
      e.group.rotation.z = -e.s * (e.tilt + airplaneFold - earState * 0.28 + flick);
      e.group.rotation.x = -0.06 - cross * 0.14 - this.yawnAmt * 0.16 + curious * 0.10;
      e.group.position.set(
        e.s * (this.earMountX + cross * 0.06 + scruff * 0.02),
        this.earMountY - cross * 0.045 - groomPress * 0.035,
        -0.015,
      );
    }

    // 7) 经典大眼（睁眼 / 好奇亮瞳 / 愤怒斜压眉 / 开心弧 / 懒洋洋眯眼 / 睡眠弯弧）
    if ((curiousNow || scruffWanted) && t > this.nextBlink - 0.25) this.nextBlink = t + 0.65;
    let blinkClose = 0;
    if (t >= this.nextBlink) {
      const bt = t - this.nextBlink;
      if (bt < 0.14) blinkClose = Math.sin((bt / 0.14) * Math.PI);
      else this.nextBlink = t + 2.8 + Math.random() * 3.8;
    }
    if (act && act.kind === 'slowBlink') {
      blinkClose = Math.max(blinkClose, Math.sin(actU * Math.PI));
    }
    const dozeClose = this.dozeLidClose;
    const yawnClose = Math.min(1, this.yawnAmt * 1.45);
    const stretchClose = Math.min(1, this.stretchAmt * 1.25);
    const groomClose = Math.min(0.85, this.groomAmt * 0.95);

    const isSleep = this.sleepAmt > 0.45;
    const isHappyArc = !isSleep && (yawnClose > 0.48 || stretchClose > 0.52 || this.waveGoal > 0.5 || (this.chinAmt > 0.36 && blinkClose < 0.3));
    const isPetSquint = !isSleep && !isHappyArc && (this.squintAmt > 0.38 || groomClose > 0.48) && blinkClose < 0.3;
    const isBlinkClosed = !isSleep && !isHappyArc && !isPetSquint && blinkClose > 0.58;
    const showOpenEye = !isSleep && !isHappyArc && !isPetSquint && !isBlinkClosed;

    const blushGoal = Math.max(
      this.waveGoal > 0.5 ? 0.55 : this.chinAmt > 0.22 ? 0.58 : petActive ? 0.46 : this.kneadAmt > 0.25 ? 0.36 : 0,
      this.currentContour.blushAlways ? 0.42 : 0,
    );
    this.blushMat.opacity += (blushGoal - this.blushMat.opacity) * approach(8, dt);
    if (this.blushMat.opacity < 0.004 && blushGoal === 0) this.blushMat.opacity = 0;
    const showBlush = !isSleep && this.blushMat.opacity > 0.004;

    const pal = this.currentPalette;
    const sparkleBoost = Math.max(curious, scruff * 0.75);
    const shineAmt = pal?.eyeCatchlight ? 1.0 + sparkleBoost * 0.20 : Math.min(1.16, sparkleBoost * 1.25);

    for (const e of this.eyes) {
      if (this.activeCustomRig) {
        e.blush.visible = false;
        e.mesh.visible = false;
        e.closedArc.visible = false;
        e.happyArc.visible = false;
        e.squintSlit.visible = false;
        continue;
      }
      e.blush.visible = showBlush;
      e.mesh.visible = showOpenEye;
      e.closedArc.visible = !isSleep && isBlinkClosed;
      e.happyArc.visible = isHappyArc;
      e.squintSlit.visible = isPetSquint;

      if (showOpenEye) {
        const lidClose = Math.max(blinkClose * 0.8, dozeClose * 0.86);
        const eScale = this.currentContour.eyeScale;
        const eAspect = this.currentContour.eyeAspect;
        const isRoundStickerEye = this.currentContour.pupilShape === 'round';
        const irisRx = (isRoundStickerEye ? 0.148 : 0.156) * eScale * (1 + curious * 0.06 + scruff * 0.09);
        const irisRy = Math.max(0.018, (isRoundStickerEye ? 0.148 : 0.136) * eScale * eAspect * (1 + curious * 0.09 + scruff * 0.13) * (1 - lidClose));

        const pMul = this.currentContour.pupilScale * eScale;
        const pRx = clamp(
          ((isRoundStickerEye ? 0.088 : 0.064) + curious * 0.040 + scruff * 0.032 + this.excite * 0.008) * pMul * (1 - cross * 0.32),
          0.026,
          irisRx - 0.018,
        );
        const pRy = clamp(
          ((isRoundStickerEye ? 0.092 : 0.094) + curious * 0.020 + scruff * 0.022) * pMul * eAspect * (1 - cross * 0.08),
          0.034,
          irisRy - 0.008,
        );

        const maxTx = Math.max(0.020, irisRx - pRx - 0.012);
        const maxTy = Math.max(0.014, irisRy - pRy - 0.008);
        const px = clamp(gazeX * maxTx, -maxTx, maxTx);
        const py = clamp(gazeY * maxTy, -maxTy, maxTy);

        (e.mat.uniforms.uScale!.value as THREE.Vector2).set(irisRx / this.eyePatchRx, irisRy / this.eyePatchRy);
        e.mat.uniforms.uTilt!.value = isRoundStickerEye
          ? 0
          : e.s * -((0.06 + 0.06 * (typingActive ? 1 : 0)) * (1 - scruff * 0.8) + this.currentContour.eyeTilt);
        (e.mat.uniforms.uPupilCenter!.value as THREE.Vector2).set(px / irisRx, py / irisRy);
        (e.mat.uniforms.uPupilRad!.value as THREE.Vector2).set(pRx / irisRx, pRy / irisRy);
        e.mat.uniforms.uCross!.value = Math.max(cross, this.tailGlanceAmt * 0.42);
        e.mat.uniforms.uCurious!.value = Math.max(curious, scruff * 0.55);
        e.mat.uniforms.uShineAmt!.value = shineAmt;
      }
    }

    if (this.activeCustomRig) {
      const comboAge = t - this.rigComboAt;
      if (comboAge > 1.85) this.rigCombo = 0;
      const comboOpacity = comboAge > 1.45 ? clamp(1 - (comboAge - 1.45) / 0.40, 0, 1) : 1;
      const comboPop = Math.max(0, 1 - comboAge / 0.22);
      this.activeCustomRig.updatePose({
        dt,
        elapsed: t,
        gazeX,
        gazeY,
        blinkClose: Math.max(blinkClose, dozeClose),
        isSleep,
        isHappyArc,
        isPetSquint,
        isAngry: cross > 0.25,
        isTyping: typingActive || this.prevActiveKeyIds.size > 0,
        isWorking: this.rigWorking,
        isNewKeyPulse: this.rigNewKeyPulse,
        lastKeySide: this.rigLastKeySide,
        scruffAmt: scruff,
        bendX: this.bend.x,
        bendZ: this.bend.z,
        squash: this.bend.squash,
        bellySwell: this.bend.bellySwell,
        combo: this.rigCombo,
        comboPop,
        comboOpacity,
      });
      this.rigNewKeyPulse = false;
    }

    // 8) 优雅锥形 3D 猫尾（摆动 / 盘睡 / 伸懒腰 / 三拍摔尾）
    let targetThumpLift = 0;
    let targetThumpLash = 0;
    if (cross > 0.08 && this.tailTap.reach < 0.25) {
      const prev = this.thumpPhase;
      this.thumpPhase += dt * 2.55;
      const beat = Math.floor(this.thumpPhase);
      const u = this.thumpPhase - beat;
      const restBeat = beat % 4 === 3;
      if (!restBeat) {
        targetThumpLift = u < 0.58 ? smoothstep(0, 0.58, u) : u < 0.72 ? 1 - ((u - 0.58) / 0.14) ** 2 : 0;
      }
      targetThumpLash = Math.sin(this.thumpPhase * Math.PI * 0.5);
      const slamAt = beat + 0.72;
      if (!restBeat && this.isCross && prev < slamAt && this.thumpPhase >= slamAt) {
        this.spawnSlamFx();
      }
    }
    this.thumpLift += (targetThumpLift - this.thumpLift) * approach(38, dt);
    this.thumpLash += (targetThumpLash - this.thumpLash) * approach(18, dt);

    const swayRate = mix(1.0, 2.5, this.excite) * (1 - 0.75 * this.sleepAmt);
    this.tailPhase += dt * swayRate;
    const tailSway = (1 - 0.7 * this.sleepAmt) * (1 + 0.42 * curious) + (act && act.kind === 'tail' ? 1.35 * actEnv : 0);

    const attached = this.tmpTailAttached;
    const loose = this.tmpTailLoose;
    const tmpTail = this.tmpTailScratch;
    this.catRoot.updateMatrixWorld(false);
    for (let i = 0; i < this.tailRestPts.length; i++) {
      const w = i / (this.tailRestPts.length - 1);
      const pt = this.tailCurve.points[i]!.lerpVectors(this.tailRestPts[i]!, this.tailSleepPts[i]!, this.sleepAmt);
      if (this.stretchAmt > 0.01) {
        tmpTail.copy(this.tailStretchPts[i]!);
        tmpTail.x += Math.sin(t * 18) * 0.05 * w * this.stretchAmt;
        pt.lerp(tmpTail, this.stretchAmt);
      }
      if (scruff > 0.01) {
        tmpTail.copy(this.tailScruffPts[i]!);
        tmpTail.x += this.scruffSwing * 0.48 * w * scruff;
        pt.lerp(tmpTail, scruff);
      }
      if (this.tailRecoil > 0.01) {
        pt.lerp(this.tailRecoilPts[i]!, Math.min(1, this.tailRecoil));
      }
      if (cross > 0.01) {
        tmpTail.copy(this.tailThumpPts[i]!);
        tmpTail.y += this.thumpLift * 1.02 * w ** 1.4;
        tmpTail.x -= this.thumpLift * 0.18 * w ** 2;
        tmpTail.z += this.thumpLash * 0.34 * w ** 1.5;
        pt.lerp(tmpTail, cross);
      }
      pt.x += Math.sin(this.tailPhase * 1.5 + i * 0.68) * 0.045 * w * tailSway;
      pt.y += Math.sin(this.tailPhase * 1.25 + i * 0.85) * 0.05 * w * w * tailSway;
      this.attachLocal(pt, attached);
      loose.copy(pt).add(this.catRoot.position);
      pt.lerpVectors(attached, loose, smoothstep(0.1, 0.7, w));
    }

    if (this.tailTap.reach > 0.01 && this.tailTap.keyId) {
      const tipWorld = this.desk.keyTopWorld(this.tailTap.keyId, this.tailTap.tip);
      tipWorld.y += this.tailTap.hover + 0.045;
      const root = this.tailCurve.points[0]!;
      this.tmpTailPath[0]!.set(root.x + 0.36, 0.28, root.z + 0.22);
      this.tmpTailPath[1]!.set(tipWorld.x + 0.36, 0.30, mix(root.z, tipWorld.z, 0.52));
      this.tmpTailPath[2]!.set(tipWorld.x + 0.26, 0.32, tipWorld.z - 0.06);
      this.tmpTailPath[3]!.set(tipWorld.x + 0.12, mix(0.32, tipWorld.y + 0.02, 0.5), tipWorld.z + 0.02);
      for (let i = 1; i < this.tailCurve.points.length; i++) {
        const dst = i - 1 < 4 ? this.tmpTailPath[i - 1]! : tipWorld;
        this.tailCurve.points[i]!.lerp(dst, this.tailTap.reach);
      }
    }

    const tailActive = this.tailTap.down || t - this.tailTap.landAt < 0.28;
    this.tailTap.reach += ((tailActive ? 1 : 0) - this.tailTap.reach) * approach(tailActive ? 24 : 9, dt);
    const tailHoverTarget = this.tailTap.down ? 0 : 0.095;
    this.tailTap.hover += (tailHoverTarget - this.tailTap.hover) * approach(34, dt);

    const fluffyMul = this.tailFluffy ? 1.38 : 1.0;
    const showTail = peek < 0.50 && !this.activeCustomRig;
    this.tailLimb.fill.mesh.visible = showTail;
    for (const c of this.tailLimb.caps) c.visible = showTail;
    if (showTail) {
      this.tailLimb.update(
        (u, out) => this.tailCurve.getPoint(u, out),
        (u) => mix(0.068, 0.044, u) * fluffyMul * (1 - 0.12 * Math.sin(u * Math.PI)),
      );
    }

    // 9) 软萌猫臂与爪（打字敲键 / 握鼠标 / 收于胸前 / 抓桌边偷看）
    this.headMount.updateMatrixWorld(false);
    const updatePaw = (paw: PawTrack3D, isLeft: boolean) => {
      const activeForMouse = showKeymap && isLeft && mousing && scruff < 0.12 && peek < 0.25;
      const activeForKey =
        showKeymap &&
        Boolean(paw.keyId && (paw.down || t - paw.t0 < 0.52)) &&
        !this.asleep &&
        scruff < 0.12 &&
        peek < 0.25;
      const activeForScruff = scruff > 0.14;
      const activeForPeek = !activeForScruff && peek > 0.22;
      const activeForCarry = carryingBanana;
      const activeForWave = !activeForCarry && !activeForScruff && !activeForPeek && !activeForKey && !isLeft && this.waveGoal > 0.5;
      const activeForGroom =
        !activeForCarry &&
        !activeForWave &&
        !activeForScruff &&
        !activeForPeek &&
        !activeForKey &&
        act !== null &&
        act.kind === 'groom' &&
        ((act.side < 0 && isLeft) || (act.side > 0 && !isLeft)) &&
        this.groomAmt > 0.08;
      const activeForStretch = !activeForCarry && !activeForWave && !activeForScruff && !activeForPeek && !activeForKey && !activeForMouse && this.stretchAmt > 0.10;
      const activeForKnead = !activeForCarry && !activeForWave && !activeForScruff && !activeForPeek && !activeForKey && !activeForMouse && this.kneadAmt > 0.10;

      const wantTuck =
        !activeForCarry &&
        !activeForWave &&
        !activeForMouse &&
        !activeForKey &&
        !activeForScruff &&
        !activeForPeek &&
        !activeForGroom &&
        !activeForStretch &&
        !activeForKnead
          ? 1
          : 0;
      paw.tuckWeight += (wantTuck - paw.tuckWeight) * approach(wantTuck ? 6.5 : 20, dt);

      let tuckHome: THREE.Vector3;
      if (this.activeCustomRig && showKeymap && this.desk.deskGroup.visible && scruff < 0.08 && peek < 0.08) {
        // 猪猪侠待机时双红手套自然轻搭在键盘基准键（D / K）上方，敲键时立即弹击目标键
        tuckHome = this.desk.keyTopWorld(isLeft ? 'd' : 'k', this.tmpV3);
        tuckHome.y += this.sleepAmt > 0.4 ? 0.012 : 0.055;
        tuckHome.z -= 0.06;
      } else {
        this.tmpPawLocal.set(paw.side * 0.24, 0.16 - this.sleepAmt * 0.06, 0.54);
        tuckHome = this.attachLocal(this.tmpPawLocal, this.tmpV3);
      }

      if (activeForCarry) {
        // 搬运香蕉：双爪斜抱住大香蕉两端
        this.tmpPawLocal.set(
          paw.side < 0 ? -0.34 : 0.38,
          paw.side < 0 ? 0.62 : 0.78,
          0.66,
        );
        const carryWorld = this.attachLocal(this.tmpPawLocal, this.tmpV1);
        paw.pos.copy(paw.spring.step(carryWorld, dt));
        paw.last.copy(paw.pos);
        return;
      }

      if (activeForWave) {
        // 打招呼：高举右爪并轻轻摇摆，露出粉色肉垫
        this.tmpPawLocal.set(
          0.78 + Math.sin(t * 7.2) * 0.12,
          1.46 + Math.cos(t * 7.2) * 0.05,
          0.34,
        );
        const waveWorld = this.attachLocal(this.tmpPawLocal, this.tmpV1);
        paw.pos.copy(paw.spring.step(waveWorld, dt));
        paw.last.copy(paw.pos);
        return;
      }

      if (activeForScruff) {
        const sway = scruffSwingClamped * 0.045 + Math.sin(t * 5.2 + paw.side * 0.7) * 0.020;
        const bobY = Math.abs(scruffSwingClamped) * 0.016 + Math.cos(t * 4.6 + paw.side) * 0.012;
        this.tmpPawLocal.set(paw.side * 0.31 + sway, 0.46 - scruff * 0.06 + bobY, 0.60);
        const dangleWorld = this.attachLocal(this.tmpPawLocal, this.tmpV1);
        paw.pos.copy(paw.spring.step(dangleWorld, dt));
        paw.last.copy(paw.pos);
        return;
      }

      if (activeForPeek) {
        const isUpper = this.peekVisualEdge === 'left' ? paw.side < 0 : paw.side > 0;
        const bob = Math.sin(t * 2.4 + (isUpper ? 0 : Math.PI)) * 0.008;
        const pawY = peekHeadY + (isUpper ? 0.64 : -0.55) + bob;
        const pawZ = peekZPlane + 0.34;
        const pawEdgeX = this.frustumEdgeX(peekEdgeSign, pawY, pawZ);
        this.tmpV1.set(pawEdgeX + peekInwardDir * 0.055, pawY, pawZ);
        paw.pos.copy(paw.spring.step(this.tmpV1, dt));
        paw.last.copy(paw.pos);
        return;
      }

      if (activeForGroom && act) {
        const s = paw.side;
        if (actU < 0.44) {
          const beat = actU > 0.12 ? Math.sin((((actU - 0.12) / 0.32) * 2 % 1) * Math.PI) : 0;
          this.tmpV1.set(s * 0.16, -0.11 + beat * 0.06, 0.56);
        } else {
          const wp = Math.min(1.999, ((actU - 0.44) / 0.40) * 2);
          const frac = wp % 1;
          if (frac < 0.35) {
            const u = frac / 0.35;
            this.tmpV1.set(s * mix(0.16, 0.44, u), mix(-0.10, 0.36, u), mix(0.56, 0.38, u));
          } else {
            const u = (frac - 0.35) / 0.65;
            this.tmpV1.set(s * mix(0.44, 0.24, u), mix(0.36, -0.06, u), mix(0.38, 0.56, u));
          }
        }
        this.tmpV1.applyMatrix4(this.headMount.matrixWorld);
        paw.pos.copy(paw.spring.step(this.tmpV1, dt));
        paw.last.copy(paw.pos);
        return;
      }

      if (activeForStretch) {
        const r = this.stretchAmt;
        this.tmpV1.set(
          this.homePos.x + paw.side * (0.28 + r * 0.26),
          0.18 + (1 - r) * 0.06,
          this.homePos.z + 0.54 + r * 0.62,
        );
        paw.pos.copy(paw.spring.step(this.tmpV1, dt));
        paw.last.copy(paw.pos);
        return;
      }

      if (activeForKnead) {
        const phase = this.kneadPhase + (isLeft ? 0 : Math.PI);
        const lift = Math.max(0, Math.sin(phase));
        const press = Math.max(0, -Math.sin(phase));
        this.tmpV1.set(
          this.homePos.x + paw.side * 0.30,
          0.19 + lift * 0.14 - press * 0.03,
          this.homePos.z + 0.86,
        );
        paw.pos.copy(paw.spring.step(this.tmpV1, dt));
        paw.last.copy(paw.pos);
        return;
      }

      if (activeForMouse) {
        const mt = this.desk.mouseTopWorld(this.tmpV1);
        paw.pos.copy(paw.spring.step(mt, dt));
        paw.last.copy(paw.pos);
        return;
      }

      if (activeForKey && paw.keyId) {
        const kt = this.desk.keyTopWorld(paw.keyId, this.tmpV1);
        if (paw.keyId === 'space') {
          kt.x += paw.side * 0.18;
        }
        if (paw.down) {
          const u = clamp((t - paw.t0) / paw.dur, 0, 1);
          paw.pos.lerpVectors(paw.from, kt, smoothstep(0, 1, u));
          paw.pos.y += Math.sin(u * Math.PI) * (this.activeCustomRig ? 0.26 : 0.22);
          paw.spring.x.copy(paw.pos);
          paw.spring.v.set(0, 0, 0);
        } else {
          const hover = this.tmpV2.set(kt.x, kt.y + (this.activeCustomRig ? 0.10 : 0.14), kt.z - 0.05);
          paw.pos.copy(paw.spring.step(hover, dt));
        }
        paw.last.copy(paw.pos);
        return;
      }

      paw.pos.copy(paw.spring.step(tuckHome, dt));
      paw.last.copy(paw.pos);
    };
    updatePaw(this.paws.L, true);
    updatePaw(this.paws.R, false);

    const scruffBlend = scruff * peekCalm;
    for (const arm of this.arms) {
      const pawTrack = arm.s < 0 ? this.paws.L : this.paws.R;
      this.attachLocal(arm.shoulderLocal, arm.shoulder);
      arm.hand.copy(pawTrack.pos);

      const tuck = pawTrack.tuckWeight;
      const onMouse = arm.s < 0 && mousing;
      const reach = arm.shoulder.distanceTo(arm.hand);
      const flareScale = (1 - tuck * 0.85) * (1 - scruffBlend * 0.86);
      const lift =
        mix(0.24, 0.06, clamp((reach - 0.85) / 0.85, 0, 1)) *
        (1 - tuck * 0.65) *
        (1 - scruffBlend * 0.85) *
        peekCalm;

      this.tmpArmOff.set(
        arm.s * (onMouse ? 0.09 : 0.14 * flareScale) * peekCalm,
        (-0.06 - 0.05 * scruffBlend) * peekCalm + lift * 0.32,
        (mix(0.18, 0.02, tuck) * (1 - scruffBlend * 0.65) + 0.05 * scruffBlend) * peekCalm,
      );
      arm.c1.copy(arm.shoulder).lerp(arm.hand, 0.36).add(this.tmpArmOff);

      this.tmpArmOff.set(
        arm.s * (onMouse ? 0.05 : 0.05 * (1 - tuck) * (1 - scruffBlend * 0.85)) * peekCalm,
        lift * 0.85 - 0.02 * scruffBlend * peekCalm,
        (mix(0.12, 0.02, tuck) * (1 - scruffBlend * 0.65) + 0.03 * scruffBlend) * peekCalm,
      );
      arm.c2.copy(arm.shoulder).lerp(arm.hand, 0.72).add(this.tmpArmOff);

      if (peek > 0.004) {
        const armEdgeX = this.frustumEdgeX(peekEdgeSign, arm.hand.y, arm.hand.z);
        this.tmpPeekC1.set(armEdgeX + peekEdgeSign * 0.34, arm.hand.y, arm.hand.z - 0.02);
        this.tmpPeekC2.set(armEdgeX + peekEdgeSign * 0.12, arm.hand.y, arm.hand.z);
        arm.c1.lerp(this.tmpPeekC1, peek);
        arm.c2.lerp(this.tmpPeekC2, peek);
      }

      arm.limb.update(
        (u, out) => {
          const m = 1 - u;
          const m2 = m * m;
          const u2 = u * u;
          out.set(
            m2 * m * arm.shoulder.x + 3 * m2 * u * arm.c1.x + 3 * m * u2 * arm.c2.x + u2 * u * arm.hand.x,
            m2 * m * arm.shoulder.y + 3 * m2 * u * arm.c1.y + 3 * m * u2 * arm.c2.y + u2 * u * arm.hand.y,
            m2 * m * arm.shoulder.z + 3 * m2 * u * arm.c1.z + 3 * m * u2 * arm.c2.z + u2 * u * arm.hand.z,
          );
        },
        (u) =>
          mix(
            this.activeCustomRig ? 0.145 : 0.118,
            mix(this.activeCustomRig ? 0.096 : 0.082, 0.104, peek),
            smoothstep(0.0, 0.88, u),
          ) *
          mix(1.0, this.activeCustomRig ? 0.90 : 0.76, tuck * (1 - u * 0.4)) *
          mix(1.0, 0.88, scruffBlend * (1 - u * 0.35)) *
          mix(1.0, 0.96, peek),
      );

      const pawScale = mix(1.0, 0.94, tuck);
      arm.paw.position.set(arm.hand.x, arm.hand.y - 0.010 * peekCalm, arm.hand.z + 0.014 * peekCalm);
      arm.paw.scale.set(
        mix(mix(0.126, 0.114, scruffBlend), 0.102, peek) * pawScale,
        mix(mix(0.080, 0.094, scruffBlend), 0.142, peek) * pawScale,
        mix(0.118, 0.112, scruffBlend) * pawScale,
      );
      const isWavingArm = arm.s > 0 && !carryingBanana && this.waveGoal > 0.5 && !this.paws.R.down;
      arm.beans.visible = isWavingArm && !this.activeCustomRig;
      if (isWavingArm) {
        arm.paw.rotation.x = -Math.PI * 0.48;
        arm.paw.rotation.y = 0;
        arm.paw.rotation.z = Math.sin(t * 7.2) * 0.22;
      } else {
        arm.paw.rotation.x = scruffBlend * 0.64;
        arm.paw.rotation.y =
          Math.atan2(arm.hand.x - arm.c2.x, Math.max(0.1, arm.hand.z - arm.c2.z)) *
          0.42 *
          peekCalm *
          (1 - scruffBlend * 0.65);
        arm.paw.rotation.z =
          peek > 0.01 ? peekEdgeSign * Math.PI * 0.5 * peek : baseRotZ * 0.72 * scruffBlend;
      }
      if (this.activeCustomRig) {
        const glove = arm.s < 0 ? this.activeCustomRig.leftGlove : this.activeCustomRig.rightGlove;
        glove.position.copy(arm.paw.position);
        glove.rotation.copy(arm.paw.rotation);
        if (!isWavingArm) {
          glove.rotation.x += (pawTrack.down ? 0.24 : 0.08) * (1 - scruffBlend);
        }
      }
    }

    // 10) 键帽飘字气泡、生气标记 💢 与睡眠 Zzz 粒子
    for (let i = this.popups.length - 1; i >= 0; i--) {
      const p = this.popups[i]!;
      const age = t - p.t0;
      const tailAge = p.upAt !== null ? t - p.upAt : 0;
      if (age > 1.2 || tailAge > 0.55) {
        this.scene.remove(p.sprite);
        p.sprite.material.dispose();
        this.popups.splice(i, 1);
        continue;
      }
      const pop = smoothstep(0, 0.12, age);
      const fade = p.upAt !== null ? 1 - smoothstep(0.18, 0.55, tailAge) : 1;
      p.sprite.position.y += dt * 0.20;
      const s = 0.72 + 0.28 * pop;
      p.sprite.scale.set(p.baseW * s, p.baseH * s, 1);
      p.sprite.material.opacity = fade;
    }

    if (cross > 0.25) {
      this.angerSprite.visible = true;
      const pulse = 1 + 0.10 * Math.sin(t * 14) + (t - this.lastSlam < 0.22 ? 0.16 : 0);
      this.headMount.updateMatrixWorld(false);
      this.tmpFxPos.set(-0.52, 0.44, 0.18).applyMatrix4(this.headMount.matrixWorld);
      this.angerSprite.position.copy(this.tmpFxPos);
      this.angerSprite.scale.setScalar(0.30 * pulse * smoothstep(0.25, 0.65, cross));
    } else {
      this.angerSprite.visible = false;
    }

    if (this.sleepAmt > 0.65 && t >= this.nextZ) {
      this.nextZ = t + 1.35;
      this.headMount.updateMatrixWorld(false);
      const zPos = this.tmpFxPos.set(0.46, 0.42, 0.16).applyMatrix4(this.headMount.matrixWorld);
      this.spawnFx('z', zPos, new THREE.Vector3(0.08, 0.36, 0), 0.22, 2.3);
    }

    for (let i = this.fxList.length - 1; i >= 0; i--) {
      const fx = this.fxList[i]!;
      const u = (t - fx.t0) / fx.dur;
      if (u >= 1) {
        this.scene.remove(fx.sprite);
        fx.sprite.material.dispose();
        this.fxList.splice(i, 1);
        continue;
      }
      fx.sprite.position.addScaledVector(fx.vel, dt);
      if (fx.kind === 'z') {
        fx.sprite.position.x = fx.baseX + Math.sin(u * Math.PI * 2.2) * 0.08 + u * 0.14;
        const sc = fx.size * (0.65 + 0.65 * u);
        fx.sprite.scale.set(sc, sc, 1);
        fx.sprite.material.opacity = smoothstep(0, 0.18, u) * (1 - smoothstep(0.62, 1, u));
      } else if (fx.kind === 'heart' || fx.kind === 'note') {
        fx.sprite.position.x = fx.baseX + Math.sin(u * Math.PI * 2.8) * 0.09;
        const pop = smoothstep(0, 0.18, u);
        const sc = fx.size * (0.65 + 0.45 * pop) * (1 - u * 0.15);
        fx.sprite.scale.set(sc, sc, 1);
        fx.sprite.material.opacity = pop * (1 - smoothstep(0.66, 1, u));
      } else if (fx.kind === 'sparkle') {
        const pop = Math.sin(u * Math.PI);
        const sc = fx.size * (0.45 + 0.75 * pop);
        fx.sprite.scale.set(sc, sc, 1);
        fx.sprite.material.opacity = pop;
      } else if (fx.kind === 'sneeze' || fx.kind === 'drop') {
        fx.vel.multiplyScalar(1 - approach(3.5, dt));
        const sc = fx.size * (0.6 + 0.8 * u);
        fx.sprite.scale.set(sc, sc, 1);
        fx.sprite.material.opacity = (1 - u) * 0.9;
      } else if (fx.kind === 'bang') {
        const sc = fx.size * (0.55 + 0.65 * smoothstep(0, 0.4, u));
        fx.sprite.scale.set(sc, sc, 1);
        fx.sprite.material.opacity = 1 - smoothstep(0.35, 1, u);
      } else {
        fx.vel.multiplyScalar(1 - approach(3.2, dt));
        const sc = fx.size * (0.8 + 0.9 * u);
        fx.sprite.scale.set(sc, sc, 1);
        fx.sprite.material.opacity = (1 - u) * 0.85;
      }
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const p of this.popups) {
      this.scene.remove(p.sprite);
      p.sprite.material.dispose();
    }
    this.popups.length = 0;
    for (const fx of this.fxList) {
      this.scene.remove(fx.sprite);
      fx.sprite.material.dispose();
    }
    this.fxList.length = 0;

    this.desk.dispose();
    this.ggbondRig.dispose();
    this.naiwaRig.dispose();
    this.scene.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (mesh.geometry) mesh.geometry.dispose();
      const mat = mesh.material;
      if (Array.isArray(mat)) {
        for (const m of mat) {
          const anyMat = m as unknown as { map?: THREE.Texture | null };
          anyMat.map?.dispose();
          m.dispose();
        }
      } else if (mat) {
        const anyMat = mat as unknown as { map?: THREE.Texture | null };
        anyMat.map?.dispose();
        mat.dispose();
      }
    });
    this.capGeoStart.dispose();
    this.capGeoEnd.dispose();
    disposeSpriteTexCache();
    this.renderer.dispose();
  }
}
