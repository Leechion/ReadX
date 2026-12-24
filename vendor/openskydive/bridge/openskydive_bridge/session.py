"""Carries out the app's commands against one agent, one task at a time."""

import asyncio
import base64
import binascii
import inspect
import json
import logging
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Callable
from uuid import uuid4

from .agent_port import AgentPort
from .arbiter import (VOICE, VOICE_HOLDS, VOICE_SOFT, Arbiter, new_instruction, pause_button, resume_button, stop, user_input, voice_pause,
                      voice_resume, voice_resume_after_hands, voice_soft_hold)
from .app_notes import with_app_notes
from .authorizer import YOU_MOVED, Authorizer
from .confirmation import Confirmations
from .driver import NO_TASK, Driver, Driving
from .foreground import Foreground, Shower
from .gate import Gate
from .languages import language as picked_language
from .preamble import with_preamble
from .hands import READY_TIMEOUT as HANDS_TIMEOUT
from .keys import READY_TIMEOUT
from .protocol import Command, Event, StepAnswer
from . import instant as instant_mod, live_openai, voice_screen
from .instant import CachedWindowBinding, InstantStep, InstantTiming, TargetReader
from .instant_agent import InstantAgent
from .live_voice import ON_SCREEN, PRIVATE_REFUSAL, SAY_QUESTION, SAY_RESULT, LiveVoice, VoiceHands
from .run_log import RunLog
from .scope import OneApp, Scope
from .hands_off import POINTER_EVERY, HandsOff
from .task_outcome import TaskOutcome
from .textedit_save import TextEditSave
from .pointer import Box
from .run import CALL_ENDED, Run
from .runs_commands import Reader

TARGET_READ_TIMEOUT_S = 0.3  # the most that an instant start waits for the active target window
BRAIN_PRIVATE = "Private mode is on, so the realtime model stopped. Run the task again: your own model runs it."

log = logging.getLogger(__name__)

WATCH_EVERY = 0.25  # how often to look for your mouse and keyboard while the agent works

# The Linux driver may bring an app forward and use the real mouse and keyboard for its input, and its receipt does not say so.
APP_INPUT_TAKES_OVER = sys.platform.startswith("linux")
DEFAULT_MODE = "act"
RECAP = 'Earlier in this task you were asked: "{request}". It ended with: "{summary}". Carry on from there.'
PAUSED_BY_USER = "Paused"
DRIVING_OFF = "This bridge cannot be driven by another agent"
NO_LIVE_VOICE = "Cloud voice needs a configured provider outside Demo mode."
RUNNING_REFUSAL = "Cloud voice is turned on before a task, not while one runs"
# The voices under the one voice rule (``live_voice``): they start, steer, hold and answer. GPT-Live-1.2 ("gpt-live")
# is the conversation preview and is none of them.
# The ones that may answer a question on screen: their transcript is checked against this computer's own recognizer,
# which is the only one that "asr-chat" has.
ANSWERING_EARS = ("qwen", "gemini", "openai", "openrouter")
EARS = (*ANSWERING_EARS, "asr-chat")
# The pause your hands made while voice held the task (you spoke, or said 停): yours, so voice cannot let it go.
YOU_MOVED_WHILE_VOICE = "Paused: you used the mouse or keyboard while voice held the task. Say 继续 or press Resume"
VOICE_STEER_WAIT_S = 3.0  # how long a spoken change waits for the app to send it on
VOICE_ANSWER_WAIT_S = 2.0  # how long a spoken answer waits for the overlay to answer the question with it


def _with_recap(command: Command, text: str) -> str:
    """The follow-up, after what the app says the task asked for and how it ended, when it says."""
    request = command.fields.get("previous_request")
    summary = command.fields.get("previous_summary")
    if not isinstance(request, str) or not request.strip():
        return text
    summary = summary.strip() if isinstance(summary, str) and summary.strip() else "no summary"
    return RECAP.format(request=request.strip(), summary=summary) + "\n\n" + text


UI_PICTURES = "confirm_picture"  # the overlay shows a question's picture, and allows nothing without it


def _shows_pictures(command: Command) -> bool:
    ui = command.fields.get("ui")
    return isinstance(ui, list) and UI_PICTURES in ui


def _language_name(command: Command) -> str | None:
    """The language the person picked as "My language" in Settings, as the preamble names it; None for Automatic."""
    picked = picked_language(command.fields.get("language"))
    return picked.name if picked is not None else None


def _with_notes(command: Command, text: str, scope: Scope) -> str:
    """The request with the notes of the apps it is for, from those the app sent with it."""
    notes = command.fields.get("notes", {})
    return with_app_notes(scope.notes_for(notes, text, command.fields.get("front_app", "")), text)


def _shown_when_refused(mode: str, run: Run) -> Callable[[str, str], None]:
    """How a step the gate refuses still reaches the user: as the plan, as guidance, or not at all."""
    if mode == "dry":
        return lambda title, code: run.planned(title)
    if mode == "guide":
        return run.guided
    return lambda title, code: None



DEVICE_FAILED = ("Cloud voice stopped. Allow Microphone in System Settings → Privacy & Security, check audio devices, "
                 "then turn Cloud voice on again.")
# Windows asks desktop apps no question: the switch for all of them in Settings decides.
DEVICE_FAILED_WINDOWS = ("Cloud voice stopped. Turn on \"Let desktop apps access your microphone\" in Settings → Privacy & "
                         "security → Microphone, check audio devices, then turn Cloud voice on again.")
PLATFORM = sys.platform


def device_failure(reason: object, denied: object) -> str:
    """What the panel says when the core's microphone or speaker stopped: the permission text only for a denial
    (or a core too old to say why), else the core's reason (echo cancellation that would not start, a device that
    went away), which the permission text used to hide."""
    if denied is True or not isinstance(reason, str) or not reason.strip():
        return DEVICE_FAILED_WINDOWS if PLATFORM == "win32" else DEVICE_FAILED
    text = " ".join(reason.split())[:240].rstrip(" .")
    return f"Cloud voice stopped: {text}. Check audio devices, then turn Cloud voice on again."


@dataclass
class _Ahead:
    """A halting command that took effect as it was read, before its turn."""

    command: Command
    holds: int = 0  # how many holds it made (``Arbiter.epoch``)


