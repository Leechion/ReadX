import {
  PET_KEYMAP_ROWS,
  type PetAccessory,
  type PetKeyHand,
  type PetMood,
  type PetPeekEdge,
  type PetSkinId,
} from '@cbct/shared';

export type PetHitZone = 'head' | 'body' | 'tail' | 'desk' | null;

export interface PetRenderKeyInfo {
  keyId: string;
  label: string;
  hand: PetKeyHand;
  row: number;
  col: number;
  mods?: string[];
}

export interface PetRenderState {
  skin: PetSkinId;
  accessory: PetAccessory;
  mood: PetMood;
  theme: 'light' | 'dark' | 'paper';
  workspaceMode?: 'research' | 'slack';
  peekEdge: PetPeekEdge;
  focusRunning: boolean;
  focusClock?: string;
  voicePlaying: boolean;
  showKeymap: boolean;
  activeKeysCount: number;
  activeKeyIds: ReadonlySet<string>;
  flashingKeys: ReadonlyMap<string, number>;
  lastKey?: PetRenderKeyInfo;
  cursor: { x: number; y: number } | null;
  dragging: boolean;
  dropHover: boolean;
  lastKeyPulseAt: number;
  lastPetAt: number;
  lastTailSlapAt: number;
  lastPageFlipAt: number;
  moodChangedAt: number;
}

interface Particle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  maxLife: number;
  kind: 'heart' | 'sparkle' | 'z' | 'anger' | 'drop' | 'note';
  color?: string;
  glyph?: string;
}

interface IdleAct {
  kind: 'tilt' | 'slowBlink' | 'groom' | 'yawn' | 'stretch' | 'pageFlip' | 'knead';
  t0: number;
  dur: number;
  side: -1 | 1;
}

interface KeyCellBox {
  keyId: string;
  label: string;
  row: number;
  x: number;
  y: number;
  w: number;
  h: number;
  cx: number;
  cy: number;
}

interface SpringScalar {
  pos: number;
  vel: number;
}

interface PawPhysics {
  x: number;
  y: number;
  vx: number;
  vy: number;
  z: number;
  vz: number;
  targetX: number;
  targetY: number;
  hopPeak: number;
  strikeAt: number;
  strikeDur: number;
  lastActiveAt: number;
  squash: number;
  squashVel: number;
}

interface KeyEcho {
  x: number;
  y: number;
  label: string;
  t0: number;
}

interface CatPalette {
  ink: string;
  fur: string;
  furHighlight: string;
  point: string;
  earInner: string;
  blush: string;
  nose: string;
  mouth: string;
  whisker: string;
  pawPad: string;
  eyeIris: string;
  eyeIrisSoft: string;
  pupil: string;
  happyEye: string;
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

function stepSpring(s: SpringScalar, target: number, omega: number, zeta: number, dt: number): void {
  const h = dt * 0.5;
  for (let i = 0; i < 2; i++) {
    const accel = omega * omega * (target - s.pos) - 2 * zeta * omega * s.vel;
    s.vel += accel * h;
    s.pos += s.vel * h;
  }
}

function paletteForSkin(skin: PetSkinId, isDark: boolean): CatPalette {
  if (skin === 'mochi') {
    return {
      ink: '#2d221c',
      fur: isDark ? '#efe4d4' : '#f9f1e6',
      furHighlight: 'rgba(255, 255, 255, 0.5)',
      point: '#6c5040',
      earInner: '#f1a0aa',
      blush: '#f19ba7',
      nose: '#ea8d9a',
      mouth: '#6c5040',
      whisker: 'rgba(92, 69, 55, 0.65)',
      pawPad: '#f3a3ae',
      eyeIris: '#6eb4e5',
      eyeIrisSoft: '#a7daf7',
      pupil: '#1a2530',
      happyEye: '#4f99ce',
    };
  }
  return {
    ink: isDark ? '#0e1311' : '#141917',
    fur: isDark ? '#252b29' : '#232726',
    furHighlight: 'rgba(255, 255, 255, 0.08)',
    point: isDark ? '#252b29' : '#232726',
    earInner: '#f29ea6',
    blush: '#ef8f9b',
    nose: '#f29aa5',
    mouth: '#f29aa5',
    whisker: isDark ? 'rgba(204, 222, 212, 0.55)' : 'rgba(130, 145, 138, 0.65)',
    pawPad: '#f29ca6',
    eyeIris: '#82cc86',
    eyeIrisSoft: '#a5e1a8',
    pupil: '#141917',
    happyEye: '#68be77',
  };
}

// 参照“专注打字 (Typing)”手绘贴纸布局：
// 顶部圆润白边/浅豆绿机械键盘（顶部边框左置状态灯、右置小咖啡杯），猫爪自然搭在上沿并伸手敲键
const KB_X = 10;
const KB_Y = 166;
const KB_W = 260;
const KB_H = 104;
const KB_PAD_X = 7;
const KB_KEYS_TOP = 183;
const KB_GAP_X = 2.4;
const KB_GAP_Y = 2.5;
const KB_ROW_H = 14.2;
const KB_BAR_Y = 274;
const KB_BAR_H = 18;

const KEYMAP_CELLS: KeyCellBox[] = [];
const KEYMAP_BY_ID = new Map<string, KeyCellBox>();

{
  const innerW = KB_W - KB_PAD_X * 2;
  PET_KEYMAP_ROWS.forEach((row, rowIndex) => {
    const totalU = row.reduce((sum, cell) => sum + cell.widthU, 0);
    const uW = (innerW - (row.length - 1) * KB_GAP_X) / totalU;
    let curX = KB_X + KB_PAD_X;
    const curY = KB_KEYS_TOP + rowIndex * (KB_ROW_H + KB_GAP_Y);
    for (const cell of row) {
      const w = cell.widthU * uW;
      const box: KeyCellBox = {
        keyId: cell.keyId,
        label: cell.label,
        row: rowIndex,
        x: curX,
        y: curY,
        w,
        h: KB_ROW_H,
        cx: curX + w / 2,
        cy: curY + KB_ROW_H / 2,
      };
      KEYMAP_CELLS.push(box);
      KEYMAP_BY_ID.set(cell.keyId, box);
      curX += w + KB_GAP_X;
    }
  });
}

const WORKING_DEMO_SEQUENCE: readonly { keyId: string; label: string; hand: PetKeyHand }[] = [
  { keyId: 'KeyF', label: 'F', hand: 'left' },
  { keyId: 'KeyJ', label: 'J', hand: 'right' },
  { keyId: 'KeyD', label: 'D', hand: 'left' },
  { keyId: 'KeyK', label: 'K', hand: 'right' },
  { keyId: 'KeyE', label: 'E', hand: 'left' },
  { keyId: 'KeyI', label: 'I', hand: 'right' },
  { keyId: 'KeyS', label: 'S', hand: 'left' },
  { keyId: 'Space', label: 'Space', hand: 'right' },
  { keyId: 'KeyR', label: 'R', hand: 'left' },
  { keyId: 'KeyL', label: 'L', hand: 'right' },
  { keyId: 'KeyA', label: 'A', hand: 'left' },
  { keyId: 'Enter', label: '↵', hand: 'right' },
];

// 双爪待命时像参考图左手一样，圆润搭在键盘上沿
const KEYMAP_LEFT_REST = { x: 108, y: 171 };
const KEYMAP_RIGHT_REST = { x: 172, y: 171 };

// —— 2D 手部统一几何（身体本地单位；键位场景按 catScale 缩放、紧凑场景原比例绘制）——
// 所有动作（待命/敲键/踩奶/挥手/午睡）共用同一爪掌尺寸与臂宽，消除手部与身体的比例失调
const PAW_GEO = {
  armInkW: 17.6, // 猫臂外圈墨边宽度
  armFurW: 12.4, // 猫臂毛色芯宽度
  jointR: 8.8, // 肩部/爪根衔接圆半径
  pawRx: 10.3, // 爪掌椭圆半长轴
  pawRy: 8.6, // 爪掌椭圆半短轴
  pawInkW: 2.5, // 爪掌描边宽度
};
// —— 固定臂长标准：恰好按到数字 5 键的长度（由键盘布局实时推导）——
// 手臂自此固定为该长度、绝不伸长；够不到的远键由身体"站起身/倾身/前趴"补足距离
const KEYMAP_CAT_ORIGIN_X = 140;
const KEYMAP_CAT_BASE_Y = 180;
const KEYMAP_CAT_SCALE = 0.93;
const SHOULDER_OFFSET_X = 21;
const SHOULDER_BASE_LOCAL_Y = -17;
const DIGIT5_CELL = KEYMAP_BY_ID.get('Digit5');
const ARM_STD_REACH = DIGIT5_CELL
  ? Math.hypot(
      DIGIT5_CELL.cx - (KEYMAP_CAT_ORIGIN_X - SHOULDER_OFFSET_X * KEYMAP_CAT_SCALE),
      DIGIT5_CELL.cy - (KEYMAP_CAT_BASE_Y + SHOULDER_BASE_LOCAL_Y * KEYMAP_CAT_SCALE),
    )
  : 26.9;
// 绘制硬上限：标准长度 + 少量过渡余量（身体弹簧追赶期/极端角落键的残余差），仍远短于旧版橡皮筋臂
const ARM_DRAW_REACH = ARM_STD_REACH + 6;

function createPawPhysics(x: number, y: number): PawPhysics {
  return {
    x,
    y,
    vx: 0,
    vy: 0,
    z: 0,
    vz: 0,
    targetX: x,
    targetY: y,
    hopPeak: 0,
    strikeAt: -10000,
    strikeDur: 160,
    lastActiveAt: -10000,
    squash: 1,
    squashVel: 0,
  };
}

/**
 * ReadX 桌面伴侣 2D 手绘贴纸风动画渲染器：
 * - 视觉风格对标参考图：粗墨描边圆润小黑猫、薄荷绿大眼、粉腮红与小肉垫、墨绿领结/小黄叶帽、浅豆绿 60% 键盘与右上角小咖啡杯
 * - 物理动画：二阶阻尼弹簧质点运动 + 抛物线跨键抬爪 + 有限臂长重心侧移 + 圆润软管猫臂（无尖锐折肘与橡皮筋拉伸）
 * - 完整参考姿态：专注打字（漂浮音符）、极客小憩（香蕉眼罩趴睡）、打招呼（高举肉垫挥手+黄爱心）
 */
export class ReadXPetRenderer {
  private gazeX: SpringScalar = { pos: 0, vel: 0 };
  private gazeY: SpringScalar = { pos: 0, vel: 0 };
  private leanX: SpringScalar = { pos: 0, vel: 0 };
  private leanY: SpringScalar = { pos: 0, vel: 0 };
  private bodyRecoilY: SpringScalar = { pos: 0, vel: 0 };
  private headTilt: SpringScalar = { pos: 0, vel: 0 };
  private tailSway: SpringScalar = { pos: 0, vel: 0 };
  // 站身够键时猫整体挪到键盘前面的前景混合（0=键盘后方坐姿，1=键盘前沿站姿）
  private foregroundBlend: SpringScalar = { pos: 0, vel: 0 };
  private foregroundHoldUntil = 0;

  private blinkUntil = 0;
  private nextBlinkAt = performance.now() + 2600 + Math.random() * 2400;
  private earTwitchAt = -10000;
  private nextEarAt = performance.now() + 4200 + Math.random() * 5200;
  private idleAct: IdleAct | null = null;
  private nextIdleActAt = performance.now() + 5500 + Math.random() * 4500;
  private keyToggle = 0;
  private lastTrackedKeyAt = -10000;
  private lastWorkingStepAt = -10000;
  private workingStepIndex = 0;
  private workingKeyId: string | null = null;
  private lastNoteAt = -10000;

  private compactLeft = createPawPhysics(-38, -8);
  private compactRight = createPawPhysics(32, -8);
  private keymapLeft = createPawPhysics(KEYMAP_LEFT_REST.x, KEYMAP_LEFT_REST.y);
  private keymapRight = createPawPhysics(KEYMAP_RIGHT_REST.x, KEYMAP_RIGHT_REST.y);

  private keyPressDepth = new Map<string, SpringScalar>();
  private strikeRings: Array<{ x: number; y: number; t0: number }> = [];
  private keyEchoes: KeyEcho[] = [];
  private particles: Particle[] = [];
  private lastParticleAt = 0;
  private prevNow = performance.now();
  private currentPose: 'seated' | 'carrying' | 'sleeping' = 'seated';

  constructor() {}

  public spawnBurst(kind: Particle['kind'], cx: number, cy: number, count = 4): void {
    for (let i = 0; i < count; i++) {
      this.particles.push({
        x: cx + (Math.random() - 0.5) * 44,
        y: cy + (Math.random() - 0.5) * 18,
        vx: (Math.random() - 0.5) * 24,
        vy: -24 - Math.random() * 26,
        life: 0,
        maxLife: 0.95 + Math.random() * 0.5,
        kind,
        color: kind === 'note' ? (i % 2 === 0 ? '#5fa876' : '#f2bc35') : undefined,
        glyph: kind === 'note' ? (i % 2 === 0 ? '♫' : '♪') : undefined,
      });
    }
  }

