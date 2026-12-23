export type ConferenceTrack = 'llm' | 'ml' | 'ai' | 'cv' | 'ir';
export type DeadlineTrackFilter = 'all' | 'pinned' | ConferenceTrack;
export type CcfRank = 'A' | 'B' | 'C' | 'Top';
export type DeadlineConfidence = 'official' | 'projected';
export type DeadlineTimezone =
  | 'AoE'
  | 'PST'
  | 'PDT'
  | 'EST'
  | 'EDT'
  | 'CET'
  | 'CEST'
  | 'UTC+8'
  | 'JST'
  | 'UTC';

export type DeadlineMilestone = {
  label: string;
  date: string;
  timezone?: DeadlineTimezone;
};

export type ConferenceDeadline = {
  id: string;
  acronym: string;
  year: number;
  shortName: string;
  fullName: string;
  track: ConferenceTrack;
  tags: string[];
  ccfRank: CcfRank;
  confidence: DeadlineConfidence;
  primaryLabel: string;
  deadlineDate: string;
  abstractDate?: string;
  timezone: DeadlineTimezone;
  conferenceDates: string;
  location: string;
  url: string;
  cfpUrl?: string;
  submissionPortalUrl?: string;
  templateUrl?: string;
  templateLabel?: string;
  templateFilename?: string;
  templateEngine?: 'pdflatex' | 'xelatex' | 'lualatex';
  newsSummary?: string;
  formattingSpecs?: string[];
  note?: string;
  milestones?: DeadlineMilestone[];
  isCustom?: boolean;
};

export type CustomConferenceDeadline = {
  id: string;
  shortName: string;
  fullName: string;
  track: ConferenceTrack;
  ccfRank: CcfRank;
  primaryLabel: string;
  deadlineDate: string;
  abstractDate?: string;
  timezone: DeadlineTimezone;
  conferenceDates: string;
  location: string;
  url: string;
  templateUrl?: string;
  note?: string;
};

export type CountdownInfo = {
  targetMs: number;
  remainingMs: number;
  passed: boolean;
  urgent: boolean;
  soon: boolean;
  days: number;
  hours: number;
  minutes: number;
  seconds: number;
  fullClock: string;
  compactLabel: string;
};

export const TRACK_LABELS: Record<ConferenceTrack, string> = {
  llm: '大语言模型 / NLP',
  ml: '机器学习',
  ai: '人工智能综合',
  cv: '视觉与多模态',
  ir: '检索与数据挖掘',
};

export const TRACK_SHORT_LABELS: Record<ConferenceTrack, string> = {
  llm: 'LLM / NLP',
  ml: 'ML',
  ai: 'AI 综合',
  cv: 'CV / 多模态',
  ir: 'IR / DM',
};

export const CONFIDENCE_LABELS: Record<DeadlineConfidence, string> = {
  official: '官方公布',
  projected: '往年推算',
};

export const TIMEZONE_OFFSETS: Record<DeadlineTimezone, string> = {
  AoE: '-12:00',
  PST: '-08:00',
  PDT: '-07:00',
  EST: '-05:00',
  EDT: '-04:00',
  CET: '+01:00',
  CEST: '+02:00',
  'UTC+8': '+08:00',
  JST: '+09:00',
  UTC: 'Z',
};

const EXTRA_TZ_OFFSETS: Record<string, string> = {
  AOE: '-12:00',
  HST: '-10:00',
  AKST: '-09:00',
  PST: '-08:00',
  PT: '-08:00',
  PDT: '-07:00',
  MST: '-07:00',
  MDT: '-06:00',
  EST: '-05:00',
  ET: '-05:00',
  CDT: '-05:00',
  EDT: '-04:00',
  AST: '-04:00',
  BRT: '-03:00',
  UTC: 'Z',
  GMT: 'Z',
  Z: 'Z',
  BST: '+01:00',
  CET: '+01:00',
  CEST: '+02:00',
  EET: '+02:00',
  MSK: '+03:00',
  IST: '+05:30',
  ICT: '+07:00',
  'UTC+8': '+08:00',
  BJT: '+08:00',
  CST: '+08:00',
  HKT: '+08:00',
  SGT: '+08:00',
  JST: '+09:00',
  KST: '+09:00',
  AEST: '+10:00',
  AEDT: '+11:00',
  NZST: '+12:00',
  NZDT: '+13:00',
};

