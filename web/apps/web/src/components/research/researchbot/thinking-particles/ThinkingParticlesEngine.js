/**
 * ThinkingParticlesEngine.js
 * Framework-agnostic 3D solid rasterizer + 4x4 Bayer ordered dithering +
 * deterministic particle arc morphing engine for 5 iconic shapes:
 *   0: Magnifier (放大镜)
 *   1: Rubik's Cube (魔方 · 27 chamfered cubes + 3-layer Y rotation)
 *   2: Bricks (积木 · 2 offset chamfered blocks + 3 cylindrical studs)
 *   3: Robotic Arm (机械臂 · articulated theta keyframes + open-frame upper arm)
 *   4: Gift Box (礼盒 · body + lid + cross ribbons + twin stretched torus bow)
 *
 * Pure JS, zero external dependencies, single-RAF friendly, multi-instance safe.
 */

const BUF_W = 180;
const BUF_H = 177;
const CELL_PX = 3;
const CANVAS_W = 560;
const CANVAS_H = 530;

// 4x4 Bayer matrix row-major: [0,8,2,10; 12,4,14,6; 3,11,1,9; 15,7,13,5]
const BAYER_4X4 = [
  0, 8, 2, 10,
  12, 4, 14, 6,
  3, 11, 1, 9,
  15, 7, 13, 5,
];

// Camera parameters per shape (exact spec)
const SHAPE_YAW = [0.08, 0.60, 0.62, 0.40, 0.40];
const SHAPE_PITCH = [0.08, 0.36, 0.34, 0.36, 0.36];
const SHAPE_CENTER = [
  [296, 275],
  [310, 267],
  [316, 253],
  [291, 261],
  [315, 251],
];
const SHAPE_SCALE = [108, 120, 111, 121, 111];

