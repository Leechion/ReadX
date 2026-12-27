import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  mailApi,
  type MailAccount,
  type MailAccountSaveInput,
  type MailAuthMode,
  type MailMessageDetail,
  type MailMessageSummary,
  type MailProviderPreset,
  type MailSecurity,
  type MailTestResult,
} from '../../api/mail';
import { Icon } from '../ui/Icon';
import { LabBotAvatar } from '../research/researchbot/leibox/LabLeiBoxKit';
import './mail.css';

interface UniversityTemplate {
  id: string;
  label: string;
  imapHost: string;
  imapPort: number;
  imapSecurity: MailSecurity;
  smtpHost: string;
  smtpPort: number;
  smtpSecurity: MailSecurity;
  authMode: MailAuthMode;
  hint: string;
}

const UNIVERSITY_TEMPLATES: UniversityTemplate[] = [
  {
    id: 'coremail',
    label: '学校自建 / Coremail',
    imapHost: 'mail.{domain}',
    imapPort: 993,
    imapSecurity: 'tls',
    smtpHost: 'mail.{domain}',
    smtpPort: 465,
    smtpSecurity: 'tls',
    authMode: 'password',
    hint: '适用于多数国内高校自建/Coremail 邮箱（如 mail.学校域名 或 imap.学校域名）。若认证失败请在网页邮箱设置中开启「客户端授权密码」。',
  },
  {
    id: 'exmail_qq',
    label: '腾讯企业邮托管',
    imapHost: 'imap.exmail.qq.com',
    imapPort: 993,
    imapSecurity: 'tls',
    smtpHost: 'smtp.exmail.qq.com',
    smtpPort: 465,
    smtpSecurity: 'tls',
    authMode: 'password',
    hint: '适用于由腾讯企业邮/企业微信托管的高校邮箱，请在网页端设置中生成「客户端专用密码」填入。',
  },
  {
    id: 'qiye_163',
    label: '网易企业邮托管',
    imapHost: 'imaphz.qiye.163.com',
    imapPort: 993,
    imapSecurity: 'tls',
    smtpHost: 'smtphz.qiye.163.com',
    smtpPort: 465,
    smtpSecurity: 'tls',
    authMode: 'password',
    hint: '适用于网易企业邮托管的高校/院系邮箱（若节点在华北可改为 imap.qiye.163.com / smtp.qiye.163.com）。',
  },
  {
    id: 'qiye_aliyun',
    label: '阿里企业邮托管',
    imapHost: 'imap.qiye.aliyun.com',
    imapPort: 993,
    imapSecurity: 'tls',
    smtpHost: 'smtp.qiye.aliyun.com',
    smtpPort: 465,
    smtpSecurity: 'tls',
    authMode: 'password',
    hint: '适用于阿里云企业邮托管的高校或机构邮箱。',
  },
  {
    id: 'm365_edu',
    label: 'Microsoft 365 教育版',
    imapHost: 'outlook.office365.com',
    imapPort: 993,
    imapSecurity: 'tls',
    smtpHost: 'smtp.office365.com',
    smtpPort: 587,
    smtpSecurity: 'starttls',
    authMode: 'xoauth2',
    hint: '适用于托管在 Microsoft 365 / Office 365 的国内外高校邮箱；若学校支持应用密码也可切换为密码模式。',
  },
  {
    id: 'google_edu',
    label: 'Google 教育版',
    imapHost: 'imap.gmail.com',
    imapPort: 993,
    imapSecurity: 'tls',
    smtpHost: 'smtp.gmail.com',
    smtpPort: 465,
    smtpSecurity: 'tls',
    authMode: 'password',
    hint: '适用于 Google Workspace for Education 高校邮箱，需开启两步验证并生成 16 位应用专用密码。',
  },
];

const PROVIDER_SHORT_LABELS: Record<string, string> = {
  university: '学校',
  netease_163: '163',
  netease_126: '126',
  netease_yeah: 'yeah',
  netease_qiye: '网易企邮',
  gmail: 'Gmail',
  outlook: 'Outlook',
  qq: 'QQ',
  qq_exmail: '腾讯企邮',
  aliyun_qiye: '阿里企邮',
  zoho: 'Zoho',
  custom: 'IMAP',
};

function formatShortTime(iso: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  }
  const sameYear = d.getFullYear() === now.getFullYear();
  if (sameYear) {
    return `${d.getMonth() + 1}/${d.getDate()}`;
  }
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

function formatFullDate(iso: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function initialsOf(name: string, email: string): string {
  const s = (name || email || '?').trim();
  return s.slice(0, 1).toUpperCase();
}

const MAIL_DROP_TAGS = new Set([
  'script',
  'iframe',
  'object',
  'embed',
  'applet',
  'frame',
  'frameset',
  'form',
  'meta',
  'base',
  'link',
  'noscript',
  'title',
  'audio',
  'video',
  'source',
  'canvas',
  'foreignobject',
]);

function isSafeMailUrl(raw: string, allowDataImage = false): boolean {
  const val = raw.trim().replace(/[\u0000-\u0020]+/g, '');
  if (!val) return false;
  if (val.startsWith('#')) return true;
  if (allowDataImage && /^data:image\/(png|jpe?g|gif|webp|bmp|svg\+xml);/i.test(val)) return true;
  if (/^cid:/i.test(val)) return true;
  return /^(https?:|mailto:|tel:)/i.test(val);
}

function sanitizeMailNode(root: Element): void {
  const children = Array.from(root.children);
  for (const el of children) {
    const tag = el.tagName.toLowerCase();
    if (MAIL_DROP_TAGS.has(tag)) {
      el.remove();
      continue;
    }
    if (tag === 'style') {
      const css = (el.textContent ?? '')
        .replace(/@import\b[^;]*;?/gi, '')
        .replace(/expression\s*\([^)]*\)/gi, '')
        .replace(/javascript\s*:/gi, '')
        .replace(/(^|[\s,}])(html|body)(?=[\s,{:.#\[>+~])/gi, '$1.rx-mail-doc-body');
      el.textContent = css;
      continue;
    }
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      if (name.startsWith('on') || name === 'srcdoc' || name === 'formaction') {
        el.removeAttribute(attr.name);
        continue;
      }
      if (name === 'href' || name === 'xlink:href') {
        if (!isSafeMailUrl(attr.value, false)) {
          el.removeAttribute(attr.name);
        } else if (tag === 'a') {
          el.setAttribute('target', '_blank');
          el.setAttribute('rel', 'noopener noreferrer');
        }
        continue;
      }
      if (name === 'src' || name === 'poster') {
        if (!isSafeMailUrl(attr.value, true)) {
          el.removeAttribute(attr.name);
        }
        continue;
      }
      if (name === 'style') {
        const cleaned = attr.value
          .replace(/expression\s*\([^)]*\)/gi, '')
          .replace(/javascript\s*:/gi, '')
          .replace(/position\s*:\s*fixed/gi, 'position: static');
        el.setAttribute('style', cleaned);
      }
    }
    sanitizeMailNode(el);
  }
}

function MailHtmlBody({ html }: { html: string }) {
  const hostRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const shadow = host.shadowRoot ?? host.attachShadow({ mode: 'open' });
    shadow.innerHTML = '';

    const baseStyle = document.createElement('style');
    baseStyle.textContent = `
      :host {
        all: initial;
        display: block;
        width: 100%;
        background: #ffffff;
        color: #18181b;
        font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", "Microsoft YaHei UI", sans-serif;
        font-size: 14px;
        line-height: 1.65;
        word-break: break-word;
        overflow-x: auto;
        box-sizing: border-box;
      }
      .rx-mail-doc-body {
        padding: 18px 20px;
        min-height: 120px;
        box-sizing: border-box;
      }
      .rx-mail-doc-body img { max-width: 100%; height: auto; }
      .rx-mail-doc-body a { color: #2563eb; }
      .rx-mail-doc-body pre, .rx-mail-doc-body code { white-space: pre-wrap; word-break: break-word; }
      .rx-mail-doc-body blockquote {
        margin: 10px 0;
        padding-left: 12px;
        border-left: 3px solid #d4d4d8;
        color: #52525b;
      }
      .rx-mail-doc-body table { max-width: 100% !important; }
    `;
    shadow.appendChild(baseStyle);

    const parsed = new DOMParser().parseFromString(html, 'text/html');
    const wrapper = document.createElement('div');
    wrapper.className = 'rx-mail-doc-body';

    // Preserve head <style> blocks scoped to shadow DOM
    for (const styleEl of Array.from(parsed.head.querySelectorAll('style'))) {
      const clone = document.createElement('style');
      clone.textContent = styleEl.textContent ?? '';
      wrapper.appendChild(clone);
    }

    // Preserve inline styling from original <body> if present
    const bodyStyle = parsed.body.getAttribute('style');
    if (bodyStyle) {
      wrapper.setAttribute('style', bodyStyle);
    }

    for (const node of Array.from(parsed.body.childNodes)) {
      wrapper.appendChild(document.importNode(node, true));
    }

    sanitizeMailNode(wrapper);
    shadow.appendChild(wrapper);
  }, [html]);

  return <div ref={hostRef} className="rx-mail-content-shadow" />;
}

interface ComposeDraft {
  accountId: string;
  to: string;
  cc: string;
  bcc: string;
  subject: string;
  bodyText: string;
  inReplyTo?: string;
  references?: string;
}

export interface MailComposePrefill {
  nonce: number;
  subject: string;
  body: string;
  to?: string;
  cc?: string;
}

