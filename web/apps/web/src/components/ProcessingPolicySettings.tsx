import { useEffect, useId, useState } from 'react';
import '../styles/components/ai-settings.css';
import { request } from '../api/client';
import { Button, Chip, DisclosureCard, Field, Select } from './ui/Primitives';

type Mode = 'ask' | 'deny' | 'allow';
interface Policy {
  revision: number;
  library: Mode;
  documents: Record<string, Mode>;
  projects: Record<string, Mode>;
  shelves: Record<string, Mode>;
  restoredAt?: string;
}

const MODE_LABELS: Record<Mode, string> = {
  ask: '逐次确认',
  deny: '禁止发送',
  allow: '允许发送',
};

const choices = (
  <>
    <option value="ask">每次发送前确认</option>
    <option value="deny">禁止外部发送（敏感材料）</option>
    <option value="allow">允许发送，不逐次询问</option>
  </>
);

export function ProcessingPolicySettings() {
  const [policy, setPolicy] = useState<Policy | null>(null);
  const [scope, setScope] = useState('library');
  const [key, setKey] = useState('');
  const [mode, setMode] = useState<Mode>('ask');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [documents, setDocuments] = useState<{ key: string; title: string }[]>([]);
  const [projects, setProjects] = useState<{ id: string; title: string }[]>([]);
  const [shelves, setShelves] = useState<{ id: string; name: string }[]>([]);
  const idPrefix = useId();

  useEffect(() => {
    void request<Policy>('/v1/processing/policy').then(setPolicy).catch((error) => setNotice(String(error)));
  }, []);

  useEffect(() => {
    void request<{ documents: { key: string; title: string }[] }>('/v1/documents')
      .then((result) => setDocuments(result.documents))
      .catch((error) => setNotice(String(error)));
    void request<{ projects: { id: string; title: string }[] }>('/v1/latex/projects')
      .then((result) => setProjects(result.projects))
      .catch((error) => setNotice(String(error)));
    void request<{ categories: { id: string; name: string }[] }>('/v1/categories')
      .then((result) => setShelves(result.categories))
      .catch((error) => setNotice(String(error)));
  }, []);

  const save = async () => {
    setBusy(true);
    try {
      const saved = await request<Policy>('/v1/processing/policy', {
        method: 'PATCH',
        body: { scope, key: key.trim(), mode },
      });
      setPolicy(saved);
      setNotice('权限已保存；原有授权失效，受控在途处理已请求取消。');
    } catch (error) {
      setNotice(String(error));
    } finally {
      setBusy(false);
    }
  };

  const libraryMode: Mode = policy?.library ?? 'ask';
  const docRules = policy ? Object.entries(policy.documents) : [];
  const projectRules = policy ? Object.entries(policy.projects) : [];
  const shelfRules = policy ? Object.entries(policy.shelves) : [];

  return (
    <section className="ai-card flex flex-col gap-3">
      <header className="flex items-center justify-between gap-2">
        <span>外部服务与材料发送权限</span>
        <Chip tone={libraryMode === 'deny' ? 'bad' : libraryMode === 'allow' ? 'good' : 'warn'}>
          整库：{libraryMode === 'deny' ? '禁止发送' : libraryMode === 'allow' ? '允许发送' : '每次确认'}
        </Chip>
      </header>
      {policy?.restoredAt ? (
        <p role="status" className="text-xs text-warn">
          刚从备份恢复：禁止规则已保留，原先允许发送的规则已改为每次确认。请核对当前服务后重新保存所需权限。
        </p>
      ) : null}
      <p className="ai-hint">
        默认逐次确认。禁止规则优先；单篇允许不能覆盖整库禁止。API Key 或本机 CLI 登录不等于授权发送材料。本地代理／CLI 仍可能联网。
      </p>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <Field label="范围" htmlFor={`${idPrefix}-scope`}>
          <Select
            id={`${idPrefix}-scope`}
            value={scope}
            disabled={busy}
            onChange={(event) => {
              setScope(event.target.value);
              setKey('');
            }}
          >
            <option value="library">整个书库</option>
            <option value="shelf">书架／分类</option>
            <option value="document">指定论文</option>
            <option value="project">LaTeX 项目</option>
          </Select>
        </Field>
        {scope !== 'library' ? (
          <Field label="选择对象" htmlFor={`${idPrefix}-target`}>
            <Select
              id={`${idPrefix}-target`}
              value={key}
              disabled={busy}
              onChange={(event) => setKey(event.target.value)}
            >
              <option value="">请选择</option>
              {scope === 'shelf'
                ? shelves.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)
                : scope === 'document'
                  ? documents.map((item) => <option key={item.key} value={item.key}>{item.title}</option>)
                  : projects.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
            </Select>
          </Field>
        ) : null}
        <Field label="处理方式" htmlFor={`${idPrefix}-mode`}>
          <Select
            id={`${idPrefix}-mode`}
            value={mode}
            disabled={busy}
            onChange={(event) => setMode(event.target.value as Mode)}
          >
            {choices}
          </Select>
        </Field>
      </div>
      <div className="flex items-center gap-2">
        <Button variant="primary" disabled={busy || (scope !== 'library' && !key.trim())} onClick={() => void save()}>
          {busy ? '保存中…' : '保存权限'}
        </Button>
      </div>
      {docRules.length > 0 ? (
        <DisclosureCard title="论文规则" badge={<Chip tone="mute">{docRules.length}</Chip>}>
          <ul className="m-0 pl-4 text-xs text-ink-soft space-y-1">
            {docRules.map(([id, value]) => (
              <li key={id}>
                {documents.find((item) => item.key === id)?.title || '已移除文献'}：{MODE_LABELS[value]}
              </li>
            ))}
          </ul>
        </DisclosureCard>
      ) : null}
      {projectRules.length > 0 ? (
        <DisclosureCard title="项目规则" badge={<Chip tone="mute">{projectRules.length}</Chip>}>
          <ul className="m-0 pl-4 text-xs text-ink-soft space-y-1">
            {projectRules.map(([id, value]) => (
              <li key={id}>
                {projects.find((item) => item.id === id)?.title || '已移除项目'}：{MODE_LABELS[value]}
              </li>
            ))}
          </ul>
        </DisclosureCard>
      ) : null}
      {shelfRules.length > 0 ? (
        <DisclosureCard title="书架规则" badge={<Chip tone="mute">{shelfRules.length}</Chip>}>
          <ul className="m-0 pl-4 text-xs text-ink-soft space-y-1">
            {shelfRules.map(([id, value]) => (
              <li key={id}>
                {shelves.find((item) => item.id === id)?.name || '已移除书架'}：{MODE_LABELS[value]}
              </li>
            ))}
          </ul>
        </DisclosureCard>
      ) : null}
      <p className="ai-hint">删除禁止发送的书架会将禁止规则保留到原成员论文；不会因移除分类而自动授权外发。</p>
      {notice ? <p role="status" className="ai-result">{notice}</p> : null}
    </section>
  );
}
