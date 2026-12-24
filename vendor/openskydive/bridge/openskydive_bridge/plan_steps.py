"""The steps of ``run_plan``: what the model may write, how each is checked against the app's tree, and its code.

A plan is a few steps in one app, each with a check that runs without the model. Every step
becomes a short piece of computer-use SDK code that reaches the app only through
``computer.app(<the app>)`` and its elements: the driver's object input, which works with the
app in the background and never moves the user's pointer or takes the foreground. Nothing here
writes ``computer.click`` or other desktop-wide input. The code is what the bridge's gate is
asked about and what the driver runs, so a step is checked exactly as a ``computer_use`` call is.

The element rules come from PR #6's planner (the label beside each number, the check a toggle
needs, password fields); the label comparison is its ``labels_match`` with the states and roles
the tree writes beside a name.
"""

import json
import os
import math
import re
from dataclasses import dataclass

from .app_selector import DESCRIPTION as APP_DESCRIPTION
from .app_selector import MAX_CANDIDATES, Selector, candidates, selector
from .tree_lines import elements_on

TOOL = "run_plan"
KINDS = ("click", "double_click", "type", "key", "scroll", "wait")
EXPECT_KINDS = ("tree_text", "screen_change", "region_change", "none")
DIRECTIONS = ("up", "down", "left", "right")
MAX_STEPS = 12
MAX_WAIT = 10.0
# The most characters one type step may type. A step that sends input is cut at code_loop.INPUT_CALL_LIMIT (15 s), and
# a cut step has typed only part of its text; 200 characters leave 75 ms a character. Not measured on a desktop: the
# driver's typing speed per system is not known here (review of #159, N2).
MAX_TYPE_CHARS = 200


def type_length(text: str) -> int:
    """How long a type step's text is against MAX_TYPE_CHARS: in UTF-16 units, so an emoji or another character outside
    the Basic Multilingual Plane counts as two, as a driver that sends one key event per UTF-16 unit types it."""
    return len(text.encode("utf-16-le", "surrogatepass")) // 2


def has_lone_surrogate(text: str) -> bool:
    """Whether the text holds half of a UTF-16 pair on its own (JSON "\\ud800"): no character, nothing to type."""
    return any(0xD800 <= ord(c) <= 0xDFFF for c in text)


LONE_SURROGATE = "type text holds a lone UTF-16 surrogate (half of an emoji's pair), which is no character"


def too_long(number: int, text: str) -> str:
    return (f"step {number} types {type_length(text)} characters, more than one step may type ({MAX_TYPE_CHARS}): "
            "split it into several type steps, in order")
MAX_PAGES = 10.0

STEP_SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "required": ["kind", "title", "expect"],
    "properties": {
        "kind": {"type": "string", "enum": list(KINDS)},
        "title": {"type": "string", "description": "A few words for the user, e.g. 'Press 7'."},
        "element": {"type": "integer", "description": "Element number from the app's tree, with `label`."},
        "label": {"type": "string", "description": "The words after that number in the tree."},
        "at": {
            "type": "array", "items": {"type": "number"}, "minItems": 2, "maxItems": 2,
            "description": "Instead of `element`: a point in the app's latest screenshot, in its pixels.",
        },
        "text": {"type": "string", "description": f"type: one line of text, at most {MAX_TYPE_CHARS} characters (more "
                                                   "in several type steps). key: a key or chord such as 'cmd+a'."},
        "direction": {"type": "string", "enum": list(DIRECTIONS)},
        "pages": {"type": "number", "description": f"scroll: pages, at most {MAX_PAGES:g}; default 1."},
        "seconds": {"type": "number", "description": f"wait: seconds, at most {MAX_WAIT:g}."},
        "risky": {"type": "boolean", "description": "True if it sends, submits, deletes, pays or is hard to undo."},
        "expect": {
            "type": "object",
            "additionalProperties": False,
            "required": ["kind"],
            "properties": {
                "kind": {"type": "string", "enum": list(EXPECT_KINDS)},
                "text": {"type": "string", "description": "tree_text: exact text the tree will then contain."},
            },
        },
    },
}

TOOL_SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "required": ["app", "steps"],
    "properties": {
        "app": {"type": "string", "description": APP_DESCRIPTION},
        "steps": {"type": "array", "items": STEP_SCHEMA, "minItems": 1, "maxItems": MAX_STEPS},
        "done": {"type": "boolean", "description": "True if the last step's tree_text check proves the task done."},
        "summary": {"type": "string", "description": "With done: one sentence for the user."},
    },
}

TOOL_DESCRIPTION = (
    "Use this instead of a computer_use code block whenever you can already write two or more steps in one "
    "app (keys of a keypad, fields of a form, a row of checkboxes), from its tree or its latest screenshot "
    "(`at` points). Carries them out in order, each checked right after it (on the app's tree, or the pixels "
    "around an `at` point); no model turn in between. Stops at the first step that fails its check or is refused; "
    "the user is asked before a step marked risky, "
    "and reports which steps ran. The app keeps working in the background."
)

