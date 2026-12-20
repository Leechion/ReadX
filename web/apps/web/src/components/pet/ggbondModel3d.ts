import * as THREE from 'three';
import { clamp, mix, smoothstep } from './keyboard3d';
import {
  ComboBadge3D,
  applySpriteGroupMotion,
  type CustomSpriteRig3D,
  type SpriteRigPoseInput,
} from './spriteRig3d';
import charAnimUrl from './assets/ggbond-char-anim.webp';

const HEAD_CY = 1.50;

const SHEET_COLS = 6;
const SHEET_ROWS = 5;
const SHEET_FRAMES = 30;
const CHAR_ASPECT = 246 / 258; // 0.9535

/** 实测 F00 纯角色帧 (246x258) 眼框归一化坐标，供 3D 柔和眼睑贴合眨眼与睡姿。 */
const CHAR_EYE_BOX = {
  l: { x: 0.2967, y: 0.3605, w: 0.1179, h: 0.1008 },
  r: { x: 0.5772, y: 0.3682, w: 0.122, h: 0.1008 },
};

function makeEyelidTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 128;
  c.height = 128;
  const g = c.getContext('2d')!;
  g.clearRect(0, 0, 128, 128);

  g.save();
  g.beginPath();
  g.ellipse(64, 64, 54, 48, 0, 0, Math.PI * 2);
  g.clip();
  const grad = g.createLinearGradient(0, 14, 0, 114);
  grad.addColorStop(0, '#efc09e');
  grad.addColorStop(0.55, '#e2a883');
  grad.addColorStop(1, '#cf906c');
  g.fillStyle = grad;
  g.fillRect(0, 0, 128, 128);

  g.strokeStyle = '#693722';
  g.lineWidth = 7.5;
  g.lineCap = 'round';
  g.beginPath();
  g.moveTo(22, 62);
  g.quadraticCurveTo(64, 86, 106, 62);
  g.stroke();
  g.restore();

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

export type GgbondPoseInput = SpriteRigPoseInput;

/**
 * 3D 场景中的猪猪侠原画帧动画角色（与真实 3D 映射键盘无缝组合）：
 * - 使用 30 帧透明 WebP 原画角色帧表（保留原汁原味红手套与流畅打字/爆字/星光动作，彻底告别程序管状臂）
 * - 精准坐落在 3D 黑金白黄机械键盘后沿，红手套自然搭在键盘上沿，键盘保持完整 3D 全键映射与键帽下压高光
 * - 原生响应真实打字节奏、鼠标视线微倾、摸头庆祝、睡姿闭眼与实时 3D ×N COMBO 徽标
 */
export class GgbondRig3D implements CustomSpriteRig3D {
  public readonly torsoRoot = new THREE.Group();
  public readonly headRoot = new THREE.Group();
  public readonly leftGlove = new THREE.Group();
  public readonly rightGlove = new THREE.Group();
  public readonly hitMeshes: THREE.Object3D[] = [];

  private readonly charGroup = new THREE.Group();
  private readonly charMesh: THREE.Mesh;
  private readonly charMat: THREE.MeshBasicMaterial;
  private readonly sheetTex: THREE.Texture;
  private readonly eyelidTex: THREE.CanvasTexture;
  private readonly eyelidMeshes: Array<{ mesh: THREE.Mesh; mat: THREE.MeshBasicMaterial; baseH: number }> = [];
  private readonly comboBadge: ComboBadge3D;

  // 30 帧动画播放状态机
  private framePos = 0;
  private lastFrameIdx = -1;
  private idleDir: 1 | -1 = 1;
  private playMode: 'idle' | 'typing' | 'finish' | 'showcase' | 'celebrate' = 'idle';
  private finishStopFrame = 0;
  private nextShowcaseAt = 1.4;
  private typingTempo = 0;
  private tapBounce = 0;
  private tapLean = 0;

  private readonly disposables: Array<{ dispose(): void }> = [];