  public hitZoneAt(
    localX: number,
    localY: number,
    width: number,
    height: number,
    showKeymap = true,
  ): PetHitZone {
    const scale = Math.min(width / 280, height / 300);
    if (scale <= 0) return null;
    const lx = localX / scale;
    const ly = localY / scale;

    if (this.currentPose === 'carrying') {
      if (lx >= 60 && lx <= 220 && ly >= 45 && ly <= 145) return 'head';
      if (lx >= 65 && lx <= 215 && ly >= 145 && ly <= 250) return 'body';
      if (lx >= 150 && lx <= 235 && ly >= 170 && ly <= 265) return 'tail';
      return 'body';
    }

    if (this.currentPose === 'sleeping') {
      if (showKeymap) {
        if (lx >= 10 && lx <= 270 && ly >= 160 && ly <= 295) return 'desk';
        if (lx >= 65 && lx <= 215 && ly >= 55 && ly <= 145) return 'head';
        if (lx >= 65 && lx <= 205 && ly >= 145 && ly <= 195) return 'body';
        if (lx >= 170 && lx <= 235 && ly >= 95 && ly <= 175) return 'tail';
      } else {
        if (lx >= 45 && lx <= 235 && ly >= 200 && ly <= 265) return 'desk';
        if (lx >= 70 && lx <= 210 && ly >= 80 && ly <= 175) return 'head';
        if (lx >= 75 && lx <= 205 && ly >= 175 && ly <= 225) return 'body';
        if (lx >= 175 && lx <= 235 && ly >= 140 && ly <= 225) return 'tail';
      }
      return null;
    }

    if (showKeymap) {
      if (lx >= 10 && lx <= 270 && ly >= 162 && ly <= 295) return 'desk';
      if (lx >= 176 && lx <= 228 && ly >= 100 && ly <= 168) return 'tail';
      if (lx >= 74 && lx <= 202 && ly >= 32 && ly <= 134) return 'head';
      if (lx >= 74 && lx <= 194 && ly >= 134 && ly <= 168) return 'body';
      return null;
    }

    if (lx >= 186 && lx <= 236 && ly >= 146 && ly <= 222) return 'tail';
    if (lx >= 50 && lx <= 230 && ly >= 216 && ly <= 262) return 'desk';
    if (lx >= 82 && lx <= 198 && ly >= 86 && ly <= 182) return 'head';
    if (lx >= 84 && lx <= 196 && ly >= 182 && ly <= 222) return 'body';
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
    if (!showKeymap) return null;
    const scale = Math.min(width / 280, height / 300);
    if (scale <= 0) return null;
    const lx = localX / scale;
    const ly = localY / scale;
    for (const cell of KEYMAP_CELLS) {
      if (lx >= cell.x && lx <= cell.x + cell.w && ly >= cell.y && ly <= cell.y + cell.h) {
        const hand: PetKeyHand = lx < 140 ? 'left' : 'right';
        return {
          keyId: cell.keyId,
          label: cell.label,
          hand,
          row: cell.row,
          col: clamp((cell.cx - KB_X) / KB_W, 0, 1),
        };
      }
    }
    return null;
  }

  private resolveKeyTargetCoords(key: PetRenderKeyInfo | undefined, hand: PetKeyHand): { x: number; y: number } {
    if (key) {
      const box = KEYMAP_BY_ID.get(key.keyId);
      if (box) {
        if (key.keyId === 'Space') {
          return {
            x: hand === 'left' ? box.cx - box.w * 0.2 : box.cx + box.w * 0.2,
            y: box.cy,
          };
        }
        const boxNormX = (box.cx - KB_X) / KB_W;
        if (Math.abs(boxNormX - key.col) < 0.28 || (box.cx < 140) === (hand === 'left')) {
          return { x: box.cx, y: box.cy };
        }
      }
      const col = clamp(key.col, 0.05, 0.95);
      const row = clamp(key.row, 0, 4);
      return {
        x: KB_X + KB_PAD_X + col * (KB_W - KB_PAD_X * 2),
        y: KB_KEYS_TOP + row * (KB_ROW_H + KB_GAP_Y) + KB_ROW_H / 2,
      };
    }
    return hand === 'left'
      ? { x: 108, y: KB_KEYS_TOP + 2 * (KB_ROW_H + KB_GAP_Y) + KB_ROW_H / 2 }
      : { x: 174, y: KB_KEYS_TOP + 2 * (KB_ROW_H + KB_GAP_Y) + KB_ROW_H / 2 };
  }

  private isLeftSideKey(keyId: string): boolean {
    const box = KEYMAP_BY_ID.get(keyId);
    return box ? box.cx < 140 : false;
  }

  private triggerPawStrike(paw: PawPhysics, tx: number, ty: number, now: number): void {
    const dist = Math.hypot(tx - paw.x, ty - paw.y);
    paw.targetX = tx;
    paw.targetY = ty;
    // 抬爪峰值与爪掌尺寸/身体比例协调（原 18.5 偏大，动作幅度显夸张）
    paw.hopPeak = clamp(8 + dist * 0.12, 9, 16);
    paw.strikeDur = clamp(140 + dist * 0.45, 145, 195);
    paw.strikeAt = now;
    paw.lastActiveAt = now;
  }

  private stepPawPhysics(paw: PawPhysics, goalX: number, goalY: number, isActive: boolean, now: number, dt: number): void {
    const sx = { pos: paw.x, vel: paw.vx };
    const sy = { pos: paw.y, vel: paw.vy };
    stepSpring(sx, goalX, isActive ? 38 : 14, isActive ? 0.80 : 0.88, dt);
    stepSpring(sy, goalY, isActive ? 38 : 14, isActive ? 0.80 : 0.88, dt);
    paw.x = sx.pos;
    paw.y = sy.pos;
    paw.vx = sx.vel;
    paw.vy = sy.vel;

    const age = now - paw.strikeAt;
    if (age >= 0 && age <= paw.strikeDur) {
      const u = age / paw.strikeDur;
      if (u < 0.56) {
        paw.z = paw.hopPeak * Math.sin((u / 0.56) * Math.PI);
      } else {
        const imp = Math.sin(((u - 0.56) / 0.44) * Math.PI);
        paw.z = -1.6 * imp;
        if (u < 0.66) {
          paw.squash = Math.min(paw.squash, 0.86);
          this.bodyRecoilY.vel += 22 * dt;
        }
      }
    } else {
      const sz = { pos: paw.z, vel: paw.vz };
      stepSpring(sz, 0, 26, 0.86, dt);
      paw.z = sz.pos;
      paw.vz = sz.vel;
    }

    const sq = { pos: paw.squash, vel: paw.squashVel };
    stepSpring(sq, 1, 28, 0.7, dt);
    paw.squash = clamp(sq.pos, 0.82, 1.12);
    paw.squashVel = sq.vel;
  }