PROMPT_SECTION = f"""

## run_plan: several checked steps in one call

Besides computer_use you have `run_plan`, a tool of its own (call it directly, never inside computer_use code). Once you have read an app's tree or its screenshot, give every
step you can already predict from it (pressing keys of a keypad, filling the fields of a form, ticking a
row of checkboxes, a sequence of buttons or points) as one `run_plan` call, rather than one computer_use
call per step or the same steps batched in one computer_use code block: run_plan checks each step without
a model turn. Where the tree does not show the targets (a page drawn in a canvas), place the steps with
`at` and check them with `region_change`. Stop the plan where the screen will change in a way you cannot
predict (a page loads, a menu or dialog opens, a list scrolls).

- `app` is the exact selector you passed to computer.app(...); element numbers are that App's.
- Each step: `kind` ({", ".join(KINDS)}), `title`, and its place: `element` with `label` (the words
  after the number in the tree), or `at`, a point in the app's latest screenshot.
- `expect` is checked right after the step: `tree_text` with `text` (the tree will then contain
  exactly this text: a display value, a field's new value, a checkbox's new state; write enough of the
  line, as the tree writes it, that it cannot match something already there: for a display line
  `4 text 84`, write `text 84`, not `84` (marks such as U+200E around values are ignored); it holds
  only if the text shows more often than before the step), `screen_change`
  (the app's tree changes), `region_change` (the pixels around the step's `at` change; only for a click,
  double_click or scroll at a point, for what the tree does not show) or `none`. A click on a checkbox,
  switch or radio button needs `tree_text`.
- Check only text that will show exactly so once the step is done. While a number or sum is typed a
  display often shows the whole entry (`text 12×7`), not the key just pressed: give those steps `none`
  and check the result on the last one (`text 84` after =). A failed check says what the app shows
  there instead.
- A step whose check fails ends the plan; you get the tree and what ran. So does a dialog of the app
  coming to block its window, or its current window changing, after a step whose `expect` is not
  `screen_change`. Nothing runs while the app's window is minimized, on another desktop space or
  blocked by one of its dialogs.
- Typing or a key with no `element` goes to whatever has the focus: since the last step with a
  `tree_text` or `screen_change` check, no click, Return, Space, Escape or shortcut may have run with
  `expect` `none`. After a
  `screen_change` that opened a dialog, it is asked about.
- An `at` step's place is checked on no label, and `none` reads nothing after a step: where a button may
  turn into another as you click (a stock running out turns "add one" into a paid rush), give each click
  a `tree_text` or `screen_change` check, which reads the app again before the next step.
- Mark a step `risky` when it sends, submits, deletes, pays or is otherwise hard to undo: the user is
  asked before it runs, and a "no" ends the plan. Typing where a password field is shown, and every
  shortcut other than cmd's copy, cut, paste, undo, redo, select all and find, and moving the cursor,
  are asked about without the mark.
- When the last step's `tree_text` check proves the task is complete, always set `done: true` and a
  `summary`: once the check holds the task ends there, with no further call. Leave `done` out only
  when something is left to do after the plan. A check whose text the plan typed or pressed itself (a
  sum shown back) does not end the task: you get the app to look at instead.
- `app` may be the app_id of one of two running apps with the same name, as digits. An app_id holds only
  in the task that listed it: in a new task, or after the driver was reset, list the windows again.
- A step that failed with `target process exited or changed` did not run: the app quit or restarted,
  and run_plan listed the apps once. Read the app before you do it again.
"""

# Key chords that do something hard to take back, recognised from the chord alone, on any of the three
# desktops (PR #6's executor/risk.py, which had only the macOS chords). A plain Return that submits is not
# here: that needs the step's own risky flag or the gate's words.
_MODIFIERS = {
    "cmd": "super", "command": "super", "meta": "super", "super": "super", "win": "super",
    "ctrl": "ctrl", "control": "ctrl", "alt": "alt", "option": "alt", "opt": "alt", "shift": "shift",
}
_KEY_NAMES = {"enter": "return", "esc": "escape", "del": "delete", "backspace": "backspace"}
_RISKY_CHORDS = {
    "super+q": "quits the app",
    "super+w": "closes the window or tab",
    "super+alt+w": "closes all windows",
    "super+return": "sends (mail, chat)",
    "super+backspace": "deletes (moves to Trash, deletes a message or line)",
    "super+delete": "deletes (moves to Trash, deletes a message or line)",
    "super+shift+backspace": "empties the Trash",
    "super+alt+shift+backspace": "empties the Trash without asking",
    "super+shift+q": "logs out",
    "super+alt+shift+q": "logs out without asking",
    "super+ctrl+q": "locks the screen",
    "super+alt+escape": "opens Force Quit",
    "alt+f4": "closes the window",
    "ctrl+w": "closes the window or tab",
    "ctrl+q": "quits the app",
    "ctrl+return": "sends (mail, chat)",
    "shift+delete": "deletes without the Recycle Bin",
}
_ORDER = ("super", "ctrl", "alt", "shift")
# Chords with a modifier that only edit, select or move within what has the focus. Any other chord with
# a modifier is asked about: a list of the dangerous ones is never complete (one more modifier, another
# desktop's binding), a list of the harmless ones can be.
# Not ctrl+c or ctrl+z: in a terminal they interrupt and suspend.
_NAVIGATION = ("left", "right", "up", "down", "home", "end", "pageup", "pagedown")
_SAFE_CHORDS = frozenset(
    [f"{m}+{k}" for m in ("super", "ctrl") for k in ("a", "x", "v", "y", "f", "g", *_NAVIGATION)]
    + [f"super+{k}" for k in ("c", "z")]
    + [f"{m}+shift+{k}" for m in ("super", "ctrl") for k in ("z", "g", *_NAVIGATION)]
    + [f"shift+{k}" for k in ("tab", *_NAVIGATION)]
    + [f"alt+{k}" for k in _NAVIGATION] + [f"alt+shift+{k}" for k in _NAVIGATION]
)


class InvalidStep(ValueError):
    """A step that cannot run as written; the message says what to change."""


@dataclass(frozen=True)
class Expect:
    kind: str = "none"
    text: str | None = None

    def describe(self) -> str:
        return f"tree shows {self.text!r}" if self.kind == "tree_text" else self.kind


@dataclass(frozen=True)
class Step:
    kind: str
    title: str
    expect: Expect
    element: int | None = None
    label: str | None = None
    at: tuple[float, float] | None = None
    text: str | None = None
    direction: str | None = None
    pages: float = 1.0
    seconds: float = 0.0
    risky: bool = False

    def risk(self) -> str | None:
        """Why this step needs the user's yes before it runs, or None."""
        if self.risky:
            return "marked risky"
        if self.kind == "key" and self.text:
            return risky_chord(self.text)
        return None


@dataclass(frozen=True)
class Plan:
    app: Selector  # a name, or the driver's app id of one running app (app_selector)
    steps: tuple[Step, ...]
    cut: str  # why the steps after these were dropped, or ""
    done: bool
    summary: str


