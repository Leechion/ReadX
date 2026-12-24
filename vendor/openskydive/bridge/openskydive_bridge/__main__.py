"""Entry point: wires stdin and stdout to a session. No behaviour lives here."""

import argparse
import asyncio
import os
import sys
from typing import Mapping

from . import instant
from .agent_choice import BRAIN_VARIABLE
from .agent_port import AgentPort
from .area_stream import own_app_pid
from .desk_input import desk_pointer, own_devices
from .driver import Desktop, Driving
from .fake_agent import DEMO_SCRIPT, DemoDesktop, FakeAgent
from .foreground import app_shower, bar_in_front_reader, desktop_foreground
from .hands_off import HandsOff, desktop_idle
from .locate_model import preload_asked
from .pointer import desktop_bounds, screen_size
from .protocol import Event, StepAnswer, encode_event, encode_reply
from .redact import Redactor, scrub_stderr
from .runs_commands import command_apps_reader
from .scope import EveryApp, OneApp, Scope
from .server import CLOSE_SECONDS, LET_GO_SECONDS, NOT_LET_GO, end_within, let_go_within, serve
from .session import Session
from .stdio import claim_stdout, stdin_reader

PAUSE_VARIABLE = "OPENSKYDIVE_PAUSE_ON_INPUT"
BAR_VARIABLE = "OPENSKYDIVE_BAR"  # set by the app, whose bar is over the screen and answers ``pointer``


def _arguments(argv):
    parser = argparse.ArgumentParser(prog="openskydive-bridge", description=__doc__)
    parser.add_argument("--fake", action="store_true", help="Play a demo script instead of using a model.")
    parser.add_argument("--step-delay", type=float, default=1.0, help="Seconds each demo step takes.")
    parser.add_argument("--no-confirm", action="store_true", help="Never ask before risky steps.")
    parser.add_argument("--confirm-all", action="store_true", help="Ask before every step that clicks or types.")
    parser.add_argument("--private-app", metavar="APP", help="Private mode: see and use only this app.")
    return parser.parse_args(argv)


def _scope(args) -> Scope:
    """Private mode with no app picked shares nothing: an empty name matches no app."""
    return EveryApp() if args.private_app is None else OneApp(args.private_app)


class Refused:
    """The agent when OPENSKYDIVE_AGENT names none: each task fails at once with why, which the app shows as the
    task's reason. Stopping the bridge instead left the app only "The agent stopped unexpectedly"."""

    def __init__(self, reason: str):
        self.reason = reason

    async def run(self, query, conversation_id, emit, authorize):
        from .openjiuwen_shapes import AgentFailed

        raise AgentFailed(self.reason)

    async def close(self) -> None:
        return None


def _one_session(args):
    """The Gemini Live session the voice and the brain share, with OPENSKYDIVE_BRAIN=gemini-live and a key; else None."""
    from . import live_brain, live_gemini
    from .agent_choice import chosen

    env = _agent_env(args)
    try:
        shared = not args.fake and chosen(env) and live_brain.chosen(env) == live_brain.GEMINI_LIVE
    except ValueError:  # a misspelt choice: each task says so
        return None
    if not shared or not live_gemini.available(env):
        return None
    from .one_session import OneSession

    return OneSession(env)


def _agent(args, session):
    if args.fake:
        return FakeAgent(DEMO_SCRIPT, step_delay=args.step_delay)
    from .jiuwen_agent import JiuwenAgent, chosen

    try:
        jiuwen = chosen(os.environ)
    except ValueError as error:
        # A misspelt choice runs no agent, and says so on every task: it does not run the other agent without a word.
        print(f"openSkydive bridge: {error}", file=sys.stderr, flush=True)
        return Refused(str(error))
    if jiuwen:
        return JiuwenAgent(_agent_env(args), session.brain if session else None)
    from .real_agent import RealAgent

    return RealAgent(os.environ)


def _agent_env(args):
    """The agent's environment. Private mode never runs a realtime brain, whatever the environment says: the app
    leaves it out there, and the bridge drops it here as well, so the configured model runs."""
    if args.private_app is None or BRAIN_VARIABLE not in os.environ:
        return os.environ
    return {name: value for name, value in os.environ.items() if name != BRAIN_VARIABLE}


def _task_model(args, env) -> "tuple[str, bool] | None":
    """The model each task asks, for the panel's label: the live brain's, or the configured provider/model. None for the
    demo, which asks no model, and for an agent choice that runs none."""
    if args.fake:
        return None
    from . import agent_choice, live_brain, model_config

    try:
        if agent_choice.chosen(env) and (brain_model := live_brain.model_name(env)) is not None:
            return brain_model, True
    except ValueError:
        return None
    provider = (env.get(model_config.PROVIDER_VARIABLE) or "").strip() or model_config.DEFAULT_PROVIDER
    model = (env.get(model_config.MODEL_VARIABLE) or "").strip() or model_config.DEFAULT_MODEL
    return f"{provider}/{model}", False


def _desktop(args) -> Desktop:
    if args.fake:
        return DemoDesktop(step_delay=args.step_delay)
    from .real_desktop import ComputerUseDesktop

    return ComputerUseDesktop()


