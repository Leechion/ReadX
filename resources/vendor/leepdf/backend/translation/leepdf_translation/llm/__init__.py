from __future__ import annotations

from importlib import import_module


_EXPORTS = {
    "DEFAULT_API_KEY_ENV": ("leepdf_translation.llm.shared.provider_runtime", "DEFAULT_API_KEY_ENV"),
    "DEFAULT_BASE_URL": ("leepdf_translation.llm.shared.provider_runtime", "DEFAULT_BASE_URL"),
    "DEFAULT_MODEL": ("leepdf_translation.llm.shared.provider_runtime", "DEFAULT_MODEL"),
    "build_headers": ("leepdf_translation.llm.shared.provider_runtime", "build_headers"),
    "build_messages": ("leepdf_translation.llm.shared.prompt_building", "build_messages"),
    "build_single_item_fallback_messages": (
        "leepdf_translation.llm.shared.prompt_building",
        "build_single_item_fallback_messages",
    ),
    "chat_completions_url": ("leepdf_translation.llm.shared.provider_runtime", "chat_completions_url"),
    "extract_json_text": ("leepdf_translation.llm.shared.response_parsing", "extract_json_text"),
    "extract_pdf_preview_text": ("leepdf_translation.llm.domain_context", "extract_pdf_preview_text"),
    "get_api_key": ("leepdf_translation.llm.shared.provider_runtime", "get_api_key"),
    "get_session": ("leepdf_translation.llm.shared.provider_runtime", "get_session"),
    "infer_domain_context": ("leepdf_translation.llm.domain_context", "infer_domain_context"),
    "infer_domain_context_from_preview_text": (
        "leepdf_translation.llm.domain_context",
        "infer_domain_context_from_preview_text",
    ),
    "normalize_base_url": ("leepdf_translation.llm.shared.provider_runtime", "normalize_base_url"),
    "request_chat_content": ("leepdf_translation.llm.shared.provider_runtime", "request_chat_content"),
    "save_domain_context": ("leepdf_translation.llm.domain_context", "save_domain_context"),
    "translate_batch": ("leepdf_translation.llm.shared.orchestration", "translate_batch"),
    "translate_items_to_text_map": ("leepdf_translation.llm.shared.orchestration", "translate_items_to_text_map"),
}

__all__ = list(_EXPORTS)


def __getattr__(name: str):
    target = _EXPORTS.get(name)
    if target is None:
        raise AttributeError(name)
    module_name, attr_name = target
    module = import_module(module_name)
    value = getattr(module, attr_name)
    globals()[name] = value
    return value