def normalize_chord(chord: str) -> str:
    """'Cmd+Shift+T' -> 'super+shift+t': modifiers in a fixed order, the key last, all lower case."""
    text = chord.strip()
    if text == "+":
        return "+"
    parts = [p.strip() for p in text.split("+")]
    if text.endswith("++"):
        parts = parts[:-2] + ["+"]
    *mods, key = parts
    if not key:
        raise ValueError(f"empty key in {chord!r}")
    try:
        names = {_MODIFIERS[m.lower()] for m in mods}
    except KeyError as error:
        raise ValueError(f"unknown modifier {error.args[0]!r} in {chord!r}") from None
    key = key.lower()
    return "+".join([m for m in _ORDER if m in names] + [_KEY_NAMES.get(key, key)])


def _typing(name: str) -> bool:
    """A printable character, alone or with Shift (`+`, `shift+8`): what typing it would send."""
    key = name.removeprefix("shift+")
    return len(key) == 1 and key.isprintable() and not key.isspace()


def unreadable_chord(chord: str) -> bool:
    """Whether a key step's chord is one this cannot read: it is asked about, and sent as written."""
    try:
        normalize_chord(chord)
    except ValueError:
        return True
    return False


def risky_chord(chord: str) -> str | None:
    """Why a key step needs the user's yes: a chord with a modifier that is not only editing or moving.

    A key with no modifier (Return, Escape, a letter, Delete) is judged as typing is: by the step's
    own risky mark and the gate. A chord that cannot be read is asked about.
    """
    try:
        name = normalize_chord(chord)
    except ValueError:
        return f"key {chord!r} is not a chord this can read"
    if "+" not in name or name in _SAFE_CHORDS or _typing(name):
        return None
    why = _RISKY_CHORDS.get(name)
    return f"key {name} {why}" if why is not None else f"key {name} is a shortcut not known to be harmless"


# ---- the tree ------------------------------------------------------------------------------------

# A password field as the driver writes it: its role (Chinese or English), or the driver's own attribute,
# which does not depend on the language. Not the word "password": a label says it too.
_SECRET = re.compile(r"Protected: true|安全文本栏|secure text", re.IGNORECASE)
# Marks the driver writes around values to fix their direction (the display's "4 text \u200e84"); a
# text the model writes is compared without them.
_INVISIBLE = re.compile("[\u200e\u200f\u202a-\u202e\u2066-\u2069]")
_FOCUS = re.compile(r"(?m)^Reported AX focus in window \S+ at capture: element (\d+)\.")
_TOGGLE = re.compile(
    r"(?:^|\s)\[[ xX✓-]?\](?:\s|$)|开关按钮|复选框|单选按钮|切换|\b(?:check ?box|switch|toggle|radio)\b", re.IGNORECASE
)


def tree_elements(tree: str) -> frozenset[int]:
    """The element numbers a tree shows."""
    return frozenset(element.number for line in tree.splitlines() for element in elements_on(line))


def _element(tree: str, number: int) -> tuple[str, str]:
    """The line an element is on and its own words. A number inside an element's text ("Total: 5 items") is not
    an element."""
    for line in tree.splitlines():
        for element in elements_on(line):
            if element.number == number:
                return line.strip(), element.words
    return "", ""


def caption_fields(tree: str) -> dict[int, int]:
    """macOS can put a numbered caption and its identically named input on one row."""
    pairs = re.finditer(r"(?m)^[ \t]*(\d{1,8}) ([^|\n]{1,100}?) +\| (\d{1,8}) text field "
                        r"(?:\([^\n)]*\) )?\2(?=,|$)", tree)
    return {int(m[1]): int(m[3]) for m in pairs}


def element_line(tree: str, number: int) -> str:
    return _element(tree, number)[0]


def element_label(tree: str, number: int) -> str:
    """The words the tree shows after an element's number, up to the next element on that line."""
    return _element(tree, number)[1]


_REFERENCE = re.compile(r"\belements? \d+(?:\s*[–-]\s*\d+)?|(?<=Item \[)entry \d+(?=\]:)")


def words_of(tree: str) -> str:
    """The tree without element numbers and references to them ("element 31", "elements 98–109"):
    the driver renumbers an element it rebuilds, so a number proves nothing about what the app shows."""
    return _REFERENCE.sub("", "\n".join(map(_without_numbers, tree.splitlines())))


def _without_numbers(line: str) -> str:
    for element in reversed(elements_on(line)):
        if element.at is not None:
            line = line[:element.at] + line[element.at:].lstrip("0123456789")
    return line


# A control's value that is a number and nothing else. The driver writes the same one as ``Value: 84`` or as
# ``Value: "84 "``; ASCII digits and spaces only, and the value must end where the number does.
_NUMBER = r"[-−]?[0-9]+(?:,[0-9]{3})*(?:\.[0-9]+)?"
_NUMBER_VALUE = re.compile(
    rf'(?m)\bValue: (?:" *({_NUMBER}) *"|({_NUMBER})(?= *$| +\| |, [^\W\d][^,:|"\n]*: | \[[0-9]|\]))')
_UNCLOSED_NUMBER = re.compile(rf'\bValue: " *{_NUMBER} *\Z')  # a check whose closing quote was left out


def _one_form(words: str) -> str:
    """The words with each numeric value in quotes: they mark its end, so 84 is not found in 84.5."""
    return _NUMBER_VALUE.sub(lambda m: f'Value: "{m[1] or m[2]}"', words)


