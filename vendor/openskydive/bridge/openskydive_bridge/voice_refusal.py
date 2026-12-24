"""Why a voice provider refused to answer, for the person: read from the provider's own error codes. Its message may name
the account, so that is never shown or logged."""
from __future__ import annotations

from collections.abc import Mapping

NO_CREDIT, TOO_MANY = "no_credit", "too_many_requests"  # also what the run log says
REFUSALS = frozenset({NO_CREDIT, TOO_MANY})
_WAIT = "is limiting your requests. Wait a minute, then say it again."
_WHY = {
    ("openai", NO_CREDIT): "Your OpenAI account has no credit left or reached its spending limit. Check Billing on platform.openai.com.",
    ("openai", TOO_MANY): f"OpenAI {_WAIT}",
    ("openrouter", NO_CREDIT): "Your OpenRouter account has no credit left. Add some at openrouter.ai/settings/credits.",
    ("openrouter", TOO_MANY): f"OpenRouter {_WAIT}",
    ("qwen", NO_CREDIT): "Your Alibaba Cloud account has an unpaid balance. Pay it under Expenses and Costs, then wait a few minutes.",
    ("qwen", TOO_MANY): f"Alibaba Cloud {_WAIT}",
    ("gemini", TOO_MANY): "Your Gemini key reached its quota. Wait a minute, or check its quota and billing in Google AI Studio.",
}
_WAIT_ZH = "暂时限制了请求次数。请等一分钟再说一遍。"
_CHINESE = {
    _WHY["openai", NO_CREDIT]: "你的 OpenAI 账户没有余额了，或已达到消费上限。请在 platform.openai.com 查看 Billing。",
    _WHY["openai", TOO_MANY]: f"OpenAI {_WAIT_ZH}",
    _WHY["openrouter", NO_CREDIT]: "你的 OpenRouter 账户没有余额了。请在 openrouter.ai/settings/credits 充值。",
    _WHY["openrouter", TOO_MANY]: f"OpenRouter {_WAIT_ZH}",
    _WHY["qwen", NO_CREDIT]: "你的阿里云账户已欠费。请在“费用与成本”中付清，等几分钟再试。",
    _WHY["qwen", TOO_MANY]: f"阿里云{_WAIT_ZH}",
    _WHY["gemini", TOO_MANY]: "你的 Gemini 密钥已达到配额。请等一分钟，或在 Google AI Studio 查看配额和账单。",
}
_LIMITED = dict.fromkeys(("rate_limit_exceeded", "slow_down"), TOO_MANY)
# Read 2026-12-23: developers.openai.com/api/docs/guides/error-codes, openrouter.ai/docs/api/reference/errors-and-debugging,
# help.aliyun.com/en/model-studio/error-code-start. OpenAI gives each of its credit and spending codes the type
# ``insufficient_quota``; at Alibaba that code is a request quota.
_CODES: Mapping[str, Mapping[str, str]] = {
    "openai": {**_LIMITED, "insufficient_quota": NO_CREDIT},
    "openrouter": {**_LIMITED, "402": NO_CREDIT, "429": TOO_MANY},
    "qwen": {**dict.fromkeys(("Throttling", "Throttling.RateQuota", "Throttling.AllocationQuota", "insufficient_quota"), TOO_MANY),
             "Arrearage": NO_CREDIT},
}


class Refused(ConnectionError):
    """The provider ended a connection for a reason it named; its text is the kind alone."""


def refusal(provider: str, error: object) -> str:
    """The kind of refusal an ``error`` object names, by its ``code`` or else its ``type``; "" for any other."""
    if not isinstance(error, Mapping):
        return ""
    kinds = _CODES[provider]
    return kinds.get(str(error.get("code"))) or kinds.get(str(error.get("type"))) or ""


def provider_error(provider: str, error: object) -> ConnectionError:
    """What ends a connection whose server sent ``error``."""
    kind = refusal(provider, error)
    return Refused(kind) if kind else ConnectionError("provider error")


def failed_reply(provider: str, response: Mapping | None) -> str:
    """The kind of refusal that ended a reply (its ``response.done``); "" for any other end."""
    if response is None or response.get("status") != "failed":
        return ""
    details = response.get("status_details")
    return refusal(provider, details.get("error") if isinstance(details, Mapping) else None)


def closed_because(error: Exception) -> str:
    """What is said of a connection that ended with ``error``: its kind only, the message may name the request."""
    return str(error) if isinstance(error, Refused) else type(error).__name__


def in_chinese(reason: str) -> str:
    """The same reason for a person who speaks Chinese; any other text as it is."""
    return _CHINESE.get(reason, reason)


def why(provider: str, kind: str) -> str:
    """What the person is told; "" when the provider named no reason they can act on."""
    return _WHY.get((provider, kind), "")