// Deterministic hash: fract(sin(n * 127.1 + 311.7) * 43758.5453)
export function hash(n) {
  const v = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return v - Math.floor(v);
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function smoothstep(t) {
  const c = clamp(t, 0, 1);
  return c * c * (3 - 2 * c);
}

function normalize3(x, y, z) {
  const len = Math.hypot(x, y, z) || 1;
  return [x / len, y / len, z / len];
}

function cross3(ax, ay, az, bx, by, bz) {
  return [ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx];
}

function sub3(a, b) {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

// ---------- Triangle & Part Mesh Builders ----------

function pushQuad(tris, p0, p1, p2, p3, nx, ny, nz, matOffset, partId) {
  // Ensure winding agrees with outward normal
  const e1 = sub3(p1, p0);
  const e2 = sub3(p2, p0);
  const cn = cross3(e1[0], e1[1], e1[2], e2[0], e2[1], e2[2]);
  const dot = cn[0] * nx + cn[1] * ny + cn[2] * nz;
  if (dot >= 0) {
    tris.push({ p0, p1, p2, nx, ny, nz, matOffset, partId });
    tris.push({ p0, p1: p2, p2: p3, nx, ny, nz, matOffset, partId });
  } else {
    tris.push({ p0, p1: p2, p2: p1, nx, ny, nz, matOffset, partId });
    tris.push({ p0, p1: p3, p2, nx, ny, nz, matOffset, partId });
  }
}

function pushTri(tris, p0, p1, p2, nx, ny, nz, matOffset, partId) {
  const e1 = sub3(p1, p0);
  const e2 = sub3(p2, p0);
  const cn = cross3(e1[0], e1[1], e1[2], e2[0], e2[1], e2[2]);
  const dot = cn[0] * nx + cn[1] * ny + cn[2] * nz;
  if (dot >= 0) {
    tris.push({ p0, p1, p2, nx, ny, nz, matOffset, partId });
  } else {
    tris.push({ p0, p1: p2, p2: p1, nx, ny, nz, matOffset, partId });
  }
}

/**
 * Chamfered box: 6 center quads + 12 bevel edge quads + 8 corner triangles with outward normals.
 * Local coordinates centered at (0,0,0), then transformed by optional matrix/center.
 */
function addChamferedBox(tris, cx, cy, cz, sx, sy, sz, ch, matOffset, partId, transformPt, transformNrm) {
  const hx = sx * 0.5;
  const hy = sy * 0.5;
  const hz = sz * 0.5;
  const c = Math.min(ch, hx * 0.45, hy * 0.45, hz * 0.45);
  const ix = hx - c;
  const iy = hy - c;
  const iz = hz - c;

  const tp = (x, y, z) => {
    if (transformPt) return transformPt(x, y, z);
    return [cx + x, cy + y, cz + z];
  };
  const tn = (x, y, z) => {
    if (transformNrm) return transformNrm(x, y, z);
    return normalize3(x, y, z);
  };

  // Helper to get the 3 chamfered corner vertices around sign (sx, sy, sz)
  const vx = (sgx, sgy, sgz) => tp(sgx * hx, sgy * iy, sgz * iz);
  const vy = (sgx, sgy, sgz) => tp(sgx * ix, sgy * hy, sgz * iz);
  const vz = (sgx, sgy, sgz) => tp(sgx * ix, sgy * iy, sgz * hz);

  // 6 center faces
  {
    const [nx, ny, nz] = tn(1, 0, 0);
    pushQuad(tris, vx(1, -1, 1), vx(1, -1, -1), vx(1, 1, -1), vx(1, 1, 1), nx, ny, nz, matOffset, partId);
  }
  {
    const [nx, ny, nz] = tn(-1, 0, 0);
    pushQuad(tris, vx(-1, -1, -1), vx(-1, -1, 1), vx(-1, 1, 1), vx(-1, 1, -1), nx, ny, nz, matOffset, partId);
  }
  {
    const [nx, ny, nz] = tn(0, 1, 0);
    pushQuad(tris, vy(-1, 1, 1), vy(1, 1, 1), vy(1, 1, -1), vy(-1, 1, -1), nx, ny, nz, matOffset, partId);
  }
  {
    const [nx, ny, nz] = tn(0, -1, 0);
    pushQuad(tris, vy(-1, -1, -1), vy(1, -1, -1), vy(1, -1, 1), vy(-1, -1, 1), nx, ny, nz, matOffset, partId);
  }
  {
    const [nx, ny, nz] = tn(0, 0, 1);
    pushQuad(tris, vz(-1, -1, 1), vz(1, -1, 1), vz(1, 1, 1), vz(-1, 1, 1), nx, ny, nz, matOffset, partId);
  }
  {
    const [nx, ny, nz] = tn(0, 0, -1);
    pushQuad(tris, vz(1, -1, -1), vz(-1, -1, -1), vz(-1, 1, -1), vz(1, 1, -1), nx, ny, nz, matOffset, partId);
  }

  // 12 bevel edge quads
  for (const sgy of [-1, 1]) {
    for (const sgz of [-1, 1]) {
      const [nx, ny, nz] = tn(0, sgy, sgz);
      pushQuad(tris, vy(-1, sgy, sgz), vy(1, sgy, sgz), vz(1, sgy, sgz), vz(-1, sgy, sgz), nx, ny, nz, matOffset, partId);
    }
  }
  for (const sgx of [-1, 1]) {
    for (const sgz of [-1, 1]) {
      const [nx, ny, nz] = tn(sgx, 0, sgz);
      pushQuad(tris, vx(sgx, -1, sgz), vx(sgx, 1, sgz), vz(sgx, 1, sgz), vz(sgx, -1, sgz), nx, ny, nz, matOffset, partId);
    }
  }
  for (const sgx of [-1, 1]) {
    for (const sgy of [-1, 1]) {
      const [nx, ny, nz] = tn(sgx, sgy, 0);
      pushQuad(tris, vx(sgx, sgy, -1), vx(sgx, sgy, 1), vy(sgx, sgy, 1), vy(sgx, sgy, -1), nx, ny, nz, matOffset, partId);
    }
  }

  // 8 corner triangles
  for (const sgx of [-1, 1]) {
    for (const sgy of [-1, 1]) {
      for (const sgz of [-1, 1]) {
        const [nx, ny, nz] = tn(sgx, sgy, sgz);
        pushTri(tris, vx(sgx, sgy, sgz), vy(sgx, sgy, sgz), vz(sgx, sgy, sgz), nx, ny, nz, matOffset, partId);
      }
    }
  }
}

/**
 * Rod: chamfered box oriented along endpoints a -> b with cross-section w (in-plane perp) x d (along Z).
 */
function addRod(tris, a, b, w, d, ch, matOffset, partId) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const dz = b[2] - a[2];
  const len = Math.hypot(dx, dy, dz);
  if (len < 1e-5) return;
  const ux = dx / len;
  const uy = dy / len;
  const uz = dz / len;
  // Cross-section basis: pick Z-like vector for depth d
  let bx = 0;
  let by = 0;
  let bz = 1;
  if (Math.abs(uz) > 0.95) {
    bx = 1;
    by = 0;
    bz = 0;
  }
  const [px0, py0, pz0] = cross3(bx, by, bz, ux, uy, uz);
  const [px, py, pz] = normalize3(px0, py0, pz0);
  const [qx, qy, qz] = cross3(ux, uy, uz, px, py, pz);

  const mx = (a[0] + b[0]) * 0.5;
  const my = (a[1] + b[1]) * 0.5;
  const mz = (a[2] + b[2]) * 0.5;

  const tp = (lx, ly, lz) => [
    mx + ux * lx + px * ly + qx * lz,
    my + uy * lx + py * ly + qy * lz,
    mz + uz * lx + pz * ly + qz * lz,
  ];
  const tn = (lx, ly, lz) =>
    normalize3(
      ux * lx + px * ly + qx * lz,
      uy * lx + py * ly + qy * lz,
      uz * lx + pz * ly + qz * lz,
    );
  addChamferedBox(tris, 0, 0, 0, len, w, d, ch, matOffset, partId, tp, tn);
}

/**
 * 40-segment capped cylinder along 'y' or 'z' axis.
 */
function addCylinder(tris, cx, cy, cz, radius, height, axis, matOffset, partId, segs = 40) {
  const half = height * 0.5;
  const step = (Math.PI * 2) / segs;

  const pt = (r, a, h) => {
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    if (axis === 'z') {
      return [cx + r * ca, cy + r * sa, cz + h];
    }
    return [cx + r * ca, cy + h, cz + r * sa];
  };

  const nrmSide = (a) => {
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    return axis === 'z' ? [ca, sa, 0] : [ca, 0, sa];
  };

  const capTopN = axis === 'z' ? [0, 0, 1] : [0, 1, 0];
  const capBotN = axis === 'z' ? [0, 0, -1] : [0, -1, 0];
  const topCenter = axis === 'z' ? [cx, cy, cz + half] : [cx, cy + half, cz];
  const botCenter = axis === 'z' ? [cx, cy, cz - half] : [cx, cy - half, cz];

  for (let i = 0; i < segs; i++) {
    const a0 = i * step;
    const a1 = (i + 1) * step;
    const am = (a0 + a1) * 0.5;
    const [nx, ny, nz] = nrmSide(am);

    const p00 = pt(radius, a0, -half);
    const p10 = pt(radius, a1, -half);
    const p11 = pt(radius, a1, half);
    const p01 = pt(radius, a0, half);

    pushQuad(tris, p00, p10, p11, p01, nx, ny, nz, matOffset, partId);
    pushTri(tris, topCenter, p01, p11, capTopN[0], capTopN[1], capTopN[2], matOffset, partId);
    pushTri(tris, botCenter, p10, p00, capBotN[0], capBotN[1], capBotN[2], matOffset, partId);
  }
}

/**
 * Rounded torus ring (Magnifier lens ring: u=64, v=12, exact parametric equation & normal).
 */
function addRoundedTorusRing(tris, cx, cy, cz, majorR, radialHalf, zHalf, matOffset, partId, uSegs = 64, vSegs = 12) {
  const du = (Math.PI * 2) / uSegs;
  const dv = (Math.PI * 2) / vSegs;

  const pos = (u, v) => {
    const cu = Math.cos(u);
    const su = Math.sin(u);
    const cv = Math.cos(v);
    const sv = Math.sin(v);
    const r = majorR + radialHalf * cv;
    return [cx + r * cu, cy + r * su, cz + zHalf * sv];
  };

  const nrm = (u, v) => {
    const cu = Math.cos(u);
    const su = Math.sin(u);
    const cv = Math.cos(v);
    const sv = Math.sin(v);
    return normalize3(cu * cv, su * cv, sv / 0.7);
  };

  for (let iu = 0; iu < uSegs; iu++) {
    const u0 = iu * du;
    const u1 = (iu + 1) * du;
    const um = (u0 + u1) * 0.5;
    for (let iv = 0; iv < vSegs; iv++) {
      const v0 = iv * dv;
      const v1 = (iv + 1) * dv;
      const vm = (v0 + v1) * 0.5;
      const [nx, ny, nz] = nrm(um, vm);
      const p00 = pos(u0, v0);
      const p10 = pos(u1, v0);
      const p11 = pos(u1, v1);
      const p01 = pos(u0, v1);
      pushQuad(tris, p00, p10, p11, p01, nx, ny, nz, matOffset, partId);
    }
  }
}

/**
 * Flat annular ring (64 segments, inner wall, outer wall, front & back faces) with X-stretch and Z-rotation.
 * Used for Gift Box bow loops.
 */
function addFlatRing(tris, cx, cy, cz, outerR, innerR, thickness, stretchX, rotZ, matOffset, partId, segs = 64) {
  const half = thickness * 0.5;
  const step = (Math.PI * 2) / segs;
  const cr = Math.cos(rotZ);
  const sr = Math.sin(rotZ);

  const xf = (lx, ly, lz) => {
    const sx = lx * stretchX;
    return [
      cx + sx * cr - ly * sr,
      cy + sx * sr + ly * cr,
      cz + lz,
    ];
  };
  const xfn = (nx, ny, nz) => {
    // Inverse transpose for X-stretch
    const anx = nx / stretchX;
    return normalize3(anx * cr - ny * sr, anx * sr + ny * cr, nz);
  };

  for (let i = 0; i < segs; i++) {
    const a0 = i * step;
    const a1 = (i + 1) * step;
    const am = (a0 + a1) * 0.5;

    const c0 = Math.cos(a0);
    const s0 = Math.sin(a0);
    const c1 = Math.cos(a1);
    const s1 = Math.sin(a1);
    const cm = Math.cos(am);
    const sm = Math.sin(am);

    const o0f = xf(outerR * c0, outerR * s0, half);
    const o1f = xf(outerR * c1, outerR * s1, half);
    const o1b = xf(outerR * c1, outerR * s1, -half);
    const o0b = xf(outerR * c0, outerR * s0, -half);

    const i0f = xf(innerR * c0, innerR * s0, half);
    const i1f = xf(innerR * c1, innerR * s1, half);
    const i1b = xf(innerR * c1, innerR * s1, -half);
    const i0b = xf(innerR * c0, innerR * s0, -half);

    // Outer wall
    const [onx, ony, onz] = xfn(cm, sm, 0);
    pushQuad(tris, o0b, o1b, o1f, o0f, onx, ony, onz, matOffset, partId);
    // Inner wall
    const [inx, iny, inz] = xfn(-cm, -sm, 0);
    pushQuad(tris, i0f, i1f, i1b, i0b, inx, iny, inz, matOffset, partId);
    // Front face (+z)
    pushQuad(tris, i0f, o0f, o1f, i1f, 0, 0, 1, matOffset, partId);
    // Back face (-z)
    pushQuad(tris, o0b, i0b, i1b, o1b, 0, 0, -1, matOffset, partId);
  }
}

// ---------- The 5 Static / Dynamic Shape Builders ----------

function buildMagnifier() {
  const tris = [];
  // Lens ring: center (-0.35, 0.20, 0), R=0.73, radial=0.12, z=0.084, offset 85
  addRoundedTorusRing(tris, -0.35, 0.20, 0, 0.73, 0.12, 0.084, 85, 0, 64, 12);
  // Handle: (0.19, -0.36, 0) -> (0.99, -1.13, 0), cross-section 0.27 x 0.19, offset 90
  addRod(tris, [0.19, -0.36, 0], [0.99, -1.13, 0], 0.27, 0.19, 0.03, 90, 1);
  return { tris, partsCount: 2 };
}

function buildRubiksCubeBase() {
  // 27 independent cubes at {-0.62, 0, 0.62}, size 0.576, chamfer 0.025
  const coords = [-0.62, 0, 0.62];
  const cubies = [];
  let pid = 0;
  for (let yi = 0; yi < 3; yi++) {
    for (let xi = 0; xi < 3; xi++) {
      for (let zi = 0; zi < 3; zi++) {
        const localTris = [];
        addChamferedBox(localTris, 0, 0, 0, 0.576, 0.576, 0.576, 0.025, 0, pid);
        cubies.push({
          partId: pid,
          layer: yi, // 0=bottom, 1=mid, 2=top
          cx: coords[xi],
          cy: coords[yi],
          cz: coords[zi],
          localTris,
        });
        pid++;
      }
    }
  }
  return { cubies, partsCount: 27 };
}

function buildBricks() {
  const tris = [];
  // Lower block: (-0.12, -0.48, 0.16), 0.95 x 0.61 x 1.36, chamfer 0.024
  addChamferedBox(tris, -0.12, -0.48, 0.16, 0.95, 0.61, 1.36, 0.024, 0, 0);
  // Upper block: (0.15, 0.40, -0.42), 0.95 x 0.61 x 1.36, chamfer 0.024
  addChamferedBox(tris, 0.15, 0.40, -0.42, 0.95, 0.61, 1.36, 0.024, 10, 1);
  // Upper 2 studs: (0.15, 0.84, -0.75) & (0.15, 0.84, -0.07), r=0.25, h=0.29
  addCylinder(tris, 0.15, 0.84, -0.75, 0.25, 0.29, 'y', 16, 2, 40);
  addCylinder(tris, 0.15, 0.84, -0.07, 0.25, 0.29, 'y', 16, 3, 40);
  // Lower exposed stud: (-0.12, -0.04, 0.54), r=0.25, h=0.27
  // Bottom y = -0.175 (flush with lower brick top -0.48 + 0.305 = -0.175), top y = 0.095 (matches upper bottom 0.40 - 0.305 = 0.095), back z = 0.29 > upper front z = 0.26
  addCylinder(tris, -0.12, -0.04, 0.54, 0.25, 0.27, 'y', 8, 4, 40);
  return { tris, partsCount: 5 };
}

function buildRobotArmStatic() {
  const tris = [];
  const a = [0.19, -0.82, 0];
  const b = [-0.47, -0.23, 0];
  // Base: (0.08, -1.02, 0), 1.18 x 0.15 x 0.73
  addChamferedBox(tris, 0.08, -1.02, 0, 1.18, 0.15, 0.73, 0.024, 0, 0);
  // Shoulder short rod: (0.18, -0.96, 0) -> a, 0.32 x 0.32
  addRod(tris, [0.18, -0.96, 0], a, 0.32, 0.32, 0.024, 12, 1);
  // Lower arm: a -> b, 0.21 x 0.31
  addRod(tris, a, b, 0.21, 0.31, 0.022, 24, 2);
  // Shoulder & elbow hinges: Z-axis cylinders r=0.115, thick=0.39
  addCylinder(tris, a[0], a[1], a[2], 0.115, 0.39, 'z', 42, 3, 40);
  addCylinder(tris, b[0], b[1], b[2], 0.115, 0.39, 'z', 42, 4, 40);
  return tris;
}

function computeArmTheta(localT, loop) {
  // Keyframes: (0, 1.02), (2.1, 1.02), (4.0, 0.12), (5.55, 1.03)
  const t = loop ? (localT % 6.2) : localT;
  if (t <= 2.1) return 1.02;
  if (t <= 4.0) return lerp(1.02, 0.12, smoothstep((t - 2.1) / 1.9));
  if (t <= 5.55) return lerp(0.12, 1.03, smoothstep((t - 4.0) / 1.55));
  return 1.03;
}

function buildRobotArmDynamic(theta) {
  const tris = [];
  const b = [-0.47, -0.23, 0];
  const c = [b[0] + 1.25 * Math.cos(theta), b[1] + 1.25 * Math.sin(theta), 0];

  // Open-frame upper arm: two parallel rods at z = +-0.15, cross-section 0.23 x 0.075, offset 96
  addRod(tris, [b[0], b[1], 0.15], [c[0], c[1], 0.15], 0.23, 0.075, 0.015, 96, 5);
  addRod(tris, [b[0], b[1], -0.15], [c[0], c[1], -0.15], 0.23, 0.075, 0.015, 96, 6);
  // Wrist hinge
  addCylinder(tris, c[0], c[1], c[2], 0.115, 0.39, 'z', 48, 7, 40);
  // Wrist box: 0.32 x 0.40 x 0.38, offset 80
  addChamferedBox(tris, c[0], c[1], c[2], 0.32, 0.40, 0.38, 0.025, 80, 8);
  // End bracket: right +0.30, up +0.10, then twin thin gripper fingers z = +-0.16, length 0.36
  const hand = [c[0] + 0.30, c[1] + 0.10, c[2]];
  addRod(tris, c, hand, 0.12, 0.32, 0.014, 52, 9);
  addChamferedBox(tris, hand[0] + 0.18, hand[1], 0.16, 0.36, 0.075, 0.055, 0.01, 70, 10);
  addChamferedBox(tris, hand[0] + 0.18, hand[1], -0.16, 0.36, 0.075, 0.055, 0.01, 70, 11);
  return tris;
}

function buildGiftBox() {
  const tris = [];
  // Body: (0, -0.14, 0), 1.82 x 1.65 x 1.43
  addChamferedBox(tris, 0, -0.14, 0, 1.82, 1.65, 1.43, 0.028, 0, 0);
  // Lid: (0, 0.76, 0), 1.99 x 0.22 x 1.59
  addChamferedBox(tris, 0, 0.76, 0, 1.99, 0.22, 1.59, 0.024, 10, 1);
  // Front vertical ribbon (z=0.728, width 0.17) + horizontal ribbon (y=0.36, height 0.20)
  addChamferedBox(tris, 0, -0.14, 0.728, 0.17, 1.66, 0.032, 0.006, 150, 2);
  addChamferedBox(tris, 0, 0.36, 0.728, 1.84, 0.20, 0.032, 0.006, 152, 3);
  // Back vertical ribbon for rotation completeness
  addChamferedBox(tris, 0, -0.14, -0.728, 0.17, 1.66, 0.032, 0.006, 150, 2);
  // Side wrap ribbons (x = -0.925 and +0.925)
  addChamferedBox(tris, -0.925, -0.14, 0, 0.032, 1.66, 0.17, 0.006, 150, 4);
  addChamferedBox(tris, -0.925, 0.36, 0, 0.032, 0.20, 1.45, 0.006, 152, 5);
  addChamferedBox(tris, 0.925, -0.14, 0, 0.032, 1.66, 0.17, 0.006, 150, 4);
  addChamferedBox(tris, 0.925, 0.36, 0, 0.032, 0.20, 1.45, 0.006, 152, 5);
  // Lid side bands + Top cross ribbons (y=0.882, width 0.17)
  addChamferedBox(tris, 0, 0.882, 0, 0.17, 0.028, 1.61, 0.005, 160, 6);
  addChamferedBox(tris, 0, 0.882, 0, 2.01, 0.028, 0.17, 0.005, 160, 7);
  // Center knot: (0, 0.98, 0.28), 0.18 x 0.20 x 0.12
  addChamferedBox(tris, 0, 0.98, 0.28, 0.18, 0.20, 0.12, 0.02, 148, 8);
  // Twin stretched bow loops: (+-0.29, 1.17, 0.28), R_out=0.235, R_in=0.158, thick=0.075, stretchX=1.5, rot=+-0.23
  addFlatRing(tris, -0.29, 1.17, 0.28, 0.235, 0.158, 0.075, 1.5, 0.23, 156, 9, 64);
  addFlatRing(tris, 0.29, 1.17, 0.28, 0.235, 0.158, 0.075, 1.5, -0.23, 156, 10, 64);
  return { tris, partsCount: 11 };
}

// ---------- Shared Cached Static Geometry ----------

let CACHED_SHAPES = null;
let CACHED_AMBIENT = null;
let CACHED_SHADOW = null;

function getStaticResources() {
  if (!CACHED_SHAPES) {
    CACHED_SHAPES = {
      magnifier: buildMagnifier(),
      rubik: buildRubiksCubeBase(),
      bricks: buildBricks(),
      armStatic: buildRobotArmStatic(),
      gift: buildGiftBox(),
    };
  }
  if (!CACHED_AMBIENT) {
    // 235 sparse 3px ambient dots covering x 15..550, y 0..493
    const arr = [];
    for (let i = 0; i < 235; i++) {
      arr.push({
        x: 15 + hash(i * 3.1 + 11) * 535,
        y: hash(i * 5.7 + 29) * 493,
        phase: i,
        alpha: 0.16 + hash(i * 7.3 + 47) * 0.22,
      });
    }
    CACHED_AMBIENT = arr;
  }
  if (!CACHED_SHADOW) {
    // Ground shadow ellipse centered at (315, 430), x +-150, y +-24, 6px grid, prob = 0.95*exp(-x*x/10000 - y*y/170)
    const pts = [];
    let idx = 0;
    for (let dy = -24; dy <= 24; dy += 6) {
      for (let dx = -150; dx <= 150; dx += 6) {
        const prob = 0.95 * Math.exp(-(dx * dx) / 10000 - (dy * dy) / 170);
        if (hash(idx * 13.7 + 71) < prob) {
          pts.push([315 + dx, 430 + dy]);
        }
        idx++;
      }
    }
    CACHED_SHADOW = pts;
  }
  return { shapes: CACHED_SHAPES, ambient: CACHED_AMBIENT, shadow: CACHED_SHADOW };
}

// ---------- Per-Pixel Z-Buffer + 4x4 Bayer Rasterizer ----------

export class ParticleShapeRenderer {
  constructor() {
    this.grayBuf = new Uint8Array(BUF_W * BUF_H);
    this.alphaBuf = new Uint8Array(BUF_W * BUF_H);
    this.zBuf = new Float32Array(BUF_W * BUF_H);
    this.partOffsetCache = new Map();
  }

  getPartOffset(shapeIdx, partId) {
    const key = shapeIdx * 100 + partId;
    let off = this.partOffsetCache.get(key);
    if (!off) {
      off = [
        (hash(key * 3.7 + 17) * 2 - 1) * 0.3,
        (hash(key * 5.3 + 31) * 2 - 1) * 0.3,
        (hash(key * 7.9 + 53) * 2 - 1) * 0.3,
      ];
      this.partOffsetCache.set(key, off);
    }
    return off;
  }

  /**
   * Rasterizes shape `shapeIdx` at local elapsed time `localT` (seconds since entering shape)
   * with total time `globalT`, user yaw offset `userYaw`, and returns array of dithered screen dots `{x, y}`.
   */
  rasterizeShape(shapeIdx, localT, globalT, userYaw, loopAnim = true) {
    const { shapes } = getStaticResources();
    const grayBuf = this.grayBuf;
    const alphaBuf = this.alphaBuf;
    const zBuf = this.zBuf;

    alphaBuf.fill(0);
    zBuf.fill(-1e9);

    const yaw = SHAPE_YAW[shapeIdx] + Math.sin(globalT * 0.65) * 0.035 + userYaw;
    const pitch = SHAPE_PITCH[shapeIdx];
    const [cxPx, cyPx] = SHAPE_CENTER[shapeIdx];
    const scalePx = SHAPE_SCALE[shapeIdx];

    // Buffer space center & scale (1 buffer cell = 3 screen px)
    const cx = cxPx / CELL_PX;
    const cy = cyPx / CELL_PX;
    const scale = scalePx / CELL_PX;

    const cyw = Math.cos(yaw);
    const syw = Math.sin(yaw);
    const cp = Math.cos(pitch);
    const sp = Math.sin(pitch);

    // Assembly ease over 1.10s (disabled for initial magnifier since scatter gather handles entry)
    const assembleT = shapeIdx === 0 ? 1 : smoothstep(clamp(localT / 1.10, 0, 1));
    const assembleRem = 1 - assembleT;

    const rotCam = (x, y, z) => {
      // Right-handed: rotate around Y first, then X
      const x1 = x * cyw + z * syw;
      const z1 = -x * syw + z * cyw;
      const y2 = y * cp - z1 * sp;
      const z2 = y * sp + z1 * cp;
      return [x1, y2, z2];
    };

    const drawTriList = (tris, extraTransform) => {
      for (let i = 0; i < tris.length; i++) {
        const tri = tris[i];
        let p0 = tri.p0;
        let p1 = tri.p1;
        let p2 = tri.p2;
        let nx = tri.nx;
        let ny = tri.ny;
        let nz = tri.nz;

        if (extraTransform) {
          const out = extraTransform(tri);
          p0 = out.p0;
          p1 = out.p1;
          p2 = out.p2;
          nx = out.nx;
          ny = out.ny;
          nz = out.nz;
        } else if (assembleRem > 1e-4) {
          const off = this.getPartOffset(shapeIdx, tri.partId);
          const ox = off[0] * assembleRem;
          const oy = off[1] * assembleRem;
          const oz = off[2] * assembleRem;
          p0 = [p0[0] + ox, p0[1] + oy, p0[2] + oz];
          p1 = [p1[0] + ox, p1[1] + oy, p1[2] + oz];
          p2 = [p2[0] + ox, p2[1] + oy, p2[2] + oz];
        }

        // Backface culling in camera space (camera normal z <= 0 skipped)
        const cn = rotCam(nx, ny, nz);
        if (cn[2] <= 0) continue;

        // Model-space shading grayscale before Bayer dithering
        const gray = clamp(
          Math.round(60 + 132 * ny - 18 * nx - 22 * nz + tri.matOffset),
          28,
          225,
        );

        const c0 = rotCam(p0[0], p0[1], p0[2]);
        const c1 = rotCam(p1[0], p1[1], p1[2]);
        const c2 = rotCam(p2[0], p2[1], p2[2]);

        const sx0 = cx + c0[0] * scale;
        const sy0 = cy - c0[1] * scale;
        const sx1 = cx + c1[0] * scale;
        const sy1 = cy - c1[1] * scale;
        const sx2 = cx + c2[0] * scale;
        const sy2 = cy - c2[1] * scale;

        const minX = Math.max(0, Math.floor(Math.min(sx0, sx1, sx2)));
        const maxX = Math.min(BUF_W - 1, Math.ceil(Math.max(sx0, sx1, sx2)));
        const minY = Math.max(0, Math.floor(Math.min(sy0, sy1, sy2)));
        const maxY = Math.min(BUF_H - 1, Math.ceil(Math.max(sy0, sy1, sy2)));
        if (minX > maxX || minY > maxY) continue;

        const denom = (sy1 - sy2) * (sx0 - sx2) + (sx2 - sx1) * (sy0 - sy2);
        if (Math.abs(denom) < 1e-6) continue;
        const invDenom = 1 / denom;

        for (let py = minY; py <= maxY; py++) {
          const yP = py + 0.5;
          const rowOff = py * BUF_W;
          for (let px = minX; px <= maxX; px++) {
            const xP = px + 0.5;
            const w0 = ((sy1 - sy2) * (xP - sx2) + (sx2 - sx1) * (yP - sy2)) * invDenom;
            if (w0 < -1e-4) continue;
            const w1 = ((sy2 - sy0) * (xP - sx2) + (sx0 - sx2) * (yP - sy2)) * invDenom;
            if (w1 < -1e-4) continue;
            const w2 = 1 - w0 - w1;
            if (w2 < -1e-4) continue;

            const zInterp = w0 * c0[2] + w1 * c1[2] + w2 * c2[2];
            const idx = rowOff + px;
            if (zInterp > zBuf[idx]) {
              zBuf[idx] = zInterp;
              grayBuf[idx] = gray;
              alphaBuf[idx] = 255;
            }
          }
        }
      }
    };

    if (shapeIdx === 0) {
      drawTriList(shapes.magnifier.tris, null);
    } else if (shapeIdx === 1) {
      // Rubik's Cube: 3 horizontal layers rotate 90 deg around Y (0.62s smoothstep)
      // Top at 1.1s, middle reverse at 1.8s, bottom at 2.6s (loop every 4.2s when active)
      const cycleT = loopAnim ? (localT < 3.6 ? localT : 1.1 + ((localT - 1.1) % 3.2)) : localT;
      const halfPi = Math.PI * 0.5;
      const topAng = smoothstep(clamp((cycleT - 1.1) / 0.62, 0, 1)) * halfPi;
      const midAng = -smoothstep(clamp((cycleT - 1.8) / 0.62, 0, 1)) * halfPi;
      const botAng = smoothstep(clamp((cycleT - 2.6) / 0.62, 0, 1)) * halfPi;
      const layerAngles = [botAng, midAng, topAng];
      const cubeScale = lerp(0.6, 1.0, assembleT);

      for (let ci = 0; ci < shapes.rubik.cubies.length; ci++) {
        const cubie = shapes.rubik.cubies[ci];
        const ang = layerAngles[cubie.layer];
        const ca = Math.cos(ang);
        const sa = Math.sin(ang);
        const off = this.getPartOffset(1, cubie.partId);
        const ox = off[0] * assembleRem;
        const oy = off[1] * assembleRem;
        const oz = off[2] * assembleRem;

        const xfPt = (p) => {
          const lx = p[0] * cubeScale + cubie.cx;
          const ly = p[1] * cubeScale + cubie.cy;
          const lz = p[2] * cubeScale + cubie.cz;
          return [
            lx * ca + lz * sa + ox,
            ly + oy,
            -lx * sa + lz * ca + oz,
          ];
        };
        const xfNrm = (nx, ny, nz) => [nx * ca + nz * sa, ny, -nx * sa + nz * ca];

        drawTriList(cubie.localTris, (tri) => {
          const n = xfNrm(tri.nx, tri.ny, tri.nz);
          return {
            p0: xfPt(tri.p0),
            p1: xfPt(tri.p1),
            p2: xfPt(tri.p2),
            nx: n[0],
            ny: n[1],
            nz: n[2],
          };
        });
      }
    } else if (shapeIdx === 2) {
      drawTriList(shapes.bricks.tris, null);
    } else if (shapeIdx === 3) {
      drawTriList(shapes.armStatic, null);
      const theta = computeArmTheta(localT, loopAnim);
      drawTriList(buildRobotArmDynamic(theta), null);
    } else {
      drawTriList(shapes.gift.tris, null);
    }

    // Apply 4x4 Bayer ordered dithering to the nearest opaque surface pixel
    const dots = [];
    for (let y = 0; y < BUF_H; y++) {
      const rowOff = y * BUF_W;
      const by = (y & 3) * 4;
      for (let x = 0; x < BUF_W; x++) {
        const idx = rowOff + x;
        if (alphaBuf[idx] === 0) continue;
        const threshold = ((BAYER_4X4[by + (x & 3)] + 0.5) / 16) * 255;
        if (grayBuf[idx] < threshold) {
          dots.push(x * CELL_PX, y * CELL_PX);
        }
      }
    }
    return dots; // flat [x0, y0, x1, y1, ...] for zero-GC speed
  }
}

/**
 * Renders the complete frame (ambient dots + Gaussian shadow + current or morphing 3D particle shape)
 * into a 560x530 logical coordinate canvas.
 */
export class ThinkingParticlesCanvasEngine {
  constructor(canvas, options = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.renderer = new ParticleShapeRenderer();

    this.shapeIndex = clamp(options.shapeIndex ?? 0, 0, 4);
    this.prevDots = null;
    this.morphElapsed = 1; // >= 0.90 means settled
    this.shapeLocalT = options.skipInitialGather ? 1.5 : 0;
    this.globalT = 0;
    this.entryElapsed = options.skipInitialGather ? 0.65 : 0; // first 0.65s gather into magnifier
    this.hasEntered = Boolean(options.skipInitialGather);

    this.userYaw = 0;
    this.reducedMotion = Boolean(options.reducedMotion);
    this.dotColor = options.dotColor || '#2a2a2e';
    this.bgColor = options.bgColor || 'transparent';
    this.ambientColor = options.ambientColor || 'rgba(42, 42, 46, 0.24)';
    this.shadowColor = options.shadowColor || 'rgba(42, 42, 46, 0.28)';
    this.loopAnim = options.loopAnim !== false;
    this.mini = Boolean(options.mini);

    this.syncCanvasSize();
  }

  syncCanvasSize() {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const logicalW = this.mini ? 88 : CANVAS_W;
    const logicalH = this.mini ? 88 : CANVAS_H;
    const targetW = Math.round(logicalW * dpr);
    const targetH = Math.round(logicalH * dpr);
    if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW;
      this.canvas.height = targetH;
    }
    this.dpr = dpr;
  }

  setThemeColors({ dotColor, bgColor, ambientColor, shadowColor }) {
    if (dotColor) this.dotColor = dotColor;
    if (bgColor !== undefined) this.bgColor = bgColor;
    if (ambientColor) this.ambientColor = ambientColor;
    if (shadowColor) this.shadowColor = shadowColor;
  }

  setReducedMotion(flag) {
    this.reducedMotion = Boolean(flag);
  }

  setShape(nextShapeIdx) {
    const clamped = clamp(Math.round(nextShapeIdx), 0, 4);
    if (clamped === this.shapeIndex) return;
    // Snapshot current screen pixel array as morph source
    this.prevDots = this.renderer.rasterizeShape(
      this.shapeIndex,
      this.shapeLocalT,
      this.globalT,
      this.userYaw,
      this.loopAnim,
    );
    this.shapeIndex = clamped;
    this.shapeLocalT = 0;
    this.morphElapsed = this.reducedMotion ? 1.0 : 0;
    this.hasEntered = true;
  }

  settle() {
    this.hasEntered = true;
    this.entryElapsed = 0.65;
    this.morphElapsed = 1.0;
    this.prevDots = null;
    if (this.shapeLocalT < 1.15) {
      this.shapeLocalT = 1.5;
    }
  }

  rotateBy(deltaYaw) {
    this.userYaw += deltaYaw;
  }

  resetRotation() {
    this.userYaw = 0;
  }

  step(dtSec) {
    const dt = Math.min(0.05, Math.max(0, dtSec));
    if (!this.reducedMotion) {
      this.globalT += dt;
      this.shapeLocalT += dt;
      if (!this.hasEntered) {
        this.entryElapsed += dt;
        if (this.entryElapsed >= 0.65) this.hasEntered = true;
      }
      if (this.morphElapsed < 0.90) {
        this.morphElapsed += dt;
        if (this.morphElapsed >= 0.90) {
          this.prevDots = null;
        }
      }
    }
  }

  render() {
    const ctx = this.ctx;
    if (!ctx) return;
    this.syncCanvasSize();
    const { ambient, shadow } = getStaticResources();

    ctx.save();
    if (this.mini) {
      // Per-shape exact framing inside 88x88 logical space with safe padding on all 4 sides
      const miniFrames = [
        { cx: 290, cy: 285, zoom: 0.265 }, // 0: Magnifier
        { cx: 310, cy: 267, zoom: 0.235 }, // 1: Rubik's Cube
        { cx: 315, cy: 255, zoom: 0.255 }, // 2: Bricks
        { cx: 298, cy: 258, zoom: 0.245 }, // 3: Robotic Arm
        { cx: 315, cy: 245, zoom: 0.245 }, // 4: Gift Box
      ];
      const mf = miniFrames[this.shapeIndex] || miniFrames[1];
      ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      ctx.clearRect(0, 0, 88, 88);
      ctx.translate(44 - mf.cx * mf.zoom, 44 - mf.cy * mf.zoom);
      ctx.scale(mf.zoom, mf.zoom);
    } else {
      ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      if (this.bgColor && this.bgColor !== 'transparent') {
        ctx.fillStyle = this.bgColor;
        ctx.fillRect(0, 0, CANVAS_W, CANVAS_H);
      } else {
        ctx.clearRect(0, 0, CANVAS_W, CANVAS_H);
      }

      // 1. Ambient 235 sparse 3px dots with slow harmonic drift
      ctx.fillStyle = this.ambientColor;
      const tDrift = this.reducedMotion ? 0 : this.globalT;
      for (let i = 0; i < ambient.length; i++) {
        const a = ambient[i];
        const dx = Math.sin(tDrift * 0.13 + a.phase) * 5;
        const dy = Math.cos(tDrift * 0.17 + a.phase) * 4;
        ctx.fillRect(Math.round(a.x + dx), Math.round(a.y + dy), 3, 3);
      }

      // 2. Elliptical Gaussian ground shadow at (315, 430)
      ctx.fillStyle = this.shadowColor;
      for (let i = 0; i < shadow.length; i++) {
        const s = shadow[i];
        ctx.fillRect(s[0], s[1], 3, 3);
      }
    }

    const dotPx = this.mini ? 4.4 : 3;

    // 3. Target 3D solid Bayer-dithered dots
    const targetDots = this.renderer.rasterizeShape(
      this.shapeIndex,
      this.reducedMotion ? 1.5 : this.shapeLocalT,
      this.reducedMotion ? 0 : this.globalT,
      this.userYaw,
      this.loopAnim,
    );
    const targetCount = targetDots.length >> 1;

    ctx.fillStyle = this.dotColor;

    // Case A: Initial 0.65s gather from deterministic scattered points into Magnifier
    if (!this.reducedMotion && !this.hasEntered && this.entryElapsed < 0.65 && targetCount > 0) {
      const p = smoothstep(clamp(this.entryElapsed / 0.65, 0, 1));
      for (let i = 0; i < targetCount; i++) {
        const bx = targetDots[i * 2];
        const by = targetDots[i * 2 + 1];
        const ax = 30 + hash(i * 1.7 + 91) * 500;
        const ay = 30 + hash(i * 2.3 + 157) * 440;
        const x = lerp(ax, bx, p);
        const y = lerp(ay, by, p);
        ctx.fillRect(Math.round(x), Math.round(y), dotPx, dotPx);
      }
      ctx.restore();
      return;
    }

    // Case B: 0.90s deterministic arc particle morphing between previous shape and target shape
    if (
      !this.reducedMotion &&
      this.prevDots &&
      this.prevDots.length >= 2 &&
      this.morphElapsed < 0.90 &&
      targetCount > 0
    ) {
      const prevDots = this.prevDots;
      const prevCount = prevDots.length >> 1;
      const count = Math.max(prevCount, targetCount);
      const localMorph = this.morphElapsed;

      for (let i = 0; i < count; i++) {
        const norm = count > 1 ? i / (count - 1) : 0;
        const pi = Math.min(prevCount - 1, Math.round(norm * (prevCount - 1)));
        const ti = Math.min(targetCount - 1, Math.round(norm * (targetCount - 1)));

        const ax = prevDots[pi * 2];
        const ay = prevDots[pi * 2 + 1];
        const bx = targetDots[ti * 2];
        const by = targetDots[ti * 2 + 1];

        const delay = hash(i + 209) * 0.12;
        const progress = smoothstep(clamp((localMorph - delay) / (0.90 - delay), 0, 1));
        const arc = Math.sin(progress * Math.PI) * (16 + hash(i + 419) * 26);
        const angle = hash(i + 619) * Math.PI * 2;
        const x = lerp(ax, bx, progress) + Math.cos(angle) * arc;
        const y = lerp(ay, by, progress) + Math.sin(angle) * arc;
        ctx.fillRect(Math.round(x), Math.round(y), dotPx, dotPx);
      }
      ctx.restore();
      return;
    }

    // Case C: Steady solid dithered rendering
    for (let i = 0; i < targetDots.length; i += 2) {
      ctx.fillRect(targetDots[i], targetDots[i + 1], dotPx, dotPx);
    }

    ctx.restore();
  }
}

export const SHAPE_NAMES = [
  { id: 'magnifier', label: '检索', en: 'Magnifier' },
  { id: 'rubik', label: '推理', en: 'Rubik Cube' },
  { id: 'bricks', label: '构建', en: 'Bricks' },
  { id: 'arm', label: '执行', en: 'Robot Arm' },
  { id: 'gift', label: '交付', en: 'Gift Box' },
];
