import { useState, type ReactNode } from 'react';
import type { ConferenceTrack } from '../../lib/conferenceDeadlines';

interface OfficialLogoSpec {
  src: string;
  bg: string;
  padding?: string;
  wide?: boolean;
}

const OFFICIAL_LOGOS: Array<[string, OfficialLogoSpec]> = [
  ['NAACL', { src: 'conference-logos/naacl.png', bg: '#ffffff', padding: '4px' }],
  ['ARR', { src: 'conference-logos/arr.png', bg: '#ffffff', padding: '4px' }],
  ['ACL', { src: 'conference-logos/acl.png', bg: '#1b5590', padding: '4px 6px', wide: true }],
  ['EMNLP', { src: 'conference-logos/emnlp.png', bg: '#ffffff', padding: '5px 6px', wide: true }],
  ['COLM', { src: 'conference-logos/colm.svg', bg: '#f8fafc', padding: '4px' }],
  ['NEURIPS', { src: 'conference-logos/neurips.svg', bg: '#ffffff', padding: '5px 6px', wide: true }],
  ['ICLR', { src: 'conference-logos/iclr.svg', bg: '#ffffff', padding: '5px 6px', wide: true }],
  ['ICML', { src: 'conference-logos/icml.svg', bg: '#ffffff', padding: '4px' }],
  ['CVPR', { src: 'conference-logos/cvpr.svg', bg: '#16213e', padding: '5px 6px', wide: true }],
  ['ICCV', { src: 'conference-logos/iccv.svg', bg: '#1e293b', padding: '5px 6px', wide: true }],
  ['AAAI', { src: 'conference-logos/aaai.png', bg: '#1d4ed8', padding: '5px' }],
  ['IJCAI', { src: 'conference-logos/ijcai.svg', bg: '#ffffff', padding: '4px' }],
  ['KDD', { src: 'conference-logos/kdd.png', bg: '#0f172a', padding: '5px 6px', wide: true }],
  ['SIGIR', { src: 'conference-logos/sigir.png', bg: '#ffffff', padding: '4px' }],
  ['WWW', { src: 'conference-logos/www.png', bg: '#ffffff', padding: '5px 6px', wide: true }],
  ['COLT', { src: 'conference-logos/colt.png', bg: '#ffffff', padding: '5px' }],
  ['UAI', { src: 'conference-logos/uai.png', bg: '#0073c0', padding: '3px' }],
  ['MICCAI', { src: 'conference-logos/miccai.png', bg: '#ffffff', padding: '4px' }],
];

function resolveOfficialLogo(acronym: string, shortName: string): OfficialLogoSpec | null {
  const hay = `${acronym} ${shortName}`.toUpperCase();
  for (const [key, spec] of OFFICIAL_LOGOS) {
    if (new RegExp(`\\b${key}\\b`).test(hay)) return spec;
  }
  return null;
}

function resolveLogoUrl(assetPath: string): string {
  if (typeof document !== 'undefined' && document.baseURI) {
    return new URL(assetPath, document.baseURI).href;
  }
  return `/${assetPath}`;
}

interface BrandStyle {
  bg: string;
  fg: string;
  accent: string;
  label: string;
  glyph: ReactNode;
}

