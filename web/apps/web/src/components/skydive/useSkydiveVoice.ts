import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { skydiveApi } from '../../api/skydive';

interface SpeechResultItem {
  isFinal?: boolean;
  0: { transcript: string };
}

interface SpeechRecognitionEventLike {
  results: ArrayLike<SpeechResultItem>;
}

interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort?: () => void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

export type SkydiveVoiceEngine = 'local-whisper' | 'browser';

export interface UseSkydiveVoiceOptions {
  lang?: string;
  windowId?: string;
  busy?: boolean;
  onInterim: (text: string) => void;
  onCommand: (text: string) => void;
  onSteerCommand?: (text: string) => void;
  onPauseCommand?: () => void;
  onResumeCommand?: () => void;
  onStopCommand?: () => void;
  onError?: (message: string) => void;
}

type VoiceArbMessage =
  | { type: 'claim'; owner: string }
  | { type: 'stop-all'; owner: string }
  | { type: 'tts'; owner: string; active: boolean; cooldownMs?: number };

const VOICE_ARB_CHANNEL = 'readx-skydive-voice-arb';

let moduleTtsActive = false;
let moduleTtsMuteUntil = 0;

/**
 * Notify all openSkydive windows (same window + cross-window BroadcastChannel)
 * that TTS audio is playing or just finished, muting mic VAD through echo tail.
 */
export function notifySkydiveTts(active: boolean, cooldownMs = 1400): void {
  moduleTtsActive = active;
  if (!active) {
    moduleTtsMuteUntil = Math.max(moduleTtsMuteUntil, Date.now() + cooldownMs);
  }
  try {
    if (typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined') {
      const ch = new BroadcastChannel(VOICE_ARB_CHANNEL);
      ch.postMessage({ type: 'tts', owner: 'tts', active, cooldownMs });
      ch.close();
    }
  } catch {
    /* ignore */
  }
}

const CLAIM_DELAY_MS = 40;
const BROWSER_RELISTEN_DELAY_MS = 250;
const MAX_CONSECUTIVE_BROWSER_ERRORS = 3;

const TARGET_SAMPLE_RATE = 16_000;
const PREROLL_MS = 220;
const MIN_SPEECH_MS = 220;
const PAUSE_END_MS = 220;
const MAX_UTTERANCE_MS = 12_000;
const MIN_SPEECH_DB = -38;
const VAD_MARGIN_DB = 11;

const STOP_PHRASES = new Set([
  '停止', '停下', '停', '急停', '别动', '取消',
  'stop', 'halt', 'cancel', 'abort', 'stop it',
]);

const PAUSE_PHRASES = new Set([
  '暂停', '先停一下', '先暂停', 'pause',
]);

const RESUME_PHRASES = new Set([
  '继续', '继续执行', '恢复', 'resume', 'continue',
]);

// Short noise / breath hallucinations emitted by SenseVoice/Whisper on clicks/silence
const NOISE_HALLUCINATIONS = new Set([
  'yeah', 'yes', 'yep', 'no', 'oh', 'uh', 'um', 'ah', 'eh', 'hm', 'hmm', 'ok', 'okay', 'hey',
  '嗯', '哦', '啊', '呃', '哈', '喂', '哎', '诶', '噢', '唔', '呢', '吧', '呀', '的', '了',
]);