class Session:
    def __init__(
        self,
        agent: AgentPort,
        emit: Callable[[Event], None],
        confirm: bool = True,
        confirm_all: bool = False,
        keys_timeout: float = READY_TIMEOUT,
        hands_off: HandsOff | None = None,
        watch_every: float = WATCH_EVERY,
        screen: tuple[float, float] | None = None,
        desktop_bounds: Callable[[], Box | None] = lambda: None,
        driving: Driving | None = None,
        *,
        scope: Scope,
        foreground: Foreground | None = None,
        runs_commands: Reader | None = None,
        bar_in_front: Callable[[], bool] | None = None,
        show: Shower | None = None,
        hands_timeout: float = HANDS_TIMEOUT,
        on_app_gone: Callable[[], None] = lambda: None,
        on_run_ending: Callable[[], Callable[[], None]] = lambda: lambda: None,
        live_voice: Callable[[VoiceHands, Callable[[Event], None]], LiveVoice] | None = None,
        task_model: tuple[str, bool] | None = None,
        bar: bool = False,
        instant: bool = False,
        instant_target: TargetReader | None = None,
        run_log_folder: Path | None = None,
        on_instant_timing: Callable[[InstantTiming], None] | None = None,
    ):
        self._agent = agent
        self._task_model = task_model
        self._brain_stopped = False  # Private mode came on while this bridge's agent is a realtime brain
        self._scope = scope
        self._app_is_gone = False
        self._input_has_ended = False
        self._on_app_gone = on_app_gone
        self._on_run_ending = on_run_ending  # as a run is ended; what it returns is called once the agent has let go
        self._asked: tuple[str, str, str] | None = None  # the last question asked: (task, id, words)
        self._emit = self._to_the_app(emit)
        self._confirm = confirm
        self._confirm_all = confirm_all
        self._keys_timeout = keys_timeout
        self._bar = bar  # whether the app's bar is over the screen, where a click could land on it
        self._hands_timeout = hands_timeout
        self._hands_off = hands_off
        self._pointer_watch = hands_off if isinstance(hands_off, HandsOff) and hands_off.sees_pointer else None
        self._watch_every = watch_every
        self._screen = screen
        self._desktop_bounds = desktop_bounds
        self._driving = driving
        self._foreground = foreground
        self._runs_commands = runs_commands  # which apps run their input as commands; None: not read (tests, --fake)
        self._bar_in_front = bar_in_front  # whether keys would go into the bar, where ``foreground`` is None
        self._show = show  # brings the app a task acts on forward in Act mode; None in the demo
        self._driver: Driver | None = None
        self._instant_agent: InstantAgent | None = None
        self._mode = DEFAULT_MODE
        # The overlay's Background mode: Act in every way (gate, questions), except that the app a task acts on is not
        # brought forward and your mouse and keyboard never pause it: you go on using the computer while it works. Steps
        # that take over the real mouse and keyboard still ask first (the gate). Sent with start, drive and set_mode;
        # absent means Act.
        self._background = False
        # The current task's pause on your input (``hands_off``); in Background it counts only during a takeover step.
        self._task_hands_off: HandsOff | None = None
        self._conversations: dict[str, str] = {}
        self._confirmations = Confirmations()
        self._arbiter = Arbiter(confirming=lambda: self._confirmations.waiting)
        self._run: Run | None = None
        self._authorize: Authorizer | None = None
        self._worker: asyncio.Task | None = None
        self._ahead: list[_Ahead] = []  # halting commands that were read and wait for their turn (``arrived``)
        self._commands = {
            "start": self._start,
            "follow_up": self._follow_up,
            "stop": self._stop,
            "pause": self._pause,
            "resume": self._resume,
            "answer": self._answer,
            "set_mode": self._set_mode,
            "keys_ready": self._keys_ready,
            "pointer_ready": self._pointer_ready,
            "hands_ready": self._hands_ready,
            "drive": self._drive_task,
            "step": self._step,
            "finish": self._finish,
            "set_live_voice": self._set_live_voice,
            "voice_pcm": self._voice_pcm,
            "voice_device_reopens": self._device_reopens,
            "voice_device_failed": self._device_failed,
            "voice_queue_cancel": self._voice_queue_cancel,
            "voice_queue_wait": self._voice_queue_wait,
            "voice_sound": self._voice_sound,
            "private_mode": self._private_mode,
        }
        # The overlay's switches for pictures to cloud voice (set_live_voice), off until it turns voice on with them.
        self._voice_screen = self._voice_screen_idle = False
        # The Settings switch "Approve confirmations by voice", given with the overlay's switch (on by default in Settings): off here until the overlay says it is on.
        self._voice_answers = False
        self._private = False  # Private mode chosen since this bridge started (its scope is still the one it started with)
        # The words of the last task, typed or said, once it ended by itself with its answer: a sentence said while it
        # ran may follow it (live_voice). "" after a stop, a failure, a driven task or a task that never began.
        self._last_request = ""
        self._asked_for = ""  # the words of the task being begun
        self._instant = instant
        self._instant_target = instant_target
        self._run_log_folder = run_log_folder
        self._on_instant_timing = on_instant_timing
        self._instant_cache: CachedWindowBinding | None = None
        self._instant_tasks: set[str] = set()  # tasks handled locally by InstantAgent, not yet seen by the planner
        self._voice_steers: list[tuple[str, str, asyncio.Future]] = []  # spoken changes handed to the app, not yet sent
        self.live: LiveVoice | None = live_voice(self._voice_hands(), emit) if live_voice is not None else None

    def arrived(self, command: Command) -> None:
        """A command was read; ``handle`` gets it once those before it are done, which can take seconds. What halts the
        task works now: no next step, and the call under way is cut. ``handle`` does the rest in its turn.

        Only the task that runs now and that the command names is halted. The commands before this one do not undo it:
        a yes given before a pause is void as ever (Authorizer), and see ``_resume``, ``_step`` and ``_private_mode``."""
        halts = command.type in ("stop", "pause") or (command.type == "private_mode" and command.on)
        if not halts:
            return
        before = self._arbiter.epoch
        self._ahead.append(ahead := _Ahead(command))
        try:
            if command.type == "private_mode":
                self._private = True
                if self._brain_must_stop():
                    self._arbiter.signal(stop())
            elif self._running() and self._run.task == command.task:
                if command.type == "stop":
                    self._arbiter.signal(stop())
                else:
                    self._pause_by_button()
        finally:  # also when telling others of it fails: a step sent before it must still count as sent before it
            ahead.holds = self._arbiter.epoch - before

    async def handle(self, command: Command) -> None:
        self._ahead = [ahead for ahead in self._ahead if ahead.command is not command]
        await self._commands[command.type](command)

    def _to_the_app(self, emit: Callable[[Event], None]) -> Callable[[Event], None]:
        """``emit``, for as long as the app reads what it writes.

        When writing fails the app is gone (ended by force, say): the current run is stopped there and then, before
        its agent can make another call, and nothing more is written. Raising instead would reach code that is
        handling the stop itself, and turn the cancellation into an error the agent takes as one failed call.
        No run begins after that either (``_begin``)."""

        def send(event: Event) -> None:
            if self._app_is_gone:
                return
            if event.type == "confirm":  # the question on screen now, which voice may be told of (``_open_question``)
                self._asked = (event.fields.get("task", ""), event.fields.get("id", ""), event.fields.get("question", ""))
            try:
                emit(event)
            except OSError as error:
                self._app_is_gone = True
                log.warning("The app no longer reads the bridge (%s): stopping the task", type(error).__name__)
                self._app_gone()
                return
            if event.type == "confirm" and self.live is not None:
                read_out = SAY_QUESTION + ("" if self._voice_answers else ON_SCREEN)
                self.live.say(read_out, self._asked[2], self._asked_for, self._confirmations.pending(self._asked[1]))

        return send

    def input_ended(self) -> None:
        """Called from any thread once the app sends nothing more: a request that waits for a run to end does not begin."""
        self._input_has_ended = True

    @property
    def _nobody_sees_it(self) -> bool:
        return self._app_is_gone or self._input_has_ended

    def _app_gone(self) -> None:
        if self._run is not None and not self._run.ended:
            self._arbiter.signal(stop())
        if self._worker is not None:
            self._worker.cancel()
        self._on_app_gone()

    async def close(self) -> None:
        """Stop whatever is running; call when the app goes away.

        The app may be gone already (ended by force): then telling it fails, and the run is stopped all the same.
        """
        try:
            await self._halt()
        except OSError as error:
            log.info("Stopped the task; the app could not be told (%s)", type(error).__name__)
        if self.live is not None:
            try:
                await self.live.turn_off(why="bridge_closing")
            except OSError as error:
                log.info("Turned cloud voice off; the app could not be told (%s)", type(error).__name__)
        if self._driver is not None:
            await self._driver.close()
        if self._instant_agent is not None:
            await self._instant_agent.close()

    def _outcome(self, text: str) -> TaskOutcome | None:
        # These checks parse macOS accessibility roles and Calculator's two-line display.
        if self._mode != "act" or sys.platform != "darwin":
            return None
        app = self._scope.name if isinstance(self._scope, OneApp) else None
        return TaskOutcome(text, app)

    def _take_mode(self, command: Command) -> None:
        self._mode = command.mode
        self._background = command.fields.get("background") is True

    async def _start(self, command: Command) -> None:
        self._take_mode(command)
        self._conversations[command.task] = uuid4().hex
        if (
            self._instant
            and self._driving is not None
            and self._instant_target is not None
            and not self._brain_stopped
            and not self._private
            and command.fields.get("early") is not True
        ):
            started_at = time.perf_counter()
            planned = await self._instant_step(command)
            if planned is not None:
                step, lookup_ms, build_ms = planned
                await self._run_instant(
                    command,
                    step,
                    started_at=started_at,
                    target_lookup_ms=lookup_ms,
                    build_step_ms=build_ms,
                )
                return
        await self._ask(command, command.text)

    async def _ask(self, command: Command, text: str) -> None:
        """Runs a request; ``text``: its words, with what came before them when the agent has no memory of it."""
        self._clear_instant_cache()
        self._asked_for = command.text  # as typed or said: once done, a sentence said while it ran may follow it
        request = with_preamble(self._mode, _with_notes(command, text, self._scope), command.text,
                                language=_language_name(command))
        await self._begin(command.task, self._scope.instructions(request), self._agent, pictures=_shows_pictures(command),
                          save=TextEditSave.requested(self._mode, command.text))

    def _instant_worker_token(self) -> object:
        if self._driving is None:
            return None
        return getattr(self._driving.worker, "_newest", None)

    def _clear_instant_cache(self) -> None:
        self._instant_cache = None

    async def _instant_step(self, command: Command) -> tuple[InstantStep, float, float] | None:
        """Match a fresh finalized request and bind its concrete target window; None falls back to the planner."""
        intent = instant_mod.match(command.text)
        if intent is None:
            return None
        t_lookup = time.perf_counter()
        try:
            target = await asyncio.wait_for(asyncio.to_thread(self._instant_target), TARGET_READ_TIMEOUT_S)
        except (TimeoutError, Exception):
            target = None
        lookup_ms = (time.perf_counter() - t_lookup) * 1000.0
        t_build = time.perf_counter()
        cached_binding: tuple[int, int] | None = None
        if (
            target is not None
            and self._instant_cache is not None
            and not isinstance(self._scope, OneApp)
            and self._mode == "act"
            and not self._confirm_all
            and not self._private
            and self._driving is not None
            and not getattr(self._driving.worker, "fresh", False)
            and not getattr(self._driving.worker, "unconfirmed", False)
            and self._instant_cache.matches(
                target,
                worker_token=self._instant_worker_token(),
                holds=self._arbiter.epoch,
                now=time.monotonic(),
            )
        ):
            cached_binding = (self._instant_cache.app_id, self._instant_cache.window_ref)
        step = instant_mod.build_step(
            intent,
            target=target,
            scope=self._scope,
            platform=PLATFORM,
            language=_language_name(command),
            cached_binding=cached_binding,
        )
        build_ms = (time.perf_counter() - t_build) * 1000.0
        if step is None:
            return None
        return (step, lookup_ms, build_ms)

    async def _run_instant(
        self,
        command: Command,
        step: InstantStep,
        *,
        started_at: float | None = None,
        target_lookup_ms: float = 0.0,
        build_step_ms: float = 0.0,
    ) -> None:
        self._asked_for = command.text
        self._instant_tasks.add(command.task)

        async def recheck() -> str | None:
            if self._private:
                return "Not run: Private mode turned on before the shortcut was sent."
            if self._instant_target is None:
                return "Not run: the target window could not be verified before sending the shortcut."
            try:
                current = await asyncio.wait_for(asyncio.to_thread(self._instant_target), TARGET_READ_TIMEOUT_S)
            except TimeoutError:
                return "Not run: timed out verifying the target window before sending the shortcut."
            except Exception:  # noqa: BLE001 - target lookup errors fail closed
                return "Not run: the target window could not be verified before sending the shortcut."
            if self._private:
                return "Not run: Private mode turned on before the shortcut was sent."
            return instant_mod.target_matches(step.target, current, self._scope)

        def save_binding(app_id: int, window_ref: int) -> None:
            if (
                isinstance(self._scope, OneApp)
                or self._private
                or self._confirm_all
                or self._mode != "act"
            ):
                self._instant_cache = None
                return
            # Tab switches intentionally change the active tab title inside the same OS window,
            # so allow the next command on the same (app, os_window, visible_count) to reuse the binding
            # while still rechecking exact title during the command itself.
            tab_switch = step.action in ("next_tab", "prev_tab")
            self._instant_cache = CachedWindowBinding(
                app=step.target.app.strip().casefold(),
                os_window=step.target.window,
                title=None if tab_switch else step.target.title,
                visible_count=step.target.visible_count,
                app_id=app_id,
                window_ref=window_ref,
                worker_token=self._instant_worker_token(),
                holds=self._arbiter.epoch,
                saved_at=time.monotonic(),
                match_title=not tab_switch,
            )

        run_log = (
            RunLog.start(self._run_log_folder, clock=time.perf_counter)
            if self._run_log_folder is not None
            else RunLog.off()
        )
        agent = InstantAgent(
            step,
            self._driving.desktop,
            worker=self._driving.worker,
            mode=self._mode,
            scope_kind="one_app" if isinstance(self._scope, OneApp) else "every_app",
            recheck_target=recheck,
            started_at=started_at,
            target_lookup_ms=target_lookup_ms,
            build_step_ms=build_step_ms,
            run_log=run_log,
            on_timing=self._on_instant_timing,
            on_binding=save_binding,
            on_invalidate_binding=self._clear_instant_cache,
            holds_epoch=lambda: self._arbiter.epoch,
        )
        await self._begin(command.task, command.text, agent, pictures=_shows_pictures(command))
    def _steer(self, command: Command) -> bool:
        """A new instruction for the running task (a ``follow_up`` for it), typed or said: whether the agent took it.
        A question open now is withdrawn, answered no; the app hears ``steer`` taken or not_taken."""
        instruction = self._scope.instructions(_with_notes(command, command.text, self._scope))
        if self._arbiter.signal(new_instruction(instruction)):
            self._confirmations.withdraw()
            self._change_checks(command.text)
            self._run.say("steer", state="taken")
            return True
        self._run.say("steer", state="not_taken")
        return False

    def _change_checks(self, words: str) -> None:
        """Check the result against the request and every change to it."""
        authorize = self._authorize
        authorize.app_request, authorize.app_blocker = words, ""
        if authorize.outcome is None:  # not on macOS, or not in Act mode: nothing is checked
            return
        authorize.outcome = authorize.outcome.after(words)
        authorize.save = (TextEditSave.requested(self._mode, words) if authorize.save is None else
                          authorize.save.after(words, saving_forbidden="save" in authorize.outcome.forbidden))

    async def _follow_up(self, command: Command) -> None:
        # The task is still running. An agent that takes instructions mid-run carries on with this one at
        # its next model call, in the same run (no "stopped", the step numbers go on). A question open now
        # was asked for the old instruction: it is withdrawn, answered no, never taken as a yes; a pause
        # stays. An agent that cannot take one (classic, a driven task), or a run being stopped, goes on as
        # it was: the app says so, and nothing is started over. Words the app typed while the task ran
        # ("steer") are never a new run, also when the run has ended meanwhile.
        if self._running() and self._run.task == command.task:
            self._voice_steer_sent(command, self._steer(command))
            return
        if command.fields.get("steer") is True:
            self._emit(Event("steer", {"task": command.task, "state": "not_taken"}))
            self._voice_steer_sent(command, False)
            return
        text = command.text
        if command.task not in self._conversations or command.task in self._instant_tasks:
            # A bridge started after the task began (for example after a model change) or a task whose
            # initial turn ran locally via InstantAgent has not been seen by the planner yet, so include the recap once.
            self._instant_tasks.discard(command.task)
            self._conversations.setdefault(command.task, uuid4().hex)
            text = _with_recap(command, text)
        await self._ask(command, text)

    def _voice_steer_sent(self, command: Command, taken: bool) -> None:
        """The app sent a change on: if it is the one voice handed it, voice hears whether the agent took it."""
        if command.fields.get("steer") is not True:
            return
        for task, text, answer in self._voice_steers:
            if task == command.task and text == command.text.strip() and not answer.done():
                answer.set_result(taken)
                return

    async def _drive_task(self, command: Command) -> None:
        """Start a task whose steps come from another agent, one step command at a time."""
        self._clear_instant_cache()
        if self._driving is None:
            self._emit(Event("failed", {"task": command.task, "reason": DRIVING_OFF, "detail": "nothing changed"}))
            return
        self._take_mode(command)
        self._conversations[command.task] = uuid4().hex
        await self._begin(command.task, command.text, Driver(self._driving))

    async def _step(self, command: Command) -> None:
        driver = self._driver_of(command.task)
        if driver is None:
            if self._driving is not None:
                self._driving.answer(StepAnswer(command.id, "no_task", note=NO_TASK))
            return
        # As if the holds of commands sent after this step were still to come: the step was asked for before them.
        holds = self._arbiter.epoch - sum(ahead.holds for ahead in self._ahead)
        driver.step(command.id, command.title, command.code, holds=holds)

    async def _finish(self, command: Command) -> None:
        driver = self._driver_of(command.task)
        if driver is not None:
            driver.finish(command.summary)

    def _driver_of(self, task: str) -> Driver | None:
        """The driver of this task while it runs; None for a task the app's own agent runs, or none."""
        if not self._running() or self._run.task != task:
            return None
        return self._driver

    async def _stop(self, command: Command) -> None:
        # The active task may have changed since arrived() checked this command.
        # Internal stops without a target still cancel the current run.
        if "task" in command.fields and self._running() and self._run.task != command.task:
            return
        self._clear_instant_cache()
        reason = command.fields.get("reason")
        await self._end_run(Run.stopped if reason is None else lambda run: run.incomplete(reason))
        # With no task going too: what an earlier task's code left running in the driver's worker ends.
        clear = getattr(self._agent, "clear", None)
        if callable(clear):
            cleared = clear()
            if inspect.isawaitable(cleared):
                await cleared

    async def _pause(self, command: Command) -> None:
        self._clear_instant_cache()
        self._pause_by_button()

    def _pause_by_button(self) -> None:
        if self._arbiter.signal(pause_button(PAUSED_BY_USER), running=self._running()) and self._authorize is not None:
            self._authorize.paused(by_your_input=False)

    async def _resume(self, command: Command) -> None:
        if not self._arbiter.signal(resume_button(), running=self._running()):
            return
        if self.live is not None:
            self.live.resumed_by_button()
        if self._authorize is not None:
            self._authorize.resumed()
        # A pause pressed after this Resume was read already: it holds again before any step could wake.
        for ahead in self._ahead:
            if ahead.command.type == "pause" and ahead.command.task == self._run.task:
                before = self._arbiter.epoch
                self._pause_by_button()
                ahead.holds += self._arbiter.epoch - before
                break

    async def _answer(self, command: Command) -> None:
        if self._hands_off is not None:
            self._hands_off.started()
        self._confirmations.answer(command.id, command.allow)

    async def _voice_pcm(self, command: Command) -> None:
        if self.live is None or not self.live.on or self._private or isinstance(self._scope, OneApp):
            return
        if len(command.pcm) != 856:  # exactly 320 mono PCM16 samples
            return
        try:
            frame = base64.b64decode(command.pcm, validate=True)
        except (ValueError, binascii.Error):
            return
        if len(frame) == 640:
            self.live.feed(frame)

    async def _voice_queue_cancel(self, command: Command) -> None:
        if self.live is not None:
            self.live.cancel_queue()

    async def _voice_queue_wait(self, command: Command) -> None:
        if self.live is not None:
            self.live.wait_for_guide(command.on)

    async def _voice_sound(self, command: Command) -> None:
        if self.live is not None:
            self.live.set_sound(command.on)

    async def _device_reopens(self, command: Command) -> None:
        if self.live is not None and self.live.on:
            self.live.lost_microphone()

    async def _device_failed(self, command: Command) -> None:
        if self.live is not None and self.live.on:
            await self.live.turn_off(device_failure(command.fields.get("reason"), command.fields.get("denied")))

    async def _private_mode(self, command: Command) -> None:
        """The app's core says Private mode was chosen or left while this bridge runs: cloud voice goes off at once,
        and so does a realtime brain. Its run ends now with why, and this bridge asks it nothing more (the core starts
        another bridge, without the brain, for the next task)."""
        self._clear_instant_cache()
        self._private = command.on or any(ahead.command.type == "private_mode" for ahead in self._ahead)
        if command.on and self.live is not None and self.live.on:
            await self.live.turn_off(PRIVATE_REFUSAL)
        if command.on and self._task_model is not None and self._task_model[1]:
            self._brain_stopped = True
            if self._brain_must_stop():
                self._run.failed(RuntimeError(BRAIN_PRIVATE))
                await self._halt()

    def _brain_must_stop(self) -> bool:
        """Whether a task runs with a realtime brain, which Private mode ends."""
        return self._task_model is not None and self._task_model[1] and self._running() and self._driver is None

    def _voice_refusal(self, command: Command) -> str:
        if not self._every_app_shown():
            return PRIVATE_REFUSAL
        if self._running():
            return RUNNING_REFUSAL
        provider = command.fields.get("voice_provider", "gemini")
        if provider == "gpt-live":
            if command.fields.get("voice_continuous") is not True:
                return "GPT-Live needs your permission to stream the microphone continuously."
            if self.live is None or provider not in self.live.providers:
                return "GPT-Live needs OPENAI_API_KEY outside Demo mode."
            if not live_openai.installed():
                return "For the GPT-Live preview, start with scripts/start.sh --gpt-live (bridge[gpt-live])."
        elif "voice_continuous" in command.fields:
            return "Continuous microphone streaming requires an explicit GPT-Live selection."
        if self.live is None:
            return NO_LIVE_VOICE
        return self.live.select_provider(provider) or self.live.missing_local()

    async def _set_live_voice(self, command: Command) -> None:
        """Cloud voice on or off. Only the overlay sends this, for its switch or as the person opens the bar: no remote action, MCP tool or
        voice intent can make the line, and Private mode refuses it."""
        if not command.on:
            self._voice_screen = self._voice_screen_idle = self._voice_answers = False
            if self.live is not None:
                self.live.answers = False
                await self.live.turn_off(why=str(command.fields.get("why") or "overlay"))
            else:
                self._emit(Event("live_voice", {"on": False, "connected": False, "spent_usd": 0.0, "reason": ""}))
            return
        if self.live is not None and self.live.on:
            return  # duplicate requests cannot switch providers or hide an active microphone
        refusal = self._voice_refusal(command)
        if refusal:
            self._emit(Event("live_voice", {"on": False, "connected": False, "spent_usd": 0.0, "reason": refusal}))
            return
        pictures = self.live.provider in (*EARS, "gpt-live")
        self._voice_screen = pictures and command.fields.get("voice_screen") is True
        self._voice_screen_idle = pictures and command.fields.get("voice_screen_idle") is True
        # Only the voices under the same rule (EARS) are told of the question and given the answer tool.
        self._voice_answers = self.live.provider in ANSWERING_EARS and command.fields.get("voice_answers") is True
        self.live.answers = self._voice_answers
        self.live.set_sound(command.fields.get("voice_sound") is not False)
        # "My language" in Settings: each ear's speech recognition is told it, where its API takes a hint.
        self.live.language = picked_language(command.fields.get("language"))
        self.live.turn_on(unheard=command.fields.get("voice_unheard") is True)

    def _voice_hands(self) -> VoiceHands:
        """What cloud voice may do: the pause button's pause and resume, a stop, a follow-up to the running task."""

        def pause() -> bool:
            changed = self._arbiter.signal(voice_pause(), running=self._running())  # takes over the speaking hold
            if changed and self._authorize is not None:
                self._authorize.paused(by_your_input=False)
            return changed

        def resume() -> bool:
            if self._arbiter.holder == "user_input":
                # Your hands' pause, gone on by your spoken words (the user's decision, 2026-12-21): as strong as
                # Resume, with the touch that paused it forgiven and no grace after it (``resumed_by_voice``).
                changed = self._arbiter.signal(voice_resume_after_hands(), running=self._running())
                if changed and self._hands_off is not None:
                    self._hands_off.resumed_by_voice()
            else:
                changed = self._arbiter.signal(voice_resume(), running=self._running())
            if changed and self._authorize is not None:
                self._authorize.resumed()
            return changed

        async def steer(text: str) -> bool:
            # The same path as an instruction typed while the task runs: the app sends it on as a follow_up with
            # "steer", so its own state has it (one at a time, a question held back meanwhile, kept with the task).
            # Taken only once that follow_up came and the agent took it; meanwhile the speaking hold stays, so the
            # agent does not go on with the old plan. The app may not send it (another change is on its way, your
            # hands have the desk): after VOICE_STEER_WAIT_S it was not taken, and voice says so.
            if not self._running():
                return False
            waiting = (self._run.task, text.strip(), asyncio.get_running_loop().create_future())
            self._voice_steers.append(waiting)
            self._emit(Event("voice_steer", {"task": waiting[0], "text": text}))
            try:
                return await asyncio.wait_for(asyncio.shield(waiting[2]), VOICE_STEER_WAIT_S)
            except TimeoutError:
                return False
            finally:
                self._voice_steers.remove(waiting)

        def release_soft_hold() -> bool:
            if self._arbiter.holder != VOICE_SOFT:
                return False
            # Hands on the desk in Act mode: they hold it now. Not while a question is open (your hands answer it), and
            # not in Guide or Dry run, where your hands do the work.
            hands_on = self._hands_pause() and self._task_hands_off.user_active()
            if hands_on and self._arbiter.signal(user_input(YOU_MOVED_WHILE_VOICE)):
                if self._authorize is not None:
                    self._authorize.paused(by_your_input=True)
                return False
            return self._arbiter.let_go_of_speaking()

        def soft_hold() -> bool:
            # While voice may answer the question on screen, the run already waits at it and does nothing. Speaking then
            # takes no hold: a hold while a question is open voids its answer (Authorizer), so a spoken yes would never
            # run. A spoken pause, stop or change still does what it does; with the switch off, nothing changes.
            if self._open_question() is not None:
                return False
            # A sentence that starts while the last one still holds keeps that hold: it is this sentence's to let go.
            return self._arbiter.signal(voice_soft_hold(), running=self._running()) or self._arbiter.holder == VOICE_SOFT

        def status() -> str:
            if not self._running():
                return "no task is running"
            return "a task is paused" if self._arbiter.paused else "a task is running"

        async def answer(request_id: str, allow: bool) -> bool:
            # The same path as the card's buttons: the overlay gets the answer and sends it as its button would, with
            # the button's checks (the question's picture on screen, no new instruction on its way), or not at all.
            # Answered so only once that answer came for this question; after VOICE_ANSWER_WAIT_S it was not.
            if self._open_question() is None or self._asked is None or self._asked[1] != request_id:
                return False
            waiting = self._confirmations.pending(request_id)
            if waiting is None:
                return False
            self._emit(Event("voice_answer", {"task": self._run.task, "id": request_id, "allow": allow}))
            try:
                return await asyncio.wait_for(asyncio.shield(waiting), VOICE_ANSWER_WAIT_S) is allow
            except TimeoutError:
                return False

        def progress() -> str:
            # Step titles are written from the screen: they go only with the task's picture switch (voice_screen).
            if not self._voice_screen or self.live.provider not in EARS:
                return ""
            step = self._run.last_step if self._running() else None
            if step is None:
                return "no step yet" if self._running() else ""
            n, title = step
            return f"{n} step{'s' if n != 1 else ''} so far; the last one: {title}"

        return VoiceHands(
            running=self._running, status=status, pause=pause, resume=resume, stop=self._halt, steer=steer,
            last_request=lambda: self._last_request,
            soft_hold=soft_hold,
            release_soft_hold=release_soft_hold,
            # The screen goes only when the user turned it on with voice, for a task that runs and is not paused,
            # never while one app is shared (Private mode). Not while the task is paused either (the hold while the
            # user speaks is no pause: they may ask about it).
            may_show=self._may_show_task,
            paused=lambda: self._running() and self._arbiter.holder == VOICE,
            paused_by_other=lambda: (self._running() and self._arbiter.paused
                                     and self._arbiter.holder not in (*VOICE_HOLDS, "user_input")),
            paused_by_hands=lambda: self._running() and self._arbiter.paused and self._arbiter.holder == "user_input",
            # With no task: only with its own switch, and never in Private mode or while one app is shared.
            may_show_idle=self._may_show_idle,
            screen_enabled=self._screen_enabled,
            picture=self._voice_picture,
            progress=progress,
            question=self._open_question,
            answer=answer,
            asking=lambda: self._running() and self._confirmations.waiting,
            soft_held=lambda: self._running() and self._arbiter.holder == VOICE_SOFT,
            warm=self._warm_driver,
        )

    def _warm_driver(self) -> bool:
        """The user starts to speak: get the driver ready, with no task going and every app shared. A failure is left
        to the task, which connects at its own first call; it never ends the voice."""
        warm = getattr(self._agent, "warm_driver", None)
        if self._running() or self._arbiter.paused or not self._every_app_shown() or not callable(warm):
            return False
        try:
            return warm() is True
        except Exception as error:  # noqa: BLE001
            log.info("Getting the driver ready failed: %s", type(error).__name__)
            return False

    def _open_question(self) -> tuple[str, str] | None:
        """The question on screen now, as (id, words), for voice to answer: only with the user's switch for it, for the
        running task, while it is open, and never while one app is shared (Private mode). Its words are written from
        the screen, so they go to the model only with the task's picture switch (as its progress does)."""
        asked = self._asked
        if (not self._voice_answers or asked is None or not self._running() or self._run.task != asked[0]
                or self._confirmations.pending(asked[1]) is None or not self._every_app_shown()):
            return None
        return asked[1], asked[2] if self._voice_screen else ""

    def _every_app_shown(self) -> bool:
        return not self._private and not isinstance(self._scope, OneApp)

    def _screen_enabled(self) -> bool:
        """A preview may negotiate video only for a current, explicitly shared voice session."""
        return (self.live is not None and self.live.on and self._every_app_shown()
                and (self._voice_screen or self._voice_screen_idle))

    def _may_show_task(self) -> bool:
        return (self._voice_screen and self._running() and self._arbiter.holder in (None, VOICE_SOFT)
                and self._screen_enabled())

    def _may_show_idle(self) -> bool:
        return self._voice_screen_idle and not self._running() and self._screen_enabled()

    async def _voice_picture(self) -> bytes | None:
        """The picture for a sentence (``voice_screen``): while a task runs, the newest one its model was given (of the
        window it may see; no new capture); while none runs, one read of the screen through the driver. None when
        neither may go now or there is none."""
        if self._may_show_task():
            pictures = getattr(self._agent, "pictures", None)
            return pictures.take() if pictures is not None else None
        if not self._may_show_idle():
            return None
        desktop = getattr(self._driving, "desktop", None)
        if desktop is None:
            return None
        # A read not back in time is left to finish, never cancelled: a call cancelled here would leave the driver's
        # worker running it (real_desktop.reset), in the way of a task that starts next.
        reading = asyncio.ensure_future(desktop.call(voice_screen.IDLE_TITLE, voice_screen.IDLE_CODE))
        done, _ = await asyncio.wait({reading}, timeout=voice_screen.IDLE_TIMEOUT_S)
        if not done:
            reading.add_done_callback(lambda task: task.cancelled() or task.exception())
            log.info("No picture for cloud voice: the screen read was not back in time")
            return None
        if reading.exception() is not None:
            log.info("No picture for cloud voice: %s", type(reading.exception()).__name__)
            return None
        result = reading.result()
        # A task may have started, or Private mode been chosen, while the screen was read: then it does not go.
        return voice_screen.picture_of_result(result) if self._may_show_idle() else None

    async def _set_mode(self, command: Command) -> None:
        self._clear_instant_cache()
        self._take_mode(command)

    async def _keys_ready(self, command: Command) -> None:
        if self._running() and self._run.task == command.task:
            self._run.keys.ready()

    async def _pointer_ready(self, command: Command) -> None:
        if self._running() and self._run.task == command.task:
            self._run.bar.ready()

    async def _hands_ready(self, command: Command) -> None:
        if self._running() and self._run.task == command.task:
            self._run.hands.ready(command.agreement, command.ok)

    def _note_own_input(self, run: Run, kind: str, data: dict) -> None:
        """The agent's own clicks and keys are not yours: they must not pause it."""
        if self._hands_off is None:
            return
        if kind == "tool_call" and run.sends_input(data):
            self._hands_off.acting()
            if self._pointer_watch is not None and run.may_drag(data):
                self._pointer_watch.may_drag()
        elif kind in CALL_ENDED:
            self._hands_off.acted()

    async def _watch(self, run: Run) -> None:
        """Pause the moment you use the mouse or keyboard, not only just before a step."""
        while not run.ended:
            await asyncio.sleep(self._watch_every)
            self._hands_off.observe()  # busy or not: input that follows on from a start is traced through
            if self._hands_count(run) and self._hands_off.user_active():
                self._pause_for_hands()

    async def _watch_pointer(self, run: Run) -> None:
        """Pause when you keep moving the mouse, or (where your devices can be told from the agent's) press a key or
        button, also in the middle of one of the agent's own steps, where the time of the last input cannot tell you
        from the agent."""
        while not run.ended:
            await asyncio.sleep(POINTER_EVERY)
            if not self._hands_count(run):
                self._pointer_watch.look_away()
            elif self._pointer_watch.waving() or self._pointer_watch.pressed():
                self._pause_for_hands()

    def _hands_count(self, run: Run) -> bool:
        # Input while voice holds the task (the user speaking, or a spoken pause) turns that hold into your hands'
        # pause. Only a sentence begun after it (a spoken "继续" quoting the whole sentence) lets it go.
        free = (self._arbiter.free or self._arbiter.holder in VOICE_HOLDS) and not self._confirmations.waiting and not run.ended
        return free and self._hands_pause()

    def _pause_for_hands(self) -> None:
        why = YOU_MOVED_WHILE_VOICE if self._arbiter.holder in VOICE_HOLDS else YOU_MOVED
        if self._arbiter.signal(user_input(why)) and self._authorize is not None:
            self._authorize.paused(by_your_input=True)

    def _hands_pause(self) -> bool:
        """Whether your mouse and keyboard pause the task now: always in Act; in Background only while a step that
        took them over runs (your decision, 2026-12-21); never in Guide or Dry run, where your hands do the work."""
        if self._mode != "act" or self._task_hands_off is None:
            return False
        return not self._background or (self._authorize is not None and self._authorize.taking_over_now)

    def _running(self) -> bool:
        return self._run is not None and not self._run.ended

    async def _begin(self, task: str, request: str, agent: AgentPort, *, pictures: bool = False,
                     save: TextEditSave | None = None) -> None:
        """``pictures``: the overlay that sent the task shows a question's picture (it said so in ``ui``)."""
        await self._make_way()
        asked_for, self._asked_for, self._last_request = ("" if isinstance(agent, Driver) else self._asked_for), "", ""
        if self.live is not None:
            self.live.forget()  # a reply to words said before this task never acts on it, also if the last one never ran
        if self._nobody_sees_it:
            return  # nobody would see the run: it does not begin
        if self._brain_stopped and not isinstance(agent, Driver):
            self._emit(Event("failed", {"task": task, "reason": BRAIN_PRIVATE, "detail": "nothing changed"}))
            return
        self._driver = agent if isinstance(agent, Driver) else None
        self._instant_agent = agent if isinstance(agent, InstantAgent) else None
        run = Run(task, self._emit, self._keys_timeout, screen=self._screen, hands_timeout=self._hands_timeout,
                  desktop=self._desktop_bounds)
        self._task_hands_off = self._hands_off
        self._arbiter.begin(run.say, on_resume=self._resumed, steer=getattr(agent, "steer", None),
                            on_change=getattr(agent, "hold_changed", lambda event, by: None))
        authorize = Authorizer(
            run,
            Gate(self._mode, self._scope, self._confirm, self._confirm_all),
            self._confirmations,
            self._arbiter,
            on_refused=_shown_when_refused(self._mode, run),
            on_allowed=run.pointed if self._mode == "guide" else lambda title, code: None,
            hands_off=self._task_hands_off,
            # Background mode: your mouse and keyboard pause only a step that takes them over (asked first).
            hands_only_taking_over=self._background,
            app_input_takes_over=APP_INPUT_TAKES_OVER,
            foreground=self._foreground,
            bar_in_front=self._bar_in_front,
            pictures=pictures,
            # Guiding or a dry run acts on no app; Background mode acts on it where it is;
            # Instant acts only on the already-bound window and never raises the old browser back over a switch.
            show=self._show if self._mode == "act" and not self._background and not isinstance(agent, InstantAgent) else None,
            acts_on_apps=self._mode == "act",
            bar=self._bar,
            runs_commands=self._runs_commands,
        )
        if self._task_hands_off is not None:
            self._task_hands_off.started()
        self._run = run
        run.asked_for = asked_for
        self._asked_for = asked_for  # the user's own words: what is said about this task is in their language
        self._authorize = authorize
        authorize.asked_for = asked_for  # the words alone: the request below may gain a preamble and hints
        said_before = self.live.held_at_start(asked_for) if self.live is not None else None  # as said, no preamble
        if said_before == "stop":  # the user cancelled it before it began: it ends as it begins
            await self._end_at_start()
            return
        if self._mode == "act" and asked_for:
            authorize.app_request = asked_for
            authorize.outcome = self._outcome(asked_for)
            if authorize.outcome:
                outcome = authorize.outcome
                request = outcome.calculation_hint() + request
                if outcome.shared_app and (outcome.sum_display or len(outcome.edits) > 1):
                    request = ("For run_plan use the shared app name as the app argument: "
                               f'{json.dumps(outcome.shared_app)}, never an instance ID from the tree.\n' + request)
                if outcome.shared_app and len(outcome.edits) > 1:
                    request = ("For requested edits, read the tree and use each text field's own ID, not "
                               "the caption beside it. If available, use one run_plan with a type step "
                               "per field. Check each value before any requested save.\n" + request)
        authorize.save = save
        if save is not None:
            request = save.guidance + "\n\n" + request
        run.say("thinking")
        if self._task_model is not None and self._driver is None and not isinstance(agent, InstantAgent):
            model, brain = self._task_model
            run.say("task_model", model=model, brain=brain)  # the panel's label: which model this run asks
        if self._app_is_gone:
            return  # saying so found the app gone: no worker, no model call
        self._hold_at_start(said_before)  # after "thinking", so the panel shows the pause (review), before the first step
        self._worker = asyncio.create_task(self._drive(agent, run, request, self._conversations[task], authorize))

    def _hold_at_start(self, said_before: str | None) -> None:
        """The user said 停 to the task before it began: it begins held ("继续" lets it go). Or they are speaking now."""
        match said_before:
            case "pause":
                self._voice_hands().pause()
            case "speaking":
                self._voice_hands().soft_hold()

    def _resumed(self) -> None:
        if self._hands_off is not None:
            self._hands_off.started()

    async def _make_way(self) -> None:
        """``_halt`` for the task that begins. A run that ended by itself has told voice so: what is queued waits behind
        the new task."""
        if self._worker is not None and self._worker.done():
            self._worker = None
        await self._halt()

    async def _halt(self) -> None:
        """End the current run, if any, and wait until its agent has let go.

        The agent is cancelled even when saying "stopped" fails: once the app is gone every event fails, and a run
        left going would carry on to its next model call and its next input with nobody watching."""
        await self._end_run(Run.stopped)

    async def _end_at_start(self) -> None:
        await self._halt()
        self.live.forget()
        self.live.task_ended(False)

    async def _end_run(self, say_ended: Callable[[Run], None]) -> None:
        worker, self._worker = self._worker, None
        try:
            if self._run is not None:
                self._arbiter.signal(stop())
                say_ended(self._run)
        finally:
            if worker is not None:
                let_go = self._on_run_ending()
                worker.add_done_callback(lambda _: let_go())
                worker.cancel()
                await asyncio.gather(worker, return_exceptions=True)
                if self.live is not None:  # also when the worker was cancelled before it began: nothing queued starts
                    self.live.task_ended(False)

    def _halted_early(self, run: Run) -> bool:
        """Whether a stop halted ``run`` as it was read (``arrived``) and has not had its turn: that turn says how the run
        ended. An agent whose call was cut may end by itself before it, which is neither done nor failed."""
        return self._run is run and self._arbiter.stopped and not run.ended

    async def _drive(
        self, agent: AgentPort, run: Run, query: str, conversation_id: str, authorize: Authorizer
    ) -> None:
        worker = asyncio.current_task()

        def heard(kind: str, data: dict) -> None:
            self._note_own_input(run, kind, data)
            was_live = not run.ended
            run.heard(kind, data)
            if kind in CALL_ENDED:
                authorize.step_ended(kind, data)
            if was_live and run.ended:
                worker.cancel()

        watchers = []
        if self._task_hands_off and self._mode == "act":
            watchers.append(asyncio.create_task(self._watch(run)))
            if self._pointer_watch is not None:
                watchers.append(asyncio.create_task(self._watch_pointer(run)))
        stopped = finished = False
        result = ""  # of a task that ended by itself, for the voice to say
        try:
            summary = await agent.run(query, conversation_id, heard, authorize)
        except asyncio.CancelledError:
            stopped = True
            raise
        except Exception as error:  # noqa: BLE001 - any agent failure is reported, not raised
            log.error("Agent failed: %s", type(error).__name__)
            stopped = self._halted_early(run)
            if not stopped:
                run.failed(error)
        else:
            if stopped := self._halted_early(run):
                return
            ended_before = run.ended  # a failure the mapper already reported (a tool error): no answer, not finished
            if not run.ended and self._mode == "act" and authorize.app_blocker:
                run.incomplete(authorize.app_blocker)
                return
            if authorize.save and (reason := authorize.save.failure()):
                run.incomplete(reason)
                return
            if not run.ended and authorize.outcome and (reason := authorize.outcome.failure()):
                run.incomplete(reason)
                return
            run.done(summary)
            if not stopped and not ended_before and run.ended and self._run is run:
                self._last_request = run.asked_for  # ended by itself, with its answer
                finished, result = True, summary
        finally:
            authorize.ended(stopped)
            for watcher in watchers:
                watcher.cancel()
            if self._pointer_watch is not None:
                self._pointer_watch.look_away()
            if self.live is not None:
                self.live.forget()  # what was said about this task is not told to a connection for the next
                self.live.hold_next(self._arbiter.holder in (VOICE, "pause_button"))  # paused, and ended all the same
                self.live.task_ended(finished)  # a request said while it ran starts now, or goes
                self.live.say(SAY_RESULT, result, run.asked_for)
