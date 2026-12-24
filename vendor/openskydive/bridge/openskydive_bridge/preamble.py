"""What the model is told about a mode in which it must not act."""

import re
import sys

from .code_check import ALLOWED_MODULES
from .driver_options import background_input
from .id_ledger import WINDOW_FOR_KEYS
from .protocol import MODES
from .request_language import LATIN, language_of
from .restart import PROMPT as RESTART_PROMPT

_GUIDE = (
    "You are guiding the user, so you must not act. Look at the screen first. Then perform each step "
    "the user needs as a computer_use call with a short imperative title naming where to click, "
    'such as "Click Export, top right". Those calls will not run; they will be shown to the user one by one. '
    "In the code, not the title, name the spot to click as computer.point((x, y)) with the numbers written "
    "out, in pixels of your latest desktop screenshot, so it can be circled on screen. "
    "If you preview a spot, title that call as the step the user should take. "
    "After each one, continue to the next step. Finish with a one-line summary."
)
_DRY = (
    "This is a dry run. Look at the screen first. Calls that click or type will not run; "
    "they are recorded as the plan. Plan the whole task, one computer_use call per step with a short "
    "imperative title, and after each one continue to the next step. "
    + ("Explain what you would do, listing every planned action in your final answer. "
       "Do not stop after the first step or ask to continue." if sys.platform == "darwin" else
       "Finish with a one-line summary of what you would do.")
)
# The gate reads step titles to decide when to ask the user, so ask for titles it can read.
_TITLES = (
    "Give each computer_use call a short imperative title that says what it does. "
    "If a step sends, deletes, removes, empties, pays, buys, purchases, submits, posts, publishes "
    "or transfers something, or types a password or passcode, start its title with that English word, "
    "even when the rest of the title is in another language, "
    'such as "Send the reply to Mara" or "Delete the old drafts". '
)
_BACKGROUND = (
    "Windows background input is on. Use only App and Element for input to the selected window. "
    "Keep allow_foreground=False on reads. If the control cannot be operated in the background, "
    "stop and tell the user which step needs their help."
)
_BATCH = (
    "When run_plan is available, put all predictable button clicks in the same window in one run_plan. "
    "Give each tree click both element and label from the latest tree, plus title and expect. "
    "After a pause, use the refreshed tree to plan only the remaining steps. "
    "Set done and summary only when the final tree_text check proves the result. "
)
_WINDOWS_BATCH = _BATCH + (
    "Include predictable type and key steps for the same target in that plan. "
    "Stop the plan at a focus change, dialog or page load. "
)
_VERIFY = (
    "Read the full tree before input. Use element IDs from that read, never line numbers. "
    "If lookup fails, refresh the tree and retry by current ID. Never repeat uncertain input blindly. "
    f"{_BATCH}"
    "Read each requested value back with app.read(view='tree', full=True) before claiming success. "
    "Check every goal, including both calculator expression and result. If not verified, say what remains. "
    "For checkboxes isolate the control before the next |. [ ] means off and [x] means on. "
    "On macOS only when a checkbox needs changing, use app.element(id).perform_action('AXPress') "
    "once, then read again. Do not save or submit merely because you edited text. "
)
_INPUT = (
    # The gate asks before any step that takes over the mouse and keyboard (gate.takes_over_input).
    "Use App and Element calls, such as app.element(...).click() or app.type_text(...), wherever they work: "
    "they act on one app in the background. Input through computer itself, such as computer.click or "
    "computer.type_text, takes over the user's mouse and keyboard, so the user is asked first. "
    # Keys through computer go to the app in front (Authorizer): they run only where a global click aimed them.
    "computer.type_text, press_key and paste type into the app in front, so they run only after a "
    "computer.click or computer.drag has put it there."
)
# The agent's own instructions are in English; this keeps a non-English request answered in its language.
# It comes last, right before the request: placed first, with the restart paragraph after it, an English
# request got French or Spanish titles in about a third of model calls (offline, 12-16: 6 of 20; 0 of 20
# with it last, and a Chinese request still titled in Chinese 10 of 10).
_LANGUAGE = (
    " Write every title and reply in the same language as the request below, "
    "even where your other instructions use another language."
)
# Both agents keep one driver connection, which loses an app that quit or restarted (restart.py).
_RESTART = " " + RESTART_PROMPT
# The driver's own guide says to import SDK types from computer_use, which code_check.py refuses, and names
# computer.list_windows as macOS-only for Windows alone (error retries 12-23).
_CODE = (
    " Import nothing from computer_use: computer, ClickOption and ComputerUseError are already there. Code may import "
    f"only {', '.join(ALLOWED_MODULES)}; put import time before time.sleep."
)
_NO_LIST_WINDOWS = " computer.list_windows does not work on this system: use computer.list_apps()."
_PREAMBLES = {"act": _TITLES + _INPUT + _RESTART + _LANGUAGE, "dry": _DRY + _RESTART + _LANGUAGE,
              "guide": _GUIDE + _RESTART + _LANGUAGE}
