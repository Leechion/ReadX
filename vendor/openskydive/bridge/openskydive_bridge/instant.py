"""Zero-model Instant fast path for finalized, strictly unambiguous browser tab and zoom commands.

Scope of the first milestone (#417):
- Matches only fresh, finalized requests on verified app/platform pairs (English and Chinese
  browser tab switching and zoom commands).
- Binds a concrete ``Target(app, window)`` before choosing the shortcut and rechecks it after
  any confirmation or pause: switching even between two windows of the same browser aborts
  dispatch instead of sending the shortcut to the newly focused window.
- Uses directed ``computer.app(...).press_key(...)`` input only; never falls back to global
  ``computer.press_key(...)`` (which ``Authorizer`` rejects on an unaimed run) and never runs
  untargeted scrolling.
- Prefers false negatives (fall back to the planner before committing) over false positives.
"""

from __future__ import annotations

import ctypes
import inspect
import json
import os
import re
import socket
import subprocess
import sys
import unicodedata
from dataclasses import dataclass
from typing import Any, Callable, Mapping

from . import code_check
from .foreground import (
    instant_window, is_cloaked,
    Foreground,
    MacForeground,
    OWN_BUNDLE_ID,
    OWN_PROGRAM,
    WindowsShow,
    _BUNDLE_ID,
    _PID,
    _declare_show,
    _kernel32,
    _lsappinfo,
    _short_host,
    _user32,
    _value,
)
from .gate import keys_to_front, takes_over_input
from .plan_steps import _RISKY_CHORDS, normalize_chord
from .scope import OneApp, Scope

SWITCH = "OPENSKYDIVE_INSTANT"
MAX_CHARS = 80
VERIFIED_PLATFORMS = frozenset({"darwin", "win32"})

ABORT_PREFIX = "INSTANT_ABORT:"
MARKER_VERIFIED = "INSTANT_VERIFIED"
MARKER_SENT = "INSTANT_SENT"
TIMING_PREFIX = "INSTANT_TIMING "
BINDING_PREFIX = "INSTANT_BINDING "
WINDOW_CACHE_TTL_S = 15.0

_KEY_OBSERVE_NONE_SUPPORTED: bool | None = None


def supports_press_key_observe_none() -> bool:
    """Whether the installed computer-use driver supports ``App.press_key(..., observe='none')``."""
    global _KEY_OBSERVE_NONE_SUPPORTED
    if _KEY_OBSERVE_NONE_SUPPORTED is not None:
        return _KEY_OBSERVE_NONE_SUPPORTED
    try:
        from computer_use.client.computer import App

        _KEY_OBSERVE_NONE_SUPPORTED = "observe" in inspect.signature(App.press_key).parameters
    except Exception:  # noqa: BLE001 - optional driver import
        _KEY_OBSERVE_NONE_SUPPORTED = False
    return _KEY_OBSERVE_NONE_SUPPORTED

# Verified web browser display names and explicit official release channels only.
# Helper/renderer/companion processes (e.g. "Safari Helper", "Google Chrome Helper",
# "Firefox Notes", "Microsoft Edge WebView2") are intentionally excluded.
_BROWSER_NAMES = frozenset({
    "chrome",
    "google chrome",
    "google chrome beta",
    "google chrome canary",
    "google chrome dev",
    "chromium",
    "msedge",
    "edge",
    "microsoft edge",
    "microsoft edge beta",
    "microsoft edge dev",
    "microsoft edge canary",
    "safari",
    "safari technology preview",
    "safari浏览器",
    "firefox",
    "mozilla firefox",
    "firefox developer edition",
    "firefox nightly",
    "firefox beta",
    "brave",
    "brave browser",
    "brave browser beta",
    "brave browser nightly",
    "arc",
    "orion",
    "zen",
    "zen browser",
    "opera",
    "opera gx",
    "vivaldi",
    "duckduckgo",
    "librewolf",
    "tor browser",
    "mullvad browser",
    "waterfox",
    "floorp",
})

_CJK = re.compile(r"[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]")

# Guardrails: any negation, question, or compound-task cue forces fallback to the planner.
_NEGATION_EN = re.compile(
    r"\b(?:don't|dont|do\s+not|not|never|no|cancel|stop|avoid|why|how|what|when|where)\b|\?",
    re.IGNORECASE,
)
_NEGATION_ZH = re.compile(r"[不别別勿没沒吗嗎呢吧么麼？?]|怎么|为什么|为何|禁止|取消|停止")
_TASKY_EN = re.compile(
    r"\b(?:and|then|into|onto|with|for|from|about|after|before|until|so|that|which|if|to)\b|[,;:!]",
    re.IGNORECASE,
)
_TASKY_ZH = re.compile(
    r"然后|接着|并且|而且|顺便|查一下|搜一下|搜索|发送|发给|删除|购买|付款|支付|提交|点击|[，,；;：:！!、]"
)

_POLITE_PREFIX = re.compile(
    r"^(?:(?:please|can\s+you|could\s+you|hey\s+openskydive|openskydive)\s+|(?:请|麻烦|帮我)\s*)+",
    re.IGNORECASE,
)
_POLITE_SUFFIX = re.compile(r"(?:\s+please|\s*一下)?[.。]*$", re.IGNORECASE)

# First-PR grammar: exact English and Chinese browser tab switching & zoom only.
_EN_TAB = re.compile(r"^(?:(?:go|switch)\s+to\s+)?(?:the\s+)?(next|previous|prev)\s+tab$", re.IGNORECASE)
_EN_ZOOM = re.compile(r"^zoom\s+(in|out|reset)$|^reset\s+zoom$", re.IGNORECASE)
_ZH_TAB = re.compile(r"^(?:切换?到?|切到?)?(下|上)一个?(?:标签页?|tab)$", re.IGNORECASE)
_ZH_ZOOM = re.compile(r"^(放大|缩小)(?:页面|视图)?$|^(恢复默认大小|重置缩放|恢复缩放)$")


