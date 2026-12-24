"""An ``AgentPort`` that runs a single target-bound ``InstantStep`` via ``driver.run_step``."""

from __future__ import annotations

import asyncio
import math
import time
from typing import Any, Awaitable, Callable, Mapping

from .agent_port import Authorize, OnEvent
from .authorizer import NOT_RUN
from .code_loop import Worker, begin_run, reset_when_held
from .driver import Desktop, run_step
from .instant import (
    ABORT_PREFIX,
    BINDING_PREFIX,
    MARKER_VERIFIED,
    TIMING_PREFIX,
    InstantStep,
    InstantTiming,
    abort_message,
)
from .openjiuwen_shapes import AgentFailed
from .run_log import RunLog


def _joined_text(content: tuple[Mapping[str, Any], ...]) -> str:
    parts = [b.get("text", "").strip() for b in content if isinstance(b.get("text"), str)]
    return "\n".join(p for p in parts if p)


def _error_text(content: tuple[Mapping[str, Any], ...]) -> str:
    return _joined_text(content).replace("\n", " ") or "The instant desktop action failed."


def _parse_outcome(content: tuple[Mapping[str, Any], ...]) -> tuple[str, str]:
    """Parse structured markers emitted by the instant script: ``('abort', code)``, ``('verified', '')``, or ``('sent', '')``."""
    text = _joined_text(content)
    for line in text.splitlines():
        stripped = line.strip()
        if stripped.startswith(ABORT_PREFIX):
            return ("abort", stripped[len(ABORT_PREFIX):].strip())
        if stripped == MARKER_VERIFIED:
            return ("verified", "")
    return ("sent", "")


def _parse_binding(content: tuple[Mapping[str, Any], ...]) -> tuple[int, int] | None:
    """Parse numeric ``INSTANT_BINDING app_id=<int> window_ref=<int>`` emitted by the EveryApp script."""
    text = _joined_text(content)
    for line in text.splitlines():
        stripped = line.strip()
        if not stripped.startswith(BINDING_PREFIX):
            continue
        vals: dict[str, int] = {}
        for token in stripped[len(BINDING_PREFIX):].split():
            key, sep, raw = token.partition("=")
            if not sep or key not in ("app_id", "window_ref"):
                continue
            try:
                vals[key] = int(raw)
            except ValueError:
                continue
        if "app_id" in vals and "window_ref" in vals:
            return (vals["app_id"], vals["window_ref"])
    return None


def _parse_script_timings(content: tuple[Mapping[str, Any], ...]) -> dict[str, float]:
    """Parse numeric ``INSTANT_TIMING lookup=... input=... verify=...`` markers from script output."""
    text = _joined_text(content)
    parsed: dict[str, float] = {}
    for line in text.splitlines():
        stripped = line.strip()
        if not stripped.startswith(TIMING_PREFIX):
            continue
        for token in stripped[len(TIMING_PREFIX):].split():
            key, sep, raw = token.partition("=")
            if not sep or key not in ("lookup", "input", "verify"):
                continue
            try:
                val = float(raw)
            except ValueError:
                continue
            if math.isfinite(val) and val >= 0.0:
                parsed[key] = round(val, 1)
    return parsed