const BRAND_BY_KEY: Record<string, BrandStyle> = {
  NAACL: {
    bg: 'linear-gradient(135deg, #1e40af 0%, #3b82f6 100%)',
    fg: '#ffffff',
    accent: '#dbeafe',
    label: 'NAACL',
    glyph: (
      <>
        <path d="M6.5 7.5h11v6.8a1 1 0 0 1-1 1H11l-3.2 2.2v-2.2H7.5a1 1 0 0 1-1-1z" stroke="currentColor" strokeWidth="1.4" fill="none" strokeLinejoin="round" />
      </>
    ),
  },
  NEURIPS: {
    bg: 'linear-gradient(135deg, #4338ca 0%, #6d28d9 100%)',
    fg: '#ffffff',
    accent: '#c4b5fd',
    label: 'NeurIPS',
    glyph: (
      <>
        <circle cx="8" cy="11" r="1.8" fill="currentColor" />
        <circle cx="16" cy="7" r="1.8" fill="currentColor" />
        <circle cx="16" cy="15" r="1.8" fill="currentColor" />
        <path d="M9.6 10.2 14.3 7.8M9.6 11.8 14.3 14.2M16 8.8v4.4" stroke="currentColor" strokeWidth="1.4" />
      </>
    ),
  },
  ICLR: {
    bg: 'linear-gradient(135deg, #9f1239 0%, #e11d48 100%)',
    fg: '#ffffff',
    accent: '#fda4af',
    label: 'ICLR',
    glyph: (
      <>
        <circle cx="10" cy="11" r="4.5" stroke="currentColor" strokeWidth="1.5" fill="none" />
        <circle cx="14.5" cy="11" r="4.5" stroke="currentColor" strokeWidth="1.5" fill="none" opacity="0.85" />
      </>
    ),
  },
  ICML: {
    bg: 'linear-gradient(135deg, #0f766e 0%, #0d9488 100%)',
    fg: '#ffffff',
    accent: '#99f6e4',
    label: 'ICML',
    glyph: (
      <>
        <path d="M6 15.5c2.2-5 4.4-7.5 6.5-7.5s3.5 3.5 5.5 7.5" stroke="currentColor" strokeWidth="1.7" fill="none" strokeLinecap="round" />
        <circle cx="12.5" cy="8" r="1.8" fill="currentColor" />
      </>
    ),
  },
  CVPR: {
    bg: 'linear-gradient(135deg, #1d4ed8 0%, #2563eb 100%)',
    fg: '#ffffff',
    accent: '#bfdbfe',
    label: 'CVPR',
    glyph: (
      <>
        <rect x="6" y="6.5" width="12" height="9" rx="2" stroke="currentColor" strokeWidth="1.5" fill="none" />
        <circle cx="12" cy="11" r="2.3" stroke="currentColor" strokeWidth="1.5" fill="none" />
      </>
    ),
  },
  ICCV: {
    bg: 'linear-gradient(135deg, #0369a1 0%, #0284c7 100%)',
    fg: '#ffffff',
    accent: '#bae6fd',
    label: 'ICCV',
    glyph: (
      <>
        <path d="M5.5 11s2.6-4.2 6.5-4.2S18.5 11 18.5 11s-2.6 4.2-6.5 4.2S5.5 11 5.5 11z" stroke="currentColor" strokeWidth="1.5" fill="none" />
        <circle cx="12" cy="11" r="1.8" fill="currentColor" />
      </>
    ),
  },
  ECCV: {
    bg: 'linear-gradient(135deg, #1e3a8a 0%, #0284c7 100%)',
    fg: '#ffffff',
    accent: '#bae6fd',
    label: 'ECCV',
    glyph: (
      <>
        <polygon points="12,5.5 18,15.5 6,15.5" stroke="currentColor" strokeWidth="1.5" fill="none" strokeLinejoin="round" />
        <circle cx="12" cy="12" r="1.4" fill="currentColor" />
      </>
    ),
  },
  ACL: {
    bg: 'linear-gradient(135deg, #b91c1c 0%, #ea580c 100%)',
    fg: '#ffffff',
    accent: '#fed7aa',
    label: 'ACL',
    glyph: (
      <>
        <path d="M6.5 7.5h4.5a1.5 1.5 0 0 1 1.5 1.5v6.5a1.5 1.5 0 0 0-1.5-1.2H6.5z" stroke="currentColor" strokeWidth="1.4" fill="none" />
        <path d="M17.5 7.5H13a1.5 1.5 0 0 0-1.5 1.5v6.5a1.5 1.5 0 0 1 1.5-1.2h4.5z" stroke="currentColor" strokeWidth="1.4" fill="none" />
      </>
    ),
  },
  EMNLP: {
    bg: 'linear-gradient(135deg, #b45309 0%, #d97706 100%)',
    fg: '#ffffff',
    accent: '#fde68a',
    label: 'EMNLP',
    glyph: (
      <>
        <path d="M6.5 12.5v-3M10 14.5v-7M13.5 13.5v-5M17 12v-2" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      </>
    ),
  },
  COLM: {
    bg: 'linear-gradient(135deg, #7e22ce 0%, #a855f7 100%)',
    fg: '#ffffff',
    accent: '#e9d5ff',
    label: 'COLM',
    glyph: (
      <>
        <polygon points="12,5.5 17,8.4 17,13.6 12,16.5 7,13.6 7,8.4" stroke="currentColor" strokeWidth="1.5" fill="none" />
        <circle cx="12" cy="11" r="1.6" fill="currentColor" />
      </>
    ),
  },
  AAAI: {
    bg: 'linear-gradient(135deg, #1f2937 0%, #b45309 100%)',
    fg: '#ffffff',
    accent: '#fcd34d',
    label: 'AAAI',
    glyph: (
      <>
        <path d="M12 6 17 15.5H7z" stroke="currentColor" strokeWidth="1.5" fill="none" strokeLinejoin="round" />
        <path d="M9.5 12.2h5" stroke="currentColor" strokeWidth="1.4" />
      </>
    ),
  },
  IJCAI: {
    bg: 'linear-gradient(135deg, #15803d 0%, #16a34a 100%)',
    fg: '#ffffff',
    accent: '#bbf7d0',
    label: 'IJCAI',
    glyph: (
      <>
        <path d="M12 5.8v10.4M6.8 11h10.4M8.4 7.4l7.2 7.2M15.6 7.4l-7.2 7.2" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      </>
    ),
  },
  KDD: {
    bg: 'linear-gradient(135deg, #0e7490 0%, #0891b2 100%)',
    fg: '#ffffff',
    accent: '#a5f3fc',
    label: 'KDD',
    glyph: (
      <>
        <rect x="8.2" y="7.2" width="7.6" height="7.6" transform="rotate(45 12 11)" stroke="currentColor" strokeWidth="1.5" fill="none" />
        <circle cx="12" cy="11" r="1.4" fill="currentColor" />
      </>
    ),
  },
  SIGIR: {
    bg: 'linear-gradient(135deg, #0369a1 0%, #0ea5e9 100%)',
    fg: '#ffffff',
    accent: '#bae6fd',
    label: 'SIGIR',
    glyph: (
      <>
        <circle cx="10.8" cy="10.2" r="3.5" stroke="currentColor" strokeWidth="1.5" fill="none" />
        <path d="m13.5 12.9 3.2 3.1" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
      </>
    ),
  },
  WWW: {
    bg: 'linear-gradient(135deg, #334155 0%, #0284c7 100%)',
    fg: '#ffffff',
    accent: '#bae6fd',
    label: 'WWW',
    glyph: (
      <>
        <circle cx="12" cy="11" r="5" stroke="currentColor" strokeWidth="1.4" fill="none" />
        <ellipse cx="12" cy="11" rx="2.2" ry="5" stroke="currentColor" strokeWidth="1.2" fill="none" />
        <path d="M7.2 11h9.6" stroke="currentColor" strokeWidth="1.2" />
      </>
    ),
  },
  COLT: {
    bg: 'linear-gradient(135deg, #5b21b6 0%, #7c3aed 100%)',
    fg: '#ffffff',
    accent: '#ddd6fe',
    label: 'COLT',
    glyph: (
      <>
        <path d="M6.5 15.5c2.2-1.2 3.8-4.5 5.5-7.5 1.8 3 3.4 4.5 5.5 4.8" stroke="currentColor" strokeWidth="1.6" fill="none" strokeLinecap="round" />
      </>
    ),
  },
  UAI: {
    bg: 'linear-gradient(135deg, #334155 0%, #475569 100%)',
    fg: '#ffffff',
    accent: '#cbd5e1',
    label: 'UAI',
    glyph: (
      <>
        <circle cx="12" cy="7" r="1.7" fill="currentColor" />
        <circle cx="8" cy="14.5" r="1.7" fill="currentColor" />
        <circle cx="16" cy="14.5" r="1.7" fill="currentColor" />
        <path d="M11 8.5 8.8 13M13 8.5l2.2 4.5" stroke="currentColor" strokeWidth="1.3" />
      </>
    ),
  },
  MICCAI: {
    bg: 'linear-gradient(135deg, #002453 0%, #0498bb 100%)',
    fg: '#ffffff',
    accent: '#bae6fd',
    label: 'MICCAI',
    glyph: (
      <>
        <path d="M6.5 15V7.5l5.5 4.8 5.5-4.8V15" stroke="currentColor" strokeWidth="1.5" fill="none" strokeLinecap="round" strokeLinejoin="round" />
      </>
    ),
  },
};

