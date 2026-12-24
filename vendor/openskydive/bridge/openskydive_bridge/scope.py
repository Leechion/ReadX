"""Which apps the agent may see and use: every app, or in Private mode only the one the user shares."""

import ast
import builtins
import json
from dataclasses import dataclass
from typing import Sequence

from . import app_notes
from .app_notes import AppNotes

COMPUTER = "computer"
# The builtins a step may name; others such as type, getattr and eval reach what the text does not show.
_PLAIN_BUILTINS = frozenset(
    {
        "abs", "all", "any", "bin", "bool", "bytes", "callable", "chr", "dict", "divmod", "enumerate", "filter",
        "float", "frozenset", "hash", "hex", "int", "isinstance", "iter", "len", "list", "map", "max", "min",
        "next", "oct", "ord", "pow", "print", "range", "repr", "reversed", "round", "set", "slice", "sorted",
        "str", "sum", "tuple", "zip",
    }
)
_ERRORS = frozenset(
    name for name, value in vars(builtins).items() if isinstance(value, type) and issubclass(value, BaseException)
)
# ponytail: the bridge's Python lists the builtins; list the worker's instead if its Python is newer.
_OPAQUE = frozenset(dir(builtins)) - _PLAIN_BUILTINS - _ERRORS
# str.format and format_map read attributes and items named inside a string.
_FORMATTERS = frozenset({"format", "format_map"})
# Generator, coroutine, frame and traceback attributes lead to frames, whose globals include computer.
_FRAME_PREFIXES = ("gi_", "cr_", "ag_", "f_", "tb_")
_RULE = (
    "Private mode is on: only the app {app} is shared with you. Get it with computer.app({app}), written exactly "
    "so, and do everything through that handle. Any other use of computer is refused, including desktop "
    "screenshots, other apps and the app list. Imports, classes, class patterns in match, str.format, names that "
    "start with an underscore and builtins such as type and getattr are refused too."
)
_REFUSAL = (
    "Not run: Private mode shares only {app}, and this code could reach past it. Use computer.app({app}) and "
    "nothing else on the screen, with no imports, classes, class patterns, str.format or hidden names."
)


@dataclass(frozen=True)
class EveryApp:
    """The agent may see and use any app and the whole desktop."""

    def refusal(self, code: str) -> str | None:
        return None

    def instructions(self, request: str) -> str:
        return request

    def notes_for(self, notes: AppNotes, request: str, front_app: str) -> dict[str, Sequence[str]]:
        return app_notes.notes_for(notes, request, front_app)


@dataclass(frozen=True)
class OneApp:
    """Private mode: only code that provably stays in this app may run.

    A check of the code text before it runs, not a sandbox: Python may have routes it does not know.
    """

    name: str

    def refusal(self, code: str) -> str | None:
        """Why this code may not run, or None when it keeps to the app."""
        return None if self._keeps_to_app(code) else _REFUSAL.format(app=json.dumps(self.name))

    def instructions(self, request: str) -> str:
        return _RULE.format(app=json.dumps(self.name)) + "\n\n" + request

    def notes_for(self, notes: AppNotes, request: str, front_app: str) -> dict[str, Sequence[str]]:
        """Only the shared app's notes: the agent works in no other app, whatever is in front."""
        return {app: texts for app, texts in notes.items() if texts and app.casefold() == self.name.casefold()}

    def _keeps_to_app(self, code: str) -> bool:
        try:
            tree = ast.parse(code)
        except SyntaxError:
            return False
        bound = {id(node.func.value) for node in ast.walk(tree) if self._binds_app(node)}
        return not any(_reaches_out(node, bound) for node in ast.walk(tree))

    def _binds_app(self, node: ast.AST) -> bool:
        """Whether this is computer.app("<the shared app>"), the one use of computer allowed."""
        match node:
            case ast.Call(
                func=ast.Attribute(value=ast.Name(id="computer"), attr="app"),
                args=[ast.Constant(value=str(name))],
                keywords=[],
            ):
                return name == self.name and name != ""
        return False


def _reaches_out(node: ast.AST, bound: set[int]) -> bool:
    """Whether this one node could reach something other than the shared app."""
    match node:
        # A class pattern reads attributes its class chooses, so the text does not show which.
        case ast.Import() | ast.ImportFrom() | ast.ClassDef() | ast.MatchClass():
            return True
        case ast.Name(id=name):
            return _hidden(name) or name in _OPAQUE or (name == COMPUTER and id(node) not in bound)
        case ast.Attribute(attr=attr):
            return attr.startswith(("_", *_FRAME_PREFIXES)) or attr in _FORMATTERS
        case ast.FunctionDef(name=name) | ast.AsyncFunctionDef(name=name) | ast.arg(arg=name) | ast.keyword(arg=str(name)):
            return _hidden(name)
    return False


def _hidden(name: str) -> bool:
    # A bare _ is the usual throwaway name and holds nothing the code did not put there.
    return name.startswith("_") and name != "_"


Scope = EveryApp | OneApp
