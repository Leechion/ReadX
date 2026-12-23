import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { api, request } from '../../api/client';
import { mailApi } from '../../api/mail';
import { ProviderLogo } from '../providerLogos';
import { Icon } from '../ui/Icon';
import { loadThemeSweep } from '../research/researchbot/leibox/liquid-glass/theme-turn';
import { BeliefCardDeck } from './BeliefCardDeck';
import './setupGate.css';

interface ProviderPreset {
  id: string;
  name: string;
  kind: 'openai' | 'anthropic' | 'codex' | 'claude' | 'kimi' | 'workbuddy' | 'magpie';
  baseURL?: string;
  model?: string;
  local?: boolean;
  logo?: string;
  custom?: boolean;
}

const LOCAL_LOOPBACK = ['127.0.0', '.1'].join('');
const DEFAULT_MAGPIE_URL = `http://${LOCAL_LOOPBACK}:3425/v1`;
const PADDLE_TOKEN_URL = 'https://aistudio.baidu.com/account/accessToken';
const GITHUB_TOKEN_URL = 'https://github.com/settings/tokens/new?scopes=read:user,public_repo&description=ReadX';

const AI_PROVIDERS: ProviderPreset[] = [
  { id: 'magpie', name: 'Magpie 网关', kind: 'magpie', baseURL: DEFAULT_MAGPIE_URL, model: 'workbuddy/deepseek-v4.1-flash', local: true },
  { id: 'deepseek', name: 'DeepSeek', kind: 'openai', baseURL: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  { id: 'kimi', name: 'Kimi', kind: 'openai', baseURL: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k' },
  { id: 'qwen', name: '通义千问', kind: 'openai', baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
  { id: 'glm', name: '智谱 GLM', kind: 'openai', baseURL: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-plus' },
  { id: 'siliconflow', name: '硅基流动', kind: 'openai', baseURL: 'https://api.siliconflow.cn/v1' },
  { id: 'volcengine', name: '火山方舟', kind: 'openai', baseURL: 'https://ark.cn-beijing.volces.com/api/v3' },
  { id: 'qianfan', name: '百度千帆', kind: 'openai', baseURL: 'https://qianfan.baidubce.com/v2', model: 'deepseek-r1' },
  { id: 'tokenhub', name: '腾讯 TokenHub', kind: 'openai', baseURL: 'https://tokenhub.tencentmaas.com/v1', model: 'hy3' },
  { id: 'hunyuan', name: '腾讯混元', kind: 'openai', baseURL: 'https://api.hunyuan.cloud.tencent.com/v1', model: 'hunyuan-turbos-latest' },
  { id: 'openai', name: 'OpenAI', kind: 'openai', baseURL: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  { id: 'gemini', name: 'Google Gemini', kind: 'openai', baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-3.8-flash' },
  { id: 'xai', name: 'xAI / Grok', kind: 'openai', baseURL: 'https://api.x.ai/v1', model: 'grok-4.7' },
  { id: 'groq', name: 'Groq', kind: 'openai', baseURL: 'https://api.groq.com/openai/v1', model: 'llama-3.1-8b-instant' },
  { id: 'mistral', name: 'Mistral AI', kind: 'openai', baseURL: 'https://api.mistral.ai/v1', model: 'mistral-small-latest' },
  { id: 'deepinfra', name: 'DeepInfra', kind: 'openai', baseURL: 'https://api.deepinfra.com/v1/openai', model: 'deepseek-ai/DeepSeek-V4.1-Flash' },
  { id: 'anthropic', name: 'Anthropic', kind: 'anthropic', baseURL: 'https://api.anthropic.com/v1', model: 'claude-sonnet-4-5' },
  { id: 'openrouter', name: 'OpenRouter', kind: 'openai', baseURL: 'https://openrouter.ai/api/v1' },
  { id: 'ollama', name: '本机 Ollama', kind: 'openai', baseURL: `http://${LOCAL_LOOPBACK}:11434/v1`, model: 'qwen2.5:7b', local: true },
  { id: 'lmstudio', name: 'LM Studio', kind: 'openai', baseURL: `http://${LOCAL_LOOPBACK}:1234/v1`, local: true },
  { id: 'codex', name: 'Codex CLI', kind: 'codex', logo: 'openai' },
  { id: 'workbuddy', name: 'WorkBuddy', kind: 'workbuddy', logo: 'workbuddy' },
  { id: 'claude-cli', name: 'Claude CLI', kind: 'claude', logo: 'claude' },
  { id: 'kimi-cli', name: 'Kimi CLI', kind: 'kimi', logo: 'kimi' },
  { id: 'custom', name: '自定义', kind: 'openai', custom: true },
];

type StepState = 'checking' | 'done' | 'pending' | 'skipped' | 'error';

const CARD_TITLES = [
  '1 · OCR 配置',
  '2 · AI 服务配置',
  '3 · Bot 配置',
  '4 · 个人邮箱',
  '5 · 授权 GitHub',
  '文献精读与翻译',
  'LaTeX Studio',
  '研究工作台',
  '准备就绪',
] as const;

const CARD_QUESTIONS = [
  '配置百度 PaddleOCR 令牌，开启 PDF 版面识别与高精度公式抽取。',
  '优先自动探测本机 Magpie 网关；若未运行，可任选下方 AI 服务商接入。',
  '默认全部智能体跟随全局 AI 模型，进入 ReadX Lab 后可逐个单独配置。',
  '接入个人邮箱以同步审稿邀请与学术邮件（可随时跳过）。',
  '授权 GitHub Personal Access Token 以解锁瀑布流与仓库探索（可随时跳过）。',
  '双栏原文对照、公式保护翻译与五重奏深度精读，一键沉淀研究笔记。',
  '实时预览 lualatex / xelatex / pdflatex，内置 AI 编译排错助教。',
  '待办、番茄钟、顶会截稿倒计时与研究灵感画布，和灵枢实时双向同步。',
  '环境检测已完成，点击下方按钮通过液态玻璃转场进入 ReadX。',
] as const;

interface ReadXSetupGateProps {
  theme: 'light' | 'dark';
  onComplete: () => void;
}

export function ReadXSetupGate({ onComplete }: ReadXSetupGateProps) {
  const [deckIndex, setDeckIndex] = useState(0);
  const [activeCard, setActiveCard] = useState<number | null>(0);
  const [viewportH, setViewportH] = useState(() =>
    typeof window !== 'undefined' ? window.innerHeight : 760,
  );
  const enteringRef = useRef(false);
  const enterBtnRef = useRef<HTMLButtonElement | null>(null);
  const [enterPhase, setEnterPhase] = useState<'idle' | 'loading' | 'ready'>('idle');
  const entering = enterPhase !== 'idle';

  // Step statuses
  const [ocrState, setOcrState] = useState<StepState>('checking');
  const [ocrToken, setOcrToken] = useState('');
  const [ocrBusy, setOcrBusy] = useState(false);
  const [ocrMsg, setOcrMsg] = useState('');

  const [aiState, setAiState] = useState<StepState>('checking');
  const [magpieInfo, setMagpieInfo] = useState<{
    available: boolean;
    version?: string;
    modelCount?: number;
    baseURL: string;
    error?: string;
  } | null>(null);
  const [selectedPreset, setSelectedPreset] = useState<string>('deepseek');
  const [aiBaseURL, setAiBaseURL] = useState('https://api.deepseek.com/v1');
  const [aiModel, setAiModel] = useState('deepseek-chat');
  const [aiKey, setAiKey] = useState('');
  const [aiBusy, setAiBusy] = useState(false);
  const [aiMsg, setAiMsg] = useState('');
  const [aiConfiguredSummary, setAiConfiguredSummary] = useState('');

  const [botState, setBotState] = useState<StepState>('done');

  const [mailState, setMailState] = useState<StepState>('checking');
  const [mailEmail, setMailEmail] = useState('');
  const [mailSecret, setMailSecret] = useState('');
  const [mailImapHost, setMailImapHost] = useState('');
  const [mailSmtpHost, setMailSmtpHost] = useState('');
  const [mailBusy, setMailBusy] = useState(false);
  const [mailMsg, setMailMsg] = useState('');
  const [mailConnectedLabel, setMailConnectedLabel] = useState('');

  const [ghState, setGhState] = useState<StepState>('checking');
  const [ghToken, setGhToken] = useState('');
  const [ghBusy, setGhBusy] = useState(false);
  const [ghMsg, setGhMsg] = useState('');
  const [ghUserLogin, setGhUserLogin] = useState('');

  useEffect(() => {
    const onResize = () => setViewportH(window.innerHeight);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(() => {
    let stopWarm: (() => void) | undefined;
    let alive = true;
    const timer = window.setTimeout(() => {
      void loadThemeSweep()
        .then(({ warmSweep }) => {
          if (!alive) return;
          stopWarm = warmSweep(enterBtnRef.current ?? undefined, 'center');
        })
        .catch(() => {});
    }, 1200);
    return () => {
      alive = false;
      window.clearTimeout(timer);
      stopWarm?.();
    };
  }, []);

  const probeAll = useCallback(async (signal?: AbortSignal) => {
    // 1. OCR probe
    setOcrState('checking');
    void api
      .ocrSettings(signal)
      .then((res) => {
        if (signal?.aborted) return;
        const ok = Boolean(res?.configured || res?.providers?.paddle?.configured);
        setOcrState(ok ? 'done' : 'pending');
        setOcrMsg(ok ? '已检测到 PaddleOCR 令牌配置' : '尚未配置 PaddleOCR 令牌');
      })
      .catch(() => {
        if (signal?.aborted) return;
        setOcrState('pending');
        setOcrMsg('无法读取 OCR 配置，请粘贴令牌后重试');
      });

    // 2. AI + Magpie auto-detect & auto-configure
    setAiState('checking');
    void api
      .settings()
      .then(async (res) => {
        if (signal?.aborted) return;
        const mp = res?.magpie;
        const mpUrl = mp?.baseURL || DEFAULT_MAGPIE_URL;
        setMagpieInfo({
          available: Boolean(mp?.available),
          version: mp?.version,
          modelCount: mp?.modelCount,
          baseURL: mpUrl,
          error: mp?.error,
        });
        if (mp?.available) {
          try {
            const list = await api.listModels({ provider: 'magpie', baseURL: mpUrl });
            const chosenModel =
              res.provider === 'magpie' && res.model
                ? res.model
                : list.models?.[0] || 'workbuddy/deepseek-v4.1-flash';
            await api.saveSettings({
              provider: 'magpie',
              baseURL: mpUrl,
              model: chosenModel,
            });
            if (signal?.aborted) return;
            setAiState('done');
            setSelectedPreset('magpie');
            setAiBaseURL(mpUrl);
            setAiModel(chosenModel);
            setAiConfiguredSummary(`Magpie 网关 · ${chosenModel}`);
            setAiMsg(
              `已自动检测到本机 Magpie${mp.version ? ` v${mp.version}` : ''}（${mp.modelCount || list.models?.length || 0} 个模型）并完成配置`,
            );
            setBotState('done');
            return;
          } catch {
            // Fall through to check existing config / manual list
          }
        }
        if (res?.status?.configured) {
          setAiState('done');
          setAiConfiguredSummary(`${res.provider} · ${res.model || '默认模型'}`);
          setAiMsg(`已配置 ${res.provider}（${res.model || '默认'}）`);
          setSelectedPreset(res.provider || 'deepseek');
          if (res.baseURL) setAiBaseURL(res.baseURL);
          if (res.model) setAiModel(res.model);
        } else {
          setAiState('pending');
          setAiMsg('未检测到本机 Magpie，请选择下方任意服务商完成配置');
        }
      })
      .catch(() => {
        if (signal?.aborted) return;
        setAiState('pending');
        setAiMsg('未检测到本机 Magpie，请选择下方服务商配置');
      });

    // 3. Mail probe
    setMailState('checking');
    void mailApi
      .listAccounts(signal)
      .then((res) => {
        if (signal?.aborted) return;
        const first = res?.accounts?.[0];
        if (first) {
          setMailState('done');
          setMailConnectedLabel(first.email);
          setMailMsg(`已接入 ${first.email}`);
        } else {
          setMailState('pending');
          setMailMsg('可选：接入学术/个人邮箱，或点击跳过');
        }
      })
      .catch(() => {
        if (signal?.aborted) return;
        setMailState('pending');
      });

    // 4. GitHub probe
    setGhState('checking');
    void request<{ authorized: boolean; user?: { login?: string } | null }>('/v1/github/auth', { signal })
      .then((res) => {
        if (signal?.aborted) return;
        if (res?.authorized) {
          setGhState('done');
          setGhUserLogin(res.user?.login || '已授权');
          setGhMsg(`已授权 @${res.user?.login || 'GitHub'}`);
        } else {
          setGhState('pending');
          setGhMsg('可选：授权 GitHub Token，或点击跳过');
        }
      })
      .catch(() => {
        if (signal?.aborted) return;
        setGhState('pending');
      });
  }, []);

  useEffect(() => {
    const ac = new AbortController();
    void probeAll(ac.signal);
    return () => ac.abort();
  }, [probeAll]);

  const badgeOf = (st: StepState): string => {
    if (st === 'checking') return '检测中';
    if (st === 'done') return '已就绪';
    if (st === 'skipped') return '已跳过';
    if (st === 'error') return '待修正';
    return '待配置';
  };

  const cardBadges = useMemo(
    () => [
      badgeOf(ocrState),
      badgeOf(aiState),
      badgeOf(botState),
      badgeOf(mailState),
      badgeOf(ghState),
      '功能',
      '功能',
      '功能',
      '进入',
    ],
    [ocrState, aiState, botState, mailState, ghState],
  );

  const handlePaste = async (setter: (v: string) => void, msgSetter: (v: string) => void) => {
    try {
      const txt = await navigator.clipboard.readText();
      if (txt.trim()) {
        setter(txt.trim());
        msgSetter('已从剪贴板粘贴');
      } else {
        msgSetter('剪贴板为空');
      }
    } catch {
      msgSetter('无法读取剪贴板，请使用 Cmd/Ctrl+V 粘贴');
    }
  };

  const handleSaveOCR = async (goTo: (idx: number) => void) => {
    const tok = ocrToken.trim();
    if (!tok) {
      setOcrState('error');
      setOcrMsg('请先粘贴百度 PaddleOCR 访问令牌');
      return;
    }
    setOcrBusy(true);
    setOcrMsg('正在保存并检测令牌…');
    try {
      const res = await api.saveOCRSettings({
        provider: 'paddle',
        token: tok,
        baseURL: 'https://paddleocr.aistudio-app.com',
      });
      if (res?.configured || res?.providers?.paddle?.configured) {
        setOcrState('done');
        setOcrMsg('PaddleOCR 令牌已保存并通过配置检测');
        window.setTimeout(() => goTo(1), 500);
      } else {
        setOcrState('error');
        setOcrMsg('令牌已提交，但未检测到有效状态，请核对后重试');
      }
    } catch (err) {
      setOcrState('error');
      setOcrMsg(err instanceof Error ? err.message : 'OCR 配置检测失败');
    } finally {
      setOcrBusy(false);
    }
  };

  const handleSelectPreset = (preset: ProviderPreset) => {
    setSelectedPreset(preset.id);
    if (preset.baseURL) setAiBaseURL(preset.baseURL);
    if (preset.model) setAiModel(preset.model);
    if (preset.custom) {
      setAiBaseURL('');
      setAiModel('');
    }
    setAiMsg(`已选择 ${preset.name}`);
  };

  const handleSaveAI = async (goTo: (idx: number) => void) => {
    const preset = AI_PROVIDERS.find((p) => p.id === selectedPreset);
    if (!preset) return;
    if (!preset.local && preset.kind !== 'codex' && preset.kind !== 'claude' && preset.kind !== 'kimi' && preset.kind !== 'workbuddy' && !aiKey.trim()) {
      setAiState('error');
      setAiMsg(`请填写 ${preset.name} 的 API Key`);
      return;
    }
    setAiBusy(true);
    setAiMsg('正在保存并测试连接…');
    try {
      const saved = await api.saveSettings({
        provider: preset.kind,
        baseURL: aiBaseURL.trim() || preset.baseURL || '',
        model: aiModel.trim() || preset.model || '',
        apiKey: aiKey.trim() || undefined,
      });
      if (saved.status?.configured) {
        setAiState('done');
        setAiConfiguredSummary(`${preset.name} · ${saved.model || aiModel || '默认'}`);
        try {
          const testRes = await api.testAI();
          setAiMsg(
            testRes.ok
              ? `连接成功（${testRes.latencyMs ? `${testRes.latencyMs}ms` : '正常'}），可点击下一张`
              : '已保存配置，测试未返回预期响应',
          );
        } catch (tErr) {
          setAiMsg(`已保存配置（测试提示：${tErr instanceof Error ? tErr.message : '请进入后确认'}）`);
        }
        window.setTimeout(() => goTo(2), 600);
      } else {
        setAiState('error');
        setAiMsg('保存成功但服务商状态仍未就绪，请检查地址与密钥');
      }
    } catch (err) {
      setAiState('error');
      setAiMsg(err instanceof Error ? err.message : '保存 AI 配置失败');
    } finally {
      setAiBusy(false);
    }
  };

  const handleInferMail = async (emailVal: string) => {
    setMailEmail(emailVal);
    if (!emailVal.includes('@')) return;
    try {
      const res = await mailApi.getPresets(emailVal);
      if (res?.inferred) {
        if (!mailImapHost) setMailImapHost(res.inferred.imapHost || '');
        if (!mailSmtpHost) setMailSmtpHost(res.inferred.smtpHost || '');
      }
    } catch {
      /* ignore */
    }
  };

  const handleConnectMail = async (goTo: (idx: number) => void) => {
    if (!mailEmail.trim() || !mailSecret.trim()) {
      setMailState('error');
      setMailMsg('请填写邮箱地址与授权码/密码，或直接跳过');
      return;
    }
    setMailBusy(true);
    setMailMsg('正在测试并接入邮箱…');
    try {
      let imapHost = mailImapHost.trim();
      let smtpHost = mailSmtpHost.trim();
      let imapPort = 993;
      let smtpPort = 465;
      let provider = 'custom';
      if (!imapHost || !smtpHost) {
        const res = await mailApi.getPresets(mailEmail.trim());
        if (res?.inferred) {
          imapHost = imapHost || res.inferred.imapHost;
          smtpHost = smtpHost || res.inferred.smtpHost;
          imapPort = res.inferred.imapPort || 993;
          smtpPort = res.inferred.smtpPort || 465;
          provider = res.inferred.provider || 'custom';
        }
      }
      if (!imapHost || !smtpHost) {
        setMailState('error');
        setMailMsg('未能自动识别 IMAP/SMTP 主机，请展开填写或点击跳过');
        setMailBusy(false);
        return;
      }
      const tested = await mailApi.testAccount({
        email: mailEmail.trim(),
        username: mailEmail.trim(),
        secret: mailSecret.trim(),
        authMode: 'password',
        imapHost,
        imapPort,
        imapSecurity: 'tls',
        smtpHost,
        smtpPort,
        smtpSecurity: 'tls',
      });
      if (!tested.ok) {
        setMailState('error');
        setMailMsg(`连接未通过：${tested.imapMessage || tested.smtpMessage}`);
        setMailBusy(false);
        return;
      }
      await mailApi.createAccount({
        provider,
        displayName: mailEmail.trim().split('@')[0] || mailEmail.trim(),
        email: mailEmail.trim(),
        username: mailEmail.trim(),
        authMode: 'password',
        secret: mailSecret.trim(),
        imapHost,
        imapPort,
        imapSecurity: 'tls',
        smtpHost,
        smtpPort,
        smtpSecurity: 'tls',
        signature: '',
        color: '#2563eb',
      });
      setMailState('done');
      setMailConnectedLabel(mailEmail.trim());
      setMailMsg(`已成功接入 ${mailEmail.trim()}`);
      window.setTimeout(() => goTo(4), 500);
    } catch (err) {
      setMailState('error');
      setMailMsg(err instanceof Error ? err.message : '接入邮箱失败');
    } finally {
      setMailBusy(false);
    }
  };

  const handleSaveGitHub = async (goTo: (idx: number) => void) => {
    const tok = ghToken.trim();
    if (!tok) {
      setGhState('error');
      setGhMsg('请粘贴 GitHub Personal Access Token，或直接跳过');
      return;
    }
    setGhBusy(true);
    setGhMsg('正在验证 GitHub Token…');
    try {
      const res = await request<{
        authorized: boolean;
        user?: { login?: string } | null;
      }>('/v1/github/auth', {
        method: 'PUT',
        body: { token: tok },
      });
      if (res?.authorized) {
        setGhState('done');
        setGhUserLogin(res.user?.login || '已授权');
        setGhMsg(`授权成功：@${res.user?.login || 'GitHub'}`);
        window.setTimeout(() => goTo(5), 500);
      } else {
        setGhState('error');
        setGhMsg('Token 验证未通过，请确认权限后重试');
      }
    } catch (err) {
      setGhState('error');
      setGhMsg(err instanceof Error ? err.message : 'GitHub 授权失败');
    } finally {
      setGhBusy(false);
    }
  };

  const handleEnterReadX = useCallback(() => {
    if (enteringRef.current) return;
    enteringRef.current = true;
    setEnterPhase('loading');
    const finish = () => onComplete();

    if (
      typeof document === 'undefined' ||
      document.hidden ||
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    ) {
      finish();
      return;
    }

    const work = new Promise<void>((resolve) => {
      window.setTimeout(() => {
        setEnterPhase('ready');
        resolve();
      }, 480);
    });

    const isWebKit =
      /AppleWebKit/i.test(navigator.userAgent) &&
      !/Chrome|Chromium|Edg/i.test(navigator.userAgent);

    void loadThemeSweep()
      .then(({ sweepPage }) => {
        const at = { x: window.innerWidth / 2, y: window.innerHeight / 2 };
        const started = sweepPage({
          at,
          under: null,
          span: Math.min(window.innerWidth, window.innerHeight),
          from: 'center',
          colors: ['#009646', '#35ba00', '#8ceb5a', '#c4ff78'],
          lean: true,
          unname: false,
          dpr: isWebKit ? 1 : Math.min(1.5, window.devicePixelRatio || 1),
          tune: {
            look: 'wave',
            from: 'center',
            gather: 480,
            hold: 1.25,
            strike: 1.65,
            beat: 120,
            snap: 380,
            release: 650,
            run: 1180,
            letGo: 200,
          },
          work,
          change: () => {
            flushSync(finish);
          },
        });
        if (!started) {
          void work.then(finish);
        }
      })
      .catch(() => {
        void work.then(finish);
      });
  }, [onComplete]);

  const statusPillClass = (st: StepState) =>
    st === 'done'
      ? 'rx-sc__status is-ok'
      : st === 'error'
        ? 'rx-sc__status is-err'
        : st === 'pending'
          ? 'rx-sc__status is-warn'
          : 'rx-sc__status';

  const renderCardContent = (
    idx: number,
    helpers: { close: () => void; goTo: (next: number) => void },
  ) => {
    const { goTo } = helpers;
    if (idx === 0) {
      return (
        <div className="rx-sc">
          <span className={statusPillClass(ocrState)}>
            <Icon name={ocrState === 'done' ? 'checkCircle' : 'compass'} size={13} />
            {ocrState === 'checking' ? '正在检测本地 OCR 配置…' : badgeOf(ocrState)}
          </span>
          <h3 className="rx-sc__title">百度 PaddleOCR 配置</h3>
          <p className="rx-sc__desc">前往 AI Studio 获取访问令牌后粘贴至此，检测通过即可进入下一张卡片。</p>
          <a className="rx-sc__link" href={PADDLE_TOKEN_URL} target="_blank" rel="noreferrer">
            <Icon name="externalLink" size={13} />
            打开获取令牌页面 (aistudio.baidu.com)
          </a>
          <div className="rx-sc__field">
            <label htmlFor="setup-ocr-token">PaddleOCR Access Token</label>
            <div className="rx-sc__input-row">
              <input
                id="setup-ocr-token"
                type="password"
                spellCheck={false}
                autoComplete="off"
                className="rx-sc__input"
                value={ocrToken}
                onChange={(e) => setOcrToken(e.target.value)}
                placeholder={ocrState === 'done' ? '已配置令牌，如需更换请粘贴新令牌' : '粘贴你的 Access Token'}
              />
              <button
                type="button"
                className="rx-sc__btn"
                onClick={() => void handlePaste(setOcrToken, setOcrMsg)}
              >
                <Icon name="clipboard" size={13} />
                粘贴
              </button>
            </div>
          </div>
          {ocrMsg ? (
            <div className={`rx-sc__feedback${ocrState === 'done' ? ' is-ok' : ocrState === 'error' ? ' is-err' : ''}`}>
              {ocrMsg}
            </div>
          ) : null}
          <div className="rx-sc__btn-row">
            <button
              type="button"
              className="rx-sc__btn is-primary"
              disabled={ocrBusy}
              onClick={() => void handleSaveOCR(goTo)}
            >
              {ocrBusy ? '检测中…' : '保存并检测'}
            </button>
            <button type="button" className="rx-sc__btn" onClick={() => goTo(1)}>
              下一张 →
            </button>
          </div>
        </div>
      );
    }

    if (idx === 1) {
      const currentPreset = AI_PROVIDERS.find((p) => p.id === selectedPreset) ?? AI_PROVIDERS[0]!;
      const needKey =
        !currentPreset.local &&
        currentPreset.kind !== 'codex' &&
        currentPreset.kind !== 'claude' &&
        currentPreset.kind !== 'kimi' &&
        currentPreset.kind !== 'workbuddy';
      return (
        <div className="rx-sc">
          <span className={statusPillClass(aiState)}>
            <Icon name={aiState === 'done' ? 'checkCircle' : 'sparkles'} size={13} />
            {aiState === 'checking'
              ? '正在检测本地 Magpie 网关…'
              : magpieInfo?.available
                ? 'Magpie 已自动连接'
                : badgeOf(aiState)}
          </span>
          <h3 className="rx-sc__title">AI 服务配置</h3>
          {magpieInfo?.available ? (
            <p className="rx-sc__desc">
              已检测到本机 Magpie 网关（{magpieInfo.baseURL}），默认已为你自动配好模型，也可在下方改选其它服务商。
            </p>
          ) : (
            <p className="rx-sc__desc">未检测到运行中的 Magpie，请选择任意 ReadX 支持的服务商完成配置：</p>
          )}

          <div className="rx-sc__providers" role="listbox" aria-label="AI 服务商">
            {AI_PROVIDERS.map((p) => (
              <button
                key={p.id}
                type="button"
                role="option"
                aria-selected={selectedPreset === p.id}
                className={`rx-sc__provider-chip${selectedPreset === p.id ? ' is-selected' : ''}`}
                onClick={() => handleSelectPreset(p)}
              >
                <ProviderLogo id={p.logo || p.id} size={15} />
                <span>{p.name}</span>
              </button>
            ))}
          </div>

          <div className="rx-sc__grid2">
            <div className="rx-sc__field">
              <label htmlFor="setup-ai-url">API 地址</label>
              <input
                id="setup-ai-url"
                spellCheck={false}
                autoComplete="off"
                className="rx-sc__input"
                value={aiBaseURL}
                onChange={(e) => setAiBaseURL(e.target.value)}
                placeholder="https://api.example.com/v1"
              />
            </div>
            <div className="rx-sc__field">
              <label htmlFor="setup-ai-model">模型名称</label>
              <input
                id="setup-ai-model"
                spellCheck={false}
                autoComplete="off"
                className="rx-sc__input"
                value={aiModel}
                onChange={(e) => setAiModel(e.target.value)}
                placeholder={currentPreset.model || '输入模型名'}
              />
            </div>
          </div>

          {needKey ? (
            <div className="rx-sc__field">
              <label htmlFor="setup-ai-key">{currentPreset.name} API Key</label>
              <div className="rx-sc__input-row">
                <input
                  id="setup-ai-key"
                  type="password"
                  className="rx-sc__input"
                  value={aiKey}
                  onChange={(e) => setAiKey(e.target.value)}
                  placeholder="sk-..."
                />
                <button
                  type="button"
                  className="rx-sc__btn"
                  onClick={() => void handlePaste(setAiKey, setAiMsg)}
                >
                  粘贴
                </button>
              </div>
            </div>
          ) : null}

          {aiMsg ? (
            <div className={`rx-sc__feedback${aiState === 'done' ? ' is-ok' : aiState === 'error' ? ' is-err' : ''}`}>
              {aiMsg}
            </div>
          ) : null}

          <div className="rx-sc__btn-row">
            <button
              type="button"
              className="rx-sc__btn is-primary"
              disabled={aiBusy}
              onClick={() => void handleSaveAI(goTo)}
            >
              {aiBusy ? '保存测试中…' : '保存并测试'}
            </button>
            <button type="button" className="rx-sc__btn" onClick={() => void probeAll()}>
              重检 Magpie
            </button>
            <button type="button" className="rx-sc__btn" onClick={() => goTo(2)}>
              下一张 →
            </button>
          </div>
        </div>
      );
    }

    if (idx === 2) {
      return (
        <div className="rx-sc">
          <span className="rx-sc__status is-ok">
            <Icon name="checkCircle" size={13} />
            默认跟随全局
          </span>
          <h3 className="rx-sc__title">Bot 与灵枢配置</h3>
          <p className="rx-sc__desc">
            ReadX Lab 中的「灵枢」个人助理与科研团队成员默认全部跟随全局 AI 配置：
            <strong>{aiConfiguredSummary || '（将在第 2 张完成配置后自动生效）'}</strong>
          </p>
          <div className="rx-sc__feedback is-ok">
            提示：进入 ReadX 后，你随时可以打开左侧 <strong>ReadX Lab → 成员详情 / 设置</strong>，为总管、文献侦察、代码工程、审稿人或灵枢单独指定不同模型与推理深度。
          </div>
          <div className="rx-sc__btn-row">
            <button type="button" className="rx-sc__btn is-primary" onClick={() => { setBotState('done'); goTo(3); }}>
              好的，下一张 →
            </button>
            <button type="button" className="rx-sc__btn is-ghost" onClick={() => goTo(1)}>
              ← 返回 AI 配置
            </button>
          </div>
        </div>
      );
    }

    if (idx === 3) {
      return (
        <div className="rx-sc">
          <span className={statusPillClass(mailState)}>
            <Icon name={mailState === 'done' ? 'checkCircle' : 'mail'} size={13} />
            {mailConnectedLabel ? `已接入 ${mailConnectedLabel}` : badgeOf(mailState)}
          </span>
          <h3 className="rx-sc__title">接入个人邮箱（可选）</h3>
          <p className="rx-sc__desc">自动识别 arXiv 推送、审稿邀请与截稿邮件，并由灵枢转为研究待办。也可先跳过。</p>
          <div className="rx-sc__grid2">
            <div className="rx-sc__field">
              <label htmlFor="setup-mail-email">邮箱地址</label>
              <input
                id="setup-mail-email"
                className="rx-sc__input"
                value={mailEmail}
                onChange={(e) => void handleInferMail(e.target.value)}
                placeholder="you@example.com"
              />
            </div>
            <div className="rx-sc__field">
              <label htmlFor="setup-mail-secret">授权码 / 密码</label>
              <input
                id="setup-mail-secret"
                type="password"
                className="rx-sc__input"
                value={mailSecret}
                onChange={(e) => setMailSecret(e.target.value)}
                placeholder="IMAP/SMTP 授权码"
              />
            </div>
          </div>
          <div className="rx-sc__grid2">
            <div className="rx-sc__field">
              <label htmlFor="setup-mail-imap">IMAP 主机（留空自动识别）</label>
              <input
                id="setup-mail-imap"
                className="rx-sc__input"
                value={mailImapHost}
                onChange={(e) => setMailImapHost(e.target.value)}
                placeholder="imap.example.com"
              />
            </div>
            <div className="rx-sc__field">
              <label htmlFor="setup-mail-smtp">SMTP 主机（留空自动识别）</label>
              <input
                id="setup-mail-smtp"
                className="rx-sc__input"
                value={mailSmtpHost}
                onChange={(e) => setMailSmtpHost(e.target.value)}
                placeholder="smtp.example.com"
              />
            </div>
          </div>
          {mailMsg ? (
            <div className={`rx-sc__feedback${mailState === 'done' ? ' is-ok' : mailState === 'error' ? ' is-err' : ''}`}>
              {mailMsg}
            </div>
          ) : null}
          <div className="rx-sc__btn-row">
            <button
              type="button"
              className="rx-sc__btn is-primary"
              disabled={mailBusy}
              onClick={() => void handleConnectMail(goTo)}
            >
              {mailBusy ? '连接中…' : '测试并接入'}
            </button>
            <button
              type="button"
              className="rx-sc__btn"
              onClick={() => {
                setMailState('skipped');
                setMailMsg('已跳过，后续可在「邮箱」页随时接入');
                goTo(4);
              }}
            >
              跳过此步 →
            </button>
          </div>
        </div>
      );
    }

    if (idx === 4) {
      return (
        <div className="rx-sc">
          <span className={statusPillClass(ghState)}>
            <Icon name={ghState === 'done' ? 'checkCircle' : 'lock'} size={13} />
            {ghUserLogin ? `已授权 @${ghUserLogin}` : badgeOf(ghState)}
          </span>
          <h3 className="rx-sc__title">授权个人 GitHub（可选）</h3>
          <p className="rx-sc__desc">用于工作台 GitHub 瀑布流、收藏同步与更高 API 速率限制。也可以先跳过。</p>
          <a className="rx-sc__link" href={GITHUB_TOKEN_URL} target="_blank" rel="noreferrer">
            <Icon name="externalLink" size={13} />
            前往 GitHub 生成 Personal Access Token
          </a>
          <div className="rx-sc__field">
            <label htmlFor="setup-gh-token">GitHub Token</label>
            <div className="rx-sc__input-row">
              <input
                id="setup-gh-token"
                type="password"
                className="rx-sc__input"
                value={ghToken}
                onChange={(e) => setGhToken(e.target.value)}
                placeholder="ghp_... 或 github_pat_..."
              />
              <button
                type="button"
                className="rx-sc__btn"
                onClick={() => void handlePaste(setGhToken, setGhMsg)}
              >
                粘贴
              </button>
            </div>
          </div>
          {ghMsg ? (
            <div className={`rx-sc__feedback${ghState === 'done' ? ' is-ok' : ghState === 'error' ? ' is-err' : ''}`}>
              {ghMsg}
            </div>
          ) : null}
          <div className="rx-sc__btn-row">
            <button
              type="button"
              className="rx-sc__btn is-primary"
              disabled={ghBusy}
              onClick={() => void handleSaveGitHub(goTo)}
            >
              {ghBusy ? '验证中…' : '验证并授权'}
            </button>
            <button
              type="button"
              className="rx-sc__btn"
              onClick={() => {
                setGhState('skipped');
                setGhMsg('已跳过，后续可在「工作台 → GitHub」随时授权');
                goTo(8);
              }}
            >
              跳过并完成 →
            </button>
          </div>
        </div>
      );
    }

    if (idx === 8) {
      return (
        <div className="rx-sc">
          <span className="rx-sc__status is-ok">
            <Icon name="checkCircle" size={13} />
            环境就绪
          </span>
          <h3 className="rx-sc__title">欢迎进入 ReadX</h3>
          <p className="rx-sc__desc">
            OCR（{badgeOf(ocrState)}）· AI（{badgeOf(aiState)}）· Bot（跟随全局）· 邮箱（{badgeOf(mailState)}）· GitHub（{badgeOf(ghState)}）。
          </p>
          <div className="rx-sc__btn-row">
            <button
              type="button"
              className={`rx-sc__btn is-primary${enterPhase === 'ready' ? ' is-ready' : ''}`}
              disabled={entering}
              onClick={handleEnterReadX}
            >
              {enterPhase === 'loading' ? <span className="rx-setup-spinner" aria-hidden="true" /> : null}
              {enterPhase === 'ready' ? <Icon name="check" size={13} /> : null}
              {enterPhase === 'loading' ? '正在进入…' : enterPhase === 'ready' ? '已就绪' : '进入 ReadX →'}
            </button>
          </div>
        </div>
      );
    }

    return (
      <div className="rx-sc">
        <span className="rx-sc__status">ReadX 模块</span>
        <h3 className="rx-sc__title">{CARD_TITLES[idx]}</h3>
        <p className="rx-sc__desc">{CARD_QUESTIONS[idx]}</p>
        <div className="rx-sc__btn-row">
          <button type="button" className="rx-sc__btn" onClick={() => goTo(0)}>
            返回配置项
          </button>
          <button type="button" className="rx-sc__btn is-primary" onClick={handleEnterReadX}>
            进入 ReadX →
          </button>
        </div>
      </div>
    );
  };

  const dockSteps: Array<{ idx: number; label: string; st: StepState }> = [
    { idx: 0, label: 'OCR', st: ocrState },
    { idx: 1, label: 'AI', st: aiState },
    { idx: 2, label: 'Bot', st: botState },
    { idx: 3, label: '邮箱', st: mailState },
    { idx: 4, label: 'GitHub', st: ghState },
  ];

  return (
    <div className="rx-setup-gate" role="dialog" aria-modal="true" aria-label="ReadX 启动环境检测与配置">
      <BeliefCardDeck
        className="rx-setup-gate__deck"
        height={viewportH}
        locale="zh"
        eyebrow="ReadX · Pre-Launch Check"
        index={deckIndex}
        active={activeCard}
        paused={entering}
        questions={CARD_QUESTIONS}
        cardTitles={CARD_TITLES}
        cardBadges={cardBadges}
        onIndexChange={setDeckIndex}
        onActiveChange={setActiveCard}
        renderCardContent={renderCardContent}
      />

      <div className="rx-setup-dock" role="navigation" aria-label="配置步骤">
        {dockSteps.map((s) => (
          <button
            key={s.idx}
            type="button"
            className={`rx-setup-pill${activeCard === s.idx ? ' is-active' : ''}`}
            onClick={() => {
              setDeckIndex(s.idx);
              setActiveCard(s.idx);
            }}
          >
            <span
              className={`rx-setup-dot${
                s.st === 'done'
                  ? ' is-done'
                  : s.st === 'skipped'
                    ? ' is-skip'
                    : s.st === 'pending' || s.st === 'error'
                      ? ' is-warn'
                      : ''
              }`}
            />
            <span>{s.label}</span>
          </button>
        ))}
        <button
          ref={enterBtnRef}
          type="button"
          className={`rx-setup-enter-btn${enterPhase === 'ready' ? ' is-ready' : ''}`}
          disabled={entering}
          onClick={handleEnterReadX}
        >
          {enterPhase === 'loading' ? <span className="rx-setup-spinner" aria-hidden="true" /> : null}
          {enterPhase === 'ready' ? <Icon name="check" size={13} /> : null}
          {enterPhase === 'loading' ? '正在进入…' : enterPhase === 'ready' ? '已就绪' : '进入 ReadX'}
          {enterPhase === 'idle' ? <Icon name="arrow" size={13} /> : null}
        </button>
      </div>
    </div>
  );
}
