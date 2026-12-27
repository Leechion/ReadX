import { useEffect, useState } from 'react';
import type { DSMcpServer, DSMcpTransport } from '@cbct/shared';
import { api } from '../../../api/client';
import { LabTactileButton } from './leibox/LabLeiBoxKit';
import { McpMarketPanel } from './McpMarketPanel';
import './market-panels.css';

function parseKeyValueLines(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    const colon = trimmed.indexOf(':');
    const sep = eq > 0 ? eq : colon > 0 ? colon : -1;
    if (sep <= 0) continue;
    const k = trimmed.slice(0, sep).trim();
    const v = trimmed.slice(sep + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

function splitCommandArgs(raw: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch ?? '')) {
      if (cur) {
        out.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}

export function McpSettingsSection() {
  const [servers, setServers] = useState<DSMcpServer[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState('');
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const [activeTab, setActiveTab] = useState<'market' | 'installed' | 'manual' | 'local'>('market');
  const [mode, setMode] = useState<'form' | 'json'>('form');
  const [name, setName] = useState('');
  const [transport, setTransport] = useState<DSMcpTransport>('stdio');
  const [command, setCommand] = useState('npx');
  const [argsText, setArgsText] = useState('');
  const [url, setUrl] = useState('');
  const [kvText, setKvText] = useState('');
  const [jsonInput, setJsonInput] = useState('');

  const [expandedId, setExpandedId] = useState('');
  const [activeCall, setActiveCall] = useState<{ serverId: string; tool: string } | null>(null);
  const [callArgsJson, setCallArgsJson] = useState('{}');
  const [callBusy, setCallBusy] = useState(false);
  const [callOutput, setCallOutput] = useState('');

  // Local ReadX MCP Server config (for Cursor / Claude Code / VS Code)
  const [localCfg, setLocalCfg] = useState<{
    endpoint: string;
    tools: Array<{ name: string; description: string }>;
    resources: Array<{ uri: string; name: string }>;
    mcpServersConfig: Record<string, unknown>;
    vscodeConfig: Record<string, unknown>;
  } | null>(null);
  const [copiedLocal, setCopiedLocal] = useState<'' | 'mcp' | 'vscode'>('');

  // External MCP Resources inspection state
  const [resourcesByServer, setResourcesByServer] = useState<
    Record<string, Array<{ uri: string; name?: string; description?: string; mimeType?: string }>>
  >({});
  const [resBusyId, setResBusyId] = useState('');
  const [resReadOut, setResReadOut] = useState<{ serverId: string; uri: string; text: string } | null>(null);

  useEffect(() => {
    if (activeTab === 'local' && !localCfg) {
      void api.localMcpClientConfig().then(setLocalCfg).catch(() => {});
    }
  }, [activeTab, localCfg]);

  const handleLoadResources = async (srv: DSMcpServer) => {
    setResBusyId(srv.id);
    setFeedback(null);
    try {
      const res = await api.researchbotMcpServerResources(srv.id);
      setResourcesByServer((prev) => ({ ...prev, [srv.id]: res.resources ?? [] }));
      setExpandedId(srv.id);
      if ((res.resources ?? []).length === 0) {
        setFeedback({ kind: 'ok', text: `${srv.name} 未声明可列出的 MCP Resources。` });
      }
    } catch (e) {
      setFeedback({ kind: 'err', text: `获取 Resources 失败：${e instanceof Error ? e.message : String(e)}` });
    } finally {
      setResBusyId('');
    }
  };

  const handleReadResource = async (serverId: string, uri: string) => {
    setResReadOut({ serverId, uri, text: '正在读取…' });
    try {
      const res = await api.researchbotMcpReadResource(serverId, uri);
      setResReadOut({ serverId, uri, text: JSON.stringify(res.contents ?? res.raw, null, 2) });
    } catch (e) {
      setResReadOut({
        serverId,
        uri,
        text: `读取失败：${e instanceof Error ? e.message : String(e)}`,
      });
    }
  };

  const loadServers = async () => {
    setLoading(true);
    try {
      const res = await api.researchbotMcpServers();
      setServers(res.servers ?? []);
    } catch (e) {
      setFeedback({ kind: 'err', text: `加载 MCP 服务器失败：${e instanceof Error ? e.message : String(e)}` });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadServers();
  }, []);

  const handleSaveForm = async () => {
    if (!name.trim()) return;
    setSaving(true);
    setFeedback(null);
    try {
      const kv = parseKeyValueLines(kvText);
      const res = await api.researchbotSaveMcpServer({
        name: name.trim(),
        transport,
        command: transport === 'stdio' ? command.trim() : '',
        args: transport === 'stdio' ? splitCommandArgs(argsText) : [],
        env: transport === 'stdio' ? kv : undefined,
        url: transport === 'http' ? url.trim() : '',
        headers: transport === 'http' ? kv : undefined,
        enabled: true,
      });
      setServers(res.servers ?? []);
      setName('');
      setArgsText('');
      setUrl('');
      setKvText('');
      setFeedback({ kind: 'ok', text: '已保存 MCP 服务器，可点击「同步工具」探测可用能力。' });
    } catch (e) {
      setFeedback({ kind: 'err', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setSaving(false);
    }
  };

  const handleImportJson = async () => {
    setSaving(true);
    setFeedback(null);
    try {
      const parsed = JSON.parse(jsonInput) as Record<string, unknown>;
      const map =
        parsed && typeof parsed === 'object' && 'mcpServers' in parsed && parsed.mcpServers && typeof parsed.mcpServers === 'object'
          ? (parsed.mcpServers as Record<string, unknown>)
          : parsed;
      const res = await api.researchbotImportMcpJson(map);
      setServers(res.servers ?? []);
      setJsonInput('');
      setMode('form');
      setFeedback({ kind: 'ok', text: `已导入 ${res.importedIds.length} 个 MCP 服务器配置。` });
    } catch (e) {
      setFeedback({ kind: 'err', text: `JSON 导入失败：${e instanceof Error ? e.message : String(e)}` });
    } finally {
      setSaving(false);
    }
  };

  const handleSync = async (srv: DSMcpServer) => {
    setBusyId(srv.id);
    setFeedback(null);
    try {
      const res = await api.researchbotSyncMcpServer(srv.id);
      setServers(res.servers ?? []);
      setExpandedId(srv.id);
      setFeedback({
        kind: 'ok',
        text: `「${srv.name}」握手成功，发现 ${res.tools.length} 个工具（${res.elapsedMs}ms）。`,
      });
    } catch (e) {
      await loadServers();
      setFeedback({
        kind: 'err',
        text: `「${srv.name}」同步失败：${e instanceof Error ? e.message : String(e)}`,
      });
    } finally {
      setBusyId('');
    }
  };

  const handleRunToolCall = async () => {
    if (!activeCall) return;
    setCallBusy(true);
    setCallOutput('');
    try {
      const parsedArgs = callArgsJson.trim() ? (JSON.parse(callArgsJson) as Record<string, unknown>) : {};
      const res = await api.researchbotCallMcpTool(activeCall.serverId, activeCall.tool, parsedArgs);
      setCallOutput(`[${res.ok ? 'OK' : 'ERROR'} · ${res.elapsedMs}ms]\n${res.content}`);
    } catch (e) {
      setCallOutput(`[调用失败]\n${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setCallBusy(false);
    }
  };

  return (
    <div className="bt-set-section">
      <div className="rxm-subtabs" style={{ marginBottom: 10 }}>
        <h3 style={{ margin: 0 }}>MCP 市场</h3>
        <div className="rxm-seg" role="tablist" aria-label="MCP 管理视图">
          <button
            type="button"
            role="tab"
            className="rxm-seg-btn"
            aria-pressed={activeTab === 'market'}
            onClick={() => setActiveTab('market')}
          >
            MCP Market
          </button>
          <button
            type="button"
            role="tab"
            className="rxm-seg-btn"
            aria-pressed={activeTab === 'installed'}
            onClick={() => setActiveTab('installed')}
          >
            已安装
            <span className="rxm-count-pill">{servers.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            className="rxm-seg-btn"
            aria-pressed={activeTab === 'manual'}
            onClick={() => setActiveTab('manual')}
          >
            手动 / JSON
          </button>
          <button
            type="button"
            role="tab"
            className="rxm-seg-btn"
            aria-pressed={activeTab === 'local'}
            onClick={() => setActiveTab('local')}
          >
            本机 MCP Server
          </button>
        </div>
      </div>

      {feedback && (
        <div
          className="bt-set-card dsb-pad-card"
          style={{
            marginBottom: 12,
            borderColor: feedback.kind === 'err' ? 'rgba(239,68,68,0.45)' : 'rgba(16,185,129,0.45)',
          }}
        >
          <span className="bt-set-hint" style={{ color: feedback.kind === 'err' ? '#ef4444' : '#10b981' }}>
            {feedback.text}
          </span>
        </div>
      )}

      {activeTab === 'local' && (
      <div className="bt-set-card dsb-pad-card" style={{ marginBottom: 14, display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
          <div>
            <strong style={{ fontSize: 13.5 }}>ReadX 本地 MCP Server</strong>
            <div className="bt-set-hint" style={{ fontFamily: 'monospace', fontSize: 11.5, marginTop: 2 }}>
              {localCfg?.endpoint ?? 'http://127.0.0.1:18765/v1/mcp'}
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <LabTactileButton
              variant="primary"
              size="sm"
              disabled={!localCfg}
              onClick={async () => {
                if (!localCfg) return;
                await navigator.clipboard?.writeText(JSON.stringify(localCfg.mcpServersConfig, null, 2));
                setCopiedLocal('mcp');
                window.setTimeout(() => setCopiedLocal(''), 1800);
              }}
            >
              {copiedLocal === 'mcp' ? '已复制 mcpServers ✓' : '复制 Cursor / Claude Code 配置'}
            </LabTactileButton>
            <button
              type="button"
              className="bt-more"
              disabled={!localCfg}
              onClick={async () => {
                if (!localCfg) return;
                await navigator.clipboard?.writeText(JSON.stringify(localCfg.vscodeConfig, null, 2));
                setCopiedLocal('vscode');
                window.setTimeout(() => setCopiedLocal(''), 1800);
              }}
            >
              {copiedLocal === 'vscode' ? '已复制 VS Code ✓' : '复制 VS Code 配置'}
            </button>
          </div>
        </div>

        {localCfg && (
          <>
            <pre
              style={{
                margin: 0,
                padding: 10,
                borderRadius: 8,
                background: 'rgba(128,128,128,0.08)',
                fontSize: 11.5,
                overflowX: 'auto',
              }}
            >
              {JSON.stringify(localCfg.mcpServersConfig, null, 2)}
            </pre>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {localCfg.tools.map((t) => (
                <span
                  key={t.name}
                  title={t.description}
                  style={{
                    fontSize: 11.5,
                    fontFamily: 'monospace',
                    padding: '3px 8px',
                    borderRadius: 6,
                    background: 'rgba(128,128,128,0.10)',
                  }}
                >
                  {t.name}
                </span>
              ))}
            </div>
          </>
        )}
      </div>
      )}

      {activeTab === 'market' && (
        <McpMarketPanel
          onInstalled={(nextServers, noticeText) => {
            setServers(nextServers);
            setFeedback({ kind: 'ok', text: noticeText });
          }}
        />
      )}

      {activeTab === 'manual' && (
      <div className="bt-set-card dsb-pad-card" style={{ marginBottom: 14 }}>
        <div className="dsb-card-actions" style={{ justifyContent: 'space-between', marginBottom: 10, marginTop: 0 }}>
          <strong style={{ fontSize: 13 }}>添加 MCP 服务器</strong>
          <div style={{ display: 'flex', gap: 6 }}>
            <button
              type="button"
              className="bt-more"
              onClick={() => setMode(mode === 'form' ? 'json' : 'form')}
            >
              {mode === 'form' ? '粘贴 mcpServers JSON 批量导入' : '切换为表单填写'}
            </button>
          </div>
        </div>

        {mode === 'form' ? (
          <>
            <div className="dsb-grid2">
              <input
                className="bt-input"
                placeholder="服务器名称（如 filesystem / arxiv-mcp）"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
              <select
                className="bt-input"
                value={transport}
                onChange={(e) => setTransport(e.target.value as DSMcpTransport)}
              >
                <option value="stdio">stdio（本地命令子进程）</option>
                <option value="http">http（远程 Streamable HTTP / SSE）</option>
              </select>
            </div>

            {transport === 'stdio' ? (
              <div className="dsb-grid2" style={{ marginTop: 8 }}>
                <input
                  className="bt-input"
                  placeholder="启动命令（如 npx / uvx / python）"
                  value={command}
                  onChange={(e) => setCommand(e.target.value)}
                />
                <input
                  className="bt-input"
                  placeholder="参数（空格分隔，如 -y @modelcontextprotocol/server-filesystem .）"
                  value={argsText}
                  onChange={(e) => setArgsText(e.target.value)}
                />
              </div>
            ) : (
              <div style={{ marginTop: 8 }}>
                <input
                  className="bt-input"
                  style={{ width: '100%' }}
                  placeholder="输入远程或本地 MCP Streamable HTTP Endpoint 地址"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                />
              </div>
            )}

            <textarea
              className="bt-input"
              rows={2}
              style={{ width: '100%', marginTop: 8, fontFamily: 'monospace', fontSize: 12 }}
              placeholder={
                transport === 'stdio'
                  ? '可选环境变量（每行 KEY=VALUE，将加密存储）'
                  : '可选自定义请求头（每行 Header-Name=Value，如 Authorization=Bearer ...）'
              }
              value={kvText}
              onChange={(e) => setKvText(e.target.value)}
            />

            <div className="dsb-card-actions">
              <LabTactileButton
                variant="primary"
                size="sm"
                disabled={
                  saving ||
                  !name.trim() ||
                  (transport === 'stdio' ? !command.trim() : !url.trim())
                }
                onClick={handleSaveForm}
              >
                {saving ? '保存中…' : '保存 MCP 服务器'}
              </LabTactileButton>
            </div>
          </>
        ) : (
          <>
            <textarea
              className="bt-input"
              rows={6}
              style={{ width: '100%', fontFamily: 'monospace', fontSize: 12 }}
              placeholder={'{\n  "mcpServers": {\n    "fetch": {\n      "command": "uvx",\n      "args": ["mcp-server-fetch"]\n    }\n  }\n}'}
              value={jsonInput}
              onChange={(e) => setJsonInput(e.target.value)}
            />
            <div className="dsb-card-actions">
              <LabTactileButton
                variant="primary"
                size="sm"
                disabled={saving || !jsonInput.trim()}
                onClick={handleImportJson}
              >
                {saving ? '导入中…' : '导入 JSON 配置'}
              </LabTactileButton>
            </div>
          </>
        )}
      </div>
      )}

      {activeTab === 'installed' && (
      <div className="bt-set-card">
        {loading ? (
          <div className="bt-set-row">
            <span className="bt-set-hint">正在加载 MCP 服务器列表…</span>
          </div>
        ) : servers.length === 0 ? (
          <div className="bt-set-row">
            <span className="bt-set-hint">暂未配置任何 MCP 服务器。</span>
          </div>
        ) : (
          servers.map((srv) => {
            const isExpanded = expandedId === srv.id;
            const isBusy = busyId === srv.id;
            return (
              <div key={srv.id} style={{ borderBottom: '1px solid var(--border-subtle, rgba(128,128,128,0.16))' }}>
                <div className="bt-set-row">
                  <span className="bt-set-copy">
                    <span>
                      <strong>{srv.name}</strong>{' '}
                      <span className="bt-set-hint">
                        [{srv.transport}] · {srv.enabled ? '已启用' : '已禁用'} · 已发现 {srv.toolCount} 个工具
                      </span>
                    </span>
                    <span className="bt-set-hint" style={{ fontFamily: 'monospace', fontSize: 11 }}>
                      {srv.transport === 'stdio'
                        ? `${srv.command} ${srv.args.join(' ')}`.trim()
                        : srv.url}
                    </span>
                    {srv.lastError && (
                      <span className="bt-set-hint" style={{ color: '#ef4444' }}>
                        上次同步错误：{srv.lastError}
                      </span>
                    )}
                  </span>

                  <div style={{ display: 'flex', gap: 6, flexShrink: 0, alignItems: 'center' }}>
                    <button
                      type="button"
                      className="bt-more"
                      disabled={isBusy}
                      onClick={() => void handleSync(srv)}
                    >
                      {isBusy ? '同步中…' : '同步工具'}
                    </button>
                    <button
                      type="button"
                      className="bt-more"
                      disabled={resBusyId === srv.id}
                      onClick={() => void handleLoadResources(srv)}
                    >
                      {resBusyId === srv.id ? '读取中…' : 'Resources'}
                    </button>
                    <button
                      type="button"
                      className="bt-more"
                      onClick={() => setExpandedId(isExpanded ? '' : srv.id)}
                    >
                      {isExpanded ? '收起' : `工具 (${srv.toolCount})`}
                    </button>
                    <button
                      type="button"
                      className="bt-more"
                      onClick={async () => {
                        const res = await api.researchbotToggleMcpServer(srv.id, !srv.enabled);
                        setServers(res.servers ?? []);
                      }}
                    >
                      {srv.enabled ? '禁用' : '启用'}
                    </button>
                    <button
                      type="button"
                      className="bt-more"
                      onClick={async () => {
                        const res = await api.researchbotDeleteMcpServer(srv.id);
                        setServers(res.servers ?? []);
                      }}
                    >
                      删除
                    </button>
                  </div>
                </div>

                {isExpanded && (
                  <div style={{ padding: '0 14px 12px 14px' }}>
                    {srv.tools.length === 0 && !(resourcesByServer[srv.id]?.length) ? (
                      <span className="bt-set-hint">暂无缓存工具，请先点击「同步工具」与 MCP 服务器完成握手。</span>
                    ) : (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                        {(resourcesByServer[srv.id]?.length ?? 0) > 0 && (
                          <div style={{ marginBottom: 6, display: 'flex', flexDirection: 'column', gap: 4 }}>
                            <strong style={{ fontSize: 12 }}>MCP Resources ({resourcesByServer[srv.id]!.length})</strong>
                            {resourcesByServer[srv.id]!.map((r) => (
                              <div
                                key={r.uri}
                                style={{
                                  display: 'flex',
                                  alignItems: 'center',
                                  justifyContent: 'space-between',
                                  gap: 8,
                                  padding: '6px 10px',
                                  borderRadius: 8,
                                  background: 'rgba(14,165,233,0.08)',
                                }}
                              >
                                <div style={{ minWidth: 0 }}>
                                  <code style={{ fontSize: 11.5 }}>{r.uri}</code>
                                  {r.name && <span className="bt-set-hint"> · {r.name}</span>}
                                </div>
                                <button
                                  type="button"
                                  className="bt-more"
                                  onClick={() => void handleReadResource(srv.id, r.uri)}
                                >
                                  读取
                                </button>
                              </div>
                            ))}
                            {resReadOut && resReadOut.serverId === srv.id && (
                              <pre
                                style={{
                                  margin: '4px 0 0',
                                  padding: 8,
                                  borderRadius: 6,
                                  background: 'rgba(0,0,0,0.22)',
                                  fontSize: 11,
                                  maxHeight: 200,
                                  overflow: 'auto',
                                  whiteSpace: 'pre-wrap',
                                }}
                              >
                                {`[${resReadOut.uri}]\n${resReadOut.text}`}
                              </pre>
                            )}
                          </div>
                        )}
                        {srv.tools.map((tool) => {
                          const isTesting = activeCall?.serverId === srv.id && activeCall?.tool === tool.name;
                          return (
                            <div
                              key={tool.name}
                              style={{
                                padding: '8px 10px',
                                borderRadius: 8,
                                background: 'rgba(128,128,128,0.08)',
                              }}
                            >
                              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                                <div>
                                  <code style={{ fontWeight: 600 }}>{tool.name}</code>
                                  {tool.description && (
                                    <div className="bt-set-hint" style={{ marginTop: 2 }}>
                                      {tool.description}
                                    </div>
                                  )}
                                </div>
                                <button
                                  type="button"
                                  className="bt-more"
                                  onClick={() => {
                                    if (isTesting) {
                                      setActiveCall(null);
                                      setCallOutput('');
                                    } else {
                                      setActiveCall({ serverId: srv.id, tool: tool.name });
                                      setCallArgsJson('{}');
                                      setCallOutput('');
                                    }
                                  }}
                                >
                                  {isTesting ? '关闭试调' : '在线试调'}
                                </button>
                              </div>

                              {isTesting && (
                                <div style={{ marginTop: 8 }}>
                                  <textarea
                                    className="bt-input"
                                    rows={3}
                                    style={{ width: '100%', fontFamily: 'monospace', fontSize: 12 }}
                                    value={callArgsJson}
                                    onChange={(e) => setCallArgsJson(e.target.value)}
                                    placeholder='{"arg": "value"}'
                                  />
                                  <div className="dsb-card-actions" style={{ marginTop: 6 }}>
                                    <LabTactileButton
                                      variant="primary"
                                      size="sm"
                                      disabled={callBusy}
                                      onClick={handleRunToolCall}
                                    >
                                      {callBusy ? '执行中…' : `调用 ${tool.name}`}
                                    </LabTactileButton>
                                  </div>
                                  {callOutput && (
                                    <pre
                                      style={{
                                        marginTop: 8,
                                        padding: 8,
                                        borderRadius: 6,
                                        background: 'rgba(0,0,0,0.22)',
                                        fontSize: 11,
                                        maxHeight: 220,
                                        overflow: 'auto',
                                        whiteSpace: 'pre-wrap',
                                      }}
                                    >
                                      {callOutput}
                                    </pre>
                                  )}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
      )}
    </div>
  );
}