@dataclass(frozen=True)
class Target:
    """A concrete desktop window bound before choosing and dispatching an instant shortcut.

    ``app`` is the app name as the driver knows it (e.g. ``"Google Chrome"``).
    ``window`` is an OS window identifier (CGWindowNumber on macOS, HWND on Windows, XID on Linux)
    so switching between two windows of the same browser is detected and aborts dispatch.
    ``title`` is the OS window title when available, used to uniquely match the driver window ref.
    ``visible_count`` is the number of on-screen normal windows of ``app`` observed in WindowServer
    Z-order when ``window`` was frontmost (macOS), allowing safe front-window binding when the
    bridge process itself lacks Screen Recording permission for window titles.
    ``driver_window`` is an optional pre-resolved driver window ref (for callers/tests).
    """

    app: str
    window: int | str
    title: str | None = None
    driver_window: int | None = None
    visible_count: int | None = None


TargetReader = Callable[[], Target | None]


@dataclass(frozen=True)
class Intent:
    """A parsed zero-model browser intent before target/platform code generation."""

    action: str  # "next_tab" | "prev_tab" | "zoom_in" | "zoom_out" | "zoom_reset"
    cjk: bool = False


@dataclass(frozen=True)
class InstantTiming:
    """Privacy-safe per-stage timing breakdown for one Instant command (numbers and fixed codes only).

    Never carries command text, window titles, app names, screenshots, audio or typed values.
    """

    action: str  # "next_tab" | "prev_tab" | "zoom_in" | "zoom_out" | "zoom_reset"
    mode: str  # "act" | "dry" | "guide"
    scope: str  # "every_app" | "one_app"
    outcome: str  # "verified" | "sent" | "abort" | "not_run" | "uncertain" | "error" | "stopped"
    total_ms: float
    target_lookup_ms: float
    build_step_ms: float
    authorize_ms: float | None = None
    recheck_ms: float | None = None
    driver_call_ms: float | None = None
    cua_window_lookup_ms: float | None = None
    cua_input_ms: float | None = None
    cua_verify_ms: float | None = None
    driver_overhead_ms: float | None = None
    abort_code: str | None = None
    # True when the driver script did not expose per-stage CUA timings (e.g. Private/OneApp mode
    # where scope forbids imports, or a call that failed before emitting script timings).
    driver_timing_combined: bool = False
    # True whenever ``cua_input_ms`` is present and post-write observation was not skipped.
    input_includes_postwrite_observation: bool = False
    # True when a verified warm-worker (app_id, window_ref) binding was reused without pre-dispatch list_windows.
    window_cache_hit: bool = False

    def as_log_fields(self) -> dict[str, str | float | bool | None]:
        """Return privacy-safe fields suitable for ``RunLog.mark``."""
        fields: dict[str, str | float | bool | None] = {
            "action": self.action,
            "mode": self.mode,
            "scope": self.scope,
            "outcome": self.outcome,
            "total_ms": self.total_ms,
            "target_lookup_ms": self.target_lookup_ms,
            "build_step_ms": self.build_step_ms,
            "driver_timing_combined": self.driver_timing_combined,
            "input_includes_postwrite_observation": self.input_includes_postwrite_observation,
            "window_cache_hit": self.window_cache_hit,
        }
        if self.authorize_ms is not None:
            fields["authorize_ms"] = self.authorize_ms
        if self.recheck_ms is not None:
            fields["recheck_ms"] = self.recheck_ms
        if self.driver_call_ms is not None:
            fields["driver_call_ms"] = self.driver_call_ms
        if self.cua_window_lookup_ms is not None:
            fields["cua_window_lookup_ms"] = self.cua_window_lookup_ms
        if self.cua_input_ms is not None:
            fields["cua_input_ms"] = self.cua_input_ms
        if self.cua_verify_ms is not None:
            fields["cua_verify_ms"] = self.cua_verify_ms
        if self.driver_overhead_ms is not None:
            fields["driver_overhead_ms"] = self.driver_overhead_ms
        if self.abort_code is not None:
            fields["abort_code"] = self.abort_code
        return fields


@dataclass(frozen=True)
class CachedWindowBinding:
    """Verified warm-worker driver window binding, valid only while OS window identity, scope, worker, and holds match."""

    app: str  # casefolded app display name
    os_window: int | str
    title: str | None
    visible_count: int | None
    app_id: int
    window_ref: int
    worker_token: object
    holds: int
    saved_at: float
    match_title: bool = True
    ttl_s: float = WINDOW_CACHE_TTL_S

    def matches(
        self,
        target: Target,
        *,
        worker_token: object,
        holds: int,
        now: float,
    ) -> bool:
        if now - self.saved_at > self.ttl_s:
            return False
        if worker_token is not self.worker_token or holds != self.holds:
            return False
        if target.app.strip().casefold() != self.app or target.window != self.os_window:
            return False
        if self.visible_count is not None and target.visible_count != self.visible_count:
            return False
        if self.match_title:
            clean_title = target.title.strip() if isinstance(target.title, str) and target.title.strip() else None
            if clean_title != self.title:
                return False
        return True


@dataclass(frozen=True)
class InstantStep:
    """One verified, target-bound desktop step produced without calling a model."""

    action: str
    title: str
    code: str
    verified_summary: str
    sent_summary: str
    dry_summary: str
    skipped_summary: str
    target: Target
    cjk: bool = False
    risky: bool = False
    skip_postwrite_observe: bool = False
    used_window_cache: bool = False

    @property
    def summary(self) -> str:
        """Default honest summary when no state change was verified."""
        return self.sent_summary