  public render(
    ctx: CanvasRenderingContext2D,
    width: number,
    height: number,
    state: PetRenderState,
    now: number,
  ): void {
    const dt = Math.min(0.05, Math.max(0.001, (now - this.prevNow) / 1000));
    this.prevNow = now;

    const userTyping = now - state.lastKeyPulseAt < 720 || state.activeKeysCount > 0;
    const isTyping = userTyping || state.mood === 'working';

    // —— 手/身律动同步基准 ——
    // 身体弹跳（excited）、生气抖动、踩奶节奏统一驱动身体与手部锚点，双手不再脱离身体律动
    const excited = state.mood === 'done' || state.mood === 'petted';
    const pawBounce = excited ? Math.abs(Math.sin(now * 0.011)) * -4.5 : 0;
    const grumpyShake = state.mood === 'angry' && now - state.moodChangedAt < 450
      ? Math.sin(now * 0.06) * 2.5
      : 0;
    const kneading = this.idleAct?.kind === 'knead' && state.mood !== 'sleeping';
    const kneadBob = kneading ? Math.max(0, Math.sin(now * 0.011)) * -1.6 : 0;
    // 屏幕缘探出与拖拽参数提前声明（站身够键求解器与绘制共用）
    const peekShiftX = state.peekEdge === 'left' ? 14 : state.peekEdge === 'right' ? -14 : 0;
    const dragLift = state.dragging ? -5 : 0;

    // 真实键盘击键脉冲
    if (state.lastKeyPulseAt !== this.lastTrackedKeyAt) {
      this.lastTrackedKeyAt = state.lastKeyPulseAt;
      this.keyToggle = (this.keyToggle + 1) % 10;
      this.workingKeyId = null;

      const key = state.lastKey;
      const hand: PetKeyHand = key?.hand ?? (this.keyToggle % 2 === 0 ? 'left' : 'right');

      if (state.showKeymap) {
        const pt = this.resolveKeyTargetCoords(key, hand);
        const paw = hand === 'left' ? this.keymapLeft : this.keymapRight;
        this.triggerPawStrike(paw, pt.x, pt.y, now);
        this.strikeRings.push({ x: pt.x, y: pt.y, t0: now });
        if (key?.label) {
          this.keyEchoes.push({ x: pt.x, y: pt.y - 6, label: key.label, t0: now });
          if (this.keyEchoes.length > 6) this.keyEchoes.shift();
        }
        // 连续开心打字时像参考图一样偶尔冒出绿色/黄色小音符
        if (now - this.lastNoteAt > 620) {
          this.lastNoteAt = now;
          this.particles.push({
            x: 186 + (Math.random() - 0.5) * 24,
            y: 66 + (Math.random() - 0.5) * 14,
            vx: 6 + Math.random() * 8,
            vy: -18 - Math.random() * 10,
            life: 0,
            maxLife: 1.05,
            kind: 'note',
            color: this.keyToggle % 2 === 0 ? '#5fa876' : '#f2bc35',
            glyph: this.keyToggle % 2 === 0 ? '♫' : '♪',
          });
        }
      } else {
        const col = clamp(key?.col ?? (hand === 'left' ? 0.25 : 0.72), 0, 1);
        const row = clamp(key?.row ?? 2, 0, 4);
        const keyX = -20 + col * 66;
        const keyY = -4 + clamp(row * 0.55, 0, 2) * 5.2;
        // 击爪目标与水波纹反馈统一使用爪实际可及落点，反馈位置与爪位始终一致
        const strikeX = hand === 'left' ? clamp(keyX, -24, 12) : clamp(keyX, 6, 46);
        const strikeY = keyY - 2;
        const paw = hand === 'left' ? this.compactLeft : this.compactRight;
        this.triggerPawStrike(paw, strikeX, strikeY, now);
        this.strikeRings.push({ x: strikeX, y: strikeY, t0: now });
      }
      if (this.strikeRings.length > 8) this.strikeRings.shift();
    }

    // 后台处理模式：自动打字演示 + 音符
    if (state.showKeymap && state.mood === 'working' && !userTyping) {
      if (now - this.lastWorkingStepAt >= 200) {
        this.lastWorkingStepAt = now;
        const step = WORKING_DEMO_SEQUENCE[this.workingStepIndex % WORKING_DEMO_SEQUENCE.length]!;
        this.workingStepIndex = (this.workingStepIndex + 1) % WORKING_DEMO_SEQUENCE.length;
        this.workingKeyId = step.keyId;
        const pt = this.resolveKeyTargetCoords(
          { keyId: step.keyId, label: step.label, hand: step.hand, row: 2, col: step.hand === 'left' ? 0.3 : 0.7 },
          step.hand,
        );
        const paw = step.hand === 'left' ? this.keymapLeft : this.keymapRight;
        this.triggerPawStrike(paw, pt.x, pt.y, now);
        this.strikeRings.push({ x: pt.x, y: pt.y, t0: now });
        if (this.strikeRings.length > 8) this.strikeRings.shift();
        if (now - this.lastNoteAt > 950) {
          this.lastNoteAt = now;
          this.particles.push({
            x: 192,
            y: 62,
            vx: 7,
            vy: -18,
            life: 0,
            maxLife: 1.0,
            kind: 'note',
            color: this.workingStepIndex % 2 === 0 ? '#5fa876' : '#f2bc35',
            glyph: this.workingStepIndex % 2 === 0 ? '♫' : '♪',
          });
        }
      }
    } else if (state.mood !== 'working') {
      this.workingKeyId = null;
    }

    this.strikeRings = this.strikeRings.filter((r) => now - r.t0 < 280);
    this.keyEchoes = this.keyEchoes.filter((e) => now - e.t0 < 320);

    // 键盘映射模式：双爪弹簧动力学与按键下沉
    let activeReachX = 0;
    let activeReachY = 0;
    if (state.showKeymap) {
      let heldLeftBox: KeyCellBox | null = null;
      let heldRightBox: KeyCellBox | null = null;
      for (const activeId of state.activeKeyIds) {
        const box = KEYMAP_BY_ID.get(activeId);
        if (!box || activeId === 'Space') continue;
        if (this.isLeftSideKey(activeId)) heldLeftBox = box;
        else heldRightBox = box;
      }

      const leftRecentStrike = now - this.keymapLeft.strikeAt < 220;
      const rightRecentStrike = now - this.keymapRight.strikeAt < 220;

      if (!leftRecentStrike && heldLeftBox) {
        this.keymapLeft.targetX = heldLeftBox.cx;
        this.keymapLeft.targetY = heldLeftBox.cy;
        this.keymapLeft.lastActiveAt = now;
      }
      if (!rightRecentStrike && heldRightBox) {
        this.keymapRight.targetX = heldRightBox.cx;
        this.keymapRight.targetY = heldRightBox.cy;
        this.keymapRight.lastActiveAt = now;
      }

      const sleeping = state.mood === 'sleeping';
      const leftActive = !sleeping && (Boolean(heldLeftBox) || now - this.keymapLeft.lastActiveAt < 780);
      const rightActive = !sleeping && (Boolean(heldRightBox) || now - this.keymapRight.lastActiveAt < 780);

      // 待机时手爪也保持微呼吸律动与踩奶轻拍，绝不僵死
      const idleLeftWaveX = Math.sin(now * 0.0032) * 2.2;
      // 竖向轻伏与身体呼吸（0.0034）同频同幅，手部节奏与身体呼吸节奏统一
      const idleLeftWaveY = kneading
        ? Math.max(0, Math.sin(now * 0.011)) * -8.5
        : Math.sin(now * 0.0034) * 1.7;
      const idleRightWaveX = Math.cos(now * 0.0032) * 2.2;
      const idleRightWaveY = kneading
        ? Math.max(0, Math.sin(now * 0.011 + Math.PI)) * -8.5
        : Math.sin(now * 0.0034 + 0.9) * 1.7;

      const leftGoalX = leftActive ? this.keymapLeft.targetX : KEYMAP_LEFT_REST.x + idleLeftWaveX;
      const leftGoalY = leftActive ? this.keymapLeft.targetY : KEYMAP_LEFT_REST.y + idleLeftWaveY;
      const rightGoalX = rightActive ? this.keymapRight.targetX : KEYMAP_RIGHT_REST.x + idleRightWaveX;
      const rightGoalY = rightActive ? this.keymapRight.targetY : KEYMAP_RIGHT_REST.y + idleRightWaveY;

      this.stepPawPhysics(this.keymapLeft, leftGoalX, leftGoalY, leftActive || kneading, now, dt);
      this.stepPawPhysics(this.keymapRight, rightGoalX, rightGoalY, rightActive || kneading, now, dt);

      if (leftActive || rightActive) {
        // —— 固定臂长·站身够键 ——
        // 目标键超出标准臂长时不再拉长手臂，而是身体起立/倾身/前趴把肩部送进可及范围；
        // 竖向前趴的部分身体会藏到键盘后方被自然遮挡，呈现真实的"猫趴在键盘沿上打字"
        const lead = this.keymapLeft.lastActiveAt >= this.keymapRight.lastActiveAt ? this.keymapLeft : this.keymapRight;
        const leadIsLeft = lead === this.keymapLeft;
        const shoulderX = KEYMAP_CAT_ORIGIN_X
          + peekShiftX
          + this.leanX.pos
          + (leadIsLeft ? -1 : 1) * SHOULDER_OFFSET_X * KEYMAP_CAT_SCALE;
        const shoulderY = KEYMAP_CAT_BASE_Y
          + dragLift
          + this.leanY.pos
          + SHOULDER_BASE_LOCAL_Y * KEYMAP_CAT_SCALE;
        const dx = lead.targetX - shoulderX;
        const dy = lead.targetY - shoulderY;
        const dist = Math.hypot(dx, dy) || 1;
        if (dist > ARM_STD_REACH) {
          const need = dist - ARM_STD_REACH;
          const ux = dx / dist;
          const uy = dy / dist;
          activeReachX = clamp(ux * need, -64, 64);
          // 向上站起不超过 -44（挺立）；向前趴不超过 +52（躯干没入键盘后方）
          activeReachY = clamp(uy * need, -44, 52);
        }
      }

      for (const cell of KEYMAP_CELLS) {
        const flashUntil = state.flashingKeys.get(cell.keyId) ?? 0;
        const pressed =
          state.activeKeyIds.has(cell.keyId) ||
          flashUntil > now ||
          (this.workingKeyId === cell.keyId && now - this.lastWorkingStepAt < 140);
        let sp = this.keyPressDepth.get(cell.keyId);
        if (!sp && pressed) {
          sp = { pos: 0, vel: 0 };
          this.keyPressDepth.set(cell.keyId, sp);
        }
        if (sp) {
          stepSpring(sp, pressed ? 1 : 0, pressed ? 46 : 26, 0.78, dt);
          if (!pressed && sp.pos < 0.01 && Math.abs(sp.vel) < 0.05) {
            this.keyPressDepth.delete(cell.keyId);
          }
        }
      }
    } else {
      this.stepPawPhysics(
        this.compactLeft,
        isTyping ? this.compactLeft.targetX : -38,
        isTyping ? this.compactLeft.targetY : -8,
        isTyping,
        now,
        dt,
      );
      this.stepPawPhysics(
        this.compactRight,
        isTyping ? this.compactRight.targetX : 32,
        isTyping ? this.compactRight.targetY : -8,
        isTyping,
        now,
        dt,
      );
    }

    // 重心与头部姿态弹簧更新（站身够键的起身/回位要敏捷，略带过冲更生动）
    stepSpring(this.leanX, activeReachX, 20, 0.88, dt);
    stepSpring(this.leanY, activeReachY, 20, 0.88, dt);
    stepSpring(this.bodyRecoilY, 0, 22, 0.72, dt);

    let targetHeadTilt = 0;
    if (state.mood === 'sleeping') {
      targetHeadTilt = -0.18;
    } else if (state.mood === 'thinking') {
      targetHeadTilt = Math.sin(now * 0.002) * 0.05 - 0.09;
    } else if (state.mood === 'waiting' || state.mood === 'drink') {
      targetHeadTilt = 0.07;
    } else if (this.idleAct?.kind === 'tilt') {
      const p = (now - this.idleAct.t0) / this.idleAct.dur;
      targetHeadTilt = Math.sin(p * Math.PI) * 0.14 * this.idleAct.side;
    } else if (state.showKeymap && isTyping) {
      // 打字倾身时头部同步侧倾，幅度上限放宽与大幅站身动作匹配
      targetHeadTilt = clamp(this.leanX.pos * 0.0036, -0.16, 0.16);
    }
    stepSpring(this.headTilt, targetHeadTilt, 15, 0.8, dt);

    const tailSlapAge = now - state.lastTailSlapAt;
    const tailSlapping = tailSlapAge >= 0 && tailSlapAge < 420;
    const tailFreq = tailSlapping ? 0.032 : (excited || isTyping ? 0.0085 : 0.003);
    const tailAmp = tailSlapping ? 18 : excited ? 12 : state.mood === 'angry' ? 14 : 6;
    const targetTail = Math.sin(now * tailFreq) * tailAmp - this.leanX.pos * 0.32;
    stepSpring(this.tailSway, targetTail, 12, 0.68, dt);

    // 视线追踪
    let targetGazeX = 0;
    let targetGazeY = 0;
    if (state.cursor && state.mood !== 'sleeping') {
      targetGazeX = clamp((state.cursor.x / Math.max(1, width) - 0.5) * 2, -1, 1);
      targetGazeY = clamp((state.cursor.y / Math.max(1, height) - 0.55) * 2, -1, 1);
    } else if (isTyping && state.mood !== 'sleeping') {
      if (state.showKeymap) {
        const focusPaw = this.keymapLeft.lastActiveAt >= this.keymapRight.lastActiveAt ? this.keymapLeft : this.keymapRight;
        targetGazeX = clamp((focusPaw.x - 140) / 105, -0.78, 0.78);
        targetGazeY = 0.52;
      } else {
        targetGazeX = state.lastKey?.hand === 'left' ? -0.36 : 0.36;
        targetGazeY = 0.48;
      }
    }
    stepSpring(this.gazeX, targetGazeX, 18, 0.86, dt);
    stepSpring(this.gazeY, targetGazeY, 18, 0.86, dt);

    if (now >= this.nextBlinkAt) {
      this.blinkUntil = now + 130;
      this.nextBlinkAt = now + 2600 + Math.random() * 3200;
    }
    if (now >= this.nextEarAt) {
      this.earTwitchAt = now;
      this.nextEarAt = now + 4000 + Math.random() * 5400;
    }
    this.updateIdleAct(state, now);

    const cx = 140;
    const baseY = state.showKeymap ? KEYMAP_CAT_BASE_Y : 232;
    const catScale = state.showKeymap ? KEYMAP_CAT_SCALE : 1;
    this.updateParticles(state, now, dt, cx, baseY);

    const isCarrying = state.dragging || state.dropHover;
    const isSleeping = state.mood === 'sleeping';
    this.currentPose = isCarrying ? 'carrying' : isSleeping ? 'sleeping' : 'seated';

    ctx.clearRect(0, 0, width, height);
    const scale = Math.min(width / 280, height / 300);
    ctx.save();
    ctx.scale(scale, scale);

    const peekTilt = state.peekEdge === 'left' ? 0.1 : state.peekEdge === 'right' ? -0.1 : 0;
    const stretchLift = this.idleAct?.kind === 'stretch'
      ? Math.sin(((now - this.idleAct.t0) / this.idleAct.dur) * Math.PI) * -7
      : 0;
    const breath = isSleeping
      ? Math.sin(now * 0.0022) * 1.4
      : Math.sin(now * 0.0034) * 1.7;
    const recoilOffset = clamp(this.bodyRecoilY.pos, -2.5, 3.5);

    if (isCarrying) {
      this.drawCarryingCat(
        ctx,
        now,
        state,
        peekShiftX,
        peekTilt,
        dragLift,
        breath,
        recoilOffset,
      );
      this.drawParticles(ctx);
      ctx.restore();
      return;
    }

    if (state.showKeymap) {
      const catOriginX = cx + peekShiftX + this.leanX.pos;
      const catOriginY = baseY + dragLift + this.leanY.pos;
      const bodyPitchRot = peekTilt + clamp(this.leanX.pos * 0.0045, -0.3, 0.3);

      // —— 站身够键的前景层切换 ——
      // 手臂绝不许从键盘下方穿出：够远键时猫整体"起身站到键盘前沿"（渲染到键盘之前），
      // 手从可见的胸肩伸向键帽；360ms 保持 + 弹簧交叉淡化，连续打字时不会来回闪跳
      const recentStrike = now - Math.max(this.keymapLeft.lastActiveAt, this.keymapRight.lastActiveAt) < 780;
      // 击键首帧即开始切到前景，且混合弹簧比重心弹簧更快，保证猫身先"站到键盘前"再前倾
      const reaching = (recentStrike && state.mood !== 'sleeping')
        || Math.abs(this.leanX.pos) > 6
        || Math.abs(this.leanY.pos) > 6;
      if (reaching) this.foregroundHoldUntil = now + 360;
      const frontTarget = now < this.foregroundHoldUntil ? 1 : 0;
      stepSpring(this.foregroundBlend, frontTarget, 34, 0.98, dt);
      const front = clamp(this.foregroundBlend.pos, 0, 1);

      const catVerticalMotion = breath + stretchLift + recoilOffset + kneadBob;

      // 台灯固定在桌面、只画一次且始终位于键盘后方（不受前景混合影响）
      if (state.focusRunning) {
        ctx.save();
        ctx.translate(catOriginX, catOriginY);
        ctx.rotate(bodyPitchRot);
        ctx.scale(catScale, catScale);
        ctx.translate(-this.leanX.pos, -this.leanY.pos);
        this.drawDeskLamp(ctx, now, state.theme);
        ctx.restore();
      }

      const drawCatBody = (alpha: number): void => {
        if (alpha <= 0.004) return;
        ctx.save();
        ctx.translate(catOriginX, catOriginY);
        ctx.rotate(bodyPitchRot);
        ctx.scale(catScale, catScale);
        ctx.globalAlpha = alpha;
        this.drawStickerCat(ctx, now, catVerticalMotion, state);
        ctx.restore();
      };

      // 1. 端坐姿态：猫咪躯干在键盘后方（起身时淡出）
      drawCatBody(1 - front);

      // 2. 浅豆绿 60% 机械键盘（带左上角状态 LED / 专注计时与右上角热咖啡杯）
      this.drawStickerKeyboard(ctx, now, state, peekShiftX, dragLift);

      // 3. 起身站姿：猫咪整体挪到键盘前方（淡入），肩部与胸膛可见，手臂不再从键盘下穿出
      drawCatBody(front);

      // 4. 猫咪前景手爪（平时圆润搭在键盘上沿，敲键时顺滑伸出，开心/打招呼时高举露肉垫挥手，午睡时枕着小黄枕）
      // 肩部锚点完整跟随呼吸、伸展、后坐、弹跳、生气抖动与踩奶律动（乘 catScale 与身体缩放严格一致）
      const bodyBobY = breath + stretchLift + recoilOffset + pawBounce + kneadBob;
      const bodyBobX = grumpyShake;
      const shoulderLocalY = SHOULDER_BASE_LOCAL_Y * catScale + bodyBobY * catScale;
      const shoulderLocalX = bodyBobX * catScale;
      const shoulderOffsetX = SHOULDER_OFFSET_X * catScale;
      const cosR = Math.cos(bodyPitchRot);
      const sinR = Math.sin(bodyPitchRot);

      const leftShoulder = {
        x: catOriginX + (shoulderLocalX * cosR - shoulderOffsetX * cosR - shoulderLocalY * sinR),
        y: catOriginY + (shoulderLocalX * sinR - shoulderOffsetX * sinR + shoulderLocalY * cosR),
      };
      const rightShoulder = {
        x: catOriginX + (shoulderLocalX * cosR + shoulderOffsetX * cosR - shoulderLocalY * sinR),
        y: catOriginY + (shoulderLocalX * sinR + shoulderOffsetX * sinR + shoulderLocalY * cosR),
      };
      this.drawKeymapChubbyPaws(
        ctx,
        now,
        state,
        leftShoulder,
        rightShoulder,
        catOriginX,
        catOriginY,
        catScale,
        bodyBobX * catScale,
        bodyBobY * catScale,
      );
    } else {
      ctx.save();
      ctx.translate(cx + peekShiftX, baseY + dragLift);
      ctx.rotate(peekTilt);

      this.drawDeskShadow(ctx, state);
      if (state.focusRunning) {
        this.drawDeskLamp(ctx, now, state.theme);
      }
      this.drawStickerCat(ctx, now, breath + stretchLift + recoilOffset + kneadBob, state);
      this.drawStudyDesk(ctx, now, state);
      // 紧凑模式爪肩锚点跟随与身体完全一致的呼吸/弹跳/抖动总偏移，手与身体节奏一体
      this.drawCompactPaws(ctx, now, state, grumpyShake, breath + stretchLift + recoilOffset + kneadBob + pawBounce);
      ctx.restore();
    }

    this.drawParticles(ctx);
    ctx.restore();
  }

  private updateIdleAct(state: PetRenderState, now: number): void {
    if (state.mood !== 'idle' || state.dragging || state.activeKeysCount > 0 || now - state.lastKeyPulseAt < 1200) {
      this.idleAct = null;
      return;
    }
    if (this.idleAct && now >= this.idleAct.t0 + this.idleAct.dur) {
      this.idleAct = null;
      this.nextIdleActAt = now + 5200 + Math.random() * 5600;
    }
    if (!this.idleAct && now >= this.nextIdleActAt) {
      const kinds: IdleAct['kind'][] = ['knead', 'knead', 'tilt', 'slowBlink', 'groom', 'yawn', 'stretch', 'pageFlip'];
      const kind = kinds[Math.floor(Math.random() * kinds.length)]!;
      const dur = kind === 'knead' ? 2200 : kind === 'groom' ? 1700 : kind === 'yawn' ? 1400 : kind === 'stretch' ? 1500 : 1200;
      this.idleAct = { kind, t0: now, dur, side: Math.random() < 0.5 ? -1 : 1 };
    }
  }