assert set(_PREAMBLES) == set(MODES)


# The same rule with what the request's script says: told only "the same language as the request", qwen4-35b-a3b
# wrote the titles and answer of an English request in Chinese, in Act and Background alike (Windows report 12-22,
# finding 3). request_language.py reads the script alone: Chinese, Japanese or Korean are named; a request in the
# Latin alphabet is said not to be in any of them, and keeps its own language, whichever that is (GPU box 12-22,
# qwen4-35b-a3b: an English request's first title in Chinese 6 of 10 as before, 0 of 10 so; Spanish or German typed
# without accents then got English titles 2 to 4 of 10).
_NAMED_LANGUAGE = (
    " The request below is written in {language}: write every title and reply in {language}, "
    "even where your other instructions use another language."
)
_LATIN_SCRIPT = " The request below is not written in Chinese, Japanese or Korean." + _LANGUAGE
# The rule with the language the person picked as "My language" in Settings: theirs, whatever the request is written in.
_USER_LANGUAGE = (
    " The user's language is {language}: write every title and reply in {language}, "
    "even where the request or your other instructions use another language."
)
_ANY_NAME = r"([^:\n]{1,40})"
# Any of the language rules, and the language it names (``request_in``, ``language_named``).
_EITHER_RULE = re.compile("|".join([
    re.escape(_LATIN_SCRIPT),
    re.escape(_LANGUAGE),
    re.escape(_NAMED_LANGUAGE).replace(re.escape("{language}"), _ANY_NAME, 1).replace(re.escape("{language}"), r"[^:\n]{1,40}"),
    re.escape(_USER_LANGUAGE).replace(re.escape("{language}"), _ANY_NAME, 1).replace(re.escape("{language}"), r"[^:\n]{1,40}"),
]))


def mode_preamble(mode: str, language: str | None = None, *, user_language: str | None = None) -> str:
    """The instruction that goes before a request in this mode. ``user_language``, the one the person picked in
    Settings, is named as theirs; else ``language``, the request's when known, is named as the request's."""
    if mode not in _PREAMBLES:
        raise ValueError(f"Unknown mode: {mode}")
    if mode == "act" and background_input():
        text = _TITLES + _WINDOWS_BATCH + _BACKGROUND + _RESTART + _LANGUAGE
    elif mode == "act" and sys.platform == "win32":
        text = _TITLES + _WINDOWS_BATCH + _INPUT + _RESTART + _LANGUAGE
    elif mode == "act" and sys.platform == "darwin":
        text = _TITLES + _VERIFY + _INPUT + _RESTART + _LANGUAGE
    else:
        text = _PREAMBLES[mode]
    code = _CODE if sys.platform == "darwin" else _CODE + _NO_LIST_WINDOWS
    if sys.platform == "win32":
        code += f" {WINDOW_FOR_KEYS}"
    text = text.removesuffix(_LANGUAGE) + code + _LANGUAGE
    if user_language is not None:
        return text.removesuffix(_LANGUAGE) + _USER_LANGUAGE.format(language=user_language)
    if language is None:
        return text
    named = _LATIN_SCRIPT if language == LATIN else _NAMED_LANGUAGE.format(language=language)
    return text.removesuffix(_LANGUAGE) + named


def with_preamble(mode: str, text: str, request: str | None = None, *, language: str | None = None) -> str:
    """The request as the model should receive it in this mode. ``language``: the one the person picked as "My
    language" in Settings (``languages.Language.name``), named as theirs. On Automatic (None), the request's language
    is read from ``request``, its own words, when ``text`` holds more (the app's notes)."""
    if language is not None:
        return f"{mode_preamble(mode, user_language=language)}\n\n{text}"
    return f"{mode_preamble(mode, language_of(text if request is None else request))}\n\n{text}"


def split_request(mode: str, text: str) -> tuple[str, str | None, str] | None:
    """(what comes before this mode's preamble in ``text``, the language its rule names if any, the request after it),
    whichever language rule it ends with; None when the preamble is not there."""
    head = mode_preamble(mode).removesuffix(_LANGUAGE)
    at = text.find(head)
    rule = _EITHER_RULE.match(text, at + len(head)) if at >= 0 else None
    if rule is None or not text.startswith("\n\n", rule.end()):
        return None
    return text[:at], next((name for name in rule.groups() if name is not None), None), text[rule.end() + 2:]


def request_in(mode: str, text: str) -> str | None:
    """The request after this mode's preamble in ``text``, whichever language its rule names; else None."""
    parts = split_request(mode, text)
    return None if parts is None else parts[2]


def language_named(mode: str, text: str) -> str | None:
    """The language this mode's preamble in ``text`` names, if it names one."""
    parts = split_request(mode, text)
    return None if parts is None else parts[1]