def enabled(env: Mapping[str, str]) -> bool:
    """On by default unless OPENSKYDIVE_INSTANT=0."""
    return (env.get(SWITCH) or "").strip() != "0"


def _platform_key(platform: str | None) -> str:
    raw = (platform or sys.platform).casefold()
    if raw.startswith("linux"):
        return "linux"
    return raw


def is_browser(app: str | None) -> bool:
    """Whether ``app`` is an explicitly verified web browser display name or release channel."""
    if not isinstance(app, str):
        return False
    name = re.sub(r"\.(?:exe|app)$", "", app.strip().casefold()).strip()
    return bool(name) and name in _BROWSER_NAMES


def _normalize(text: str) -> str:
    s = unicodedata.normalize("NFKC", text).replace("’", "'").strip()
    return re.sub(r"\s+", " ", s)


def _strip_polite(text: str) -> str:
    s = _POLITE_PREFIX.sub("", text).strip()
    stripped = _POLITE_SUFFIX.sub("", s).strip()
    return stripped or s


def _is_excluded(text: str) -> bool:
    if not text or "\n" in text or "\r" in text or len(text) > MAX_CHARS:
        return True
    if _NEGATION_EN.search(text) or _NEGATION_ZH.search(text):
        return True
    if _TASKY_ZH.search(text):
        return True
    if _TASKY_EN.search(text):
        # Allow exact "go/switch to (the) next/previous tab" while keeping "to" blocked everywhere else.
        cleaned = _strip_polite(text).casefold()
        if not _EN_TAB.match(cleaned):
            return True
    return False


def match(text: str) -> Intent | None:
    """Return a strictly matched browser tab/zoom ``Intent``, or ``None`` to fall back to the planner."""
    if not isinstance(text, str):
        return None
    raw = text.strip()
    if not raw or "\n" in raw or "\r" in raw or len(raw) > MAX_CHARS:
        return None
    norm = _normalize(raw)
    if _is_excluded(norm):
        return None
    cleaned = _strip_polite(norm)
    if not cleaned:
        return None

    cjk = bool(_CJK.search(norm))
    low = cleaned.casefold()

    if m := _EN_TAB.match(low):
        action = "next_tab" if m.group(1) == "next" else "prev_tab"
        return Intent(action, cjk=cjk)
    if m := _ZH_TAB.match(cleaned):
        action = "next_tab" if m.group(1) == "下" else "prev_tab"
        return Intent(action, cjk=cjk)

    if m := _EN_ZOOM.match(low):
        sub = m.group(1)
        action = "zoom_reset" if (sub is None or sub == "reset") else f"zoom_{sub}"
        return Intent(action, cjk=cjk)
    if m := _ZH_ZOOM.match(cleaned):
        action = "zoom_reset" if m.group(2) else ("zoom_in" if m.group(1) == "放大" else "zoom_out")
        return Intent(action, cjk=cjk)

    return None


def _chord(action: str, platform: str) -> str:
    mod = "cmd" if platform == "darwin" else "ctrl"
    return {
        "next_tab": "ctrl+tab",
        "prev_tab": "ctrl+shift+tab",
        "zoom_in": f"{mod}+=",
        "zoom_out": f"{mod}+-",
        "zoom_reset": f"{mod}+0",
    }[action]


_LABELS_EN: dict[str, tuple[str, str]] = {
    "next_tab": ("Switch to next tab", "Switched to the next tab."),
    "prev_tab": ("Switch to previous tab", "Switched to the previous tab."),
    "zoom_in": ("Zoom in", "Zoomed in."),
    "zoom_out": ("Zoom out", "Zoomed out."),
    "zoom_reset": ("Reset zoom", "Reset zoom."),
}

_LABELS_ZH: dict[str, tuple[str, str]] = {
    "next_tab": ("切换到下一个标签页", "已切换到下一个标签页。"),
    "prev_tab": ("切换到上一个标签页", "已切换到上一个标签页。"),
    "zoom_in": ("放大页面", "已放大。"),
    "zoom_out": ("缩小页面", "已缩小。"),
    "zoom_reset": ("恢复默认大小", "已恢复默认大小。"),
}


def _use_zh(intent: Intent, language: str | None) -> bool:
    if language:
        return "chinese" in language.casefold() or "中文" in language
    return intent.cjk


def target_matches(bound: Target, current: Target | None, scope: Scope) -> str | None:
    """Verify ``current`` still names the exact ``bound`` window, title, and scope; else return refusal note."""
    if current is None:
        return "Not run: the target window could not be verified before sending the shortcut."
    if current.app.casefold() != bound.app.casefold() or current.window != bound.window:
        return "Not run: the target window changed before the shortcut was sent."
    if bound.title is not None and current.title != bound.title:
        return "Not run: the target window title changed before the shortcut was sent."
    if bound.visible_count is not None and current.visible_count != bound.visible_count:
        return "Not run: the browser windows changed before the shortcut was sent."
    if isinstance(scope, OneApp) and current.app.casefold() != scope.name.casefold():
        return "Not run: Private mode shares another app than the target window."
    return None


