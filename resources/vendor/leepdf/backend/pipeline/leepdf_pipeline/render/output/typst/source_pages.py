from __future__ import annotations

import os
from pathlib import Path
from typing import Callable

from leepdf_pipeline.foundation.config import fonts
from leepdf_pipeline.render.layout.model.models import RenderBlock
from leepdf_pipeline.render.layout.payload.blocks import build_render_block_payloads
from leepdf_pipeline.render.layout.payload.blocks import finalize_render_blocks_from_payloads
from leepdf_pipeline.render.layout.payload.blocks import resolve_book_annotation_font_targets_from_payloads
from leepdf_pipeline.render.layout.payload.blocks import resolve_book_body_font_target_from_payloads
from leepdf_pipeline.render.layout.payload.render_item import seed_render_fields
from leepdf_pipeline.render.output.typst import block_config as typst_config
from leepdf_pipeline.render.output.typst.fit_helpers import render_block_fit_helpers
from leepdf_base.events import emit_render_page_progress


BuildTypstBlockFn = Callable[[str, RenderBlock], str]


def _prepare_book_render_blocks(
    pages: list[tuple[float, float, list[dict]]],
) -> list[list[RenderBlock]]:
    """先跨全书收集所有页的 payload，统一正文与图注/表注/脚注字号后再产出 RenderBlock。"""
    raw_payloads: list[tuple[list[dict], float]] = []
    for page_width, page_height, translated_items in pages:
        for item in translated_items:
            if "render_protected_text" not in item:
                seed_render_fields(item)
        raw_payloads.append(
            build_render_block_payloads(
                translated_items,
                page_width=page_width,
                page_height=page_height,
            )
        )
    book_body_target = resolve_book_body_font_target_from_payloads(raw_payloads)
    ann_targets = resolve_book_annotation_font_targets_from_payloads(
        raw_payloads,
        book_body_font_target=book_body_target,
    )
    book_caption_target = ann_targets.get("caption")
    book_footnote_target = ann_targets.get("footnote")
    return [
        finalize_render_blocks_from_payloads(
            block_payloads,
            page_text_width_med=page_text_width_med,
            book_body_font_target=book_body_target,
            book_caption_font_target=book_caption_target,
            book_footnote_font_target=book_footnote_target,
        )
        for block_payloads, page_text_width_med in raw_payloads
    ]


def typst_book_prelude(font_family: str) -> list[str]:
    lines = [
        f'#set text(font: "{font_family}", size: {fonts.DEFAULT_FONT_SIZE}pt)',
    ]
    lines.extend(typst_config.typst_package_imports())
    lines.extend(render_block_fit_helpers())
    return lines


def append_overlay_page_source(
    lines: list[str],
    *,
    page_index: int,
    page_count: int,
    page_width: float,
    page_height: float,
    render_blocks: list[RenderBlock],
    block_builder: BuildTypstBlockFn,
) -> None:
    lines.append(f"#set page(width: {page_width}pt, height: {page_height}pt, margin: 0pt, fill: none)")
    for index, block in enumerate(render_blocks):
        block_id = f"p{page_index}_{block.block_id}_{index}"
        lines.append(block_builder(block_id, block))
    if page_index + 1 < page_count:
        lines.append("#pagebreak()")


def append_background_page_source(
    lines: list[str],
    *,
    page_index: int,
    page_count: int,
    source_page_idx: int,
    source_rel: str,
    page_width: float,
    page_height: float,
    render_blocks: list[RenderBlock],
    block_builder: BuildTypstBlockFn,
) -> None:
    lines.append(f"#set page(width: {page_width}pt, height: {page_height}pt, margin: 0pt, fill: none)")
    lines.append(
        f'#place(top + left, dx: 0pt, dy: 0pt, image("{source_rel}", page: {source_page_idx + 1}, width: {page_width}pt))'
    )
    for index, block in enumerate(render_blocks):
        block_id = f"bgp{page_index}_{block.block_id}_{index}"
        lines.append(block_builder(block_id, block))
    if page_index + 1 < page_count:
        lines.append("#pagebreak()")


def build_book_overlay_source_lines(
    page_specs: list[tuple[float, float, list[dict]]],
    *,
    font_family: str,
    block_builder: BuildTypstBlockFn,
) -> list[str]:
    lines = typst_book_prelude(font_family)
    page_count = len(page_specs)
    book_blocks = _prepare_book_render_blocks(page_specs)
    for page_index, (page_width, page_height, _translated_items) in enumerate(page_specs):
        append_overlay_page_source(
            lines,
            page_index=page_index,
            page_count=page_count,
            page_width=page_width,
            page_height=page_height,
            render_blocks=book_blocks[page_index],
            block_builder=block_builder,
        )
        emit_render_page_progress(
            current=page_index + 1,
            total=page_count,
            message=f"正在生成整本 Typst overlay，第 {page_index + 1}/{page_count} 页",
            payload={"render_stage": "whole_book_overlay_source_build", "page_index": page_index},
        )
    return lines


def build_book_background_source_lines(
    source_pdf_path: Path,
    page_specs: list[tuple[int, float, float, list[dict]]],
    *,
    work_dir: Path,
    font_family: str,
    block_builder: BuildTypstBlockFn,
) -> list[str]:
    source_rel = os.path.relpath(source_pdf_path, work_dir)
    lines = typst_book_prelude(font_family)
    page_count = len(page_specs)
    book_blocks = _prepare_book_render_blocks(
        [(w, h, items) for _src_idx, w, h, items in page_specs]
    )
    for page_index, (source_page_idx, page_width, page_height, _translated_items) in enumerate(page_specs):
        append_background_page_source(
            lines,
            page_index=page_index,
            page_count=page_count,
            source_page_idx=source_page_idx,
            source_rel=source_rel,
            page_width=page_width,
            page_height=page_height,
            render_blocks=book_blocks[page_index],
            block_builder=block_builder,
        )
        emit_render_page_progress(
            current=page_index + 1,
            total=page_count,
            message=f"正在生成整本 Typst 背景渲染，第 {page_index + 1}/{page_count} 页",
            payload={"render_stage": "whole_book_background_source_build", "page_index": source_page_idx},
        )
    return lines


__all__ = [
    "BuildTypstBlockFn",
    "append_background_page_source",
    "append_overlay_page_source",
    "build_book_background_source_lines",
    "build_book_overlay_source_lines",
    "typst_book_prelude",
]
