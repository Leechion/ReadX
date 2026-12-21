import { authenticatedFetch, request } from './client';
import type { WorkbenchData } from '../lib/researchWorkbench';

export type MailSecurity = 'tls' | 'starttls' | 'none';
export type MailAuthMode = 'password' | 'xoauth2';

export interface MailProviderPreset {
  id: string;
  name: string;
  category: 'university' | 'work' | 'personal' | 'custom' | string;
  badge: string;
  color: string;
  domains: string[];
  imapHost: string;
  imapPort: number;
  imapSecurity: MailSecurity;
  smtpHost: string;
  smtpPort: number;
  smtpSecurity: MailSecurity;
  recommendedAuth: MailAuthMode;
  supportsXoauth2: boolean;
  needsImapId: boolean;
  authGuide: string;
}

export interface MailInferredConfig {
  provider: string;
  imapHost: string;
  imapPort: number;
  imapSecurity: MailSecurity;
  smtpHost: string;
  smtpPort: number;
  smtpSecurity: MailSecurity;
  authMode: MailAuthMode;
  hint: string;
}

export interface MailFolderInfo {
  name: string;
  displayName: string;
  role: 'inbox' | 'sent' | 'drafts' | 'trash' | 'junk' | 'archive' | 'other' | string;
  delimiter: string;
}

export interface MailAccount {
  id: string;
  provider: string;
  displayName: string;
  email: string;
  username: string;
  authMode: MailAuthMode;
  hasSecret: boolean;
  hasOauthRefresh?: boolean;
  oauthClientId?: string;
  oauthTokenUrl?: string;
  oauthExpiresAt?: number;
  imapHost: string;
  imapPort: number;
  imapSecurity: MailSecurity;
  smtpHost: string;
  smtpPort: number;
  smtpSecurity: MailSecurity;
  signature: string;
  color: string;
  folders: MailFolderInfo[];
  lastSyncedAt: string;
  lastError: string;
  createdAt: string;
  updatedAt: string;
  unreadCount: number;
  totalCount: number;
}

export interface MailAccountSaveInput {
  provider: string;
  displayName: string;
  email: string;
  username: string;
  authMode: MailAuthMode;
  secret: string;
  imapHost: string;
  imapPort: number;
  imapSecurity: MailSecurity;
  smtpHost: string;
  smtpPort: number;
  smtpSecurity: MailSecurity;
  signature: string;
  color: string;
  oauthClientId?: string;
  oauthClientSecret?: string;
  oauthRefreshToken?: string;
  oauthTokenUrl?: string;
}

export interface MailTestResult {
  ok: boolean;
  imapOk: boolean;
  imapMessage: string;
  smtpOk: boolean;
  smtpMessage: string;
  folders: MailFolderInfo[];
  latencyMs: number;
}

export interface MailAttachmentMeta {
  filename: string;
  contentType: string;
  size: number;
}

export interface ExtractedArxivPaper {
  arxivId: string;
  title: string;
  authors: string[];
  summary: string;
  absUrl: string;
  pdfUrl: string;
}

export interface SuggestedMailTodo {
  id: string;
  title: string;
  priority: 'high' | 'medium' | 'low' | string;
  due: string;
  notes: string;
  kind: 'arxiv' | 'review' | 'deadline' | 'mail' | string;
}

export interface MailAcademicInsights {
  category: 'arxiv_digest' | 'peer_review' | 'deadline_notice' | 'academic_pdf' | 'general' | string;
  isArxivDigest: boolean;
  isPeerReview: boolean;
  reviewVenue: string;
  inferredDueDate: string;
  arxivPapers: ExtractedArxivPaper[];
  reviewActionItems: string[];
  pdfAttachments: Array<{
    index: number;
    filename: string;
    contentType: string;
    size: number;
  }>;
  suggestedTodos: SuggestedMailTodo[];
}