def _build_every_app_code(
    app_name: str,
    chord: str,
    title: str | None,
    *,
    visible_count: int | None = None,
    verify_tab_change: bool,
    skip_postwrite_observe: bool = False,
) -> str:
    """Build a metadata-only window-catalogue lookup + directed press_key script for macOS/Windows.

    Establishes a valid driver window reference on a fresh worker (no prior observation needed),
    refuses to guess when the catalogue is incomplete or multiple windows are ambiguous, and
    optionally checks for a title change after tab switching.
    """
    app_lit = json.dumps(app_name, ensure_ascii=False)
    chord_lit = json.dumps(chord, ensure_ascii=False)
    title_lit = json.dumps(title, ensure_ascii=False) if title else "None"
    count_lit = str(int(visible_count)) if visible_count is not None and visible_count > 0 else "None"
    obs_arg = ', observe="none"' if skip_postwrite_observe else ""
    lines = [
        "import time",
        "t0 = time.perf_counter()",
        f"cat = computer.list_windows(app_name={app_lit})",
        "lookup_ms = (time.perf_counter() - t0) * 1000.0",
        "if cat.stop_reasons:",
        f"    print({json.dumps(TIMING_PREFIX)} + 'lookup=' + str(round(lookup_ms, 1)))",
        f"    print({json.dumps(ABORT_PREFIX + 'incomplete')})",
        "else:",
        f"    expected = {title_lit}",
        f"    expected_count = {count_lit}",
        "    def matches_title(shown, wanted):",
        "        if not shown:",
        "            return False",
        "        if shown == wanted:",
        "            return True",
        "        if '…' in shown:",
        "            head, tail = shown.split('…', 1)",
        "            return wanted.startswith(head) and wanted.endswith(tail)",
        "        return False",
        "    row = None",
        "    abort = None",
        "    if expected is not None:",
        "        rows = [r for r in cat.windows if matches_title(r.title, expected)]",
        "        if len(rows) == 0:",
        "            abort = 'missing'",
        "        elif len(rows) != 1:",
        "            abort = 'ambiguous'",
        "        else:",
        "            row = rows[0]",
        "    elif len(cat.windows) == 0:",
        "        abort = 'missing'",
        "    elif len(cat.windows) == 1:",
        "        row = cat.windows[0]",
        "    else:",
        "        candidates = [r for r in cat.windows if r.title] or list(cat.windows)",
        "        if len(candidates) == 1:",
        "            row = candidates[0]",
        "        elif expected_count is not None and len(candidates) == expected_count:",
        "            if candidates[0].app_is_foreground is True:",
        "                row = candidates[0]",
        "            else:",
        "                abort = 'not_foreground'",
        "        else:",
        "            abort = 'ambiguous'",
        "    if abort is not None:",
        f"        print({json.dumps(TIMING_PREFIX)} + 'lookup=' + str(round(lookup_ms, 1)))",
        f"        print({json.dumps(ABORT_PREFIX)} + abort)",
        "    else:",
        "        t1 = time.perf_counter()",
        f"        computer.app(row.app_id).press_key({chord_lit}, window=row.window_ref{obs_arg})",
        "        input_ms = (time.perf_counter() - t1) * 1000.0",
        f"        print({json.dumps(BINDING_PREFIX)} + 'app_id=' + str(row.app_id) + ' window_ref=' + str(row.window_ref))",
    ]
    if verify_tab_change:
        lines.extend([
            "        before = (row.title or '').strip()",
            "        if before:",
            "            t2 = time.perf_counter()",
            f"            after = computer.list_windows(app_name={app_lit})",
            "            verify_ms = (time.perf_counter() - t2) * 1000.0",
            "            same = [r for r in after.windows if r.window_ref == row.window_ref]",
            "            now = (same[0].title or '').strip() if (not after.stop_reasons and len(same) == 1) else None",
            f"            print({json.dumps(TIMING_PREFIX)} + 'lookup=' + str(round(lookup_ms, 1)) + ' input=' + str(round(input_ms, 1)) + ' verify=' + str(round(verify_ms, 1)))",
            "            if now and now != before:",
            f"                print({json.dumps(MARKER_VERIFIED)})",
            "            else:",
            f"                print({json.dumps(MARKER_SENT)})",
            "        else:",
            f"            print({json.dumps(TIMING_PREFIX)} + 'lookup=' + str(round(lookup_ms, 1)) + ' input=' + str(round(input_ms, 1)))",
            f"            print({json.dumps(MARKER_SENT)})",
        ])
    else:
        lines.extend([
            f"        print({json.dumps(TIMING_PREFIX)} + 'lookup=' + str(round(lookup_ms, 1)) + ' input=' + str(round(input_ms, 1)))",
            f"        print({json.dumps(MARKER_SENT)})",
        ])
    return "\n".join(lines)


