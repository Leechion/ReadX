import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectLabel,
  SelectList,
  SelectTrigger,
  SelectValue,
} from '@ui-sdk/react/select';
import type {
  DSComputeNode,
  DSComputeNodeSaveInput,
  DSGroupPreflightResult,
  DSPathMode,
  DSRosterSnapshot,
  DocumentSummary,
  ResearchBot,
} from '@cbct/shared';
import { api, type ResearchIdea } from '../../../../api/client';
import { BotMark } from '../CharacterMark';
import {
  LabBorderBeam,
  LabMatrixPulse,
  LabThinkingOrb,
} from '../leibox/LabLeiBoxKit';
import { Icon } from '../leibox/liquid-glass/controls/Icon';

type InceptionStepKey = 'topic' | 'refs' | 'compute' | 'path' | 'launch';
type GeneralStepKey = 'members' | 'mode';
type AnyStepKey = InceptionStepKey | GeneralStepKey;
type MorphState = 'collapsed' | 'opening-v' | 'open' | 'closing-h';

interface SpringScalar {
  value: number;
  target: number;
  velocity: number;
  stiffness: number;
  damping: number;
}

interface KnollStepMeta {
  key: AnyStepKey;
  indexLabel: string;
  label: string;
  kicker: string;
  desc: string;
  words: string[];
  art: 'topic' | 'refs' | 'compute' | 'path' | 'launch' | 'members' | 'mode';
}

