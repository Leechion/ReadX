"""Check a single explicit macOS .txt destination against TextEdit's own AX tree.

Only use observations already shared with the agent. Never open a path from a request or a window.
"""
import ast
import copy
import json
import posixpath
import re
import sys
import unicodedata
from collections.abc import Iterator
from pathlib import PurePosixPath
from urllib.parse import unquote

from .element_labels import MAX_TEXT, result_text
from .quoted_text import closed_quotes
from .task_outcome import only_actions

_GUIDANCE = (
    "If using macOS TextEdit, use plain text (check Format first). Preserve the exact case of the requested "
    "text and check it in the editor before saving. In Save, use Cmd+Shift+G to go to the parent "
    "folder, confirm the folder and enter only the basename in Save As. After Save read the window "
    "with view='tree', full=True. Check the Document: file URL including its extension and the body. "
    "A title or a changed screen alone proves nothing. On permission denial stop and ask for a writable "
    "folder. Never retry, elevate privileges or choose a different destination on your own."
)
_PATH = re.compile(r"""(?:(?<![a-zA-Z0-9_./~])~|(?<![a-zA-Z0-9_.:/]))/(?:[^/\n"'`<>，。；！？]+/)*?[^/\n"'`<>，。；！？]+?\.txt(?![a-zA-Z0-9_/]|\.\w)""", re.I)
_RUN = re.compile(r"""(?:(?!//)[^\n"'`<>，。；！？])+/?""")  # no path goes over a double slash
_END = re.compile(r"(?<!/)\.txt(?![a-zA-Z0-9_/]|\.\w)", re.I)
# 桌面/demo.txt is on the desktop, and 新建文稿/Users/kai/a.txt has a full path: either place is right.
_FOLDERS = {"桌面": "Desktop", "文稿": "Documents", "文档": "Documents", "下载": "Downloads", "图片": "Pictures"}
_FOLDER = re.compile(rf"(?:[^一-龥]|[到至在于入进为建])?({'|'.join(_FOLDERS)})")  # not the end of a name such as 项目文档
_WRITE = re.compile(r"新建|创建|写入|保存|存储|另存|\b(?:save|write|create)\b", re.I)
_APP = re.compile(r"""App: ["'](?:文本编辑|TextEdit)["']""")
_SHEET = re.compile(r"(?m)^[+~]?[ \t]*\d+ (?:表单|sheet) (?:保存|存储|Save)(?:,|$)")
_ALERT = re.compile(r"(?m)^[+~]?[ \t]*\d+ (?:表单|sheet) (?:\(reports focus\) )?(?:警告|Alert)(?:,|$)")
_DENIED = re.compile(r"未能将文稿.*(?:没有权限|无权)|(?:could not|couldn.t|can.t|cannot) be saved.*permission", re.I)
_DOCUMENT = re.compile(r"(?m)^[+~]?[ \t]*\d+ standard window .*?, Document: file://(/[^\n]*?)(?:, Actions:|$)")


_QUOTED = r"[“\"`「](?P<words>[^”\"`」\n]+)[”\"`」]"
_QUOTE = re.compile(r"[“\"`「](?P<words>[^”\"`」\n]+)(?P<closed>[”\"`」]?)")
_MARK = re.compile(r"(?=[“\"`「])")
_BODY = re.compile(r"(?:写入|内容为|\bwrite)\s*(?:[：:]\s*)?" + _MARK.pattern, re.I)
_PLAIN = re.compile(r"写入[ \t]+(?P<words>[a-zA-Z0-9]+(?: [a-zA-Z0-9]+)*)[ \t]*(?:并保存|[。！]|$)")
# A plain list goes on with the next quote: a comma, "and" or the next line, and no other word.
_NEXT = re.compile(r"[\s,，、]*(?:(?:and|和|与|以及)\s*)?(?P<line>(?:then |然后)?(?:on (?:the|a) (?:next|new) line|在?下一行|换行|另起一行)"
                   r"(?:[\s,，:：后再]|write|写入)*)?" + _QUOTED, re.I)
# A quoted button, or a quote with a purpose of its own.
_NAME = re.compile(r"[“\"`「](?:保存|存储|另存为|存储为|save(?: as)?)[”\"`」]|" + _QUOTED.replace("?P<words>", "?:")
                   + r"\s*(?:作为|为|字体|(?:as|font)\b)", re.I)
_LINE_BREAK = r"[ \t,，、;；.。]*\n\s*"
_GAP = r"[\s,，、;；.。]*(?:(?:and|和|与|以及)\s*)?(?:(?<![a-zA-Z0-9])|(?![a-zA-Z0-9]))"
# The driver quotes a value with a comma, and writes several lines as a block under the element.
_EDITOR = re.compile(r"(?m)^[+~]?[ \t]*\d+ (?:文本输入区|text area) \([^\n)]*text-input[^\n)]*\)"
                     r"(?: Value: (\"(?:[^\"\\\n]|\\.)*\"|[^\"\n][^\n]*?(?=, [A-Z][A-Za-z ]*: |$))|[^\n]*\n[+~]?[ \t]*Value:((?:\n[+~]?[ \t]*\| [^\n]*)+))")


def _paths(text: str) -> Iterator[re.Match[str]]:
    """The .txt paths, looked for only where one can still end."""
    for run in _RUN.finditer(text):
        ends = [end.end() for end in _END.finditer(text, *run.span())]
        if ends:
            yield from _PATH.finditer(text, run.start(), ends[-1])