def _build_cached_every_app_code(
    app_name: str,
    chord: str,
    *,
    app_id: int,
    window_ref: int,
    verify_tab_change: bool,
    before_title: str | None = None,
    skip_postwrite_observe: bool = False,
) -> str:
    """Build a compact warm-worker script reusing a verified ``(app_id, window_ref)`` binding.

    Tab-switch verification compares the post-action title only against the current command's
    rechecked ``before_title`` (never a stale title carried over from an earlier command).
    When no trustworthy pre-action title is available, emits ``MARKER_SENT`` only.
    """
    app_lit = json.dumps(app_name, ensure_ascii=False)
    chord_lit = json.dumps(chord, ensure_ascii=False)
    obs_arg = ', observe="none"' if skip_postwrite_observe else ""
    aid = int(app_id)
    wref = int(window_ref)
    if not verify_tab_change or not before_title:
        return "\n".join([
            "import time",
            "t1 = time.perf_counter()",
            f"computer.app({aid}).press_key({chord_lit}, window={wref}{obs_arg})",
            "input_ms = (time.perf_counter() - t1) * 1000.0",
            f"print({json.dumps(BINDING_PREFIX)} + 'app_id={aid} window_ref={wref}')",
            f"print({json.dumps(TIMING_PREFIX)} + 'input=' + str(round(input_ms, 1)))",
            f"print({json.dumps(MARKER_SENT)})",
        ])
    before_lit = json.dumps(before_title, ensure_ascii=False)
    return "\n".join([
        "import time",
        f"before = {before_lit}",
        "t1 = time.perf_counter()",
        f"computer.app({aid}).press_key({chord_lit}, window={wref}{obs_arg})",
        "input_ms = (time.perf_counter() - t1) * 1000.0",
        "t2 = time.perf_counter()",
        f"after = computer.list_windows(app_name={app_lit})",
        "verify_ms = (time.perf_counter() - t2) * 1000.0",
        f"same = [r for r in after.windows if r.window_ref == {wref}]",
        "now = (same[0].title or '').strip() if (not after.stop_reasons and len(same) == 1) else None",
        "unchanged = bool(now and (now == before or ('…' in now and before.startswith(now.split('…', 1)[0]) and before.endswith(now.split('…', 1)[1]))))",
        f"print({json.dumps(BINDING_PREFIX)} + 'app_id={aid} window_ref={wref}')",
        f"print({json.dumps(TIMING_PREFIX)} + 'input=' + str(round(input_ms, 1)) + ' verify=' + str(round(verify_ms, 1)))",
        f"print({json.dumps(MARKER_VERIFIED)} if (now and not unchanged) else {json.dumps(MARKER_SENT)})",
    ])


def _build_one_app_code(app_name: str, chord: str, title: str | None) -> str:
    """Build a Private-mode (OneApp) script using only ``computer.app(app_name)``.

    Calls ``app.read(view="tree")`` first so a fresh worker has a delivered input context,
    refuses ambiguous multi-window states, and dispatches ``app.press_key(chord)`` only.
    """
    app_lit = json.dumps(app_name, ensure_ascii=False)
    chord_lit = json.dumps(chord, ensure_ascii=False)
    title_lit = json.dumps(title, ensure_ascii=False) if title else "None"
    lines = [
        f"app = computer.app({app_lit})",
        'obs = app.read(view="tree")',
        f"expected = {title_lit}",
        "headers = [line for line in obs.text.splitlines() if line.startswith('Window ') or 'window=' in line]",
        "multi = len(headers) > 1",
        "if multi and (expected is None or sum(1 for h in headers if expected in h) != 1):",
        f"    print({json.dumps(ABORT_PREFIX + 'ambiguous')})",
        "else:",
        f"    app.press_key({chord_lit})",
        f"    print({json.dumps(MARKER_SENT)})",
    ]
    return "\n".join(lines)


def abort_message(code: str, *, cjk: bool = False) -> str:
    """Human-readable refusal message for an in-script window-binding abort."""
    if cjk:
        return {
            "incomplete": "未执行：窗口列表不完整，未能安全确认目标窗口。",
            "missing": "未执行：目标浏览器窗口已不存在。",
            "not_foreground": "未执行：浏览器已不在前台，已停止发送快捷键。",
            "ambiguous": "未执行：检测到多个匹配窗口，无法唯一确定目标窗口。",
        }.get(code, "未执行：未能确认目标浏览器窗口。")
    return {
        "incomplete": "Not run: browser window lookup was incomplete; nothing was sent.",
        "missing": "Not run: the target browser window is no longer available.",
        "not_foreground": "Not run: the target browser is no longer in the foreground; nothing was sent.",
        "ambiguous": "Not run: multiple browser windows matched; could not bind the exact window safely.",
    }.get(code, "Not run: could not verify the target browser window.")


def build_step(
    intent: Intent,
    *,
    target: Target | None,
    scope: Scope,
    platform: str | None = None,
    language: str | None = None,
    cached_binding: tuple[int, int] | None = None,
    skip_postwrite_observe: bool | None = None,
) -> InstantStep | None:
    """Build a directed, scope-checked ``InstantStep`` bound to ``target``, or ``None`` to fall back."""
    plat = _platform_key(platform)
    if plat not in VERIFIED_PLATFORMS:
        return None
    if target is None or not target.app.strip() or target.window is None or target.window == "":
        return None

    app_name = target.app.strip()
    if isinstance(scope, OneApp):
        if not scope.name or app_name.casefold() != scope.name.casefold():
            return None
        # Use the exact shared app name expected by OneApp._binds_app.
        app_name = scope.name

    if not is_browser(app_name):
        return None

    chord = _chord(intent.action, plat)
    clean_title = target.title.strip() if isinstance(target.title, str) and target.title.strip() else None
    used_cache = False
    skip_observe = False
    if isinstance(scope, OneApp):
        code = _build_one_app_code(app_name, chord, clean_title)
    else:
        verify_tab = intent.action in ("next_tab", "prev_tab")
        skip_observe = (
            supports_press_key_observe_none()
            if skip_postwrite_observe is None
            else bool(skip_postwrite_observe)
        )
        if cached_binding is not None:
            used_cache = True
            code = _build_cached_every_app_code(
                app_name,
                chord,
                app_id=cached_binding[0],
                window_ref=cached_binding[1],
                verify_tab_change=verify_tab,
                before_title=clean_title,
                skip_postwrite_observe=skip_observe,
            )
        else:
            code = _build_every_app_code(
                app_name,
                chord,
                clean_title,
                visible_count=target.visible_count if plat == "darwin" else None,
                verify_tab_change=verify_tab,
                skip_postwrite_observe=skip_observe,
            )

    # Hard invariants: directed app input only (never global takeover or unaimed keys), passes Private mode and code_check.
    if (
        takes_over_input(code)
        or keys_to_front(code)
        or scope.refusal(code) is not None
        or code_check.check(code) is not None
    ):
        return None

    zh = _use_zh(intent, language)
    labels = _LABELS_ZH if zh else _LABELS_EN
    title, verified_summary = labels[intent.action]
    sent_summary = "已发送快捷键。" if zh else "Shortcut sent."
    dry_summary = f"预览完成：{title}（未执行）。" if zh else f"Dry run: {title} (nothing clicked or pressed)."
    skipped_summary = f"已跳过：{title}。" if zh else f"Skipped: {title}."
    risky = normalize_chord(chord) in _RISKY_CHORDS

    bound = Target(
        app=app_name,
        window=target.window,
        title=clean_title,
        driver_window=target.driver_window,
        visible_count=target.visible_count,
    )
    return InstantStep(
        action=intent.action,
        title=title,
        code=code,
        verified_summary=verified_summary,
        sent_summary=sent_summary,
        dry_summary=dry_summary,
        skipped_summary=skipped_summary,
        target=bound,
        cjk=zh,
        risky=risky,
        skip_postwrite_observe=skip_observe,
        used_window_cache=used_cache,
    )


