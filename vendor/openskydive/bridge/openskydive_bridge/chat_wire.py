"""A model behind a chat-completions server on this computer (Qwen4 on mlx-vlm) as the brain's ``BrainWire``."""

from __future__ import annotations

import asyncio
import ipaddress
import json
from collections.abc import AsyncIterator, Mapping
from dataclasses import dataclass, field

import httpx

from .brain_port import Reply
from .failure import message_in
from .model_config import CUSTOM_BASE_VARIABLE, CUSTOM_KEY_VARIABLE, MODEL_VARIABLE, ConfigError
from .redact import Redactor

ONLY_HERE = (f"{CUSTOM_BASE_VARIABLE} must be the address of a model server on this computer, such as "
             "http://127.0.0.1:18094/v1: with this option, pictures and window text stay on this computer.")
NOT_RUNNING = ("No model server answers at {place}. Start it, wait until it has loaded the model, then try again; or "
               f"correct {CUSTOM_BASE_VARIABLE}.")
REFUSED = "The local model server refused the request ({status})."
BROKE_OFF = "The local model server stopped before its answer was complete."
MAX_PIXELS = 900 ** 2  # the largest picture this model was measured with, about 800 tokens
MAX_TOKENS = 2048  # a steps call of 16 actions fits; with thinking on, thoughts alone used this up
SETTINGS = {
    "temperature": 0, "max_tokens": MAX_TOKENS, "max_pixels": MAX_PIXELS, "enable_thinking": False,
    "stream": True,  # mlx-vlm stops generating when the client leaves only while it streams
    "stream_options": {"include_usage": True}}
REASON_KEEP = 300
QUOTE = 12  # characters in a row shared with the conversation that make a server's reason a quote of it


class ModelNotRunning(RuntimeError):
    """Nothing listens at the server's address."""


class ModelRefused(RuntimeError):
    """The server answered the request with an HTTP error: the same request would fail again."""


class ConnectionClosedByModel(ConnectionError):
    """An accepted request ended without a whole answer. LiveBrain retries, from a shorter record, on this name."""


@dataclass
class _Turn:
    """The assistant's turn, put together from the stream's events."""

    text: str = ""
    calls: dict[int, dict] = field(default_factory=dict)
    finish: str | None = None
    input_tokens: int = 0

    def add(self, event: dict) -> None:
        self.input_tokens = (event.get("usage") or {}).get("prompt_tokens") or self.input_tokens
        for choice in event.get("choices") or []:
            self.finish = choice.get("finish_reason") or self.finish
            self._delta(choice.get("delta") or {})

    def _delta(self, delta: dict) -> None:
        self.text += delta.get("content") or ""
        for piece in delta.get("tool_calls") or []:
            self._call(piece)

    def _call(self, piece: dict) -> None:
        call = self.calls.setdefault(piece["index"], {"id": "", "type": "function",
                                                              "function": {"name": "", "arguments": ""}})
        function = piece.get("function") or {}
        call["id"] = piece.get("id") or call["id"]
        call["function"]["name"] = function.get("name") or call["function"]["name"]
        call["function"]["arguments"] += function.get("arguments") or ""

    def message(self, place: int) -> dict:
        """The turn as the conversation keeps it. A reply cut at its limit keeps no calls: one may lack arguments."""
        calls = [] if self.finish == "length" else [self.calls[i] for i in sorted(self.calls)]
        for n, call in enumerate(calls):
            call["id"] = call["id"] or f"call_{place}_{n}"
        return {"role": "assistant", "content": self.text, **({"tool_calls": calls} if calls else {})}


