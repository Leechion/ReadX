from __future__ import annotations

from leepdf_pipeline.foundation.config import layout
from leepdf_pipeline.render.layout.payload.annotation_font_policy import recover_underfilled_annotation_density
from leepdf_pipeline.render.layout.payload.annotation_font_policy import resolve_book_annotation_font_targets
from leepdf_pipeline.render.layout.payload.annotation_font_policy import unify_annotation_fonts
from leepdf_pipeline.render.layout.payload.block_seed import build_block_payloads
from leepdf_pipeline.render.layout.payload.body_pipeline import apply_body_payload_pipeline
from leepdf_pipeline.render.layout.payload.body_font_policy import resolve_book_body_font_target
from leepdf_pipeline.render.layout.payload.collision import mark_adjacent_collision_risk
from leepdf_pipeline.render.layout.payload.emit import emit_render_blocks
from leepdf_pipeline.render.layout.model.models import RenderBlock
from leepdf_pipeline.render.layout.payload.render_item import seed_render_fields
from leepdf_pipeline.render.layout.payload.reading_sort import sort_payloads_by_reading_order
from leepdf_pipeline.render.layout.typography_memory.learning import observe_payload_typography


def finalize_render_blocks_from_payloads(
    block_payloads: list[dict],
    *,
    page_text_width_med: float,
    book_body_font_target: float | None = None,
    book_caption_font_target: float | None = None,
    book_footnote_font_target: float | None = None,
) -> list[RenderBlock]:
    ordered_payloads = sort_payloads_by_reading_order(block_payloads)
    apply_body_payload_pipeline(
        ordered_payloads,
        page_text_width_med=page_text_width_med,
        book_body_font_target=book_body_font_target,
    )
    if layout.FONT_UNIFY_MODE != "off":
        unify_annotation_fonts(
            ordered_payloads,
            book_caption_font_target=book_caption_font_target,
            book_footnote_font_target=book_footnote_font_target,
        )
    recover_underfilled_annotation_density(ordered_payloads)
    mark_adjacent_collision_risk(ordered_payloads)
    observe_payload_typography(ordered_payloads)
    return emit_render_blocks(block_payloads)


def build_render_blocks(
    translated_items: list[dict],
    *,
    page_width: float | None = None,
    page_height: float | None = None,
    book_body_font_target: float | None = None,
    book_caption_font_target: float | None = None,
    book_footnote_font_target: float | None = None,
) -> list[RenderBlock]:
    for item in translated_items:
        # 已经过 prepare_render_payloads_by_page 的 item 不能再 seed：那一步把翻译组的
        # 整段译文按框切好 / 合并进了 render_protected_text，这里再 seed 一遍会按
        # 「组成员取整组译文」重算，每个成员框里都画一遍整段（摘要重复三遍）。
        if "render_protected_text" not in item:
            seed_render_fields(item)
    block_payloads, page_text_width_med = build_block_payloads(
        translated_items,
        page_width=page_width,
        page_height=page_height,
    )
    return finalize_render_blocks_from_payloads(
        block_payloads,
        page_text_width_med=page_text_width_med,
        book_body_font_target=book_body_font_target,
        book_caption_font_target=book_caption_font_target,
        book_footnote_font_target=book_footnote_font_target,
    )


def build_render_block_payloads(
    translated_items: list[dict],
    *,
    page_width: float | None = None,
    page_height: float | None = None,
) -> tuple[list[dict], float]:
    del page_height
    return build_block_payloads(translated_items, page_width=page_width)


def resolve_book_body_font_target_from_payloads(page_payloads: list[tuple[list[dict], float]]) -> float | None:
    if layout.FONT_UNIFY_MODE == "off":
        return None
    return resolve_book_body_font_target(page_payloads)


def resolve_book_annotation_font_targets_from_payloads(
    page_payloads: list[tuple[list[dict], float]],
    *,
    book_body_font_target: float | None = None,
) -> dict[str, float]:
    if layout.FONT_UNIFY_MODE == "off":
        return {}
    return resolve_book_annotation_font_targets(
        page_payloads,
        book_body_font_target=book_body_font_target,
    )
