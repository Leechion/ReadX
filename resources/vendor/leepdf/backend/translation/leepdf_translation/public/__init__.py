"""Stable translation integration surface for other backend subsystems.

Runtime pipeline, OCR provider, and rendering code should import translation
contracts from this package instead of reaching into translation internals.
Exports are lazy to avoid import cycles between translation and rendering.
"""

from __future__ import annotations

from importlib import import_module


_EXPORTS = {
    "write_translation_debug_index": ("leepdf_translation.artifacts", "write_translation_debug_index"),
    "write_translation_diagnostics": ("leepdf_translation.artifacts", "write_translation_diagnostics"),
    "refresh_translation_qa_after_render": (
        "leepdf_translation.services.quality.qa",
        "refresh_translation_qa_after_render",
    ),
    "blocking_untranslated_items": ("leepdf_translation.artifacts", "blocking_untranslated_items"),
    "enforce_no_blocking_review_errors": ("leepdf_translation.artifacts", "enforce_no_blocking_review_errors"),
    "is_blocking_untranslated": ("leepdf_translation.artifacts.status", "is_blocking_untranslated"),
    "item_final_status": ("leepdf_translation.artifacts.status", "item_final_status"),
    "item_asset_id": ("leepdf_translation.core.item_reader", "item_asset_id"),
    "item_bbox": ("leepdf_translation.core.item_reader", "item_bbox"),
    "item_block_class": ("leepdf_translation.core.item_reader", "item_block_class"),
    "item_block_kind": ("leepdf_translation.core.item_reader", "item_block_kind"),
    "item_content_kind": ("leepdf_translation.core.item_reader", "item_content_kind"),
    "item_effective_role": ("leepdf_translation.core.item_reader", "item_effective_role"),
    "item_is_algorithm_like": ("leepdf_translation.core.item_reader", "item_is_algorithm_like"),
    "item_is_bodylike": ("leepdf_translation.core.item_reader", "item_is_bodylike"),
    "item_is_caption_like": ("leepdf_translation.core.item_reader", "item_is_caption_like"),
    "item_is_footnote_like": ("leepdf_translation.core.item_reader", "item_is_footnote_like"),
    "item_is_metadata_like": ("leepdf_translation.core.item_reader", "item_is_metadata_like"),
    "item_is_plain_text_block": ("leepdf_translation.core.item_reader", "item_is_plain_text_block"),
    "item_is_reference_compatible": ("leepdf_translation.core.item_reader", "item_is_reference_compatible"),
    "item_is_reference_heading_like": ("leepdf_translation.core.item_reader", "item_is_reference_heading_like"),
    "item_is_reference_like": ("leepdf_translation.core.item_reader", "item_is_reference_like"),
    "item_is_textual": ("leepdf_translation.core.item_reader", "item_is_textual"),
    "item_is_title_like": ("leepdf_translation.core.item_reader", "item_is_title_like"),
    "item_layout_role": ("leepdf_translation.core.item_reader", "item_layout_role"),
    "item_normalized_sub_type": ("leepdf_translation.core.item_reader", "item_normalized_sub_type"),
    "item_policy_translate": ("leepdf_translation.core.item_reader", "item_policy_translate"),
    "item_raw_block_type": ("leepdf_translation.core.item_reader", "item_raw_block_type"),
    "item_reading_order": ("leepdf_translation.core.item_reader", "item_reading_order"),
    "item_semantic_role": ("leepdf_translation.core.item_reader", "item_semantic_role"),
    "item_source_text": ("leepdf_translation.core.item_reader", "item_source_text"),
    "item_structure_role": ("leepdf_translation.core.item_reader", "item_structure_role"),
    "item_tags": ("leepdf_translation.core.item_reader", "item_tags"),
    "load_translation_manifest": ("leepdf_translation.core.payload", "load_translation_manifest"),
    "load_translation_manifest_file": ("leepdf_translation.core.payload", "load_translation_manifest_file"),
    "load_translations": ("leepdf_translation.core.payload", "load_translations"),
    "migrate_translations": ("leepdf_translation.core.payload", "migrate_translations"),
    "ensure_translation_template": ("leepdf_translation.core.payload", "ensure_translation_template"),
    "PROTECTED_TOKEN_RE": ("leepdf_translation.core.payload", "PROTECTED_TOKEN_RE"),
    "protect_inline_formulas": ("leepdf_translation.core.payload", "protect_inline_formulas"),
    "re_protect_restored_formulas": ("leepdf_translation.core.payload", "re_protect_restored_formulas"),
    "restore_protected_tokens": ("leepdf_translation.core.payload", "restore_protected_tokens"),
    "TRANSLATION_MANIFEST_FILE_NAME": ("leepdf_translation.core.payload", "TRANSLATION_MANIFEST_FILE_NAME"),
    "translation_manifest_path": ("leepdf_translation.core.payload", "translation_manifest_path"),
    "protected_map_from_formula_map": (
        "leepdf_translation.core.payload.formula_protection",
        "protected_map_from_formula_map",
    ),
    "GlossaryEntry": ("leepdf_translation.core.terms", "GlossaryEntry"),
    "parse_glossary_json": ("leepdf_translation.core.terms", "parse_glossary_json"),
    "extract_text_items": ("leepdf_translation.core.ocr.json_extractor", "extract_text_items"),
    "get_page_count": ("leepdf_translation.core.ocr.json_extractor", "get_page_count"),
    "load_ocr_json": ("leepdf_translation.core.ocr.json_extractor", "load_ocr_json"),
    "build_translation_record": ("leepdf_translation.core.payload.template_records", "build_translation_record"),
    "DEFAULT_BASE_URL": ("leepdf_translation.llm.shared.provider_runtime", "DEFAULT_BASE_URL"),
    "DEFAULT_MODEL": ("leepdf_translation.llm.shared.provider_runtime", "DEFAULT_MODEL"),
    "get_api_key": ("leepdf_translation.llm.shared.provider_runtime", "get_api_key"),
    "normalize_base_url": ("leepdf_translation.llm.shared.provider_runtime", "normalize_base_url"),
    "request_chat_content": ("leepdf_translation.llm.shared.provider_runtime", "request_chat_content"),
    "register_stage_connections": ("leepdf_translation.llm.shared.model_wire", "register_stage_connections"),
    "extract_json_text": ("leepdf_translation.llm.shared.response_parsing", "extract_json_text"),
    "TranslationExecutionRequest": ("leepdf_translation.workflow", "TranslationExecutionRequest"),
    "execute_translation_request": ("leepdf_translation.workflow", "execute_translation_request"),
    "resolve_page_range": ("leepdf_translation.workflow.page_range", "resolve_page_range"),
    "recover_blocking_untranslated_items": (
        "leepdf_translation.services.finalization",
        "recover_blocking_untranslated_items",
    ),
    "translate_items_to_path": ("leepdf_translation.workflow", "translate_items_to_path"),
    "prepare_relocated_translation_copy": (
        "leepdf_translation.workflow.recovery",
        "prepare_relocated_translation_copy",
    ),
    "RevisionOutcome": ("leepdf_translation.workflow.revision", "RevisionOutcome"),
    "RevisionRequest": ("leepdf_translation.workflow.revision", "RevisionRequest"),
    "revise_translation_item": (
        "leepdf_translation.workflow.revision",
        "revise_translation_item",
    ),
    "run_refine_for_render": (
        "leepdf_translation.workflow.refine",
        "run_refine_for_render",
    ),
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