const TRACK_GRADIENTS: Record<ConferenceTrack, string> = {
  llm: 'linear-gradient(135deg, #b91c1c 0%, #ea580c 100%)',
  ml: 'linear-gradient(135deg, #4338ca 0%, #0d9488 100%)',
  ai: 'linear-gradient(135deg, #1f2937 0%, #15803d 100%)',
  cv: 'linear-gradient(135deg, #1d4ed8 0%, #0284c7 100%)',
  ir: 'linear-gradient(135deg, #0e7490 0%, #2563eb 100%)',
};

function resolveBrand(acronym: string, shortName: string, track: ConferenceTrack): BrandStyle {
  const hay = `${acronym} ${shortName}`.toUpperCase();
  for (const [key, style] of Object.entries(BRAND_BY_KEY)) {
    if (new RegExp(`\\b${key}\\b`).test(hay)) return style;
  }
  const clean = (acronym || shortName).replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 5) || 'CONF';
  return {
    bg: TRACK_GRADIENTS[track] ?? TRACK_GRADIENTS.ai,
    fg: '#ffffff',
    accent: '#e2e8f0',
    label: clean,
    glyph: (
      <>
        <rect x="6.5" y="6.5" width="11" height="9" rx="2" stroke="currentColor" strokeWidth="1.4" fill="none" />
        <path d="M9 10.5h6M9 13h4" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      </>
    ),
  };
}