/* Pure white architectural inline SVG artwork — zero dark fills, zero remote assets */
const STEP_ARTWORK: Record<KnollStepMeta['art'], string> = {
  topic: `<svg viewBox="0 0 600 116" xmlns="http://www.w3.org/2000/svg" preserveAspectRatio="xMidYMid slice"><defs><linearGradient id="kw-t" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#ffffff"/><stop offset="100%" stop-color="#f0fdf4"/></linearGradient></defs><rect width="600" height="116" fill="url(#kw-t)"/><rect x="348" y="16" width="212" height="78" rx="12" fill="#ffffff" stroke="#d1fae5" stroke-width="1.2"/><circle cx="508" cy="55" r="22" fill="#ecfdf5" stroke="#a7f3d0" stroke-width="1.2"/><line x1="366" y1="44" x2="462" y2="44" stroke="#10b981" stroke-width="2.2" stroke-linecap="round"/><line x1="366" y1="62" x2="438" y2="62" stroke="#cbd5e1" stroke-width="2" stroke-linecap="round"/></svg>`,
  refs: `<svg viewBox="0 0 600 116" xmlns="http://www.w3.org/2000/svg" preserveAspectRatio="xMidYMid slice"><rect width="600" height="116" fill="#f8fafc"/><rect x="356" y="16" width="128" height="84" rx="10" fill="#ffffff" stroke="#cbd5e1" stroke-width="1.2"/><rect x="374" y="22" width="128" height="84" rx="10" fill="#ecfdf5" stroke="#34d399" stroke-width="1.3"/><line x1="392" y1="46" x2="476" y2="46" stroke="#059669" stroke-width="2.1" stroke-linecap="round"/><line x1="392" y1="64" x2="462" y2="64" stroke="#94a3b8" stroke-width="1.8" stroke-linecap="round"/><circle cx="534" cy="58" r="20" fill="#ffffff" stroke="#10b981" stroke-width="1.4"/><path d="M534 66V50M528 56l6-6 6 6" fill="none" stroke="#059669" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  compute: `<svg viewBox="0 0 600 116" xmlns="http://www.w3.org/2000/svg" preserveAspectRatio="xMidYMid slice"><rect width="600" height="116" fill="#f8fafc"/><g stroke="#cbd5e1" fill="none" stroke-width="1"><circle cx="480" cy="58" r="46"/><circle cx="480" cy="58" r="30"/><circle cx="480" cy="58" r="14"/><line x1="416" y1="58" x2="544" y2="58"/><line x1="480" y1="6" x2="480" y2="110"/></g><circle cx="510" cy="34" r="5.5" fill="#059669"/><rect x="344" y="30" width="58" height="56" rx="10" fill="#ffffff" stroke="#cbd5e1" stroke-width="1.2"/></svg>`,
  path: `<svg viewBox="0 0 600 116" xmlns="http://www.w3.org/2000/svg" preserveAspectRatio="xMidYMid slice"><rect width="600" height="116" fill="#f8fafc"/><rect x="352" y="16" width="208" height="22" rx="7" fill="#ffffff" stroke="#e2e8f0"/><rect x="372" y="47" width="188" height="22" rx="7" fill="#ecfdf5" stroke="#34d399"/><rect x="352" y="78" width="208" height="22" rx="7" fill="#ffffff" stroke="#e2e8f0"/><circle cx="388" cy="58" r="4.5" fill="#059669"/></svg>`,
  launch: `<svg viewBox="0 0 600 116" xmlns="http://www.w3.org/2000/svg" preserveAspectRatio="xMidYMid slice"><rect width="600" height="116" fill="#ffffff"/><path d="M290 94 C365 20, 465 98, 566 18" fill="none" stroke="#059669" stroke-width="2.2"/><path d="M290 106 C375 38, 460 108, 566 42" fill="none" stroke="#cbd5e1" stroke-width="1.3"/><circle cx="488" cy="52" r="12" fill="#ecfdf5" stroke="#059669" stroke-width="1.5"/></svg>`,
  members: `<svg viewBox="0 0 600 116" xmlns="http://www.w3.org/2000/svg" preserveAspectRatio="xMidYMid slice"><rect width="600" height="116" fill="#f8fafc"/><circle cx="426" cy="58" r="22" fill="#ffffff" stroke="#cbd5e1" stroke-width="1.4"/><circle cx="468" cy="58" r="22" fill="#ecfdf5" stroke="#34d399" stroke-width="1.4"/><circle cx="510" cy="58" r="22" fill="#ffffff" stroke="#cbd5e1" stroke-width="1.4"/></svg>`,
  mode: `<svg viewBox="0 0 600 116" xmlns="http://www.w3.org/2000/svg" preserveAspectRatio="xMidYMid slice"><rect width="600" height="116" fill="#f8fafc"/><polygon points="396,94 468,18 540,94" fill="#ecfdf5" stroke="#34d399" stroke-width="1.4"/><circle cx="468" cy="64" r="12" fill="#059669"/></svg>`,
};

const RESEARCH_STEPS: KnollStepMeta[] = [
  {
    key: 'topic',
    indexLabel: '01',
    label: '研究课题',
    kicker: 'Step 01 · Topic & Team',
    desc: 'Lock research goal, idea seed and 7-Bot squad',
    words: ['Lock', 'research', 'goal,', 'idea', 'seed', 'and', '7-Bot', 'squad'],
    art: 'topic',
  },
  {
    key: 'refs',
    indexLabel: '02',
    label: '参考文献',
    kicker: 'Step 02 · References & Upload',
    desc: 'Select ReadX library papers or upload local PDFs',
    words: ['Select', 'ReadX', 'library', 'papers', 'or', 'upload', 'PDFs'],
    art: 'refs',
  },
  {
    key: 'compute',
    indexLabel: '03',
    label: '算力与显卡',
    kicker: 'Step 03 · Compute & GPU',
    desc: 'Select local or encrypted SSH GPU node',
    words: ['Select', 'local', 'or', 'encrypted', 'SSH', 'GPU', 'node'],
    art: 'compute',
  },
  {
    key: 'path',
    indexLabel: '04',
    label: '项目路径',
    kicker: 'Step 04 · Project Path',
    desc: 'Bind code repository, commands and frozen zone',
    words: ['Bind', 'code', 'repository,', 'commands', 'and', 'frozen', 'zone'],
    art: 'path',
  },
  {
    key: 'launch',
    indexLabel: '05',
    label: '预检与创建',
    kicker: 'Step 05 · Preflight & Launch',
    desc: 'Verify environment contract and launch Lab',
    words: ['Verify', 'environment', 'contract', 'and', 'launch', 'Lab'],
    art: 'launch',
  },
];

const GENERAL_STEPS: KnollStepMeta[] = [
  {
    key: 'members',
    indexLabel: '01',
    label: '群名与成员',
    kicker: 'Step 01 · Members',
    desc: 'Name room and assemble collaborating bots',
    words: ['Name', 'room', 'and', 'assemble', 'collaborating', 'bots'],
    art: 'members',
  },
  {
    key: 'mode',
    indexLabel: '02',
    label: '回复与统筹',
    kicker: 'Step 02 · Orchestration',
    desc: 'Choose coordinator or round-robin reply mode',
    words: ['Choose', 'coordinator', 'or', 'round-robin', 'reply', 'mode'],
    art: 'mode',
  },
];

const PATH_MODE_META: Array<{
  id: DSPathMode;
  title: string;
  tag: string;
  forKind: 'local' | 'remote' | 'both';
}> = [
  { id: 'local_only', title: '模式 A · 本机项目路径', tag: '本机默认', forKind: 'local' },
  { id: 'remote_direct', title: '模式 B · 远端服务器路径直连', tag: '远端推荐', forKind: 'remote' },
  { id: 'local_sync_remote', title: '模式 C · 本机改码 + 远端同步跑卡', tag: '混合协同', forKind: 'remote' },
  { id: 'none', title: '模式 D · 暂不绑定代码仓', tag: '纯调研/方案', forKind: 'both' },
];

const GOAL_STAGE_OPTIONS = [
  { value: 'ideation', label: '仅构思高价值创新点（含查重与审稿预审）' },
  { value: 'survey_and_plan', label: '文献调研 + 创新点 + 完整实验方案' },
  { value: 'experiment_only', label: '直达实测结果与三线表汇总' },
  { value: 'manuscript_draft', label: '全流程直达论文初稿' },
];

const AUTOPILOT_OPTIONS = [
  { value: 'full_auto', label: '全自动巡航' },
  { value: 'milestone_gate', label: '关键节点审批确认' },
];

const RESEARCH_SQUAD_ROLES: Array<{ key: string; name: string; role: string }> = [
  { key: 'chief', name: 'Chief', role: '总管统筹' },
  { key: 'scout', name: 'Scout', role: '文献侦察' },
  { key: 'architect', name: 'Architect', role: '方案架构' },
  { key: 'engineer', name: 'Engineer', role: '代码实验' },
  { key: 'runner', name: 'Runner', role: '算力管家' },
  { key: 'critic', name: 'Critic', role: '审稿质检' },
  { key: 'writer', name: 'Writer', role: '论文执笔' },
];

const AUTH_KIND_OPTIONS = [
  { value: 'key_path', label: '本机 SSH 私钥文件路径' },
  { value: 'secret_key', label: '粘贴私钥（AES-256-GCM 加密库）' },
  { value: 'secret_password', label: 'SSH 密码（AES-256-GCM 加密库）' },
  { value: 'ssh_agent', label: '使用本机 SSH Agent' },
];

const REPLY_MODE_OPTIONS = [
  { value: 'admin', label: '由管理员统筹' },
  { value: 'everyone', label: '全员依次回应' },
];

function makeSpring(value: number, stiffness: number, damping: number): SpringScalar {
  return { value, target: value, velocity: 0, stiffness, damping };
}

/* Solid White Non-Glass Controls (Zero WebGL / Zero Glass Backdrop) */

function SolidButton({
  children,
  variant = 'secondary',
  size = 'md',
  className = '',
  icon,
  disabled,
  type = 'button',
  ...rest
}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'secondary' | 'danger' | 'icon';
  size?: 'sm' | 'md';
  icon?: ReactNode;
}) {
  return (
    <button
      type={type}
      disabled={disabled}
      className={`dsb-solid-btn is-${variant} is-${size} ${className}`}
      {...rest}
    >
      {icon}
      {children}
    </button>
  );
}

function SolidInput({
  value,
  onValueChange,
  placeholder,
  size = 'md',
  type = 'text',
  start,
  clearable = true,
  autoFocus,
  className = '',
}: {
  value: string;
  onValueChange: (next: string) => void;
  placeholder?: string;
  size?: 'sm' | 'md';
  type?: string;
  start?: ReactNode;
  clearable?: boolean;
  autoFocus?: boolean;
  className?: string;
}) {
  return (
    <div className={`dsb-solid-input-wrap is-${size} ${className}`}>
      {start && <span className="dsb-solid-input-start">{start}</span>}
      <input
        type={type}
        autoFocus={autoFocus}
        className="dsb-solid-input"
        value={value}
        onChange={(e) => onValueChange(e.target.value)}
        placeholder={placeholder}
      />
      {clearable && value.length > 0 && (
        <button
          type="button"
          className="dsb-solid-input-clear"
          aria-label="清空"
          onClick={() => onValueChange('')}
        >
          <Icon name="close" size={12} />
        </button>
      )}
    </div>
  );
}

function SolidSelect({
  label,
  value,
  onValueChange,
  options,
}: {
  label: string;
  value: string;
  onValueChange: (next: string | null) => void;
  options: Array<{ value: string; label: string }>;
}) {
  return (
    <Select value={value} onValueChange={(next: unknown) => onValueChange((next as string | null) ?? null)}>
      <div className="dsb-solid-select-field">
        <SelectLabel className="bt-field-label">{label}</SelectLabel>
        <SelectTrigger className="dsb-solid-select-trigger">
          <SelectValue />
          <Icon name="chevron-down" size={14} className="dsb-solid-select-chev" />
        </SelectTrigger>
      </div>
      <SelectContent sideOffset={6} className="dsb-solid-select-content">
        <SelectList className="dsb-solid-select-list">
          {options.map((opt) => (
            <SelectItem key={opt.value} value={opt.value} className="dsb-solid-select-item">
              <span>{opt.label}</span>
              {opt.value === value && <Icon name="check" size={13} className="dsb-solid-select-check" />}
            </SelectItem>
          ))}
        </SelectList>
      </SelectContent>
    </Select>
  );
}

function SolidCheckbox({
  checked,
  onChange,
  label,
  circle = false,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label?: string;
  circle?: boolean;
}) {
  const id = useId();
  return (
    <span className="dsb-solid-check-wrap">
      <button
        id={id}
        type="button"
        role="checkbox"
        aria-checked={checked}
        className={`dsb-solid-checkbox ${checked ? 'is-on' : ''} ${circle ? 'is-circle' : ''}`}
        onClick={() => onChange(!checked)}
      >
        {checked && <Icon name="check" size={11} strokeWidth={2.6} />}
      </button>
      {label && (
        <label htmlFor={id} className="dsb-solid-check-label">
          {label}
        </label>
      )}
    </span>
  );
}

export function ComputeNodeEditorDrawer({
  initialNode,
  onSaved,
  onCancel,
}: {
  initialNode?: DSComputeNode | null;
  onSaved: (node: DSComputeNode) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState(initialNode?.name ?? '');
  const [host, setHost] = useState(initialNode?.host ?? '');
  const [port, setPort] = useState(String(initialNode?.port || 22));
  const [sshUser, setSshUser] = useState(initialNode?.sshUser ?? '');
  const [proxyJump, setProxyJump] = useState(initialNode?.proxyJump ?? '');
  const [authKind, setAuthKind] = useState<'key_path' | 'secret_key' | 'secret_password' | 'ssh_agent'>(
    (initialNode?.authKind as 'key_path' | 'secret_key' | 'secret_password' | 'ssh_agent') || 'key_path',
  );
  const [authRef, setAuthRef] = useState(initialNode?.authRef || '~/.ssh/id_ed25519');
  const [secretValue, setSecretValue] = useState('');
  const [envInitCmd, setEnvInitCmd] = useState(initialNode?.envInitCmd ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const handleSave = async (andProbe: boolean) => {
    if (!host.trim() || !sshUser.trim() || saving) {
      setError('请填写服务器 Host 与 SSH 用户名');
      return;
    }
    setSaving(true);
    setError('');
    try {
      const payload: DSComputeNodeSaveInput = {
        id: initialNode?.id,
        name: name.trim() || `${sshUser.trim()}@${host.trim()}`,
        kind: 'remote_ssh',
        host: host.trim(),
        port: Number(port) || 22,
        sshUser: sshUser.trim(),
        proxyJump: proxyJump.trim(),
        authKind,
        authRef: authKind === 'key_path' ? authRef.trim() : '',
        secretValue: authKind === 'secret_key' || authKind === 'secret_password' ? secretValue : undefined,
        envInitCmd: envInitCmd.trim(),
      };
      const saved = await api.researchbotSaveComputeNode(payload);
      let finalNode = saved.node;
      if (andProbe) {
        try {
          const probed = await api.researchbotProbeComputeNode(saved.node.id);
          finalNode = probed.node;
        } catch (probeErr) {
          setError(`服务器已保存，但探测失败：${probeErr instanceof Error ? probeErr.message : '连接超时'}`);
          onSaved(finalNode);
          setSaving(false);
          return;
        }
      }
      onSaved(finalNode);
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存服务器失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="dsb-knoll-server-drawer">
      <div className="dsb-inc-server-drawer-head">
        <span>{initialNode ? '编辑远程 GPU 服务器' : '新增远程 GPU 服务器（AES-256-GCM 静态加密）'}</span>
        <SolidButton size="sm" onClick={onCancel}>
          收起
        </SolidButton>
      </div>
      <div className="dsb-inc-grid-2">
        <div className="bt-field">
          <span className="bt-field-label">服务器别名</span>
          <SolidInput size="sm" value={name} onValueChange={setName} placeholder="如：Lab-4x4090-Node01" />
        </div>
        <div className="bt-field">
          <span className="bt-field-label">SSH 用户名 *</span>
          <SolidInput size="sm" value={sshUser} onValueChange={setSshUser} placeholder="如：ubuntu / root / lab" />
        </div>
        <div className="bt-field">
          <span className="bt-field-label">服务器 Host / IP *</span>
          <SolidInput size="sm" value={host} onValueChange={setHost} placeholder="如：10.16.22.88 或 gpu.lab.edu" />
        </div>
        <div className="bt-field">
          <span className="bt-field-label">SSH 端口</span>
          <SolidInput size="sm" value={port} onValueChange={setPort} placeholder="22" clearable={false} />
        </div>
      </div>

      <div className="dsb-inc-grid-2">
        <div className="bt-field">
          <span className="bt-field-label">跳板机 ProxyJump（选填）</span>
          <SolidInput size="sm" value={proxyJump} onValueChange={setProxyJump} placeholder="如：jumpuser@bastion.edu.cn:22" />
        </div>
        <SolidSelect
          label="认证方式"
          value={authKind}
          onValueChange={(next) => {
            if (next) setAuthKind(next as 'key_path' | 'secret_key' | 'secret_password' | 'ssh_agent');
          }}
          options={AUTH_KIND_OPTIONS}
        />
      </div>

      {authKind === 'key_path' && (
        <div className="bt-field">
          <span className="bt-field-label">本机私钥路径</span>
          <SolidInput size="sm" value={authRef} onValueChange={setAuthRef} placeholder="~/.ssh/id_ed25519" />
        </div>
      )}
      {authKind === 'secret_key' && (
        <label className="bt-field">
          <span className="bt-field-label">私钥内容（PEM，仅内存解密）</span>
          <textarea
            className="dsb-knoll-textarea"
            rows={2}
            value={secretValue}
            onChange={(e) => setSecretValue(e.target.value)}
            placeholder={initialNode?.hasSecret ? '已保存加密私钥，留空保持不变…' : '-----BEGIN OPENSSH PRIVATE KEY-----'}
          />
        </label>
      )}
      {authKind === 'secret_password' && (
        <div className="bt-field">
          <span className="bt-field-label">SSH 密码（AES-256-GCM 加密存储）</span>
          <SolidInput
            size="sm"
            type="password"
            value={secretValue}
            onValueChange={setSecretValue}
            placeholder={initialNode?.hasSecret ? '已保存加密密码，留空保持不变…' : '输入 SSH 登录密码'}
          />
        </div>
      )}

      <div className="bt-field">
        <span className="bt-field-label">远端运行环境前缀（选填）</span>
        <SolidInput
          size="sm"
          value={envInitCmd}
          onValueChange={setEnvInitCmd}
          placeholder="如：source ~/miniconda3/etc/profile.d/conda.sh && conda activate torch24"
        />
      </div>

      {error && <div className="bt-error">{error}</div>}

      <div className="dsb-inc-server-drawer-foot">
        <SolidButton size="sm" disabled={saving} onClick={() => void handleSave(false)}>
          仅保存
        </SolidButton>
        <SolidButton variant="primary" size="sm" disabled={saving} onClick={() => void handleSave(true)}>
          {saving ? '连接探测中…' : '保存并探测 GPU'}
        </SolidButton>
      </div>
    </div>
  );
}

/**
 * Reusable Compute Server Pool panel for SettingsConsole ("算力服务器" tab).
 */
export function ComputeNodesSettingsPanel({
  nodes,
  onRefresh,
}: {
  nodes: DSComputeNode[];
  onRefresh: () => void;
}) {
  const [editing, setEditing] = useState<DSComputeNode | null>(null);
  const [creating, setCreating] = useState(false);
  const [probingId, setProbingId] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState('');

  const handleProbe = async (id: string) => {
    setProbingId(id);
    setStatusMsg('');
    try {
      const res = await api.researchbotProbeComputeNode(id);
      setStatusMsg(`已探测 ${res.node.name}：${res.node.lastHardware?.summary || '就绪'}`);
      onRefresh();
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : '探测失败');
    } finally {
      setProbingId(null);
    }
  };

  return (
    <div className="dsb-inc-settings-wrap">
      <div className="dsb-inc-cosmic-banner">
        <div className="dsb-inc-cosmic-overlay">
          <strong>算力节点池（Compute Nodes）</strong>
          <SolidButton
            variant="primary"
            size="sm"
            icon={<Icon name="plus" size={14} />}
            onClick={() => {
              setEditing(null);
              setCreating(true);
            }}
          >
            新增服务器
          </SolidButton>
        </div>
      </div>

      {(creating || editing) && (
        <ComputeNodeEditorDrawer
          initialNode={editing}
          onSaved={() => {
            setCreating(false);
            setEditing(null);
            onRefresh();
          }}
          onCancel={() => {
            setCreating(false);
            setEditing(null);
          }}
        />
      )}

      {statusMsg && <div className="dsb-skill-status">{statusMsg}</div>}

      <div className="dsb-inc-node-list">
        {nodes.map((node) => {
          const isProbing = probingId === node.id;
          return (
            <LabBorderBeam key={node.id} active={isProbing} size="sm" borderRadius={14}>
              <div className="dsb-inc-node-card">
                <div className="dsb-inc-node-head">
                  <div>
                    <strong>{node.name}</strong>
                    <span className="dsb-inc-node-sub">
                      {node.kind === 'local'
                        ? '本机宿主 · Local'
                        : `${node.sshUser}@${node.host}:${node.port || 22}${node.proxyJump ? ` (经 ${node.proxyJump})` : ''}`}
                    </span>
                  </div>
                  <div className="dsb-inc-node-acts">
                    <SolidButton size="sm" disabled={isProbing} onClick={() => void handleProbe(node.id)}>
                      {isProbing ? '探测中…' : '探测算力'}
                    </SolidButton>
                    {node.kind !== 'local' && (
                      <>
                        <SolidButton
                          size="sm"
                          onClick={() => {
                            setCreating(false);
                            setEditing(node);
                          }}
                        >
                          编辑
                        </SolidButton>
                        <SolidButton
                          variant="danger"
                          size="sm"
                          onClick={async () => {
                            await api.researchbotDeleteComputeNode(node.id);
                            onRefresh();
                          }}
                        >
                          删除
                        </SolidButton>
                      </>
                    )}
                  </div>
                </div>
                {node.lastHardware && (
                  <div className="dsb-inc-node-hw">
                    <span className="dsb-inc-hw-pill">{node.lastHardware.tier || 'auto'}</span>
                    <span>{node.lastHardware.summary || node.lastHardware.notes}</span>
                  </div>
                )}
                {node.lastHardware?.gpus?.length ? (
                  <div className="dsb-inc-gpu-grid">
                    {node.lastHardware.gpus.map((g) => {
                      const freeGB = (g.memoryFreeMb / 1024).toFixed(1);
                      const totalGB = (g.memoryTotalMb / 1024).toFixed(0);
                      return (
                        <div key={g.index} className="dsb-inc-gpu-chip is-readonly">
                          <strong>GPU {g.index}</strong>
                          <span>{g.name}</span>
                          <em>空闲 {freeGB}/{totalGB} GB</em>
                        </div>
                      );
                    })}
                  </div>
                ) : null}
              </div>
            </LabBorderBeam>
          );
        })}
      </div>
    </div>
  );
}

/**
 * GroupInceptionModal built as a crisp white solid Knoll 形变菜单 (no glass blur / no WebGL glass).
 */
export function GroupInceptionModal({
  snapshot,
  documents = [],
  onDocumentsChanged,
  onClose,
  onCreated,
}: {
  snapshot: DSRosterSnapshot;
  documents?: DocumentSummary[];
  onDocumentsChanged?: () => void;
  onClose: () => void;
  onCreated: (groupId: string) => void;
}) {
  const [groupKind, setGroupKind] = useState<'research' | 'general'>('research');
  const [activeStep, setActiveStep] = useState<InceptionStepKey>('topic');
  const [generalStep, setGeneralStep] = useState<GeneralStepKey>('members');

  const [morphState, setMorphState] = useState<MorphState>('open');
  const [hoveredKey, setHoveredKey] = useState<AnyStepKey | null>(null);
  const [touchPreviewKey, setTouchPreviewKey] = useState<AnyStepKey | null>(null);
  const [cardZMap, setCardZMap] = useState<Record<string, number>>({ topic: 2 });

  const [topicGoal, setTopicGoal] = useState('');
  const [name, setName] = useState('');
  const [notice, setNotice] = useState('');
  const [mode, setMode] = useState<'admin' | 'everyone'>('admin');
  const [seedPapers, setSeedPapers] = useState<string[]>([]);
  const [paperFilter, setPaperFilter] = useState('');
  const [extraDocs, setExtraDocs] = useState<DocumentSummary[]>([]);
  const [uploadedKeys, setUploadedKeys] = useState<string[]>([]);
  const [uploadingPapers, setUploadingPapers] = useState(false);
  const [uploadStatus, setUploadStatus] = useState('');
  const [dragOverUpload, setDragOverUpload] = useState(false);
  const [ocrOnUpload, setOcrOnUpload] = useState(false);
  const [urlImportInput, setUrlImportInput] = useState('');
  const fileInputRef = useRef<HTMLInputElement>(null);
  const pendingOpenFilePickerRef = useRef(false);
  const [canvasIdeas, setCanvasIdeas] = useState<ResearchIdea[]>([]);
  const [selectedIdeaId, setSelectedIdeaId] = useState<string>('');
  const [seedIdeaContext, setSeedIdeaContext] = useState<string>('');
  const [goalStage, setGoalStage] = useState<'ideation' | 'survey_and_plan' | 'experiment_only' | 'manuscript_draft'>('manuscript_draft');
  const [autoPilot, setAutoPilot] = useState<'full_auto' | 'milestone_gate'>('full_auto');
  const [squadCustomized, setSquadCustomized] = useState(false);
  const [researchRoleKeys, setResearchRoleKeys] = useState<string[]>([
    'chief',
    'scout',
    'architect',
    'engineer',
    'runner',
    'critic',
    'writer',
  ]);
  const [extraResearchBotIds, setExtraResearchBotIds] = useState<string[]>([]);
  const [selectedIds, setSelectedIds] = useState<string[]>(() =>
    snapshot.bots.map((b) => b.id),
  );
  const [adminBotId, setAdminBotId] = useState(snapshot.mainBotIds?.[0] ?? snapshot.bots[0]?.id ?? 'chief');

  const [nodes, setNodes] = useState<DSComputeNode[]>(() =>
    snapshot.computeNodes?.length
      ? snapshot.computeNodes
      : [{ id: 'local', name: '本机算力 (Local)', kind: 'local', authKind: 'local' }],
  );
  const [computeNodeId, setComputeNodeId] = useState<string>('local');
  const [selectedGpuIds, setSelectedGpuIds] = useState<number[]>([]);
  const [addServerOpen, setAddServerOpen] = useState(false);
  const [probingNodeId, setProbingNodeId] = useState<string | null>(null);

  const [pathMode, setPathMode] = useState<DSPathMode>('local_only');
  const [repoPath, setRepoPath] = useState('');
  const [remoteRepoPath, setRemoteRepoPath] = useState('');
  const [remoteDataMount, setRemoteDataMount] = useState('');
  const [trainCmd, setTrainCmd] = useState('');
  const [evalCmd, setEvalCmd] = useState('');
  const [frozenPathsText, setFrozenPathsText] = useState('eval/, eval.py, metrics.py, splits/');
  const [autoStart, setAutoStart] = useState(true);

  const [preflighting, setPreflighting] = useState(false);
  const [preflight, setPreflight] = useState<DSGroupPreflightResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const stageRef = useRef<HTMLDivElement>(null);
  const shellRef = useRef<HTMLDivElement>(null);
  const navSurfaceRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const labelRef = useRef<HTMLSpanElement>(null);
  const iconWrapRef = useRef<HTMLSpanElement>(null);
  const iconRef = useRef<HTMLSpanElement>(null);
  const navBodyRef = useRef<HTMLDivElement>(null);
  const rightPanelRef = useRef<HTMLDivElement>(null);

  const stageTimerRef = useRef<number | null>(null);
  const frameRef = useRef<number | null>(null);
  const lastTimeRef = useRef<number>(0);
  const overToggleRef = useRef(false);
  const stateRef = useRef<MorphState>('open');
  const zCounterRef = useRef(2);
  const layoutRef = useRef({
    brand: 124,
    navWidth: 232,
    navHeight: 516,
    panelWidth: 560,
    panelHeight: 516,
    stacked: false,
  });

  const springsRef = useRef({
    navWidth: makeSpring(232, 320, 36),
    navHeight: makeSpring(516, 320, 36),
    panelProgress: makeSpring(1, 320, 36),
    labelProgress: makeSpring(1, 340, 36),
    bodyProgress: makeSpring(1, 280, 32),
    iconX: makeSpring(180, 320, 36),
    iconAngle: makeSpring(45, 300, 32),
  });

  const isReducedMotion = useCallback(
    () => typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches,
    [],
  );

  const paintShell = useCallback(() => {
    const shell = shellRef.current;
    const navSurface = navSurfaceRef.current;
    const labelEl = labelRef.current;
    const iconWrap = iconWrapRef.current;
    const iconEl = iconRef.current;
    const bodyEl = navBodyRef.current;
    const panelEl = rightPanelRef.current;
    if (!shell || !navSurface || !labelEl || !iconWrap || !iconEl || !bodyEl || !panelEl) return;

    const L = layoutRef.current;
    const S = springsRef.current;
    const w = Math.max(50, S.navWidth.value);
    const h = Math.max(50, S.navHeight.value);
    const p = Math.max(0, Math.min(1, S.panelProgress.value));
    const sideWidth = L.panelWidth * p;
    const gap = 9 * Math.min(1, sideWidth / 24);

    shell.style.width = `${Math.round(L.brand + w + 20 + (L.stacked ? 0 : sideWidth + gap))}px`;
    shell.style.height = `${Math.round(h + 20 + (L.stacked ? (L.panelHeight + 9) * p : 0))}px`;
    navSurface.style.width = `${w}px`;
    navSurface.style.height = `${h}px`;
    panelEl.style.width = `${L.stacked ? L.panelWidth : sideWidth}px`;
    panelEl.style.height = L.stacked ? `${L.panelHeight}px` : '';
    panelEl.style.top = L.stacked ? `${h + 18}px` : '';
    panelEl.style.marginLeft = L.stacked ? '0px' : `${gap}px`;
    panelEl.style.opacity = String(Math.min(1, p * 1.6));
    panelEl.style.setProperty('--knoll-panel-w', `${L.panelWidth}px`);

    labelEl.style.opacity = String(S.labelProgress.value);
    labelEl.style.transform = `translate3d(${-8 * (1 - S.labelProgress.value)}px, -50%, 0)`;
    iconWrap.style.transform = `translate3d(${S.iconX.value}px, 0, 0)`;
    iconEl.style.transform = `rotate(${S.iconAngle.value}deg)`;
    bodyEl.style.opacity = String(S.bodyProgress.value);
    bodyEl.style.transform = `translate3d(0, ${10 * (1 - S.bodyProgress.value)}px, 0)`;
  }, []);

  const animateSprings = useCallback(
    (immediate = false) => {
      const S = springsRef.current;
      const all = [S.navWidth, S.navHeight, S.panelProgress, S.labelProgress, S.bodyProgress, S.iconX, S.iconAngle];
      if (immediate || isReducedMotion()) {
        if (frameRef.current !== null) {
          cancelAnimationFrame(frameRef.current);
          frameRef.current = null;
        }
        for (const item of all) {
          item.value = item.target;
          item.velocity = 0;
        }
        paintShell();
        return;
      }
      if (frameRef.current !== null) return;
      lastTimeRef.current = performance.now();
      const tick = (now: number) => {
        frameRef.current = null;
        if (isReducedMotion()) {
          animateSprings(true);
          return;
        }
        const elapsed = Math.min(0.05, Math.max(0.001, (now - lastTimeRef.current) / 1000));
        const substeps = Math.ceil(elapsed / 0.008);
        const dt = elapsed / substeps;
        lastTimeRef.current = now;
        let moving = false;
        for (const item of all) {
          for (let i = 0; i < substeps; i++) {
            const force = item.stiffness * (item.target - item.value) - item.damping * item.velocity;
            item.velocity += force * dt;
            item.value += item.velocity * dt;
          }
          if (Math.abs(item.target - item.value) < 0.04 && Math.abs(item.velocity) < 0.08) {
            item.value = item.target;
            item.velocity = 0;
          } else {
            moving = true;
          }
        }
        paintShell();
        if (moving) frameRef.current = requestAnimationFrame(tick);
      };
      frameRef.current = requestAnimationFrame(tick);
    },
    [isReducedMotion, paintShell],
  );

  const syncTargets = useCallback(
    (nextState: MorphState, immediate = false) => {
      const L = layoutRef.current;
      const S = springsRef.current;
      const expanded = nextState !== 'collapsed';
      const focusedToggle = typeof document !== 'undefined' && document.activeElement === toggleRef.current;
      const hint = !expanded && (overToggleRef.current || focusedToggle);

      if (navSurfaceRef.current) {
        navSurfaceRef.current.classList.toggle('is-hover-bg', hint);
      }

      S.navWidth.target = expanded ? L.navWidth : hint ? 142 : 50;
      S.navHeight.target = expanded ? L.navHeight : 50;
      S.panelProgress.target = nextState === 'open' ? 1 : 0;
      S.labelProgress.target = expanded || hint ? 1 : 0;
      S.bodyProgress.target = expanded ? 1 : 0;
      S.iconX.target = expanded ? Math.max(76, L.navWidth - 52) : hint ? 92 : 0;
      S.iconAngle.target = expanded ? 45 : 0;
      animateSprings(immediate);
    },
    [animateSprings],
  );

  const measureLayout = useCallback(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const availW = Math.max(320, Math.min(920, stage.clientWidth - 24));
    const stacked = availW < 670;
    const brand = stacked ? 96 : 124;
    const navWidth = stacked ? Math.min(270, availW - brand - 20) : 232;
    const navHeight = stacked ? 250 : Math.min(548, Math.max(460, window.innerHeight - 96));
    const panelWidth = stacked ? Math.max(260, availW - 20) : Math.max(340, Math.min(580, availW - brand - navWidth - 29));
    const panelHeight = stacked ? Math.min(460, Math.max(360, window.innerHeight - navHeight - 86)) : navHeight;

    layoutRef.current = { brand, navWidth, navHeight, panelWidth, panelHeight, stacked };
    syncTargets(stateRef.current, true);
  }, [syncTargets]);

  const openMenu = useCallback(() => {
    if (stageTimerRef.current !== null) window.clearTimeout(stageTimerRef.current);
    stateRef.current = 'opening-v';
    setMorphState('opening-v');
    syncTargets('opening-v');
    const showPanel = () => {
      stateRef.current = 'open';
      setMorphState('open');
      syncTargets('open');
    };
    if (isReducedMotion()) {
      showPanel();
    } else {
      stageTimerRef.current = window.setTimeout(showPanel, 460);
    }
  }, [isReducedMotion, syncTargets]);

  const closeMenu = useCallback(() => {
    if (stateRef.current === 'collapsed' || stateRef.current === 'closing-h') return;
    if (stageTimerRef.current !== null) window.clearTimeout(stageTimerRef.current);
    if (navBodyRef.current?.contains(document.activeElement)) {
      toggleRef.current?.focus();
    }
    const finish = () => {
      stateRef.current = 'collapsed';
      setMorphState('collapsed');
      syncTargets('collapsed');
    };
    if (stateRef.current === 'open' && !isReducedMotion()) {
      stateRef.current = 'closing-h';
      setMorphState('closing-h');
      syncTargets('closing-h');
      stageTimerRef.current = window.setTimeout(finish, 360);
    } else {
      finish();
    }
  }, [isReducedMotion, syncTargets]);

  useEffect(() => {
    measureLayout();
    const ro = new ResizeObserver(measureLayout);
    if (stageRef.current) ro.observe(stageRef.current);
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onMq = () => {
      if (mq.matches) animateSprings(true);
    };
    mq.addEventListener('change', onMq);
    return () => {
      ro.disconnect();
      mq.removeEventListener('change', onMq);
      if (stageTimerRef.current !== null) window.clearTimeout(stageTimerRef.current);
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
    };
  }, [animateSprings, measureLayout]);

  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape') return;
      if (stateRef.current !== 'collapsed') {
        ev.stopPropagation();
        closeMenu();
        toggleRef.current?.focus();
      } else {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [closeMenu, onClose]);

  useEffect(() => {
    if (activeStep === 'refs' && pendingOpenFilePickerRef.current) {
      pendingOpenFilePickerRef.current = false;
      requestAnimationFrame(() => {
        fileInputRef.current?.click();
      });
    }
  }, [activeStep]);

  useEffect(() => {
    let alive = true;
    void Promise.all([
      api.documents().catch(() => null),
      typeof api.documentsMeta === 'function' ? api.documentsMeta().catch(() => null) : Promise.resolve(null),
    ]).then(([docsRes, metaRes]) => {
      if (!alive || !docsRes?.documents?.length) return;
      const deletedKeys = new Set(
        (metaRes?.meta ?? []).filter((m) => m.deleted).map((m) => m.key),
      );
      const activeDocs = docsRes.documents.filter((d) => !deletedKeys.has(d.key));
      if (activeDocs.length > 0) {
        setExtraDocs((prev) => {
          const seen = new Set(prev.map((x) => x.key));
          const merged = [...prev];
          for (const d of activeDocs) {
            if (!seen.has(d.key)) {
              seen.add(d.key);
              merged.push(d);
            }
          }
          return merged;
        });
      }
    });
    void api
      .researchbotComputeNodes()
      .then((res) => {
        if (alive && res.nodes?.length) setNodes(res.nodes);
      })
      .catch(() => {});
    void api
      .ideas()
      .then((res) => {
        if (alive && res.ideas?.length) setCanvasIdeas(res.ideas.slice(0, 12));
      })
      .catch(() => {});
    const localNode = nodes.find((n) => n.id === 'local');
    if (localNode && !localNode.lastHardware) {
      void api
        .researchbotProbeComputeNode('local')
        .then((res) => {
          if (!alive) return;
          setNodes((prev) => prev.map((n) => (n.id === 'local' ? res.node : n)));
        })
        .catch(() => {});
    }
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const currentNode = useMemo(
    () => nodes.find((n) => n.id === computeNodeId) ?? nodes[0],
    [nodes, computeNodeId],
  );
  const isRemoteNode = currentNode?.kind === 'remote_ssh';

  const handleSelectNode = (nextId: string) => {
    setComputeNodeId(nextId);
    setPreflight(null);
    const nextNode = nodes.find((n) => n.id === nextId);
    const gpus = nextNode?.lastHardware?.gpus ?? [];
    if (gpus.length > 0) {
      const best = [...gpus].sort((a, b) => b.memoryFreeMb - a.memoryFreeMb)[0];
      setSelectedGpuIds(best ? [best.index] : []);
    } else {
      setSelectedGpuIds([]);
    }
    if (nextNode?.kind === 'remote_ssh') {
      if (pathMode === 'local_only') setPathMode('remote_direct');
    } else {
      if (pathMode === 'remote_direct' || pathMode === 'local_sync_remote') setPathMode('local_only');
    }
  };

  const handleProbeNode = async (id: string) => {
    setProbingNodeId(id);
    setError('');
    try {
      const res = await api.researchbotProbeComputeNode(id);
      setNodes((prev) => {
        const exists = prev.some((n) => n.id === res.node.id);
        return exists ? prev.map((n) => (n.id === res.node.id ? res.node : n)) : [...prev, res.node];
      });
      const gpus = res.node.lastHardware?.gpus ?? [];
      if (id === computeNodeId && gpus.length > 0 && selectedGpuIds.length === 0) {
        const best = [...gpus].sort((a, b) => b.memoryFreeMb - a.memoryFreeMb)[0];
        if (best) setSelectedGpuIds([best.index]);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '算力探测失败');
    } finally {
      setProbingNodeId(null);
    }
  };

  const runPreflight = async (): Promise<DSGroupPreflightResult | null> => {
    setPreflighting(true);
    setError('');
    try {
      const res = await api.researchbotGroupPreflight({
        computeNodeId,
        assignedGpuIds: selectedGpuIds.join(','),
        pathMode,
        repoPath: repoPath.trim(),
        remoteRepoPath: remoteRepoPath.trim(),
        remoteDataMount: remoteDataMount.trim(),
      });
      setPreflight(res);
      if (res.inferredTrainCmd && !trainCmd.trim()) setTrainCmd(res.inferredTrainCmd);
      if (res.inferredEvalCmd && !evalCmd.trim()) setEvalCmd(res.inferredEvalCmd);
      if (res.inferredFrozenPaths?.length) setFrozenPathsText(res.inferredFrozenPaths.join(', '));
      if (res.hardware) {
        setNodes((prev) =>
          prev.map((n) => (n.id === computeNodeId ? { ...n, lastHardware: res.hardware } : n)),
        );
      }
      if (!res.ok && res.error) setError(res.error);
      return res;
    } catch (err) {
      const msg = err instanceof Error ? err.message : '连通性预检失败';
      setError(msg);
      return null;
    } finally {
      setPreflighting(false);
    }
  };

  const activateStep = (key: AnyStepKey) => {
    const nextZ = ++zCounterRef.current;
    setCardZMap((prev) => ({ ...prev, [key]: nextZ }));
    if (groupKind === 'research') {
      setActiveStep(key as InceptionStepKey);
    } else {
      setGeneralStep(key as GeneralStepKey);
    }
  };

  const previewStep = (key: AnyStepKey | null) => {
    setHoveredKey(key);
    if (key) {
      const nextZ = ++zCounterRef.current;
      setCardZMap((prev) => ({ ...prev, [key]: nextZ }));
    }
  };

  const recommendedSquadKeysForTask = useCallback(
    (
      gs: 'ideation' | 'survey_and_plan' | 'experiment_only' | 'manuscript_draft',
      pm: DSPathMode,
    ): string[] => {
      switch (gs) {
        case 'ideation':
        case 'survey_and_plan':
          return ['chief', 'scout', 'architect', 'critic'];
        case 'experiment_only':
          return pm === 'none'
            ? ['chief', 'scout', 'architect', 'engineer', 'critic']
            : ['chief', 'scout', 'architect', 'engineer', 'runner', 'critic'];
        case 'manuscript_draft':
        default:
          return pm === 'none'
            ? ['chief', 'scout', 'architect', 'critic', 'writer']
            : ['chief', 'scout', 'architect', 'engineer', 'runner', 'critic', 'writer'];
      }
    },
    [],
  );

  useEffect(() => {
    if (!squadCustomized) {
      setResearchRoleKeys(recommendedSquadKeysForTask(goalStage, pathMode));
    }
  }, [goalStage, pathMode, squadCustomized, recommendedSquadKeysForTask]);

  const canonicalBotByRoleKey = useMemo(() => {
    const out: Record<string, ResearchBot | undefined> = {};
    for (const item of RESEARCH_SQUAD_ROLES) {
      out[item.key] = snapshot.bots.find(
        (b) =>
          b.name.trim().toLowerCase() === item.key ||
          b.id.trim().toLowerCase() === item.key ||
          (item.key === 'scout' && b.id.trim().toLowerCase() === 'scholar'),
      );
    }
    return out;
  }, [snapshot.bots]);

  const customExtraBots = useMemo(() => {
    const canonicalIds = new Set(
      Object.values(canonicalBotByRoleKey)
        .filter((b): b is ResearchBot => Boolean(b))
        .map((b) => b.id),
    );
    const canonicalNames = new Set(RESEARCH_SQUAD_ROLES.map((r) => r.key));
    return snapshot.bots.filter(
      (b) => !canonicalIds.has(b.id) && !canonicalNames.has(b.id.trim().toLowerCase()) && !canonicalNames.has(b.name.trim().toLowerCase()),
    );
  }, [snapshot.bots, canonicalBotByRoleKey]);

  const toggleResearchRole = (roleKey: string) => {
    if (roleKey === 'chief') return; // Chief stays as group coordinator
    setSquadCustomized(true);
    setResearchRoleKeys((prev) =>
      prev.includes(roleKey) ? prev.filter((k) => k !== roleKey) : [...prev, roleKey],
    );
  };

  const toggleExtraResearchBot = (botId: string) => {
    setSquadCustomized(true);
    setExtraResearchBotIds((prev) =>
      prev.includes(botId) ? prev.filter((x) => x !== botId) : [...prev, botId],
    );
  };

  const applySquadPreset = (keys: string[] | 'auto') => {
    if (keys === 'auto') {
      setSquadCustomized(false);
      setResearchRoleKeys(recommendedSquadKeysForTask(goalStage, pathMode));
      return;
    }
    setSquadCustomized(true);
    setResearchRoleKeys(keys.includes('chief') ? keys : ['chief', ...keys]);
  };

  const resolvedResearchMembers = useMemo(() => {
    const orderedKeys = RESEARCH_SQUAD_ROLES.map((r) => r.key).filter(
      (k) => k === 'chief' || researchRoleKeys.includes(k),
    );
    const ids = orderedKeys.map((k) => canonicalBotByRoleKey[k]?.id ?? k);
    for (const extraId of extraResearchBotIds) {
      if (!ids.includes(extraId)) ids.push(extraId);
    }
    return ids;
  }, [researchRoleKeys, extraResearchBotIds, canonicalBotByRoleKey]);

  const handleCreate = async () => {
    if (busy) return;
    if (groupKind === 'research' && !topicGoal.trim()) {
      activateStep('topic');
      setError('请先填写研究课题与核心目标');
      return;
    }
    if (groupKind === 'general' && selectedIds.length === 0) {
      activateStep('members');
      setError('请至少选择 1 位群成员');
      return;
    }

    setBusy(true);
    setError('');
    try {
      let pf = preflight;
      if (groupKind === 'research' && !pf) {
        pf = await runPreflight();
        if (pf && !pf.ok) {
          activateStep('launch');
          setBusy(false);
          return;
        }
      }
      const frozenPaths = frozenPathsText
        .split(/[,\n]/)
        .map((s) => s.trim())
        .filter(Boolean);

      const chiefActualId = canonicalBotByRoleKey.chief?.id ?? 'chief';
      const finalMembers = groupKind === 'research' ? resolvedResearchMembers : selectedIds;

      const res = await api.researchbotCreateGroup({
        name: name.trim(),
        notice: notice.trim(),
        mode: groupKind === 'research' ? 'admin' : mode,
        adminBotId:
          groupKind === 'research'
            ? chiefActualId
            : selectedIds.includes(adminBotId)
              ? adminBotId
              : selectedIds[0],
        members: finalMembers,
        ...(groupKind === 'research'
          ? {
              topicGoal: topicGoal.trim(),
              seedPapers,
              seedIdeaId: selectedIdeaId || undefined,
              seedIdeaContext: seedIdeaContext.trim() || undefined,
              computeNodeId,
              assignedGpuIds: selectedGpuIds.join(','),
              computeTier: pf?.computeTier || currentNode?.lastHardware?.tier || '',
              pathMode,
              workDir: pathMode === 'local_only' || pathMode === 'local_sync_remote' ? repoPath.trim() : '',
              repoPath: pathMode === 'local_only' || pathMode === 'local_sync_remote' ? repoPath.trim() : '',
              remoteRepoPath: pathMode === 'remote_direct' || pathMode === 'local_sync_remote' ? remoteRepoPath.trim() : '',
              remoteDataMount: pathMode === 'local_sync_remote' ? remoteDataMount.trim() : '',
              frozenPaths,
              frozenBaselineSha256: pf?.frozenBaselineSha256 || '',
              trainCmd: trainCmd.trim() || pf?.inferredTrainCmd || '',
              evalCmd: evalCmd.trim() || pf?.inferredEvalCmd || '',
              goalStage,
              autoPilot,
              ensureResearchTeam: true,
              autoStart,
            }
          : {}),
      });
      onCreated(res.group.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建课题群失败');
      setBusy(false);
    }
  };

  const applyCanvasIdea = (idea: ResearchIdea) => {
    if (selectedIdeaId === idea.id) {
      setSelectedIdeaId('');
      setSeedIdeaContext('');
      return;
    }
    setSelectedIdeaId(idea.id);
    const contextLines = [
      idea.question ? `研究问题：${idea.question}` : '',
      idea.observation ? `已有观察/痛点：${idea.observation}` : '',
      idea.hypothesis ? `初步假说：${idea.hypothesis}` : '',
      idea.method ? `初步思路：${idea.method}` : '',
      idea.experiment ? `实验想法：${idea.experiment}` : '',
      ...(idea.evidence ?? []).slice(0, 4).map((ev) => {
        const p = ev.page ? `P.${ev.page}` : '';
        return `文献证据（${ev.paperTitle || ev.paperKey || ev.origin}${p ? ' ' + p : ''}）：${ev.excerpt}`;
      }),
    ].filter(Boolean);
    setSeedIdeaContext(contextLines.join('\n'));
    if (!topicGoal.trim()) {
      setTopicGoal(
        [idea.question, idea.hypothesis].filter(Boolean).join(' — ') || idea.observation || '',
      );
    }
    const evidenceKeys = (idea.evidence ?? [])
      .map((ev) => ev.paperKey)
      .filter((k): k is string => Boolean(k && k.trim()));
    if (evidenceKeys.length > 0) {
      setSeedPapers((prev) => Array.from(new Set([...prev, ...evidenceKeys])));
    }
  };

  const allDocs = useMemo(() => {
    const uploadedSet = new Set(uploadedKeys);
    const byKey = new Map<string, DocumentSummary>();
    for (const d of [...extraDocs, ...documents]) {
      if (d?.key && !byKey.has(d.key)) {
        byKey.set(d.key, d);
      }
    }
    const list = Array.from(byKey.values());
    list.sort((a, b) => {
      const aUp = uploadedSet.has(a.key) ? 1 : 0;
      const bUp = uploadedSet.has(b.key) ? 1 : 0;
      if (aUp !== bUp) return bUp - aUp;
      return (b.addedAt || '').localeCompare(a.addedAt || '');
    });
    return list;
  }, [extraDocs, documents, uploadedKeys]);

  const docsByKey = useMemo(() => {
    const m: Record<string, DocumentSummary> = {};
    for (const d of allDocs) m[d.key] = d;
    return m;
  }, [allDocs]);

  const filteredDocs = useMemo(() => {
    const q = paperFilter.trim().toLowerCase();
    if (!q) return allDocs;
    return allDocs.filter((d) => {
      const hay = [
        d.title,
        d.translatedTitle,
        ...(d.authors ?? []),
        d.year ? String(d.year) : '',
        d.venue,
        d.doi,
        d.key,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }, [allDocs, paperFilter]);

  const handleUploadFiles = async (inputFiles: FileList | File[]) => {
    const files = Array.from(inputFiles).filter((f) => f && f.size > 0);
    if (files.length === 0 || uploadingPapers) return;
    setUploadingPapers(true);
    setError('');
    setUploadStatus(`正在导入 ${files.length} 篇文献到 ReadX 书库…`);
    try {
      const hints = files.map((f) => ({
        localOnly: !ocrOnUpload,
        title: f.name.replace(/\.[^.]+$/, ''),
        author: '',
        doi: '',
        arxiv: '',
        firstPage: '',
      }));
      const res = await api.upload(files, undefined, hints, (ev) => {
        if (ev.progress?.message) {
          setUploadStatus(ev.progress.message);
        }
      });
      const addedDocs: DocumentSummary[] = [];
      const errors: string[] = [];
      for (const item of res.results ?? []) {
        if (item.error) {
          errors.push(item.error);
        } else if (item.document?.key) {
          addedDocs.push(item.document);
        }
      }
      if (addedDocs.length > 0) {
        const keys = addedDocs.map((d) => d.key);
        setExtraDocs((prev) => {
          const rest = prev.filter((p) => !keys.includes(p.key));
          return [...addedDocs, ...rest];
        });
        setUploadedKeys((prev) => Array.from(new Set([...keys, ...prev])));
        setSeedPapers((prev) => Array.from(new Set([...prev, ...keys])));
        onDocumentsChanged?.();
      }
      if (errors.length > 0) {
        setError(`部分文献导入失败：${errors[0]}`);
      }
      if (addedDocs.length > 0) {
        setUploadStatus(`✓ 已入库并勾选 ${addedDocs.length} 篇参考论文`);
      } else if (errors.length === 0) {
        setUploadStatus('');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '上传参考论文失败');
      setUploadStatus('');
    } finally {
      setUploadingPapers(false);
    }
  };

  const handleImportByUrl = async () => {
    const locator = urlImportInput.trim();
    if (!locator || uploadingPapers) return;
    setUploadingPapers(true);
    setError('');
    setUploadStatus(`正在拉取 ${locator}…`);
    try {
      const { file, source } = await api.downloadPublication(locator, undefined);
      setUploadStatus(`已下载 ${file.name}，正在写入 ReadX 书库…`);
      const res = await api.upload(
        [file],
        undefined,
        [{ localOnly: !ocrOnUpload, title: '', author: '', doi: '', arxiv: '', firstPage: '', source }],
        (ev) => {
          if (ev.progress?.message) setUploadStatus(ev.progress.message);
        },
      );
      const first = res.results?.[0];
      if (first?.error) {
        throw new Error(first.error);
      }
      if (first?.document?.key) {
        const doc = first.document;
        setExtraDocs((prev) => [doc, ...prev.filter((p) => p.key !== doc.key)]);
        setUploadedKeys((prev) => Array.from(new Set([doc.key, ...prev])));
        setSeedPapers((prev) => Array.from(new Set([...prev, doc.key])));
        setUrlImportInput('');
        setUploadStatus(`✓ 已拉取并勾选《${doc.title || file.name}》`);
        onDocumentsChanged?.();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '拉取论文链接失败');
      setUploadStatus('');
    } finally {
      setUploadingPapers(false);
    }
  };

  const memberAdminOptions = useMemo(
    () =>
      selectedIds.map((id) => {
        const b = snapshot.bots.find((x) => x.id === id);
        return { value: id, label: b?.name ?? id };
      }),
    [selectedIds, snapshot.bots],
  );

  const toggleMember = (id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const toggleGpu = (idx: number) => {
    setSelectedGpuIds((prev) =>
      prev.includes(idx) ? prev.filter((x) => x !== idx) : [...prev, idx].sort((a, b) => a - b),
    );
  };

  const visiblePathModes = PATH_MODE_META.filter(
    (m) => m.forKind === 'both' || (isRemoteNode ? m.forKind === 'remote' : m.forKind === 'local'),
  );

  const steps = groupKind === 'research' ? RESEARCH_STEPS : GENERAL_STEPS;
  const currentStepKey: AnyStepKey = groupKind === 'research' ? activeStep : generalStep;
  const highlightedKey: AnyStepKey = hoveredKey ?? currentStepKey;
  const isCollapsed = morphState === 'collapsed';
  const currentIdx = steps.findIndex((s) => s.key === currentStepKey);

  const stepSummary = (key: AnyStepKey): string => {
    switch (key) {
      case 'topic':
        return topicGoal.trim() ? '已填写' : '待填';
      case 'refs':
        return seedPapers.length > 0 ? `已选 ${seedPapers.length} 篇` : '书库/上传';
      case 'compute':
        return selectedGpuIds.length ? `GPU ${selectedGpuIds.join(',')}` : currentNode?.kind === 'local' ? 'Local' : currentNode?.name || 'Local';
      case 'path':
        return pathMode === 'none' ? '纯调研' : repoPath.trim() || remoteRepoPath.trim() ? '已绑定' : '默认';
      case 'launch':
        return preflight?.ok ? '就绪' : '待检';
      case 'members':
        return `${selectedIds.length} 人`;
      case 'mode':
        return mode === 'admin' ? '统筹' : '全员';
    }
  };

  return (
    <div
      className="bt-ui-dialog-mask dsb-knoll-mask"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={stageRef}
        className="dsb-knoll-stage"
        onMouseDown={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="新建课题群"
      >
        <div
          ref={shellRef}
          className={`dsb-knoll-shell ${morphState !== 'collapsed' ? 'is-expanded-ui' : ''}`}
          data-state={morphState}
        >
          {/* Fixed White Knoll Brand Column */}
          <div className="dsb-knoll-brand-col">
            <div className="dsb-knoll-brand-top">
              <LabThinkingOrb state={preflighting || busy ? 'solving' : 'working'} size={20} color="#059669" />
              <span className="dsb-knoll-brand-link">ReadX Lab®</span>
            </div>
            {morphState !== 'collapsed' && (
              <div className="dsb-knoll-brand-meta">
                <span>新建课题群</span>
                <div className="dsb-knoll-kind-switch" role="tablist" aria-label="群类型">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={groupKind === 'research'}
                    onClick={() => {
                      setGroupKind('research');
                      setHoveredKey(null);
                    }}
                  >
                    科研课题群
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={groupKind === 'general'}
                    onClick={() => {
                      setGroupKind('general');
                      setHoveredKey(null);
                    }}
                  >
                    普通协作群
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Knoll Morphing Navigation Surface (+ -> Menu & Step Links) */}
          <div
            ref={navSurfaceRef}
            className="dsb-knoll-nav-surface"
            onPointerEnter={(e) => {
              if (e.pointerType === 'touch') return;
              overToggleRef.current = true;
              if (stateRef.current === 'collapsed') syncTargets('collapsed');
            }}
            onPointerLeave={() => {
              overToggleRef.current = false;
              if (stateRef.current === 'collapsed') syncTargets('collapsed');
            }}
          >
            <button
              ref={toggleRef}
              type="button"
              className="dsb-knoll-toggle"
              aria-expanded={morphState !== 'collapsed'}
              aria-controls="dsb-knoll-nav-body"
              aria-label="切换配置步骤菜单"
              onFocus={() => {
                if (stateRef.current === 'collapsed') syncTargets('collapsed');
              }}
              onBlur={() => {
                if (stateRef.current === 'collapsed') syncTargets('collapsed');
              }}
              onClick={() => {
                if (stateRef.current === 'collapsed' || stateRef.current === 'closing-h') openMenu();
                else closeMenu();
              }}
            >
              <span ref={labelRef} className="dsb-knoll-toggle-label">Menu</span>
              <span ref={iconWrapRef} className="dsb-knoll-toggle-icon-wrap" aria-hidden="true">
                <span ref={iconRef} className="dsb-knoll-toggle-icon" />
              </span>
            </button>

            <div
              ref={navBodyRef}
              id="dsb-knoll-nav-body"
              className={`dsb-knoll-nav-body ${morphState !== 'collapsed' ? 'is-interactive' : ''}`}
              aria-hidden={isCollapsed}
              inert={isCollapsed}
            >
              <ul
                className={`dsb-knoll-nav-list ${hoveredKey ? 'has-hover' : ''}`}
                role="list"
                onPointerLeave={(e) => {
                  if (e.pointerType === 'touch') return;
                  previewStep(null);
                }}
              >
                {steps.map((st) => {
                  const isActive = st.key === currentStepKey;
                  const isHovered = st.key === hoveredKey;
                  return (
                    <li key={st.key}>
                      <button
                        type="button"
                        className={`dsb-knoll-nav-item ${isActive ? 'is-active' : ''} ${isHovered ? 'is-hovered' : ''}`}
                        aria-current={isActive ? 'step' : undefined}
                        aria-description={st.desc}
                        onPointerEnter={(e) => {
                          if (e.pointerType === 'touch') return;
                          previewStep(st.key);
                        }}
                        onFocus={() => previewStep(st.key)}
                        onBlur={() => previewStep(null)}
                        onClick={(e) => {
                          if (e.nativeEvent instanceof PointerEvent && e.nativeEvent.pointerType === 'touch' && touchPreviewKey !== st.key) {
                            setTouchPreviewKey(st.key);
                            previewStep(st.key);
                            return;
                          }
                          setTouchPreviewKey(null);
                          activateStep(st.key);
                        }}
                      >
                        <span className="dsb-knoll-nav-idx">{st.indexLabel}</span>
                        <span className="dsb-knoll-nav-lbl">{st.label}</span>
                        <span className="dsb-knoll-nav-badge">{stepSummary(st.key)}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          </div>

          {/* Right Panel: Crisp White Solid Workspace (No Glass) */}
          <div
            ref={rightPanelRef}
            className="dsb-knoll-right-panel"
            aria-hidden={morphState !== 'open'}
          >
            <div className="dsb-knoll-right-inner">
              <div className="dsb-knoll-preview-header">
                <div className="dsb-knoll-preview-default">
                  <span className="dsb-knoll-watermark">ReadX Lab©</span>
                  <SolidButton variant="icon" size="sm" aria-label="关闭弹窗" onClick={onClose}>
                    <Icon name="close" size={14} />
                  </SolidButton>
                </div>
                {steps.map((st) => {
                  const isOn = highlightedKey === st.key;
                  const z = cardZMap[st.key] ?? 1;
                  return (
                    <div
                      key={st.key}
                      className={`dsb-knoll-preview-card ${isOn ? 'is-on is-text-on' : ''}`}
                      style={{ zIndex: z }}
                    >
                      <div
                        className="dsb-knoll-preview-art"
                        dangerouslySetInnerHTML={{ __html: STEP_ARTWORK[st.art] }}
                      />
                      <div className="dsb-knoll-card-caption">
                        <div className="dsb-knoll-card-kicker">{st.kicker}</div>
                        <div className="dsb-knoll-card-desc">
                          {st.words.map((w, idx) => (
                            <span
                              key={`${st.key}-${idx}`}
                              className="word"
                              style={{ transitionDelay: `${95 + idx * 52}ms` }}
                            >
                              {w}
                            </span>
                          ))}
                        </div>
                      </div>
                      <SolidButton
                        variant="icon"
                        size="sm"
                        className="dsb-knoll-close-btn"
                        aria-label="关闭弹窗"
                        onClick={onClose}
                      >
                        <Icon name="close" size={14} />
                      </SolidButton>
                    </div>
                  );
                })}
              </div>

              <div className="dsb-knoll-form-scroll">
                {groupKind === 'research' && activeStep === 'topic' && (
                  <div className="dsb-knoll-step-pane">
                    <label className="bt-field">
                      <span className="bt-field-label">研究课题 / 核心目标 *</span>
                      <textarea
                        className="dsb-knoll-textarea"
                        rows={3}
                        autoFocus
                        value={topicGoal}
                        onChange={(e) => setTopicGoal(e.target.value)}
                        placeholder="例如：针对低剂量 CBCT 金属伪影去除，设计轻量频域解耦模块，在基线上跑 2 组消融实验并产出英文顶会初稿"
                      />
                    </label>

                    <div className="dsb-inc-grid-3">
                      <div className="bt-field">
                        <span className="bt-field-label">课题群名称</span>
                        <SolidInput
                          size="md"
                          value={name}
                          onValueChange={setName}
                          placeholder="留空自动生成"
                        />
                      </div>
                      <SolidSelect
                        label="目标终点"
                        value={goalStage}
                        onValueChange={(v) => {
                          if (v) {
                            setGoalStage(v as 'ideation' | 'survey_and_plan' | 'experiment_only' | 'manuscript_draft');
                          }
                        }}
                        options={GOAL_STAGE_OPTIONS}
                      />
                      <SolidSelect
                        label="推进方式"
                        value={autoPilot}
                        onValueChange={(v) => {
                          if (v) setAutoPilot(v as 'full_auto' | 'milestone_gate');
                        }}
                        options={AUTOPILOT_OPTIONS}
                      />
                    </div>

                    <div className={`dsb-inc-ref-quickbar ${seedPapers.length > 0 ? 'has-selected' : ''}`}>
                      <div className="dsb-inc-ref-quickbar-head">
                        <div className="dsb-inc-ref-quickbar-title">
                          <strong>
                            参考文献（已勾选 {seedPapers.length} 篇 · ReadX 文献库共 {allDocs.length} 篇）
                          </strong>
                          <span>可从 ReadX 文献库勾选文章，或直接上传本地 PDF / EPUB / MD / DOCX 与 arXiv 链接</span>
                        </div>
                        <div className="dsb-inc-ref-quickbar-acts">
                          <SolidButton size="sm" onClick={() => activateStep('refs')}>
                            勾选书库文献 ({allDocs.length})
                          </SolidButton>
                          <SolidButton
                            variant="primary"
                            size="sm"
                            icon={<Icon name="plus" size={13} />}
                            onClick={() => {
                              pendingOpenFilePickerRef.current = true;
                              activateStep('refs');
                            }}
                          >
                            上传本地论文
                          </SolidButton>
                        </div>
                      </div>
                      {seedPapers.length > 0 && (
                        <div className="dsb-inc-selected-pills">
                          {seedPapers.map((key) => {
                            const doc = docsByKey[key];
                            return (
                              <span key={key} className="dsb-inc-selected-pill" title={doc?.title || key}>
                                <span>{doc?.title || key}</span>
                                <button
                                  type="button"
                                  aria-label={`移除 ${doc?.title || key}`}
                                  onClick={() => setSeedPapers((prev) => prev.filter((k) => k !== key))}
                                >
                                  ×
                                </button>
                              </span>
                            );
                          })}
                        </div>
                      )}
                    </div>

                    {canvasIdeas.length > 0 && (
                      <div className="bt-field">
                        <div className="dsb-sec-between">
                          <span className="bt-field-label whitespace-nowrap">
                            从 ReadX 灵感画布导入种子灵感（选填{selectedIdeaId ? ' · 已导入 1 条' : ''}）
                          </span>
                        </div>
                        <div className="dsb-inc-idea-chips">
                          {canvasIdeas.map((idea) => {
                            const on = selectedIdeaId === idea.id;
                            return (
                              <button
                                key={idea.id}
                                type="button"
                                className={`dsb-inc-idea-chip ${on ? 'is-on' : ''}`}
                                onClick={() => applyCanvasIdea(idea)}
                                title={idea.hypothesis || idea.observation || idea.question}
                              >
                                <span className={`dsb-inc-paper-badge ${on ? 'is-on' : ''}`} aria-hidden="true">
                                  <Icon name={on ? 'check' : 'plus'} size={11} strokeWidth={2.4} />
                                </span>
                                <span className="dsb-inc-idea-text">
                                  <strong>{idea.question || '未命名灵感'}</strong>
                                  {idea.hypothesis && <em>{idea.hypothesis}</em>}
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    <div className="dsb-knoll-team-card is-on">
                      <div className="dsb-knoll-team-card-head">
                        <div className="dsb-knoll-team-head-copy">
                          <span className="dsb-knoll-team-card-title">
                            按任务选 Bot 入群（已选 {resolvedResearchMembers.length} 位）
                          </span>
                          <span className="dsb-knoll-team-sub">
                            点击自由增减成员；未进群的 Bot 总管无权委派
                          </span>
                        </div>
                        <div className="dsb-knoll-squad-presets">
                          <button
                            type="button"
                            className={`dsb-knoll-preset-chip ${!squadCustomized ? 'is-active' : ''}`}
                            onClick={() => applySquadPreset('auto')}
                            title="随目标终点自动匹配最精简参群阵容"
                          >
                            按目标推荐
                          </button>
                          <button
                            type="button"
                            className={`dsb-knoll-preset-chip ${squadCustomized && researchRoleKeys.length === 4 && researchRoleKeys.includes('architect') ? 'is-active' : ''}`}
                            onClick={() => applySquadPreset(['chief', 'scout', 'architect', 'critic'])}
                          >
                            构思方案 (4)
                          </button>
                          <button
                            type="button"
                            className={`dsb-knoll-preset-chip ${squadCustomized && researchRoleKeys.length === 5 && researchRoleKeys.includes('engineer') && !researchRoleKeys.includes('writer') ? 'is-active' : ''}`}
                            onClick={() => applySquadPreset(['chief', 'architect', 'engineer', 'runner', 'critic'])}
                          >
                            代码实测 (5)
                          </button>
                          <button
                            type="button"
                            className={`dsb-knoll-preset-chip ${squadCustomized && researchRoleKeys.length === 4 && researchRoleKeys.includes('writer') ? 'is-active' : ''}`}
                            onClick={() => applySquadPreset(['chief', 'scout', 'writer', 'critic'])}
                          >
                            论文执笔 (4)
                          </button>
                          <button
                            type="button"
                            className={`dsb-knoll-preset-chip ${squadCustomized && researchRoleKeys.length === 7 ? 'is-active' : ''}`}
                            onClick={() =>
                              applySquadPreset([
                                'chief',
                                'scout',
                                'architect',
                                'engineer',
                                'runner',
                                'critic',
                                'writer',
                              ])
                            }
                          >
                            全员 (7)
                          </button>
                        </div>
                      </div>
                      <div className="dsb-knoll-squad-grid">
                        {RESEARCH_SQUAD_ROLES.map((item) => {
                          const matchedBot = canonicalBotByRoleKey[item.key];
                          const isChief = item.key === 'chief';
                          const checked = isChief || researchRoleKeys.includes(item.key);
                          return (
                            <button
                              key={item.key}
                              type="button"
                              aria-pressed={checked}
                              disabled={isChief}
                              onClick={() => toggleResearchRole(item.key)}
                              className={`dsb-knoll-squad-card is-selectable ${checked ? 'is-selected' : 'is-excluded'} ${isChief ? 'is-locked' : ''}`}
                              title={
                                isChief
                                  ? 'Chief 作为课题总管固定入群（仅可调度已勾选进群的成员）'
                                  : checked
                                    ? `已选 ${item.name} 入群（点击移出本群）`
                                    : `${item.name} 未进群，总管无权委派（点击加入本群）`
                              }
                            >
                              {matchedBot ? (
                                <BotMark bot={matchedBot} size={22} badge={false} />
                              ) : (
                                <span className="dsb-knoll-squad-dot" aria-hidden="true" />
                              )}
                              <div className="dsb-knoll-squad-meta">
                                <span className="dsb-knoll-squad-name">
                                  {item.name}
                                  {isChief && <em className="dsb-knoll-chief-tag">总管</em>}
                                </span>
                                <span className="dsb-knoll-squad-role">{item.role}</span>
                              </div>
                              <span className={`dsb-knoll-squad-check ${checked ? 'is-on' : ''}`} aria-hidden="true">
                                {checked ? <Icon name="check" size={10} strokeWidth={2.8} /> : null}
                              </span>
                            </button>
                          );
                        })}
                        {customExtraBots.map((bot) => {
                          const checked = extraResearchBotIds.includes(bot.id);
                          return (
                            <button
                              key={bot.id}
                              type="button"
                              aria-pressed={checked}
                              onClick={() => toggleExtraResearchBot(bot.id)}
                              className={`dsb-knoll-squad-card is-selectable ${checked ? 'is-selected' : 'is-excluded'}`}
                              title={checked ? `已选 ${bot.name} 入群` : `${bot.name} 未进群，总管无权委派`}
                            >
                              <BotMark bot={bot} size={22} badge={false} />
                              <div className="dsb-knoll-squad-meta">
                                <span className="dsb-knoll-squad-name">{bot.name}</span>
                                <span className="dsb-knoll-squad-role">{bot.role || '自定义成员'}</span>
                              </div>
                              <span className={`dsb-knoll-squad-check ${checked ? 'is-on' : ''}`} aria-hidden="true">
                                {checked ? <Icon name="check" size={10} strokeWidth={2.8} /> : null}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                )}

                {groupKind === 'research' && activeStep === 'refs' && (
                  <div className="dsb-knoll-step-pane">
                    <input
                      ref={fileInputRef}
                      type="file"
                      multiple
                      accept=".pdf,.epub,.md,.txt,.docx,.fb2,.mobi"
                      style={{ display: 'none' }}
                      onChange={(e) => {
                        if (e.target.files && e.target.files.length > 0) {
                          void handleUploadFiles(e.target.files);
                          e.target.value = '';
                        }
                      }}
                    />

                    <div
                      className={`dsb-inc-upload-zone ${dragOverUpload ? 'is-dragging' : ''}`}
                      onDragOver={(e) => {
                        e.preventDefault();
                        if (!dragOverUpload) setDragOverUpload(true);
                      }}
                      onDragLeave={() => setDragOverUpload(false)}
                      onDrop={(e) => {
                        e.preventDefault();
                        setDragOverUpload(false);
                        if (e.dataTransfer?.files?.length) {
                          void handleUploadFiles(e.dataTransfer.files);
                        }
                      }}
                    >
                      <div className="dsb-inc-upload-top">
                        <div className="dsb-inc-upload-copy">
                          <strong>上传本地论文或拖拽文件到此处</strong>
                          <span>支持 PDF / EPUB / MD / TXT / DOCX，上传后自动存入 ReadX 文献库并勾选为本群参考文献</span>
                        </div>
                        <SolidButton
                          variant="primary"
                          size="sm"
                          disabled={uploadingPapers}
                          icon={<Icon name="plus" size={13} />}
                          onClick={() => fileInputRef.current?.click()}
                        >
                          {uploadingPapers ? '导入中…' : '选择本地文件'}
                        </SolidButton>
                      </div>

                      <div className="dsb-inc-url-row">
                        <SolidInput
                          size="sm"
                          className="flex-1"
                          value={urlImportInput}
                          onValueChange={setUrlImportInput}
                          placeholder="或粘贴 arXiv 编号（如 2403.01234）、DOI 或 PDF 直链…"
                        />
                        <SolidButton
                          size="sm"
                          disabled={uploadingPapers || !urlImportInput.trim()}
                          onClick={() => void handleImportByUrl()}
                        >
                          拉取并勾选
                        </SolidButton>
                      </div>

                      <div className="dsb-inc-upload-foot">
                        <SolidCheckbox
                          checked={ocrOnUpload}
                          onChange={setOcrOnUpload}
                          label="上传 PDF 时同步运行 OCR/翻译精排（默认关闭，秒级快速入库）"
                        />
                        {uploadStatus && <span className="dsb-inc-upload-status">{uploadStatus}</span>}
                      </div>
                    </div>

                    {seedPapers.length > 0 && (
                      <div className="dsb-inc-selected-pills">
                        {seedPapers.map((key) => {
                          const doc = docsByKey[key];
                          return (
                            <span key={key} className="dsb-inc-selected-pill" title={doc?.title || key}>
                              <span>{doc?.title || key}</span>
                              <button
                                type="button"
                                aria-label={`取消勾选 ${doc?.title || key}`}
                                onClick={() => setSeedPapers((prev) => prev.filter((k) => k !== key))}
                              >
                                ×
                              </button>
                            </span>
                          );
                        })}
                      </div>
                    )}

                    <div className="bt-field">
                      <div className="dsb-inc-paper-toolbar">
                        <span className="bt-field-label">
                          从 ReadX 文献库勾选（共 {allDocs.length} 篇，已选 {seedPapers.length} 篇）
                        </span>
                        <div className="dsb-inc-paper-toolbar-right">
                          {filteredDocs.length > 0 && (
                            <SolidButton
                              size="sm"
                              onClick={() => {
                                const visibleKeys = filteredDocs.map((d) => d.key);
                                const allChecked = visibleKeys.every((k) => seedPapers.includes(k));
                                if (allChecked) {
                                  setSeedPapers((prev) => prev.filter((k) => !visibleKeys.includes(k)));
                                } else {
                                  setSeedPapers((prev) => Array.from(new Set([...prev, ...visibleKeys])));
                                }
                              }}
                            >
                              {filteredDocs.every((d) => seedPapers.includes(d.key)) ? '取消当前全选' : '全选当前列表'}
                            </SolidButton>
                          )}
                          {seedPapers.length > 0 && (
                            <SolidButton size="sm" onClick={() => setSeedPapers([])}>
                              清空已选
                            </SolidButton>
                          )}
                          <SolidInput
                            size="sm"
                            className="w-52"
                            start={<Icon name="search" size={13} />}
                            value={paperFilter}
                            onValueChange={setPaperFilter}
                            placeholder="搜索标题 / 作者 / 年份 / 期刊…"
                          />
                        </div>
                      </div>

                      {allDocs.length === 0 ? (
                        <div className="dsb-inc-paper-empty">
                          当前 ReadX 文献库暂无文章。点击上方「选择本地文件」或粘贴 arXiv / DOI 链接即可上传并自动勾选；也可留空，建群后由 Scout 自动全网检索。
                        </div>
                      ) : filteredDocs.length === 0 ? (
                        <div className="dsb-inc-paper-empty">
                          未在书库中找到匹配「{paperFilter}」的文献，可直接点击上方上传或通过 arXiv / DOI 链接拉取。
                        </div>
                      ) : (
                        <div className="dsb-inc-paper-list">
                          {filteredDocs.map((doc) => {
                            const on = seedPapers.includes(doc.key);
                            const isNew = uploadedKeys.includes(doc.key);
                            const authorLine = (doc.authors ?? []).slice(0, 3).join(', ') + ((doc.authors?.length ?? 0) > 3 ? ' et al.' : '');
                            return (
                              <button
                                key={doc.key}
                                type="button"
                                className={`dsb-inc-paper-row ${on ? 'is-on' : ''}`}
                                onClick={() =>
                                  setSeedPapers((prev) =>
                                    prev.includes(doc.key) ? prev.filter((k) => k !== doc.key) : [...prev, doc.key],
                                  )
                                }
                              >
                                <span className={`dsb-inc-paper-badge ${on ? 'is-on' : ''}`} aria-hidden="true">
                                  <Icon name={on ? 'check' : 'plus'} size={11} strokeWidth={2.4} />
                                </span>
                                <span className="dsb-inc-paper-row-body">
                                  <span className="dsb-inc-paper-row-title">{doc.title || doc.key}</span>
                                  {doc.translatedTitle && doc.translatedTitle !== doc.title && (
                                    <span className="dsb-inc-paper-row-sub">{doc.translatedTitle}</span>
                                  )}
                                  <span className="dsb-inc-paper-row-meta">
                                    {isNew && <span className="dsb-inc-new-tag">刚上传</span>}
                                    {doc.year ? <span>{doc.year}</span> : null}
                                    {doc.venue ? <span>{doc.venue}</span> : null}
                                    {authorLine ? <span>{authorLine}</span> : null}
                                  </span>
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {groupKind === 'research' && activeStep === 'compute' && (
                  <div className="dsb-knoll-step-pane">
                    <div className="dsb-sec-between">
                      <span className="bt-field-label">算力节点</span>
                      <SolidButton
                        size="sm"
                        icon={<Icon name={addServerOpen ? 'minus' : 'plus'} size={13} />}
                        onClick={() => setAddServerOpen((v) => !v)}
                      >
                        {addServerOpen ? '收起新增' : '新增服务器'}
                      </SolidButton>
                    </div>

                    <div className="dsb-inc-node-cards">
                      {nodes.map((node) => {
                        const selected = computeNodeId === node.id;
                        const isProbing = probingNodeId === node.id;
                        return (
                          <div
                            key={node.id}
                            className={`dsb-inc-node-pick ${selected ? 'is-selected' : ''}`}
                            onClick={() => handleSelectNode(node.id)}
                            role="button"
                            tabIndex={0}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') handleSelectNode(node.id);
                            }}
                          >
                            <div className="dsb-inc-node-pick-top">
                              <span className={`dsb-inc-node-kind-dot is-${node.kind}`} />
                              <strong>{node.name}</strong>
                              <SolidButton
                                size="sm"
                                disabled={isProbing}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void handleProbeNode(node.id);
                                }}
                              >
                                {isProbing ? '探测中…' : '探测'}
                              </SolidButton>
                            </div>
                            <div className="dsb-inc-node-pick-meta">
                              {node.kind === 'local'
                                ? node.lastHardware?.summary || '本机算力（点击探测硬件）'
                                : `${node.sshUser}@${node.host}:${node.port || 22} · ${node.lastHardware?.summary || '待探测 GPU'}`}
                            </div>
                          </div>
                        );
                      })}
                    </div>

                    {addServerOpen && (
                      <ComputeNodeEditorDrawer
                        onSaved={(saved) => {
                          setNodes((prev) => {
                            const exists = prev.some((n) => n.id === saved.id);
                            return exists ? prev.map((n) => (n.id === saved.id ? saved : n)) : [...prev, saved];
                          });
                          setAddServerOpen(false);
                          handleSelectNode(saved.id);
                        }}
                        onCancel={() => setAddServerOpen(false)}
                      />
                    )}

                    {currentNode?.lastHardware?.gpus && currentNode.lastHardware.gpus.length > 0 && (
                      <div className="dsb-inc-gpu-block">
                        <span className="bt-field-label">
                          分配显卡（CUDA_VISIBLE_DEVICES={selectedGpuIds.length ? selectedGpuIds.join(',') : '自动'}）
                        </span>
                        <div className="dsb-inc-gpu-grid">
                          {currentNode.lastHardware.gpus.map((g) => {
                            const checked = selectedGpuIds.includes(g.index);
                            const freeRatio = g.memoryTotalMb > 0 ? Math.round((g.memoryFreeMb / g.memoryTotalMb) * 100) : 0;
                            const freeGB = (g.memoryFreeMb / 1024).toFixed(1);
                            const totalGB = (g.memoryTotalMb / 1024).toFixed(0);
                            return (
                              <div
                                key={g.index}
                                role="button"
                                tabIndex={0}
                                className={`dsb-inc-gpu-chip ${checked ? 'is-checked' : ''} ${freeRatio < 25 ? 'is-busy' : ''}`}
                                onClick={() => toggleGpu(g.index)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter' || e.key === ' ') {
                                    e.preventDefault();
                                    toggleGpu(g.index);
                                  }
                                }}
                              >
                                <div className="dsb-inc-gpu-chip-top">
                                  <span className="inline-flex items-center gap-2" onClick={(e) => e.stopPropagation()}>
                                    <SolidCheckbox circle checked={checked} onChange={() => toggleGpu(g.index)} />
                                    <strong>GPU {g.index}</strong>
                                  </span>
                                  <span>{g.name}</span>
                                </div>
                                <div className="dsb-inc-gpu-bar">
                                  <span style={{ width: `${Math.max(4, 100 - freeRatio)}%` }} />
                                </div>
                                <em>空闲 {freeGB}/{totalGB} GB · 利用率 {g.utilizationPct}%</em>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {groupKind === 'research' && activeStep === 'path' && (
                  <div className="dsb-knoll-step-pane">
                    <div className="dsb-inc-path-modes">
                      {visiblePathModes.map((pm) => (
                        <button
                          key={pm.id}
                          type="button"
                          className={`dsb-inc-path-mode ${pathMode === pm.id ? 'is-selected' : ''}`}
                          onClick={() => {
                            setPathMode(pm.id);
                            setPreflight(null);
                          }}
                        >
                          <div className="dsb-inc-path-mode-top">
                            <strong>{pm.title}</strong>
                            <span>{pm.tag}</span>
                          </div>
                        </button>
                      ))}
                    </div>

                    {(pathMode === 'local_only' || pathMode === 'local_sync_remote') && (
                      <div className="bt-field">
                        <span className="bt-field-label">工作目录</span>
                        <div className="dsb-inline-row">
                          <SolidInput
                            size="md"
                            className="flex-1"
                            value={repoPath}
                            onValueChange={(next) => {
                              setRepoPath(next);
                              setPreflight(null);
                            }}
                            placeholder="留空则使用默认工作目录"
                          />
                          <SolidButton
                            size="md"
                            onClick={async () => {
                              const bridge = (window as Window & { __READX_SYNC__?: { chooseFolder?: () => Promise<string | null> } }).__READX_SYNC__;
                              const picked = await bridge?.chooseFolder?.();
                              if (picked) {
                                setRepoPath(picked);
                                setPreflight(null);
                              }
                            }}
                          >
                            选择目录
                          </SolidButton>
                        </div>
                      </div>
                    )}

                    {(pathMode === 'remote_direct' || pathMode === 'local_sync_remote') && (
                      <div className="dsb-inc-grid-2">
                        <div className="bt-field">
                          <span className="bt-field-label">
                            {pathMode === 'remote_direct' ? '远端服务器项目绝对路径 *' : '远端运行同步目录 (remoteSyncRoot) *'}
                          </span>
                          <SolidInput
                            size="md"
                            value={remoteRepoPath}
                            onValueChange={(next) => {
                              setRemoteRepoPath(next);
                              setPreflight(null);
                            }}
                            placeholder="/data/lab/cbct-mar"
                          />
                        </div>
                        {pathMode === 'local_sync_remote' && (
                          <div className="bt-field">
                            <span className="bt-field-label">远端数据集软链映射</span>
                            <SolidInput
                              size="md"
                              value={remoteDataMount}
                              onValueChange={setRemoteDataMount}
                              placeholder="data:/mnt/nas/cbct_dataset"
                            />
                          </div>
                        )}
                      </div>
                    )}

                  </div>
                )}

                {groupKind === 'research' && activeStep === 'launch' && (
                  <div className="dsb-knoll-step-pane">
                    <div className="dsb-knoll-summary-grid">
                      <div className="dsb-knoll-summary-card" onClick={() => activateStep('topic')}>
                        <span>01 · 课题与参群 ({resolvedResearchMembers.length} Bot)</span>
                        <strong>{topicGoal.trim() || '未填写课题目标'}</strong>
                      </div>
                      <div className="dsb-knoll-summary-card" onClick={() => activateStep('refs')}>
                        <span>02 · 参考文献</span>
                        <strong>
                          {seedPapers.length > 0
                            ? `已关联 ${seedPapers.length} 篇参考论文`
                            : '未指定（由 Scout 全网检索）'}
                        </strong>
                      </div>
                      <div className="dsb-knoll-summary-card" onClick={() => activateStep('compute')}>
                        <span>03 · 算力显卡</span>
                        <strong>{currentNode?.name || 'Local'} · {selectedGpuIds.length ? `GPU ${selectedGpuIds.join(',')}` : '自动分配'}</strong>
                      </div>
                      <div className="dsb-knoll-summary-card" onClick={() => activateStep('path')}>
                        <span>04 · 项目环境</span>
                        <strong>{pathMode === 'none' ? '纯调研模式' : repoPath.trim() || remoteRepoPath.trim() || '待绑定或默认目录'}</strong>
                      </div>
                    </div>

                    <div className="dsb-knoll-switch-row">
                      <SolidCheckbox
                        checked={autoStart}
                        onChange={setAutoStart}
                        label="建群后立即跳过表单、自动启动首阶段推进"
                      />
                    </div>

                    {(preflighting || preflight) && (
                      <div className={`dsb-inc-preflight ${preflight?.ok ? 'is-ok' : preflight ? 'is-err' : ''}`}>
                        {preflighting ? (
                          <div className="dsb-inc-preflight-busy">
                            <LabMatrixPulse size={44} active />
                            <div>
                              <strong>正在执行建群前连通性与路径预检…</strong>
                            </div>
                          </div>
                        ) : preflight ? (
                          <div className="dsb-inc-preflight-list">
                            <div className="dsb-inc-preflight-head">
                              <strong>{preflight.ok ? '✓ 预检通过 · 三要素环境已就绪' : '⚠ 预检未通过'}</strong>
                              {preflight.computeTier && <span className="dsb-inc-hw-pill">{preflight.computeTier}</span>}
                            </div>
                            {preflight.checks.map((ck) => (
                              <div key={ck.key} className={`dsb-inc-check-row is-${ck.status}`}>
                                <span className="dsb-inc-check-dot" />
                                <strong>{ck.label}</strong>
                                <span>{ck.message}</span>
                              </div>
                            ))}
                            {preflight.warnings?.map((w, i) => (
                              <div key={i} className="dsb-inc-check-row is-warn">
                                <span className="dsb-inc-check-dot" />
                                <strong>提醒</strong>
                                <span>{w}</span>
                              </div>
                            ))}
                          </div>
                        ) : null}
                      </div>
                    )}
                  </div>
                )}

                {groupKind === 'general' && generalStep === 'members' && (
                  <div className="dsb-knoll-step-pane">
                    <div className="bt-field">
                      <span className="bt-field-label">群名称</span>
                      <SolidInput
                        size="md"
                        autoFocus
                        value={name}
                        onValueChange={setName}
                        placeholder="留空则按成员名自动生成"
                      />
                    </div>
                    <label className="bt-field">
                      <span className="bt-field-label">群公告（可选）</span>
                      <textarea
                        className="dsb-knoll-textarea"
                        rows={2}
                        value={notice}
                        onChange={(e) => setNotice(e.target.value)}
                        placeholder="协作背景与约定…"
                      />
                    </label>
                    <div className="bt-field">
                      <span className="bt-field-label">选择成员（已选 {selectedIds.length}）</span>
                      <div className="dsb-member-picker">
                        {snapshot.bots.map((b) => {
                          const checked = selectedIds.includes(b.id);
                          return (
                            <button
                              key={b.id}
                              type="button"
                              className={`dsb-member-pick ${checked ? 'is-checked' : ''}`}
                              onClick={() => toggleMember(b.id)}
                            >
                              <BotMark bot={b} size={26} badge={false} />
                              <span className="dsb-member-pick-name">{b.name}</span>
                              <span className={`dsb-member-pick-check ${checked ? 'is-checked' : ''}`} aria-hidden="true">
                                {checked && <Icon name="check" size={10} strokeWidth={2.8} />}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                )}

                {groupKind === 'general' && generalStep === 'mode' && (
                  <div className="dsb-knoll-step-pane">
                    <div className="dsb-inc-grid-2">
                      <SolidSelect
                        label="谁来回复"
                        value={mode}
                        onValueChange={(v) => {
                          if (v) setMode(v as 'admin' | 'everyone');
                        }}
                        options={REPLY_MODE_OPTIONS}
                      />
                      {mode === 'admin' && selectedIds.length > 0 && (
                        <SolidSelect
                          label="群管理员"
                          value={adminBotId}
                          onValueChange={(v) => {
                            if (v) setAdminBotId(v);
                          }}
                          options={memberAdminOptions}
                        />
                      )}
                    </div>
                  </div>
                )}

                {error && <div className="bt-error mt-2">{error}</div>}
              </div>

              <div className="dsb-knoll-foot">
                <div className="dsb-knoll-foot-left">
                  <span className="dsb-knoll-step-indicator">
                    步骤 {Math.max(1, currentIdx + 1)} / {steps.length}
                  </span>
                </div>
                <div className="dsb-knoll-foot-btns">
                  {currentIdx > 0 && (
                    <SolidButton
                      size="sm"
                      onClick={() => {
                        const prev = steps[currentIdx - 1];
                        if (prev) activateStep(prev.key);
                      }}
                    >
                      上一步
                    </SolidButton>
                  )}
                  {groupKind === 'research' && activeStep === 'launch' && (
                    <SolidButton size="sm" disabled={preflighting || busy} onClick={() => void runPreflight()}>
                      {preflighting ? '预检中…' : '预检连通性'}
                    </SolidButton>
                  )}
                  {currentIdx < steps.length - 1 ? (
                    <SolidButton
                      variant="primary"
                      size="sm"
                      onClick={() => {
                        const next = steps[currentIdx + 1];
                        if (next) activateStep(next.key);
                      }}
                    >
                      下一步 →
                    </SolidButton>
                  ) : (
                    <SolidButton
                      variant="primary"
                      size="sm"
                      disabled={busy || preflighting || (groupKind === 'research' ? !topicGoal.trim() : selectedIds.length === 0)}
                      onClick={() => void handleCreate()}
                    >
                      {busy
                        ? '创建中…'
                        : groupKind === 'research'
                          ? preflight?.ok
                            ? '锁定环境并创建课题群'
                            : '预检并创建课题群'
                          : '创建群聊'}
                    </SolidButton>
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