class InstantAgent:
    """Runs one verified ``InstantStep`` sharing ``driver.run_step`` (turn, gate, recheck, reset, events).

    Once committed to ``InstantAgent``, a refusal, stale target, cancellation or timeout after dispatch
    never falls back to the planner for a second attempt.
    """

    def __init__(
        self,
        step: InstantStep,
        desktop: Desktop,
        *,
        worker: Worker | None = None,
        mode: str = "act",
        scope_kind: str = "every_app",
        recheck_target: Callable[[], Awaitable[str | None] | str | None] | None = None,
        started_at: float | None = None,
        target_lookup_ms: float = 0.0,
        build_step_ms: float = 0.0,
        run_log: RunLog | None = None,
        on_timing: Callable[[InstantTiming], None] | None = None,
        on_binding: Callable[[int, int], None] | None = None,
        on_invalidate_binding: Callable[[], None] | None = None,
        holds_epoch: Callable[[], int] | None = None,
    ):
        self._step = step
        self._desktop = desktop
        self._mode = mode
        self._scope_kind = scope_kind
        self._recheck_target = recheck_target
        self._worker = worker if worker is not None else Worker()
        self._started_at = started_at
        self._target_lookup_ms = round(target_lookup_ms, 1)
        self._build_step_ms = round(build_step_ms, 1)
        self._run_log = run_log if run_log is not None else RunLog.off()
        self._on_timing = on_timing
        self._on_binding = on_binding
        self._on_invalidate_binding = on_invalidate_binding
        self._holds_epoch = holds_epoch

    def _finish_timing(
        self,
        *,
        started_at: float,
        outcome: str,
        step_timings: Mapping[str, float],
        script_timings: Mapping[str, float] | None = None,
        abort_code: str | None = None,
    ) -> None:
        total_ms = round((time.perf_counter() - started_at) * 1000.0, 1)
        driver_call_ms = step_timings.get("driver_call_ms")
        script = script_timings or {}
        cua_lookup = script.get("lookup")
        cua_input = script.get("input")
        cua_verify = script.get("verify")
        has_script_parts = any(v is not None for v in (cua_lookup, cua_input, cua_verify))
        driver_overhead_ms: float | None = None
        if driver_call_ms is not None and has_script_parts:
            parts_sum = (cua_lookup or 0.0) + (cua_input or 0.0) + (cua_verify or 0.0)
            driver_overhead_ms = round(max(0.0, driver_call_ms - parts_sum), 1)
        timing = InstantTiming(
            action=self._step.action,
            mode=self._mode,
            scope=self._scope_kind,
            outcome=outcome,
            total_ms=total_ms,
            target_lookup_ms=self._target_lookup_ms,
            build_step_ms=self._build_step_ms,
            authorize_ms=step_timings.get("authorize_ms"),
            recheck_ms=step_timings.get("recheck_ms"),
            driver_call_ms=driver_call_ms,
            cua_window_lookup_ms=cua_lookup,
            cua_input_ms=cua_input,
            cua_verify_ms=cua_verify,
            driver_overhead_ms=driver_overhead_ms,
            abort_code=abort_code,
            driver_timing_combined=(driver_call_ms is not None and not has_script_parts),
            input_includes_postwrite_observation=(
                cua_input is not None and not self._step.skip_postwrite_observe
            ),
            window_cache_hit=self._step.used_window_cache,
        )
        self._run_log.mark("instant_finished", **timing.as_log_fields())
        if self._on_timing is not None:
            self._on_timing(timing)

    async def run(self, query: str, conversation_id: str, on_event: OnEvent, authorize: Authorize) -> str:
        step = self._step
        started_at = self._started_at if self._started_at is not None else time.perf_counter()
        start_holds = self._holds_epoch() if self._holds_epoch is not None else None
        step_timings: dict[str, float] = {}
        script_timings: dict[str, float] = {}
        outcome = "error"
        abort_code: str | None = None

        self._run_log.mark(
            "instant_started",
            action=step.action,
            mode=self._mode,
            scope=self._scope_kind,
            target_lookup_ms=self._target_lookup_ms,
            build_step_ms=self._build_step_ms,
            window_cache_hit=step.used_window_cache,
        )
        self._worker.set_reset(getattr(self._desktop, "reset", None))
        begin_run(authorize, self._worker)
        watching = asyncio.ensure_future(reset_when_held(authorize, self._worker))
        try:
            try:
                async with self._desktop.turn():
                    execution = await run_step(
                        self._desktop,
                        self._worker,
                        step.title,
                        step.code,
                        on_event,
                        authorize,
                        known=None,
                        risky=step.risky,
                        recheck_target=self._recheck_target,
                        timings=step_timings,
                        bridge_owned=step.skip_postwrite_observe,
                    )
            except asyncio.CancelledError:
                outcome = "stopped"
                if self._on_invalidate_binding is not None:
                    self._on_invalidate_binding()
                self._worker.clear_soon()
                raise
            except Exception:
                outcome = "error"
                if self._on_invalidate_binding is not None:
                    self._on_invalidate_binding()
                await self._worker.clear()
                raise
            finally:
                watching.cancel()

            # Instant runs only our static script (no background threads or subprocesses; ``import time``
            # in EveryApp is read-only perf_counter timing), so clean completion keeps the desktop worker warm.
            if execution.outcome == "not_run":
                outcome = "not_run"
                if self._mode in ("dry", "guide"):
                    return step.dry_summary
                if self._on_invalidate_binding is not None:
                    self._on_invalidate_binding()
                if execution.note == NOT_RUN["act"]:
                    return step.skipped_summary
                return execution.note or step.skipped_summary

            if execution.uncertain:
                outcome = "uncertain"
                if self._on_invalidate_binding is not None:
                    self._on_invalidate_binding()
                raise AgentFailed(execution.note or "Timed out after sending input; the action may or may not have run.")

            if execution.is_error:
                outcome = "error"
                if self._on_invalidate_binding is not None:
                    self._on_invalidate_binding()
                raise AgentFailed(_error_text(execution.content))

            script_timings = _parse_script_timings(execution.content)
            kind, code = _parse_outcome(execution.content)
            if kind == "abort":
                outcome = "abort"
                abort_code = code or "unknown"
                if self._on_invalidate_binding is not None:
                    self._on_invalidate_binding()
                return self._worker.told(abort_message(code, cjk=step.cjk))
            binding = _parse_binding(execution.content)
            if binding is not None and self._on_binding is not None:
                if self._holds_epoch is None or self._holds_epoch() == start_holds:
                    self._on_binding(binding[0], binding[1])
                elif self._on_invalidate_binding is not None:
                    self._on_invalidate_binding()
            if kind == "verified":
                outcome = "verified"
                return self._worker.told(step.verified_summary)
            outcome = "sent"
            return self._worker.told(step.sent_summary)
        finally:
            self._finish_timing(
                started_at=started_at,
                outcome=outcome,
                step_timings=step_timings,
                script_timings=script_timings,
                abort_code=abort_code,
            )

    async def close(self) -> None:
        await self._worker.clear()