function isMeaninglessNoise(text: string): boolean {
  const cleaned = text
    .trim()
    .toLowerCase()
    .replace(/[\s.,!?;:'"()[\]{}。！？；：、，…—·\-_~`]+/g, '');
  if (!cleaned) return true;
  if (STOP_PHRASES.has(cleaned) || PAUSE_PHRASES.has(cleaned) || RESUME_PHRASES.has(cleaned)) {
    return false;
  }
  if (NOISE_HALLUCINATIONS.has(cleaned)) return true;
  return cleaned.length < 2;
}

const INSTANT_FAST_PHRASES = new Set([
  '向下滚动', '向上滚动', '往下滚', '往上滚', '下一页', '上一页',
  '下一个标签页', '上一个标签页', '放大', '缩小', '撤销',
  '打开记事本', '打开计算器', '打开浏览器', '打开微信', '打开设置',
  'scroll down', 'scroll up', 'page down', 'page up', 'next tab', 'previous tab',
]);

const FATAL_BROWSER_ERRORS = new Set([
  'not-allowed',
  'service-not-allowed',
  'audio-capture',
]);

function normalizeControlCheck(text: string): string {
  return text.trim().toLowerCase().replace(/[。！!？?，,.\s]+$/g, '');
}

let wasNativeTtsSpeaking = false;

function isTtsSpeaking(): boolean {
  try {
    const nativeSpeaking =
      typeof window !== 'undefined' &&
      'speechSynthesis' in window &&
      Boolean(window.speechSynthesis?.speaking);
    if (nativeSpeaking) {
      wasNativeTtsSpeaking = true;
      return true;
    }
    if (wasNativeTtsSpeaking) {
      wasNativeTtsSpeaking = false;
      moduleTtsMuteUntil = Math.max(moduleTtsMuteUntil, Date.now() + 1400);
    }
    return moduleTtsActive || Date.now() < moduleTtsMuteUntil;
  } catch {
    return moduleTtsActive || Date.now() < moduleTtsMuteUntil;
  }
}

function downsampleToInt16(input: Float32Array, inRate: number, outRate: number): Int16Array {
  if (inRate === outRate) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i += 1) {
      const s = Math.max(-1, Math.min(1, input[i] ?? 0));
      out[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
    }
    return out;
  }
  const ratio = inRate / outRate;
  const outLen = Math.max(1, Math.floor(input.length / ratio));
  const out = new Int16Array(outLen);
  for (let i = 0; i < outLen; i += 1) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const a = input[idx] ?? 0;
    const b = input[Math.min(idx + 1, input.length - 1)] ?? a;
    const sample = Math.max(-1, Math.min(1, a + (b - a) * frac));
    out[i] = sample < 0 ? Math.round(sample * 32768) : Math.round(sample * 32767);
  }
  return out;
}

function int16RmsDbfs(samples: Int16Array): number {
  if (!samples.length) return -96;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const v = (samples[i] ?? 0) / 32768;
    sumSq += v * v;
  }
  const rms = Math.sqrt(sumSq / samples.length);
  return 20 * Math.log10(Math.max(rms, 1e-5));
}

function concatInt16(chunks: Int16Array[]): Int16Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const merged = new Int16Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.length;
  }
  return merged;
}

function int16ToBase64(pcm: Int16Array): string {
  const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const step = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += step) {
    const slice = bytes.subarray(i, Math.min(i + step, bytes.length));
    let s = '';
    for (let j = 0; j < slice.length; j += 1) {
      s += String.fromCharCode(slice[j] ?? 0);
    }
    parts.push(s);
  }
  return btoa(parts.join(''));
}

const ERROR_MESSAGES: Record<string, string> = {
  'not-allowed': '未获得麦克风权限，请在系统隐私设置中允许 ReadX 访问麦克风',
  'service-not-allowed': '当前系统语音识别服务不可用',
  'audio-capture': '未检测到可用的麦克风设备',
  network: '语音识别网络连接失败，请稍后重试',
  'no-speech': '没有听到声音，请重试',
};

interface LocalCaptureState {
  stream: MediaStream;
  ctx: AudioContext;
  source: MediaStreamAudioSourceNode;
  processor: ScriptProcessorNode;
  gain: GainNode;
  noiseDb: number;
  onsetStreak: number;
  speaking: boolean;
  silenceMs: number;
  speechSamples: number;
  preRoll: Int16Array[];
  preRollSamples: number;
  utterance: Int16Array[];
}

