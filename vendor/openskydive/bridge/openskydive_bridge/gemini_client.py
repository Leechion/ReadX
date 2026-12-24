"""openJiuwen's OpenAI client for Gemini's OpenAI-compatible endpoint: each tool call's thought signature goes back.

Gemini 3 and 4 put ``extra_content.google.thought_signature`` on each tool call and refuse, with HTTP 400, a later
request that sends the call without it. openJiuwen's ``ToolCall`` has no field for it, so this client keeps each
call's ``extra_content`` by call id as replies are parsed and puts it back on that call in the next requests. A call
Google did not make (the bridge's first look) goes with the placeholder signature Google names for such calls.
"""

from collections import OrderedDict
from collections.abc import Iterable, Iterator
from typing import TypedDict, cast

from openai.types.chat import ChatCompletion, ChatCompletionChunk, ChatCompletionMessageToolCallUnion
from openai.types.chat.chat_completion_chunk import ChoiceDeltaToolCall
from openjiuwen.core.foundation.llm import (AssistantMessage, AssistantMessageChunk, ModelClientConfig,
                                           ModelRequestConfig, OpenAIModelClient)
from openjiuwen.core.foundation.llm.output_parsers.output_parser import BaseOutputParser

from .model_config import GEMINI_CLIENT

# ponytail: the newest 512 calls' signatures, against one task's 40 model calls at most. An older call goes back
# unsigned, which Google accepts for an earlier turn (2026-12-20). Delete this module once openJiuwen keeps
# extra_content itself (https://github.com/openJiuwen-ai/agent-core/pull/78): the strict xfail in
# tests/test_gemini_signatures.py then passes.
KEPT = 512
# Google's placeholder for a call it did not make (its thought-signatures FAQ, read 2026-12-22): the bridge's own
# first look (first_look.py) goes in the history as a call, and an unsigned call in the current turn gets HTTP 400.
PLACEHOLDER = "skip_thought_signature_validator"
# How many of the calls Google made are remembered as its own (ids only), so an older unsigned one is not taken for
# one the bridge made.
MADE_KEPT = 8 * 512
# What Google puts under a tool call's extra_content: {"google": {"thought_signature": "..."}}, a JSON object.
ExtraContent = dict[str, object]


class _SentCall(TypedDict, total=False):
    """A tool call in the request openJiuwen builds, as far as this client reads and writes it."""
    id: str
    extra_content: ExtraContent


class _SentMessage(TypedDict, total=False):
    role: str
    tool_calls: list[_SentCall]


class GeminiOpenAIClient(OpenAIModelClient):
    # openJiuwen registers the class under this name when it is defined, so import this module before the model.
    __client_name__ = [GEMINI_CLIENT]

    def __init__(self, model_config: ModelRequestConfig, model_client_config: ModelClientConfig):
        super().__init__(model_config, model_client_config)
        self._signed: OrderedDict[str, ExtraContent] = OrderedDict()
        self._made: OrderedDict[str, None] = OrderedDict()

    def _keep(self, calls: Iterable[ChatCompletionMessageToolCallUnion | ChoiceDeltaToolCall] | None) -> None:
        for call in calls or ():
            if call.id is not None:
                self._made[call.id] = None
                self._made.move_to_end(call.id)
            # The OpenAI SDK keeps the fields it has no name for, extra_content among them, in model_extra.
            extra = (call.model_extra or {}).get("extra_content")
            if call.id is not None and isinstance(extra, dict):
                self._signed[call.id] = extra
                self._signed.move_to_end(call.id)
        while len(self._signed) > KEPT:
            self._signed.popitem(last=False)
        while len(self._made) > MADE_KEPT:
            self._made.popitem(last=False)

    async def _parse_response(self, response: ChatCompletion, parser: BaseOutputParser | None) -> AssistantMessage:
        self._keep(response.choices[0].message.tool_calls if response.choices else None)
        return await super()._parse_response(response, parser)

    def _parse_stream_chunk(self, chunk: ChatCompletionChunk) -> AssistantMessageChunk | None:
        for choice in chunk.choices or ():
            self._keep(choice.delta.tool_calls)
        return super()._parse_stream_chunk(chunk)

    def _build_request_params(self, **kwargs: object) -> dict[str, object]:
        params = super()._build_request_params(**kwargs)
        # openJiuwen's own request shape: the parent builds params["messages"] as these dicts.
        for call in _assistant_calls(cast(list[_SentMessage], params["messages"])):
            call_id = call.get("id", "")
            if call_id in self._signed:
                call["extra_content"] = self._signed[call_id]
            elif call_id not in self._made:  # a call the bridge made, not Google
                call["extra_content"] = {"google": {"thought_signature": PLACEHOLDER}}
        return params


def _assistant_calls(messages: list[_SentMessage]) -> Iterator[_SentCall]:
    for message in messages:
        if message.get("role") == "assistant":
            yield from message.get("tool_calls") or ()
