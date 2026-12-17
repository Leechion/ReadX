from __future__ import annotations

import hashlib
import ipaddress
import json
from pathlib import Path
from typing import TYPE_CHECKING, Any
from urllib.parse import urlparse

from retainpdf_translation.core.engine_identity import translation_engine_identity

if TYPE_CHECKING:
    from retainpdf_translation.workflow.execution import TranslationExecutionRequest
    from retainpdf_translation.workflow.execution_plan import TranslationExecutionPlan

_BRIDGE_PROVIDERS = frozenset({"codex", "claude", "kimi", "workbuddy"})


def _is_loopback_base_url(base_url: str) -> bool:
    parsed = urlparse((base_url or "").strip())
    host = (parsed.hostname or "").strip().lower()
    if not host:
        return False
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def canonical_endpoint_identity(*, base_url: str, translation_provider: str = "") -> str:
    """Stable endpoint identifier for checkpoints and caches.

    ReadX exposes CLI and WorkBuddy providers via an ephemeral local loopback
    bridge whose TCP port changes on every retry. Normalize those URLs to a
    stable logical URI so retries and resumes never suffer fingerprint or cache
    invalidation.
    """
    provider = (translation_provider or "").strip().lower()
    if provider in _BRIDGE_PROVIDERS:
        return f"readx-bridge://{provider}"
    if _is_loopback_base_url(base_url) and provider:
        return f"readx-bridge://{provider}"
    return (base_url or "").strip().rstrip("/")


def _sha256_file(path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _sha256_json(payload: object) -> str:
    canonical = json.dumps(
        payload,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
    ).encode("utf-8")
    return hashlib.sha256(canonical).hexdigest()


def build_document_identity(
    *,
    normalized_document_path: Path,
    parameters_sha256: str,
    resume_compatible_sha256: str = "",
) -> dict[str, str]:
    """Bind normalized document bytes to an existing translation parameter identity."""
    doc_sha = _sha256_file(normalized_document_path)
    payload = {
        "normalized_document_sha256": doc_sha,
        "parameters_sha256": parameters_sha256,
    }
    result = {**payload, "fingerprint": _sha256_json(payload)}
    if resume_compatible_sha256:
        result["document_resume_fingerprint"] = _sha256_json(
            {
                "normalized_document_sha256": doc_sha,
                "resume_compatible_sha256": resume_compatible_sha256,
            }
        )
    return result


def build_translation_identity(
    request: TranslationExecutionRequest,
    plan: TranslationExecutionPlan,
) -> dict[str, Any]:
    resolved_policy = dict(vars(plan.policy_config))
    invocation = request.invocation if isinstance(request.invocation, dict) else {}
    translation_provider = str(invocation.get("translation_provider", "") or "").strip().lower()
    stable_base_url = canonical_endpoint_identity(
        base_url=request.base_url,
        translation_provider=translation_provider,
    )
    glossary_payload = [
        {
            "source": entry.source,
            "target": entry.target,
            "level": entry.level,
            "match_mode": entry.match_mode,
            "context": entry.context,
            "note": entry.note,
        }
        for entry in plan.glossary_entries
    ]
    resolved_policy_sha256 = _sha256_json(resolved_policy)
    parameters = {
        "start_page": plan.start,
        "end_page": plan.stop,
        "mode": request.mode,
        "math_mode": request.math_mode,
        "batch_size": max(1, request.batch_size),
        "classify_batch_size": max(1, request.classify_batch_size),
        "skip_title_translation": bool(request.skip_title_translation),
        "model": request.model,
        "base_url": stable_base_url,
        "rule_profile_name": plan.policy_config.rule_profile_name,
        "custom_rules_text": plan.policy_config.custom_rules_text,
        "resolved_policy_sha256": resolved_policy_sha256,
        "context_mode": request.context_mode,
        "glossary_mode": request.glossary_mode,
        "memory_mode": request.memory_mode,
        "translation_engine": translation_engine_identity(mode=request.mode),
        "glossary": glossary_payload,
    }
    if translation_provider:
        parameters["translation_provider"] = translation_provider
    preparation = getattr(plan, "preparation", None)
    preparation_identity = preparation.identity() if preparation is not None else None
    if preparation_identity is not None:
        # 只有开了译前准备才加这个键：off 时参数集合与改动前逐字节相同，
        # 旧 checkpoint 照常续跑。冻结产物的哈希进指纹，产物换了就不能拿旧译文续跑。
        parameters["preparation"] = preparation_identity
    # Provider/model-agnostic structural identity for reuse_completed resumes:
    # allows continuing from completed blocks even after switching provider/model
    # or tuning batch_size/workers following a 402/429/outage failure, while
    # still invalidating resume when glossary, rules, policy, or preparation change.
    resume_compatible = {
        "start_page": plan.start,
        "end_page": plan.stop,
        "mode": request.mode,
        "math_mode": request.math_mode,
        "skip_title_translation": bool(request.skip_title_translation),
        "target_lang": str(getattr(plan.translation_context, "target_lang", "zh-CN") or "zh-CN"),
        "rule_profile_name": plan.policy_config.rule_profile_name,
        "custom_rules_text": plan.policy_config.custom_rules_text,
        "resolved_policy_sha256": resolved_policy_sha256,
        "glossary_mode": request.glossary_mode,
        "glossary": glossary_payload,
    }
    if preparation_identity is not None:
        resume_compatible["preparation"] = preparation_identity
    return build_document_identity(
        normalized_document_path=request.source_json_path,
        parameters_sha256=_sha256_json(parameters),
        resume_compatible_sha256=_sha256_json(resume_compatible),
    )
