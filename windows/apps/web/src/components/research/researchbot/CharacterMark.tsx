import { useState } from 'react';
import type { ResearchBot, DSGroup } from '@cbct/shared';
import { resolveCharacterShape } from './characters';
import { GRADIENTS, INKS } from './tokens';
import { LabBotAvatar } from './leibox/LabLeiBoxKit';

const HEX_OR_VAR_FALLBACK: Record<string, string> = Object.fromEntries(
  Object.entries(INKS).map(([k, pair]) => [k, pair[0]]),
);

/**
 * Render a standalone 180x180 inline SVG string for a Bot character (used inside StatusPicker).
 */
export function renderBotAvatarSvg(bot?: Partial<ResearchBot> | null): string {
  const finalShape = bot?.shape ?? (bot?.isMain ? 'whale' : 'gumdrop');
  const finalColor = bot?.color ?? (bot?.isMain ? 'deepseek' : 'blue');
  if (bot?.avatarImage) {
    const escapedSrc = bot.avatarImage.replace(/"/g, '&quot;');
    return `<svg viewBox="0 0 180 180" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect width="180" height="180" fill="#e6ebe3"/><image href="${escapedSrc}" x="0" y="0" width="180" height="180" preserveAspectRatio="xMidYMid slice"/></svg>`;
  }
  const char = resolveCharacterShape(finalShape);
  const stops = GRADIENTS[finalColor];
  const uid = `bot-${(bot?.id || finalShape).replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const solidHex = HEX_OR_VAR_FALLBACK[finalColor] ?? (finalColor.startsWith('#') ? finalColor : '#2563EB');
  const fill = stops ? `url(#${uid}-grad)` : solidHex;
  const gradDef = stops
    ? `<linearGradient id="${uid}-grad" gradientUnits="userSpaceOnUse" x1="18" y1="10" x2="78" y2="92">${stops.map(([o, v]) => `<stop offset="${o}" stop-color="${v}"/>`).join('')}</linearGradient>`
    : '';
  const eyes = char.eyes
    .map(
      ([cx, cy, w, h, tilt]) =>
        `<g transform="translate(${cx} ${cy}) rotate(${tilt})"><rect x="${-w / 2}" y="${-h / 2}" width="${w}" height="${h}" rx="${w / 2}"/></g>`,
    )
    .join('');
  const paints = (char.paints ?? [])
    .map(([d, c, op]) => `<path d="${d}" fill="${c}" fill-opacity="${op}"/>`)
    .join('');
  return `
<svg viewBox="0 0 180 180" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
  <defs>
    ${gradDef}
    <mask id="${uid}-mask" maskUnits="userSpaceOnUse" x="-100" y="-100" width="300" height="300">
      <rect x="-100" y="-100" width="300" height="300" fill="#fff"/>
      <g fill="#000">${eyes}</g>
    </mask>
  </defs>
  <rect width="180" height="180" fill="#e6ebe3"/>
  <g transform="translate(26 26) scale(1.28)" mask="url(#${uid}-mask)">
    <g fill-rule="evenodd">
      <path d="${char.body}" fill="${fill}"/>
      ${paints}
    </g>
  </g>
</svg>`.trim();
}

export function BotMark({
  bot,
  shape,
  color,
  image,
  size = 36,
  state = 'idle',
  main = false,
  badge = true,
  pokeable = false,
}: {
  bot?: Partial<ResearchBot> | null;
  shape?: string;
  color?: string;
  image?: string;
  size?: number;
  state?: 'idle' | 'work' | 'alert' | 'error';
  main?: boolean;
  badge?: boolean;
  pokeable?: boolean;
}) {
  const [poking, setPoking] = useState(false);

  const finalShape = shape ?? bot?.shape ?? (bot?.isMain ? 'whale' : 'gumdrop');
  const finalColor = color ?? bot?.color ?? (bot?.isMain ? 'deepseek' : 'blue');
  const finalImage = image ?? bot?.avatarImage;

  const onClickPoke = pokeable
    ? () => {
        setPoking(true);
        window.setTimeout(() => setPoking(false), 380);
      }
    : undefined;

  return (
    <span
      className="bt-mark"
      data-shape={finalShape}
      data-poking={poking ? 'true' : undefined}
      onClick={onClickPoke}
      style={{
        width: `${size}px`,
        height: `${size}px`,
        ['--bt-size' as string]: `${size}px`,
        cursor: pokeable ? 'pointer' : undefined,
      }}
    >
      {finalImage ? (
        <img className="bt-mark-img" src={finalImage} alt={bot?.name || 'Bot'} />
      ) : (
        <LabBotAvatar
          shape={finalShape}
          color={finalColor}
          size={size}
          state={state}
          presenceStatus={bot?.presenceStatus}
          isMain={Boolean(main || bot?.isMain)}
        />
      )}
      {badge && (main || bot?.isMain) ? (
        <span className="bt-badge bt-badge-main" aria-hidden="true">
          <svg viewBox="0 0 24 24">
            <path d="M12 2.4l2.9 6 6.6.9-4.8 4.6 1.2 6.5L12 17.3l-5.9 3.1 1.2-6.5L2.5 9.3l6.6-.9L12 2.4z" />
          </svg>
        </span>
      ) : null}
      {badge && state === 'work' ? <span className="bt-badge bt-badge-working" aria-hidden="true" /> : null}
      {badge && state === 'alert' ? (
        <span className="bt-badge bt-badge-alert" aria-hidden="true">
          !
        </span>
      ) : null}
    </span>
  );
}

export function RoomCluster({
  group,
  botsById,
  size = 36,
}: {
  group: DSGroup;
  botsById: Record<string, ResearchBot>;
  size?: number;
}) {
  if (group.avatarImage) {
    return (
      <span className="bt-mark" style={{ width: `${size}px`, height: `${size}px` }}>
        <img className="bt-mark-img" src={group.avatarImage} alt={group.name} />
      </span>
    );
  }
  const members = group.members.map((id) => botsById[id]).filter((b): b is ResearchBot => Boolean(b));
  const shown = members.slice(0, 3);
  const mini = Math.round(size * 0.52);
  const coords: Array<[number, number]> =
    shown.length <= 1
      ? [[Math.round((size - mini) / 2), Math.round((size - mini) / 2)]]
      : shown.length === 2
        ? [
            [0, 2],
            [size - mini, size - mini - 2],
          ]
        : [
            [Math.round((size - mini) / 2), 0],
            [0, size - mini],
            [size - mini, size - mini],
          ];
  return (
    <span className="bt-cluster" style={{ width: `${size}px`, height: `${size}px` }} aria-hidden="true">
      {shown.map((m, idx) => {
        const pt = coords[idx] ?? [0, 0];
        return (
          <span
            key={m.id}
            style={{
              left: `${pt[0]}px`,
              top: `${pt[1]}px`,
            }}
          >
            <BotMark bot={m} size={mini} badge={false} />
          </span>
        );
      })}
    </span>
  );
}