def count_shown(text: str, tree: str, entered: tuple[list[str], list[str]] | None = None) -> int:
    """How often the tree's words show this text, as a whole token where it starts or ends with a letter
    or a digit: "5" is not in "59". A number given as a control's value is the whole value, in either form
    the driver writes it. With ``entered`` (typed texts, runs of pressed keys), only outside
    what those put on screen."""
    text, words = visible(text), visible(words_of(tree))
    if entered is not None:
        words = _hide_input(words, *entered)
    if _UNCLOSED_NUMBER.search(text):
        text += '"'
    if _NUMBER_VALUE.search(text):
        text, words = _one_form(text), _one_form(words)
    if not text:
        return 0
    head = r"(?<![0-9A-Za-z])" if text[0].isascii() and text[0].isalnum() else ""
    tail = r"(?![0-9A-Za-z])" if text[-1].isascii() and text[-1].isalnum() else ""
    return len(re.findall(head + re.escape(text) + tail, words))


SEEN_LINES, SEEN_CHARS = 3, 80


def seen_instead(expected: str, tree: str) -> str | None:
    """What the tree shows where the expected text was looked for, for a failed tree_text check.

    The tree's segments whose role word is the expected text's first word ("text" in "text 7"),
    the first SEEN_LINES of them, each scrubbed (redact.py, with the keys this process holds, and key
    shapes) and then cut to SEEN_CHARS. A secret field's segment is never quoted. It is screen
    content: the caller quotes it as data. It stops at SEEN_LINES, so a huge tree costs one pass.
    """
    from .redact import Redactor

    head = visible(expected).split(" ", 1)[0]
    if not head:
        return None
    scrub = Redactor.from_env(os.environ).scrub
    found: list[str] = []
    for line in words_of(tree).splitlines():
        for segment in line.split(" | "):
            words = visible(segment).strip()
            if _SECRET.search(segment) or not words.startswith(head + " "):
                continue
            words = scrub(words)
            words = words[:SEEN_CHARS] + ("…" if len(words) > SEEN_CHARS else "")
            if words not in found:
                found.append(words)
            if len(found) == SEEN_LINES:
                break
        if len(found) == SEEN_LINES:
            break
    if not found:
        return None
    return "; ".join(json.dumps(words, ensure_ascii=False) for words in found)


def visible(text: str) -> str:
    """The text without the direction marks the driver writes around values."""
    return _INVISIBLE.sub("", text)


# ---- whether a check shows the plan's own input (done-not-input.md) ------------------------------------
#
# A check that finds what the plan itself put on screen (text it typed, the keys it pressed) proves that the
# input landed, not that the task is done: GNOME Calculator showed "134÷12" while a plan for 144 ÷ 12 checked
# "12" and ended the task (desktop 12-22). Such a check still holds as a check; it only cannot end the task.

_HIDDEN = "\x00"  # stands in for a character of the plan's input: no letter, no digit, so it bounds a token


def _pressed(step) -> str:
    """The one character a key or button puts in, or "": the last word of a click's label ("button 7" is 7),
    a key's text when it is one character."""
    if step.kind in ("click", "double_click") and step.label:
        words = visible(step.label).split()
        return words[-1] if words and len(words[-1]) == 1 else ""
    if step.kind == "key" and step.text:
        text = visible(step.text).strip()
        return text if len(text) == 1 else ""
    return ""


def entered(steps) -> tuple[list[str], list[str]]:
    """What the steps entered themselves: each type step's text, and each run of one-character keys and
    buttons pressed one after another, as one string (1, 3, 4, ÷, 1, 2, = is "134÷12=")."""
    typed: list[str] = []
    runs: list[str] = []
    run = ""
    for step in steps:
        char = _pressed(step)
        if char:
            run += char
            continue
        if run:
            runs.append(run)
            run = ""
        if step.kind == "type" and step.text and visible(step.text).strip():
            typed.append(visible(step.text).strip())
    if run:
        runs.append(run)
    return typed, runs


def _hide_input(words: str, typed: list[str], runs: list[str]) -> str:
    """The tree's words with what the plan entered blotted out, whole entries only: each typed text, and each
    run of pressed keys, also without a last "=" (a display shows "134÷12" after 1, 3, 4, ÷, 1, 2, =). A part
    of an entry is not hidden: "00" of 100+200 in the result 300 is the app's."""
    whole = {text for text in typed} | {run for run in runs} | {run[:-1] for run in runs if run.endswith("=")}
    for text in sorted((text for text in whole if len(text) >= 2), key=len, reverse=True):
        words = words.replace(text, _HIDDEN * len(text))
    return words


def check_is_input(text: str, steps, before: str | None, after: str) -> bool:
    """Whether a tree_text check could have found only what the steps entered themselves, so that it does not
    prove the task done: its text, with or without its first word (a role such as "text"), is part of a typed
    text or of a run of pressed keys; or, with those entries (whole) blotted out of both trees, the text no
    longer shows more often after the steps than before them."""
    typed, runs = entered(steps)
    value = visible(text).strip().strip("\"'").strip()
    parts = value.split(None, 1)
    for candidate in {value, parts[1].strip("\"'") if len(parts) == 2 else ""}:
        if candidate and any(candidate in source for source in (*typed, *runs)):
            return True
    hidden_after = count_shown(text, after, (typed, runs))
    return hidden_after <= (0 if before is None else count_shown(text, before, (typed, runs)))


def has_secret_field(tree: str | None) -> bool:
    """Whether the tree shows a password field anywhere."""
    return tree is not None and any(
        _SECRET.search(element.words) for line in tree.splitlines() if _SECRET.search(line) for element in elements_on(line))


def is_secret_field(tree: str, number: int | None) -> bool:
    """Whether this element is a password field, by its own words only: a field beside one is not."""
    return number is not None and bool(_SECRET.search(element_label(tree, number)))


def reported_focus(tree: str | None) -> int | None:
    """The element the driver reported the focus in at capture, or None when it did not say."""
    match = _FOCUS.search(tree or "")
    return int(match.group(1)) if match else None


