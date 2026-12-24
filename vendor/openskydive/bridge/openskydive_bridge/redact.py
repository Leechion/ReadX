"""Keeps model keys, tokens and proxy passwords out of the text the bridge sends and logs."""

import io
import logging
import re
import sys
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import TextIO

from .model_config import KEY_VARIABLES

REDACTED = "[redacted]"
LOG_FORMAT = "%(levelname)s %(name)s: %(message)s"
# ponytail: shorter values are left to the shapes below so a one-letter key cannot blank every
# such letter; lower it if a provider issues keys this short.
MIN_SECRET_LENGTH = 8

# Keys are long and have a digit; shorter or digit-free values are words, shortcuts and settings.
# Every repeat before the value is bounded, so scrubbing stays linear in the length of the text.
_TOKEN = r"(?=[A-Za-z._~+/=-]{0,256}[0-9])[A-Za-z0-9._~+/=-]{16,}"
# Group 1 is kept; the rest of the match is the secret.
_SHAPES = (
    re.compile(rf"(?i)(\bbearer[ \t]+){_TOKEN}"),
    re.compile(r"()(?<![\w-])sk-(?=[A-Za-z_-]{0,256}[0-9])[A-Za-z0-9_-]{16,}"),
    re.compile(rf"(?i)((?<![a-z0-9])(?:[a-z0-9]{{1,32}}[_-]){{0,6}}(?:api)?(?:key|token|secret)[\"']?[ \t]*[=:][ \t]*[\"']?){_TOKEN}"),
    re.compile(r"(://[^/\s:@]+:)[^/\s@]+(?=@)"),
)


@dataclass(frozen=True)
class Redactor:
    """Secrets to replace, longest first so a key that starts with another goes whole."""

    secrets: tuple[str, ...]

    @classmethod
    def from_env(cls, env: Mapping[str, str]) -> "Redactor":
        values = {(env.get(name) or "").strip() for name in KEY_VARIABLES}
        return cls(tuple(sorted((v for v in values if len(v) >= MIN_SECRET_LENGTH), key=len, reverse=True)))

    def scrub(self, text: str) -> str:
        for secret in self.secrets:
            text = text.replace(secret, REDACTED)
        for shape in _SHAPES:
            text = shape.sub(rf"\g<1>{REDACTED}", text)
        return text


def scrub_tree(value: object, scrub: Callable[[str], str]) -> object:
    """A JSON value with every string scrubbed, apart from the pixels of an image block."""
    match value:
        case str():
            return scrub(value)
        case Mapping():
            return {name: item if _is_pixels(value, name) else scrub_tree(item, scrub) for name, item in value.items()}
        case list() | tuple():
            return [scrub_tree(item, scrub) for item in value]
        case _:
            return value


def _is_pixels(block: Mapping[object, object], name: object) -> bool:
    # Pixels are not text: a scrub could only corrupt them, and scanning a 2 MB screenshot takes 50 ms.
    return (name == "data" and block.get("type") == "image") or (name == "preview" and block.get("type") == "confirm")


class ScrubbedStream(io.TextIOBase):
    """A text stream that scrubs each write before passing it on."""

    def __init__(self, stream: TextIO, redactor: Redactor) -> None:
        self._stream = stream
        self._redactor = redactor

    def write(self, text: str) -> int:
        # ponytail: each write is scrubbed alone, so a key split across two writes would pass;
        # buffer to line ends if a writer ever splits one.
        self._stream.write(self._redactor.scrub(text))
        return len(text)

    def flush(self) -> None:
        self._stream.flush()

    def fileno(self) -> int:
        return self._stream.fileno()

    @property
    def encoding(self) -> str:
        return self._stream.encoding


def scrub_stderr(redactor: Redactor) -> None:
    """Scrub every Python-level write to stderr and send log records there."""
    if sys.platform == "win32" and isinstance(sys.stderr, io.TextIOWrapper):
        sys.stderr.reconfigure(encoding="utf-8", errors="backslashreplace")
    sys.stderr = ScrubbedStream(sys.stderr, redactor)
    logging.basicConfig(stream=sys.stderr, level=logging.INFO, format=LOG_FORMAT, force=True)