class ChatWire:
    """One conversation that only grows at its end, so the server's prompt cache can reuse what it has read."""

    # Unmeasured: 15.4k tokens fit the server's default memory reserve and 16.2k did not; each new picture also makes
    # mlx-vlm read the whole conversation again (its cache key covers all pictures), 1-2k tokens per second.
    reopen_at = 12_000
    pictures_at = 6  # unmeasured: about 5k tokens of pictures, which with the prompt and trees nears reopen_at

    def __init__(self, env: Mapping[str, str]) -> None:
        self._url = _endpoint((env.get(CUSTOM_BASE_VARIABLE) or "").strip())
        self.model = (env.get(MODEL_VARIABLE) or "").strip()
        if not self.model:
            raise ConfigError(f"Set {MODEL_VARIABLE} to the model's name on the local server (mlx-vlm: the weights folder).")
        self._headers = _authorization((env.get(CUSTOM_KEY_VARIABLE) or "").strip())
        self._redactor = Redactor.from_env(env)
        self._messages: list[dict] = []
        self._tools: list[dict] = []

    async def open(self, instructions: str, tools: tuple[dict, ...]) -> None:
        self._messages = [{"role": "system", "content": instructions}]
        self._tools = [{"type": "function", "function": tool} for tool in tools]

    async def text(self, text: str) -> None:
        self._messages.append({"role": "user", "content": text})

    async def output(self, call_id: str, text: str) -> None:
        self._messages.append({"role": "tool", "tool_call_id": call_id, "content": text})

    async def picture(self, b64: str) -> None:
        # mlx-vlm takes pictures from user messages only; in a tool message it drops them.
        kind = "jpeg" if b64.startswith("/9j/") else "png"
        self._messages.append({"role": "user", "content": [
            {"type": "image_url", "image_url": {"url": f"data:image/{kind};base64,{b64}"}}]})

    async def reply(self, timeout: float) -> Reply:
        async with asyncio.timeout(timeout):
            turn = await self._ask()
        message = turn.message(len(self._messages))
        self._messages.append(message)
        calls = [{"id": c["id"], "name": c["function"]["name"], "args": _arguments(c["function"]["arguments"])}
                 for c in message.get("tool_calls", [])]
        return Reply(text=turn.text.strip(), calls=calls, input_tokens=turn.input_tokens)

    async def close(self) -> None:
        self._messages = []

    async def _ask(self) -> _Turn:
        body = {"model": self.model, "messages": self._messages, "tools": self._tools, **SETTINGS}
        try:
            # trust_env=False: a proxy named in the environment would take the pictures off this computer.
            async with (httpx.AsyncClient(trust_env=False, follow_redirects=False, timeout=None) as client,
                        client.stream("POST", self._url, json=body, headers=self._headers) as response):
                if not response.is_success:
                    refusal = REFUSED.format(status=response.status_code)
                    raise ModelRefused(self._because(refusal, _parsed(await response.aread())))
                return await self._turn(response)
        except httpx.ConnectError:
            raise ModelNotRunning(NOT_RUNNING.format(place=self._url.netloc.decode())) from None
        except httpx.TransportError:
            raise ConnectionClosedByModel(BROKE_OFF) from None

    async def _turn(self, response: httpx.Response) -> _Turn:
        turn = _Turn()
        async for event in _events(response):
            if event.get("error"):
                raise ConnectionClosedByModel(self._because(BROKE_OFF, event))
            turn.add(event)
        if turn.finish is None:
            raise ConnectionClosedByModel(BROKE_OFF)
        return turn

    def _because(self, sentence: str, body: object) -> str:
        """The sentence with the server's reason, left out when it repeats part of the conversation."""
        reason = self._redactor.scrub(message_in(body))[:REASON_KEEP]
        return sentence if not reason or _quotes(reason, self._messages) else f"{sentence} {reason}"


def _endpoint(base: str) -> httpx.URL:
    """The chat address, read by the client that connects to it, so both agree on the host."""
    try:
        url = httpx.URL(base)
        host = "127.0.0.1" if url.host == "localhost" else url.host  # no name lookup decides where pictures go
        if url.scheme in ("http", "https") and not url.userinfo and ipaddress.ip_address(host).is_loopback:
            return url.copy_with(host=host, path=url.path.rstrip("/") + "/chat/completions")
    except (httpx.InvalidURL, ValueError):
        pass
    raise ConfigError(ONLY_HERE)


def _authorization(key: str) -> dict[str, str]:
    if not (key.isascii() and key.isprintable()):
        raise ConfigError(f"{CUSTOM_KEY_VARIABLE} contains a character that a key cannot have.")
    return {"Authorization": f"Bearer {key}"} if key else {}


async def _events(response: httpx.Response) -> AsyncIterator[dict]:
    """The stream's JSON events. Lines end at a newline only: httpx's own reader also cuts at U+2028 inside a text."""
    rest = b""
    async for chunk in response.aiter_bytes():
        *lines, rest = (rest + chunk).split(b"\n")
        for line in lines:
            data = line.removeprefix(b"data:").strip()
            if line.startswith(b"data:") and data != b"[DONE]":
                yield json.loads(data)


def _arguments(text: str) -> dict:
    args = _parsed(text or "{}")
    return args if isinstance(args, dict) else {}


def _parsed(text: str | bytes) -> object:
    try:
        return json.loads(text)
    except ValueError:
        return None


def _quotes(reason: str, messages: list[dict]) -> bool:
    given = json.dumps(messages[1:], ensure_ascii=False)
    return any(reason[i:i + QUOTE] in given for i in range(max(1, len(reason) - QUOTE + 1)))