export interface MailTriageState {
  autoTriaged?: boolean;
  triagedAt?: string;
  category?: string;
  convertedToWorkbench?: boolean;
  convertedTodoCount?: number;
  importedToLibrary?: boolean;
  importedCount?: number;
}

export interface MailMessageSummary {
  id: string;
  accountId: string;
  accountEmail: string;
  accountName: string;
  accountColor: string;
  accountProvider: string;
  folder: string;
  folderRole: string;
  uid: number;
  messageId: string;
  subject: string;
  senderName: string;
  senderEmail: string;
  toAddrs: string;
  ccAddrs: string;
  dateHeader: string;
  sentAt: string;
  snippet: string;
  isRead: boolean;
  isStarred: boolean;
  hasAttachments: boolean;
  attachments: MailAttachmentMeta[];
  triageState?: MailTriageState;
}

export interface MailMessageDetail extends MailMessageSummary {
  bodyText: string;
  bodyHtml: string;
  insights?: MailAcademicInsights;
}

export interface MailSyncResult {
  ok: boolean;
  inserted: number;
  updatedFlags: number;
  folders: MailFolderInfo[];
  syncedAt: string;
  account?: MailAccount;
}

export interface SendMailInput {
  accountId: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  bodyText: string;
  bodyHtml?: string;
  inReplyTo?: string;
  references?: string;
}

export interface PersonalAgentConfig {
  enabled: boolean;
  autoSyncMail: boolean;
  mailSyncIntervalSec: number;
  autoTriageMail: boolean;
  autoCreateWorkbenchTodos: boolean;
  autoImportArxivPdf: boolean;
  dueTodoReminder: boolean;
  desktopNotifications: boolean;
}