def focus_may_be_secret(tree: str | None, since: list) -> bool:
    """Whether typing to the focus may type into a password field.

    The focus is the one the driver reported in the tree, then moved by the steps run since that
    read: a click on, or typing into, an element puts it there; a click at a point, Tab, or a key
    that may open a window leaves it unknown. Known, it counts only if that element is a password
    field; unknown, any password field in the tree counts.
    """
    if tree is None:
        return False
    focus: int | None = reported_focus(tree)
    for step in since:
        if step.kind in ("click", "double_click", "type") and step.element is not None:
            focus = step.element
        elif step.kind in ("click", "double_click") or (
                step.kind == "key" and (may_open_a_window(step) or _key_name(step) in ("tab", "shift+tab"))):
            focus = None
    return has_secret_field(tree) if focus is None else is_secret_field(tree, focus)


def _key_name(step) -> str:
    try:
        return normalize_chord(step.text or "")
    except ValueError:
        return ""


def is_toggle(tree: str, number: int | None) -> bool:
    """Whether the tree shows this element as a control that flips on each click (checkbox, switch, radio)."""
    if number is None:
        return False
    after = (element_line(tree, number).split(f"{number} ", 1)[-1], element_label(tree, number))
    return any(_TOGGLE.search(words.split(",", 1)[0]) for words in after)


# ---- the app's window ----------------------------------------------------------------------------
#
# What `computer.app(X).read(view="tree")` says about the app's windows, as the driver at 8f79c0b
# wrote it on a real desktop (macOS, 2026-12-16; read/presentation/headers.py, views/window_delivery.py):
#
#   one window read:    Window 0: "Title", App: "X"; computer.app('...').read(window=0).
#                       Window 0, App: "X"; ...         (the title is left out when the tree names it)
#   a sheet opened:     App: "X".
#                       Window 0: "Title" (not expanded); window=0
#                       Tree: full
#                       Window 1: "" (current, reports input, modal, parent=0); window=1
#   minimized:          App: "X".
#                       Reported input window: unknown          (no window line at all)
#
# and, from the source only (not seen on the desktop), "Blocked by: N" in a window's part when one
# of its modal children is not the window read. This is text written for the model, not an
# interface: what is not recognised is unknown and the plan runs as before. Whether the window is on
# screen is not in the tree; that comes from `computer.list_windows` (see on_screen_code).

_SINGLE = re.compile(r"^Window (\S+?)(?::.*)?, App: ")
_DETAILED = re.compile(r"(?m)^Detailed observation: Window (\S+?);")
# A window line, with its title or without one (`Window 0: (main, current, reports input); window=0`):
# a title is quoted, and may hold ";" or "(": unquoted words never start with "(", so the flags are not
# taken for a title.
_MEMBER = re.compile(r'^Window (\S+?):(?: (?:"(?:[^"\\]|\\.)*"|(?!\()[^;]*?))?(?: \(([^()]*)\))?; window=\S+')
_BLOCKED = re.compile(r"^Blocked by: (.+)$")


@dataclass(frozen=True)
class WindowState:
    """What a tree says about the window steps go to; ``target`` None means it could not be told."""

    target: str | None
    blocked_by: str | None = None  # the modal windows of the same app that block it
    modal_for: str | None = None  # when the target is itself a dialog or sheet: the window it is modal for


def window_state(tree: str) -> WindowState:
    lines = tree.splitlines()
    if not lines:
        return WindowState(None)
    single = _SINGLE.match(lines[0])
    section = single.group(1) if single else None
    current = None
    blocked: dict[str, str] = {}
    modal_for: dict[str, str] = {}
    for line in lines[1:]:
        if line.startswith("Tree:") and single:
            # With one window read, the windows named above are outside the read; the parts are its own.
            section = single.group(1)
            continue
        member = _MEMBER.match(line)
        if member:
            section = member.group(1)
            flags = [flag.strip() for flag in (member.group(2) or "").split(",")]
            if "current" in flags:
                current = section
            parent = next((flag[len("parent="):] for flag in flags if flag.startswith("parent=")), None)
            if "modal" in flags and parent is not None:
                modal_for[section] = parent
            continue
        by = _BLOCKED.match(line)
        if by and section is not None:
            blocked[section] = by.group(1).strip()
    detailed = _DETAILED.search(tree)
    if single:
        target = detailed.group(1) if detailed else single.group(1)
    else:
        target = current
    if target is None:
        return WindowState(None)
    return WindowState(target, blocked.get(target), modal_for.get(target))


_APP_NAME = re.compile(r'(?m)(?:^|, )App: "([^"\n]+)"')


def app_name(tree: str | None) -> str | None:
    """The app's display name, from the tree's header ('App: "计算器"')."""
    match = _APP_NAME.search(tree or "")
    return match.group(1) if match else None


def on_screen_code(app: str) -> str:
    """The app's windows that are on screen now (macOS lists only those; elsewhere the call fails).

    ``app`` is the app's display name: list_windows matches that or a name of its bundle, never a
    selector such as instance:A:107 or a bundle id, for which it lists no windows (computer-use 8f79c0b,
    interaction/agent/pipeline.py _window_catalogue, ApplicationCatalog.swift).

    Printed: the driver runs code as statements and shows no expression's value (interface_adapter/mcp/
    runtime.py compiles it "exec"); only reads and actions report on their own. Unprinted, the listing
    came back empty, and a minimized window was taken as listed (desktop 12-16).
    """
    return f"print(computer.list_windows(app_name={json.dumps(app, ensure_ascii=False)}))"


def none_on_screen(listing: str, app_id: int | None = None) -> bool:
    """Whether a window listing says, with nothing held back, that none of the app's windows is on screen.

    The driver (client/computer.py list_windows, interaction/agent/pipeline.py) lists only windows
    on screen: a minimized one, or one on another desktop space, is not in it. Only an empty list
    with no stop reason is taken as certain; anything else is not.
    """
    rows = [line.strip() for line in listing.splitlines() if line.strip()]
    if len(rows) == 1 and rows[0].startswith("No visible windows observed for "):
        return True
    if app_id is None or not rows:
        return False
    # One app of several with that name (an app id): none of the windows listed is its own, and every
    # line is a window row (anything else may be a stop reason, and then nothing is certain).
    windows = candidates(listing)
    return (len(rows) <= MAX_CANDIDATES and len(windows) == len(rows)
            and all(listed != app_id for listed, _ in windows))


