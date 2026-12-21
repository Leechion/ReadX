/**
 * OpenBot-inspired curved right-edge dock + gooey metaball neck geometry.
 * Pure TypeScript port with zero external dependencies.
 */

export const SEAT = 44;
export const SEAT_GAP = 10;
export const SEAT_PITCH = SEAT + SEAT_GAP;
export const DOCK_PAD = 10;
export const DOCK_WIDTH = SEAT + DOCK_PAD * 2; // 64
export const PANEL_GAP = 18;
export const PANEL_WIDTH = 380;
export const PANEL_HEIGHT = 560;
export const PANEL_RADIUS = 24;
export const STAGE_WIDTH = PANEL_WIDTH + PANEL_GAP + DOCK_WIDTH; // 462
export const DOCK_LEFT = STAGE_WIDTH - DOCK_WIDTH; // 398
export const SEAT_CENTER_X = DOCK_LEFT + DOCK_WIDTH / 2;

export const STAGE_PAD_TOP = 18;
export const STAGE_PAD_BOTTOM = 18;
export const STAGE_PAD_LEFT = 18;
export const COLLAPSED_WINDOW_W = 88;
export const PICKER_WINDOW_W = 296;
export const EXPANDED_WINDOW_W = STAGE_WIDTH + STAGE_PAD_LEFT; // 480
export const EXPANDED_WINDOW_H = PANEL_HEIGHT + STAGE_PAD_TOP + STAGE_PAD_BOTTOM; // 596

const FRAME_EDGE = 4;
const PROFILE_WIDTH = 84.8;
type ProfilePoint = readonly [width: number, distance: number];
const PROFILE_START: ProfilePoint = [PROFILE_WIDTH, 0];
const PROFILE: readonly (readonly [ProfilePoint, ProfilePoint, ProfilePoint])[] = [
  [
    [84.8, 15],
    [70, 30],
    [54, 30],
  ],
  [
    [36, 30],
    [24, 34.5],
    [19, 38],
  ],
  [
    [11, 43.5],
    [2, 54],
    [0, 64],
  ],
];
const BEND = 30;
const HANDLE_CENTER: ProfilePoint = [49.6, 80.5];
const HANDLE_RADIUS = 34.3;
export const HANDLE_STROKE = 4;

const MAX_SEAT_VIEW = 6 * SEAT_PITCH + SEAT / 2;

export function seatsHeight(seats: number): number {
  return Math.max(0, seats) * SEAT_PITCH;
}

export function seatView(seats: number): number {
  return Math.min(seatsHeight(seats), MAX_SEAT_VIEW);
}

/** Inner height of the dock pill body (excluding top/bottom curved shoulders). */
export function dockHeight(seats: number): number {
  return DOCK_PAD * 2 + seatView(seats) + SEAT;
}

/** Y offset of the dock pill top inside a stage of height `stageH`. */
export function dockTopInStage(seats: number, stageH: number): number {
  return (stageH - dockHeight(seats)) / 2;
}

/** Center Y of a given avatar seat index in stage coordinates. */
export function seatCenterY(index: number, seats: number, stageH: number): number {
  return dockTopInStage(seats, stageH) + DOCK_PAD + index * SEAT_PITCH + SEAT / 2;
}

/** Center Y of the `+` button in stage coordinates. */
export function addCenterY(seats: number, stageH: number): number {
  return dockTopInStage(seats, stageH) + DOCK_PAD + seatView(seats) + SEAT / 2;
}

/** Total native window height needed for the collapsed rail (pill + shoulders + bottom drag arc). */
export function collapsedWindowHeight(seats: number): number {
  return Math.max(216, Math.ceil(dockHeight(seats) + 96));
}

function profileFrame(seats: number, stageW: number, stageH: number) {
  const height = dockHeight(seats);
  const top = dockTopInStage(seats, stageH);
  const bottom = top + height;
  const side = stageW - DOCK_WIDTH;
  const frame = stageW - FRAME_EDGE;
  const scale = (frame - side) / PROFILE_WIDTH;
  const x = (width: number) => frame - width * scale;
  const up = (distance: number) => top + (BEND - distance) * scale;
  const down = (distance: number) => bottom - (BEND - distance) * scale;
  return { top, bottom, frame, right: stageW, scale, x, up, down };
}

/**
 * Curved right-edge dock silhouette flush against `x = stageW` with smooth
 * concave shoulders flaring into the screen border above and below.
 */