  private updateParticles(state: PetRenderState, now: number, dt: number, cx: number, baseY: number): void {
    if (state.mood === 'sleeping' && now - this.lastParticleAt > 1100) {
      this.lastParticleAt = now;
      this.particles.push({
        x: cx + 38,
        y: baseY - 82,
        vx: 8,
        vy: -20,
        life: 0,
        maxLife: 1.45,
        kind: 'z',
      });
    } else if ((state.mood === 'petted' || state.mood === 'done') && now - Math.max(state.lastPetAt, state.moodChangedAt) < 2200 && now - this.lastParticleAt > 440) {
      this.lastParticleAt = now;
      this.spawnBurst('heart', cx + 18, baseY - 114, 1);
    } else if (state.mood === 'drink' && now - this.lastParticleAt > 650) {
      this.lastParticleAt = now;
      this.spawnBurst('drop', cx + 92, baseY - 18, 1);
    } else if (state.mood === 'angry' && now - state.moodChangedAt < 2400 && now - this.lastParticleAt > 700) {
      this.lastParticleAt = now;
      this.particles.push({
        x: cx + 38,
        y: baseY - 118,
        vx: 6,
        vy: -14,
        life: 0,
        maxLife: 0.9,
        kind: 'anger',
      });
    }

    this.particles = this.particles.filter((p) => {
      p.life += dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      return p.life < p.maxLife;
    });
  }

  private drawParticles(ctx: CanvasRenderingContext2D): void {
    for (const p of this.particles) {
      const t = p.life / p.maxLife;
      const alpha = t < 0.2 ? t / 0.2 : Math.max(0, 1 - (t - 0.2) / 0.8);
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.translate(p.x, p.y);
      if (p.kind === 'heart') {
        // 参考图右下角明黄小爱心（带细墨边）
        ctx.fillStyle = '#f8d044';
        ctx.strokeStyle = '#18201c';
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.moveTo(0, 4);
        ctx.bezierCurveTo(-7, -2, -7, -9, 0, -4.5);
        ctx.bezierCurveTo(7, -9, 7, -2, 0, 4);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      } else if (p.kind === 'note') {
        ctx.fillStyle = p.color ?? '#5fa876';
        ctx.strokeStyle = '#18201c';
        ctx.lineWidth = 1.8;
        ctx.lineJoin = 'round';
        ctx.font = '700 14px sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.strokeText(p.glyph ?? '♪', 0, 0);
        ctx.fillText(p.glyph ?? '♪', 0, 0);
      } else if (p.kind === 'sparkle') {
        ctx.fillStyle = '#f8d044';
        ctx.strokeStyle = '#18201c';
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        for (let i = 0; i < 4; i++) {
          const ang = (i * Math.PI) / 2;
          ctx.lineTo(Math.cos(ang) * 6.5, Math.sin(ang) * 6.5);
          ctx.lineTo(Math.cos(ang + Math.PI / 4) * 2.4, Math.sin(ang + Math.PI / 4) * 2.4);
        }
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      } else if (p.kind === 'drop') {
        ctx.fillStyle = '#5eb0e5';
        ctx.strokeStyle = '#18201c';
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.moveTo(0, -6);
        ctx.quadraticCurveTo(5, 1, 0, 5);
        ctx.quadraticCurveTo(-5, 1, 0, -6);
        ctx.fill();
        ctx.stroke();
      } else if (p.kind === 'anger') {
        ctx.strokeStyle = '#d6453a';
        ctx.lineWidth = 2.4;
        ctx.beginPath();
        ctx.moveTo(-4, -4);
        ctx.quadraticCurveTo(-1, -1, -4, 4);
        ctx.moveTo(4, -4);
        ctx.quadraticCurveTo(1, -1, 4, 4);
        ctx.moveTo(-4, -4);
        ctx.quadraticCurveTo(0, -1, 4, -4);
        ctx.moveTo(-4, 4);
        ctx.quadraticCurveTo(0, 1, 4, 4);
        ctx.stroke();
      } else {
        // 参考图左下角金黄色 Zz
        ctx.fillStyle = '#eab826';
        ctx.strokeStyle = '#18201c';
        ctx.lineWidth = 1.8;
        ctx.lineJoin = 'round';
        ctx.font = '800 13px sans-serif';
        ctx.strokeText('Z', 0, 0);
        ctx.fillText('Z', 0, 0);
      }
      ctx.restore();
    }
  }