export function useSkydiveVoice({
  lang = 'zh-CN',
  windowId,
  busy = false,
  onInterim,
  onCommand,
  onSteerCommand,
  onPauseCommand,
  onResumeCommand,
  onStopCommand,
  onError,
}: UseSkydiveVoiceOptions) {
  const [armed, setArmed] = useState(false);
  const [listening, setListening] = useState(false);
  const [recognizing, setRecognizing] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [localReady, setLocalReady] = useState(false);
  const [localModelName, setLocalModelName] = useState('SenseVoiceSmall');

  const instanceIdRef = useRef(
    `${windowId || 'sd'}-${Math.random().toString(36).slice(2, 8)}`,
  );
  const arbChannelRef = useRef<BroadcastChannel | null>(null);

  const armedRef = useRef(false);
  const startSeqRef = useRef(0);
  const localReadyRef = useRef(false);
  const sttProbePromiseRef = useRef<Promise<boolean> | null>(null);
  const startingLocalRef = useRef(false);
  const localRef = useRef<LocalCaptureState | null>(null);
  const recognizingRef = useRef(false);
  const recRef = useRef<SpeechRecognitionLike | null>(null);
  const latestTextRef = useRef('');
  const dispatchedRef = useRef(false);
  const manualCancelRef = useRef(false);
  const consecutiveErrorsRef = useRef(0);

  const silenceTimerRef = useRef<number | null>(null);
  const relistenTimerRef = useRef<number | null>(null);
  const claimTimerRef = useRef<number | null>(null);

  const cbRef = useRef({
    onInterim,
    onCommand,
    onSteerCommand,
    onPauseCommand,
    onResumeCommand,
    onStopCommand,
    onError,
    busy,
    lang,
  });
  cbRef.current = {
    onInterim,
    onCommand,
    onSteerCommand,
    onPauseCommand,
    onResumeCommand,
    onStopCommand,
    onError,
    busy,
    lang,
  };

  const speechCtor = useMemo<SpeechRecognitionCtor | null>(() => {
    if (typeof window === 'undefined') return null;
    const w = window as unknown as {
      SpeechRecognition?: SpeechRecognitionCtor;
      webkitSpeechRecognition?: SpeechRecognitionCtor;
    };
    return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
  }, []);

  const hasMicApi = useMemo(() => {
    return typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia);
  }, []);

  // Probe local SenseVoiceSmall STT availability once (never opens the mic)
  useEffect(() => {
    let alive = true;
    const probe = async (): Promise<boolean> => {
      try {
        const res = await skydiveApi.sttStatus();
        const ready = Boolean(res.installed && res.ready);
        localReadyRef.current = ready;
        if (alive && ready) {
          setLocalReady(true);
          if (res.model) {
            setLocalModelName(res.model === 'sense-voice-small' ? 'SenseVoiceSmall' : res.model);
          }
        }
        return ready;
      } catch {
        return false;
      }
    };
    sttProbePromiseRef.current = probe();
    return () => {
      alive = false;
    };
  }, []);

  const engine: SkydiveVoiceEngine = localReady && hasMicApi ? 'local-whisper' : 'browser';

  const clearTimers = useCallback(() => {
    if (silenceTimerRef.current !== null) {
      window.clearTimeout(silenceTimerRef.current);
      silenceTimerRef.current = null;
    }
    if (relistenTimerRef.current !== null) {
      window.clearTimeout(relistenTimerRef.current);
      relistenTimerRef.current = null;
    }
    if (claimTimerRef.current !== null) {
      window.clearTimeout(claimTimerRef.current);
      claimTimerRef.current = null;
    }
  }, []);

  const postArb = useCallback((type: 'claim' | 'stop-all') => {
    try {
      const msg: VoiceArbMessage = { type, owner: instanceIdRef.current };
      arbChannelRef.current?.postMessage(msg);
    } catch {
      /* BroadcastChannel unavailable or already closed */
    }
  }, []);

  const teardownLocalCapture = useCallback(() => {
    const cap = localRef.current;
    localRef.current = null;
    setSpeaking(false);
    if (!cap) return;
    try {
      cap.processor.onaudioprocess = null;
      cap.source.disconnect();
      cap.processor.disconnect();
      cap.gain.disconnect();
    } catch {
      /* ignore */
    }
    try {
      cap.stream.getTracks().forEach((t) => {
        t.onended = null;
        t.stop();
      });
    } catch {
      /* ignore */
    }
    try {
      void cap.ctx.close();
    } catch {
      /* ignore */
    }
  }, []);

  const dispatchRecognizedText = useCallback((raw: string) => {
    const text = raw.trim();
    if (!text) return;
    const norm = normalizeControlCheck(text);
    if (STOP_PHRASES.has(norm)) {
      cbRef.current.onInterim('');
      cbRef.current.onStopCommand?.();
      return;
    }
    if (PAUSE_PHRASES.has(norm)) {
      cbRef.current.onInterim('');
      if (cbRef.current.busy && cbRef.current.onPauseCommand) {
        cbRef.current.onPauseCommand();
      } else {
        cbRef.current.onStopCommand?.();
      }
      return;
    }
    if (RESUME_PHRASES.has(norm) && cbRef.current.busy && cbRef.current.onResumeCommand) {
      cbRef.current.onInterim('');
      cbRef.current.onResumeCommand();
      return;
    }
    // Drop short noise/breath hallucinations (e.g. ".", "Yeah.", "嗯")
    if (isMeaninglessNoise(text)) {
      return;
    }
    // While a task is executing, pass non-stop spoken speech to openSkydive mid-task steering
    if (cbRef.current.busy) {
      if (cbRef.current.onSteerCommand) {
        cbRef.current.onInterim(text);
        cbRef.current.onSteerCommand(text);
      } else {
        cbRef.current.onInterim('');
      }
      return;
    }
    cbRef.current.onInterim(text);
    cbRef.current.onCommand(text);
  }, []);

  const transcribeLocalUtterance = useCallback(
    async (chunks: Int16Array[]) => {
      if (recognizingRef.current) return;
      const merged = concatInt16(chunks);
      const durMs = (merged.length / TARGET_SAMPLE_RATE) * 1000;
      if (durMs < MIN_SPEECH_MS) return;

      const reqSeq = startSeqRef.current;
      recognizingRef.current = true;
      setRecognizing(true);

      try {
        const pcmBase64 = int16ToBase64(merged);
        const res = await skydiveApi.sttTranscribe({
          pcmBase64,
          sampleRate: TARGET_SAMPLE_RATE,
          language: cbRef.current.lang,
        });
        if (manualCancelRef.current || reqSeq !== startSeqRef.current) return;
        if (!res.ok) {
          cbRef.current.onInterim('');
          if (!cbRef.current.busy) {
            cbRef.current.onError?.(res.error || '本地语音识别失败');
          }
          return;
        }
        const text = (res.text || '').trim();
        if (!text) {
          if (!cbRef.current.busy) {
            cbRef.current.onInterim('');
          }
          return;
        }
        dispatchRecognizedText(text);
      } catch (err) {
        if (!manualCancelRef.current && reqSeq === startSeqRef.current) {
          cbRef.current.onInterim('');
          if (!cbRef.current.busy) {
            cbRef.current.onError?.(err instanceof Error ? err.message : '本地语音识别失败');
          }
        }
      } finally {
        recognizingRef.current = false;
        setRecognizing(false);
      }
    },
    [dispatchRecognizedText],
  );

  const releaseLocal = useCallback(
    (cancelPending = true) => {
      startSeqRef.current += 1;
      startingLocalRef.current = false;
      clearTimers();
      armedRef.current = false;
      setArmed(false);
      if (cancelPending) {
        manualCancelRef.current = true;
      }

      if (localRef.current) {
        const pendingChunks =
          !cancelPending && localRef.current.speaking ? [...localRef.current.utterance] : [];
        teardownLocalCapture();
        setListening(false);
        if (pendingChunks.length > 0) {
          void transcribeLocalUtterance(pendingChunks);
        }
      }

      const rec = recRef.current;
      recRef.current = null;
      if (rec) {
        rec.onresult = null;
        rec.onerror = null;
        rec.onend = null;
        try {
          if (cancelPending && rec.abort) rec.abort();
          else rec.stop();
        } catch {
          /* ignore */
        }
      }
      setListening(false);
      setSpeaking(false);
    },
    [clearTimers, teardownLocalCapture, transcribeLocalUtterance],
  );

  const startLocalWhisper = useCallback(
    async (seq: number) => {
      if (seq !== startSeqRef.current || !armedRef.current || manualCancelRef.current) return;
      if (localRef.current || startingLocalRef.current) return;
      if (!hasMicApi) {
        releaseLocal(true);
        cbRef.current.onError?.('当前环境不支持麦克风采集');
        return;
      }

      startingLocalRef.current = true;
      try {
        // Disable WebRTC APM flags so Windows Chromium/WebView2 does NOT enter
        // Communications mode (prevents ducking other apps and hijacking headsets).
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            channelCount: 1,
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
          },
        });
        if (seq !== startSeqRef.current || !armedRef.current || manualCancelRef.current) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }

        const AudioCtx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        const ctx = new AudioCtx();
        if (ctx.state === 'suspended') {
          try {
            await ctx.resume();
          } catch {
            /* ignore */
          }
        }
        if (seq !== startSeqRef.current || !armedRef.current || manualCancelRef.current) {
          stream.getTracks().forEach((t) => t.stop());
          try {
            void ctx.close();
          } catch {
            /* ignore */
          }
          return;
        }

        const source = ctx.createMediaStreamSource(stream);
        const processor = ctx.createScriptProcessor(2048, 1, 1);
        const gain = ctx.createGain();
        gain.gain.value = 0;

        const cap: LocalCaptureState = {
          stream,
          ctx,
          source,
          processor,
          gain,
          noiseDb: -54,
          onsetStreak: 0,
          speaking: false,
          silenceMs: 0,
          speechSamples: 0,
          preRoll: [],
          preRollSamples: 0,
          utterance: [],
        };

        const maxPreRollSamples = Math.round((TARGET_SAMPLE_RATE * PREROLL_MS) / 1000);
        const maxUtteranceSamples = Math.round((TARGET_SAMPLE_RATE * MAX_UTTERANCE_MS) / 1000);

        processor.onaudioprocess = (ev) => {
          if (localRef.current !== cap || !armedRef.current) return;
          // Gate VAD while recognizing or while openSkydive's own TTS is playing back
          if (recognizingRef.current || isTtsSpeaking()) {
            if (cap.speaking) {
              cap.speaking = false;
              cap.utterance = [];
              cap.speechSamples = 0;
              cap.silenceMs = 0;
              cap.onsetStreak = 0;
              setSpeaking(false);
            }
            if (cap.preRoll.length > 0) {
              cap.preRoll = [];
              cap.preRollSamples = 0;
            }
            return;
          }

          const input = ev.inputBuffer.getChannelData(0);
          const pcm16 = downsampleToInt16(input, ctx.sampleRate, TARGET_SAMPLE_RATE);
          const chunkMs = (pcm16.length / TARGET_SAMPLE_RATE) * 1000;
          const db = int16RmsDbfs(pcm16);

          if (!cap.speaking) {
            cap.preRoll.push(pcm16);
            cap.preRollSamples += pcm16.length;
            while (cap.preRollSamples > maxPreRollSamples && cap.preRoll.length > 1) {
              const dropped = cap.preRoll.shift();
              if (dropped) cap.preRollSamples -= dropped.length;
            }

            const threshold = Math.max(MIN_SPEECH_DB, cap.noiseDb + VAD_MARGIN_DB);
            if (db >= threshold) {
              cap.onsetStreak += 1;
              if (cap.onsetStreak >= 2) {
                cap.speaking = true;
                cap.silenceMs = 0;
                cap.utterance = [...cap.preRoll];
                cap.speechSamples = cap.preRollSamples;
                cap.preRoll = [];
                cap.preRollSamples = 0;
                setSpeaking(true);
              }
            } else {
              cap.onsetStreak = 0;
              const clamped = Math.max(-70, Math.min(-34, db));
              cap.noiseDb = cap.noiseDb * 0.94 + clamped * 0.06;
            }
            return;
          }

          cap.utterance.push(pcm16);
          cap.speechSamples += pcm16.length;
          const holdThreshold = Math.max(MIN_SPEECH_DB - 3, cap.noiseDb + VAD_MARGIN_DB - 3);
          if (db < holdThreshold) {
            cap.silenceMs += chunkMs;
          } else {
            cap.silenceMs = 0;
          }

          if (cap.silenceMs >= PAUSE_END_MS || cap.speechSamples >= maxUtteranceSamples) {
            const chunks = cap.utterance;
            cap.speaking = false;
            cap.utterance = [];
            cap.speechSamples = 0;
            cap.silenceMs = 0;
            cap.onsetStreak = 0;
            setSpeaking(false);
            // Always keep capture open while armedRef.current === true
            void transcribeLocalUtterance(chunks);
          }
        };

        for (const track of stream.getTracks()) {
          track.onended = () => {
            if (localRef.current === cap) {
              releaseLocal(true);
            }
          };
        }

        source.connect(processor);
        processor.connect(gain);
        gain.connect(ctx.destination);

        localRef.current = cap;
        setListening(true);
      } catch (err) {
        releaseLocal(true);
        const name = err instanceof DOMException ? err.name : '';
        if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
          cbRef.current.onError?.(ERROR_MESSAGES['not-allowed'] ?? '未获得麦克风权限');
        } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
          cbRef.current.onError?.(ERROR_MESSAGES['audio-capture'] ?? '未检测到可用的麦克风设备');
        } else {
          cbRef.current.onError?.(err instanceof Error ? err.message : '启动本地语音采集失败');
        }
      } finally {
        startingLocalRef.current = false;
      }
    },
    [hasMicApi, releaseLocal, transcribeLocalUtterance],
  );

  const startBrowserSpeech = useCallback(
    (seq: number) => {
      if (seq !== startSeqRef.current || !armedRef.current || manualCancelRef.current) return;
      if (!speechCtor) {
        releaseLocal(true);
        cbRef.current.onError?.('当前环境不支持语音识别，请检查麦克风权限或 SenseVoiceSmall 模型。');
        return;
      }
      if (recRef.current) return;
      if (silenceTimerRef.current !== null) {
        window.clearTimeout(silenceTimerRef.current);
        silenceTimerRef.current = null;
      }
      latestTextRef.current = '';
      dispatchedRef.current = false;

      const dispatchOnce = (raw: string) => {
        const text = raw.trim();
        if (!text || dispatchedRef.current || manualCancelRef.current) return;
        dispatchedRef.current = true;
        if (silenceTimerRef.current !== null) {
          window.clearTimeout(silenceTimerRef.current);
          silenceTimerRef.current = null;
        }
        dispatchRecognizedText(text);
        const activeRec = recRef.current;
        if (activeRec) {
          try {
            activeRec.stop();
          } catch {
            /* ignore */
          }
        }
      };

      try {
        const rec = new speechCtor();
        rec.lang = cbRef.current.lang;
        rec.continuous = false;
        rec.interimResults = true;

        rec.onresult = (ev) => {
          if (recRef.current !== rec || !armedRef.current) return;
          if (isTtsSpeaking()) return;
          consecutiveErrorsRef.current = 0;

          let full = '';
          let hasFinal = false;
          for (let i = 0; i < ev.results.length; i += 1) {
            const item = ev.results[i];
            if (!item) continue;
            full += item[0]?.transcript ?? '';
            if (item.isFinal) hasFinal = true;
          }
          const trimmed = full.trim();
          if (!trimmed) return;
          latestTextRef.current = trimmed;

          const norm = normalizeControlCheck(trimmed);
          if (
            STOP_PHRASES.has(norm) ||
            PAUSE_PHRASES.has(norm) ||
            (cbRef.current.busy && RESUME_PHRASES.has(norm))
          ) {
            dispatchOnce(trimmed);
            return;
          }
          if (cbRef.current.busy && !cbRef.current.onSteerCommand) {
            return;
          }

          cbRef.current.onInterim(trimmed);
          if (hasFinal) {
            dispatchOnce(trimmed);
            return;
          }
          const pauseMs = INSTANT_FAST_PHRASES.has(norm) ? 120 : 280;
          if (silenceTimerRef.current !== null) {
            window.clearTimeout(silenceTimerRef.current);
          }
          silenceTimerRef.current = window.setTimeout(() => {
            dispatchOnce(latestTextRef.current);
          }, pauseMs);
        };

        rec.onerror = (ev) => {
          if (recRef.current !== rec) return;
          const code = ev?.error || '';
          recRef.current = null;
          setListening(false);
          if (!code || code === 'aborted' || code === 'no-speech') {
            return;
          }
          if (FATAL_BROWSER_ERRORS.has(code)) {
            releaseLocal(true);
            cbRef.current.onError?.(ERROR_MESSAGES[code] ?? `语音识别失败：${code}`);
            return;
          }
          consecutiveErrorsRef.current += 1;
          cbRef.current.onError?.(ERROR_MESSAGES[code] ?? `语音识别失败：${code}`);
          if (consecutiveErrorsRef.current >= MAX_CONSECUTIVE_BROWSER_ERRORS) {
            releaseLocal(true);
          }
        };

        rec.onend = () => {
          if (recRef.current === rec) recRef.current = null;
          if (silenceTimerRef.current !== null) {
            window.clearTimeout(silenceTimerRef.current);
            silenceTimerRef.current = null;
          }
          if (!manualCancelRef.current && !dispatchedRef.current && latestTextRef.current.trim()) {
            dispatchOnce(latestTextRef.current);
          }
          setListening(false);

          if (
            seq === startSeqRef.current &&
            armedRef.current &&
            !manualCancelRef.current &&
            consecutiveErrorsRef.current < MAX_CONSECUTIVE_BROWSER_ERRORS
          ) {
            relistenTimerRef.current = window.setTimeout(() => {
              relistenTimerRef.current = null;
              if (
                seq === startSeqRef.current &&
                armedRef.current &&
                !manualCancelRef.current &&
                !recRef.current &&
                consecutiveErrorsRef.current < MAX_CONSECUTIVE_BROWSER_ERRORS
              ) {
                startBrowserSpeech(seq);
              }
            }, BROWSER_RELISTEN_DELAY_MS);
          }
        };

        recRef.current = rec;
        setListening(true);
        rec.start();
      } catch (err) {
        recRef.current = null;
        setListening(false);
        consecutiveErrorsRef.current += 1;
        if (consecutiveErrorsRef.current >= MAX_CONSECUTIVE_BROWSER_ERRORS) {
          releaseLocal(true);
        }
        cbRef.current.onError?.(err instanceof Error ? err.message : '启动语音识别失败');
      }
    },
    [dispatchRecognizedText, releaseLocal, speechCtor],
  );

  // Cross-window single-owner arbitration channel
  useEffect(() => {
    if (typeof window === 'undefined' || typeof BroadcastChannel === 'undefined') {
      return;
    }
    let ch: BroadcastChannel | null = null;
    try {
      ch = new BroadcastChannel(VOICE_ARB_CHANNEL);
      arbChannelRef.current = ch;
      ch.onmessage = (ev: MessageEvent<unknown>) => {
        const data = ev.data as Partial<VoiceArbMessage> | null;
        if (!data || typeof data.type !== 'string') {
          return;
        }
        if (data.type === 'tts') {
          const active = Boolean((data as { active?: boolean }).active);
          const cooldown = Number((data as { cooldownMs?: number }).cooldownMs ?? 1400);
          moduleTtsActive = active;
          if (!active) {
            moduleTtsMuteUntil = Math.max(moduleTtsMuteUntil, Date.now() + cooldown);
          }
          return;
        }
        if (typeof data.owner !== 'string' || data.owner === instanceIdRef.current) {
          return;
        }
        if (data.type === 'claim' || data.type === 'stop-all') {
          releaseLocal(true);
        }
      };
    } catch {
      arbChannelRef.current = null;
    }
    return () => {
      if (ch) {
        try {
          ch.onmessage = null;
          ch.close();
        } catch {
          /* ignore */
        }
      }
      if (arbChannelRef.current === ch) {
        arbChannelRef.current = null;
      }
    };
  }, [releaseLocal]);

  // Guaranteed OS mic release on unmount / pagehide / beforeunload
  useEffect(() => {
    const onUnload = () => {
      releaseLocal(true);
    };
    window.addEventListener('pagehide', onUnload);
    window.addEventListener('beforeunload', onUnload);
    return () => {
      window.removeEventListener('pagehide', onUnload);
      window.removeEventListener('beforeunload', onUnload);
      releaseLocal(true);
    };
  }, [releaseLocal]);

  const start = useCallback(() => {
    if (
      armedRef.current &&
      (localRef.current ||
        startingLocalRef.current ||
        recRef.current ||
        claimTimerRef.current !== null ||
        relistenTimerRef.current !== null)
    ) {
      postArb('claim');
      return;
    }

    clearTimers();
    startSeqRef.current += 1;
    const seq = startSeqRef.current;
    manualCancelRef.current = false;
    consecutiveErrorsRef.current = 0;
    armedRef.current = true;
    setArmed(true);

    postArb('claim');

    claimTimerRef.current = window.setTimeout(() => {
      claimTimerRef.current = null;
      void (async () => {
        if (!localReadyRef.current && sttProbePromiseRef.current) {
          try {
            await sttProbePromiseRef.current;
          } catch {
            /* ignore */
          }
        }
        if (seq !== startSeqRef.current || !armedRef.current || manualCancelRef.current) {
          return;
        }
        if (localReadyRef.current && hasMicApi) {
          void startLocalWhisper(seq);
        } else {
          startBrowserSpeech(seq);
        }
      })();
    }, CLAIM_DELAY_MS);
  }, [clearTimers, hasMicApi, postArb, startBrowserSpeech, startLocalWhisper]);

  const stop = useCallback(
    (cancelPending = true) => {
      releaseLocal(cancelPending);
    },
    [releaseLocal],
  );

  const stopAll = useCallback(() => {
    releaseLocal(true);
    postArb('stop-all');
  }, [postArb, releaseLocal]);

  const toggle = useCallback(() => {
    if (armedRef.current || armed || listening) {
      stopAll();
    } else {
      start();
    }
  }, [armed, listening, start, stopAll]);

  return {
    supported: engine === 'local-whisper' ? hasMicApi : Boolean(speechCtor),
    armed,
    listening,
    recognizing,
    speaking,
    engine,
    modelLabel: engine === 'local-whisper' ? `${localModelName} 本地` : 'Web Speech',
    start,
    stop,
    stopAll,
    toggle,
  };
}
