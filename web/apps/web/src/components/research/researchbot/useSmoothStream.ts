import { useEffect, useRef, useState } from 'react';

/**
 * 60fps 自适应平滑流式文本 Hook（面向 LLM SSE 突发分块输出）：
 * - 已完成的历史消息（`streaming === false` 且非刚结束）：零开销直出全文；
 * - 流式输出期间（`streaming === true`）：使用 `requestAnimationFrame` 按积压量自适应推进字符，
 *   小块细腻吐字、大块平滑提速、绝不劈裂 UTF-16 Emoji 代理对；
 * - 流式结束瞬间：快速收尾剩余缓冲（约 80–140ms），避免生硬跳变。
 */
export function useSmoothStream(targetText: string, streaming: boolean): { text: string; isAnimating: boolean } {
  const [displayed, setDisplayed] = useState<string>(() => (streaming ? '' : targetText));
  const displayedRef = useRef<string>(streaming ? '' : targetText);
  const targetRef = useRef<string>(targetText);
  const streamingRef = useRef<boolean>(streaming);
  const rafRef = useRef<number | null>(null);
  const lastFrameRef = useRef<number>(0);

  targetRef.current = targetText;
  streamingRef.current = streaming;

  useEffect(() => {
    const cur = displayedRef.current;

    // 1. 目标文本发生重置或缩短（如切换会话、编辑消息）：立即同步
    if (!targetText.startsWith(cur)) {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      displayedRef.current = streaming ? '' : targetText;
      setDisplayed(displayedRef.current);
      if (!streaming || !targetText) return;
    }

    // 2. 非流式且已追平：无需调度动画帧
    if (!streaming && displayedRef.current.length >= targetText.length) {
      if (displayedRef.current !== targetText) {
        displayedRef.current = targetText;
        setDisplayed(targetText);
      }
      return;
    }

    // 3. 已经追上当前 target，等待下一块增量
    if (displayedRef.current.length >= targetText.length) {
      return;
    }

    if (rafRef.current !== null) return;

    const step = (now: number) => {
      rafRef.current = null;
      const target = targetRef.current;
      const isLive = streamingRef.current;
      const prevLen = displayedRef.current.length;

      if (!target.startsWith(displayedRef.current)) {
        displayedRef.current = isLive ? '' : target;
        setDisplayed(displayedRef.current);
        return;
      }

      const backlog = target.length - prevLen;
      if (backlog <= 0) {
        lastFrameRef.current = 0;
        return;
      }

      const dt = lastFrameRef.current > 0 ? Math.min(48, Math.max(8, now - lastFrameRef.current)) : 16.6;
      lastFrameRef.current = now;
      const frameScale = dt / 16.6;

      // 自适应吐字速度：
      // - 流式进行中：积压少时 1~2 字/帧保持优雅顺滑；积压大时线性加速追赶，延迟始终 <180ms
      // - 流式刚结束：快速收尾（~4~5 帧滑完），不拖泥带水也不生硬闪现
      let advance: number;
      if (!isLive) {
        advance = Math.max(4, Math.ceil(backlog * 0.42 * frameScale));
      } else if (backlog <= 4) {
        advance = Math.max(1, Math.round(1 * frameScale));
      } else if (backlog <= 18) {
        advance = Math.max(2, Math.ceil(backlog * 0.22 * frameScale));
      } else if (backlog <= 64) {
        advance = Math.max(3, Math.ceil(backlog * 0.26 * frameScale));
      } else {
        advance = Math.max(8, Math.ceil(backlog * 0.34 * frameScale));
      }

      let nextLen = Math.min(target.length, prevLen + advance);
      // 避免把 UTF-16 高低代理对（Emoji / 罕见汉字）从中间劈开
      if (nextLen > prevLen && nextLen < target.length) {
        const code = target.charCodeAt(nextLen - 1);
        if (code >= 0xd800 && code <= 0xdbff) {
          nextLen += 1;
        }
      }

      const nextText = target.slice(0, nextLen);
      displayedRef.current = nextText;
      setDisplayed(nextText);

      if (nextLen < target.length) {
        rafRef.current = window.requestAnimationFrame(step);
      } else {
        lastFrameRef.current = 0;
      }
    };

    rafRef.current = window.requestAnimationFrame(step);
  }, [targetText, streaming]);

  useEffect(() => {
    return () => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, []);

  const isAnimating = streaming || displayed.length < targetText.length;
  return { text: displayed, isAnimating };
}
