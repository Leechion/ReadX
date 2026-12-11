import { useEffect, useState } from 'react';
import type { SkinChoice } from '../../hooks/useTheme';

export type MascotMood = 'idle' | 'happy';

const SKIN_ASSETS = {
  naiwa: { src: '/skins/naiwa.png', label: '奶娃', aspect: 792 / 953 },
  ggbond: { src: '/skins/ggbond-2008.png', label: '猪猪侠', aspect: 996 / 1024 },
} as const;

const CHEER_MS = 2600;

function Spark({ x, y, r, delay }: { x: number; y: number; r: number; delay: string }) {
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
        <Spark x={18} y={24} r={9} delay="0s" />
        <Spark x={84} y={17} r={6} delay=".25s" />
        <Spark x={91} y={52} r={5} delay=".5s" />
      </svg>
    </span>
  );
}
