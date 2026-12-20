import * as THREE from 'three';
import { clamp } from './keyboard3d';

export interface SpriteRigPoseInput {
  dt: number;
  elapsed: number;
  gazeX: number;
  gazeY: number;
  blinkClose: number;
  isSleep: boolean;
  isHappyArc: boolean;
  isPetSquint: boolean;
  isAngry: boolean;
  isTyping: boolean;
  isWorking: boolean;
  isNewKeyPulse: boolean;
  lastKeySide: -1 | 1;
  scruffAmt: number;
  bendX: number;
  bendZ: number;
  squash: number;
  bellySwell: number;
  combo: number;
  comboPop: number;
  comboOpacity: number;
}

export interface CustomSpriteRig3D {
  readonly torsoRoot: THREE.Group;
  readonly headRoot: THREE.Group;
  readonly leftGlove: THREE.Group;
  readonly rightGlove: THREE.Group;
  readonly hitMeshes: THREE.Object3D[];
  setVisible(visible: boolean): void;
  updatePose(p: SpriteRigPoseInput): void;
  dispose(): void;
}

/** 共享 3D ×N COMBO 徽标精灵，供原画帧角色复用。 */
export class ComboBadge3D {
  private readonly canvas: HTMLCanvasElement;
  private readonly tex: THREE.CanvasTexture;
  private readonly mat: THREE.SpriteMaterial;
  public readonly sprite: THREE.Sprite;
  private lastDrawn = -1;

  constructor(yPos: number, private readonly fillHex = '#fae04b', private readonly subHex = '#f6d244') {
    this.canvas = document.createElement('canvas');
    this.canvas.width = 256;
    this.canvas.height = 128;
    this.tex = new THREE.CanvasTexture(this.canvas);
    this.tex.colorSpace = THREE.SRGBColorSpace;
    this.mat = new THREE.SpriteMaterial({
      map: this.tex,
      transparent: true,
      opacity: 0,
      depthTest: false,
    });
    this.sprite = new THREE.Sprite(this.mat);
    this.sprite.position.set(0.18, yPos, 0.56);
    this.sprite.scale.set(0.84, 0.42, 1);
    this.sprite.renderOrder = 45;
    this.sprite.visible = false;
  }

  private draw(combo: number): void {
    const g = this.canvas.getContext('2d')!;
    g.clearRect(0, 0, 256, 128);
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.lineJoin = 'round';

    g.font = '900 58px "Consolas", "Courier New", monospace';
    g.lineWidth = 10;
    g.strokeStyle = 'rgba(34, 24, 8, 0.72)';
    g.strokeText(`×${combo}`, 128, 46);
    g.fillStyle = this.fillHex;
    g.fillText(`×${combo}`, 128, 46);

    g.font = '900 26px "Segoe UI", system-ui, sans-serif';
    g.lineWidth = 7;
    g.strokeText('COMBO', 128, 96);
    g.fillStyle = this.subHex;
    g.fillText('COMBO', 128, 96);

    this.tex.needsUpdate = true;
  }

  public update(combo: number, comboPop: number, comboOpacity: number, anchorX: number): void {
    if (combo >= 2 && comboOpacity > 0.02) {
      if (combo !== this.lastDrawn) {
        this.lastDrawn = combo;
        this.draw(combo);
      }
      this.sprite.visible = true;
      this.mat.opacity = comboOpacity;
      const sc = 1 + comboPop * 0.22;
      this.sprite.scale.set(0.84 * sc, 0.42 * sc, 1);
      this.sprite.position.x = anchorX;
    } else {
      this.sprite.visible = false;
    }
  }

  public dispose(): void {
    this.tex.dispose();
    this.mat.dispose();
  }
}

/** 共享原画角色组的呼吸、敲键弹性挤压、视线微倾与生气脉动变换。 */
export function applySpriteGroupMotion(
  charGroup: THREE.Group,
  charMat: THREE.MeshBasicMaterial,
  p: SpriteRigPoseInput,
  tapBounce: number,
  tapLean: number,
): void {
  const tapSq = tapBounce * 0.028;
  const breathSq = p.bellySwell * 0.25 + p.squash * 0.22;
  const sx = 1 + tapSq + breathSq;
  const sy = 1 - tapSq - p.squash * 0.26 + p.bellySwell * 0.12;
  const angryShake = p.isAngry ? Math.sin(p.elapsed * 32) * 0.045 : 0;

  charGroup.position.set(
    0.18 + p.bendX * 0.34 + clamp(p.gazeX * 0.04, -0.05, 0.05) + angryShake,
    0.04 + p.scruffAmt * 0.14 - tapBounce * 0.018,
    0.72 + p.bendZ * 0.20,
  );
  charGroup.rotation.set(
    -0.22 + clamp(-p.gazeY * 0.04, -0.05, 0.05) + p.bendZ * 0.14,
    clamp(p.gazeX * 0.11, -0.14, 0.14),
    -p.bendX * 0.15 - tapLean - clamp(p.gazeX * 0.045, -0.06, 0.06),
  );
  charGroup.scale.set(sx, sy, 1);

  const dim = p.isSleep ? 0.78 : 1.0;
  if (p.isAngry) {
    const pulse = 0.08 * (0.5 + 0.5 * Math.sin(p.elapsed * 16));
    charMat.color.setRGB(1.0, 0.90 - pulse, 0.88 - pulse);
  } else {
    charMat.color.setRGB(dim, dim, dim);
  }
}