  private drawDeskShadow(ctx: CanvasRenderingContext2D, state: PetRenderState): void {
    ctx.save();
    ctx.fillStyle = state.theme === 'dark' ? 'rgba(0, 0, 0, 0.36)' : 'rgba(22, 38, 30, 0.14)';
    ctx.beginPath();
    ctx.ellipse(0, 24, 86, 14, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  private drawDeskLamp(ctx: CanvasRenderingContext2D, now: number, theme: PetRenderState['theme']): void {
    ctx.save();
    const glow = 0.25 + Math.sin(now * 0.004) * 0.04;
    const grad = ctx.createRadialGradient(-72, -68, 4, -72, -56, 58);
    grad.addColorStop(0, `rgba(255, 226, 150, ${glow + 0.18})`);
    grad.addColorStop(1, 'rgba(255, 226, 150, 0)');
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(-72, -56, 58, 0, Math.PI * 2);
    ctx.fill();

    ctx.strokeStyle = theme === 'dark' ? '#95ab9e' : '#354b41';
    ctx.lineWidth = 3.2;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(-78, -6);
    ctx.quadraticCurveTo(-88, -46, -72, -72);
    ctx.stroke();

    ctx.fillStyle = '#2e6e54';
    ctx.strokeStyle = '#141917';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(-83, -68);
    ctx.lineTo(-59, -75);
    ctx.lineTo(-55, -60);
    ctx.lineTo(-80, -57);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }

  /**
   * 参照 Nano Banana Pro 贴纸风格重绘小猫：
   * 粗墨描边、圆鼓腮颊、薄荷绿大圆眼、粉红腮红与三角鼻、墨绿领结/铃铛、可选小黄双叶帽与香蕉睡眠眼罩。
   */
  private drawStickerCat(
    ctx: CanvasRenderingContext2D,
    now: number,
    verticalMotion: number,
    state: PetRenderState,
  ): void {
    const isDark = state.theme === 'dark';
    const pal = paletteForSkin(state.skin, isDark);
    const tailSlapAge = now - state.lastTailSlapAt;
    const tailSlapping = tailSlapAge >= 0 && tailSlapAge < 420;
    const excited = state.mood === 'done' || state.mood === 'petted';
    const grumpyShake = state.mood === 'angry' && now - state.moodChangedAt < 450
      ? Math.sin(now * 0.06) * 2.5
      : 0;
    const bounce = excited ? Math.abs(Math.sin(now * 0.011)) * -4.5 : 0;
    const sleeping = state.mood === 'sleeping';

    ctx.save();
    ctx.translate(grumpyShake, verticalMotion + bounce);

    // 1. 粗墨边俏皮卷尾（参考图正中/右下角向上微勾的圆润黑尾）
    const wag = this.tailSway.pos;
    const tailTipY = tailSlapping ? -26 : sleeping ? -34 : -66;
    ctx.save();
    ctx.lineCap = 'round';
    ctx.strokeStyle = pal.ink;
    ctx.lineWidth = state.mood === 'angry' ? 16 : 14;
    ctx.beginPath();
    ctx.moveTo(34, -12);
    ctx.bezierCurveTo(60 + wag * 0.3, -16, 70 + wag * 0.7, -42, 60 + wag, tailTipY);
    ctx.stroke();

    ctx.strokeStyle = state.skin === 'mochi' ? pal.point : pal.fur;
    ctx.lineWidth = state.mood === 'angry' ? 10.5 : 8.8;
    ctx.beginPath();
    ctx.moveTo(34, -12);
    ctx.bezierCurveTo(60 + wag * 0.3, -16, 70 + wag * 0.7, -42, 60 + wag, tailTipY);
    ctx.stroke();
    ctx.restore();

    // 2. 紧凑圆润小猫身躯（参考图“专注打字”坐姿）
    ctx.fillStyle = pal.fur;
    ctx.strokeStyle = pal.ink;
    ctx.lineWidth = 3;
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(-37, -2);
    ctx.bezierCurveTo(-40, -34, -26, -54, 0, -54);
    ctx.bezierCurveTo(26, -54, 40, -34, 37, -2);
    ctx.quadraticCurveTo(0, 8, -37, -2);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    // 3. 墨绿项圈 + 配饰（领结 / 铃铛 / 围巾）
    if (state.accessory !== 'none') {
      // 墨绿项圈
      ctx.strokeStyle = pal.ink;
      ctx.lineWidth = 8.5;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.arc(0, -58, 22, 0.34 * Math.PI, 0.66 * Math.PI);
      ctx.stroke();

      ctx.strokeStyle = '#2e6e54';
      ctx.lineWidth = 4.6;
      ctx.beginPath();
      ctx.arc(0, -58, 22, 0.34 * Math.PI, 0.66 * Math.PI);
      ctx.stroke();
    }

    if (state.accessory === 'bowtie') {
      ctx.fillStyle = '#2e6e54';
      ctx.strokeStyle = pal.ink;
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.moveTo(0, -37);
      ctx.lineTo(-13, -44);
      ctx.lineTo(-11, -30);
      ctx.closePath();
      ctx.moveTo(0, -37);
      ctx.lineTo(13, -44);
      ctx.lineTo(11, -30);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#f3c13a';
      ctx.beginPath();
      ctx.arc(0, -37, 3.6, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    } else if (state.accessory === 'fruitcap') {
      // 参考图右下角/左下角：墨绿项圈 + 阳光小金铃铛
      ctx.fillStyle = '#f8cc3d';
      ctx.strokeStyle = pal.ink;
      ctx.lineWidth = 2.1;
      ctx.beginPath();
      ctx.arc(0, -34, 5.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = pal.ink;
      ctx.beginPath();
      ctx.arc(0, -33.2, 1.4, 0, Math.PI * 2);
      ctx.fill();
    } else if (state.accessory === 'scarf') {
      ctx.fillStyle = '#c84d44';
      ctx.strokeStyle = pal.ink;
      ctx.lineWidth = 2.4;
      ctx.beginPath();
      ctx.roundRect(-27, -45, 54, 13, 6);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#db6259';
      ctx.beginPath();
      ctx.roundRect(8, -36, 13, 20, 4);
      ctx.fill();
      ctx.stroke();
    }

    // 4. 圆萌头部（参考图宽颊圆脸 + 略外展尖圆耳）
    const sleepDrop = sleeping ? 25 : 0;
    ctx.save();
    ctx.translate(0, -82 + sleepDrop);
    this.drawStickerHeadAndFace(ctx, now, state, pal, sleeping, false);
    ctx.restore();

    ctx.restore();
  }

  private drawStickerHeadAndFace(
    ctx: CanvasRenderingContext2D,
    now: number,
    state: PetRenderState,
    pal: CatPalette,
    sleeping: boolean,
    dropHover = false,
  ): void {
    ctx.save();
    ctx.rotate(this.headTilt.pos);

    const twitchAge = now - this.earTwitchAt;
    const rightEarAngle = twitchAge >= 0 && twitchAge < 220 ? Math.sin((twitchAge / 220) * Math.PI) * 0.16 : 0;
    const flatEar = state.mood === 'angry' || state.mood === 'error' ? 0.28 : 0;

    // 先绘制耳朵外框（参考图双耳略尖带柔弧，粉色三角内耳非常醒目）
    const drawEar = (side: -1 | 1, extraRot: number) => {
      ctx.save();
      ctx.translate(side * 28, -25);
      ctx.rotate(side * (0.16 + flatEar) + extraRot);
      ctx.fillStyle = state.skin === 'mochi' ? pal.point : pal.fur;
      ctx.strokeStyle = pal.ink;
      ctx.lineWidth = 3;
      ctx.lineJoin = 'round';
      ctx.beginPath();
      ctx.moveTo(-14, 10);
      ctx.quadraticCurveTo(-7, -23, 2, -26);
      ctx.quadraticCurveTo(12, -22, 15, 10);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = pal.earInner;
      ctx.beginPath();
      ctx.moveTo(-7.5, 5);
      ctx.quadraticCurveTo(-2, -13, 2, -15);
      ctx.quadraticCurveTo(7.5, -12, 8.5, 5);
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    };
    drawEar(-1, 0);
    drawEar(1, rightEarAngle);

    // 脑袋圆脸（微微偏宽的萌猫轮廓）
    ctx.fillStyle = pal.fur;
    ctx.strokeStyle = pal.ink;
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.ellipse(0, 2, 43, 34, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    // 顶部柔和毛发光泽
    ctx.strokeStyle = pal.furHighlight;
    ctx.lineWidth = 2.4;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.arc(0, 2, 34, Math.PI * 1.24, Math.PI * 1.76);
    ctx.stroke();

    // 团子（布偶奶猫）重点色小面罩（相对当前透明度，兼容前景混合淡化）
    if (state.skin === 'mochi') {
      const baseAlpha = ctx.globalAlpha;
      ctx.fillStyle = pal.point;
      ctx.globalAlpha = baseAlpha * 0.85;
      ctx.beginPath();
      ctx.ellipse(-16, 1, 14, 12, -0.15, 0, Math.PI * 2);
      ctx.ellipse(16, 1, 14, 12, 0.15, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = baseAlpha;
      ctx.fillStyle = pal.fur;
      ctx.beginPath();
      ctx.moveTo(0, -14);
      ctx.lineTo(-9, 12);
      ctx.lineTo(9, 12);
      ctx.closePath();
      ctx.fill();
    }

    // 参考图同款：完整连贯的明黄色果皮萌帽（从左颊顺额顶拱向右颊，双耳自然竖在帽后，头顶两片嫩绿叶）
    if (state.accessory === 'fruitcap') {
      ctx.save();
      ctx.fillStyle = '#fbd338';
      ctx.strokeStyle = pal.ink;
      ctx.lineWidth = 2.8;
      ctx.lineJoin = 'round';
      ctx.beginPath();
      ctx.ellipse(0, 2, 45.2, 37.2, 0, Math.PI * 0.92, Math.PI * 2.08);
      ctx.bezierCurveTo(42, -3, 27, -19, 0, -19);
      ctx.bezierCurveTo(-27, -19, -42, -3, -44.2, 11);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();

      // 暖黄帽檐高光弧
      ctx.strokeStyle = 'rgba(255, 248, 198, 0.75)';
      ctx.lineWidth = 2.4;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.ellipse(0, 2, 39.5, 31.5, 0, Math.PI * 1.2, Math.PI * 1.8);
      ctx.stroke();

      // 头顶两片翠绿嫩叶
      const leafSway = Math.sin(now * 0.004) * 0.06;
      ctx.save();
      ctx.translate(0, -35);
      ctx.rotate(leafSway);
      ctx.fillStyle = '#5bb06b';
      ctx.strokeStyle = pal.ink;
      ctx.lineWidth = 2.4;
      ctx.beginPath();
      ctx.moveTo(0, 2);
      ctx.bezierCurveTo(-14, -2, -20, -14, -10, -18);
      ctx.bezierCurveTo(-2, -18, 2, -8, 0, 2);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = '#479458';
      ctx.beginPath();
      ctx.moveTo(0, 2);
      ctx.bezierCurveTo(2, -10, 10, -20, 18, -14);
      ctx.bezierCurveTo(20, -6, 10, 2, 0, 2);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.restore();

      ctx.restore();
    } else if (state.accessory === 'gradcap') {
      const tasselSwing = Math.sin(now * 0.005) * 4;
      ctx.save();
      ctx.translate(0, -31);
      ctx.fillStyle = '#25352e';
      ctx.strokeStyle = pal.ink;
      ctx.lineWidth = 2.4;
      ctx.beginPath();
      ctx.moveTo(0, -13);
      ctx.lineTo(35, -2);
      ctx.lineTo(0, 8);
      ctx.lineTo(-35, -2);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.beginPath();
      ctx.roundRect(-17, 2, 34, 9, 4);
      ctx.fill();
      ctx.stroke();
      ctx.strokeStyle = '#f3c13a';
      ctx.lineWidth = 2.4;
      ctx.beginPath();
      ctx.moveTo(0, -2);
      ctx.lineTo(27, 1);
      ctx.lineTo(29 + tasselSwing, 16);
      ctx.stroke();
      ctx.fillStyle = '#f3c13a';
      ctx.beginPath();
      ctx.arc(29 + tasselSwing, 17, 3.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    // 5. 表情系统（对标参考图：大圆薄荷绿眼 / 快乐绿弯眼 / 香蕉睡眠眼罩 / 接住论文星星眼）
    const slowBlinking = this.idleAct?.kind === 'slowBlink';
    const yawning = this.idleAct?.kind === 'yawn';
    const blinking = now < this.blinkUntil || slowBlinking || yawning;
    const eyeY = 2 + this.gazeY.pos * 1.8;
    const gx = this.gazeX.pos * 2.8;
    const gy = this.gazeY.pos * 2.2;

    if (sleeping) {
      // 参考图左下角“极客小憩”：可爱的明黄色香蕉印花睡眠眼罩！
      ctx.save();
      // 弹性绑带
      ctx.strokeStyle = '#d9a41a';
      ctx.lineWidth = 3.2;
      ctx.beginPath();
      ctx.moveTo(-42, eyeY - 2);
      ctx.lineTo(42, eyeY - 2);
      ctx.stroke();

      // 眼罩本体（双峰花生形）
      ctx.fillStyle = '#fbd338';
      ctx.strokeStyle = pal.ink;
      ctx.lineWidth = 2.6;
      ctx.beginPath();
      ctx.moveTo(-34, eyeY - 6);
      ctx.bezierCurveTo(-30, eyeY - 17, -8, eyeY - 16, 0, eyeY - 10);
      ctx.bezierCurveTo(8, eyeY - 16, 30, eyeY - 17, 34, eyeY - 6);
      ctx.bezierCurveTo(36, eyeY + 8, 18, eyeY + 14, 0, eyeY + 7);
      ctx.bezierCurveTo(-18, eyeY + 14, -36, eyeY + 8, -34, eyeY - 6);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();

      // 眼罩上的小香蕉印花纹路
      ctx.strokeStyle = '#d8931a';
      ctx.lineWidth = 1.9;
      ctx.lineCap = 'round';
      for (const bx of [-16, 16]) {
        ctx.beginPath();
        ctx.arc(bx, eyeY - 1, 5.5, 0.2 * Math.PI, 0.9 * Math.PI);
        ctx.stroke();
      }
      ctx.restore();
    } else if (dropHover) {
      // 悬停等待投喂：满眼星光与期待
      for (const side of [-1, 1] as const) {
        const ex = side * 17.5;
        ctx.strokeStyle = pal.happyEye;
        ctx.lineWidth = 3.2;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.arc(ex, eyeY + 3.8, 8.4, Math.PI * 1.12, Math.PI * 1.88);
        ctx.stroke();

        ctx.fillStyle = '#f8d044';
        ctx.beginPath();
        ctx.arc(ex, eyeY - 2.8, 2.2, 0, Math.PI * 2);
        ctx.fill();
      }
    } else {
      for (const side of [-1, 1] as const) {
        const ex = side * 17.5;
        if (blinking) {
          ctx.strokeStyle = pal.happyEye;
          ctx.lineWidth = 2.8;
          ctx.lineCap = 'round';
          ctx.beginPath();
          ctx.arc(ex, eyeY + 2, 7.5, 0.18 * Math.PI, 0.82 * Math.PI);
          ctx.stroke();
        } else if (state.mood === 'done' || state.mood === 'petted') {
          // 参考图右下角“打招呼”：明亮薄荷绿笑眯眯 ^ ^ 弯眼
          ctx.strokeStyle = pal.happyEye;
          ctx.lineWidth = 3.2;
          ctx.lineCap = 'round';
          ctx.beginPath();
          ctx.arc(ex, eyeY + 4, 8.2, Math.PI * 1.12, Math.PI * 1.88);
          ctx.stroke();
        } else if (state.mood === 'error') {
          ctx.strokeStyle = '#ef7e74';
          ctx.lineWidth = 2.8;
          ctx.lineCap = 'round';
          ctx.beginPath();
          ctx.moveTo(ex - 5, eyeY - 5);
          ctx.lineTo(ex + 5, eyeY + 5);
          ctx.moveTo(ex + 5, eyeY - 5);
          ctx.lineTo(ex - 5, eyeY + 5);
          ctx.stroke();
        } else {
          // 参考图正中“专注打字”：大圆薄荷绿虹膜 + 饱满黑瞳 + 灵动白高光
          const grad = ctx.createRadialGradient(ex + gx * 0.3, eyeY - 3, 1.5, ex, eyeY, 10.5);
          grad.addColorStop(0, pal.eyeIrisSoft);
          grad.addColorStop(1, pal.eyeIris);
          ctx.fillStyle = grad;
          ctx.strokeStyle = pal.ink;
          ctx.lineWidth = 1.8;
          ctx.beginPath();
          ctx.arc(ex, eyeY, state.mood === 'angry' ? 8.6 : 9.6, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();

          ctx.fillStyle = pal.pupil;
          ctx.beginPath();
          ctx.arc(ex + gx, eyeY + gy, state.mood === 'angry' ? 4.4 : 5.8, 0, Math.PI * 2);
          ctx.fill();

          ctx.fillStyle = '#ffffff';
          ctx.beginPath();
          ctx.arc(ex + gx - 2.3, eyeY + gy - 2.5, 2.5, 0, Math.PI * 2);
          ctx.fill();

          if (state.mood === 'angry') {
            ctx.strokeStyle = '#ef8478';
            ctx.lineWidth = 2.8;
            ctx.lineCap = 'round';
            ctx.beginPath();
            ctx.moveTo(ex - side * 9, eyeY - 6);
            ctx.lineTo(ex + side * 8, eyeY - 12);
            ctx.stroke();
          }
        }
      }
    }

    // 眼镜
    if (state.accessory === 'glasses' || state.mood === 'thinking') {
      ctx.strokeStyle = '#e2be68';
      ctx.lineWidth = 2.1;
      ctx.beginPath();
      ctx.arc(-17.5, eyeY, 12.2, 0, Math.PI * 2);
      ctx.moveTo(-5.3, eyeY);
      ctx.lineTo(5.3, eyeY);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(17.5, eyeY, 12.2, 0, Math.PI * 2);
      ctx.stroke();
    }

    // 参考图标志性珊瑚粉圆腮红点（位于双眼外下侧）
    ctx.fillStyle = state.mood === 'angry' ? 'rgba(225, 86, 86, 0.55)' : pal.blush;
    ctx.beginPath();
    ctx.ellipse(-26, 12.5, 5.2, 3.3, 0, 0, Math.PI * 2);
    ctx.ellipse(26, 12.5, 5.2, 3.3, 0, 0, Math.PI * 2);
    ctx.fill();

    // 粉红小圆三角鼻 + 可爱小嘴
    ctx.fillStyle = pal.nose;
    ctx.beginPath();
    ctx.moveTo(-3.2, 9.2);
    ctx.lineTo(3.2, 9.2);
    ctx.quadraticCurveTo(0, 13.8, -3.2, 9.2);
    ctx.fill();

    if (dropHover) {
      // 投喂张开的圆萌小嘴巴
      ctx.fillStyle = '#f29aa5';
      ctx.strokeStyle = pal.ink;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.ellipse(0, 16.5, 4.6, 5.8, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    } else if (yawning) {
      ctx.fillStyle = '#e57e8c';
      ctx.strokeStyle = pal.ink;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.ellipse(0, 18, 5.8, 6.8, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    } else if (state.mood === 'done' || state.mood === 'petted') {
      // 参考图右下角“打招呼”：张嘴开心粉色小笑脸
      ctx.fillStyle = '#f29aa5';
      ctx.strokeStyle = pal.ink;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(0, 14.5, 6.2, 0, Math.PI);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    } else if (state.mood === 'angry') {
      ctx.strokeStyle = pal.mouth;
      ctx.lineWidth = 2.1;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(-5.5, 18);
      ctx.quadraticCurveTo(0, 14, 5.5, 18);
      ctx.stroke();
    } else {
      // 参考图粉红 ω 微笑嘴
      ctx.strokeStyle = pal.mouth;
      ctx.lineWidth = 2.1;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(-5.8, 15);
      ctx.quadraticCurveTo(-2.9, 18.6, 0, 14.8);
      ctx.quadraticCurveTo(2.9, 18.6, 5.8, 15);
      ctx.stroke();
    }

    // 两侧短萌胡须（参考图每侧两根短线条）
    ctx.strokeStyle = pal.whisker;
    ctx.lineWidth = 1.6;
    ctx.lineCap = 'round';
    for (const side of [-1, 1] as const) {
      ctx.beginPath();
      ctx.moveTo(side * 28, 11);
      ctx.lineTo(side * 38, 9.5);
      ctx.moveTo(side * 27, 16);
      ctx.lineTo(side * 37, 17);
      ctx.stroke();
    }

    // 舔爪洗脸动画
    if (this.idleAct?.kind === 'groom' && !sleeping) {
      const p = (now - this.idleAct.t0) / this.idleAct.dur;
      const rub = Math.sin(p * Math.PI * 4) * 5;
      ctx.fillStyle = state.skin === 'mochi' ? pal.point : pal.fur;
      ctx.strokeStyle = pal.ink;
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.ellipse(22, 12 + rub, 10, 8, -0.4, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }

    if (state.voicePlaying) {
      this.drawHeadphones(ctx, -45, 45, -2);
    }

    ctx.restore();
  }

  private drawHeadphones(ctx: CanvasRenderingContext2D, leftX: number, rightX: number, earY: number): void {
    ctx.save();
    ctx.strokeStyle = '#2e6e54';
    ctx.lineWidth = 4.5;
    ctx.beginPath();
    ctx.arc(0, earY - 4, Math.abs(rightX) - 2, Math.PI * 1.08, Math.PI * 1.92);
    ctx.stroke();

    ctx.fillStyle = '#2e6e54';
    ctx.strokeStyle = '#141917';
    ctx.lineWidth = 2;
    for (const x of [leftX, rightX]) {
      ctx.beginPath();
      ctx.roundRect(x - 6, earY - 12, 12, 24, 6);
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();
  }

  /**
   * 参照参考图正中“专注打字 (Typing)”绘制的浅豆绿 60% 机械键盘：
   * 顶边左置深绿 LED 屏（番茄钟时显示倒计时）、右置带热气的圆口咖啡杯，下方 5 行白键帽。
   */
  private drawStickerKeyboard(
    ctx: CanvasRenderingContext2D,
    now: number,
    state: PetRenderState,
    peekShiftX: number,
    dragLift: number,
  ): void {
    const isDark = state.theme === 'dark';
    const isPaper = state.theme === 'paper';
    const ink = isDark ? '#0e1311' : '#18241e';

    ctx.save();
    ctx.translate(peekShiftX * 0.45, dragLift);

    // 键盘主体外壳（带手绘粗描边与底部厚度）
    const caseTop = isDark ? '#202b25' : isPaper ? '#ede3cf' : '#dcebe0';
    const caseLip = isDark ? '#151d19' : isPaper ? '#d4c6ac' : '#b8d1bf';

    ctx.save();
    ctx.shadowColor = isDark ? 'rgba(0, 0, 0, 0.42)' : 'rgba(18, 36, 26, 0.18)';
    ctx.shadowBlur = 10;
    ctx.shadowOffsetY = 3;
    ctx.fillStyle = caseLip;
    ctx.strokeStyle = ink;
    ctx.lineWidth = 2.4;
    ctx.beginPath();
    ctx.roundRect(KB_X, KB_Y, KB_W, KB_H, 11);
    ctx.fill();
    ctx.restore();

    ctx.fillStyle = caseTop;
    ctx.beginPath();
    ctx.roundRect(KB_X + 1.5, KB_Y + 1.5, KB_W - 3, KB_H - 5.5, 9.5);
    ctx.fill();

    ctx.strokeStyle = ink;
    ctx.lineWidth = 2.3;
    ctx.beginPath();
    ctx.roundRect(KB_X, KB_Y, KB_W, KB_H, 11);
    ctx.stroke();

    // 左上角深绿状态 LED 槽（开启番茄钟时在此直接显示倒计时）
    const ledW = state.focusRunning && state.focusClock ? 50 : 34;
    ctx.fillStyle = '#2d5945';
    ctx.strokeStyle = ink;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.roundRect(KB_X + 10, KB_Y + 4.5, ledW, 10, 3.5);
    ctx.fill();
    ctx.stroke();

    if (state.focusRunning && state.focusClock) {
      ctx.fillStyle = '#e7f8ee';
      ctx.font = '700 8px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(state.focusClock, KB_X + 10 + ledW / 2, KB_Y + 9.8);
    } else {
      ctx.fillStyle = '#7ce8a8';
      ctx.beginPath();
      ctx.arc(KB_X + 16, KB_Y + 9.5, 2.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = 'rgba(205, 238, 218, 0.65)';
      ctx.fillRect(KB_X + 21, KB_Y + 8.5, 17, 2);
    }

    // 5 行白键帽（精准映射 PET_KEYMAP_ROWS）
    const keyBaseSkirt = isDark ? '#1a221e' : isPaper ? '#d4c6b0' : '#c6d8cb';
    const keyTopIdle = isDark ? '#2f3b35' : isPaper ? '#fcf7ed' : '#ffffff';
    const keyStrokeIdle = isDark ? 'rgba(255, 255, 255, 0.14)' : '#86a290';
    const keyTextIdle = isDark ? '#cde0d5' : isPaper ? '#503d30' : '#35493e';

    const keyTopLit = isDark ? '#45b884' : '#2e6e54';
    const keySkirtLit = isDark ? '#277051' : '#1b4736';
    const keyStrokeLit = isDark ? '#8cf0ba' : '#183d2e';
    const keyTextLit = isDark ? '#0e1713' : '#ffffff';

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    for (const cell of KEYMAP_CELLS) {
      const press = this.keyPressDepth.get(cell.keyId)?.pos ?? 0;
      const lit = press > 0.22 || state.activeKeyIds.has(cell.keyId) || (state.flashingKeys.get(cell.keyId) ?? 0) > now;
      const travel = clamp(press, 0, 1.15) * 2.2;

      ctx.fillStyle = lit ? keySkirtLit : keyBaseSkirt;
      ctx.beginPath();
      ctx.roundRect(cell.x, cell.y + 1.8, cell.w, cell.h - 1.2, 3.2);
      ctx.fill();

      ctx.fillStyle = lit ? keyTopLit : keyTopIdle;
      ctx.strokeStyle = lit ? keyStrokeLit : keyStrokeIdle;
      ctx.lineWidth = lit ? 1.2 : 0.9;
      ctx.beginPath();
      ctx.roundRect(cell.x, cell.y + travel, cell.w, cell.h - 2, 3);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = lit ? keyTextLit : keyTextIdle;
      const fontSize = cell.label.length > 2 ? 7.4 : 8.7;
      ctx.font = `600 ${fontSize}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
      ctx.fillText(cell.label, cell.cx, cell.y + travel + (cell.h - 2) / 2 + 0.4);
    }

    // 击键水波纹
    for (const ring of this.strikeRings) {
      const p = clamp((now - ring.t0) / 280, 0, 1);
      ctx.strokeStyle = isDark
        ? `rgba(124, 232, 168, ${(1 - p) * 0.88})`
        : `rgba(46, 110, 84, ${(1 - p) * 0.72})`;
      ctx.lineWidth = 1.7;
      ctx.beginPath();
      ctx.arc(ring.x, ring.y, 4 + p * 12, 0, Math.PI * 2);
      ctx.stroke();
    }

    // 参考图右上角同款圆润热咖啡杯（稳稳摆在键盘右上角边框上）
    const mugLift = state.mood === 'drink' ? Math.sin(now * 0.012) * 3 - 7 : 0;
    ctx.save();
    ctx.translate(238, KB_Y + 2 + mugLift);

    // 柔和热气
    ctx.strokeStyle = isDark ? 'rgba(220, 235, 226, 0.5)' : 'rgba(165, 132, 108, 0.6)';
    ctx.lineWidth = 1.5;
    ctx.lineCap = 'round';
    const steam = Math.sin(now * 0.004) * 2.2;
    ctx.beginPath();
    ctx.moveTo(-3.5, -13);
    ctx.quadraticCurveTo(-3.5 + steam, -18, -1.5, -22);
    ctx.moveTo(3.5, -13);
    ctx.quadraticCurveTo(3.5 - steam, -17, 2, -21);
    ctx.stroke();

    // 杯把
    ctx.strokeStyle = ink;
    ctx.lineWidth = 2.4;
    ctx.beginPath();
    ctx.arc(11.5, -1, 4.5, -Math.PI * 0.45, Math.PI * 0.45);
    ctx.stroke();

    // 圆杯身
    ctx.fillStyle = '#f6efe4';
    ctx.strokeStyle = ink;
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.moveTo(-11.5, -5);
    ctx.lineTo(-9.5, 7);
    ctx.quadraticCurveTo(0, 11.5, 9.5, 7);
    ctx.lineTo(11.5, -5);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    // 杯口与暖棕色咖啡液面
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.ellipse(0, -5, 11.5, 4.6, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#a2734e';
    ctx.beginPath();
    ctx.ellipse(0, -5, 8.6, 3.1, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // 底部按键状态栏
    this.drawKeymapStatusBar(ctx, now, state, ink);

    ctx.restore();
  }

  private drawCarryingCat(
    ctx: CanvasRenderingContext2D,
    now: number,
    state: PetRenderState,
    peekShiftX: number,
    peekTilt: number,
    dragLift: number,
    _breath: number,
    _recoilOffset: number,
  ): void {
    const isDark = state.theme === 'dark';
    const isPaper = state.theme === 'paper';
    const pal = paletteForSkin(state.skin, isDark);
    const pawFill = state.skin === 'mochi' ? pal.point : pal.fur;
    const isDrop = state.dropHover;

    // 1. 地面柔和浮空阴影
    ctx.save();
    ctx.fillStyle = isDark ? 'rgba(0, 0, 0, 0.32)' : 'rgba(20, 36, 26, 0.14)';
    const shadowScale = 1 - Math.sin(now * 0.008) * 0.08;
    ctx.beginPath();
    ctx.ellipse(140 + peekShiftX * 0.6, 270, 56 * shadowScale, 9.5 * shadowScale, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // 2. 悬空晃动姿势
    const bob = Math.sin(now * 0.0085) * 3.2;
    const sway = Math.sin(now * 0.007) * 0.05 + clamp(this.leanX.pos * 0.003, -0.12, 0.12);
    const catOriginX = 140 + peekShiftX;
    const catOriginY = 158 + dragLift + bob;

    ctx.save();
    ctx.translate(catOriginX, catOriginY);
    ctx.rotate(peekTilt + sway);

    // 3. 悬空微摆的小尾巴
    const wag = Math.sin(now * 0.012) * 12 + this.tailSway.pos * 0.3;
    ctx.save();
    ctx.lineCap = 'round';
    ctx.strokeStyle = pal.ink;
    ctx.lineWidth = 14;
    ctx.beginPath();
    ctx.moveTo(18, 14);
    ctx.bezierCurveTo(34, 26, 44 + wag, 48, 32 + wag, 65);
    ctx.stroke();

    ctx.strokeStyle = pawFill;
    ctx.lineWidth = 9;
    ctx.beginPath();
    ctx.moveTo(18, 14);
    ctx.bezierCurveTo(34, 26, 44 + wag, 48, 32 + wag, 65);
    ctx.stroke();
    ctx.restore();

    // 4. 下垂的左右后肢与小肉垫
    const legSwing = Math.sin(now * 0.009) * 2;
    for (const side of [-1, 1] as const) {
      const hx = side * 17;
      const lx = side * (20 + (side === 1 ? legSwing : -legSwing));
      const ly = 42;

      ctx.save();
      ctx.lineCap = 'round';
      ctx.strokeStyle = pal.ink;
      ctx.lineWidth = 14;
      ctx.beginPath();
      ctx.moveTo(hx, 10);
      ctx.quadraticCurveTo(lx, 26, lx, ly);
      ctx.stroke();

      ctx.strokeStyle = pawFill;
      ctx.lineWidth = 9;
      ctx.beginPath();
      ctx.moveTo(hx, 10);
      ctx.quadraticCurveTo(lx, 26, lx, ly);
      ctx.stroke();

      // 后脚掌
      ctx.fillStyle = pawFill;
      ctx.strokeStyle = pal.ink;
      ctx.lineWidth = 2.4;
      ctx.beginPath();
      ctx.ellipse(lx, ly + 1, 8.5, 6.2, side * 0.18, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      // 饱满珊瑚粉后脚垫
      this.drawPinkToeBeans(ctx, pal.pawPad, lx, ly + 1.5, 0.78);
      ctx.restore();
    }

    // 5. 悬空提起的微伸展猫身
    ctx.save();
    ctx.fillStyle = pal.fur;
    ctx.strokeStyle = pal.ink;
    ctx.lineWidth = 3;
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(-29, -46);
    ctx.bezierCurveTo(-36, -18, -34, 14, -23, 29);
    ctx.quadraticCurveTo(0, 36, 23, 29);
    ctx.bezierCurveTo(34, 14, 36, -18, 29, -46);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    // 布偶重点色侧腹及腹部高光
    if (state.skin === 'mochi') {
      const baseAlpha = ctx.globalAlpha;
      ctx.fillStyle = pal.point;
      ctx.globalAlpha = baseAlpha * 0.28;
      ctx.beginPath();
      ctx.ellipse(-22, -6, 9, 24, -0.15, 0, Math.PI * 2);
      ctx.ellipse(22, -6, 9, 24, 0.15, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = baseAlpha;
    }

    ctx.strokeStyle = pal.furHighlight;
    ctx.lineWidth = 2.2;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.arc(0, -6, 21, Math.PI * 0.2, Math.PI * 0.8);
    ctx.stroke();
    ctx.restore();

    // 6. 项圈与胸前饰品
    if (state.accessory !== 'none') {
      ctx.save();
      ctx.strokeStyle = pal.ink;
      ctx.lineWidth = 8;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.arc(0, -48, 20, 0.3 * Math.PI, 0.7 * Math.PI);
      ctx.stroke();

      ctx.strokeStyle = '#2e6e54';
      ctx.lineWidth = 4.2;
      ctx.beginPath();
      ctx.arc(0, -48, 20, 0.3 * Math.PI, 0.7 * Math.PI);
      ctx.stroke();
      ctx.restore();
    }

    if (state.accessory === 'bowtie') {
      ctx.save();
      ctx.fillStyle = '#2e6e54';
      ctx.strokeStyle = pal.ink;
      ctx.lineWidth = 2.1;
      ctx.beginPath();
      ctx.moveTo(0, -32);
      ctx.lineTo(-12, -39);
      ctx.lineTo(-10, -25);
      ctx.closePath();
      ctx.moveTo(0, -32);
      ctx.lineTo(12, -39);
      ctx.lineTo(10, -25);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#f3c13a';
      ctx.beginPath();
      ctx.arc(0, -32, 3.4, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    } else if (state.accessory === 'fruitcap') {
      ctx.save();
      ctx.fillStyle = '#f8cc3d';
      ctx.strokeStyle = pal.ink;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(0, -29, 4.8, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    } else if (state.accessory === 'scarf') {
      ctx.save();
      ctx.fillStyle = '#c84d44';
      ctx.strokeStyle = pal.ink;
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.roundRect(-25, -39, 50, 12, 5);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#db6259';
      ctx.beginPath();
      ctx.roundRect(7, -31, 12, 17, 3.5);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }

    // 7. 前爪与携带物品
    if (isDrop) {
      // 拖入悬停：双爪兴奋高举做出“接住论文”的怀抱动作
      const reachBob = Math.sin(now * 0.015) * 3;
      for (const side of [-1, 1] as const) {
        const sx = side * 18;
        const sy = -36;
        const px = side * 30;
        const py = -48 + reachBob;

        ctx.save();
        ctx.lineCap = 'round';
        ctx.strokeStyle = pal.ink;
        ctx.lineWidth = PAW_GEO.armInkW;
        ctx.beginPath();
        ctx.moveTo(sx, sy);
        ctx.quadraticCurveTo(side * 28, -36, px, py);
        ctx.stroke();

        ctx.strokeStyle = pawFill;
        ctx.lineWidth = PAW_GEO.armFurW;
        ctx.beginPath();
        ctx.moveTo(sx, sy);
        ctx.quadraticCurveTo(side * 28, -36, px, py);
        ctx.stroke();

        ctx.translate(px, py);
        ctx.rotate(side * 0.35);
        ctx.fillStyle = pawFill;
        ctx.strokeStyle = pal.ink;
        ctx.lineWidth = PAW_GEO.pawInkW;
        ctx.beginPath();
        ctx.ellipse(0, 0, PAW_GEO.pawRx, PAW_GEO.pawRy, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        this.drawPinkToeBeans(ctx, pal.pawPad, 0, 0.5, 0.9);
        ctx.restore();
      }

      // 接物光圈微粒
      ctx.save();
      ctx.strokeStyle = 'rgba(74, 184, 128, 0.65)';
      ctx.lineWidth = 2;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.ellipse(0, -56, 38, 14, 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    } else {
      // 正在拖拽搬运：双爪在胸前紧紧抱住一份精致的科研卷轴/学术论文
      const paperW = 54;
      const paperH = 25;
      const paperX = -paperW / 2;
      const paperY = -15;

      ctx.save();
      // 论文底影
      ctx.fillStyle = 'rgba(14, 24, 18, 0.18)';
      ctx.beginPath();
      ctx.roundRect(paperX + 2, paperY + 3, paperW, paperH, 4.5);
      ctx.fill();

      // 论文主体
      ctx.fillStyle = isDark ? '#23322a' : isPaper ? '#faf3e3' : '#ffffff';
      ctx.strokeStyle = pal.ink;
      ctx.lineWidth = 2.1;
      ctx.beginPath();
      ctx.roundRect(paperX, paperY, paperW, paperH, 4);
      ctx.fill();
      ctx.stroke();

      // 卷轴折角与绿缎带火漆印章
      ctx.fillStyle = '#2e6e54';
      ctx.fillRect(-3, paperY, 6, paperH);
      ctx.fillStyle = '#f3c13a';
      ctx.beginPath();
      ctx.arc(0, paperY + paperH / 2, 4.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = pal.ink;
      ctx.lineWidth = 1.4;
      ctx.stroke();

      // 象征科研论文的横向文本微缩线
      ctx.fillStyle = isDark ? '#5c786a' : '#adc2b5';
      ctx.fillRect(-22, paperY + 6, 14, 2);
      ctx.fillRect(-22, paperY + 11, 11, 2);
      ctx.fillRect(8, paperY + 6, 14, 2);
      ctx.fillRect(8, paperY + 11, 12, 2);
      ctx.restore();

      // 前爪抱住卷轴左右边缘
      for (const side of [-1, 1] as const) {
        const sx = side * 18;
        const sy = -36;
        const px = side * 17;
        const py = -4;

        ctx.save();
        ctx.lineCap = 'round';
        ctx.strokeStyle = pal.ink;
        ctx.lineWidth = PAW_GEO.armInkW;
        ctx.beginPath();
        ctx.moveTo(sx, sy);
        ctx.quadraticCurveTo(side * 28, -20, px, py);
        ctx.stroke();

        ctx.strokeStyle = pawFill;
        ctx.lineWidth = PAW_GEO.armFurW;
        ctx.beginPath();
        ctx.moveTo(sx, sy);
        ctx.quadraticCurveTo(side * 28, -20, px, py);
        ctx.stroke();

        ctx.translate(px, py);
        ctx.rotate(-side * 0.25);
        ctx.fillStyle = pawFill;
        ctx.strokeStyle = pal.ink;
        ctx.lineWidth = PAW_GEO.pawInkW;
        ctx.beginPath();
        ctx.ellipse(0, 0, PAW_GEO.pawRx, PAW_GEO.pawRy, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        this.drawPawToeCreases(ctx, 0, 3.8, pal.ink);
        ctx.restore();
      }
    }

    // 8. 头部与表情（复用统一的 drawStickerHeadAndFace）
    ctx.save();
    ctx.translate(0, -78);
    this.drawStickerHeadAndFace(ctx, now, state, pal, false, isDrop);
    ctx.restore();

    ctx.restore();
  }

  private drawKeymapStatusBar(
    ctx: CanvasRenderingContext2D,
    now: number,
    state: PetRenderState,
    ink: string,
  ): void {
    const isDark = state.theme === 'dark';
    const isPaper = state.theme === 'paper';
    const activeTyping = state.activeKeysCount > 0 || now - state.lastKeyPulseAt < 720;
    const barFill = isDark ? 'rgba(24, 31, 28, 0.94)' : isPaper ? 'rgba(250, 244, 232, 0.95)' : 'rgba(255, 255, 255, 0.94)';
    const barBorder = activeTyping ? (isDark ? '#6be0a3' : '#2e6e54') : (isDark ? 'rgba(107, 224, 163, 0.3)' : 'rgba(24, 36, 30, 0.25)');
    ctx.fillStyle = barFill;
    ctx.strokeStyle = barBorder;
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.roundRect(KB_X, KB_BAR_Y, KB_W, KB_BAR_H, 7.5);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = activeTyping ? (isDark ? '#6be0a3' : '#2e6e54') : 'rgba(105, 119, 109, 0.48)';
    ctx.beginPath();
    ctx.arc(KB_X + 10, KB_BAR_Y + KB_BAR_H / 2, 2.8, 0, Math.PI * 2);
    ctx.fill();

    const comboText = state.lastKey?.label
      ? [...(state.lastKey.mods ?? []), state.lastKey.label].join(' + ')
      : state.mood === 'working'
        ? '处理中…'
        : '键位映射';
    ctx.fillStyle = isDark ? '#edf2ee' : isPaper ? '#2f261d' : '#1c2a23';
    ctx.font = '600 9.5px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(comboText, KB_X + 18, KB_BAR_Y + KB_BAR_H / 2 + 0.5, 178);

    if (activeTyping && state.lastKey?.hand) {
      const handLabel = state.lastKey.hand === 'left' ? '左爪' : '右爪';
      const badgeW = 34;
      const badgeX = KB_X + KB_W - badgeW - 5;
      const badgeY = KB_BAR_Y + 3;
      ctx.fillStyle = isDark ? 'rgba(107, 224, 163, 0.18)' : 'rgba(46, 110, 84, 0.14)';
      ctx.beginPath();
      ctx.roundRect(badgeX, badgeY, badgeW, KB_BAR_H - 6, 4);
      ctx.fill();
      ctx.fillStyle = isDark ? '#7ad4a5' : '#2e6e54';
      ctx.font = '600 8.5px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(handLabel, badgeX + badgeW / 2, KB_BAR_Y + KB_BAR_H / 2 + 0.4);
    }

    if (state.mood === 'waiting' || state.mood === 'error') {
      ctx.fillStyle = state.mood === 'error' ? '#c24136' : '#e6a229';
      ctx.strokeStyle = ink;
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.arc(258, 154, 8.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#ffffff';
      ctx.font = '700 10.5px sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('!', 258, 154.5);
    }
  }

  /**
   * 参照参考图正中“专注打字”的圆润软管猫臂 + 搭边猫爪：
   * - 待命时：圆滚滚的爪子带着两条小趾纹，乖乖搭在键盘上沿
   * - 敲键时：限制最大物理臂长并平滑微弯伸向对应键帽，不产生突兀折角或无限拉伸
   * - 开心/抚摸时：对标右下角“打招呼”，高举右爪露出粉色肉垫轻轻挥动
   * - 午睡时：对标左下角“极客小憩”，双爪抱小黄枕头趴在键盘上沿
   */
  private drawKeymapChubbyPaws(
    ctx: CanvasRenderingContext2D,
    now: number,
    state: PetRenderState,
    leftShoulder: { x: number; y: number },
    rightShoulder: { x: number; y: number },
    catOriginX: number,
    catOriginY: number,
    catScale: number,
    bodyBobX: number,
    bodyBobY: number,
  ): void {
    const pal = paletteForSkin(state.skin, state.theme === 'dark');
    const pawFill = state.skin === 'mochi' ? pal.point : pal.fur;
    // 手部几何统一按身体 catScale 缩放，保证爪/臂与身体比例在任何缩放下严格一致
    const k = catScale;

    // 午睡状态：小黄枕头 + 搭在枕边的小爪子
    if (state.mood === 'sleeping') {
      ctx.save();
      // 明黄色小软枕（参考图左下角）
      ctx.fillStyle = '#fbd338';
      ctx.strokeStyle = pal.ink;
      ctx.lineWidth = 2.4;
      ctx.beginPath();
      ctx.roundRect(catOriginX - 48, KB_Y - 8, 36, 19, 9);
      ctx.fill();
      ctx.stroke();

      // 搭在键盘上沿打盹的左右爪（尺寸与其余动作统一，并随呼吸轻伏保持节奏一致）
      for (const px of [catOriginX - 24, catOriginX + 26]) {
        const pawBob = bodyBobY * 0.7;
        ctx.fillStyle = pawFill;
        ctx.strokeStyle = pal.ink;
        ctx.lineWidth = PAW_GEO.pawInkW * k;
        ctx.beginPath();
        ctx.ellipse(px, KB_Y + 4 + pawBob, PAW_GEO.pawRx * k, PAW_GEO.pawRy * k, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        this.drawPawToeCreases(ctx, px, KB_Y + 8.5 + pawBob, pal.ink);
      }
      ctx.restore();
      return;
    }

    const waving = state.mood === 'done' || state.mood === 'petted' || state.mood === 'waiting';
    const hideRightForGroom = this.idleAct?.kind === 'groom';

    let leftHeld = false;
    let rightHeld = false;
    for (const activeId of state.activeKeyIds) {
      if (activeId === 'Space') continue;
      if (this.isLeftSideKey(activeId)) leftHeld = true;
      else rightHeld = true;
    }

    const drawChubbyLimb = (
      side: -1 | 1,
      shoulder: { x: number; y: number },
      paw: PawPhysics,
      _restPos: { x: number; y: number },
      isHolding: boolean,
    ) => {
      // 固定臂长：猫臂最多伸展到标准长度（+少量过渡余量），绝不出现橡皮筋长臂
      const maxReach = ARM_DRAW_REACH;
      const rawDx = paw.x - shoulder.x;
      const rawDy = paw.y - paw.z - shoulder.y;
      const rawLen = Math.hypot(rawDx, rawDy) || 1;
      const reachLen = Math.min(rawLen, maxReach);
      const px = shoulder.x + (rawDx / rawLen) * reachLen;
      const py = shoulder.y + (rawDy / rawLen) * reachLen;
      const liftHeight = Math.max(0, paw.z);

      // 柔和微弧控制点（参考图正中右手微微外弧下探的弧线）
      const ctrlX = (shoulder.x + px) * 0.5 + side * (6 + reachLen * 0.05);
      const ctrlY = (shoulder.y + py) * 0.5 - 3;

      ctx.save();

      // 键帽上的接触软阴影（跟随爪掌实际绘制位置而非物理目标点，并随 catScale 缩放）
      const shadowAlpha = clamp(0.26 - liftHeight * 0.013, 0.06, 0.28);
      ctx.fillStyle = `rgba(14, 24, 18, ${shadowAlpha})`;
      ctx.beginPath();
      ctx.ellipse(px, py + 5.5, (11 + liftHeight * 0.1) * k, 4.8 + liftHeight * 0.05, 0, 0, Math.PI * 2);
      ctx.fill();

      // 粗墨描边 + 圆润猫臂（模拟手绘圆管形手臂，宽度统一随身体 catScale 缩放）
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.strokeStyle = pal.ink;
      ctx.lineWidth = PAW_GEO.armInkW * k;
      ctx.beginPath();
      ctx.moveTo(shoulder.x, shoulder.y);
      ctx.quadraticCurveTo(ctrlX, ctrlY, px, py);
      ctx.stroke();

      ctx.strokeStyle = pawFill;
      ctx.lineWidth = PAW_GEO.armFurW * k;
      ctx.beginPath();
      ctx.moveTo(shoulder.x, shoulder.y);
      ctx.quadraticCurveTo(ctrlX, ctrlY, px, py);
      ctx.stroke();

      // 用同色毛发柔顺衔接肩部与胸膛，避免出现断开的黑圈描边
      ctx.fillStyle = pawFill;
      ctx.beginPath();
      ctx.arc(shoulder.x, shoulder.y, PAW_GEO.jointR * k, 0, Math.PI * 2);
      ctx.fill();

      // 末端圆润小猫掌（面积守恒轻微挤压 + 两条小趾纹或抬爪肉垫）
      // 旋转中心取爪掌几何中心（translate(px,py) 后 ellipse(0,1)），确保摆动/挤压以爪心为轴
      const armDir = Math.atan2(py - ctrlY, px - ctrlX);
      const pawRot = clamp((armDir - Math.PI / 2) * 0.55, -0.45, 0.45);
      const squash = isHolding ? Math.min(paw.squash, 0.92) : paw.squash;

      ctx.translate(px, py);
      ctx.rotate(pawRot);
      ctx.scale(1 / squash, squash);

      ctx.fillStyle = pawFill;
      ctx.strokeStyle = pal.ink;
      ctx.lineWidth = PAW_GEO.pawInkW * k;
      ctx.beginPath();
      ctx.ellipse(0, 1, PAW_GEO.pawRx * k, PAW_GEO.pawRy * k, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      // 覆盖关节接缝处的内部描边，使猫臂和爪掌浑然一体
      ctx.fillStyle = pawFill;
      ctx.beginPath();
      ctx.arc(0, -2.5, 6.2 * k, 0, Math.PI * 2);
      ctx.fill();

      const beanAlpha = clamp((liftHeight - 3.5) / 7, 0, 0.92);
      if (beanAlpha > 0.08) {
        ctx.save();
        ctx.globalAlpha = beanAlpha;
        this.drawPinkToeBeans(ctx, pal.pawPad, 0, 1.5, 0.85 * k);
        ctx.restore();
      } else {
        this.drawPawToeCreases(ctx, 0, 4.8, pal.ink);
      }

      ctx.restore();
    };

    // 左爪
    drawChubbyLimb(-1, leftShoulder, this.keymapLeft, KEYMAP_LEFT_REST, leftHeld);

    // 右爪：开心/摸头/等待时展示参考图右下角“打招呼”高举挥手露肉垫动画！
    if (waving && !rightHeld && now - this.keymapRight.lastActiveAt > 400) {
      // 挥手爪随身体弹跳律动同步起伏（同频 0.011），高举动作与身体节奏统一
      const waveAngle = Math.sin(now * 0.011) * 0.24;
      const waveX = catOriginX + 52 * catScale + bodyBobX + Math.sin(now * 0.011) * 7;
      const waveY = catOriginY - 62 * catScale + bodyBobY + Math.cos(now * 0.011) * 3;

      ctx.save();
      ctx.lineCap = 'round';
      ctx.strokeStyle = pal.ink;
      ctx.lineWidth = PAW_GEO.armInkW * k;
      ctx.beginPath();
      ctx.moveTo(rightShoulder.x, rightShoulder.y);
      ctx.quadraticCurveTo(rightShoulder.x + 26, rightShoulder.y - 12, waveX, waveY);
      ctx.stroke();

      ctx.strokeStyle = pawFill;
      ctx.lineWidth = PAW_GEO.armFurW * k;
      ctx.beginPath();
      ctx.moveTo(rightShoulder.x, rightShoulder.y);
      ctx.quadraticCurveTo(rightShoulder.x + 26, rightShoulder.y - 12, waveX, waveY);
      ctx.stroke();

      ctx.fillStyle = pawFill;
      ctx.beginPath();
      ctx.arc(rightShoulder.x, rightShoulder.y, PAW_GEO.jointR * k, 0, Math.PI * 2);
      ctx.fill();

      ctx.translate(waveX, waveY);
      ctx.rotate(waveAngle + 0.22);
      ctx.fillStyle = pawFill;
      ctx.strokeStyle = pal.ink;
      ctx.lineWidth = PAW_GEO.pawInkW * k;
      ctx.beginPath();
      ctx.ellipse(0, 0, PAW_GEO.pawRx * k, PAW_GEO.pawRy * k, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      // 露出饱满的珊瑚粉小肉垫（参考图右下角）
      this.drawPinkToeBeans(ctx, pal.pawPad, 0, 0.5, k);
      ctx.restore();

      // 挥手旁两条活泼的黄色动感弧线
      ctx.save();
      ctx.strokeStyle = '#f2be32';
      ctx.lineWidth = 2.2;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.arc(waveX + 10, waveY - 2, 11, -0.8, 0.5);
      ctx.stroke();
      ctx.restore();
    } else if (!hideRightForGroom) {
      drawChubbyLimb(1, rightShoulder, this.keymapRight, KEYMAP_RIGHT_REST, rightHeld);
    }

    // 键帽上方轻盈飘起的按键字母微粒
    for (const echo of this.keyEchoes) {
      const p = clamp((now - echo.t0) / 320, 0, 1);
      ctx.save();
      ctx.globalAlpha = (1 - p) * 0.92;
      ctx.fillStyle = state.theme === 'dark' ? '#7ce8b0' : '#2e6e54';
      ctx.font = '700 8.8px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(echo.label, echo.x, echo.y - p * 12);
      ctx.restore();
    }
  }

  private drawPawToeCreases(ctx: CanvasRenderingContext2D, cx: number, cy: number, color: string): void {
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.6;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(cx - 3.6, cy - 1.5);
    ctx.lineTo(cx - 3.8, cy + 3);
    ctx.moveTo(cx + 3.6, cy - 1.5);
    ctx.lineTo(cx + 3.8, cy + 3);
    ctx.stroke();
    ctx.restore();
  }

  private drawPinkToeBeans(ctx: CanvasRenderingContext2D, color: string, cx: number, cy: number, s: number): void {
    ctx.save();
    ctx.translate(cx, cy);
    ctx.scale(s, s);
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.ellipse(0, 1.8, 3.6, 2.7, 0, 0, Math.PI * 2);
    ctx.fill();
    for (const [bx, by] of [[-4.4, -2.2], [0, -3.6], [4.4, -2.2]] as const) {
      ctx.beginPath();
      ctx.arc(bx, by, 1.8, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  private drawStudyDesk(ctx: CanvasRenderingContext2D, now: number, state: PetRenderState): void {
    const isDark = state.theme === 'dark';
    const isPaper = state.theme === 'paper';
    const deskFill = isDark ? '#25312c' : isPaper ? '#e7dcc8' : '#dcebe0';
    const ink = isDark ? '#0e1311' : '#18241e';
    const sheetFill = isDark ? '#1a211e' : '#ffffff';
    const recentKey = now - state.lastKeyPulseAt < 220;
    const flipping = (now - state.lastPageFlipAt < 450) || this.idleAct?.kind === 'pageFlip';

    ctx.save();
    ctx.fillStyle = deskFill;
    ctx.strokeStyle = ink;
    ctx.lineWidth = 2.4;
    ctx.beginPath();
    ctx.roundRect(-88, -14, 176, 36, 11);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = sheetFill;
    ctx.strokeStyle = isDark ? '#3c4d45' : '#8da595';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.roundRect(-76, -9, 42, 24, 4);
    ctx.fill();
    ctx.stroke();

    if (flipping) {
      ctx.fillStyle = isDark ? '#2e3c35' : '#eef5f0';
      ctx.beginPath();
      ctx.moveTo(-55, -9);
      ctx.quadraticCurveTo(-45, -18, -35, -8);
      ctx.lineTo(-35, 15);
      ctx.lineTo(-55, 15);
      ctx.closePath();
      ctx.fill();
    }

    const activeLine = state.mood === 'working' ? Math.floor((now / 260) % 3) : -1;
    for (let i = 0; i < 3; i++) {
      ctx.fillStyle = i === activeLine ? '#2e6e54' : (isDark ? '#586960' : '#b7c4bc');
      ctx.fillRect(-70, -3 + i * 6, i === 2 ? 20 : 30, 2);
    }

    ctx.fillStyle = isDark ? '#181e1b' : '#2d3b34';
    ctx.beginPath();
    ctx.roundRect(-26, -10, 78, 25, 5);
    ctx.fill();
    const mappedRow = state.lastKey ? Math.min(2, Math.max(0, Math.round(state.lastKey.row * 0.5))) : -1;
    const mappedCol = state.lastKey ? Math.min(9, Math.max(0, Math.round(state.lastKey.col * 9))) : -1;
    for (let row = 0; row < 3; row++) {
      for (let col = 0; col < 10; col++) {
        const isMappedKey = (recentKey || state.activeKeysCount > 0) && row === mappedRow && col === mappedCol;
        const workingWave = state.mood === 'working' && !recentKey && ((row * 10 + col) % 10 === this.keyToggle);
        const lit = isMappedKey || workingWave;
        const pressOffset = isMappedKey ? 1.3 : 0;
        ctx.fillStyle = lit ? '#7ce8a8' : (isDark ? '#3a4942' : '#eef4f0');
        ctx.fillRect(-22 + col * 7.2, -7 + row * 6.8 + pressOffset, 5.6, 4.4);
      }
    }

    for (const ring of this.strikeRings) {
      const p = clamp((now - ring.t0) / 260, 0, 1);
      ctx.strokeStyle = `rgba(124, 232, 168, ${(1 - p) * 0.85})`;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(ring.x, ring.y, 3 + p * 8, 0, Math.PI * 2);
      ctx.stroke();
    }

    const mugLift = state.mood === 'drink' ? Math.sin(now * 0.012) * 4 - 8 : 0;
    ctx.save();
    ctx.translate(66, -3 + mugLift);
    ctx.strokeStyle = isDark ? 'rgba(210, 230, 220, 0.45)' : 'rgba(165, 132, 108, 0.55)';
    ctx.lineWidth = 1.4;
    ctx.lineCap = 'round';
    const steam = Math.sin(now * 0.004) * 2.5;
    ctx.beginPath();
    ctx.moveTo(-3, -10);
    ctx.quadraticCurveTo(-3 + steam, -16, -1, -21);
    ctx.moveTo(3, -10);
    ctx.quadraticCurveTo(3 - steam, -15, 2, -20);
    ctx.stroke();
    ctx.fillStyle = '#f6efe4';
    ctx.strokeStyle = ink;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.roundRect(-8, -8, 16, 17, 4);
    ctx.fill();
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(8, 0, 4, -Math.PI / 2, Math.PI / 2);
    ctx.stroke();
    ctx.restore();

    if (state.focusRunning && state.focusClock) {
      ctx.fillStyle = '#2e6e54';
      ctx.beginPath();
      ctx.roundRect(-84, 15, 58, 15, 7);
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.font = '600 9.5px monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(state.focusClock, -55, 22.8);
    }

    if (state.mood === 'waiting' || state.mood === 'error') {
      ctx.fillStyle = state.mood === 'error' ? '#c24136' : '#e6a229';
      ctx.strokeStyle = ink;
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.arc(76, -16, 9, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#ffffff';
      ctx.font = '700 11px sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('!', 76, -15.5);
    }

    ctx.restore();
  }

  private drawCompactPaws(
    ctx: CanvasRenderingContext2D,
    now: number,
    state: PetRenderState,
    bodyBobX: number,
    bodyBobY: number,
  ): void {
    const pal = paletteForSkin(state.skin, state.theme === 'dark');
    const pawFill = state.skin === 'mochi' ? pal.point : pal.fur;
    const isSleeping = state.mood === 'sleeping';
    const isWaving = state.mood === 'done' || state.mood === 'petted' || state.mood === 'waiting';

    if (isSleeping) {
      // 紧凑模式午睡：两只小爪乖乖叠在书桌前边沿（随呼吸起伏）
      for (const side of [-1, 1] as const) {
        const px = side * 22;
        const py = 2 + bodyBobY * 0.5;
        ctx.save();
        ctx.fillStyle = pawFill;
        ctx.strokeStyle = pal.ink;
        ctx.lineWidth = PAW_GEO.pawInkW;
        ctx.beginPath();
        ctx.ellipse(px, py, PAW_GEO.pawRx, PAW_GEO.pawRy, side * 0.1, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        this.drawPawToeCreases(ctx, px, py + 3.8, pal.ink);
        ctx.restore();
      }
      return;
    }

    const autoBeat = state.mood === 'working' && now - state.lastKeyPulseAt >= 320;
    const autoLeftLift = autoBeat ? Math.max(0, Math.sin(now * 0.022)) * 5.5 : 0;
    const autoRightLift = autoBeat ? Math.max(0, Math.sin(now * 0.022 + Math.PI)) * 5.5 : 0;

    const drawSimplePaw = (sx: number, paw: PawPhysics, extraY: number) => {
      const px = paw.x;
      const py = paw.y - paw.z + extraY;
      // 肩部锚点跟随身体呼吸/弹跳/抖动律动（爪端仍落向桌面物理目标），手与身体节奏一体
      const anchorX = sx + bodyBobX;
      const anchorY = -22 + bodyBobY;
      ctx.save();
      ctx.lineCap = 'round';
      ctx.strokeStyle = pal.ink;
      ctx.lineWidth = PAW_GEO.armInkW;
      ctx.beginPath();
      ctx.moveTo(anchorX, anchorY);
      ctx.quadraticCurveTo((anchorX + px) * 0.5, -18 + bodyBobY * 0.5, px, py);
      ctx.stroke();

      ctx.strokeStyle = pawFill;
      ctx.lineWidth = PAW_GEO.armFurW;
      ctx.beginPath();
      ctx.moveTo(anchorX, anchorY);
      ctx.quadraticCurveTo((anchorX + px) * 0.5, -18 + bodyBobY * 0.5, px, py);
      ctx.stroke();

      ctx.translate(px, py);
      ctx.scale(1 / paw.squash, paw.squash);
      ctx.fillStyle = pawFill;
      ctx.strokeStyle = pal.ink;
      ctx.lineWidth = PAW_GEO.pawInkW;
      ctx.beginPath();
      ctx.ellipse(0, 0, PAW_GEO.pawRx, PAW_GEO.pawRy, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      this.drawPawToeCreases(ctx, 0, 4, pal.ink);
      ctx.restore();
    };

    drawSimplePaw(-22, this.compactLeft, -autoLeftLift);

    if (isWaving && now - this.compactRight.lastActiveAt > 400) {
      // 紧凑模式右爪高举挥手露肉垫
      const waveAngle = Math.sin(now * 0.011) * 0.22;
      const waveX = 42 + bodyBobX + Math.sin(now * 0.011) * 5;
      const waveY = -52 + bodyBobY + Math.cos(now * 0.011) * 3;

      ctx.save();
      ctx.lineCap = 'round';
      ctx.strokeStyle = pal.ink;
      ctx.lineWidth = PAW_GEO.armInkW;
      ctx.beginPath();
      ctx.moveTo(22 + bodyBobX, -22 + bodyBobY);
      ctx.quadraticCurveTo(34 + bodyBobX, -38 + bodyBobY, waveX, waveY);
      ctx.stroke();

      ctx.strokeStyle = pawFill;
      ctx.lineWidth = PAW_GEO.armFurW;
      ctx.beginPath();
      ctx.moveTo(22 + bodyBobX, -22 + bodyBobY);
      ctx.quadraticCurveTo(34 + bodyBobX, -38 + bodyBobY, waveX, waveY);
      ctx.stroke();

      ctx.translate(waveX, waveY);
      ctx.rotate(waveAngle + 0.2);
      ctx.fillStyle = pawFill;
      ctx.strokeStyle = pal.ink;
      ctx.lineWidth = PAW_GEO.pawInkW;
      ctx.beginPath();
      ctx.ellipse(0, 0, PAW_GEO.pawRx, PAW_GEO.pawRy, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      this.drawPinkToeBeans(ctx, pal.pawPad, 0, 0.5, 0.95);
      ctx.restore();

      ctx.save();
      ctx.strokeStyle = '#f2be32';
      ctx.lineWidth = 2.1;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.arc(waveX + 9, waveY - 2, 10, -0.8, 0.5);
      ctx.stroke();
      ctx.restore();
    } else if (this.idleAct?.kind !== 'groom') {
      const raiseRight = state.mood === 'drink' ? -18 : 0;
      drawSimplePaw(22, this.compactRight, raiseRight - autoRightLift);
    }
  }
}
