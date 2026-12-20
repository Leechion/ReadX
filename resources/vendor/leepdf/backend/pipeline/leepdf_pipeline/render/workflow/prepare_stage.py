"""渲染准备阶段：与翻译并行，提前做与译文无关的渲染准备。

``python -m leepdf_pipeline.render.workflow.prepare_stage --spec render-prepare.spec.json``
（Rust 在启动翻译阶段时一并拉起，进入渲染阶段前等它收尾；失败不影响任务）。

只做输入在翻译前就能确定的步骤：页面分析、渲染源底子（去隐藏文字层）、障碍物扫描
（rpr_fit）、PDF 结构画像（要完整版式 payload 的路线）。输入按渲染阶段同样的推导算——
翻译前的条目（同一份 document.v1、同一个抽取函数，翻译只往条目里加译文）、
resolve_effective_render_mode、select_translated_pages、页码范围——渲染阶段用指纹核对，
猜错只是没命中、照常现做。底色 / 字色与按框去文字依赖翻译结果（哪些块最终有译文），不在
这里做。

与渲染进程同时做同一步时由步骤锁互斥：后到的一方等前一方做完再读缓存。
"""

from __future__ import annotations

import argparse
import json
import time
from pathlib import Path

from leepdf_base.output_layout import ARTIFACTS_DIR_NAME
from leepdf_pipeline.foundation.shared.stage_specs import RenderPrepareStageSpec
from leepdf_pipeline.render.prepare.obstacle_scan import run_obstacle_scan
from leepdf_pipeline.render.prepare.page_analysis import run_page_analysis
from leepdf_pipeline.render.prepare.pdf_structure_profile import pdf_structure_profile_builder
from leepdf_pipeline.render.prepare.routes import route_prepare_needs
from leepdf_pipeline.render.prepare.source_base import run_source_base
from leepdf_pipeline.render.prepare.store import PREPARE_DIR_NAME
from leepdf_pipeline.render.prepare.store import PrepareStore
from leepdf_pipeline.render.render_plan import plan_pages
from leepdf_pipeline.render.workflow.prewarm_entry import build_source_render_preprocess_pages


def document_path_for_render(translations_dir: Path, *, explicit: Path | None = None) -> Path:
    """渲染阶段读的 document.v1（与 executor 同一约定；步骤指纹含路径，必须一致）。

    explicit：spec 里给的准确位置（Rust 按任务记录写）。以前只按「译文目录的上一级 ocr/normalized/」推算——
    译文被复制进新任务、OCR 文档还在原任务时（重新渲染出的新任务），推算落到新任务下空的 ocr/，rpr_fit 找不到
    文档、回退 Typst。渲染准备和渲染两边都从各自的 spec 拿到同一个路径。
    """
    if explicit is not None:
        return Path(explicit)
    return Path(translations_dir).parent / "ocr" / "normalized" / "document.v1.json"


def run_render_prepare(
    *,
    source_pdf_path: Path,
    translations_dir: Path,
    start_page: int,
    end_page: int,
    render_mode: str,
    render_engine: str,
    math_mode: str = "direct_typst",
    document_path: Path | None = None,
) -> dict[str, object]:
    started = time.perf_counter()
    prepare_dir = Path(translations_dir).parent / ARTIFACTS_DIR_NAME / PREPARE_DIR_NAME
    store = PrepareStore(prepare_dir)
    document_path = document_path_for_render(translations_dir, explicit=document_path)
    pages = build_source_render_preprocess_pages(
        source_json_path=document_path,
        start_page=start_page,
        end_page=end_page,
        math_mode=math_mode,
    )
    report: dict[str, object] = {"steps": {}}
    if not pages:
        report["skipped"] = "no_pages"
        return report
    # 与 build_render_plan 同一份推导（渲染阶段从磁盘读到的就是这些条目加上译文）；
    # 只有 auto 模式才拿条目探测渲染模式。
    selected, effective_render_mode = plan_pages(
        source_pdf_path=source_pdf_path,
        pages=pages,
        mode_probe_pages=pages if render_mode == "auto" else None,
        start_page=start_page,
        end_page=end_page,
        render_mode=render_mode,
    )
    # 与 executor.execute_render_plan 相同的页码范围。
    start = max(0, start_page)
    stop = max(selected) if end_page < 0 else end_page
    needs = route_prepare_needs(render_engine)
    steps: dict[str, object] = {}

    def timed(name: str, fn):
        step_started = time.perf_counter()
        try:
            result = fn()
            steps[name] = {"seconds": round(time.perf_counter() - step_started, 3), **(result or {})}
        except Exception as exc:  # noqa: BLE001 - 提前准备失败不影响渲染（渲染阶段会现做）
            steps[name] = {"error": f"{type(exc).__name__}: {exc}"}
            print(f"render prepare: {name} failed {type(exc).__name__}: {exc}", flush=True)
            return None
        return result

    if needs.obstacle_scan:
        timed(
            "obstacle_scan",
            lambda: {"hit": run_obstacle_scan(store, source_pdf_path=source_pdf_path, document_path=document_path).hit},
        )
    analysis_box: list = []

    def analyse():
        analysis, record = run_page_analysis(
            store, source_pdf_path=source_pdf_path, translated_pages=selected, start_page=start, end_page=stop
        )
        analysis_box.append(analysis)
        return {"hit": record.hit}

    timed("page_analysis", analyse)
    if analysis_box:
        strip_hidden_text = bool(
            effective_render_mode != "overlay" and analysis_box[0].hidden_text_strip_page_indices
        )
        timed(
            "source_base",
            lambda: {
                "hit": run_source_base(
                    store,
                    source_pdf_path=source_pdf_path,
                    strip_hidden_text=strip_hidden_text,
                    start_page=start,
                    end_page=stop,
                )[1].hit
            },
        )
    if needs.payload_layout:
        builder = pdf_structure_profile_builder(prepare_dir)
        timed("pdf_structure_profile", lambda: (builder(source_pdf_path, selected), {})[1])
    report.update(
        {
            "steps": steps,
            "effective_render_mode": effective_render_mode,
            "pages": len(selected),
            "elapsed_seconds": round(time.perf_counter() - started, 3),
        }
    )
    return report


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Prepare render inputs that do not depend on the translation.")
    parser.add_argument("--spec", type=Path, required=True, help="Path to render-prepare stage spec JSON.")
    args = parser.parse_args(argv)
    spec = RenderPrepareStageSpec.load(args.spec)
    report = run_render_prepare(
        source_pdf_path=spec.inputs.source_pdf,
        translations_dir=spec.inputs.translations_dir,
        start_page=spec.params.start_page,
        end_page=spec.params.end_page,
        render_mode=spec.params.render_mode,
        render_engine=spec.params.engine,
        math_mode=spec.params.math_mode,
        document_path=spec.inputs.source_json,
    )
    print(f"render prepare: {json.dumps(report, ensure_ascii=False)}", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
