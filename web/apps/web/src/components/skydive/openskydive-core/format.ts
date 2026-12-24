/** Minutes and seconds, as shown in the pill: 7000 ms is "0:07". */
export function elapsed(ms: number): string {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** Words from the recognizer on this computer, which writes Latin letters in capitals only, as a sentence. */
export function heardWords(words: string): string {
  if (/\p{Ll}/u.test(words)) return words;
  return words.toLowerCase()
    .replace(/^[^\p{L}\p{N}]*\p{L}/u, (start) => start.toUpperCase())
    .replace(/\p{L}+/gu, (word) => (word === "i" ? "I" : word));
}

const CHANGED = "Changed while it ran: "; // as adoptedRequest writes it

// ponytail: a request typed in capitals is shown as a sentence too; mark spoken requests in the state if that matters.
/** A request as it is shown, its parts apart. One word alone may be a name ("BBC") and stays. */
export function inSentenceCase(request: string): string {
  const part = (words: string): string => (/\p{Lu}\S*\s.*\p{Lu}/u.test(words) ? heardWords(words) : words);
  return request
    .split("\n")
    .map((line) => (line.startsWith(CHANGED) ? CHANGED + part(line.slice(CHANGED.length)) : part(line)))
    .join("\n");
}

/** What voice could not pass on, with the words it quotes as a sentence. */
export const alertText = (alert: string): string => {
  const match = /^没听清，(任务已暂停，)?请再说一遍[:：]\s*(“.+”)$/u.exec(alert);
  if (match) return `已听到${match[2]}，指令未执行。${match[1] ? "任务已暂停，请重说改动或手动继续。" : "请重说或输入完整指令。"}`;
  return alert.replace(/“[^”]*”/g, inSentenceCase);
};

/** The quiet detail beside the step title. */
export function stepMeta(step: number, ms: number): string {
  return `step ${step} · ${elapsed(ms)}`;
}

/** How long a task took, as shown in History: 12000 ms is "12s", 65000 ms is "1m 5s". */
function duration(ms: number): string {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}

const DAY_MS = 86_400_000;
const dayStart = (ms: number): number => Date.parse(new Date(ms).toDateString());

/** When a task ended, as short as it can be said: the time today, then the day, then the date. */
export function historyWhen(atMs: number, now: number, zh = false): string {
  const at = new Date(atMs);
  // Rounded: a day with a clock change is 23 or 25 hours long.
  const days = Math.round((dayStart(now) - dayStart(atMs)) / DAY_MS);
  if (days <= 0) return at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (days === 1) return zh ? "昨天" : "Yesterday";
  if (days < 7) return at.toLocaleDateString(zh ? "zh-CN" : "en-US", { weekday: "long" });
  const year = at.getFullYear() === new Date(now).getFullYear() ? {} : { year: "numeric" as const };
  return at.toLocaleDateString(zh ? "zh-CN" : "en-US", { month: "short", day: "numeric", ...year });
}

/** The quiet detail under a History entry. Entries written before durations were kept have none to show. */
export function historyMeta(steps: number, durationMs?: number | null, zh = false): string {
  const counted = zh ? `${steps} 步` : steps === 1 ? "1 step" : `${steps} steps`;
  return durationMs === undefined || durationMs === null ? counted : `${counted} · ${duration(durationMs)}`;
}
