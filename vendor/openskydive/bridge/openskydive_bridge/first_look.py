"""The bridge's first look: the window of the app a request names, read before the task's first model call.

In the recorded demo runs (qa/demo/cassettes) the model's first call was a read of the task's app in 5 of 5, and in
7 of 7 Haiku runs on the bench. When the user's request names exactly one running app with a window (by its whole name
or the start of it, as ``choose_app`` says; Latin letters and digits around a name do not count), the bridge makes that
read for it. An app the request
does not name is never read, so nothing leaves the computer that the model would not have asked for; openSkydive
itself is never read. Otherwise, or when the read is refused (Private mode, a pause) or fails, the model reads as
before.

The look goes through the model's own path (``RealAgent._take_first_look``): checked as a computer_use call (code_check,
then the run's Authorizer), run through the toolkit, so the overlay shows it as a step, the run's limits, pause and stop
apply, and the element ledger takes its numbers as the model's. The model then sees it as its own call and that call's
result (``exchange``: an assistant tool call and the tool's reply after the request), not as words in the request, so
window text stays a tool observation, as any read's is.
"""

import ast
import json
import uuid
import re

OWN_APP = "openskydive"
_QUOTED = r"'(?:[^'\\]|\\.)*'|\"(?:[^\"\\]|\\.)*\""
_LINE = re.compile(rf"^({_QUOTED}) (\d+) window\(s\)((?:, also (?:{_QUOTED})(?:, (?:{_QUOTED}))*)?)$")


def running_apps(listing: str | None) -> list[tuple[str, int, tuple[str, ...]]]:
    """The (name, open windows, other names) of each line of the listing restart.OPENING_LIST prints."""
    apps = []
    for line in (listing or "").splitlines():
        found = _LINE.match(line.strip())
        if found:
            try:
                others = tuple(ast.literal_eval(name) for name in re.findall(_QUOTED, found.group(3)))
                apps.append((ast.literal_eval(found.group(1)), int(found.group(2)), others))
            except (ValueError, SyntaxError):
                continue
    return apps


def _within(text: str, name: str) -> bool:
    """Whether the name is in the text as it is written, with no Latin letter or digit right next to it."""
    return re.search(rf"(?<![A-Za-z0-9]){re.escape(name)}(?![A-Za-z0-9])", text) is not None


# A sentence's, a line's, a bullet's or a quotation's start ("“Find the report,” she said", "(Find the file first)").
_SENTENCE_START = re.compile(r"(?:^|[.!?。！？:：]\s*|\n\s*(?:[-*•]\s+)?)[\"“‘'(（「]?$")
_GOES_ON = re.compile(r"\s+(?:[a-z0-9]|I\b)")  # "Signal me when …", "Things I need …", "Pages 3-5 …": a word


def _names(request: str, name: str) -> bool:
    """Whether the request has the name as it is written (case too: "notes" is a word, "Notes" the app), with no
    Latin letter or digit right next to it. A Latin name that starts a sentence counts only when the sentence does not
    go on with a lower-case word: "Numbers in column B look wrong" is about numbers, "Numbers: add a row" names the
    app."""
    for found in re.finditer(rf"(?<![A-Za-z0-9]){re.escape(name)}(?![A-Za-z0-9])", request):
        latin = name[:1].isascii() and name[:1].isalpha()
        if latin and _SENTENCE_START.search(request[:found.start()]) and _GOES_ON.match(request, found.end()):
            continue
        return True
    return False


def _starts(name: str) -> list[str]:
    """The name's starts that end at a word's end, shortest first: "Safari浏览器" gives "Safari"; "Google Chrome for
    Testing" gives "Google", "Google Chrome", "Google Chrome for". A run of Latin letters and digits is one word, and so
    is a run of other letters (Chinese has no spaces). "Find" for Find My at a sentence's start is a word (``_names``)."""
    ends = [found.end() for found in re.finditer(r"[A-Za-z0-9]+|[^\sA-Za-z0-9]+", name)]
    return [name[:end].rstrip() for end in ends[:-1]]


def choose_app(apps: list[tuple], request: str) -> str | None:
    """The one running app with a window that the request names, as the listing names it, or None (none, or several).

    ``apps`` are (name, open windows[, other names]). A request names an app by any of its names, as the name is
    written: by the whole name, or by a start of it that ends at a word's end ("Safari" for "Safari浏览器", "Google
    Chrome" for "Google Chrome for Testing"). An app named whole comes before one named by a start; among apps named
    whole, the one with the longest name ("Google Chrome for Testing" over "Google Chrome"); among apps named by a
    start, only one may be.
    """
    windowed = {}
    for name, windows, *rest in apps:
        names = (name, *(rest[0] if rest else ()))
        if windows > 0 and not any(each.strip().lower().startswith(OWN_APP) for each in names):
            windowed[name] = names
    whole = {name: max((each for each in names if _names(request, each)), key=len)
             for name, names in windowed.items() if any(_names(request, each) for each in names)}
    # "Google Chrome for Testing" also names "Google Chrome": the longest name a request names is the one it means.
    whole = [name for name, said in whole.items()
             if not any(other != name and said != longer and _within(longer, said) for other, longer in whole.items())]
    if whole:
        return whole[0] if len(whole) == 1 else None
    started = [name for name, names in windowed.items()
               if any(_names(request, start) for each in names for start in _starts(each))]
    return started[0] if len(started) == 1 else None


def look_code(app: str) -> str:
    """A whole-tree read of the app's window: the driver shows the tree itself (printing it would give it twice)."""
    return f"app = computer.app({json.dumps(app, ensure_ascii=False)})\napp.read(view=\"tree\", full=True)"


def exchange(code: str, title: str, content: str) -> tuple[dict, dict]:
    """The look as the model's own call and its reply: (the tool call, the tool message's content)."""
    # Its own id each time: a follow-up keeps the conversation's history, and providers refuse an id given twice.
    # Nine letters or digits: the strictest providers' rule for tool call ids.
    look_id = uuid.uuid4().hex[:9]
    call = {"id": look_id, "name": "computer_use", "arguments": json.dumps({"title": title, "code": code})}
    return call, {"tool_call_id": look_id, "content": content}