def unusable(state: WindowState) -> str | None:
    """Why steps cannot go to the app's window as the tree shows it, or None (also when unknown)."""
    if state.blocked_by is None:
        return None
    return (f"is blocked by window {state.blocked_by} of the same app, a dialog or sheet that waits for an "
            "answer")


def surprise(before: WindowState, after: WindowState) -> str | None:
    """A change between two reads that a step expecting no new window does not explain, or None.

    Only the target window counts: which window it is (a sheet that opens becomes the current window),
    and whether a dialog of the app now blocks it.
    Titles are not compared (they change in ordinary use), nor other windows of the app.
    """
    if before.target is not None and after.target is not None and before.target != after.target:
        if after.modal_for is not None:
            return f"a dialog or sheet (window {after.target}) opened and is now the app's current window"
        return f"the app's current window changed (window {before.target} -> {after.target})"
    if after.blocked_by is not None and before.blocked_by != after.blocked_by:
        return f"a dialog or sheet (window {after.blocked_by}) now blocks the app's window"
    return None


# ---- labels (PR #6, fixes/keepers 5108172) --------------------------------------------------------

# What the tree writes after an element's name and inside its role: not part of the name.
_STATE = re.compile(r"\([^()]*\)|\[[^\[\]]*\]")
_TAIL = re.compile(
    r",\s*(?:Secondary )?Actions?:.*$|,\s*(?:Value|Placeholder|Help|Description|Minimum|Maximum|"
    r"Protected|URL|Labels for|Position)\b.*$",
    re.IGNORECASE,
)
# Role words written for a role the tree names in the app's language or another way.
_ROLES = (
    {"text field", "textfield", "text box", "text-input", "text input", "文本栏", "文本框", "安全文本栏", "search field"},
    {"button", "按钮", "push button"},
    {"checkbox", "check box", "复选框", "toggle", "toggle button", "开关按钮", "switch"},
    {"link", "链接"},
)


def _plain(text: str) -> str:
    return re.sub(r"\s+", " ", text.replace("‎", "")).strip().casefold()


def _name(text: str, number: str | None = None) -> str:
    """A label with the tree's states, attributes and (inside a longer label) the element's own number taken out."""
    text = _TAIL.sub("", _STATE.sub(" ", text.replace("‎", "")))
    words = _plain(text).split(" ")
    if number is not None and len(words) > 2 and number in words[:-1]:
        words.remove(number)  # "button 30 Submit" for element 30; never the last word ("button 9" is the key 9)
    return " ".join(w for w in words if w)


def _role_group(words: str) -> int | None:
    return next((i for i, group in enumerate(_ROLES) if words in group), None)


def _within(part: str, whole: str) -> bool:
    """``part`` inside ``whole``: as whole words where digits are involved ("1" is not in "button 12")."""
    if not any(c.isdigit() for c in part):
        return part in whole
    p, w = part.split(" "), whole.split(" ")
    return any(w[i : i + len(p)] == p for i in range(len(w) - len(p) + 1))


def labels_match(label: str, shown: str, number: str | None = None) -> bool:
    """Whether the label the model gave and the one the tree shows name the same element.

    The check exists for one mistake: a label's digits taken for an element number ("7" for the key
    7, which is element 9). So names must agree; what may differ is the tree's states in brackets,
    its attributes after a comma, the element's own number written into the label, and the role
    word (translated, or given alone: "text field" for "文本栏 (text-input) Name")."""
    want, have = _name(label, number), _name(shown)
    if not want or not have:
        return True
    # The tree quotes some button names, e.g. button "+". Compare the whole
    # name before the substring rules so "+" cannot match a quoted "++".
    def unquote(name):
        return re.sub(r'^((?:button|按钮) )"([^"]+)"$', r'\1\2', name)

    if unquote(want) == unquote(have):
        return True
    if _within(want, have) or _within(have, want):
        return True
    if " " in want and " " in have and want.split(" ", 1)[1] == have.split(" ", 1)[1]:
        return True  # same name, role word translated
    group = _role_group(want)
    if group is not None:  # only a role: it must be this element's role
        roles = {have.split(" ", 1)[0]} | {_plain(x) for m in _STATE.findall(shown) for x in m.strip("()[]").split(",")}
        return any(_role_group(r) == group for r in roles)
    return False


# ---- reading a plan ------------------------------------------------------------------------------


def _text(data: dict, name: str, *, strip: bool = True) -> str | None:
    value = data.get(name)
    if value is None:
        return None
    if not isinstance(value, str):
        raise InvalidStep(f"{name} must be a string")
    return (value.strip() if strip else value) or None


def _number(data: dict, name: str) -> float | None:
    value = data.get(name)
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise InvalidStep(f"{name} must be a number")
    return float(value)


