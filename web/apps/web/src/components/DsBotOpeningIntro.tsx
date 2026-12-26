import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ResearchBot } from '@cbct/shared';
import { api } from '../api/client';
import {
  LabBotAvatar,
  resolveBotHexColor,
} from './research/researchbot/leibox/LabLeiBoxKit';
import '../styles/dsbot-opening.css';

type PropKind = 'doc' | 'chart' | 'mag' | 'check' | 'spark' | 'pen';

interface TeamMember {
  id: string;
  name: string;
  role: string;
  shape: string;
  color: string;
  avatarImage?: string;
  isMain?: boolean;
  presenceStatus?: 'online' | 'focus' | 'dnd';
  propKind: PropKind;
}

const DEFAULT_CENTER_BOT: TeamMember = {
  id: 'butler',
  name: '灵枢',
  role: '个人全域助理',
  shape: 'kitty',
  color: 'aurora',
  isMain: true,
  presenceStatus: 'online',
  propKind: 'spark',
};

const DEFAULT_TEAM_BOTS: ReadonlyArray<TeamMember> = [
  { id: 'chief', name: 'Chief', role: '总管统筹', shape: 'whale', color: 'deepseek', isMain: true, propKind: 'spark' },
  { id: 'scout', name: 'Scout', role: '文献侦察', shape: 'owl', color: 'cyan', propKind: 'mag' },
  { id: 'architect', name: 'Architect', role: '方案架构', shape: 'star', color: 'violet', propKind: 'chart' },
  { id: 'engineer', name: 'Engineer', role: '代码工程', shape: 'octopus', color: 'green', propKind: 'doc' },
  { id: 'runner', name: 'Runner', role: '算力管家', shape: 'sprout', color: 'magenta', propKind: 'check' },
  { id: 'critic', name: 'Critic', role: '对抗审稿', shape: 'bear', color: 'orange', propKind: 'check' },
  { id: 'writer', name: 'Writer', role: '论文执笔', shape: 'acorn', color: 'blue', propKind: 'pen' },
];

const PROP_CYCLE: ReadonlyArray<PropKind> = ['spark', 'mag', 'chart', 'doc', 'check', 'check', 'pen'];

function inferPropKind(bot: Partial<ResearchBot>, index: number): PropKind {
  const key = `${bot.id ?? ''} ${bot.name ?? ''} ${bot.role ?? ''}`.toLowerCase();
  if (key.includes('scout') || key.includes('文献') || key.includes('检索')) return 'mag';
  if (key.includes('architect') || key.includes('架构') || key.includes('方案')) return 'chart';
  if (key.includes('engineer') || key.includes('工程') || key.includes('代码')) return 'doc';
  if (key.includes('writer') || key.includes('执笔') || key.includes('论文') || key.includes('写作')) return 'pen';
  if (key.includes('runner') || key.includes('算力') || key.includes('critic') || key.includes('审稿')) return 'check';
  if (key.includes('chief') || key.includes('总管') || key.includes('灵枢')) return 'spark';
  return PROP_CYCLE[index % PROP_CYCLE.length] ?? 'spark';
}

function buildTeamRoster(liveBots: ResearchBot[] | null): {
  center: TeamMember;
  orbit: TeamMember[];
} {
  if (!liveBots || liveBots.length === 0) {
    return {
      center: DEFAULT_CENTER_BOT,
      orbit: [...DEFAULT_TEAM_BOTS],
    };
  }

  const visible = liveBots.filter((b) => !b.hidden);
  const butler = visible.find((b) => b.id === 'butler' || b.name === '灵枢');
  const center: TeamMember = butler
    ? {
        id: butler.id,
        name: butler.name || '灵枢',
        role: butler.role || '个人全域助理',
        shape: butler.shape || 'kitty',
        color: butler.color || 'aurora',
        avatarImage: butler.avatarImage || undefined,
        isMain: true,
        presenceStatus: butler.presenceStatus,
        propKind: 'spark',
      }
    : DEFAULT_CENTER_BOT;

  const others = visible.filter((b) => b.id !== center.id);
  const picked: TeamMember[] = [];
  const usedIds = new Set<string>([center.id.toLowerCase()]);

  for (let i = 0; i < others.length && picked.length < 7; i += 1) {
    const b = others[i]!;
    const key = b.id.toLowerCase();
    if (usedIds.has(key)) continue;
    usedIds.add(key);
    picked.push({
      id: b.id,
      name: b.name || b.id,
      role: b.role || '',
      shape: b.shape || 'gumdrop',
      color: b.color || 'blue',
      avatarImage: b.avatarImage || undefined,
      isMain: Boolean(b.isMain),
      presenceStatus: b.presenceStatus,
      propKind: inferPropKind(b, picked.length),
    });
  }

  for (const fallback of DEFAULT_TEAM_BOTS) {
    if (picked.length >= 7) break;
    if (usedIds.has(fallback.id.toLowerCase())) continue;
    if (picked.some((p) => p.name.toLowerCase() === fallback.name.toLowerCase())) continue;
    usedIds.add(fallback.id.toLowerCase());
    picked.push(fallback);
  }

  return { center, orbit: picked };
}