function resolveTimezoneIsoOffset(timezone: string = 'AoE'): string {
  const trimmed = (timezone || 'AoE').trim();
  const up = trimmed.toUpperCase();
  if (EXTRA_TZ_OFFSETS[up]) return EXTRA_TZ_OFFSETS[up]!;
  const m = /^(?:UTC|GMT)?\s*([+-])(\d{1,2})(?::?(\d{2}))?$/i.exec(trimmed);
  if (m) {
    const hh = Number(m[2]);
    const mm = Number(m[3] || '0');
    if (hh <= 14 && mm < 60) {
      return `${m[1]}${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
    }
  }
  return '-12:00';
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** 将截稿日期 + 时区解析为当天 23:59:59 的毫秒时间戳。 */
export function parseDeadlineMs(date: string, timezone: string = 'AoE'): number {
  if (!DATE_RE.test(date)) return Number.NaN;
  const offset = resolveTimezoneIsoOffset(timezone);
  return Date.parse(`${date}T23:59:59${offset}`);
}

/** 格式化为浏览器本地时区时间，便于研究者核对北京时间等当地截止时刻。 */
export function formatLocalDeadline(date: string, timezone: DeadlineTimezone = 'AoE'): string {
  const ms = parseDeadlineMs(date, timezone);
  if (!Number.isFinite(ms)) return '日期无效';
  const local = new Date(ms);
  const yyyy = local.getFullYear();
  const mm = String(local.getMonth() + 1).padStart(2, '0');
  const dd = String(local.getDate()).padStart(2, '0');
  const hh = String(local.getHours()).padStart(2, '0');
  const min = String(local.getMinutes()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${min}`;
}

export function computeCountdown(date: string, timezone: DeadlineTimezone, nowMs: number): CountdownInfo {
  const targetMs = parseDeadlineMs(date, timezone);
  if (!Number.isFinite(targetMs)) {
    return {
      targetMs: 0,
      remainingMs: 0,
      passed: true,
      urgent: false,
      soon: false,
      days: 0,
      hours: 0,
      minutes: 0,
      seconds: 0,
      fullClock: '日期待定',
      compactLabel: '日期待定',
    };
  }
  const remainingMs = targetMs - nowMs;
  if (remainingMs <= 0) {
    const elapsedDays = Math.max(0, Math.floor(Math.abs(remainingMs) / 86_400_000));
    return {
      targetMs,
      remainingMs,
      passed: true,
      urgent: false,
      soon: false,
      days: elapsedDays,
      hours: 0,
      minutes: 0,
      seconds: 0,
      fullClock: elapsedDays === 0 ? '今日已截止' : `已截稿 ${elapsedDays} 天`,
      compactLabel: '已截稿',
    };
  }
  const totalSeconds = Math.floor(remainingMs / 1000);
  const days = Math.floor(totalSeconds / 86_400);
  const hours = Math.floor((totalSeconds % 86_400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const hh = String(hours).padStart(2, '0');
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  return {
    targetMs,
    remainingMs,
    passed: false,
    urgent: days < 14,
    soon: days < 30,
    days,
    hours,
    minutes,
    seconds,
    fullClock: `${days} 天 ${hh}:${mm}:${ss}`,
    compactLabel: days >= 1 ? `${days} 天 ${hh} 时` : `${hh}:${mm}:${ss}`,
  };
}

export function normalizeCustomDeadline(item: CustomConferenceDeadline): ConferenceDeadline {
  const shortName = item.shortName.trim() || '未命名会议';
  return {
    id: item.id,
    acronym: shortName.split(/\s+/)[0] || shortName,
    year: Number(item.deadlineDate.slice(0, 4)) || new Date().getFullYear(),
    shortName,
    fullName: item.fullName.trim() || shortName,
    track: item.track,
    tags: ['自定义'],
    ccfRank: item.ccfRank,
    confidence: 'official',
    primaryLabel: item.primaryLabel.trim() || '全文截稿',
    deadlineDate: item.deadlineDate,
    abstractDate: item.abstractDate?.trim() || undefined,
    timezone: item.timezone || 'AoE',
    conferenceDates: item.conferenceDates.trim() || 'TBA',
    location: item.location.trim() || 'TBA',
    url: item.url.trim(),
    cfpUrl: item.url.trim(),
    templateUrl: item.templateUrl?.trim() || undefined,
    templateLabel: item.templateUrl?.trim() ? '自定义模板 ZIP' : undefined,
    templateFilename: `${shortName.replace(/[^a-zA-Z0-9_-]+/g, '-')}-Template.zip`,
    templateEngine: 'pdflatex',
    note: item.note?.trim() || undefined,
    isCustom: true,
  };
}

/** 排序：未截稿（收藏置顶或按最近截止）优先，已截稿按最近截止倒序。 */
export function sortDeadlines(
  items: ConferenceDeadline[],
  pinnedIds: Set<string>,
  nowMs: number,
  pinFirst = true,
): ConferenceDeadline[] {
  return [...items].sort((a, b) => {
    const ca = computeCountdown(a.deadlineDate, a.timezone, nowMs);
    const cb = computeCountdown(b.deadlineDate, b.timezone, nowMs);
    if (ca.passed !== cb.passed) return ca.passed ? 1 : -1;
    if (pinFirst && !ca.passed) {
      const pa = pinnedIds.has(a.id);
      const pb = pinnedIds.has(b.id);
      if (pa !== pb) return pa ? -1 : 1;
    }
    if (!ca.passed) return ca.targetMs - cb.targetMs;
    return cb.targetMs - ca.targetMs;
  });
}

export function deadlineTodoId(conferenceId: string): string {
  return `conf-deadline:${conferenceId}`;
}

export const BUILTIN_CONFERENCE_DEADLINES: ConferenceDeadline[] = [
  {
    id: 'naacl-2027-commit',
    acronym: 'NAACL',
    year: 2027,
    shortName: 'NAACL 2027 (Commitment)',
    fullName: 'Annual Conference of the Nations of the Americas Chapter of the ACL',
    track: 'llm',
    tags: ['LLM', 'NLP', 'ARR Commitment'],
    ccfRank: 'B',
    confidence: 'official',
    primaryLabel: 'Commitment 截稿',
    deadlineDate: '2026-12-23',
    timezone: 'AoE',
    conferenceDates: '2027 年春（预计）',
    location: 'Americas (TBA)',
    url: 'https://aclrollingreview.org/',
    cfpUrl: 'https://aclrollingreview.org/dates',
    submissionPortalUrl: 'https://openreview.net/',
    templateUrl: 'https://codeload.github.com/acl-org/acl-style-files/zip/refs/heads/master',
    templateLabel: 'acl-style-files (ACL 官方仓库)',
    templateFilename: 'NAACL-2027-ACL-Official-Template.zip',
    templateEngine: 'pdflatex',
    newsSummary: '面向 2026 年 10 月 ARR 周期已完成评审与元评审的稿件开放 Commitment；支持 8 页长文与 4 页短文，参考文献与局限性章节不计入页数限制。',
    formattingSpecs: ['双栏 8 页长文 / 4 页短文（含必填 Limitations，不计页数）', '使用官方 acl.sty 模板（review 选项启用匿名审稿行号）', '通过 OpenReview ARR 系统完成 Commitment'],
    note: 'ARR 2026 年 10 月投稿周期已截止，当前面向已完成 ARR 审稿的论文开放 Commitment 提交。',
    milestones: [
      { label: 'ARR 提交截止', date: '2026-10-12', timezone: 'AoE' },
      { label: 'NAACL Commitment 截止', date: '2026-12-23', timezone: 'AoE' },
    ],
  },
  {
    id: 'acl-2027',
    acronym: 'ACL',
    year: 2027,
    shortName: 'ACL 2027 (ARR Jan)',
    fullName: 'Annual Meeting of the Association for Computational Linguistics',
    track: 'llm',
    tags: ['LLM', 'NLP', 'ARR'],
    ccfRank: 'A',
    confidence: 'official',
    primaryLabel: 'ARR 全文截稿',
    deadlineDate: '2027-01-04',
    timezone: 'AoE',
    conferenceDates: '2027-08-17 ~ 08-22',
    location: 'Kyoto, Japan',
    url: 'https://2027.aclweb.org/',
    cfpUrl: 'https://2027.aclweb.org/calls/main_conference_papers/',
    submissionPortalUrl: 'https://aclrollingreview.org/',
    templateUrl: 'https://codeload.github.com/acl-org/acl-style-files/zip/refs/heads/master',
    templateLabel: 'acl-style-files (ACL 官方仓库)',
    templateFilename: 'ACL-2027-Official-Template.zip',
    templateEngine: 'pdflatex',
    newsSummary: 'ACL 2027 将于日本京都举办，主会论文统一经由 ARR 2027 年 1 月周期提交。本届 Theme Track 聚焦“Homogenization and knowledge collapse in LLMs”。',
    formattingSpecs: ['双栏 8 页长文 / 4 页短文 + 必填 Limitations 章节', '使用 acl_latex.tex + acl.sty 官方最新模板', '匿名期遵循 ACL 匿名政策与 ARR Checklist'],
    note: '须通过 ACL Rolling Review (ARR) 2027 年 1 月周期投稿；本届 Theme Track 聚焦 LLM 同质化与知识坍塌。',
    milestones: [
      { label: 'ARR 1 月周期截稿', date: '2027-01-04', timezone: 'AoE' },
    ],
  },
  {
    id: 'ijcai-2027',
    acronym: 'IJCAI',
    year: 2027,
    shortName: 'IJCAI 2027',
    fullName: 'International Joint Conference on Artificial Intelligence',
    track: 'ai',
    tags: ['AI', 'Reasoning', 'Agent'],
    ccfRank: 'A',
    confidence: 'official',
    primaryLabel: '全文截稿',
    abstractDate: '2027-01-04',
    deadlineDate: '2027-01-11',
    timezone: 'AoE',
    conferenceDates: '2027-08-07 ~ 08-13',
    location: 'Kyoto, Japan（含横琴卫星会场）',
    url: 'https://2027.ijcai.org/',
    cfpUrl: 'https://ijcai.org/authors_kit/',
    submissionPortalUrl: 'https://2027.ijcai.org/',
    templateUrl: 'https://ijcai.org/sites/default/files/Guidelines/FormattingGuidelines-IJCAI-27.zip',
    templateLabel: 'FormattingGuidelines-IJCAI-27.zip',
    templateFilename: 'IJCAI-2027-Official-Template.zip',
    templateEngine: 'pdflatex',
    newsSummary: 'IJCAI 2027 主会在日本京都举办（08-07 ~ 08-13），并设中国横琴卫星会场（08-15 ~ 08-17）。主赛道正文限 7 页 + 至多 2 页仅含参考文献/伦理/贡献声明。',
    formattingSpecs: ['正文 7 页双栏 + 至多 2 页参考文献/声明', '使用官方 ijcai27.sty 与 ijcai27.tex 模板', '严格双盲审稿，须隐藏作者与机构信息'],
    note: '摘要截稿早于全文 1 周；主会京都（08-07~13），横琴卫星会场（08-15~17），录用通知 2027-04-21。',
    milestones: [
      { label: '摘要截稿', date: '2027-01-04', timezone: 'AoE' },
      { label: '全文截稿', date: '2027-01-11', timezone: 'AoE' },
      { label: '录用通知', date: '2027-04-21', timezone: 'AoE' },
    ],
  },
  {
    id: 'sigir-2027',
    acronym: 'SIGIR',
    year: 2027,
    shortName: 'SIGIR 2027',
    fullName: 'ACM SIGIR Conference on Research and Development in Information Retrieval',
    track: 'ir',
    tags: ['RAG', 'IR', 'LLM Search'],
    ccfRank: 'A',
    confidence: 'official',
    primaryLabel: '全文截稿',
    abstractDate: '2027-01-14',
    deadlineDate: '2027-01-21',
    timezone: 'AoE',
    conferenceDates: '2027 年 7 月',
    location: 'TBA',
    url: 'https://sigir.org/',
    cfpUrl: 'https://sigir.org/sigir2027/',
    templateUrl: 'https://mirrors.ctan.org/macros/latex/contrib/acmart.zip',
    templateLabel: 'acmart (ACM SIGCONF 官方包)',
    templateFilename: 'SIGIR-2027-ACM-acmart.zip',
    templateEngine: 'pdflatex',
    newsSummary: 'ACM SIGIR 聚焦检索增强生成（RAG）、大模型搜索排序、推荐系统与信息获取交互。采用 ACM 统一 acmart 的 sigconf 双栏模板（审稿期需加 anonymous 选项）。',
    formattingSpecs: ['Full Paper 9 页正文 + 不限页数参考文献', '使用 \\documentclass[sigconf,anonymous,review]{acmart}', '需在摘要截稿前注册作者与标题信息'],
    note: '覆盖检索增强生成（RAG）、大模型搜索与推荐系统；需先于 2027-01-14 完成摘要注册。',
    milestones: [
      { label: '摘要截稿', date: '2027-01-14', timezone: 'AoE' },
      { label: '全文截稿', date: '2027-01-21', timezone: 'AoE' },
    ],
  },
  {
    id: 'icml-2027',
    acronym: 'ICML',
    year: 2027,
    shortName: 'ICML 2027',
    fullName: 'International Conference on Machine Learning',
    track: 'ml',
    tags: ['ML', 'Deep Learning', 'Foundation Models'],
    ccfRank: 'A',
    confidence: 'official',
    primaryLabel: '全文截稿',
    abstractDate: '2027-01-14',
    deadlineDate: '2027-01-22',
    timezone: 'AoE',
    conferenceDates: '2027-07-31 ~ 08-06',
    location: 'Rio de Janeiro, Brazil',
    url: 'https://icml.cc/',
    cfpUrl: 'https://icml.cc/Conferences/2027/CallForPapers',
    submissionPortalUrl: 'https://openreview.net/',
    templateUrl: 'https://media.icml.cc/Conferences/ICML2027/styles/icml2027.zip',
    templateLabel: 'icml2027.zip (官方最新包)',
    templateFilename: 'ICML-2027-Official-Template.zip',
    templateEngine: 'pdflatex',
    newsSummary: 'ICML 2027 将于巴西里约热内卢举行！官方要求 OpenReview 新账号务必于 2026-12-31 前创建激活，摘要 01-14、全文 01-22，并执行 GenAI 使用披露政策。',
    formattingSpecs: ['双栏 8 页正文（Impact Statement、参考文献、附录不计入 8 页）', '官方最新 icml2027.sty 与 example_paper.tex', 'OpenReview 账号注册截止 2026-12-31 AoE'],
    note: 'OpenReview 账号创建截止 2026-12-31 (AoE)；摘要 01-14，全文 01-22，首轮筛选 02-23，终审结果 05-03。',
    milestones: [
      { label: 'OpenReview 账号创建', date: '2026-12-31', timezone: 'AoE' },
      { label: '摘要截稿', date: '2027-01-14', timezone: 'AoE' },
      { label: '全文截稿', date: '2027-01-22', timezone: 'AoE' },
      { label: '首轮拒稿通知', date: '2027-02-23', timezone: 'AoE' },
      { label: '最终录用通知', date: '2027-05-03', timezone: 'AoE' },
    ],
  },
  {
    id: 'colt-2027',
    acronym: 'COLT',
    year: 2027,
    shortName: 'COLT 2027',
    fullName: 'Conference on Learning Theory',
    track: 'ml',
    tags: ['ML Theory', 'Optimization', 'Generalization'],
    ccfRank: 'A',
    confidence: 'official',
    primaryLabel: '全文截稿',
    deadlineDate: '2027-01-29',
    timezone: 'AoE',
    conferenceDates: '2027 年夏',
    location: 'TBA',
    url: 'https://learningtheory.org/',
    cfpUrl: 'https://learningtheory.org/',
    templateUrl: 'https://mirrors.ctan.org/macros/latex/contrib/jmlr.zip',
    templateLabel: 'jmlr / PMLR 官方模板包',
    templateFilename: 'COLT-2027-JMLR-Template.zip',
    templateEngine: 'pdflatex',
    newsSummary: 'COLT 为学习理论领域旗舰顶会，录用论文发表于 PMLR，沿用 jmlr / colt 宏包；建议在摘要中清晰陈述核心定理与技术贡献。',
    formattingSpecs: ['基于 jmlr.cls / jmlrutils.sty 排版（可附完整证明附录）', '双向匿名审稿，审稿版本开启 anon 选项', '定理环境与数学符号规范'],
    note: '机器学习基础理论顶级会议，关注泛化边界、优化理论与大模型机理分析。',
  },
  {
    id: 'kdd-2027-c2',
    acronym: 'KDD',
    year: 2027,
    shortName: 'KDD 2027 (Cycle 2)',
    fullName: 'ACM SIGKDD Conference on Knowledge Discovery and Data Mining',
    track: 'ir',
    tags: ['Data Mining', 'Graph', 'LLM Applied'],
    ccfRank: 'A',
    confidence: 'projected',
    primaryLabel: 'Cycle 2 截稿（预计）',
    abstractDate: '2027-01-29',
    deadlineDate: '2027-02-05',
    timezone: 'AoE',
    conferenceDates: '2027 年 8 月',
    location: 'TBA',
    url: 'https://kdd.org/',
    cfpUrl: 'https://kdd.org/',
    templateUrl: 'https://mirrors.ctan.org/macros/latex/contrib/acmart.zip',
    templateLabel: 'acmart (ACM SIGCONF 官方包)',
    templateFilename: 'KDD-2027-ACM-acmart.zip',
    templateEngine: 'pdflatex',
    newsSummary: 'KDD 采取双周期评审（8 月与 2 月），区分 Research Track 与 Applied Data Science Track；使用 ACM acmart 双栏 sigconf 格式并要求双盲匿名。',
    formattingSpecs: ['最多 9 页正文（含 Method/Experiments）+ 附录与参考文献', '使用 \\documentclass[sigconf,anonymous,review]{acmart}', '建议附带开源代码或复现核查清单'],
    note: 'Cycle 1 已于 2026-07 截止；Cycle 2 预计 2027 年 2 月初截稿（含重投/Track 政策，具体以 SIGKDD 官网公布为准）。',
  },
  {
    id: 'miccai-2027',
    acronym: 'MICCAI',
    year: 2027,
    shortName: 'MICCAI 2027',
    fullName: 'International Conference on Medical Image Computing and Computer Assisted Intervention',
    track: 'cv',
    tags: ['Medical Imaging', 'CAI', 'LNCS'],
    ccfRank: 'B',
    confidence: 'official',
    primaryLabel: '全文截稿',
    abstractDate: '2027-02-11',
    deadlineDate: '2027-02-25',
    timezone: 'PST',
    conferenceDates: '2027-09-27 ~ 10-01',
    location: 'Auckland, New Zealand',
    url: 'https://conferences.miccai.org/2027/',
    cfpUrl: 'https://conferences.miccai.org/2027/en/PAPER-SUBMISSION-GUIDELINES.html',
    submissionPortalUrl: 'https://cmt3.research.microsoft.com/',
    templateUrl: 'https://conferences.miccai.org/2027/files/downloads/MICCAI2027_Submission_Template_LaTex.zip',
    templateLabel: 'MICCAI2027_LaTex.zip (官方 Springer LNCS)',
    templateFilename: 'MICCAI-2027-Official-Template.zip',
    templateEngine: 'pdflatex',
    newsSummary: '第 30 届 MICCAI（2027）将于新西兰奥克兰举办，聚焦医学图像计算与计算机辅助干预；官网已正式公布意向注册（2027-02-11 23:59 PST）与全文截稿（2027-02-25 23:59 PST）时间线。',
    formattingSpecs: ['Springer LNCS 单栏模板，正文最多 8 页 + 最多 2 页参考文献', '严禁包含无法核验的参考文献或隐藏文本（违规将直接 Desk Reject）', '须完成 CMT 与 TPMS 账号关联及审稿人申报'],
    note: '医学影像与手术导航顶级会议，30 周年届次；意向注册 2027-02-11 (PST)，全文与补充材料 2027-02-25 (PST)。',
    milestones: [
      { label: '意向注册', date: '2027-02-11', timezone: 'PST' },
      { label: '全文截稿', date: '2027-02-25', timezone: 'PST' },
      { label: '录用通知', date: '2027-06-11', timezone: 'PST' },
    ],
  },
  {
    id: 'uai-2027',
    acronym: 'UAI',
    year: 2027,
    shortName: 'UAI 2027',
    fullName: 'Conference on Uncertainty in Artificial Intelligence',
    track: 'ai',
    tags: ['Probabilistic ML', 'Causality', 'Alignment'],
    ccfRank: 'B',
    confidence: 'projected',
    primaryLabel: '全文截稿（预计）',
    deadlineDate: '2027-02-25',
    timezone: 'AoE',
    conferenceDates: '2027 年 7-8 月',
    location: 'TBA',
    url: 'https://www.auai.org/',
    cfpUrl: 'https://www.auai.org/uai2026/submission_instructions',
    templateUrl: 'https://www.auai.org/uai2026/public/formatting/uai2026-template.zip',
    templateLabel: 'uai2026-template.zip (官方风格包)',
    templateFilename: 'UAI-Official-Template.zip',
    templateEngine: 'pdflatex',
    newsSummary: 'UAI 重点关注概率图模型、因果推断、贝叶斯学习与不确定性量化；使用专属双栏 uai2026.cls（2027 新包发布前可先用官方 2026 包起草）。',
    formattingSpecs: ['双栏 8 页正文 + 参考文献与附录不限页数', '使用官方 uai2026.cls 双栏模板', '需声明 LLM 辅助与可复现性细节'],
    note: '概率推理、因果学习与不确定性建模主流国际会议，按往年周期预计 2 月下旬截稿。',
  },
  {
    id: 'iccv-2027',
    acronym: 'ICCV',
    year: 2027,
    shortName: 'ICCV 2027',
    fullName: 'IEEE/CVF International Conference on Computer Vision',
    track: 'cv',
    tags: ['Vision', 'VLM', 'Multimodal'],
    ccfRank: 'A',
    confidence: 'official',
    primaryLabel: '全文截稿',
    deadlineDate: '2027-03-05',
    timezone: 'AoE',
    conferenceDates: '2027 年秋',
    location: 'TBA',
    url: 'https://iccv.thecvf.com/',
    cfpUrl: 'https://github.com/cvpr-org/author-kit',
    templateUrl: 'https://codeload.github.com/cvpr-org/author-kit/zip/refs/heads/main',
    templateLabel: 'cvpr-org/author-kit (IEEE/CVF 官方仓库)',
    templateFilename: 'ICCV-2027-CVF-AuthorKit.zip',
    templateEngine: 'pdflatex',
    newsSummary: 'IEEE/CVF 视觉双年顶会，与 CVPR 共用官方 cvpr-org/author-kit 模板体系；审稿阶段启用 Paper ID 匿名水印，严禁正文超页。',
    formattingSpecs: ['双栏 8 页正文（含图/表/算法）+ 不限页参考文献', '使用 main.tex + 官方 author-kit 审稿宏包', '匿名阶段须填写正确 Paper ID 占位符'],
    note: '两年一届计算机视觉顶会，覆盖多模态大模型、视频理解与 3D 视觉。',
  },
  {
    id: 'colm-2027',
    acronym: 'COLM',
    year: 2027,
    shortName: 'COLM 2027',
    fullName: 'Conference on Language Modeling',
    track: 'llm',
    tags: ['LLM', 'Pretraining', 'Post-training'],
    ccfRank: 'Top',
    confidence: 'projected',
    primaryLabel: '全文截稿（预计）',
    deadlineDate: '2027-03-31',
    timezone: 'AoE',
    conferenceDates: '2027 年 10 月（预计）',
    location: 'TBA',
    url: 'https://colmweb.org/',
    cfpUrl: 'https://colmweb.org/',
    submissionPortalUrl: 'https://openreview.net/',
    templateUrl: 'https://codeload.github.com/COLM-org/Template/zip/refs/heads/master',
    templateLabel: 'COLM-org/Template (官方 GitHub)',
    templateFilename: 'COLM-Official-Template.zip',
    templateEngine: 'pdflatex',
    newsSummary: '专为大模型时代设立的国际顶会，涵盖预训练、对齐、推理扩展、评测与系统效率；采用单栏格式（风格近似 ICLR），注重清晰阐述实验与机理。',
    formattingSpecs: ['单栏 9 页正文（不含 Ethics、Reproducibility、References 与附录）', '使用 COLM-org/Template 官方 GitHub 仓库', '建议文末附 Ethics 与 Reproducibility 声明'],
    note: '专注语言模型科学与工程的旗舰专会，按往年规律预计 3 月底截稿（待 colmweb.org 确认）。',
  },
  {
    id: 'neurips-2027',
    acronym: 'NeurIPS',
    year: 2027,
    shortName: 'NeurIPS 2027',
    fullName: 'Conference on Neural Information Processing Systems',
    track: 'ml',
    tags: ['ML', 'LLM', 'AI'],
    ccfRank: 'A',
    confidence: 'projected',
    primaryLabel: '全文截稿（预计）',
    abstractDate: '2027-05-14',
    deadlineDate: '2027-05-21',
    timezone: 'AoE',
    conferenceDates: '2027 年 12 月（预计）',
    location: 'Europe (TBA)',
    url: 'https://neurips.cc/',
    cfpUrl: 'https://neurips.cc/Conferences/2026/CallForPapers',
    submissionPortalUrl: 'https://openreview.net/',
    templateUrl: 'https://media.neurips.cc/Conferences/NeurIPS2026/Formatting_Instructions_For_NeurIPS_2026.zip',
    templateLabel: 'NeurIPS_2026.zip (官方最新 Style Kit)',
    templateFilename: 'NeurIPS-Official-Template.zip',
    templateEngine: 'pdflatex',
    newsSummary: 'NeurIPS 2027 已宣布将移师欧洲举办，摘要与全文截稿预计于 5 月中下旬接连进行；论文须包含强制性的 NeurIPS Paper Checklist，并使用单栏格式。',
    formattingSpecs: ['单栏 9 页正文 + Mandatory Paper Checklist + References/Appendix', '内置 neurips_2026.sty（2027 版未出前可直接起草，后续仅需改包名）', '双盲提交禁止包含个人致谢或非匿名仓库链接'],
    note: '摘要预计 2027-05-14 (AoE)、全文预计 2027-05-21 (AoE)；2027 主会将移师欧洲举办，请留意官方 CFP。',
    milestones: [
      { label: '摘要截稿（预计）', date: '2027-05-14', timezone: 'AoE' },
      { label: '全文截稿（预计）', date: '2027-05-21', timezone: 'AoE' },
    ],
  },
  {
    id: 'emnlp-2027',
    acronym: 'EMNLP',
    year: 2027,
    shortName: 'EMNLP 2027 (ARR May)',
    fullName: 'Conference on Empirical Methods in Natural Language Processing',
    track: 'llm',
    tags: ['LLM', 'NLP', 'ARR'],
    ccfRank: 'B',
    confidence: 'projected',
    primaryLabel: 'ARR 全文截稿（预计）',
    deadlineDate: '2027-05-28',
    timezone: 'AoE',
    conferenceDates: '2027 年 11 月（预计）',
    location: 'TBA',
    url: 'https://aclrollingreview.org/',
    cfpUrl: 'https://aclrollingreview.org/',
    submissionPortalUrl: 'https://openreview.net/',
    templateUrl: 'https://codeload.github.com/acl-org/acl-style-files/zip/refs/heads/master',
    templateLabel: 'acl-style-files (ACL/EMNLP 官方仓库)',
    templateFilename: 'EMNLP-2027-ACL-Official-Template.zip',
    templateEngine: 'pdflatex',
    newsSummary: 'EMNLP 聚焦大模型实证评估、推理与多语言 NLP 应用，延续 ARR 统一投稿与双栏 *ACL 风格模板，要求填写强制性的 Limitations 章节。',
    formattingSpecs: ['双栏 8 页长文 / 4 页短文 + Limitations（不占正文页数）', '官方 acl.sty 支持切换 emnlp/acl 编译选项', 'ARR 评审分可跨期复用'],
    note: '通常关联 ARR 5 月下旬投稿周期（预计 5 月 25–28 日 AoE），最终日期以 ARR 与 EMNLP 官网为准。',
  },
  {
    id: 'iclr-2028',
    acronym: 'ICLR',
    year: 2028,
    shortName: 'ICLR 2028',
    fullName: 'International Conference on Learning Representations',
    track: 'ml',
    tags: ['ML', 'Deep Learning', 'LLM'],
    ccfRank: 'Top',
    confidence: 'projected',
    primaryLabel: '全文截稿（预计）',
    abstractDate: '2027-09-17',
    deadlineDate: '2027-09-24',
    timezone: 'AoE',
    conferenceDates: '2028 年春（预计）',
    location: 'TBA',
    url: 'https://iclr.cc/',
    cfpUrl: 'https://iclr.cc/',
    submissionPortalUrl: 'https://openreview.net/',
    templateUrl: 'https://codeload.github.com/ICLR/Master-Template/zip/refs/heads/master',
    templateLabel: 'ICLR/Master-Template (官方仓库)',
    templateFilename: 'ICLR-Official-Master-Template.zip',
    templateEngine: 'pdflatex',
    newsSummary: 'ICLR 采用 OpenReview 全公开讨论评审制度（含 Rebuttal 实时修改 PDF 机制），正文采用单栏风格，适合提前半年打磨新工作。',
    formattingSpecs: ['单栏 9–10 页正文（以当届 Author Guide 为准）', '官方 Master-Template 含完整 iclr_conference.sty 与样稿', 'OpenReview 公开审稿与作者 Rebuttal 互动'],
    note: 'ICLR 2027 已于 2026-09 截稿；下一届 ICLR 2028 按惯例预计于 2027 年 9 月中下旬开放提交。',
  },
  {
    id: 'cvpr-2027',
    acronym: 'CVPR',
    year: 2027,
    shortName: 'CVPR 2027',
    fullName: 'IEEE/CVF Conference on Computer Vision and Pattern Recognition',
    track: 'cv',
    tags: ['Vision', 'Multimodal', 'Rebuttal'],
    ccfRank: 'A',
    confidence: 'official',
    primaryLabel: '全文截稿',
    deadlineDate: '2026-11-16',
    timezone: 'AoE',
    conferenceDates: '2027-06-20 ~ 06-24',
    location: 'Seattle, WA, USA',
    url: 'https://cvpr.thecvf.com/',
    cfpUrl: 'https://cvpr.thecvf.com/',
    submissionPortalUrl: 'https://openreview.net/',
    templateUrl: 'https://codeload.github.com/cvpr-org/author-kit/zip/refs/heads/main',
    templateLabel: 'cvpr-org/author-kit (官方仓库)',
    templateFilename: 'CVPR-2027-Official-AuthorKit.zip',
    templateEngine: 'pdflatex',
    newsSummary: 'CVPR 2027 全文与补充材料刚截稿，将于 2027-06-20 在美国西雅图举行！已投稿作者请重点关注 2027-01-25 ~ 02-01 的 Rebuttal 窗口。',
    formattingSpecs: ['双栏 8 页正文 + 不限页参考文献', 'Camera-ready 须关闭 review 选项并取消匿名', '官方 cvpr-org/author-kit 持续维护'],
    note: '全文已于 2026-11-16 (AoE) 截稿；Rebuttal 阶段 2027-01-25 ~ 02-01，最终通知 2027-02-25。',
    milestones: [
      { label: '全文截稿', date: '2026-11-16', timezone: 'AoE' },
      { label: '补充材料截稿', date: '2026-11-23', timezone: 'AoE' },
      { label: '终审通知', date: '2027-02-25', timezone: 'AoE' },
    ],
  },
  {
    id: 'www-2027',
    acronym: 'WWW',
    year: 2027,
    shortName: 'TheWebConf (WWW) 2027',
    fullName: 'ACM Web Conference',
    track: 'ir',
    tags: ['Web', 'LLM Agents', 'Graph'],
    ccfRank: 'A',
    confidence: 'official',
    primaryLabel: 'Short 全文截稿',
    deadlineDate: '2026-11-16',
    timezone: 'AoE',
    conferenceDates: '2027 年春',
    location: 'TBA',
    url: 'https://thewebconf.org/',
    cfpUrl: 'https://thewebconf.org/',
    templateUrl: 'https://mirrors.ctan.org/macros/latex/contrib/acmart.zip',
    templateLabel: 'acmart (ACM SIGCONF 官方包)',
    templateFilename: 'WWW-2027-ACM-acmart.zip',
    templateEngine: 'pdflatex',
    newsSummary: 'TheWebConf 覆盖 Web Agents、图神经网络、社交计算与搜索推荐，采用 ACM acmart sigconf 双栏模板，严格执行双盲审稿与代码开源建议。',
    formattingSpecs: ['Research Track 8 页 + 最多 4 页参考/伦理/附录（按当届 Track 政策）', '使用 \\documentclass[sigconf,anonymous,review]{acmart}'],
    note: 'Long Paper 已于 2026-10-25 截稿，Short Paper 已于 2026-11-16 (AoE) 截稿。',
  },
  {
    id: 'iclr-2027',
    acronym: 'ICLR',
    year: 2027,
    shortName: 'ICLR 2027',
    fullName: 'International Conference on Learning Representations',
    track: 'ml',
    tags: ['ML', 'LLM', 'Representation'],
    ccfRank: 'Top',
    confidence: 'official',
    primaryLabel: '全文截稿',
    abstractDate: '2026-09-18',
    deadlineDate: '2026-09-25',
    timezone: 'AoE',
    conferenceDates: '2027-04-26 ~ 04-28',
    location: 'TBA',
    url: 'https://iclr.cc/',
    cfpUrl: 'https://iclr.cc/Conferences/2027',
    submissionPortalUrl: 'https://openreview.net/',
    templateUrl: 'https://codeload.github.com/ICLR/Master-Template/zip/refs/heads/master',
    templateLabel: 'ICLR/Master-Template (官方仓库)',
    templateFilename: 'ICLR-2027-Official-Template.zip',
    templateEngine: 'pdflatex',
    newsSummary: 'ICLR 2027 主会已于 2026-09 截稿，将于 2027 年 4 月下旬召开；Camera-ready 定稿可直接导入官方 Master-Template 修改最终版本页眉。',
    formattingSpecs: ['单栏 iclr2027_conference.sty（终稿切换 \\iclrfinalcopy）', 'OpenReview 公开全部历史审稿意见'],
    note: '本轮已截稿（摘要 2026-09-18、全文 2026-09-25 AoE）；下轮可关注上方 ICLR 2028 预计窗口。',
  },
  {
    id: 'aaai-2027',
    acronym: 'AAAI',
    year: 2027,
    shortName: 'AAAI 2027',
    fullName: 'AAAI Conference on Artificial Intelligence',
    track: 'ai',
    tags: ['AI', 'LLM', 'Reasoning'],
    ccfRank: 'A',
    confidence: 'official',
    primaryLabel: '全文截稿',
    abstractDate: '2026-07-22',
    deadlineDate: '2026-07-29',
    timezone: 'AoE',
    conferenceDates: '2027-02-16 ~ 02-23',
    location: 'Montréal, Canada',
    url: 'https://aaai.org/conference/aaai/aaai-27/',
    cfpUrl: 'https://aaai.org/conference/aaai/aaai-27/',
    templateUrl: 'https://aaai.org/wp-content/uploads/2026/10/AuthorKit27.zip',
    templateLabel: 'AuthorKit27.zip (AAAI 官方包)',
    templateFilename: 'AAAI-2027-Official-AuthorKit27.zip',
    templateEngine: 'pdflatex',
    newsSummary: 'AAAI 2027 将于 2027-02 在加拿大蒙特利尔举办；注意 AAAI 官方模板严禁使用 hyperref、geometry 等破坏版式的宏包，务必严格沿用 AuthorKit27 规范。',
    formattingSpecs: ['双栏 7 页正文 + 参考文献 + Reproducibility Checklist', '官方 AuthorKit27.zip（内含 aaai2027.sty）', '禁止引入 hyperref / package 冲突扩展'],
    note: 'AAAI 2027 已于 2026-07 截稿；AAAI 2028 按往年周期预计于 2027 年 7 月下旬开放摘要与全文投稿。',
  },
];
