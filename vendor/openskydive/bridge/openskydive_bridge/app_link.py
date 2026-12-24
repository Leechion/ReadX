"""The socket to the running openSkydive app: where it is, and one connection to it."""

import asyncio
import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, AsyncIterator, Mapping

APP_ID = "dev.thinkflowlab.openskydive"
FILE_NAME = "mcp.json"
FILE_VARIABLE = "OPENSKYDIVE_MCP_FILE"
HOST = "127.0.0.1"
CONNECT_TIMEOUT = 3.0
MAX_LINE = 64 * 1024 * 1024  # a step's answer may carry several screenshots
NOT_AVAILABLE = "openSkydive is not running, or MCP is off in Settings → Privacy and safety"
REFUSED = "openSkydive refused the connection; restart it or turn MCP off and on again in Settings"
GREETING = "hello"
REPLIES = ("accepted", "rejected")
MODE_REPLIES = ("mode_set", "mode_kept")


class AppUnavailable(RuntimeError):
    """The app cannot be reached, whatever the reason."""

    def __init__(self) -> None:
        super().__init__(NOT_AVAILABLE)


class AppRefused(RuntimeError):
    """The app is there but did not greet us: the token it holds is not ours."""

    def __init__(self) -> None:
        super().__init__(REFUSED)


def is_event(message: Mapping[str, Any]) -> bool:
    """Whether this is one of the overlay's events, which every client receives."""
    return message.get("dir") == "event"


def is_step_answer(message: Mapping[str, Any]) -> bool:
    """Whether this is the bridge's answer to one step of a driven task, which only its sender receives."""
    return message.get("dir") == "reply" and isinstance(message.get("id"), str)


def is_reply(message: Mapping[str, Any]) -> bool:
    """Whether this is the app's answer to a run_task, which only its sender receives."""
    return "dir" not in message and message.get("type") in REPLIES


def is_mode_reply(message: Mapping[str, Any]) -> bool:
    """Whether this is the app's answer to a set_mode, which only its sender receives."""
    return "dir" not in message and message.get("type") in MODE_REPLIES


@dataclass(frozen=True)
class Endpoint:
    port: int
    token: str = field(repr=False)


def mcp_file(env: Mapping[str, str], platform: str, home: Path) -> Path:
    """Where the app writes its port and token on this platform."""
    if env.get(FILE_VARIABLE):
        return Path(env[FILE_VARIABLE])
    if platform == "darwin":
        data = home / "Library" / "Application Support"
    elif platform == "win32":
        data = Path(env["APPDATA"]) if env.get("APPDATA") else home / "AppData" / "Roaming"
    else:
        data = Path(env["XDG_DATA_HOME"]) if env.get("XDG_DATA_HOME") else home / ".local" / "share"
    return data / APP_ID / FILE_NAME


def read_endpoint(path: Path) -> Endpoint:
    """The port and token the app wrote; no usable file means the app is not available."""
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raise AppUnavailable() from None
    port, token = (data.get("port"), data.get("token")) if isinstance(data, dict) else (None, None)
    if type(port) is not int or not 0 < port < 65536 or not isinstance(token, str) or not token:
        raise AppUnavailable()
    return Endpoint(port=port, token=token)


class AppLink:
    """One greeted connection. It is never reopened: when it closes, make another."""

    def __init__(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
        self._reader = reader
        self._writer = writer
        self.closed = False

    @classmethod
    async def open(cls, endpoint: Endpoint, timeout: float = CONNECT_TIMEOUT) -> "AppLink":
        """Connect and give the token; the app says hello if it takes it, and closes if not."""
        try:
            async with asyncio.timeout(timeout):
                reader, writer = await asyncio.open_connection(HOST, endpoint.port, limit=MAX_LINE)
        except (OSError, TimeoutError):
            raise AppUnavailable() from None
        link = cls(reader, writer)
        await link.send({"token": endpoint.token})
        if not await link._greeted(timeout):
            await link.close()
            raise AppRefused()
        return link

    def post(self, message: Mapping[str, Any]) -> None:
        """Hand a message to the connection without waiting for it to go out."""
        self._writer.write(json.dumps(message, ensure_ascii=False, separators=(",", ":")).encode() + b"\n")

    async def send(self, message: Mapping[str, Any]) -> None:
        if self.closed:
            raise AppUnavailable()
        try:
            self.post(message)
            await self._writer.drain()
        except OSError:
            await self.close()
            raise AppUnavailable() from None

    async def messages(self) -> AsyncIterator[dict[str, Any]]:
        """Every event and reply the app sends, in order, until the connection ends."""
        try:
            while line := await self._read_line():
                message = _message(line)
                if message is not None:
                    yield message
        finally:
            await self.close()

    async def close(self) -> None:
        if self.closed:
            return
        self.closed = True
        self._writer.close()
        try:
            await self._writer.wait_closed()
        except OSError:
            pass

    async def _greeted(self, timeout: float) -> bool:
        try:
            async with asyncio.timeout(timeout):
                first = _message(await self._read_line())
        except TimeoutError:
            return False
        return first is not None and "dir" not in first and first.get("type") == GREETING

    async def _read_line(self) -> bytes:
        try:
            return await self._reader.readline()
        except (OSError, ValueError):
            return b""


def _message(line: bytes) -> dict[str, Any] | None:
    try:
        data = json.loads(line)
    except ValueError:
        return None
    return data if isinstance(data, dict) else None