export function MailWorkspace({
  onOpenWorkbench,
  onLibraryChanged,
  onOpenLabButler,
  composePrefill,
}: {
  onOpenWorkbench?: () => void;
  onLibraryChanged?: () => void;
  onOpenLabButler?: (prefillPrompt?: string) => void;
  composePrefill?: MailComposePrefill | null;
} = {}) {
  const [presets, setPresets] = useState<MailProviderPreset[]>([]);
  const [accounts, setAccounts] = useState<MailAccount[]>([]);
  const [loadingAccounts, setLoadingAccounts] = useState(true);

  const [selectedAccountId, setSelectedAccountId] = useState<string>('all');
  const [folderRole, setFolderRole] = useState<string>('inbox');
  const [selectedRawFolder, setSelectedRawFolder] = useState<string>('');
  const [filterMode, setFilterMode] = useState<'all' | 'unread' | 'starred'>('all');
  const [searchQuery, setSearchQuery] = useState('');

  const [messages, setMessages] = useState<MailMessageSummary[]>([]);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [selectedMessageId, setSelectedMessageId] = useState<string | null>(null);
  const [messageDetail, setMessageDetail] = useState<MailMessageDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [viewMode, setViewMode] = useState<'html' | 'plain'>('html');

  const [syncingAccountId, setSyncingAccountId] = useState<string | null>(null);
  const [convertingTodo, setConvertingTodo] = useState(false);
  const [importingKey, setImportingKey] = useState<string | null>(null);
  const [triagingNow, setTriagingNow] = useState(false);
  const [toast, setToast] = useState<string>('');

  // Account Modal state
  const [accountModalOpen, setAccountModalOpen] = useState(false);
  const [editingAccount, setEditingAccount] = useState<MailAccount | null>(null);
  const [initialProviderId, setInitialProviderId] = useState<string>('university');

  // Compose Modal state
  const [composeDraft, setComposeDraft] = useState<ComposeDraft | null>(null);
  const handledPrefillNonceRef = useRef<number | null>(null);

  useEffect(() => {
    if (!composePrefill || handledPrefillNonceRef.current === composePrefill.nonce) return;
    handledPrefillNonceRef.current = composePrefill.nonce;
    setComposeDraft({
      accountId:
        (selectedAccountId !== 'all' ? selectedAccountId : '') ||
        accounts[0]?.id ||
        '',
      to: composePrefill.to ?? '',
      cc: composePrefill.cc ?? '',
      bcc: '',
      subject: composePrefill.subject,
      bodyText: composePrefill.body,
    });
  }, [composePrefill, accounts, selectedAccountId]);

  useEffect(() => {
    if (!composeDraft || composeDraft.accountId || !accounts[0]) return;
    setComposeDraft((prev) => (prev && !prev.accountId ? { ...prev, accountId: accounts[0]!.id } : prev));
  }, [accounts, composeDraft]);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(''), 3200);
    return () => window.clearTimeout(t);
  }, [toast]);

  const loadAccountsAndPresets = useCallback(async () => {
    setLoadingAccounts(true);
    try {
      const [pRes, aRes] = await Promise.all([mailApi.getPresets(), mailApi.listAccounts()]);
      setPresets(pRes.presets);
      setAccounts(aRes.accounts);
    } catch (e) {
      showToast(e instanceof Error ? e.message : '加载邮箱配置失败');
    } finally {
      setLoadingAccounts(false);
    }
  }, [showToast]);

  useEffect(() => {
    void loadAccountsAndPresets();
  }, [loadAccountsAndPresets]);

  const loadMessages = useCallback(async () => {
    setLoadingMessages(true);
    try {
      const res = await mailApi.listMessages({
        accountId: selectedAccountId === 'all' ? undefined : selectedAccountId,
        folder: selectedRawFolder || undefined,
        folderRole: selectedRawFolder ? undefined : folderRole,
        unreadOnly: filterMode === 'unread' ? true : undefined,
        starredOnly: filterMode === 'starred' ? true : undefined,
        q: searchQuery.trim() || undefined,
        limit: 100,
      });
      setMessages(res.messages);
    } catch (e) {
      showToast(e instanceof Error ? e.message : '加载邮件列表失败');
    } finally {
      setLoadingMessages(false);
    }
  }, [selectedAccountId, selectedRawFolder, folderRole, filterMode, searchQuery, showToast]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadMessages();
    }, searchQuery ? 180 : 0);
    return () => window.clearTimeout(timer);
  }, [loadMessages, searchQuery]);

  useEffect(() => {
    const onBgSynced = () => {
      void loadAccountsAndPresets();
      void loadMessages();
    };
    window.addEventListener('readx:mail-synced', onBgSynced);
    return () => window.removeEventListener('readx:mail-synced', onBgSynced);
  }, [loadAccountsAndPresets, loadMessages]);

  const handleToWorkbench = useCallback(
    async (msg: MailMessageDetail, opts?: { customTitle?: string; due?: string; priority?: string }) => {
      setConvertingTodo(true);
      try {
        const res = await mailApi.sendToWorkbench(msg.id, opts);
        window.dispatchEvent(
          new CustomEvent('readx:workbench-updated', { detail: { state: res.state, source: 'mail' } }),
        );
        setMessageDetail((prev) =>
          prev && prev.id === msg.id
            ? {
                ...prev,
                triageState: {
                  ...prev.triageState,
                  convertedToWorkbench: true,
                  convertedTodoCount: res.addedTodoCount,
                },
              }
            : prev,
        );
        setMessages((prev) =>
          prev.map((m) =>
            m.id === msg.id
              ? { ...m, triageState: { ...m.triageState, convertedToWorkbench: true } }
              : m,
          ),
        );
        showToast(
          res.addedTodoCount > 0
            ? `已转入研究工作台 ${res.addedTodoCount} 项待办${res.addedDeadline ? '（含截稿倒计时）' : ''}`
            : '该邮件待办已在研究工作台中，无需重复添加',
        );
      } catch (e) {
        showToast(e instanceof Error ? e.message : '转入研究工作台失败');
      } finally {
        setConvertingTodo(false);
      }
    },
    [showToast],
  );

  const handleImportToLibrary = useCallback(
    async (
      msg: MailMessageDetail,
      keyLabel: string,
      opts?: { attachmentIndex?: number; allPdf?: boolean; arxivIds?: string[] },
    ) => {
      setImportingKey(keyLabel);
      try {
        const res = await mailApi.importToLibrary(msg.id, opts);
        onLibraryChanged?.();
        setMessageDetail((prev) =>
          prev && prev.id === msg.id
            ? {
                ...prev,
                triageState: {
                  ...prev.triageState,
                  importedToLibrary: true,
                  importedCount: (prev.triageState?.importedCount ?? 0) + res.importedCount,
                },
              }
            : prev,
        );
        const firstTitle =
          res.imported[0]?.document?.title || res.imported[0]?.name || `${res.importedCount} 篇文献`;
        showToast(
          res.importedCount > 1
            ? `已一键导入 ${res.importedCount} 篇文献至 ReadX 文献库`
            : `已导入 ReadX 文献库：《${firstTitle}》`,
        );
      } catch (e) {
        showToast(e instanceof Error ? e.message : '导入文献库失败');
      } finally {
        setImportingKey(null);
      }
    },
    [onLibraryChanged, showToast],
  );

  const handleButlerTriageNow = useCallback(async () => {
    setTriagingNow(true);
    try {
      const res = await mailApi.triageNow();
      await Promise.all([loadAccountsAndPresets(), loadMessages()]);
      if (res.triagedAcademicCount > 0) {
        showToast(
          `灵枢已完成分拣：识别 ${res.triagedAcademicCount} 封学术邮件，新增 ${res.autoCreatedTodos} 项工作台待办`,
        );
      } else {
        showToast(
          res.newlyInserted > 0
            ? `已同步 ${res.newlyInserted} 封新邮件，暂无新的 arXiv / 审稿待办`
            : '所有邮箱已是最新状态，暂无待分拣学术邮件',
        );
      }
    } catch (e) {
      showToast(e instanceof Error ? e.message : '灵枢巡检失败');
    } finally {
      setTriagingNow(false);
    }
  }, [loadAccountsAndPresets, loadMessages, showToast]);

  const openMessage = useCallback(
    async (summary: MailMessageSummary) => {
      setSelectedMessageId(summary.id);
      setLoadingDetail(true);
      try {
        const res = await mailApi.getMessage(summary.id);
        setMessageDetail(res.message);
        setViewMode(res.message.bodyHtml ? 'html' : 'plain');
        if (!summary.isRead) {
          setMessages((prev) => prev.map((m) => (m.id === summary.id ? { ...m, isRead: true } : m)));
          setAccounts((prev) =>
            prev.map((a) =>
              a.id === summary.accountId && summary.folderRole === 'inbox'
                ? { ...a, unreadCount: Math.max(0, a.unreadCount - 1) }
                : a,
            ),
          );
          void mailApi.patchMessage(summary.id, { isRead: true, syncRemote: true }).catch(() => {});
        }
      } catch (e) {
        showToast(e instanceof Error ? e.message : '读取邮件正文失败');
      } finally {
        setLoadingDetail(false);
      }
    },
    [showToast],
  );

  const handleSync = useCallback(
    async (targetAccountId?: string) => {
      const targets =
        targetAccountId && targetAccountId !== 'all'
          ? accounts.filter((a) => a.id === targetAccountId)
          : selectedAccountId !== 'all'
            ? accounts.filter((a) => a.id === selectedAccountId)
            : accounts;
      if (targets.length === 0) {
        showToast('请先接入至少一个邮箱账号');
        return;
      }
      let totalInserted = 0;
      for (const acc of targets) {
        setSyncingAccountId(acc.id);
        try {
          const res = await mailApi.syncAccount(acc.id, {
            folder: selectedRawFolder || undefined,
            limit: 30,
          });
          totalInserted += res.inserted;
          if (res.account) {
            setAccounts((prev) => prev.map((a) => (a.id === acc.id ? res.account! : a)));
          }
        } catch (e) {
          showToast(`${acc.email} 同步失败：${e instanceof Error ? e.message : '网络异常'}`);
        }
      }
      setSyncingAccountId(null);
      await loadMessages();
      showToast(totalInserted > 0 ? `同步完成，拉取 ${totalInserted} 封新邮件` : '同步完成，已是最新邮件');
    },
    [accounts, selectedAccountId, selectedRawFolder, loadMessages, showToast],
  );

  const toggleStar = useCallback(
    async (msg: MailMessageSummary | MailMessageDetail) => {
      const next = !msg.isStarred;
      setMessages((prev) => prev.map((m) => (m.id === msg.id ? { ...m, isStarred: next } : m)));
      if (messageDetail?.id === msg.id) {
        setMessageDetail({ ...messageDetail, isStarred: next });
      }
      try {
        await mailApi.patchMessage(msg.id, { isStarred: next, syncRemote: true });
      } catch (e) {
        showToast(e instanceof Error ? e.message : '更新星标失败');
      }
    },
    [messageDetail, showToast],
  );

  const toggleRead = useCallback(
    async (msg: MailMessageDetail) => {
      const next = !msg.isRead;
      setMessages((prev) => prev.map((m) => (m.id === msg.id ? { ...m, isRead: next } : m)));
      setMessageDetail({ ...msg, isRead: next });
      if (msg.folderRole === 'inbox') {
        setAccounts((prev) =>
          prev.map((a) =>
            a.id === msg.accountId
              ? { ...a, unreadCount: Math.max(0, a.unreadCount + (next ? -1 : 1)) }
              : a,
          ),
        );
      }
      try {
        await mailApi.patchMessage(msg.id, { isRead: next, syncRemote: true });
        showToast(next ? '已标记为已读' : '已标记为未读');
      } catch (e) {
        showToast(e instanceof Error ? e.message : '更新已读状态失败');
      }
    },
    [showToast],
  );

  const handleDeleteMessage = useCallback(
    async (msg: MailMessageDetail, remote: boolean) => {
      try {
        await mailApi.deleteMessage(msg.id, remote);
        setMessages((prev) => prev.filter((m) => m.id !== msg.id));
        if (selectedMessageId === msg.id) {
          setSelectedMessageId(null);
          setMessageDetail(null);
        }
        showToast(remote ? '已从本地与邮箱服务器删除' : '已删除本地缓存邮件');
      } catch (e) {
        showToast(e instanceof Error ? e.message : '删除邮件失败');
      }
    },
    [selectedMessageId, showToast],
  );

  const openReply = useCallback(
    (msg: MailMessageDetail, mode: 'reply' | 'replyAll' | 'forward') => {
      const quoteHeader = `\n\n-------- 原始邮件 --------\n发件人：${msg.senderName} <${msg.senderEmail}>\n时间：${formatFullDate(msg.sentAt)}\n主题：${msg.subject}\n\n`;
      const plainQuote = msg.bodyText || msg.snippet || '';
      const subject =
        mode === 'forward'
          ? msg.subject.startsWith('Fwd:') || msg.subject.startsWith('转发:')
            ? msg.subject
            : `Fwd: ${msg.subject}`
          : msg.subject.startsWith('Re:') || msg.subject.startsWith('回复:')
            ? msg.subject
            : `Re: ${msg.subject}`;

      let to = '';
      let cc = '';
      if (mode === 'reply') {
        to = msg.senderEmail;
      } else if (mode === 'replyAll') {
        to = msg.senderEmail;
        const extras = [msg.toAddrs, msg.ccAddrs]
          .filter(Boolean)
          .join(', ')
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s && !s.toLowerCase().includes(msg.accountEmail.toLowerCase()));
        cc = Array.from(new Set(extras)).join(', ');
      }

      setComposeDraft({
        accountId: msg.accountId || accounts[0]?.id || '',
        to,
        cc,
        bcc: '',
        subject,
        bodyText: `${quoteHeader}${plainQuote}`,
        inReplyTo: mode === 'forward' ? undefined : msg.messageId || undefined,
        references: mode === 'forward' ? undefined : msg.messageId || undefined,
      });
    },
    [accounts],
  );

  const activeAccount = useMemo(
    () => accounts.find((a) => a.id === selectedAccountId) ?? null,
    [accounts, selectedAccountId],
  );

  const totalUnread = useMemo(
    () => accounts.reduce((sum, a) => sum + (a.unreadCount || 0), 0),
    [accounts],
  );

  const activeTitle = useMemo(() => {
    if (selectedRawFolder) return selectedRawFolder;
    const map: Record<string, string> = {
      inbox: '收件箱',
      starred: '星标邮件',
      sent: '已发送',
      drafts: '草稿箱',
      all: '全部邮件',
    };
    const base = map[folderRole] ?? '邮件';
    return activeAccount ? `${activeAccount.displayName} · ${base}` : base;
  }, [activeAccount, folderRole, selectedRawFolder]);

  const openAddAccount = (providerId = 'university') => {
    setEditingAccount(null);
    setInitialProviderId(providerId);
    setAccountModalOpen(true);
  };

  return (
    <div className="rx-mail">
      {/* Left Rail: Accounts & Folders */}
      <aside className="rx-mail-sidebar">
        <button
          type="button"
          className="rx-mail-compose-btn"
          disabled={accounts.length === 0}
          onClick={() =>
            setComposeDraft({
              accountId: activeAccount?.id ?? accounts[0]?.id ?? '',
              to: '',
              cc: '',
              bcc: '',
              subject: '',
              bodyText: '',
            })
          }
        >
          <Icon name="pen" size={15} />
          <span>写邮件</span>
        </button>

        <div className="rx-mail-butler-card">
          <div className="rx-mail-butler-head">
            <span className="rx-mail-butler-title">
              <LabBotAvatar
                shape="kitty"
                color="aurora"
                size={24}
                isMain
                state={triagingNow ? 'work' : 'idle'}
              />
              <span>个人助理 · 灵枢</span>
            </span>
            <span style={{ fontSize: 10, color: '#10b981', fontWeight: 600 }}>后台联动</span>
          </div>
          <div style={{ fontSize: 11, color: 'var(--color-ink-faint)', lineHeight: 1.45 }}>
            自动识别 arXiv 推送、审稿意见与 PDF 附件，同步至研究工作台与文献库。
          </div>
          <div className="rx-mail-butler-actions">
            <button
              type="button"
              className="rx-mail-btn"
              style={{ flex: 1, justifyContent: 'center', padding: '5px 8px', fontSize: 11.5 }}
              disabled={triagingNow || accounts.length === 0}
              onClick={() => void handleButlerTriageNow()}
            >
              <span>{triagingNow ? '分拣中…' : '一键分拣'}</span>
            </button>
            {onOpenLabButler ? (
              <button
                type="button"
                className="rx-mail-btn"
                style={{ padding: '5px 8px', fontSize: 11.5 }}
                onClick={() => onOpenLabButler()}
                title="在 ReadX Lab 打开个人全域助理「灵枢」"
              >
                <span>对话</span>
              </button>
            ) : null}
          </div>
        </div>

        <div>
          <div className="rx-mail-section-head">
            <span>邮箱账号</span>
            <button
              type="button"
              className="rx-mail-icon-btn"
              title="接入新邮箱"
              onClick={() => openAddAccount('university')}
            >
              <Icon name="plus" size={14} />
            </button>
          </div>

          <div className="rx-mail-nav-list">
            <button
              type="button"
              className={`rx-mail-nav-item ${selectedAccountId === 'all' ? 'is-active' : ''}`}
              onClick={() => {
                setSelectedAccountId('all');
                setSelectedRawFolder('');
              }}
            >
              <Icon name="mail" size={15} />
              <span className="rx-mail-nav-item__label">全部邮箱</span>
              {totalUnread > 0 ? <span className="rx-mail-badge">{totalUnread}</span> : null}
            </button>

            {accounts.map((acc) => (
              <div key={acc.id} className="rx-mail-account-row">
                <button
                  type="button"
                  className={`rx-mail-nav-item ${selectedAccountId === acc.id ? 'is-active' : ''}`}
                  onClick={() => {
                    setSelectedAccountId(acc.id);
                    setSelectedRawFolder('');
                  }}
                >
                  <span className="rx-mail-dot" style={{ background: acc.color || '#2563eb' }} />
                  <span className="rx-mail-nav-item__label">
                    {acc.displayName || acc.email}
                    <span className="rx-mail-nav-item__sub">{acc.email}</span>
                  </span>
                  <span className="rx-mail-provider-tag">
                    {PROVIDER_SHORT_LABELS[acc.provider] ?? 'IMAP'}
                  </span>
                  {acc.unreadCount > 0 ? <span className="rx-mail-badge">{acc.unreadCount}</span> : null}
                </button>
                <button
                  type="button"
                  className="rx-mail-icon-btn rx-mail-account-edit"
                  title="配置此邮箱"
                  onClick={() => {
                    setEditingAccount(acc);
                    setAccountModalOpen(true);
                  }}
                >
                  <Icon name="settings" size={13} />
                </button>
              </div>
            ))}
          </div>

          {accounts.length === 0 && (
            <button
              type="button"
              className="rx-mail-add-account"
              onClick={() => openAddAccount('university')}
            >
              <Icon name="plus" size={13} />
              <span>接入学校 / 网易 / Gmail / Outlook</span>
            </button>
          )}
        </div>

        <div>
          <div className="rx-mail-section-head">
            <span>常用文件夹</span>
          </div>
          <div className="rx-mail-nav-list">
            {[
              { id: 'inbox', label: '收件箱', icon: 'inbox' as const },
              { id: 'starred', label: '星标邮件', icon: 'star' as const },
              { id: 'sent', label: '已发送', icon: 'send' as const },
              { id: 'all', label: '全部邮件', icon: 'layers' as const },
            ].map((f) => (
              <button
                key={f.id}
                type="button"
                className={`rx-mail-nav-item ${!selectedRawFolder && folderRole === f.id ? 'is-active' : ''}`}
                onClick={() => {
                  setSelectedRawFolder('');
                  setFolderRole(f.id);
                }}
              >
                <Icon name={f.icon} size={15} />
                <span className="rx-mail-nav-item__label">{f.label}</span>
              </button>
            ))}
          </div>
        </div>

        {activeAccount && activeAccount.folders.length > 0 ? (
          <div>
            <div className="rx-mail-section-head">
              <span>服务器文件夹</span>
            </div>
            <div className="rx-mail-nav-list">
              {activeAccount.folders.slice(0, 14).map((folder) => (
                <button
                  key={folder.name}
                  type="button"
                  className={`rx-mail-nav-item ${selectedRawFolder === folder.name ? 'is-active' : ''}`}
                  onClick={() => setSelectedRawFolder(folder.name)}
                >
                  <Icon name="folder" size={14} />
                  <span className="rx-mail-nav-item__label">{folder.displayName}</span>
                </button>
              ))}
            </div>
          </div>
        ) : null}
      </aside>

      {/* Middle Pane: Message List */}
      <section className="rx-mail-list-pane" aria-label="邮件列表">
        <div className="rx-mail-list-header">
          <div className="rx-mail-list-title-row">
            <h2 className="rx-mail-list-title">{activeTitle}</h2>
            <button
              type="button"
              className="rx-mail-sync-btn"
              disabled={syncingAccountId !== null || accounts.length === 0}
              onClick={() => void handleSync()}
              title="从邮箱服务器同步最新邮件"
            >
              <Icon name="sync" size={13} className={syncingAccountId ? 'rx-mail-spin' : undefined} />
              <span>{syncingAccountId ? '同步中…' : '同步'}</span>
            </button>
          </div>

          <div className="rx-mail-search-box">
            <Icon name="search" size={14} />
            <input
              type="search"
              className="rx-mail-search-input"
              placeholder="搜索主题、发件人或正文…"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
          </div>

          <div className="rx-mail-filter-pills">
            {([
              ['all', '全部'],
              ['unread', '未读'],
              ['starred', '星标'],
            ] as const).map(([id, label]) => (
              <button
                key={id}
                type="button"
                className={`rx-mail-pill ${filterMode === id ? 'is-active' : ''}`}
                onClick={() => setFilterMode(id)}
              >
                {label}
              </button>
            ))}
            {activeAccount?.lastSyncedAt ? (
              <span style={{ marginLeft: 'auto', fontSize: 11, color: 'var(--color-ink-faint)' }}>
                {formatShortTime(activeAccount.lastSyncedAt)} 同步
              </span>
            ) : null}
          </div>
        </div>

        {activeAccount?.lastError ? (
          <div className="rx-mail-error-banner">最近同步失败：{activeAccount.lastError}</div>
        ) : null}

        <div className="rx-mail-list-scroll">
          {loadingMessages && messages.length === 0 ? (
            <div className="rx-mail-empty">
              <p>正在加载邮件…</p>
            </div>
          ) : messages.length === 0 ? (
            <div className="rx-mail-empty">
              <p>
                {accounts.length === 0
                  ? '尚未接入邮箱账号'
                  : '当前筛选条件下暂无邮件，点击右上角「同步」拉取最新邮件'}
              </p>
            </div>
          ) : (
            messages.map((msg) => {
              const selected = msg.id === selectedMessageId;
              return (
                <div
                  key={msg.id}
                  role="button"
                  tabIndex={0}
                  className={`rx-mail-item ${selected ? 'is-selected' : ''} ${!msg.isRead ? 'is-unread' : ''}`}
                  onClick={() => void openMessage(msg)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      void openMessage(msg);
                    }
                  }}
                >
                  <div className="rx-mail-item__top">
                    {!msg.isRead ? <span className="rx-mail-unread-dot" /> : null}
                    {selectedAccountId === 'all' ? (
                      <span
                        className="rx-mail-dot"
                        style={{ background: msg.accountColor || '#2563eb' }}
                        title={msg.accountEmail}
                      />
                    ) : null}
                    <span className="rx-mail-item__sender">{msg.senderName || msg.senderEmail || '未知发件人'}</span>
                    <span className="rx-mail-item__time">{formatShortTime(msg.sentAt)}</span>
                  </div>
                  <div className="rx-mail-item__mid">
                    <span className="rx-mail-item__subject">{msg.subject || '(无主题)'}</span>
                    {msg.hasAttachments ? <Icon name="paperclip" size={12} className="text-ink-faint" /> : null}
                    <button
                      type="button"
                      className={`rx-mail-star-btn ${msg.isStarred ? 'is-starred' : ''}`}
                      title={msg.isStarred ? '取消星标' : '加星标'}
                      onClick={(e) => {
                        e.stopPropagation();
                        void toggleStar(msg);
                      }}
                    >
                      <Icon name="star" size={13} />
                    </button>
                  </div>
                  {msg.snippet ? <div className="rx-mail-item__snippet">{msg.snippet}</div> : null}
                </div>
              );
            })
          )}
        </div>
      </section>

      {/* Right Pane: Reader / Onboarding */}
      <main className="rx-mail-reader">
        {accounts.length === 0 && !loadingAccounts ? (
          <div className="rx-mail-empty">
            <div className="rx-mail-empty-icon">
              <Icon name="mail" size={26} />
            </div>
            <h2>在 ReadX 中一站式管理你的学术与工作邮箱</h2>
            <p>
              支持直接接入高校邮箱（.edu / .edu.cn / Coremail / 高校企业邮）、网易 163·126·企业邮、Google Gmail、Microsoft Outlook / Office 365 与任意标准 IMAP/SMTP 邮箱。凭据使用本地 AES-256-GCM 加密存储，不经任何第三方中转。
            </p>
            <div className="rx-mail-quick-grid">
              {[
                { id: 'university', badge: 'EDU', color: '#2563eb', title: '学校邮箱', desc: '.edu / .edu.cn / 高校托管' },
                { id: 'netease_163', badge: '网易', color: '#dc2626', title: '网易邮箱', desc: '163 / 126 / yeah / 企业邮' },
                { id: 'gmail', badge: 'Gmail', color: '#ea4335', title: 'Google Gmail', desc: '应用专用密码 / XOAUTH2' },
                { id: 'outlook', badge: 'Outlook', color: '#0078d4', title: 'Microsoft Outlook', desc: 'Outlook / Hotmail / Office 365' },
                { id: 'qq', badge: 'QQ', color: '#0284c7', title: 'QQ / 腾讯企邮', desc: 'qq.com / exmail.qq.com' },
                { id: 'custom', badge: 'IMAP', color: '#475569', title: '自定义服务器', desc: 'Zoho / 阿里企邮 / 实验室邮局' },
              ].map((card) => (
                <button
                  key={card.id}
                  type="button"
                  className="rx-mail-quick-card"
                  onClick={() => openAddAccount(card.id)}
                >
                  <span className="rx-mail-quick-card__badge" style={{ background: card.color }}>
                    {card.badge}
                  </span>
                  <span className="rx-mail-quick-card__title">{card.title}</span>
                  <span className="rx-mail-quick-card__desc">{card.desc}</span>
                </button>
              ))}
            </div>
          </div>
        ) : loadingDetail ? (
          <div className="rx-mail-empty">
            <p>正在加载邮件内容…</p>
          </div>
        ) : !messageDetail ? (
          <div className="rx-mail-empty">
            <div className="rx-mail-empty-icon">
              <Icon name="inbox" size={24} />
            </div>
            <h2>选择一封邮件开始阅读</h2>
            <p>你也可以随时点击左上角「写邮件」发信，或点击「同步」从已接入的学校/工作邮箱拉取新邮件。</p>
          </div>
        ) : (
          <>
            <div className="rx-mail-reader-toolbar">
              <div className="rx-mail-toolbar-group">
                <button
                  type="button"
                  className="rx-mail-btn rx-mail-btn--primary"
                  onClick={() => openReply(messageDetail, 'reply')}
                >
                  <Icon name="reply" size={14} />
                  <span>回复</span>
                </button>
                <button
                  type="button"
                  className="rx-mail-btn"
                  onClick={() => openReply(messageDetail, 'replyAll')}
                >
                  <span>全部回复</span>
                </button>
                <button
                  type="button"
                  className="rx-mail-btn"
                  onClick={() => openReply(messageDetail, 'forward')}
                >
                  <Icon name="forward" size={14} />
                  <span>转发</span>
                </button>
                <button
                  type="button"
                  className="rx-mail-btn"
                  onClick={() => void toggleStar(messageDetail)}
                >
                  <Icon name="star" size={14} />
                  <span>{messageDetail.isStarred ? '取消星标' : '加星标'}</span>
                </button>
                <button
                  type="button"
                  className="rx-mail-btn"
                  onClick={() => void toggleRead(messageDetail)}
                >
                  <span>{messageDetail.isRead ? '标为未读' : '标为已读'}</span>
                </button>
                <button
                  type="button"
                  className="rx-mail-btn"
                  onClick={() => {
                    window.dispatchEvent(
                      new CustomEvent('readx:open-rebuttal', {
                        detail: {
                          mailId: messageDetail.id,
                          reviewText: messageDetail.bodyText || messageDetail.snippet || '',
                        },
                      }),
                    );
                  }}
                >
                  <span>Rebuttal 作战室</span>
                </button>
                <button
                  type="button"
                  className="rx-mail-btn"
                  disabled={convertingTodo}
                  onClick={() => void handleToWorkbench(messageDetail)}
                  title="将此邮件（或其中的审稿意见 / arXiv 论文）一键转入研究工作台待办"
                >
                  <Icon name="desk" size={14} />
                  <span>{convertingTodo ? '转入中…' : '+ 转工作台待办'}</span>
                </button>
                <button
                  type="button"
                  className="rx-mail-btn rx-mail-btn--danger"
                  onClick={() => void handleDeleteMessage(messageDetail, false)}
                  title="仅删除本地缓存"
                >
                  <Icon name="trash" size={14} />
                  <span>删除</span>
                </button>
              </div>

              {messageDetail.bodyHtml && messageDetail.bodyText ? (
                <div className="rx-mail-toolbar-group">
                  <button
                    type="button"
                    className={`rx-mail-pill ${viewMode === 'html' ? 'is-active' : ''}`}
                    onClick={() => setViewMode('html')}
                  >
                    富文本
                  </button>
                  <button
                    type="button"
                    className={`rx-mail-pill ${viewMode === 'plain' ? 'is-active' : ''}`}
                    onClick={() => setViewMode('plain')}
                  >
                    纯文本
                  </button>
                </div>
              ) : null}
            </div>

            <div className="rx-mail-reader-body">
              {messageDetail.insights &&
              (messageDetail.insights.isPeerReview ||
                messageDetail.insights.arxivPapers.length > 0 ||
                messageDetail.insights.pdfAttachments.length > 0 ||
                Boolean(messageDetail.insights.inferredDueDate)) ? (
                <div className="rx-mail-academic-banner">
                  <div className="rx-mail-academic-top">
                    <div className="rx-mail-academic-badges">
                      {messageDetail.insights.isPeerReview ? (
                        <span className="rx-mail-academic-tag">
                          <Icon name="pen" size={12} />
                          <span>{messageDetail.insights.reviewVenue ? `${messageDetail.insights.reviewVenue} 审稿/返修通知` : '同行审稿 / 返修意见'}</span>
                        </span>
                      ) : null}
                      {messageDetail.insights.arxivPapers.length > 0 ? (
                        <span className="rx-mail-academic-tag">
                          <Icon name="book" size={12} />
                          <span>识别到 {messageDetail.insights.arxivPapers.length} 篇 arXiv 论文</span>
                        </span>
                      ) : null}
                      {messageDetail.insights.pdfAttachments.length > 0 ? (
                        <span className="rx-mail-academic-tag rx-mail-academic-tag--sub">
                          <Icon name="paperclip" size={12} />
                          <span>{messageDetail.insights.pdfAttachments.length} 份 PDF/EPUB 附件可入库</span>
                        </span>
                      ) : null}
                      {messageDetail.insights.inferredDueDate ? (
                        <span className="rx-mail-academic-tag rx-mail-academic-tag--sub">
                          <Icon name="clock" size={12} />
                          <span>识别截止日：{messageDetail.insights.inferredDueDate}</span>
                        </span>
                      ) : null}
                      {messageDetail.triageState?.convertedToWorkbench ? (
                        <span className="rx-mail-academic-tag rx-mail-academic-tag--sub">
                          <Icon name="check" size={12} />
                          <span>已同步工作台待办</span>
                        </span>
                      ) : null}
                    </div>

                    <div className="rx-mail-toolbar-group">
                      <button
                        type="button"
                        className="rx-mail-btn rx-mail-btn--primary"
                        disabled={convertingTodo}
                        onClick={() => void handleToWorkbench(messageDetail)}
                      >
                        <Icon name="desk" size={13} />
                        <span>
                          {convertingTodo
                            ? '正在写入工作台…'
                            : messageDetail.insights.isPeerReview
                              ? `一键拆解审稿待办 (${messageDetail.insights.suggestedTodos.length})`
                              : `一键转入研究工作台待办 (${messageDetail.insights.suggestedTodos.length})`}
                        </span>
                      </button>

                      {(messageDetail.insights.pdfAttachments.length > 0 ||
                        messageDetail.insights.arxivPapers.length > 0) ? (
                        <button
                          type="button"
                          className="rx-mail-btn"
                          disabled={importingKey !== null}
                          onClick={() =>
                            void handleImportToLibrary(messageDetail, 'batch-all', {
                              allPdf: messageDetail.insights!.pdfAttachments.length > 0,
                              arxivIds:
                                messageDetail.insights!.pdfAttachments.length === 0
                                  ? messageDetail.insights!.arxivPapers.slice(0, 5).map((p) => p.arxivId)
                                  : undefined,
                            })
                          }
                        >
                          <Icon name="library" size={13} />
                          <span>
                            {importingKey === 'batch-all'
                              ? '正在导入文献库…'
                              : messageDetail.insights.pdfAttachments.length > 0
                                ? 'PDF 附件一键导入文献库'
                                : '前 5 篇 arXiv 一键导入文献库'}
                          </span>
                        </button>
                      ) : null}

                      {onOpenWorkbench && messageDetail.triageState?.convertedToWorkbench ? (
                        <button type="button" className="rx-mail-btn" onClick={onOpenWorkbench}>
                          <span>打开研究工作台</span>
                        </button>
                      ) : null}

                      {onOpenLabButler ? (
                        <button
                          type="button"
                          className="rx-mail-btn"
                          onClick={() =>
                            onOpenLabButler(
                              `请用 mail_manage 读取邮件 ${messageDetail.id}（主题：《${messageDetail.subject}》），帮我精炼核心要点、拆解待办或起草回复。`,
                            )
                          }
                        >
                          <Icon name="bot" size={13} />
                          <span>交给灵枢处理</span>
                        </button>
                      ) : null}
                    </div>
                  </div>

                  {messageDetail.insights.isPeerReview &&
                  messageDetail.insights.reviewActionItems.length > 0 ? (
                    <div style={{ fontSize: 12, color: 'var(--color-ink-soft)', lineHeight: 1.55 }}>
                      <strong style={{ color: 'var(--color-ink)' }}>识别到的审稿/修改要点：</strong>
                      <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                        {messageDetail.insights.reviewActionItems.slice(0, 5).map((item, idx) => (
                          <li key={idx}>{item}</li>
                        ))}
                      </ul>
                    </div>
                  ) : null}

                  {messageDetail.insights.arxivPapers.length > 0 ? (
                    <div className="rx-mail-arxiv-list">
                      {messageDetail.insights.arxivPapers.map((paper) => {
                        const rowKey = `arxiv-${paper.arxivId}`;
                        return (
                          <div key={paper.arxivId} className="rx-mail-arxiv-row">
                            <div className="rx-mail-arxiv-info">
                              <span className="rx-mail-arxiv-title" title={paper.title}>
                                {paper.title}
                              </span>
                              <span className="rx-mail-arxiv-meta">
                                arXiv:{paper.arxivId}
                                {paper.authors.length > 0
                                  ? ` · ${paper.authors.slice(0, 3).join(', ')}${paper.authors.length > 3 ? ' et al.' : ''}`
                                  : ''}
                              </span>
                            </div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                              <button
                                type="button"
                                className="rx-mail-att-chip-action"
                                disabled={convertingTodo}
                                onClick={() =>
                                  void handleToWorkbench(messageDetail, {
                                    customTitle: `[arXiv精读] ${paper.title} (arXiv:${paper.arxivId})`,
                                  })
                                }
                              >
                                + 待办
                              </button>
                              <button
                                type="button"
                                className="rx-mail-att-chip-action"
                                disabled={importingKey !== null}
                                onClick={() =>
                                  void handleImportToLibrary(messageDetail, rowKey, {
                                    arxivIds: [paper.arxivId],
                                  })
                                }
                              >
                                {importingKey === rowKey ? '入库中…' : '导入文献库'}
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : null}
                </div>
              ) : null}

              <div className="rx-mail-meta-card">
                <h1 className="rx-mail-subject">{messageDetail.subject || '(无主题)'}</h1>
                <div className="rx-mail-meta-row">
                  <div
                    className="rx-mail-avatar"
                    style={{ background: messageDetail.accountColor || '#2563eb' }}
                  >
                    {initialsOf(messageDetail.senderName, messageDetail.senderEmail)}
                  </div>
                  <div className="rx-mail-meta-info">
                    <div className="rx-mail-meta-sender">
                      {messageDetail.senderName || messageDetail.senderEmail}
                      {messageDetail.senderEmail && messageDetail.senderName !== messageDetail.senderEmail ? (
                        <span style={{ fontWeight: 400, color: 'var(--color-ink-faint)', marginLeft: 6 }}>
                          &lt;{messageDetail.senderEmail}&gt;
                        </span>
                      ) : null}
                    </div>
                    {messageDetail.toAddrs ? (
                      <div className="rx-mail-meta-line">收件人：{messageDetail.toAddrs}</div>
                    ) : null}
                    {messageDetail.ccAddrs ? (
                      <div className="rx-mail-meta-line">抄送：{messageDetail.ccAddrs}</div>
                    ) : null}
                    <div className="rx-mail-meta-line">
                      时间：{formatFullDate(messageDetail.sentAt)} · 所属账号：{messageDetail.accountEmail}
                    </div>
                  </div>
                </div>

                {messageDetail.attachments.length > 0 ? (
                  <div className="rx-mail-attachments">
                    {messageDetail.attachments.map((att, idx) => {
                      const lowName = att.filename.toLowerCase();
                      const lowCt = att.contentType.toLowerCase();
                      const isImportableDoc =
                        lowName.endsWith('.pdf') ||
                        lowName.endsWith('.epub') ||
                        lowCt.includes('application/pdf') ||
                        lowCt.includes('application/epub');
                      const attKey = `att-${idx}`;
                      return (
                        <span key={`${att.filename}-${idx}`} className="rx-mail-att-chip">
                          <Icon name="paperclip" size={13} />
                          <span>{att.filename}</span>
                          <span style={{ color: 'var(--color-ink-faint)' }}>({formatBytes(att.size)})</span>
                          {isImportableDoc ? (
                            <button
                              type="button"
                              className="rx-mail-att-chip-action"
                              disabled={importingKey !== null}
                              onClick={() =>
                                void handleImportToLibrary(messageDetail, attKey, { attachmentIndex: idx })
                              }
                            >
                              {importingKey === attKey ? '导入中…' : '导入文献库'}
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="rx-mail-att-chip-action"
                            style={{ background: 'var(--color-surface-sunk)', color: 'var(--color-ink-soft)' }}
                            onClick={() => {
                              void mailApi
                                .downloadAttachment(messageDetail.id, idx, att.filename)
                                .catch((err) =>
                                  showToast(err instanceof Error ? err.message : '下载附件失败'),
                                );
                            }}
                          >
                            下载
                          </button>
                        </span>
                      );
                    })}
                  </div>
                ) : null}
              </div>

              <div className="rx-mail-content-card">
                {viewMode === 'html' && messageDetail.bodyHtml ? (
                  <MailHtmlBody key={messageDetail.id} html={messageDetail.bodyHtml} />
                ) : (
                  <pre className="rx-mail-content-plain">
                    {messageDetail.bodyText || messageDetail.snippet || '（此邮件无文本正文）'}
                  </pre>
                )}
              </div>
            </div>
          </>
        )}
      </main>

      {/* Account Add/Edit Modal */}
      {accountModalOpen ? (
        <AccountConfigModal
          presets={presets}
          editing={editingAccount}
          initialProviderId={initialProviderId}
          onClose={() => setAccountModalOpen(false)}
          onSaved={async (savedAcc, isNew) => {
            setAccountModalOpen(false);
            await loadAccountsAndPresets();
            setSelectedAccountId(savedAcc.id);
            setSelectedRawFolder('');
            setFolderRole('inbox');
            showToast(isNew ? '邮箱已接入，正在同步最新邮件…' : '邮箱配置已更新');
            if (isNew) {
              setSyncingAccountId(savedAcc.id);
              try {
                const res = await mailApi.syncAccount(savedAcc.id, { limit: 30 });
                if (res.account) {
                  setAccounts((prev) => prev.map((a) => (a.id === savedAcc.id ? res.account! : a)));
                }
                await loadMessages();
                showToast(`初始同步完成，获取 ${res.inserted} 封邮件`);
              } catch (e) {
                showToast(`已保存账号，但同步失败：${e instanceof Error ? e.message : '请检查网络与授权码'}`);
              } finally {
                setSyncingAccountId(null);
              }
            }
          }}
          onDeleted={async (deletedId) => {
            setAccountModalOpen(false);
            if (selectedAccountId === deletedId) setSelectedAccountId('all');
            await loadAccountsAndPresets();
            await loadMessages();
            showToast('已移除该邮箱账号');
          }}
        />
      ) : null}

      {/* Compose Modal */}
      {composeDraft ? (
        <ComposeMailModal
          accounts={accounts}
          draft={composeDraft}
          onClose={() => setComposeDraft(null)}
          onSent={async () => {
            setComposeDraft(null);
            showToast('邮件发送成功');
            if (folderRole === 'sent' || folderRole === 'all') {
              await loadMessages();
            }
          }}
        />
      ) : null}

      {toast ? <div className="rx-mail-toast" role="status">{toast}</div> : null}
    </div>
  );
}

// ============================================================================
// Account Add / Edit Modal
// ============================================================================

function AccountConfigModal({
  presets,
  editing,
  initialProviderId,
  onClose,
  onSaved,
  onDeleted,
}: {
  presets: MailProviderPreset[];
  editing: MailAccount | null;
  initialProviderId: string;
  onClose: () => void;
  onSaved: (acc: MailAccount, isNew: boolean) => Promise<void>;
  onDeleted: (id: string) => Promise<void>;
}) {
  const initialPreset =
    presets.find((p) => p.id === (editing?.provider ?? initialProviderId)) ?? presets[0];

  const [provider, setProvider] = useState(editing?.provider ?? initialPreset?.id ?? 'university');
  const [displayName, setDisplayName] = useState(editing?.displayName ?? '');
  const [email, setEmail] = useState(editing?.email ?? '');
  const [username, setUsername] = useState(editing?.username ?? '');
  const [authMode, setAuthMode] = useState<MailAuthMode>(
    editing?.authMode ?? initialPreset?.recommendedAuth ?? 'password',
  );
  const [secret, setSecret] = useState('');
  const [oauthClientId, setOauthClientId] = useState(editing?.oauthClientId ?? '');
  const [oauthClientSecret, setOauthClientSecret] = useState('');
  const [oauthRefreshToken, setOauthRefreshToken] = useState('');
  const [oauthTokenUrl, setOauthTokenUrl] = useState(editing?.oauthTokenUrl ?? '');
  const [imapHost, setImapHost] = useState(editing?.imapHost ?? initialPreset?.imapHost ?? '');
  const [imapPort, setImapPort] = useState(editing?.imapPort ?? initialPreset?.imapPort ?? 993);
  const [imapSecurity, setImapSecurity] = useState<MailSecurity>(
    editing?.imapSecurity ?? initialPreset?.imapSecurity ?? 'tls',
  );
  const [smtpHost, setSmtpHost] = useState(editing?.smtpHost ?? initialPreset?.smtpHost ?? '');
  const [smtpPort, setSmtpPort] = useState(editing?.smtpPort ?? initialPreset?.smtpPort ?? 465);
  const [smtpSecurity, setSmtpSecurity] = useState<MailSecurity>(
    editing?.smtpSecurity ?? initialPreset?.smtpSecurity ?? 'tls',
  );
  const [signature, setSignature] = useState(editing?.signature ?? '');
  const [color, setColor] = useState(editing?.color ?? initialPreset?.color ?? '#2563eb');
  const [guideHint, setGuideHint] = useState(initialPreset?.authGuide ?? '');
  const [manualHostTouched, setManualHostTouched] = useState(Boolean(editing));

  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<MailTestResult | null>(null);
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [showSecret, setShowSecret] = useState(false);
  const [secretCopied, setSecretCopied] = useState(false);

  const handleCopySecret = async () => {
    if (!secret) return;
    try {
      await navigator.clipboard.writeText(secret);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = secret;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    setSecretCopied(true);
    window.setTimeout(() => setSecretCopied(false), 1600);
  };

  const handlePasteSecret = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text) setSecret(text.trim());
    } catch {
      setErrorMsg('当前环境拦截了自动读取剪贴板，请右键点击密钥输入框后选择「粘贴」。');
    }
  };

  const applyPreset = (p: MailProviderPreset) => {
    setProvider(p.id);
    setColor(p.color);
    setGuideHint(p.authGuide);
    setAuthMode(p.recommendedAuth);
    setImapPort(p.imapPort);
    setImapSecurity(p.imapSecurity);
    setSmtpPort(p.smtpPort);
    setSmtpSecurity(p.smtpSecurity);
    if (p.imapHost) setImapHost(p.imapHost);
    if (p.smtpHost) setSmtpHost(p.smtpHost);
    setManualHostTouched(false);
    setTestResult(null);
  };

  const applyUniversityTemplate = (tpl: UniversityTemplate) => {
    const domain = email.includes('@') ? (email.split('@')[1] ?? '').trim().toLowerCase() : 'example.edu.cn';
    setProvider('university');
    setImapHost(tpl.imapHost.replace('{domain}', domain || 'example.edu.cn'));
    setImapPort(tpl.imapPort);
    setImapSecurity(tpl.imapSecurity);
    setSmtpHost(tpl.smtpHost.replace('{domain}', domain || 'example.edu.cn'));
    setSmtpPort(tpl.smtpPort);
    setSmtpSecurity(tpl.smtpSecurity);
    setAuthMode(tpl.authMode);
    setGuideHint(tpl.hint);
    setManualHostTouched(true);
    setTestResult(null);
  };

  const handleEmailBlur = async () => {
    const trimmed = email.trim();
    if (!trimmed.includes('@')) return;
    if (!displayName.trim()) {
      setDisplayName(trimmed.split('@')[0] ?? trimmed);
    }
    if (manualHostTouched) return;
    try {
      const res = await mailApi.getPresets(trimmed);
      if (res.inferred) {
        const inf = res.inferred;
        setProvider(inf.provider);
        setImapHost(inf.imapHost);
        setImapPort(inf.imapPort);
        setImapSecurity(inf.imapSecurity);
        setSmtpHost(inf.smtpHost);
        setSmtpPort(inf.smtpPort);
        setSmtpSecurity(inf.smtpSecurity);
        setAuthMode(inf.authMode);
        setGuideHint(inf.hint);
        const matched = presets.find((p) => p.id === inf.provider);
        if (matched) setColor(matched.color);
      }
    } catch {
      /* ignore auto-detect errors */
    }
  };

  const handleTest = async () => {
    setErrorMsg('');
    setTestResult(null);
    if (!email.trim() || !imapHost.trim() || !smtpHost.trim()) {
      setErrorMsg('请先填写邮箱地址、IMAP 服务器与 SMTP 服务器');
      return;
    }
    const hasOauthRefresh =
      (oauthClientId.trim() !== '' && oauthRefreshToken.trim() !== '') ||
      Boolean(editing?.hasOauthRefresh);
    if (!secret.trim() && !editing?.hasSecret && !hasOauthRefresh) {
      setErrorMsg('请先填写密码、客户端授权码，或填写 XOAUTH2 Client ID + Refresh Token');
      return;
    }
    setTesting(true);
    try {
      const res = await mailApi.testAccount({
        accountId: editing?.id,
        provider,
        displayName,
        email: email.trim(),
        username: username.trim() || email.trim(),
        authMode,
        secret: secret.trim(),
        imapHost: imapHost.trim(),
        imapPort: Number(imapPort) || 993,
        imapSecurity,
        smtpHost: smtpHost.trim(),
        smtpPort: Number(smtpPort) || 465,
        smtpSecurity,
        oauthClientId: oauthClientId.trim(),
        oauthClientSecret: oauthClientSecret.trim(),
        oauthRefreshToken: oauthRefreshToken.trim(),
        oauthTokenUrl: oauthTokenUrl.trim(),
      });
      setTestResult(res);
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : '测试连接失败');
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async () => {
    setErrorMsg('');
    if (!email.trim().includes('@')) {
      setErrorMsg('请输入有效的邮箱地址');
      return;
    }
    if (!imapHost.trim() || !smtpHost.trim()) {
      setErrorMsg('请填写完整的 IMAP 和 SMTP 服务器地址');
      return;
    }
    const hasOauthRefresh =
      (oauthClientId.trim() !== '' && oauthRefreshToken.trim() !== '') ||
      Boolean(editing?.hasOauthRefresh);
    if (!editing && !secret.trim() && !hasOauthRefresh) {
      setErrorMsg('请填写邮箱密码、客户端授权码，或填写 XOAUTH2 Client ID + Refresh Token');
      return;
    }

    const payload: MailAccountSaveInput = {
      provider,
      displayName: displayName.trim() || email.trim().split('@')[0] || email.trim(),
      email: email.trim(),
      username: username.trim() || email.trim(),
      authMode,
      secret: secret.trim(),
      imapHost: imapHost.trim(),
      imapPort: Number(imapPort) || 993,
      imapSecurity,
      smtpHost: smtpHost.trim(),
      smtpPort: Number(smtpPort) || 465,
      smtpSecurity,
      signature: signature.trim(),
      color,
      oauthClientId: oauthClientId.trim(),
      oauthClientSecret: oauthClientSecret.trim(),
      oauthRefreshToken: oauthRefreshToken.trim(),
      oauthTokenUrl: oauthTokenUrl.trim(),
    };

    setSaving(true);
    try {
      if (editing) {
        const res = await mailApi.updateAccount(editing.id, payload);
        await onSaved(res.account, false);
      } else {
        const res = await mailApi.createAccount(payload);
        await onSaved(res.account, true);
      }
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : '保存邮箱账号失败');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!editing) return;
    if (!window.confirm(`确定移除邮箱 ${editing.email} 及其本地缓存邮件吗？这不会删除服务器上的邮件。`)) {
      return;
    }
    try {
      await mailApi.deleteAccount(editing.id);
      await onDeleted(editing.id);
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : '删除失败');
    }
  };

  return (
    <div className="rx-mail-modal-mask" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="rx-mail-modal" role="dialog" aria-modal="true" aria-label={editing ? '编辑邮箱账号' : '接入新邮箱'}>
        <div className="rx-mail-modal-head">
          <h3>{editing ? `编辑邮箱 · ${editing.email}` : '接入学校 / 工作邮箱'}</h3>
          <button type="button" className="rx-mail-icon-btn" onClick={onClose} aria-label="关闭">
            <Icon name="x" size={16} />
          </button>
        </div>

        <div className="rx-mail-modal-body">
          {/* Provider Quick Selector */}
          <div>
            <div className="rx-mail-section-head" style={{ padding: 0, marginBottom: 8 }}>
              <span>选择邮箱类型（点击自动填充服务器）</span>
            </div>
            <div className="rx-mail-provider-grid">
              {presets.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  className={`rx-mail-provider-btn ${provider === p.id ? 'is-active' : ''}`}
                  onClick={() => applyPreset(p)}
                >
                  <span className="rx-mail-dot" style={{ background: p.color }} />
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {p.name}
                  </span>
                </button>
              ))}
            </div>
          </div>

          {/* University Hosting Sub-Templates */}
          {provider === 'university' ? (
            <div>
              <div className="rx-mail-section-head" style={{ padding: 0, marginBottom: 6 }}>
                <span>高校邮箱常见托管模板（一键切换）</span>
              </div>
              <div className="rx-mail-edu-chips">
                {UNIVERSITY_TEMPLATES.map((tpl) => (
                  <button
                    key={tpl.id}
                    type="button"
                    className="rx-mail-edu-chip"
                    onClick={() => applyUniversityTemplate(tpl)}
                  >
                    {tpl.label}
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          {guideHint ? <div className="rx-mail-guide-box">{guideHint}</div> : null}

          {/* Core Credentials */}
          <div className="rx-mail-form-grid">
            <div className="rx-mail-field">
              <label htmlFor="mail-email">邮箱地址 *</label>
              <input
                id="mail-email"
                type="email"
                className="rx-mail-input"
                placeholder="例如：name@mails.tsinghua.edu.cn 或 user@163.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                onBlur={() => void handleEmailBlur()}
              />
            </div>
            <div className="rx-mail-field">
              <label htmlFor="mail-display">发件显示名称 / 备注</label>
              <input
                id="mail-display"
                type="text"
                className="rx-mail-input"
                placeholder="例如：学校邮箱 / 网易工作邮"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
              />
            </div>

            <div className="rx-mail-field">
              <label htmlFor="mail-auth-mode">认证方式</label>
              <select
                id="mail-auth-mode"
                className="rx-mail-select"
                value={authMode}
                onChange={(e) => setAuthMode(e.target.value as MailAuthMode)}
              >
                <option value="password">密码 / 客户端授权码（推荐）</option>
                <option value="xoauth2">XOAUTH2 访问令牌（Outlook / Gmail SSO）</option>
              </select>
            </div>
            <div className="rx-mail-field">
              <label htmlFor="mail-secret">
                {authMode === 'xoauth2' ? 'OAuth2 Access Token *' : '密码 / 客户端授权码 *'}
              </label>
              <div className="rx-mail-secret-wrap">
                <input
                  id="mail-secret"
                  type={showSecret ? 'text' : 'password'}
                  className="rx-mail-input"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={
                    editing?.hasSecret
                      ? '已加密保存（留空则保持原凭据不变）'
                      : authMode === 'xoauth2'
                        ? '粘贴有效的 Bearer Access Token'
                        : '网易/QQ/Gmail 请填入客户端授权码或应用专用密码'
                  }
                  value={secret}
                  onChange={(e) => setSecret(e.target.value)}
                />
                <div className="rx-mail-secret-actions">
                  <button
                    type="button"
                    className="rx-mail-secret-btn"
                    title={showSecret ? '隐藏密钥' : '显示密钥'}
                    aria-label={showSecret ? '隐藏密钥' : '显示密钥'}
                    onClick={() => setShowSecret((v) => !v)}
                  >
                    <Icon name={showSecret ? 'eyeOff' : 'eye'} size={14} />
                  </button>
                  <button
                    type="button"
                    className="rx-mail-secret-btn"
                    title="粘贴剪贴板内容"
                    aria-label="粘贴剪贴板内容"
                    onClick={() => void handlePasteSecret()}
                  >
                    <Icon name="clipboard" size={14} />
                  </button>
                  <button
                    type="button"
                    className="rx-mail-secret-btn"
                    title={secret ? '复制当前输入内容' : '未输入可复制内容（已保存凭据不会回显）'}
                    aria-label="复制密钥"
                    disabled={!secret}
                    onClick={() => void handleCopySecret()}
                  >
                    <Icon name={secretCopied ? 'check' : 'copy'} size={14} />
                  </button>
                </div>
              </div>
            </div>
          </div>

          {authMode === 'xoauth2' ? (
            <div className="rx-mail-guide-box" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ fontWeight: 600, color: 'var(--color-ink)' }}>
                XOAUTH2 自动续期（可选，推荐 Outlook / Gmail 长期后台常驻配置）
              </div>
              <div className="rx-mail-form-grid">
                <div className="rx-mail-field">
                  <label htmlFor="mail-oauth-cid">OAuth2 Client ID</label>
                  <input
                    id="mail-oauth-cid"
                    type="text"
                    className="rx-mail-input"
                    placeholder="Google / Azure App Client ID"
                    value={oauthClientId}
                    onChange={(e) => setOauthClientId(e.target.value)}
                  />
                </div>
                <div className="rx-mail-field">
                  <label htmlFor="mail-oauth-rt">Refresh Token</label>
                  <input
                    id="mail-oauth-rt"
                    type="password"
                    className="rx-mail-input"
                    placeholder={
                      editing?.hasOauthRefresh
                        ? '已加密保存 Refresh Token（留空保持不变）'
                        : '粘贴 OAuth2 Refresh Token（令牌过期前 5 分钟自动续期）'
                    }
                    value={oauthRefreshToken}
                    onChange={(e) => setOauthRefreshToken(e.target.value)}
                  />
                </div>
                <div className="rx-mail-field">
                  <label htmlFor="mail-oauth-sec">Client Secret（公开客户端可留空）</label>
                  <input
                    id="mail-oauth-sec"
                    type="password"
                    className="rx-mail-input"
                    placeholder="可选 Client Secret"
                    value={oauthClientSecret}
                    onChange={(e) => setOauthClientSecret(e.target.value)}
                  />
                </div>
                <div className="rx-mail-field">
                  <label htmlFor="mail-oauth-url">Token Endpoint（留空自动匹配 Google/微软）</label>
                  <input
                    id="mail-oauth-url"
                    type="url"
                    className="rx-mail-input"
                    placeholder="留空将按 Gmail / Microsoft 365 自动推断"
                    value={oauthTokenUrl}
                    onChange={(e) => setOauthTokenUrl(e.target.value)}
                  />
                </div>
              </div>
            </div>
          ) : null}

          {/* IMAP Server */}
          <div className="rx-mail-form-grid rx-mail-form-grid--3">
            <div className="rx-mail-field">
              <label htmlFor="mail-imap-host">收信服务器 (IMAP) *</label>
              <input
                id="mail-imap-host"
                type="text"
                className="rx-mail-input"
                placeholder="imap.example.edu.cn"
                value={imapHost}
                onChange={(e) => {
                  setImapHost(e.target.value);
                  setManualHostTouched(true);
                }}
              />
            </div>
            <div className="rx-mail-field">
              <label htmlFor="mail-imap-port">端口</label>
              <input
                id="mail-imap-port"
                type="number"
                className="rx-mail-input"
                value={imapPort}
                onChange={(e) => setImapPort(Number(e.target.value))}
              />
            </div>
            <div className="rx-mail-field">
              <label htmlFor="mail-imap-sec">加密</label>
              <select
                id="mail-imap-sec"
                className="rx-mail-select"
                value={imapSecurity}
                onChange={(e) => setImapSecurity(e.target.value as MailSecurity)}
              >
                <option value="tls">SSL / TLS</option>
                <option value="starttls">STARTTLS</option>
                <option value="none">无加密</option>
              </select>
            </div>
          </div>

          {/* SMTP Server */}
          <div className="rx-mail-form-grid rx-mail-form-grid--3">
            <div className="rx-mail-field">
              <label htmlFor="mail-smtp-host">发信服务器 (SMTP) *</label>
              <input
                id="mail-smtp-host"
                type="text"
                className="rx-mail-input"
                placeholder="smtp.example.edu.cn"
                value={smtpHost}
                onChange={(e) => {
                  setSmtpHost(e.target.value);
                  setManualHostTouched(true);
                }}
              />
            </div>
            <div className="rx-mail-field">
              <label htmlFor="mail-smtp-port">端口</label>
              <input
                id="mail-smtp-port"
                type="number"
                className="rx-mail-input"
                value={smtpPort}
                onChange={(e) => setSmtpPort(Number(e.target.value))}
              />
            </div>
            <div className="rx-mail-field">
              <label htmlFor="mail-smtp-sec">加密</label>
              <select
                id="mail-smtp-sec"
                className="rx-mail-select"
                value={smtpSecurity}
                onChange={(e) => setSmtpSecurity(e.target.value as MailSecurity)}
              >
                <option value="tls">SSL / TLS</option>
                <option value="starttls">STARTTLS</option>
                <option value="none">无加密</option>
              </select>
            </div>
          </div>

          {/* Optional Login Username & Signature */}
          <div className="rx-mail-form-grid">
            <div className="rx-mail-field">
              <label htmlFor="mail-user">登录用户名（通常留空，默认同邮箱地址）</label>
              <input
                id="mail-user"
                type="text"
                className="rx-mail-input"
                placeholder="仅当学校要求填学号/工号时填写"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
              />
            </div>
            <div className="rx-mail-field">
              <label htmlFor="mail-sig">邮件签名（可选）</label>
              <input
                id="mail-sig"
                type="text"
                className="rx-mail-input"
                placeholder="例如：Best regards, Your Name | University Lab"
                value={signature}
                onChange={(e) => setSignature(e.target.value)}
              />
            </div>
          </div>

          {testResult ? (
            <div className={`rx-mail-test-box ${testResult.ok ? 'is-ok' : 'is-err'}`}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                <Icon name={testResult.imapOk ? 'checkCircle' : 'xCircle'} size={14} />
                <strong>{testResult.imapOk ? 'IMAP 收信正常：' : 'IMAP 收信失败：'}</strong>
                <span>{testResult.imapMessage}</span>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                <Icon name={testResult.smtpOk ? 'checkCircle' : 'xCircle'} size={14} />
                <strong>{testResult.smtpOk ? 'SMTP 发信正常：' : 'SMTP 发信失败：'}</strong>
                <span>{testResult.smtpMessage}</span>
              </div>
              <div style={{ color: 'var(--color-ink-faint)' }}>耗时：{testResult.latencyMs} ms</div>
            </div>
          ) : null}

          {errorMsg ? (
            <div className="rx-mail-test-box is-err">{errorMsg}</div>
          ) : null}
        </div>

        <div className="rx-mail-modal-foot">
          <div className="rx-mail-toolbar-group">
            <button
              type="button"
              className="rx-mail-btn"
              disabled={testing || saving}
              onClick={() => void handleTest()}
            >
              <Icon name="sync" size={13} className={testing ? 'rx-mail-spin' : undefined} />
              <span>{testing ? '正在测试连接…' : '测试连接'}</span>
            </button>
            {editing ? (
              <button
                type="button"
                className="rx-mail-btn rx-mail-btn--danger"
                disabled={saving}
                onClick={() => void handleDelete()}
              >
                <Icon name="trash" size={13} />
                <span>移除账号</span>
              </button>
            ) : null}
          </div>

          <div className="rx-mail-toolbar-group">
            <button type="button" className="rx-mail-btn" onClick={onClose}>
              取消
            </button>
            <button
              type="button"
              className="rx-mail-btn rx-mail-btn--primary"
              disabled={saving}
              onClick={() => void handleSave()}
            >
              <Icon name="check" size={14} />
              <span>{saving ? '保存中…' : editing ? '保存修改' : '保存并同步'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ============================================================================
// Compose Mail Modal
// ============================================================================

function ComposeMailModal({
  accounts,
  draft,
  onClose,
  onSent,
}: {
  accounts: MailAccount[];
  draft: ComposeDraft;
  onClose: () => void;
  onSent: () => Promise<void>;
}) {
  const [accountId, setAccountId] = useState(draft.accountId || accounts[0]?.id || '');
  const [to, setTo] = useState(draft.to);
  const [cc, setCc] = useState(draft.cc);
  const [bcc, setBcc] = useState(draft.bcc);
  const [showCcBcc, setShowCcBcc] = useState(Boolean(draft.cc || draft.bcc));
  const [subject, setSubject] = useState(draft.subject);
  const [bodyText, setBodyText] = useState(draft.bodyText);
  const [sending, setSending] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  const handleSend = async () => {
    setErrorMsg('');
    if (!accountId) {
      setErrorMsg('请选择发件邮箱账号');
      return;
    }
    const toList = to.split(/[,;，；]/).map((s) => s.trim()).filter(Boolean);
    if (toList.length === 0) {
      setErrorMsg('请填写至少一位收件人邮箱');
      return;
    }
    const ccList = cc.split(/[,;，；]/).map((s) => s.trim()).filter(Boolean);
    const bccList = bcc.split(/[,;，；]/).map((s) => s.trim()).filter(Boolean);

    setSending(true);
    try {
      await mailApi.sendMail({
        accountId,
        to: toList,
        cc: ccList,
        bcc: bccList,
        subject: subject.trim() || '(无主题)',
        bodyText,
        inReplyTo: draft.inReplyTo,
        references: draft.references,
      });
      await onSent();
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : '发送邮件失败');
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="rx-mail-modal-mask" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="rx-mail-modal" role="dialog" aria-modal="true" aria-label="写邮件">
        <div className="rx-mail-modal-head">
          <h3>写邮件</h3>
          <button type="button" className="rx-mail-icon-btn" onClick={onClose} aria-label="关闭">
            <Icon name="x" size={16} />
          </button>
        </div>

        <div className="rx-mail-modal-body">
          <div className="rx-mail-field">
            <label htmlFor="compose-from">发件账号</label>
            <select
              id="compose-from"
              className="rx-mail-select"
              value={accountId}
              onChange={(e) => setAccountId(e.target.value)}
            >
              {accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.displayName} &lt;{a.email}&gt;
                </option>
              ))}
            </select>
          </div>

          <div className="rx-mail-field">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <label htmlFor="compose-to">收件人（多个用逗号分隔）</label>
              <button
                type="button"
                className="rx-mail-pill"
                onClick={() => setShowCcBcc((v) => !v)}
              >
                {showCcBcc ? '隐藏抄送/密送' : '添加抄送 / 密送'}
              </button>
            </div>
            <input
              id="compose-to"
              type="text"
              className="rx-mail-input"
              placeholder="advisor@university.edu, colleague@gmail.com"
              value={to}
              onChange={(e) => setTo(e.target.value)}
            />
          </div>

          {showCcBcc ? (
            <div className="rx-mail-form-grid">
              <div className="rx-mail-field">
                <label htmlFor="compose-cc">抄送 (Cc)</label>
                <input
                  id="compose-cc"
                  type="text"
                  className="rx-mail-input"
                  value={cc}
                  onChange={(e) => setCc(e.target.value)}
                />
              </div>
              <div className="rx-mail-field">
                <label htmlFor="compose-bcc">密送 (Bcc)</label>
                <input
                  id="compose-bcc"
                  type="text"
                  className="rx-mail-input"
                  value={bcc}
                  onChange={(e) => setBcc(e.target.value)}
                />
              </div>
            </div>
          ) : null}

          <div className="rx-mail-field">
            <label htmlFor="compose-subject">主题</label>
            <input
              id="compose-subject"
              type="text"
              className="rx-mail-input"
              placeholder="请输入邮件主题"
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
            />
          </div>

          <div className="rx-mail-field">
            <label htmlFor="compose-body">正文</label>
            <textarea
              id="compose-body"
              className="rx-mail-textarea"
              placeholder="输入邮件内容…"
              value={bodyText}
              onChange={(e) => setBodyText(e.target.value)}
            />
          </div>

          {errorMsg ? <div className="rx-mail-test-box is-err">{errorMsg}</div> : null}
        </div>

        <div className="rx-mail-modal-foot">
          <span style={{ fontSize: 11, color: 'var(--color-ink-faint)' }}>
            将通过所选账号的 SMTP 服务器加密直发
          </span>
          <div className="rx-mail-toolbar-group">
            <button type="button" className="rx-mail-btn" onClick={onClose}>
              取消
            </button>
            <button
              type="button"
              className="rx-mail-btn rx-mail-btn--primary"
              disabled={sending}
              onClick={() => void handleSend()}
            >
              <Icon name="send" size={14} />
              <span>{sending ? '发送中…' : '发送邮件'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
