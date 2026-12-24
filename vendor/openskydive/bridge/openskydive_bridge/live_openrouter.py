"""GPT Realtime through OpenRouter: OpenAI's Realtime protocol relayed as it is, billed to ``OPENROUTER_API_KEY``.

OpenRouter refuses to transcribe a session's input (its realtime guide, read 2026-12-22), and no call counts without the
user's words. Each committed sentence therefore also goes to its transcription endpoint, and the call waits for that answer.
Both requests name OpenAI as the only provider OpenRouter may use.
"""
import asyncio
import base64
import io
import json
import logging
import ssl
import wave
from dataclasses import dataclass
from typing import Awaitable, Callable
from urllib.parse import quote
from urllib.request import HTTPRedirectHandler, HTTPSHandler, Request, build_opener

from .live_openai_realtime import HARMLESS_ERRORS, MODEL, TRANSCRIBE_MODEL, TRANSCRIBE_USD_PER_S, OpenAIRealtime, Reply

log = logging.getLogger(__name__)

ONLY_OPENAI = {"only": ["openai"]}
URL = f"wss://openrouter.ai/api/alpha/realtime?model=openai/{MODEL}&provider={quote(json.dumps(ONLY_OPENAI))}"
WORDS_URL = "https://openrouter.ai/api/v1/audio/transcriptions"
MIC_RATE = 16000
WORDS_TIMEOUT_S = 8.0


@dataclass(frozen=True)
class Words:
    text: str
    usd: float


WriteDown = Callable[[str, bytes], Awaitable[Words]]


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *_):
        return None  # the key goes to the address above and nowhere else


def _wav(pcm16_16k: bytes) -> bytes:
    file = io.BytesIO()
    with wave.open(file, "wb") as sound:
        sound.setnchannels(1)
        sound.setsampwidth(2)
        sound.setframerate(MIC_RATE)
        sound.writeframes(pcm16_16k)
    return file.getvalue()


def _estimate(pcm16_16k: bytes) -> float:
    return len(pcm16_16k) / (2 * MIC_RATE) * TRANSCRIBE_USD_PER_S


def _ask(key: str, pcm16_16k: bytes, url: str, prompt: str | None = None) -> Words:
    import certifi  # in the ``live`` extra; the bundled Python has no certificates of its own

    body = {"model": f"openai/{TRANSCRIBE_MODEL}", "provider": ONLY_OPENAI,
            "input_audio": {"data": base64.b64encode(_wav(pcm16_16k)).decode(), "format": "wav"}}
    if prompt is not None:
        body["prompt"] = prompt  # My language, as the speaker's description that OpenAI's own sessions get
    request = Request(url, json.dumps(body).encode(), {"Authorization": "Bearer " + key, "Content-Type": "application/json"})
    https = HTTPSHandler(context=ssl.create_default_context(cafile=certifi.where()))
    with build_opener(_NoRedirect, https).open(request, timeout=WORDS_TIMEOUT_S) as page:
        answer = json.load(page)
    if not isinstance(answer.get("text"), str):
        raise ValueError("no text")
    cost = (answer.get("usage") or {}).get("cost")
    return Words(answer["text"], _estimate(pcm16_16k) if cost is None else float(cost))


async def write_down(key: str, pcm16_16k: bytes, url: str = WORDS_URL, prompt: str | None = None) -> Words:
    return await asyncio.to_thread(_ask, key, pcm16_16k, url, prompt)


class OpenRouterRealtime(OpenAIRealtime):
    name = "openrouter"
    key_variable = "OPENROUTER_API_KEY"
    transcription = None
    language_at_setup = False  # My language goes with each sentence's transcription request (``_words_of``)
    harmless_errors = HARMLESS_ERRORS | {"session_option_ignored"}
    words_wait_s = 3.0  # not measured: a request of its own is slower than OpenAI's transcript in the session
    renew_after_s = 25 * 60.0  # OpenRouter ends a session at 30 minutes

    def __init__(self, env, url=URL, write_down: WriteDown = write_down):
        super().__init__(env, url)
        self._write_down = write_down
        self._sentence = bytearray()  # at most ``live_voice.MAX_SPEECH_S`` of speech
        self._writing: set[asyncio.Task] = set()
        # The words come beside the session: one at a time with its events, or a reply ends before its call is taken.
        self._one_at_a_time = asyncio.Lock()

    async def speech_start(self):
        self._sentence.clear()
        await super().speech_start()

    async def audio(self, pcm16_16k):
        if self.speaking:
            self._sentence += pcm16_16k
        await super().audio(pcm16_16k)

    def _committed(self, turn: Reply):
        task = asyncio.create_task(self._words_of(turn, bytes(self._sentence)))
        self._writing.add(task)
        task.add_done_callback(self._writing.discard)

    def _harmless(self, event):
        # Turns the server cuts by itself would send no sentence whole: only other left out settings are harmless.
        return super()._harmless(event) and "turn_detection" not in str((event.get("error") or {}).get("param"))

    async def receive(self, event):
        async with self._one_at_a_time:
            await super().receive(event)

    async def _go_on_without_words(self, turn: Reply):
        async with self._one_at_a_time:
            await super()._go_on_without_words(turn)

    def _awaits_words(self, turn: Reply) -> bool:
        """Every sentence, call or none: its words come later than OpenAI's, and a "stop" may be in them alone."""
        return not turn.continuation and turn.transcript is None and not turn.gave_up

    async def _words_of(self, turn: Reply, pcm: bytes):
        try:
            if self.language is None:
                words = await self._write_down(self._key(), pcm)
            else:
                words = await self._write_down(self._key(), pcm, prompt=self.language.prompt)
            text, usd = words.text, words.usd
        except Exception as error:  # noqa: BLE001 - its text may name the request; the call is refused as unheard
            log.warning("OpenRouter wrote down no words: %s %s", type(error).__name__, getattr(error, "code", ""))
            text, usd = None, _estimate(pcm)  # it may be billed all the same
        async with self._one_at_a_time:
            await self._heard(turn, text, usd)

    async def close(self):
        writing = [task for task in self._writing if task is not asyncio.current_task()]
        for task in writing:
            task.cancel()
        await asyncio.gather(*writing, return_exceptions=True)
        await super().close()