def plan(
    text: str,
    *,
    target: Target | None,
    scope: Scope,
    platform: str | None = None,
    language: str | None = None,
) -> InstantStep | None:
    """Match ``text`` and build its verified, window-bound ``InstantStep``, or ``None``."""
    intent = match(text)
    if intent is None:
        return None
    return build_step(intent, target=target, scope=scope, platform=platform, language=language)


# ---- Platform foreground window readers (concrete app + window identity) -------------------------

_WIN_BROWSER_DRIVER_NAMES: dict[str, str] = {
    "chrome": "Google Chrome",
    "msedge": "Microsoft Edge",
    "firefox": "Firefox",
    "brave": "Brave Browser",
    "opera": "Opera",
    "vivaldi": "Vivaldi",
    "arc": "Arc",
    "chromium": "Chromium",
}


_MAC_CG_CACHE: dict[str, Any] | None = None
_MAC_WS_CACHE: dict[str, Any] | None = None


def _mac_cg_handles() -> dict[str, Any] | None:
    """Lazily load and cache macOS CoreGraphics/CoreFoundation handles and constant CFString keys."""
    global _MAC_CG_CACHE
    if _MAC_CG_CACHE is not None:
        return _MAC_CG_CACHE or None
    try:
        cg = ctypes.CDLL("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics")
        cf = ctypes.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
    except OSError:
        _MAC_CG_CACHE = {}
        return None
    c_void_p = ctypes.c_void_p
    cg.CGWindowListCopyWindowInfo.restype = c_void_p
    cg.CGWindowListCopyWindowInfo.argtypes = [ctypes.c_uint32, ctypes.c_uint32]
    cf.CFArrayGetCount.restype = ctypes.c_long
    cf.CFArrayGetCount.argtypes = [c_void_p]
    cf.CFArrayGetValueAtIndex.restype = c_void_p
    cf.CFArrayGetValueAtIndex.argtypes = [c_void_p, ctypes.c_long]
    cf.CFDictionaryGetValue.restype = c_void_p
    cf.CFDictionaryGetValue.argtypes = [c_void_p, c_void_p]
    cf.CFStringCreateWithCString.restype = c_void_p
    cf.CFStringCreateWithCString.argtypes = [c_void_p, ctypes.c_char_p, ctypes.c_uint32]
    cf.CFStringGetCString.restype = ctypes.c_bool
    cf.CFStringGetCString.argtypes = [c_void_p, ctypes.c_char_p, ctypes.c_long, ctypes.c_uint32]
    cf.CFNumberGetValue.restype = ctypes.c_bool
    cf.CFNumberGetValue.argtypes = [c_void_p, ctypes.c_long, c_void_p]
    cf.CFRelease.argtypes = [c_void_p]
    utf8 = 0x08000100
    _MAC_CG_CACHE = {
        "cg": cg,
        "cf": cf,
        "k_owner": cf.CFStringCreateWithCString(None, b"kCGWindowOwnerName", utf8),
        "k_name": cf.CFStringCreateWithCString(None, b"kCGWindowName", utf8),
        "k_pid": cf.CFStringCreateWithCString(None, b"kCGWindowOwnerPID", utf8),
        "k_num": cf.CFStringCreateWithCString(None, b"kCGWindowNumber", utf8),
        "k_layer": cf.CFStringCreateWithCString(None, b"kCGWindowLayer", utf8),
        "k_bounds": cf.CFStringCreateWithCString(None, b"kCGWindowBounds", utf8),
        "k_width": cf.CFStringCreateWithCString(None, b"Width", utf8),
        "k_height": cf.CFStringCreateWithCString(None, b"Height", utf8),
    }
    return _MAC_CG_CACHE