  constructor() {
    const loader = new THREE.TextureLoader();
    this.sheetTex = loader.load(charAnimUrl);
    this.sheetTex.colorSpace = THREE.SRGBColorSpace;
    this.sheetTex.minFilter = THREE.LinearFilter;
    this.sheetTex.magFilter = THREE.LinearFilter;
    this.sheetTex.generateMipmaps = false;
    this.sheetTex.wrapS = THREE.ClampToEdgeWrapping;
    this.sheetTex.wrapT = THREE.ClampToEdgeWrapping;
    this.sheetTex.repeat.set(1 / SHEET_COLS, 1 / SHEET_ROWS);
    this.applyFrameUv(0);

    this.eyelidTex = makeEyelidTexture();
    this.disposables.push(this.sheetTex, this.eyelidTex);

    // 角色平面对齐在 3D 键盘后沿正上方（pivot 在底边中心，方便呼吸/敲键弹跳与视线微倾）
    const charW = 2.10;
    const charH = charW / CHAR_ASPECT; // ~2.20
    const charGeo = new THREE.PlaneGeometry(charW, charH);
    this.charMat = new THREE.MeshBasicMaterial({
      map: this.sheetTex,
      transparent: true,
      alphaTest: 0.03,
      depthWrite: true,
      side: THREE.DoubleSide,
    });
    this.charMesh = new THREE.Mesh(charGeo, this.charMat);
    // pivot 在底边中心：charMesh 上移 charH/2，使底边红手指紧贴搭在 3D 键盘后沿
    this.charMesh.position.set(0, charH * 0.5, 0);
    this.charMesh.renderOrder = 6;
    this.charGroup.add(this.charMesh);
    // 紧贴 3D 键盘后沿（keyboard x=0.18, rear z=0.51; catRoot z=-0.26 -> local z=0.72, y=0.04）
    this.charGroup.position.set(0.18, 0.04, 0.72);
    this.charGroup.rotation.set(-0.22, 0, 0);
    this.torsoRoot.add(this.charGroup);
    this.hitMeshes.push(this.charMesh);
    this.disposables.push(charGeo, this.charMat);

    // F00 平静帧与睡姿用的柔和 3D 闭合眼睑
    for (const eb of [CHAR_EYE_BOX.l, CHAR_EYE_BOX.r]) {
      const ew = eb.w * charW * 1.14;
      const eh = eb.h * charH * 1.12;
      const lx = (eb.x + eb.w * 0.5 - 0.5) * charW;
      const ly = (0.5 - (eb.y + eb.h * 0.5)) * charH;

      const lidGeo = new THREE.PlaneGeometry(ew, eh);
      const lidMat = new THREE.MeshBasicMaterial({
        map: this.eyelidTex,
        transparent: true,
        opacity: 0,
        depthWrite: false,
      });
      const lidMesh = new THREE.Mesh(lidGeo, lidMat);
      lidMesh.position.set(lx, ly, 0.016);
      lidMesh.userData.baseY = ly;
      lidMesh.visible = false;
      lidMesh.renderOrder = 10;
      this.charMesh.add(lidMesh);
      this.eyelidMeshes.push({ mesh: lidMesh, mat: lidMat, baseH: eh });
      this.disposables.push(lidGeo, lidMat);
    }

    // 头顶实时 3D ×N COMBO 徽标
    this.comboBadge = new ComboBadge3D(charH + 0.24);
    this.torsoRoot.add(this.comboBadge.sprite);
    this.disposables.push(this.comboBadge);

    // 保留空手套挂载组以满足外部接口（实际手部直接由原画动画呈现，不再叠程序手套）
    this.leftGlove.visible = false;
    this.rightGlove.visible = false;
  }

  private applyFrameUv(frameIdx: number): void {
    const idx = clamp(frameIdx, 0, SHEET_FRAMES - 1);
    if (idx === this.lastFrameIdx) return;
    this.lastFrameIdx = idx;
    const col = idx % SHEET_COLS;
    const row = Math.floor(idx / SHEET_COLS);
    this.sheetTex.offset.set(col / SHEET_COLS, (SHEET_ROWS - 1 - row) / SHEET_ROWS);
  }

  public setVisible(visible: boolean): void {
    this.torsoRoot.visible = visible;
    this.headRoot.visible = visible;
    this.leftGlove.visible = false;
    this.rightGlove.visible = false;
  }

