import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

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

const STOP_PHRASES = new Set([
  '停止', '停下', '停', '急停', '别动', '暂停', '取消',
  'stop', 'halt', 'cancel', 'abort', 'stop it',
]);

function normalizeStopCheck(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[。！!？?，,.\s]+$/g, '');
}

const ERROR_MESSAGES: Record<string, string> = {
  'not-allowed': '未获得麦克风权限，请在「系统设置 → 隐私与安全性 → 麦克风」中允许 ReadX',
  'service-not-allowed': '当前系统语音识别服务不可用，请检查系统听写/麦克风权限',
  'audio-capture': '未检测到可用的麦克风设备',
  network: '语音识别网络连接失败，请稍后重试',
  'no-speech': '没有听到声音，请重试',
};

export function useSkydiveVoice({
  lang = 'zh-CN',
  handsFree = false,
  busy = false,
  onInterim,
  onCommand,
  onStopCommand,
  onError,
}: {
  lang?: string;
  handsFree?: boolean;
  busy?: boolean;
  onInterim: (text: string) => void;
  onCommand: (text: string) => void;
  onStopCommand?: () => void;
  onError?: (message: string) => void;
}) {
  const [listening, setListening] = useState(false);
  const recRef = useRef<SpeechRecognitionLike | null>(null);
  const latestTextRef = useRef('');
  const dispatchedRef = useRef(false);
  const manualCancelRef = useRef(false);
  const silenceTimerRef = useRef<number | null>(null);
  const relistenTimerRef = useRef<number | null>(null);

  // Keep latest callbacks in refs so long-lived recognition listeners never read stale closures
  const cbRef = useRef({ onInterim, onCommand, onStopCommand, onError, handsFree, busy, lang });
  cbRef.current = { onInterim, onCommand, onStopCommand, onError, handsFree, busy, lang };

  const speechCtor = useMemo<SpeechRecognitionCtor | null>(() => {
    if (typeof window === 'undefined') return null;
    const w = window as unknown as {
      SpeechRecognition?: SpeechRecognitionCtor;
      webkitSpeechRecognition?: SpeechRecognitionCtor;
    };
    return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
  }, []);

  const clearTimers = useCallback(() => {
    if (silenceTimerRef.current !== null) {
      window.clearTimeout(silenceTimerRef.current);
      silenceTimerRef.current = null;
    }
    if (relistenTimerRef.current !== null) {
      window.clearTimeout(relistenTimerRef.current);
      relistenTimerRef.current = null;
    }
  }, []);

  const stopListening = useCallback((cancelPending = true) => {
    clearTimers();
    if (cancelPending) manualCancelRef.current = true;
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
  }, [clearTimers]);

  const startListening = useCallback(() => {
    if (!speechCtor) {
      cbRef.current.onError?.('当前系统内核不支持 Web Speech 语音识别，请直接输入文字指令。');
      return;
    }
    if (recRef.current) return;
    clearTimers();
    latestTextRef.current = '';
    dispatchedRef.current = false;
    manualCancelRef.current = false;

    const dispatchOnce = (raw: string) => {
      const text = raw.trim();
      if (!text || dispatchedRef.current || manualCancelRef.current) return;
      dispatchedRef.current = true;
      if (silenceTimerRef.current !== null) {
        window.clearTimeout(silenceTimerRef.current);
        silenceTimerRef.current = null;
      }
      const norm = normalizeStopCheck(text);
      if (STOP_PHRASES.has(norm)) {
        cbRef.current.onInterim('');
        cbRef.current.onStopCommand?.();
      } else {
        cbRef.current.onCommand(text);
      }
      // 结束当前识别轮次，避免把已执行句子重复拼进下一句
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
        if (recRef.current !== rec) return;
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
        cbRef.current.onInterim(trimmed);

        // 命中语音急停词：立刻中断当前动作，不等静音
        if (STOP_PHRASES.has(normalizeStopCheck(trimmed))) {
          dispatchOnce(trimmed);
          return;
        }

        if (hasFinal) {
          dispatchOnce(trimmed);
          return;
        }

        // 说话停顿 850ms 自动立即执行，无需手动点按钮
        if (silenceTimerRef.current !== null) {
          window.clearTimeout(silenceTimerRef.current);
        }
        silenceTimerRef.current = window.setTimeout(() => {
          dispatchOnce(latestTextRef.current);
        }, 850);
      };

      rec.onerror = (ev) => {
        if (recRef.current !== rec) return;
        const code = ev?.error || '';
        if (code && code !== 'aborted' && !(code === 'no-speech' && cbRef.current.handsFree)) {
          cbRef.current.onError?.(ERROR_MESSAGES[code] ?? `语音识别失败：${code}`);
        }
        recRef.current = null;
        setListening(false);
      };

      rec.onend = () => {
        if (recRef.current === rec) {
          recRef.current = null;
        }
        if (silenceTimerRef.current !== null) {
          window.clearTimeout(silenceTimerRef.current);
          silenceTimerRef.current = null;
        }
        if (!manualCancelRef.current && !dispatchedRef.current && latestTextRef.current.trim()) {
          dispatchOnce(latestTextRef.current);
        }
        setListening(false);

        // 连续语音待命模式：未取消且当前空闲时自动继续聆听下一句
        if (cbRef.current.handsFree && !manualCancelRef.current && !cbRef.current.busy) {
          relistenTimerRef.current = window.setTimeout(() => {
            if (cbRef.current.handsFree && !manualCancelRef.current && !cbRef.current.busy) {
              startListening();
            }
          }, 500);
        }
      };

      recRef.current = rec;
      setListening(true);
      rec.start();
    } catch (err) {
      recRef.current = null;
      setListening(false);
      cbRef.current.onError?.(err instanceof Error ? err.message : '启动语音识别失败');
    }
  }, [clearTimers, speechCtor]);

  // 开启连续听且任务结束后自动恢复聆听；关闭连续听时停掉监听
  useEffect(() => {
    if (handsFree && !busy && !listening && speechCtor) {
      relistenTimerRef.current = window.setTimeout(() => {
        if (cbRef.current.handsFree && !cbRef.current.busy && !recRef.current) {
          startListening();
        }
      }, 450);
    } else if (!handsFree && listening && !latestTextRef.current) {
      // 用户主动关闭连续听时不做强制打断单次点击，由 toggle 控制
    }
    return () => {
      if (relistenTimerRef.current !== null) {
        window.clearTimeout(relistenTimerRef.current);
        relistenTimerRef.current = null;
      }
    };
  }, [handsFree, busy, listening, speechCtor, startListening]);

  useEffect(() => () => stopListening(true), [stopListening]);

  const toggle = useCallback(() => {
    if (listening) {
      stopListening(true);
    } else {
      startListening();
    }
  }, [listening, startListening, stopListening]);

  return {
    supported: Boolean(speechCtor),
    listening,
    start: startListening,
    stop: stopListening,
    toggle,
  };
}