export function ConferenceLogo({
  acronym,
  shortName,
  track,
  size = 44,
}: {
  acronym: string;
  shortName: string;
  track: ConferenceTrack;
  size?: number;
}) {
  const official = resolveOfficialLogo(acronym, shortName);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);

  if (official && failedSrc !== official.src) {
    const width = official.wide ? Math.round(size * 1.68) : size;
    return (
      <span
        className={`rx-dl-logo rx-dl-logo-official${official.wide ? ' wide' : ''}`}
        style={{
          width,
          height: size,
          background: official.bg,
          padding: official.padding ?? '4px',
        }}
        title={`${shortName} 官方 Logo`}
      >
        <img
          src={resolveLogoUrl(official.src)}
          alt={`${shortName} official logo`}
          className="rx-dl-logo-img"
          loading="lazy"
          decoding="async"
          onError={() => setFailedSrc(official.src)}
        />
      </span>
    );
  }

  const brand = resolveBrand(acronym, shortName, track);
  return (
    <span
      className="rx-dl-logo"
      style={{ width: size, height: size, background: brand.bg, color: brand.fg }}
      aria-hidden="true"
    >
      <svg viewBox="0 0 24 20" className="rx-dl-logo-glyph" style={{ color: brand.accent }}>
        {brand.glyph}
      </svg>
      <span className="rx-dl-logo-text">{brand.label}</span>
    </span>
  );
}
