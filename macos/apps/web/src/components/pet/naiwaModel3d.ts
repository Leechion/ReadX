import * as THREE from 'three';
import { clamp } from './keyboard3d';
import {
  ComboBadge3D,
  applySpriteGroupMotion,
  type CustomSpriteRig3D,
  type SpriteRigPoseInput,
} from './spriteRig3d';
import naiwaAnimUrl from './assets/naiwa-char-anim.webp';

const SHEET_COLS = 3;
const SHEET_ROWS = 2;
const SHEET_FRAMES = 6;
const CHAR_ASPECT = 280 / 265;

const FRAME_IDLE = 0;
const FRAME_TAP_LEFT = 1;
const FRAME_TAP_RIGHT = 2;
const FRAME_HAPPY = 3;
const FRAME_ANGRY = 4;
const FRAME_SLEEP = 5;

/**
 * 3D 场景中的「像素风奶娃」原画帧动画角色（与 3D 机械键盘无缝组合）：
 * - 6 帧像素风透明精灵表（待机、左手敲键、右手敲键、开心大笑、生气咬牙、闭眼打盹）
 * - 使用 NearestFilter 保持像素点阵锐利，原生响应敲键、视线微倾、呼吸弹跳与 ×N COMBO 徽标
 */
export class NaiwaRig3D implements CustomSpriteRig3D {
  public readonly torsoRoot = new THREE.Group();
  public readonly headRoot = new THREE.Group();
  public readonly leftGlove = new THREE.Group();
  public readonly rightGlove = new THREE.Group();
  public readonly hitMeshes: THREE.Object3D[] = [];

  private readonly charGroup = new THREE.Group();
  private readonly charMesh: THREE.Mesh;
  private readonly charMat: THREE.MeshBasicMaterial;
  private readonly sheetTex: THREE.Texture;
  private readonly comboBadge: ComboBadge3D;

  private lastFrameIdx = -1;
  private tapHoldUntil = -10;
  private tapSide: -1 | 1 = 1;
  private tapBounce = 0;
  private tapLean = 0;

  private readonly disposables: Array<{ dispose(): void }> = [];

  constructor() {
    const loader = new THREE.TextureLoader();
    this.sheetTex = loader.load(naiwaAnimUrl);
    this.sheetTex.colorSpace = THREE.SRGBColorSpace;
    this.sheetTex.minFilter = THREE.NearestFilter;
    this.sheetTex.magFilter = THREE.NearestFilter;
    this.sheetTex.generateMipmaps = false;
    this.sheetTex.wrapS = THREE.ClampToEdgeWrapping;
    this.sheetTex.wrapT = THREE.ClampToEdgeWrapping;
    this.sheetTex.repeat.set(1 / SHEET_COLS, 1 / SHEET_ROWS);
    this.applyFrameUv(FRAME_IDLE);

    const charW = 2.28;
    const charH = charW / CHAR_ASPECT;
    const charGeo = new THREE.PlaneGeometry(charW, charH);
    this.charMat = new THREE.MeshBasicMaterial({
      map: this.sheetTex,
      transparent: true,
      alphaTest: 0.03,
      depthWrite: true,
      side: THREE.DoubleSide,
    });
    this.charMesh = new THREE.Mesh(charGeo, this.charMat);
    this.charMesh.position.set(0, charH * 0.5, 0);
    this.charMesh.renderOrder = 6;
    this.charGroup.add(this.charMesh);
    this.charGroup.position.set(0.18, 0.04, 0.72);
    this.charGroup.rotation.set(-0.22, 0, 0);
    this.torsoRoot.add(this.charGroup);
    this.hitMeshes.push(this.charMesh);

    this.comboBadge = new ComboBadge3D(charH + 0.22, '#9ce89f', '#f7cf46');
    this.torsoRoot.add(this.comboBadge.sprite);
    this.disposables.push(this.sheetTex, charGeo, this.charMat, this.comboBadge);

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

  private pickFrame(p: SpriteRigPoseInput): number {
    const dt = clamp(p.dt, 0.001, 0.05);
    const t = p.elapsed;

    if (p.isNewKeyPulse) {
      this.tapSide = p.lastKeySide;
      this.tapHoldUntil = t + 0.13;
      this.tapBounce = 1;
      this.tapLean = p.lastKeySide * 0.042;
    } else {
      this.tapBounce *= Math.exp(-15 * dt);
      this.tapLean *= Math.exp(-12 * dt);
    }

    if (p.isAngry) return FRAME_ANGRY;
    if (p.isSleep) return FRAME_SLEEP;
    if (p.isHappyArc || p.isPetSquint) return FRAME_HAPPY;
    if (t < this.tapHoldUntil) return this.tapSide < 0 ? FRAME_TAP_LEFT : FRAME_TAP_RIGHT;
    if (p.isTyping || p.isWorking) {
      return Math.floor(t * 7.2) % 2 === 0 ? FRAME_TAP_LEFT : FRAME_TAP_RIGHT;
    }
    if (p.blinkClose > 0.35) return FRAME_SLEEP;
    return FRAME_IDLE;
  }

  public updatePose(p: SpriteRigPoseInput): void {
    this.applyFrameUv(this.pickFrame(p));
    applySpriteGroupMotion(this.charGroup, this.charMat, p, this.tapBounce, this.tapLean);
    this.comboBadge.update(p.combo, p.comboPop, p.comboOpacity, this.charGroup.position.x);
  }

  public dispose(): void {
    for (const d of this.disposables) d.dispose();
  }
}