def _mac_nsworkspace_front() -> tuple[str, int | None] | None:
    """In-process macOS frontmost app lookup via AppKit NSWorkspace (~0.07 ms, zero subprocess forks)."""
    global _MAC_WS_CACHE
    if _MAC_WS_CACHE is None:
        try:
            objc = ctypes.CDLL("/usr/lib/libobjc.A.dylib")
            ctypes.CDLL("/System/Library/Frameworks/AppKit.framework/AppKit")
            c_void_p = ctypes.c_void_p
            objc.objc_getClass.restype = c_void_p
            objc.objc_getClass.argtypes = [ctypes.c_char_p]
            objc.sel_registerName.restype = c_void_p
            objc.sel_registerName.argtypes = [ctypes.c_char_p]
            ws_cls = objc.objc_getClass(b"NSWorkspace")
            if not ws_cls:
                _MAC_WS_CACHE = {}
                return None
            _MAC_WS_CACHE = {
                "ws_cls": ws_cls,
                "send_ptr": ctypes.CFUNCTYPE(c_void_p, c_void_p, c_void_p)(("objc_msgSend", objc)),
                "send_int": ctypes.CFUNCTYPE(ctypes.c_int, c_void_p, c_void_p)(("objc_msgSend", objc)),
                "send_cstr": ctypes.CFUNCTYPE(ctypes.c_char_p, c_void_p, c_void_p)(("objc_msgSend", objc)),
                "sel_shared": objc.sel_registerName(b"sharedWorkspace"),
                "sel_front": objc.sel_registerName(b"frontmostApplication"),
                "sel_pid": objc.sel_registerName(b"processIdentifier"),
                "sel_bid": objc.sel_registerName(b"bundleIdentifier"),
                "sel_utf8": objc.sel_registerName(b"UTF8String"),
            }
        except (OSError, AttributeError):
            _MAC_WS_CACHE = {}
            return None
    if not _MAC_WS_CACHE:
        return None
    try:
        ws = _MAC_WS_CACHE["send_ptr"](_MAC_WS_CACHE["ws_cls"], _MAC_WS_CACHE["sel_shared"])
        if not ws:
            return None
        app = _MAC_WS_CACHE["send_ptr"](ws, _MAC_WS_CACHE["sel_front"])
        if not app:
            return None
        pid = int(_MAC_WS_CACHE["send_int"](app, _MAC_WS_CACHE["sel_pid"]))
        bid_ns = _MAC_WS_CACHE["send_ptr"](app, _MAC_WS_CACHE["sel_bid"])
        bundle = None
        if bid_ns:
            raw_bid = _MAC_WS_CACHE["send_cstr"](bid_ns, _MAC_WS_CACHE["sel_utf8"])
            if raw_bid:
                bundle = raw_bid.decode("utf-8", "replace")
        if bundle == OWN_BUNDLE_ID:
            return ("own", None)
        return ("app", pid) if pid > 0 else ("unknown", None)
    except Exception:  # noqa: BLE001 - fall back cleanly to lsappinfo
        return None


def _mac_front_window(pid: int | None) -> tuple[str, int, str | None, int] | None:
    """Return ``(owner_name, CGWindowNumber, title_or_none, app_visible_count)`` for the frontmost layer-0 window.

    When ``pid`` is an integer, only a layer-0 window owned by ``pid`` matches as the front window.
    When ``pid`` is ``None`` (openSkydive's own bar is focused), picks the topmost non-openSkydive
    layer-0 window on the current Space. ``app_visible_count`` counts all on-screen layer-0 windows
    sharing that owner display name (matching ``DesktopCapture.windowCatalogue``'s filter).
    """
    handles = _mac_cg_handles()
    if handles is None:
        return None
    cg = handles["cg"]
    cf = handles["cf"]
    k_owner = handles["k_owner"]
    k_name = handles["k_name"]
    k_pid = handles["k_pid"]
    k_num = handles["k_num"]
    k_layer = handles["k_layer"]
    k_bounds = handles["k_bounds"]
    k_width = handles["k_width"]
    k_height = handles["k_height"]

    kCFStringEncodingUTF8 = 0x08000100
    kCFNumberSInt64Type = 4
    kCGWindowListOptionOnScreenOnly = 1
    kCGWindowListExcludeDesktopElements = 16
    kCFNumberFloat64Type = 6

    arr = cg.CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, 0)
    if not arr:
        return None

    def _cf_int(dictionary: int, key: int) -> int | None:
        val = cf.CFDictionaryGetValue(dictionary, key)
        if not val:
            return None
        out = ctypes.c_int64(0)
        return out.value if cf.CFNumberGetValue(val, kCFNumberSInt64Type, ctypes.byref(out)) else None

    def _cf_float(dictionary: int, key: int) -> float | None:
        val = cf.CFDictionaryGetValue(dictionary, key)
        if not val:
            return None
        out = ctypes.c_double(0.0)
        return out.value if cf.CFNumberGetValue(val, kCFNumberFloat64Type, ctypes.byref(out)) else None

    buf = ctypes.create_string_buffer(1024)

    def _cf_str(dictionary: int, key: int) -> str | None:
        val = cf.CFDictionaryGetValue(dictionary, key)
        if not val:
            return None
        if cf.CFStringGetCString(val, buf, len(buf), kCFStringEncodingUTF8):
            return buf.value.decode("utf-8", "replace").strip() or None
        return None

    found: tuple[str, int, str | None] | None = None
    owner_counts: dict[str, int] = {}
    try:
        count = cf.CFArrayGetCount(arr)
        for i in range(count):
            entry = cf.CFArrayGetValueAtIndex(arr, i)
            if not entry:
                continue
            if _cf_int(entry, k_layer) != 0:
                continue
            # Ignore small transient popups/bubbles (e.g. Chrome's zoom indicator bubble ~300x80).
            bounds = cf.CFDictionaryGetValue(entry, k_bounds)
            if bounds:
                w = _cf_float(bounds, k_width)
                h = _cf_float(bounds, k_height)
                if (w is not None and w < 200.0) or (h is not None and h < 140.0):
                    continue
            owner = _cf_str(entry, k_owner)
            win_id = _cf_int(entry, k_num)
            if not win_id or win_id <= 0:
                continue
            if owner:
                key = owner.casefold()
                owner_counts[key] = owner_counts.get(key, 0) + 1
            if found is not None:
                continue
            if pid is not None:
                if _cf_int(entry, k_pid) != pid:
                    continue
            else:
                if not owner or owner.casefold() == OWN_PROGRAM:
                    continue
            title = _cf_str(entry, k_name)
            found = (owner or "", win_id, title)
    finally:
        cf.CFRelease(arr)
    if found is None:
        return None
    owner_name, win_id, title = found
    vis = owner_counts.get(owner_name.casefold(), 1) if owner_name else 1
    return (owner_name, win_id, title, vis)