function TeamAvatar({
  member,
  size,
  working,
}: {
  member: TeamMember;
  size: number;
  working: boolean;
}) {
  if (member.avatarImage) {
    return (
      <img
        src={member.avatarImage}
        alt={member.name}
        width={size}
        height={size}
        className="rx-dsintro-avatar-img"
        draggable={false}
      />
    );
  }
  return (
    <LabBotAvatar
      shape={member.shape}
      color={member.color}
      size={size}
      state={working ? 'work' : 'idle'}
      presenceStatus={member.presenceStatus}
      isMain={Boolean(member.isMain)}
      paused={false}
    />
  );
}

function MicroProp({ kind }: { kind: PropKind }) {
  switch (kind) {
    case 'doc':
      return (
        <svg viewBox="0 0 28 28" width="20" height="20" aria-hidden="true">
          <rect x="4" y="3" width="20" height="22" rx="5" fill="currentColor" opacity="0.14" />
          <rect x="4" y="3" width="20" height="22" rx="5" fill="none" stroke="currentColor" strokeWidth="1.6" />
          <line x1="9" y1="10" x2="19" y2="10" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" className="rx-dsintro-write" />
          <line x1="9" y1="15" x2="17" y2="15" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" className="rx-dsintro-write" style={{ animationDelay: '120ms' }} />
          <line x1="9" y1="20" x2="14" y2="20" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" className="rx-dsintro-write" style={{ animationDelay: '220ms' }} />
        </svg>
      );
    case 'chart':
      return (
        <svg viewBox="0 0 28 28" width="20" height="20" aria-hidden="true">
          <rect x="3" y="4" width="22" height="20" rx="5" fill="currentColor" opacity="0.12" />
          <rect x="7" y="15" width="3.2" height="6" rx="1.4" fill="currentColor" className="rx-dsintro-bar" />
          <rect x="12.4" y="10" width="3.2" height="11" rx="1.4" fill="currentColor" className="rx-dsintro-bar" style={{ animationDelay: '90ms' }} />
          <rect x="17.8" y="7" width="3.2" height="14" rx="1.4" fill="currentColor" className="rx-dsintro-bar" style={{ animationDelay: '180ms' }} />
        </svg>
      );
    case 'mag':
      return (
        <svg viewBox="0 0 28 28" width="20" height="20" aria-hidden="true" className="rx-dsintro-mag">
          <circle cx="12.5" cy="12.5" r="6.5" fill="currentColor" opacity="0.14" stroke="currentColor" strokeWidth="2" />
          <line x1="17.4" y1="17.4" x2="23" y2="23" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
        </svg>
      );
    case 'check':
      return (
        <svg viewBox="0 0 28 28" width="20" height="20" aria-hidden="true">
          <circle cx="14" cy="14" r="10" fill="currentColor" opacity="0.16" />
          <path d="M9.2 14.5l3.2 3.2 6.6-7.2" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" className="rx-dsintro-tick" />
        </svg>
      );
    case 'pen':
      return (
        <svg viewBox="0 0 28 28" width="20" height="20" aria-hidden="true">
          <path d="M6 21l2-6L18.5 4.5a2.1 2.1 0 0 1 3 3L11 18z" fill="currentColor" opacity="0.18" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" />
          <line x1="15.5" y1="7.5" x2="19.5" y2="11.5" stroke="currentColor" strokeWidth="1.6" />
        </svg>
      );
    default:
      return (
        <svg viewBox="0 0 28 28" width="20" height="20" aria-hidden="true">
          <path d="M14 4l2.4 7.6L24 14l-7.6 2.4L14 24l-2.4-7.6L4 14l7.6-2.4z" fill="currentColor" />
        </svg>
      );
  }
}