def _voices(session):
    """The voices whose keys are here, each built when a connection opens."""
    from . import live_gemini, live_openai_realtime, live_qwen, realtime_backend

    providers = {}
    if live_gemini.available(os.environ):
        providers["gemini"] = session.voice if session else lambda: live_gemini.GeminiLive(os.environ)
    if os.environ.get("DASHSCOPE_API_KEY"):
        try:
            live_qwen.endpoint(os.environ)
        except ValueError:
            pass
        else:
            providers["qwen"] = lambda: realtime_backend.create_backend(os.environ, provider="qwen")
    if live_openai_realtime.available(os.environ):
        providers["openai"] = lambda: realtime_backend.create_backend(os.environ, provider="openai")
    if os.environ.get("OPENROUTER_API_KEY", "").strip():
        providers["openrouter"] = lambda: realtime_backend.create_backend(os.environ, provider="openrouter")
    if os.environ.get("OPENSKYDIVE_LIVE_BACKEND") == "asr-chat":
        from . import live_asr_chat  # needs httpx, which the other voices do without

        if live_asr_chat.available(os.environ):
            providers["asr-chat"] = lambda: realtime_backend.create_backend(os.environ, provider="asr-chat")
    return providers


def _live_voice(args, session):
    """Cloud voice, built when the user turns it on: None without a configured provider (the switch then says so), and the
    demo never has it. The key stays in the environment; only the backend reads it, per connection."""
    from . import realtime_backend

    if args.fake:
        return None
    providers = _voices(session)
    openai = bool(os.environ.get("OPENAI_API_KEY", "").strip())
    if not providers and not openai:
        return None
    from pathlib import Path

    from .app_link import mcp_file
    from .live_voice import Ledger, LiveVoice
    from .local_words import default_spotter
    from . import speech_detect
    from .run_log import RunLog, folder

    def build(hands, emit):
        log: list[RunLog] = []

        def mark(event, **fields):  # no run log file until cloud voice does something: off is inert
            if not log:
                log.append(RunLog.start(folder(os.environ)))
            log[0].mark(event, **fields)

        ledger = Ledger(mcp_file(os.environ, sys.platform, Path.home()).parent / "live-voice-spend.jsonl")
        live = LiveVoice(lambda: providers["gemini"](), hands, emit, mark, ledger=ledger,
                         spotter=default_spotter, detector_factory=lambda: speech_detect.default_detector(),
                         require_local=True)
        live.providers = providers.copy()
        live.keep_open = frozenset({"qwen", "gemini", "openai", "openrouter"})  # while voice is on, the connection stays open, idle or not
        if openai:
            # Negotiate a video track only if at least one picture permission was granted for this session.
            live.providers["gpt-live"] = lambda: realtime_backend.create_backend(
                os.environ, provider="gpt-live", video=hands.screen_enabled())
        return live

    return build


def _warm(agent: AgentPort, env: Mapping[str, str]) -> None:
    """Build the agent before the first command, unless that would also load the local model (gigabytes of memory)."""
    warm = getattr(agent, "warm", None)
    if warm is not None and not preload_asked(env):
        warm()


def _hands_off(args) -> HandsOff | None:
    """Pause when you use the mouse or keyboard; on unless the app says otherwise, off for the demo."""
    if args.fake or os.environ.get(PAUSE_VARIABLE, "1").strip() == "0":
        return None
    return HandsOff(desktop_idle(), pointer=desk_pointer(), own=own_devices())


def _run_log_folder():
    from .run_log import folder

    return folder(os.environ)


def _show(args):
    """Bring the app a task acts on forward, so you see the agent work; never in the demo. Each task's mode decides
    whether it is used: Act shows the app, the overlay's Background mode leaves it where it is (``Session``)."""
    if args.fake:
        return None
    return app_shower()


async def _run(args, redactor: Redactor) -> None:
    events = claim_stdout()

    def write(event: Event) -> None:
        print(encode_event(event, redactor.scrub), file=events, flush=True)

    def answer(step: StepAnswer) -> None:
        print(encode_reply(step, redactor.scrub), file=events, flush=True)

    one_session = _one_session(args)
    agent = _agent(args, one_session)
    desktop = _desktop(args)
    live_voice = _live_voice(args, one_session)
    foreground = None if args.fake else desktop_foreground()
    session = Session(
        agent,
        write,
        confirm=not args.no_confirm,
        confirm_all=args.confirm_all,
        hands_off=_hands_off(args),
        screen=screen_size(),
        desktop_bounds=desktop_bounds,
        driving=Driving(desktop, answer),
        scope=_scope(args),
        foreground=foreground,
        runs_commands=None if args.fake else command_apps_reader(),
        bar_in_front=None if args.fake else bar_in_front_reader(own_app_pid),
        show=_show(args),
        on_app_gone=lambda: end_within(CLOSE_SECONDS),
        on_run_ending=lambda: let_go_within(LET_GO_SECONDS, lambda: write(Event("helper_ended", {"reason": NOT_LET_GO}))),
        live_voice=live_voice,
        task_model=_task_model(args, _agent_env(args)),
        bar=os.environ.get(BAR_VARIABLE) == "1",
        instant=not args.fake and not isinstance(agent, Refused) and instant.enabled(os.environ),
        instant_target=None if args.fake else instant.desktop_target_reader(foreground=foreground),
        run_log_folder=None if args.fake else _run_log_folder(),
    )
    if live_voice is not None:
        # A new bridge starts with cloud voice off: the overlay's switch shows what this one says, not the last one.
        write(Event("live_voice", {"on": False, "connected": False, "spent_usd": 0.0, "reason": ""}))
    _warm(agent, os.environ)

    def input_ended() -> None:
        session.input_ended()
        end_within(CLOSE_SECONDS)

    try:
        await serve(stdin_reader(input_ended), session, on_input_end=input_ended)
    finally:
        await agent.close()
        await desktop.close()


def main(argv=None) -> int:
    redactor = Redactor.from_env(os.environ)
    scrub_stderr(redactor)
    asyncio.run(_run(_arguments(argv), redactor))
    return 0


if __name__ == "__main__":
    sys.exit(main())