  private stepFrames(p: GgbondPoseInput): void {
    const dt = clamp(p.dt, 0.001, 0.05);
    const t = p.elapsed;

    if (p.isNewKeyPulse) {
      this.typingTempo = Math.min(1, this.typingTempo + 0.34);
      this.tapBounce = 1;
      this.tapLean = p.lastKeySide * 0.036;
    } else {
      this.typingTempo = Math.max(0, this.typingTempo - dt * 0.55);
      this.tapBounce *= Math.exp(-15 * dt);
      this.tapLean *= Math.exp(-12 * dt);
    }

    // 1) 睡姿：锁在平静 F00
    if (p.isSleep) {
      this.playMode = 'idle';
      this.framePos = 0;
      return;
    }

    // 2) 摸头 / 完成庆祝：切入开心大笑星光段
    if (p.isHappyArc || p.isPetSquint) {
      if (this.playMode !== 'celebrate') {
        this.playMode = 'celebrate';
        this.framePos = 14;
      }
      this.framePos += dt * 11;
      if (this.framePos >= SHEET_FRAMES) this.framePos = 15;
      return;
    }

    // 3) 真实打字或后台任务：流畅循环打字+爆字+星光段（F05..F29），速率随打字节奏自适应
    if (p.isTyping || p.isWorking) {
      if (this.playMode !== 'typing') {
        this.playMode = 'typing';
        if (this.framePos < 5) this.framePos = 5.5;
      }
      const fps = 10.5 + this.typingTempo * 5.5;
      this.framePos += dt * fps;
      if (this.framePos >= SHEET_FRAMES) {
        this.framePos = 5 + (this.framePos - SHEET_FRAMES);
      }
      this.nextShowcaseAt = t + 14 + Math.random() * 5;
      return;
    }

    // 4) 刚停手：演完当前小节再平滑回落平静帧
    if (this.playMode === 'typing' || this.playMode === 'celebrate') {
      this.playMode = 'finish';
      this.finishStopFrame = this.framePos < 11.5 ? 11.9 : this.framePos < 21.5 ? 21.9 : SHEET_FRAMES - 0.05;
    }
    if (this.playMode === 'finish') {
      this.framePos += dt * 11;
      if (this.framePos >= this.finishStopFrame) {
        this.playMode = 'idle';
        this.framePos = 0;
        this.idleDir = 1;
      }
      return;
    }

    // 5) 闲置自动完整演播一次 GIF
    if (this.playMode === 'idle' && t >= this.nextShowcaseAt && !p.isAngry && p.scruffAmt < 0.1) {
      this.playMode = 'showcase';
      this.framePos = 0;
    }
    if (this.playMode === 'showcase') {
      this.framePos += dt * 10;
      if (this.framePos >= SHEET_FRAMES) {
        this.playMode = 'idle';
        this.framePos = 0;
        this.idleDir = 1;
        this.nextShowcaseAt = t + 15 + Math.random() * 5;
      }
      return;
    }

    // 6) 平静呼吸态：F00 ↔ F05 舒缓往返
    this.framePos += this.idleDir * dt * 5.6;
    if (this.framePos >= 5) {
      this.framePos = 5;
      this.idleDir = -1;
    } else if (this.framePos <= 0) {
      this.framePos = 0;
      this.idleDir = 1;
    }
  }

  public updatePose(p: SpriteRigPoseInput): void {
    this.stepFrames(p);
    const frameIdx = clamp(Math.floor(this.framePos), 0, SHEET_FRAMES - 1);
    this.applyFrameUv(frameIdx);

    // 整体呼吸 / 敲键弹性挤压 / 鼠标视线微倾 / 拖拽晃动
    applySpriteGroupMotion(this.charGroup, this.charMat, p, this.tapBounce, this.tapLean);

    // 柔和 3D 闭合眼睑（仅在 F00~F05 头部对齐段绘制）
    const lidAmt = p.isSleep
      ? 1.0
      : frameIdx <= 5
        ? smoothstep(0.12, 0.85, p.blinkClose)
        : 0;
    const showLid = lidAmt > 0.04 && frameIdx <= 5;
    for (const lid of this.eyelidMeshes) {
      lid.mesh.visible = showLid;
      if (showLid) {
        lid.mat.opacity = clamp(lidAmt * 1.15, 0, 1);
        const syLid = mix(0.38, 1.04, lidAmt);
        lid.mesh.scale.set(1.0, syLid, 1.0);
        const baseY = lid.mesh.userData.baseY as number;
        lid.mesh.position.y = baseY + (1 - syLid) * lid.baseH * 0.26;
      }
    }

    // 头顶实时 ×N COMBO 徽标
    this.comboBadge.update(p.combo, p.comboPop, p.comboOpacity, this.charGroup.position.x);
  }

  public dispose(): void {
    for (const d of this.disposables) d.dispose();
  }
}

export { HEAD_CY as GGBOND_HEAD_CY };