export function DsBotOpeningIntro({
  open,
  onEnterLibrary,
  onDone,
}: {
  open: boolean;
  onEnterLibrary?: () => void;
  onDone: () => void;
}) {
  const [phase, setPhase] = useState<'enter' | 'work' | 'reveal' | 'done'>('enter');
  const [liveBots, setLiveBots] = useState<ResearchBot[] | null>(null);
  const finishedRef = useRef(false);
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;
  const onEnterLibraryRef = useRef(onEnterLibrary);
  onEnterLibraryRef.current = onEnterLibrary;

  // 在启动自检期间即预先拉取当前 ReadX Bot 团队（含自定义头像、形状、配色与名称）
  useEffect(() => {
    let active = true;
    const loadRoster = () => {
      void api
        .researchbotState()
        .then((snap) => {
          if (!active || !snap?.bots?.length) return;
          setLiveBots(snap.bots);
        })
        .catch(() => {
          /* fallback to default ReadX Bot team */
        });
    };
    loadRoster();
    return () => {
      active = false;
    };
  }, [open]);

  const roster = useMemo(() => buildTeamRoster(liveBots), [liveBots]);

  const complete = useCallback(() => {
    if (finishedRef.current) return;
    finishedRef.current = true;
    delete document.documentElement.dataset.introRevealing;
    setPhase('done');
    onDoneRef.current();
  }, []);

  useEffect(() => {
    if (!open) {
      finishedRef.current = false;
      delete document.documentElement.dataset.introRevealing;
      setPhase('enter');
      return;
    }

    finishedRef.current = false;
    delete document.documentElement.dataset.introRevealing;
    setPhase('enter');

    const reduced =
      typeof window !== 'undefined' &&
      window.matchMedia &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    if (reduced) {
      onEnterLibraryRef.current?.();
      const t = window.setTimeout(complete, 600);
      return () => window.clearTimeout(t);
    }

    // 舒缓节奏：第一幕集结 (0–1.35s) -> 第二幕协同工作与汇流 (1.35–3.2s) -> 第三幕全白光圈过渡入书库 (3.2–4.65s)
    const tWork = window.setTimeout(() => setPhase('work'), 1350);
    const tReveal = window.setTimeout(() => {
      onEnterLibraryRef.current?.();
      document.documentElement.dataset.introRevealing = 'true';
      setPhase('reveal');
    }, 3200);
    const tEnd = window.setTimeout(complete, 4650);

    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape' || ev.key === 'Enter' || ev.key === ' ') {
        onEnterLibraryRef.current?.();
        complete();
      }
    };
    window.addEventListener('keydown', onKeyDown);

    return () => {
      window.clearTimeout(tWork);
      window.clearTimeout(tReveal);
      window.clearTimeout(tEnd);
      delete document.documentElement.dataset.introRevealing;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, complete]);

  if (!open || phase === 'done') return null;

  const orbitRadius = 158;
  const totalOrbit = Math.max(1, roster.orbit.length);
  const isWorking = phase === 'work';

  return (
    <div
      className={`rx-dsintro rx-dsintro--${phase}`}
      role="status"
      aria-live="polite"
      aria-label="ReadX Bot 团队开场动画"
      onClick={complete}
    >
      {/* 全白实底遮罩层：第一/二幕 100% 纯白不透底，第三幕通过圆形光圈由中心向外揭幕书库 */}
      <div className="rx-dsintro-backdrop" aria-hidden="true" />

      {/* 中心淡蓝极光环境光晕 */}
      <div className="rx-dsintro-glow" aria-hidden="true" />

      {/* ReadX Bot 团队轨道舞台 */}
      <div className="rx-dsintro-stage">
        <svg
          className="rx-dsintro-ring"
          viewBox="0 0 456 456"
          width="356"
          height="356"
          aria-hidden="true"
        >
          <circle
            cx="228"
            cy="228"
            r="198"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeDasharray="2 10"
            strokeLinecap="round"
          />
        </svg>

        {/* 外圈 ReadX Bot 团队成员（实时同步用户自定义形象，缺省补齐 7 人科研天团） */}
        {roster.orbit.map((member, idx) => {
          const angleDeg = -90 + (360 / totalOrbit) * idx;
          const rad = (angleDeg * Math.PI) / 180;
          const x = Math.round(Math.cos(rad) * orbitRadius);
          const y = Math.round(Math.sin(rad) * orbitRadius);
          const flyX = Math.round(Math.cos(rad) * 290);
          const flyY = Math.round(Math.sin(rad) * 290);
          const flyRot = idx % 2 === 0 ? 78 : -78;
          const hex = resolveBotHexColor(member.color);

          return (
            <div
              key={member.id}
              className="rx-dsintro-orbit-slot"
              style={
                {
                  '--ox': `${x}px`,
                  '--oy': `${y}px`,
                  '--fx': `${flyX}px`,
                  '--fy': `${flyY}px`,
                  '--frot': `${flyRot}deg`,
                  '--enter-delay': `${150 + idx * 95}ms`,
                  '--prop-delay': `${idx * 105}ms`,
                  '--bot-color': hex,
                } as React.CSSProperties
              }
            >
              <div className="rx-dsintro-bot-tile">
                <TeamAvatar member={member} size={56} working={isWorking} />
                <span className="rx-dsintro-bot-label">{member.name}</span>
              </div>
              <div className="rx-dsintro-prop" aria-hidden="true">
                <MicroProp kind={member.propKind} />
              </div>
              <div className="rx-dsintro-token" aria-hidden="true" />
            </div>
          );
        })}

        {/* 中心主位：灵枢（个人全域助理） */}
        <div className="rx-dsintro-chief">
          <div className="rx-dsintro-chief-inner">
            <TeamAvatar member={roster.center} size={96} working={isWorking} />
            <span className="rx-dsintro-chief-label">{roster.center.name}</span>
          </div>
        </div>
      </div>

      {/* 几何字标 */}
      <div className="rx-dsintro-word">
        <div className="rx-dsintro-wordmark">ReadX</div>
      </div>

      <span className="rx-dsintro-skip">点击任意处跳过</span>
    </div>
  );
}