export function dockPath(seats: number, stageW: number, stageH: number): string {
  const { frame, right, x, up, down } = profileFrame(seats, stageW, stageH);
  const point = (place: (distance: number) => number, [width, distance]: ProfilePoint) =>
    `${x(width).toFixed(2)} ${place(distance).toFixed(2)}`;
  const topEnd: string[] = [];
  const bottomEnd: string[] = [];
  let from = PROFILE_START;
  for (const [first, second, end] of PROFILE) {
    bottomEnd.push(`C ${point(down, first)} ${point(down, second)} ${point(down, end)}`);
    topEnd.unshift(`C ${point(up, second)} ${point(up, first)} ${point(up, from)}`);
    from = end;
  }
  const tipTop = up(from[1]);
  const tipBottom = down(from[1]);
  return [
    `M ${right} ${(tipTop - 6).toFixed(2)}`,
    `L ${frame} ${(tipTop - 6).toFixed(2)}`,
    `L ${frame} ${tipTop.toFixed(2)}`,
    ...topEnd,
    `L ${point(down, PROFILE_START)}`,
    ...bottomEnd,
    `L ${frame} ${(tipBottom + 6).toFixed(2)}`,
    `L ${right} ${(tipBottom + 6).toFixed(2)}`,
    'Z',
  ].join(' ');
}

/** Curved bottom drag handle arc matching the OpenBot dock silhouette. */
export function dockHandlePath(seats: number, stageW: number, stageH: number): string {
  const { scale, x, down } = profileFrame(seats, stageW, stageH);
  const [width, distance] = HANDLE_CENTER;
  const radius = HANDLE_RADIUS * scale;
  const startX = x(width);
  const startY = down(distance - HANDLE_RADIUS);
  const endX = x(width - HANDLE_RADIUS);
  const endY = down(distance);
  return `M ${startX.toFixed(2)} ${startY.toFixed(2)} A ${radius.toFixed(2)} ${radius.toFixed(2)} 0 0 1 ${endX.toFixed(2)} ${endY.toFixed(2)}`;
}

/**
 * Clamp the metaball neck center inside the straight vertical band of the dock.
 */
export function neckCenterInBand(centerY: number, seats: number, stageH: number): number {
  const height = dockHeight(seats);
  const top = dockTopInStage(seats, stageH) + 26;
  const bottom = dockTopInStage(seats, stageH) + height - 26;
  if (top > bottom) return (top + bottom) / 2;
  return Math.min(bottom, Math.max(top, centerY));
}

/**
 * Smooth concave SVG metaball bridge connecting the pop-out chat panel's right
 * edge to the docked avatar rail's left edge across the `PANEL_GAP`.
 */
export function neckPath(centerY: number, stageW: number, size = 1): string {
  if (size <= 0) return '';
  const dockLeft = stageW - DOCK_WIDTH;
  const panelRight = dockLeft - PANEL_GAP;
  const middle = (panelRight + dockLeft) / 2;
  const waist = 10 * size;
  const reach = 28 * size;
  const bend = PANEL_GAP * 0.3;
  const half = (sign: 1 | -1) => {
    const edge = centerY + sign * reach;
    const narrow = centerY + sign * waist;
    const pull = centerY + sign * (waist + (reach - waist) * 0.35);
    return { edge, narrow, pull };
  };
  const t = half(-1);
  const b = half(1);
  return [
    `M ${panelRight - 6} ${t.edge.toFixed(2)}`,
    `L ${panelRight} ${t.edge.toFixed(2)}`,
    `C ${panelRight} ${t.pull.toFixed(2)} ${(middle - bend).toFixed(2)} ${t.narrow.toFixed(2)} ${middle.toFixed(2)} ${t.narrow.toFixed(2)}`,
    `C ${(middle + bend).toFixed(2)} ${t.narrow.toFixed(2)} ${dockLeft} ${t.pull.toFixed(2)} ${dockLeft} ${t.edge.toFixed(2)}`,
    `L ${dockLeft + 8} ${t.edge.toFixed(2)}`,
    `L ${dockLeft + 8} ${b.edge.toFixed(2)}`,
    `L ${dockLeft} ${b.edge.toFixed(2)}`,
    `C ${dockLeft} ${b.pull.toFixed(2)} ${(middle + bend).toFixed(2)} ${b.narrow.toFixed(2)} ${middle.toFixed(2)} ${b.narrow.toFixed(2)}`,
    `C ${(middle - bend).toFixed(2)} ${b.narrow.toFixed(2)} ${panelRight} ${b.pull.toFixed(2)} ${panelRight} ${b.edge.toFixed(2)}`,
    `L ${panelRight - 6} ${b.edge.toFixed(2)}`,
    'Z',
  ].join(' ');
}