export const mailApi = {
  getPresets: (email?: string, signal?: AbortSignal) => {
    const qs = email ? `?email=${encodeURIComponent(email)}` : '';
    return request<{ presets: MailProviderPreset[]; inferred?: MailInferredConfig | null }>(
      `/v1/mail/presets${qs}`,
      { signal },
    );
  },

  listAccounts: (signal?: AbortSignal) =>
    request<{ accounts: MailAccount[] }>('/v1/mail/accounts', { signal }),

  createAccount: (input: MailAccountSaveInput) =>
    request<{ account: MailAccount }>('/v1/mail/accounts', {
      method: 'POST',
      body: input,
    }),

  updateAccount: (id: string, input: MailAccountSaveInput) =>
    request<{ account: MailAccount }>(`/v1/mail/accounts/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: input,
    }),

  deleteAccount: (id: string) =>
    request<{ ok: boolean; deletedId: string }>(`/v1/mail/accounts/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  testAccount: (
    input: Partial<MailAccountSaveInput> & {
      accountId?: string;
      email: string;
      imapHost: string;
      smtpHost: string;
    },
  ) =>
    request<MailTestResult>('/v1/mail/accounts/test', {
      method: 'POST',
      body: input,
    }),

  syncAccount: (id: string, opts?: { folder?: string; limit?: number }) =>
    request<MailSyncResult>(`/v1/mail/accounts/${encodeURIComponent(id)}/sync`, {
      method: 'POST',
      body: opts ?? {},
    }),

  listMessages: (
    params: {
      accountId?: string;
      folderRole?: string;
      folder?: string;
      unreadOnly?: boolean;
      starredOnly?: boolean;
      q?: string;
      limit?: number;
      offset?: number;
    },
    signal?: AbortSignal,
  ) => {
    const sp = new URLSearchParams();
    if (params.accountId) sp.set('accountId', params.accountId);
    if (params.folderRole) sp.set('folderRole', params.folderRole);
    if (params.folder) sp.set('folder', params.folder);
    if (params.unreadOnly) sp.set('unreadOnly', 'true');
    if (params.starredOnly) sp.set('starredOnly', 'true');
    if (params.q) sp.set('q', params.q);
    if (params.limit != null) sp.set('limit', String(params.limit));
    if (params.offset != null) sp.set('offset', String(params.offset));
    const qs = sp.toString();
    return request<{ messages: MailMessageSummary[] }>(`/v1/mail/messages${qs ? `?${qs}` : ''}`, {
      signal,
    });
  },

  getMessage: (id: string, signal?: AbortSignal) =>
    request<{ message: MailMessageDetail }>(`/v1/mail/messages/${encodeURIComponent(id)}`, {
      signal,
    }),

  getInsights: (id: string, signal?: AbortSignal) =>
    request<{ ok: boolean; messageId: string; insights: MailAcademicInsights; triageState?: MailTriageState }>(
      `/v1/mail/messages/${encodeURIComponent(id)}/insights`,
      { signal },
    ),

  downloadAttachment: async (messageId: string, idx: number, filename: string) => {
    const resp = await authenticatedFetch(
      `/v1/mail/messages/${encodeURIComponent(messageId)}/attachments/${idx}`,
    );
    if (!resp.ok) {
      throw new Error(`下载附件失败 (HTTP ${resp.status})`);
    }
    const blob = await resp.blob();
    const objUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = objUrl;
    a.download = filename || `attachment-${idx}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(objUrl), 5000);
  },

  importToLibrary: (
    messageId: string,
    opts?: {
      attachmentIndex?: number;
      attachmentIndices?: number[];
      allPdf?: boolean;
      arxivIds?: string[];
      urls?: string[];
    },
  ) =>
    request<{
      ok: boolean;
      messageId: string;
      importedCount: number;
      imported: Array<{ name?: string; existing?: boolean; document?: { key?: string; title?: string } }>;
      errors: string[];
    }>(`/v1/mail/messages/${encodeURIComponent(messageId)}/import-library`, {
      method: 'POST',
      body: opts ?? {},
    }),

  sendToWorkbench: (
    messageId: string,
    opts?: {
      todos?: SuggestedMailTodo[];
      includeDeadline?: boolean;
      customTitle?: string;
      priority?: string;
      due?: string;
    },
  ) =>
    request<{
      ok: boolean;
      addedTodoCount: number;
      addedTodos: unknown[];
      addedDeadline?: unknown;
      state: WorkbenchData;
    }>(`/v1/mail/messages/${encodeURIComponent(messageId)}/to-workbench`, {
      method: 'POST',
      body: opts ?? {},
    }),

  patchMessage: (id: string, patch: { isRead?: boolean; isStarred?: boolean; syncRemote?: boolean }) =>
    request<{ ok: boolean; id: string; isRead: boolean; isStarred: boolean; remoteSynced: boolean }>(
      `/v1/mail/messages/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        body: patch,
      },
    ),

  deleteMessage: (id: string, remote = false) =>
    request<{ ok: boolean; deletedId: string; remoteDeleted: boolean }>(
      `/v1/mail/messages/${encodeURIComponent(id)}?remote=${remote ? 'true' : 'false'}`,
      { method: 'DELETE' },
    ),

  sendMail: (input: SendMailInput) =>
    request<{ ok: boolean; id: string; messageId: string; sentAt: string }>('/v1/mail/send', {
      method: 'POST',
      body: input,
    }),

  getPersonalAgentConfig: () =>
    request<{ ok: boolean; botId: string; botName: string; config: PersonalAgentConfig }>(
      '/v1/personal-agent/config',
    ),

  savePersonalAgentConfig: (config: PersonalAgentConfig) =>
    request<{ ok: boolean; config: PersonalAgentConfig }>('/v1/personal-agent/config', {
      method: 'PUT',
      body: config,
    }),

  triageNow: () =>
    request<{
      ok: boolean;
      syncedAccounts: number;
      newlyInserted: number;
      triagedAcademicCount: number;
      triagedAcademic: string[];
      autoCreatedTodos: number;
      autoImportedDocs: number;
    }>('/v1/personal-agent/triage-now', { method: 'POST', body: {} }),
};