def _is_text(quote: re.Match[str]) -> bool:
    return not _PATH.fullmatch(quote["words"]) and not _NAME.match(quote.string, quote.start("words") - 1)


def _literal_body(request: str) -> re.Pattern[str] | None:
    """The text to write: a plain list of quotes whole and in order, in any other sentence the first quote alone."""
    first = next((quote for _, quote in closed_quotes(_BODY, _QUOTE, request, 0)), None) or _PLAIN.search(request)
    if first is None:
        return None
    listed, end = re.escape(first["words"]), first.end()
    while (more := _NEXT.match(request, end)) and _is_text(more):
        listed += (_LINE_BREAK if more["line"] else _GAP) + re.escape(more["words"])
        end = more.end()
    # Another quote can be text for another place or text to leave out.
    unread = any(_is_text(quote) for _, quote in closed_quotes(_MARK, _QUOTE, request, end))
    return re.compile(re.escape(first["words"]) if unread else listed)


def _places(path: re.Match[str]) -> set[str]:
    folder = _FOLDER.fullmatch(path.string[max(0, path.start() - 3):path.start()])
    written = [path[0], f"~/{_FOLDERS[folder[1]]}{path[0]}"] if folder else [path[0]]
    return {unicodedata.normalize("NFC", posixpath.expanduser(place)) for place in written}


def _shown(value: str) -> str:
    if value.startswith('"'):
        try:
            return str(json.loads(value))
        except ValueError:
            pass  # not the driver's quoting: compared as it is written
    return value


def _editor_text(tree: str) -> str | None:
    match = _EDITOR.search(tree)
    if match is None:
        return None
    if match[2] is None:
        return _shown(match[1])
    return "\n".join(_shown(line.split("| ", 1)[1]) for line in match[2].splitlines()[1:])


class TextEditSave:
    guidance = _GUIDANCE
    revised = False  # the person's later words may have changed the place or the text

    @classmethod
    def requested(cls, mode: str, text: str):
        if sys.platform != "darwin" or mode != "act" or not _WRITE.search(text):
            return None
        paths = list(_paths(text))
        if 1 not in (len({posixpath.expanduser(path[0]) for path in paths}), len({path[0].lstrip("~") for path in paths})):
            return None
        return cls(paths[0][0], set.intersection(*map(_places, paths)), bool(re.search(r"[\u4e00-\u9fff]", text)), text)

    def __init__(self, path: str, places: set[str], chinese: bool, request: str):
        self.path = path  # as the person wrote it
        self.places = places
        self.chinese = chinese
        self.body = _literal_body(request)
        self.shown: str | None = None  # the editor's text beside the last document path
        self.sheet = False
        self.verified = False
        self.blocked = False

    def saw(self, result) -> None:
        text = result_text(result)
        if len(text) > MAX_TEXT or not _APP.search(text):
            return
        if _SHEET.search(text):
            self.sheet = True
            self.verified = False
        if _ALERT.search(text) and _DENIED.search(text) and PurePosixPath(self.path).name in text:
            self.blocked = True
        if match := _DOCUMENT.search(text):
            actual = unicodedata.normalize("NFC", unquote(match[1]))
            # A whole path entered as a filename becomes :Library:demo.txt[.rtf].
            # A single tool call can open and dismiss Save before the first read.
            typed = unicodedata.normalize("NFC", self.path)
            flattened = {path.replace("/", ":") + ending for path in (typed, *self.places) for ending in ("", ".rtf")}
            if PurePosixPath(actual).name in flattened:
                self.sheet = True
            if self.sheet:
                self.verified = actual in self.places
                self.shown = _editor_text(text)

    def _written(self) -> bool:
        return self.body is None or (self.shown is not None and self.body.fullmatch(self.shown) is not None)

    def refusal(self, code: str) -> str | None:
        if self.blocked:
            return "Not run: TextEdit denied this save. Stop and ask the user for a writable folder."
        if self.sheet and not self.verified and len(code) <= 16_000:
            try:
                nodes = ast.walk(ast.parse(code))
            except (SyntaxError, ValueError, RecursionError):
                return None
            for node in nodes:
                if (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)
                        and node.func.attr in {"type_text", "paste"} and node.args
                        and isinstance(node.args[0], ast.Constant)
                        and node.args[0].value in (self.path, *self.places)):
                    return "Not run: use Cmd+Shift+G for the folder and only the filename in Save As."
        return None

    def failure(self) -> str | None:
        if self.blocked:
            return ("没有权限保存到指定位置。请提供一个可写的文件夹。" if self.chinese else
                    "TextEdit denied permission to save here. Please choose a writable folder.")
        if self.revised or not self.sheet:
            return None
        if not self.verified:
            return ("无法确认文件已保存到指定位置。请检查文件夹、文件名和扩展名。" if self.chinese else
                    "Could not verify the save location. Check the folder, filename and extension.")
        if not self._written():
            return ("无法核实正文与要求完全一致，请检查大小写和内容。" if self.chinese else
                    "Could not verify the exact text. Check the content and capitalization.")
        return None

    @property
    def sure_path(self) -> str:
        return "" if self.revised else self.path

    def after(self, change: str, *, saving_forbidden: bool) -> "TextEditSave":
        """The check of the same save once the person has changed the task."""
        if (renamed := TextEditSave.requested("act", change)) is not None:
            return renamed
        changed = copy.copy(self)
        changed.blocked = False
        changed.revised = any((self.revised, saving_forbidden, not only_actions(change)))
        return changed