def _mac_front_state() -> tuple[str, int | None]:
    """Return ``('own', None)`` when openSkydive's bar is frontmost, ``('app', pid)`` for another app, or ``('unknown', None)``."""
    fast = _mac_nsworkspace_front()
    if fast is not None:
        return fast
    try:
        asn = _lsappinfo("front").strip()
        if not asn:
            return ("unknown", None)
        info = _lsappinfo("info", "-only", "pid", "-only", "bundleid", asn)
    except (OSError, subprocess.SubprocessError):
        return ("unknown", None)
    pid, bundle = _value(_PID.search(info)), _value(_BUNDLE_ID.search(info))
    if bundle == OWN_BUNDLE_ID:
        return ("own", None)
    return ("app", int(pid)) if pid else ("unknown", None)


def _mac_target_reader(foreground: Foreground | None) -> TargetReader:
    use_default = foreground is None or isinstance(foreground, MacForeground)
    fg = foreground if foreground is not None else MacForeground()

    def _unpack(hit: tuple) -> tuple[str, int, str | None, int | None]:
        if len(hit) == 2:
            return hit[0], hit[1], None, None
        if len(hit) == 3:
            return hit[0], hit[1], hit[2], None
        return hit[0], hit[1], hit[2], hit[3]

    def read() -> Target | None:
        if use_default:
            state, pid = _mac_front_state()
            if state == "unknown":
                return None
            hit = _mac_front_window(None if state == "own" else pid)
            if hit is None:
                return None
            owner, win_id, title, vis = _unpack(hit)
            name = owner or (fg.name(pid) if pid is not None else None)
            if not name or name.casefold() == OWN_PROGRAM:
                return None
            return Target(app=name, window=win_id, title=title, visible_count=vis)

        pid = fg.front()
        if pid is None:
            return None
        hit = _mac_front_window(pid)
        if hit is None:
            return None
        owner, win_id, title, vis = _unpack(hit)
        name = fg.name(pid) or owner
        if not name:
            return None
        return Target(app=name, window=win_id, title=title, visible_count=vis)

    return read


def _win_target_reader() -> TargetReader | None:
    user32, kernel32 = _user32(), _kernel32()
    if user32 is None or kernel32 is None:
        return None
    _declare_show(user32, kernel32)
    show = WindowsShow(user32, kernel32)

    def _canonical(stem: str) -> str:
        return _WIN_BROWSER_DRIVER_NAMES.get(stem.casefold(), stem)

    def _window_title(hwnd: int) -> str | None:
        length = user32.GetWindowTextLengthW(hwnd)
        if length <= 0:
            return None
        buf = ctypes.create_unicode_buffer(length + 1)
        user32.GetWindowTextW(hwnd, buf, length + 1)
        return buf.value.strip() or None

    def read() -> Target | None:
        try:
            hwnd = user32.GetForegroundWindow()
            if hwnd:
                name = show._program(hwnd)
                if name and name.casefold() != OWN_PROGRAM:
                    if not instant_window(user32, hwnd, is_cloaked):
                        return None
                    return Target(app=_canonical(name), window=int(hwnd), title=_window_title(hwnd))
                if name and name.casefold() == OWN_PROGRAM:
                    for win, title, prog in show._listed():
                        if prog.casefold() == OWN_PROGRAM or not instant_window(user32, win, is_cloaked):
                            continue
                        if not prog:
                            return None
                        return Target(app=_canonical(prog), window=int(win), title=(title.strip() or None))
            return None
        except (OSError, AttributeError, ValueError, TypeError):
            return None

    return read


def _linux_target_reader() -> TargetReader | None:
    from . import x11

    display = x11.open_display()
    if display is None:
        return None
    try:
        supported = display.cardinals(display.root, "_NET_SUPPORTED") or []
    except (OSError, ValueError):
        supported = []
    if not display.atom("_NET_ACTIVE_WINDOW") or display.atom("_NET_ACTIVE_WINDOW") not in supported:
        display.close()
        return None
    local_host = _short_host(socket.gethostname())

    def read() -> Target | None:
        try:
            active = display.cardinals(display.root, "_NET_ACTIVE_WINDOW")
            if not active or not active[0]:
                return None
            win_id = int(active[0])
            machine = display.text(win_id, "WM_CLIENT_MACHINE")
            if machine is not None and _short_host(machine) != local_host:
                return None
            pids = display.cardinals(win_id, "_NET_WM_PID")
            if not pids or not (0 < pids[0] < 2 ** 31):
                return None
            pid = int(pids[0])
            comm_path = f"/proc/{pid}/comm"
            if not os.path.exists(comm_path):
                return None
            with open(comm_path, encoding="utf-8", errors="replace") as fh:
                name = fh.read().strip()
            if not name or name.casefold() == OWN_PROGRAM:
                return None
            return Target(app=name, window=win_id)
        except (OSError, ValueError):
            return None

    return read


def desktop_target_reader(
    platform: str | None = None,
    foreground: Foreground | None = None,
) -> TargetReader | None:
    """Best-effort OS foreground window reader returning concrete ``Target(app, window)``, or None."""
    plat = _platform_key(platform)
    if plat == "darwin":
        return _mac_target_reader(foreground)
    if plat == "win32":
        return _win_target_reader()
    if plat == "linux":
        return _linux_target_reader()
    return None