def read_step(data: object, tree: str | None) -> Step:
    """One step of the tool input, checked against the app's tree when steps name elements."""
    if not isinstance(data, dict):
        raise InvalidStep("a step must be an object")
    unknown = set(data) - set(STEP_SCHEMA["properties"])
    if unknown:
        raise InvalidStep(f"unknown fields {sorted(unknown)}")
    kind = data.get("kind")
    if kind not in KINDS:
        raise InvalidStep(f"kind must be one of {list(KINDS)}")
    title = _text(data, "title") or kind
    element = data.get("element")
    if isinstance(element, str) and re.fullmatch(r"0|[1-9][0-9]{0,7}", element):
        element = int(element)
    if element is not None and (isinstance(element, bool) or not isinstance(element, int) or element < 0):
        raise InvalidStep("element must be a whole number from the tree")
    # Typed text is typed as given, spaces included; a key name is read as written around them.
    label, direction = _text(data, "label"), _text(data, "direction")
    text = _text(data, "text", strip=kind != "type")
    at = data.get("at")
    if at is not None:
        if not isinstance(at, (list, tuple)) or len(at) != 2:
            raise InvalidStep("at must be [x, y]")
        at = (_number({"x": at[0]}, "x"), _number({"y": at[1]}, "y"))
        if at[0] < 0 or at[1] < 0:
            raise InvalidStep("at must be a point inside the screenshot")
    risky = data.get("risky", False)
    if not isinstance(risky, bool):
        raise InvalidStep("risky must be true or false")
    expect = _expect(data.get("expect"))
    if kind in ("click", "double_click") and (element is None) == (at is None):
        raise InvalidStep(f"{kind} needs exactly one of element or at")
    if kind == "scroll" and (element is None) == (at is None):
        raise InvalidStep("scroll needs exactly one of element or at")
    if kind in ("key", "wait") and at is not None:
        raise InvalidStep(f"{kind} takes no at")
    if kind == "type" and at is not None:
        raise InvalidStep("type goes to an element or to the app's focused field, not to a point")
    if expect.kind == "region_change" and (at is None or kind not in ("click", "double_click", "scroll")):
        raise InvalidStep("region_change checks the pixels around `at`: only a click, double_click or scroll at a "
                          "point has one; use tree_text or screen_change")
    if kind in ("type", "key") and not text:
        raise InvalidStep(f"{kind} needs text")
    if kind == "type" and any(ord(c) < 32 for c in data["text"]):
        raise InvalidStep("type text must be one line; press Return with a key step")
    if kind == "type" and has_lone_surrogate(data["text"]):
        raise InvalidStep(LONE_SURROGATE + ": send the whole character")
    if kind == "type" and type_length(data["text"]) > MAX_TYPE_CHARS:
        raise InvalidStep(f"type text is {type_length(data['text'])} characters, more than one step may type "
                          f"({MAX_TYPE_CHARS}): split it into several type steps, in order")
    if kind == "scroll" and direction not in DIRECTIONS:
        raise InvalidStep(f"scroll needs direction, one of {list(DIRECTIONS)}")
    pages = _number(data, "pages") or 1.0
    if kind == "scroll" and not 0 < pages <= MAX_PAGES:
        raise InvalidStep(f"pages must be in (0, {MAX_PAGES:g}]")
    seconds = _number(data, "seconds") or 0.0
    if kind == "wait" and (element is not None or not 0 < seconds <= MAX_WAIT):
        raise InvalidStep(f"wait takes no element and needs seconds in (0, {MAX_WAIT:g}]")
    if element is not None:
        _check_element(element, label, tree)
        if kind == "type" and tree is not None:
            if (field := caption_fields(tree).get(element)) is not None:
                raise InvalidStep(f"type needs the text field (element {field}), not its caption")
    if kind in ("click", "double_click") and tree is not None and is_toggle(tree, element) and expect.kind != "tree_text":
        raise InvalidStep("a click on a checkbox, switch or radio button flips it each time: check it with tree_text "
                          "showing its new state")
    if kind in ("type", "key") and tree is not None and is_secret_field(tree, element):
        risky = True  # the user's policy: a password is typed only after the user said yes (gate.py)
    return Step(kind, title, expect, element, label, at, text, direction, pages, seconds, risky)


def _expect(data: object) -> Expect:
    if isinstance(data, str):
        data = {"kind": data}
    if not isinstance(data, dict) or data.get("kind") not in EXPECT_KINDS:
        raise InvalidStep(f"expect.kind must be one of {list(EXPECT_KINDS)}"
                          ' (example: "expect":{"kind":"tree_text","text":"text 42"})')
    text = data.get("text")
    if data["kind"] == "tree_text":
        if not isinstance(text, str) or not text.strip():
            raise InvalidStep("tree_text needs text")
        return Expect("tree_text", text.strip())
    return Expect(data["kind"])


def _check_element(element: int, label: str | None, tree: str | None) -> None:
    if not label:
        raise InvalidStep("give `label` with `element`: the words after its number in the tree")
    if tree is None:
        return
    if element not in tree_elements(tree):
        raise InvalidStep(f"element {element} is not in the app's tree now; read the app again")
    shown = element_label(tree, element)
    if shown and not labels_match(label, shown, str(element)):
        raise InvalidStep(f"element {element} is {shown!r} in the tree, not {label!r}; find {label!r} in the tree and "
                          "use the number written in front of it")


def names_elements(data: object) -> bool:
    """Whether a tool input has steps that name elements, which are checked against a fresh tree."""
    steps = data.get("steps") if isinstance(data, dict) else None
    return isinstance(steps, list) and any(isinstance(s, dict) and s.get("element") is not None for s in steps)


def goes_to_focus(step: Step) -> bool:
    """Typing and keys with no element go to whatever has the focus, a dialog that just opened included."""
    return step.kind in ("type", "key") and step.element is None


_PRESSES = frozenset({"return", "space", "escape"})  # press the focused or default button, or close a dialog


def may_open_a_window(step: Step) -> bool:
    """A step that can open a dialog or move the focus out of the window: a click; Return, Space or
    Escape; a chord not known to only edit or move (cmd+o). A letter, a digit, Tab or an arrow stays
    where it is, and so does typing (its text is one line)."""
    if step.kind in ("click", "double_click"):
        return True
    if step.kind != "key":
        return False
    try:
        name = normalize_chord(step.text or "")
    except ValueError:
        return True
    return name in _PRESSES or ("+" in name and name not in _SAFE_CHORDS and not _typing(name))


_SELECT_ALL = frozenset({"super+a", "ctrl+a"})
_DELETES = frozenset({"delete", "backspace", "forwarddelete", "forward_delete"})


def selects_all(step: Step) -> bool:
    return step.kind == "key" and _key_name(step) in _SELECT_ALL


def deletes(step: Step) -> bool:
    return step.kind == "key" and step.element is None and _key_name(step) in _DELETES


def moves_the_focus(step: Step) -> bool:
    return step.kind == "key" and _key_name(step) in ("tab", "shift+tab")


def presses_the_focus(step: Step) -> bool:
    """Return, Space or Escape with no element: it presses the focused or default button, or closes a dialog."""
    return step.kind == "key" and step.element is None and _key_name(step) in _PRESSES


