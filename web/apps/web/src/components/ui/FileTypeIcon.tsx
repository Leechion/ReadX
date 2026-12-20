interface FileTypeIconProps {
  filename: string;
  size?: number;
  className?: string;
}

function getExt(filename: string): string {
  const base = filename.replace(/\\/g, '/').split('/').pop()?.toLowerCase() || '';
  if (base === 'dockerfile') return 'docker';
  if (base === 'makefile') return 'make';
  const dot = base.lastIndexOf('.');
  return dot >= 0 ? base.slice(dot + 1) : '';
}

/**
 * Official brand & file-type SVG icons (Go, React/TSX, TypeScript, JavaScript,
 * Python, Markdown, LaTeX, BibTeX, JSON, CSS, HTML, YAML, Shell, SQL, PDF, Images).
 */
export function FileTypeIcon({ filename, size = 16, className = '' }: FileTypeIconProps) {
  const ext = getExt(filename);
  const props = {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    className: `inline-block shrink-0 ${className}`.trim(),
    'aria-hidden': true as const,
  };

  // Official Go logo (speed lines + bold italic GO)
  if (ext === 'go') {
    return (
      <svg {...props} viewBox="0 0 28 18">
        <path d="M2.2 6.4h4.2M1 9.2h4.4M2.8 12h3.4" stroke="#00ADD8" strokeWidth="1.4" strokeLinecap="round" />
        <text
          x="7.6"
          y="13.5"
          fill="#00ADD8"
          fontFamily="'Inter Variable', 'Noto Sans SC Variable', sans-serif"
          fontWeight="800"
          fontStyle="italic"
          fontSize="11.8"
          letterSpacing="-0.5"
        >
          GO
        </text>
      </svg>
    );
  }

  // Official React atom logo (.tsx / .jsx)
  if (ext === 'tsx' || ext === 'jsx') {
    const color = ext === 'tsx' ? '#087EA4' : '#38BDF8';
    return (
      <svg {...props}>
        <circle cx="12" cy="12" r="2.1" fill={color} />
        <ellipse cx="12" cy="12" rx="9.5" ry="3.8" stroke={color} strokeWidth="1.5" />
        <ellipse cx="12" cy="12" rx="9.5" ry="3.8" stroke={color} strokeWidth="1.5" transform="rotate(60 12 12)" />
        <ellipse cx="12" cy="12" rx="9.5" ry="3.8" stroke={color} strokeWidth="1.5" transform="rotate(120 12 12)" />
      </svg>
    );
  }

  // Official TypeScript square logo
  if (ext === 'ts' || ext === 'mts' || ext === 'cts') {
    return (
      <svg {...props}>
        <rect x="2.5" y="2.5" width="19" height="19" rx="3.2" fill="#3178C6" />
        <text
          x="12.2"
          y="16.5"
          textAnchor="middle"
          fill="#FFFFFF"
          fontFamily="'Inter Variable', 'Noto Sans SC Variable', sans-serif"
          fontWeight="700"
          fontSize="10.2"
          letterSpacing="-0.4"
        >
          TS
        </text>
      </svg>
    );
  }

  // Official JavaScript square logo
  if (ext === 'js' || ext === 'mjs' || ext === 'cjs') {
    return (
      <svg {...props}>
        <rect x="2.5" y="2.5" width="19" height="19" rx="3.2" fill="#F7DF1E" />
        <text
          x="12.4"
          y="16.5"
          textAnchor="middle"
          fill="#1E293B"
          fontFamily="'Inter Variable', 'Noto Sans SC Variable', sans-serif"
          fontWeight="800"
          fontSize="10.2"
          letterSpacing="-0.4"
        >
          JS
        </text>
      </svg>
    );
  }

  // Official Python dual-snake logo
  if (ext === 'py' || ext === 'ipynb') {
    return (
      <svg {...props}>
        <path
          d="M11.9 2.6c-4.4 0-4.1 1.9-4.1 1.9v2h4.2v.6H6.1S3.2 6.8 3.2 11.3c0 4.5 2.5 4.3 2.5 4.3h1.5v-2.1s-.1-2.5 2.5-2.5h4.2s2.3 0 2.3-2.3V5.1s.4-2.5-4.3-2.5Zm-2.3 1.5a.85.85 0 1 1 0 1.7.85.85 0 0 1 0-1.7Z"
          fill="#3776AB"
        />
        <path
          d="M12.1 21.4c4.4 0 4.1-1.9 4.1-1.9v-2h-4.2v-.6h5.9s2.9.3 2.9-4.2c0-4.5-2.5-4.3-2.5-4.3h-1.5v2.1s.1 2.5-2.5 2.5h-4.2s-2.3 0-2.3 2.3v3.6s-.4 2.5 4.3 2.5Zm2.3-1.5a.85.85 0 1 1 0-1.7.85.85 0 0 1 0 1.7Z"
          fill="#FFD43B"
        />
      </svg>
    );
  }

  // Official Markdown logo (M↓ inside rounded frame)
  if (ext === 'md' || ext === 'mdx' || ext === 'markdown') {
    return (
      <svg {...props}>
        <rect x="2" y="4.5" width="20" height="15" rx="2.6" stroke="#3B82F6" strokeWidth="1.7" />
        <path d="M5.4 15.2V8.8l2.7 3.2 2.7-3.2v6.4" stroke="#3B82F6" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M16.4 8.8v6.2m0 0-2.1-2.2m2.1 2.2 2.1-2.2" stroke="#3B82F6" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }

  // Official LaTeX TeX emblem
  if (ext === 'tex' || ext === 'sty' || ext === 'cls') {
    return (
      <svg {...props}>
        <text x="1.5" y="15.2" fill="#008080" fontFamily="Georgia, 'Times New Roman', serif" fontWeight="700" fontSize="11.5">
          T
        </text>
        <text x="8.2" y="18.2" fill="#008080" fontFamily="Georgia, 'Times New Roman', serif" fontWeight="700" fontSize="11.2">
          E
        </text>
        <text x="14.6" y="15.2" fill="#008080" fontFamily="Georgia, 'Times New Roman', serif" fontWeight="700" fontSize="11.5">
          X
        </text>
      </svg>
    );
  }

  // BibTeX bibliography book icon
  if (ext === 'bib') {
    return (
      <svg {...props}>
        <path
          d="M4.5 5.2A2.2 2.2 0 0 1 6.7 3h11.8v15.6H6.7a2.2 2.2 0 0 0-2.2 2.2V5.2Z"
          stroke="#0D9488"
          strokeWidth="1.7"
          strokeLinejoin="round"
        />
        <path d="M4.5 18.6a2.2 2.2 0 0 1 2.2-2.2h11.8M8.5 7.6h6.2M8.5 11.2h4.4" stroke="#0D9488" strokeWidth="1.7" strokeLinecap="round" />
      </svg>
    );
  }

  // JSON curly braces
  if (ext === 'json' || ext === 'jsonl') {
    return (
      <svg {...props}>
        <path
          d="M8.8 4.2C6.8 4.2 6.2 5.3 6.2 6.9v2.3c0 1.3-.7 2.2-2 2.8 1.3.6 2 1.5 2 2.8v2.3c0 1.6.6 2.7 2.6 2.7M15.2 4.2c2 0 2.6 1.1 2.6 2.7v2.3c0 1.3.7 2.2 2 2.8-1.3.6-2 1.5-2 2.8v2.3c0 1.6-.6 2.7-2.6 2.7"
          stroke="#D97706"
          strokeWidth="1.9"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }

  // CSS3 / SCSS
  if (ext === 'css' || ext === 'scss' || ext === 'less') {
    return (
      <svg {...props}>
        <path d="M4 3.5h16l-1.5 14.4L12 20.5l-6.5-2.6L4 3.5Z" fill="#264DE4" />
        <path d="M8 8.2h8l-.4 3.6h-5.8l.3 2.7 1.9.6 1.9-.6.2-1.4h2l-.4 3-3.7 1.2-3.7-1.2-.5-4.3h5.7l.2-1.8H8V8.2Z" fill="#FFFFFF" />
      </svg>
    );
  }

  // HTML5
  if (ext === 'html' || ext === 'htm') {
    return (
      <svg {...props}>
        <path d="M4 3.5h16l-1.5 14.4L12 20.5l-6.5-2.6L4 3.5Z" fill="#E34F26" />
        <path d="M7.8 8h8.4l-.2 2H10l.2 2h5.5l-.6 4.7-3.1 1-3.1-1-.2-2.2h2l.1 1 1.2.4 1.2-.4.2-1.5H8.3L7.8 8Z" fill="#FFFFFF" />
      </svg>
    );
  }

  // YAML / TOML / INI
  if (ext === 'yaml' || ext === 'yml' || ext === 'toml' || ext === 'ini') {
    return (
      <svg {...props}>
        <path d="M4.5 6.5h15M4.5 12h15M4.5 17.5h15" stroke="#CB171E" strokeWidth="1.8" strokeLinecap="round" />
        <circle cx="9" cy="6.5" r="2" fill="#CB171E" />
        <circle cx="15" cy="12" r="2" fill="#CB171E" />
        <circle cx="10" cy="17.5" r="2" fill="#CB171E" />
      </svg>
    );
  }

  // Shell / PowerShell
  if (ext === 'sh' || ext === 'bash' || ext === 'zsh' || ext === 'ps1' || ext === 'bat' || ext === 'cmd') {
    return (
      <svg {...props}>
        <rect x="2.5" y="4" width="19" height="16" rx="3" stroke="#16A34A" strokeWidth="1.7" />
        <path d="m7 9.5 3.2 2.5L7 14.5M12.5 14.5h4.2" stroke="#16A34A" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }

  // SQL / DB
  if (ext === 'sql' || ext === 'db' || ext === 'sqlite') {
    return (
      <svg {...props}>
        <ellipse cx="12" cy="6.5" rx="7.5" ry="3" stroke="#EA580C" strokeWidth="1.7" />
        <path d="M4.5 6.5v11c0 1.65 3.36 3 7.5 3s7.5-1.35 7.5-3v-11M4.5 12c0 1.65 3.36 3 7.5 3s7.5-1.35 7.5-3" stroke="#EA580C" strokeWidth="1.7" />
      </svg>
    );
  }

  // PDF
  if (ext === 'pdf') {
    return (
      <svg {...props}>
        <path d="M6 2.8h8.2L19 7.6v12.6a1.4 1.4 0 0 1-1.4 1.4H6a1.4 1.4 0 0 1-1.4-1.4V4.2A1.4 1.4 0 0 1 6 2.8Z" fill="#FEE2E2" stroke="#E11D48" strokeWidth="1.5" />
        <text x="11.8" y="16.2" textAnchor="middle" fill="#E11D48" fontFamily="'Inter Variable', 'Noto Sans SC Variable', sans-serif" fontWeight="700" fontSize="6.4">
          PDF
        </text>
      </svg>
    );
  }

  // Images
  if (ext === 'png' || ext === 'jpg' || ext === 'jpeg' || ext === 'svg' || ext === 'webp' || ext === 'gif') {
    return (
      <svg {...props}>
        <rect x="3" y="4" width="18" height="16" rx="2.6" stroke="#8B5CF6" strokeWidth="1.7" />
        <circle cx="8.5" cy="9.2" r="1.5" fill="#8B5CF6" />
        <path d="m4.5 17.5 4.8-4.8 3.2 3.2 2.8-2.8 4.2 4.4" stroke="#8B5CF6" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }

  // CSV / Spreadsheet
  if (ext === 'csv' || ext === 'tsv' || ext === 'xlsx') {
    return (
      <svg {...props}>
        <rect x="3" y="4" width="18" height="16" rx="2.5" stroke="#16A34A" strokeWidth="1.7" />
        <path d="M3 9.5h18M3 14.5h18M9.5 4v16" stroke="#16A34A" strokeWidth="1.5" />
      </svg>
    );
  }

  // Generic crisp file icon
  return (
    <svg {...props}>
      <path d="M6 2.8h8.2L19 7.6v12.6a1.4 1.4 0 0 1-1.4 1.4H6a1.4 1.4 0 0 1-1.4-1.4V4.2A1.4 1.4 0 0 1 6 2.8Z" stroke="#64748B" strokeWidth="1.6" strokeLinejoin="round" />
      <path d="M14 2.8v5h5" stroke="#64748B" strokeWidth="1.6" strokeLinejoin="round" />
    </svg>
  );
}
