import { useEffect, useState } from 'react';
import type { SkinChoice } from '../../hooks/useTheme';

export type MascotMood = 'idle' | 'happy';

const SKIN_ASSETS = {
  naiwa: { src: '/skins/naiwa.png', label: '像素奶娃', aspect: 792 / 960 },
  ggbond: { src: '/skins/ggbond-2008.png', label: '猪猪侠', aspect: 996 / 1024 },
} as const;

const CHEER_MS = 2600;

function Spark({ x, y, r, delay, pixel }: { x: number; y: number; r: number; delay: string; pixel?: boolean }) {
  if (pixel) {
    const u = Math.max(2, Math.round(r * 0.45));
    return (
      <g className="rx-char__spark" style={{ animationDelay: delay }}>
        <rect x={x - u * 0.5} y={y - u * 1.5} width={u} height={u * 3} />
        <rect x={x - u * 1.5} y={y - u * 0.5} width={u * 3} height={u} />
      </g>
    );
  }
  const k = r * 0.36;
  return (
    <path
      className="rx-char__spark"
      style={{ animationDelay: delay }}
      d={`M${x} ${y - r} L${x + k} ${y - k} L${x + r} ${y} L${x + k} ${y + k} L${x} ${y + r} L${x - k} ${y + k} L${x - r} ${y} L${x - k} ${y - k} Z`}
    />
  );
}

export function SkinMascot({
  skin,
  size = 40,
  mood = 'idle',
  animate = true,
  cheer = 0,
  className,
}: {
  skin: SkinChoice;
  size?: number;
  mood?: MascotMood;
  animate?: boolean;
  cheer?: number;
  className?: string;
}) {
  const [cheering, setCheering] = useState(false);

  useEffect(() => {
    if (skin === 'none' || !animate) return;
    setCheering(true);
    const timer = window.setTimeout(() => setCheering(false), CHEER_MS);
    return () => window.clearTimeout(timer);
  }, [skin, cheer, animate]);

  if (skin === 'none') return null;
  const asset = SKIN_ASSETS[skin];
  const active: MascotMood = cheering ? 'happy' : mood;

  return (
    <span
      className={`rx-char${className ? ` ${className}` : ''}`}
      role="img"
      aria-label={`${asset.label}角色形象`}
      data-mood={active}
      data-animate={animate ? 'true' : 'false'}
      style={{ width: Math.round(size * asset.aspect), height: size }}
    >
      <img className="rx-char__asset" src={asset.src} alt="" draggable={false} />
      <svg className="rx-char__sparks" viewBox="0 0 100 100" aria-hidden="true">
        <Spark x={18} y={24} r={9} delay="0s" pixel={skin === 'naiwa'} />
        <Spark x={84} y={17} r={6} delay=".25s" pixel={skin === 'naiwa'} />
        <Spark x={91} y={52} r={5} delay=".5s" pixel={skin === 'naiwa'} />
      </svg>
    </span>
  );
}