def unchecked_then_focus(before: list[Step], step: Step) -> bool:
    """A focus step while nothing has read the app since a step that may have opened a dialog.

    An element number keeps naming the one element it was read as (the driver's numbers are session
    identities, never reused), so a numbered step cannot land on a dialog; a focus step can. A
    tree_text or screen_change check reads the app (a dialog a screen_change opens is the runner's
    to catch); a wait, a scroll or typing in between reads nothing.
    """
    if not goes_to_focus(step):
        return False
    for earlier in reversed(before):
        if earlier.expect.kind != "none":
            return False
        if may_open_a_window(earlier):
            return True
    return False


def read_plan(data: object, tree: str | None) -> Plan:
    """The plan in a tool input: every step is checked; the valid ones before the first invalid one run, except that a
    type step longer than MAX_TYPE_CHARS anywhere in the plan stops all of it."""
    if isinstance(data, str):
        try:
            data = json.loads(data)
        except ValueError:
            raise InvalidStep("the arguments must be one JSON object") from None
    if not isinstance(data, dict):
        raise InvalidStep("the arguments must be one object")
    app = selector(data.get("app"))
    if app is None:
        raise InvalidStep("app must be the selector you passed to computer.app(...): its name, or an app_id number")
    raw = data.get("steps")
    if not isinstance(raw, list) or not 1 <= len(raw) <= MAX_STEPS:
        raise InvalidStep(f"steps must be a list of 1 to {MAX_STEPS} steps")
    done = data.get("done") is True
    summary = data.get("summary") if isinstance(data.get("summary"), str) else ""
    # The length of a type step's text does not depend on the screen, so it is checked for every step before any runs:
    # a plan with one step too long types nothing, rather than its first steps and then not the rest.
    for number, item in enumerate(raw, 1):
        if not (isinstance(item, dict) and item.get("kind") == "type" and isinstance(item.get("text"), str)):
            continue
        if has_lone_surrogate(item["text"]):
            raise InvalidStep(f"step {number}: {LONE_SURROGATE}: send the whole character; nothing was run")
        if type_length(item["text"]) > MAX_TYPE_CHARS:
            raise InvalidStep(f"{too_long(number, item['text'])}; nothing was run")
    steps, cut = [], ""
    for number, item in enumerate(raw, 1):
        try:
            step = read_step(item, tree)
            if unchecked_then_focus(steps, step):
                raise InvalidStep(
                    f"it {step.kind}s into whatever has the focus, and since the last check a click or key may have "
                    "opened a dialog: give that step an expect")
            steps.append(step)
        except InvalidStep as error:
            cut = f"step {number} was invalid ({error}); it and the steps after it were not run"
            break
    if not steps:
        raise InvalidStep(cut.replace(" it and the steps after it were not run", " nothing was run"))
    return Plan(app, tuple(steps), cut, done and not cut, summary.strip())


# ---- the code each step runs ---------------------------------------------------------------------


def app_handle(app: str | int) -> str:
    """``computer.app("<app>")``, the one form Private mode lets through; an app reference (digits) as an integer.

    The driver binds ``computer.app(293)`` to the one running app list_apps or list_windows numbered 293,
    and reads ``computer.app("293")`` as a name that matches nothing (see app_selector).
    """
    from .app_selector import literal

    return f"computer.app({literal(app)})"


def _place(app: Selector, step: Step) -> str:
    return f"{app_handle(app)}.element({step.element})" if step.element is not None else app_handle(app)


def _at(step: Step) -> str:
    x, y = step.at
    return f"at=({x:g}, {y:g})"


def step_code(app: Selector, step: Step, *, quick: bool = False) -> str | None:
    """The SDK code that carries out this step through the app's object input; None for a wait.

    ``quick``: a click of an element whose picture may be taken early (driver patch 0013; ``PlanRun._quick`` says when)."""
    target = _place(app, step)
    match step.kind:
        case "click":
            if quick and step.element is not None:
                return f'{target}.click(settle="reported")'
            return f"{target}.click()" if step.element is not None else f"{target}.click({_at(step)})"
        case "double_click":
            option = "ClickOption(count=2)"
            return f"{target}.click({option})" if step.element is not None else f"{target}.click({option}, {_at(step)})"
        case "type":
            return f"{target}.type_text({json.dumps(step.text, ensure_ascii=False)})"
        case "key":
            return f"{target}.press_key({json.dumps(step.text, ensure_ascii=False)})"
        case "scroll":
            where = "" if step.element is not None else f", {_at(step)}"
            return f"{target}.scroll({json.dumps(step.direction)}{where}, pages={step.pages:g})"
    return None


def element_read_code(app: Selector, element: int) -> str:
    """A read of one element as the app shows it now: its own line (role, name, states, attributes), whole.

    The driver binds a number to the element it was first given for and reads that element live; the reply is
    "Element N:", "Tree: full" and the element's line, every time (computer-use 8f79c0b on Linux, 12-22: about
    25 ms, where a read of the whole window took 0.4-0.6 s).
    """
    return f"{app_handle(app)}.element({element}).read()"


_ELEMENT_READ_CODE = re.compile(r"\s*computer\.app\([^\n]*\)\.element\(\d+\)\.read\(\)\s*")


def is_element_read(code: str) -> bool:
    """Whether this code is a read of one element, as ``element_read_code`` writes it."""
    return bool(_ELEMENT_READ_CODE.fullmatch(code))


def read_code(app: Selector) -> str:
    """A read of the whole tree.

    On one connection the driver delivers a later read only as what changed since it last gave that
    scope ("Tree: diff") or "Tree: unchanged", and every action's reply carries an observation that
    moves that base. ``full=True`` asks for the whole tree, and changes nothing else about the read:
    it is the same capture, delivered whole (computer-use 8f79c0b, views/pipeline.py; its contract
    test test_mcp_default_diff_delivery.py).
    """
    return f"{app_handle(app)}.read(view=\"tree\", full=True)"
