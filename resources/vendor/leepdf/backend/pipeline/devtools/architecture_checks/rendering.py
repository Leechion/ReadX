from __future__ import annotations

from pathlib import Path

from devtools.architecture_checks.common import PACKAGE_ROOT
from devtools.architecture_checks.common import SCRIPTS_ROOT
from devtools.architecture_checks.common import imported_from_symbols
from devtools.architecture_checks.common import imported_modules
from devtools.architecture_checks.common import module_allowed
from devtools.architecture_checks.common import read_text
from devtools.architecture_checks.common import rel
from devtools.architecture_checks.common import scan_py_files

PIPELINE_ROOT = PACKAGE_ROOT / "runtime" / "pipeline"
RENDERING_ROOT = PACKAGE_ROOT / "render"

RENDER_STAGE_PIPELINE = RENDERING_ROOT / "render_stage.py"
RENDER_EXECUTION_PIPELINE = RENDERING_ROOT / "render_execution.py"
RENDERING_WORKFLOW_ROOT = RENDERING_ROOT / "workflow"
RENDERING_ANALYSIS_ROOT = RENDERING_ROOT / "analysis"
RENDERING_PROFILE_ROOT = RENDERING_ANALYSIS_ROOT / "profile"
RENDERING_ROUTE_ROOT = RENDERING_ANALYSIS_ROOT / "route"
RENDERING_TYPST_ROOT = RENDERING_ROOT / "output" / "typst"
RENDERING_LAYOUT_ROOT = RENDERING_ROOT / "layout"
RENDERING_TEXT_TOKENS = RENDERING_LAYOUT_ROOT / "text_tokens.py"
RENDERING_TEXT_ANALYSIS_ROOT = RENDERING_LAYOUT_ROOT / "text_analysis"
RENDERING_SOURCE_ROOT = RENDERING_ROOT / "source"
RENDERING_SOURCE_CLEANUP_ROOT = RENDERING_SOURCE_ROOT / "cleanup"
RENDERING_ALLOWED_ROOT_DIRS = {
    "analysis",
    "contracts",
    "document",
    "layout",
    "legacy",
    "output",
    "pdf_structure_profile",
    "policy",
    "prepare",
    "semantics",
    "source",
    "source_cleanup",
    "tools",
    "visual_profile",
    "workflow",
}
RENDERING_ALLOWED_ROOT_FILES = {
    "__init__.py",
    "__main__.py",
    "performance.py",
    "README.md",
    "render_stage.py",
    "render_plan.py",
    "render_inputs.py",
    "render_mode.py",
    "render_execution.py",
    "translation_loader.py",
}
RENDERING_LAYER_IMPORT_RULES: dict[str, tuple[str, ...]] = {
    "workflow": (
        "leepdf_pipeline.render.workflow",
        "leepdf_pipeline.render.render_stage",
        "leepdf_pipeline.render.render_plan",
        "leepdf_pipeline.render.analysis",
        "leepdf_pipeline.render.contracts",
        "leepdf_pipeline.render.document",
        "leepdf_pipeline.render.policy",
        "leepdf_pipeline.render.source",
        "leepdf_pipeline.render.source_cleanup",
        "leepdf_pipeline.render.layout",
        "leepdf_pipeline.render.output",
        "leepdf_pipeline.render.legacy",
        "leepdf_pipeline.render.visual_profile",
        "leepdf_pipeline.render.semantics",
        # Render preparation steps (cached, independently scheduled) are composed here.
        "leepdf_pipeline.render.prepare",
    ),
    "prepare": (
        # Preparation steps wrap the lower layers' operations with an explicit
        # input fingerprint and their own cache; they never compose output.
        "leepdf_pipeline.render.prepare",
        "leepdf_pipeline.render.analysis",
        "leepdf_pipeline.render.contracts",
        "leepdf_pipeline.render.document",
        "leepdf_pipeline.render.pdf_structure_profile",
        "leepdf_pipeline.render.policy",
        "leepdf_pipeline.render.render_mode",
        "leepdf_pipeline.render.source",
        "leepdf_pipeline.render.source_cleanup",
        "leepdf_pipeline.render.translation_loader",
        "leepdf_pipeline.render.visual_profile",
        "leepdf_pipeline.render.semantics",
    ),
    "analysis": (
        "leepdf_pipeline.render.analysis",
        "leepdf_pipeline.render.contracts",
        # Page profiling may inspect source image metadata, but must not execute cleanup/output.
        "leepdf_pipeline.render.source.background.detect",
        "leepdf_pipeline.render.semantics",
    ),
    "contracts": (
        "leepdf_pipeline.render.contracts",
        "leepdf_pipeline.render.analysis.profile.models",
        "leepdf_pipeline.render.analysis.route.models",
        "leepdf_pipeline.render.semantics",
    ),
    "document": (
        "leepdf_pipeline.render.document",
        "leepdf_pipeline.render.layout.model",
        "leepdf_pipeline.render.contracts",
        "leepdf_pipeline.render.semantics",
    ),
    "source": (
        "leepdf_pipeline.render.source",
        "leepdf_pipeline.render.render_mode",
        "leepdf_pipeline.render.translation_loader",
        "leepdf_pipeline.render.contracts",
        "leepdf_pipeline.render.document",
        "leepdf_pipeline.render.policy",
        "leepdf_pipeline.render.layout",
        "leepdf_pipeline.render.layout.inline_content",
        # Existing source preparation still reuses the PDF compressor facade and Typst temp-root helper.
        "leepdf_pipeline.render.legacy.pdf_compress",
        "leepdf_pipeline.render.output.typst.shared",
        # Source prewarm owns cached render-source preparation and may build
        # precomputed Typst page/color profiles for the render stage.
        "leepdf_pipeline.render.output.typst.book_support",
        "leepdf_pipeline.render.output.typst.color_adapt",
        "leepdf_pipeline.render.pdf_structure_profile",
        "leepdf_pipeline.render.source_cleanup",
        "leepdf_pipeline.render.visual_profile",
        "leepdf_pipeline.render.semantics",
    ),
    "layout": (
        "leepdf_pipeline.render.layout",
        "leepdf_pipeline.render.policy",
        "leepdf_pipeline.render.semantics",
    ),
    "output": (
        "leepdf_pipeline.render.output",
        "leepdf_pipeline.render.layout",
        "leepdf_pipeline.render.document",
        "leepdf_pipeline.render.policy",
        # Output owns overlay composition and may sample/rebuild source backgrounds.
        "leepdf_pipeline.render.source.background",
        "leepdf_pipeline.render.visual_profile",
        "leepdf_pipeline.render.semantics",
    ),
    "policy": (
        "leepdf_pipeline.render.policy",
        "leepdf_pipeline.render.source_cleanup.planning.segments",
        "leepdf_pipeline.render.semantics",
    ),
    "source_cleanup": (
        "leepdf_pipeline.render.source_cleanup",
        "leepdf_pipeline.render.contracts",
        "leepdf_pipeline.render.policy",
        "leepdf_pipeline.render.source.background.detect",
        "leepdf_pipeline.render.source.rects",
        "leepdf_pipeline.render.semantics",
    ),
    "tools": (
        "leepdf_pipeline.render.tools",
        "leepdf_pipeline.render.semantics",
    ),
    "pdf_structure_profile": (
        "leepdf_pipeline.render.pdf_structure_profile",
        "leepdf_pipeline.render.source.rects",
        "leepdf_pipeline.render.source_cleanup.planning.coordinate_resolver",
        "leepdf_pipeline.render.source_cleanup.planning.drawing_classifier",
        "leepdf_pipeline.render.semantics",
    ),
    "visual_profile": (
        "leepdf_pipeline.render.visual_profile",
        "leepdf_pipeline.ocr.document_schema.semantics",
        "leepdf_pipeline.render.layout.font_roles",
        "leepdf_pipeline.render.layout.typography.geometry",
        "leepdf_pipeline.render.policy",
        "leepdf_pipeline.render.source.background.fill",
        "leepdf_pipeline.render.semantics",
    ),
    "legacy": (
        "leepdf_pipeline.render.workflow",
        "leepdf_pipeline.render.analysis",
        "leepdf_pipeline.render.document",
        "leepdf_pipeline.render.source",
        "leepdf_pipeline.render.layout",
        "leepdf_pipeline.render.output",
        "leepdf_pipeline.render.legacy",
        "leepdf_pipeline.render.semantics",
    ),
    "semantics": (
        "leepdf_pipeline.render.semantics",
    ),
}
RENDERING_LAYER_IMPORT_EXCEPTIONS: dict[Path, tuple[str, ...]] = {
    # Existing source/background overlay code still bridges source cleanup, layout blocks,
    # and overlay diagnostics. Keep this exception narrow so new cross-layer imports fail.
    Path("source/background/page_overlay.py"): (
        "leepdf_pipeline.render.output.typst.overlay_diagnostics",
    ),
    Path("source/background/redaction_plan.py"): (
        "leepdf_pipeline.render.layout.model.block_view",
        "leepdf_pipeline.render.layout.model.models",
    ),
    Path("source/background/redaction_items.py"): (
        "leepdf_pipeline.render.layout.model.block_view",
        "leepdf_pipeline.render.layout.model.models",
    ),
    Path("source/background/stage.py"): (
        "leepdf_pipeline.render.layout.model.models",
    ),
    Path("source/items.py"): (
        "leepdf_pipeline.render.layout.model.render_text",
    ),
}
REMOVED_SOURCE_PREPARATION_BBOX_MODULES = (
    "leepdf_pipeline.render.source.preparation.bbox_text_strip_accumulator",
    "leepdf_pipeline.render.source.preparation.bbox_text_strip_candidates",
    "leepdf_pipeline.render.source.preparation.bbox_text_strip_engine",
    "leepdf_pipeline.render.source.preparation.bbox_text_strip_hit_test",
    "leepdf_pipeline.render.source.preparation.bbox_text_strip_segments",
)
SOURCE_CLEANUP_NEXT_EXPERIMENTAL_MODULES = (
    "leepdf_pipeline.render.source_cleanup_next",
    "leepdf_pipeline.render.source_cleanup.planning.decision_builder",
    "leepdf_pipeline.render.source_cleanup.planning.deletion_contract",
    "leepdf_pipeline.render.source_cleanup.planning.formula_adjacency",
    "leepdf_pipeline.render.source_cleanup.planning.strategy",
    "leepdf_pipeline.render.source_cleanup.planning.text_groups",
    "leepdf_pipeline.render.source_cleanup.pdf.document_pages",
    "leepdf_pipeline.render.source_cleanup.pdf.document_parallel",
)
SOURCE_CLEANUP_NEXT_EXPERIMENTAL_SYMBOLS = {
    ("leepdf_pipeline.render.source_cleanup", "build_source_cleanup_plan"),
}


def rendering_layer_for(path: Path) -> str | None:
    try:
        parts = path.relative_to(RENDERING_ROOT).parts
    except ValueError:
        return None
    if not parts:
        return None
    first = parts[0]
    return first if first in RENDERING_ALLOWED_ROOT_DIRS else None


def check_render_pipeline_facade_boundary(errors: list[str]) -> None:
    stage_text = read_text(RENDER_STAGE_PIPELINE)
    execution_text = read_text(RENDER_EXECUTION_PIPELINE)
    if "from leepdf_pipeline.render.workflow import execute_render_plan" not in execution_text:
        errors.append(
            "render/render_execution.py: must delegate to services.rendering.workflow.execute_render_plan"
        )
    forbidden = (
        "import fitz",
        "from leepdf_pipeline.render.source.render_source import",
        "from leepdf_pipeline.render.source.preparation.hidden_text_strip import",
        "from leepdf_pipeline.render.output.typst",
        "from leepdf_pipeline.render.source.cleanup",
        "from leepdf_pipeline.render.layout",
        "from leepdf_pipeline.render.legacy.typst_page_renderer import",
        "from leepdf_pipeline.render.legacy.pdf_overlay import",
        "from leepdf_pipeline.render.legacy.pdf_compress import build_image_compressed_pdf_copy",
        "from leepdf_pipeline.render.legacy.pdf_compress import compress_pdf_images_only",
    )
    for item in forbidden:
        if item in stage_text or item in execution_text:
            errors.append(
                f"render render facade must not import rendering internals directly: '{item}'"
            )


def check_rendering_internal_boundaries(errors: list[str]) -> None:
    for path in RENDERING_ROOT.iterdir():
        if path.name == "__pycache__":
            continue
        if path.is_dir() and path.name not in RENDERING_ALLOWED_ROOT_DIRS:
            errors.append(
                f"services/rendering/{path.name}: unexpected rendering root directory; use workflow/analysis/document/source/layout/output/legacy"
            )
        if path.is_file() and path.name not in RENDERING_ALLOWED_ROOT_FILES:
            errors.append(
                f"render/{path.name}: unexpected rendering root file; place entrypoints inside a named layer"
            )

    legacy_rendering_imports = (
        "from leepdf_pipeline.render.core",
        "import leepdf_pipeline.render.core",
        "from leepdf_pipeline.render.orchestrator",
        "import leepdf_pipeline.render.orchestrator",
        "from leepdf_pipeline.render.page_profile",
        "import leepdf_pipeline.render.page_profile",
        "from leepdf_pipeline.render.page_route",
        "import leepdf_pipeline.render.page_route",
        "from leepdf_pipeline.render.page_classifier",
        "import leepdf_pipeline.render.page_classifier",
        "from leepdf_pipeline.render.typst",
        "import leepdf_pipeline.render.typst",
        "from leepdf_pipeline.render.formula",
        "import leepdf_pipeline.render.formula",
        "from leepdf_pipeline.render.preprocess",
        "import leepdf_pipeline.render.preprocess",
        "from leepdf_pipeline.render.redaction",
        "import leepdf_pipeline.render.redaction",
        "from leepdf_pipeline.render.background",
        "import leepdf_pipeline.render.background",
        "from leepdf_pipeline.render.compress",
        "import leepdf_pipeline.render.compress",
        "from leepdf_pipeline.render.source_pdf",
        "import leepdf_pipeline.render.source_pdf",
    )
    legacy_rendering_wrappers = set()
    legacy_rendering_wrappers.update((RENDERING_ROOT / "core").glob("*.py"))
    legacy_rendering_wrappers.update((RENDERING_ROOT / "orchestrator").glob("*.py"))
    legacy_rendering_wrappers.update((RENDERING_ROOT / "page_profile").glob("*.py"))
    legacy_rendering_wrappers.update((RENDERING_ROOT / "page_route").glob("*.py"))
    legacy_rendering_wrappers.update((RENDERING_ROOT / "typst").glob("*.py"))
    legacy_rendering_wrappers.update((RENDERING_ROOT / "formula").glob("*.py"))
    legacy_rendering_wrappers.update((RENDERING_ROOT / "formula" / "core").glob("*.py"))
    legacy_rendering_wrappers.update((RENDERING_ROOT / "formula" / "fallback").glob("*.py"))
    legacy_rendering_wrappers.update((RENDERING_ROOT / "preprocess").glob("*.py"))
    legacy_rendering_wrappers.update((RENDERING_ROOT / "redaction").glob("*.py"))
    legacy_rendering_wrappers.update((RENDERING_ROOT / "background").glob("*.py"))
    legacy_rendering_wrappers.update((RENDERING_ROOT / "compress").glob("*.py"))
    legacy_rendering_wrappers.add(RENDERING_ROOT / "page_classifier.py")
    legacy_rendering_wrappers.add(RENDERING_ROOT / "source_pdf.py")
    for path in scan_py_files(RENDERING_ROOT):
        if path in legacy_rendering_wrappers:
            continue
        text = read_text(path)
        rel_path = rel(path)
        for item in legacy_rendering_imports:
            if item in text:
                errors.append(
                    f"{rel_path}: import new rendering modules directly instead of legacy compatibility wrappers"
                )
                break

    legacy_document_imports = (
        "from leepdf_pipeline.render.page_map",
        "import leepdf_pipeline.render.page_map",
        "from leepdf_pipeline.render.pdf_metadata",
        "import leepdf_pipeline.render.pdf_metadata",
    )
    legacy_document_wrappers = {
        RENDERING_ROOT / "page_map.py",
        RENDERING_ROOT / "pdf_metadata.py",
        RENDERING_ROOT / "source_pdf.py",
    }
    for path in scan_py_files(RENDERING_ROOT):
        if path in legacy_document_wrappers:
            continue
        text = read_text(path)
        rel_path = rel(path)
        for item in legacy_document_imports:
            if item in text:
                errors.append(
                    f"{rel_path}: import document helpers from leepdf_pipeline.render.document.* instead of rendering root wrappers"
                )
                break

    for path in scan_py_files(RENDERING_PROFILE_ROOT):
        text = read_text(path)
        rel_path = rel(path)
        forbidden = (
            "from leepdf_pipeline.render.analysis.route",
            "import leepdf_pipeline.render.analysis.route",
            "from leepdf_pipeline.render.source.cleanup",
            "import leepdf_pipeline.render.source.cleanup",
            "from leepdf_pipeline.render.output.typst",
            "import leepdf_pipeline.render.output.typst",
            "from leepdf_pipeline.render.layout",
            "import leepdf_pipeline.render.layout",
        )
        for item in forbidden:
            if item in text:
                errors.append(
                    f"{rel_path}: page_profile must collect facts only and must not depend on route/redaction/typst/layout"
                )
                break

    for path in scan_py_files(RENDERING_ROUTE_ROOT):
        text = read_text(path)
        rel_path = rel(path)
        forbidden = (
            "import fitz",
            "from leepdf_pipeline.render.source.cleanup",
            "import leepdf_pipeline.render.source.cleanup",
            "from leepdf_pipeline.render.output.typst",
            "import leepdf_pipeline.render.output.typst",
            "from leepdf_pipeline.render.layout",
            "import leepdf_pipeline.render.layout",
        )
        for item in forbidden:
            if item in text:
                errors.append(
                    f"{rel_path}: page_route must decide routes only and must not scan pages or call redaction/typst/layout"
                )
                break

    for path in scan_py_files(RENDERING_TYPST_ROOT):
        text = read_text(path)
        rel_path = rel(path)
        forbidden = (
            "from leepdf_pipeline.render.source.cleanup",
            "import leepdf_pipeline.render.source.cleanup",
        )
        for item in forbidden:
            if item in text:
                errors.append(
                    f"{rel_path}: typst layer must not import redaction directly; route background cleanup through rendering/background or orchestrator"
                )
                break

    for path in scan_py_files(RENDERING_LAYOUT_ROOT):
        text = read_text(path)
        rel_path = rel(path)
        forbidden = (
            "from leepdf_pipeline.render.source.cleanup",
            "import leepdf_pipeline.render.source.cleanup",
            "from leepdf_pipeline.render.output.typst",
            "import leepdf_pipeline.render.output.typst",
            "from leepdf_pipeline.render.source.render_source",
            "import leepdf_pipeline.render.source.render_source",
        )
        for item in forbidden:
            if item in text:
                errors.append(
                    f"{rel_path}: layout layer must not import redaction/typst/source_pdf"
                )
                break

    for path in scan_py_files(RENDERING_SOURCE_CLEANUP_ROOT):
        text = read_text(path)
        rel_path = rel(path)
        forbidden = (
            "from leepdf_pipeline.render.output.typst",
            "import leepdf_pipeline.render.output.typst",
            "import leepdf_pipeline.render.layout",
        )
        for item in forbidden:
            if item in text:
                errors.append(
                    f"{rel_path}: redaction layer must not import typst/layout"
                )
                break

    source_cleanup_rect_entrypoint = "strip_bbox_text_rects_from_pdf_copy"
    source_cleanup_rect_entrypoint_allowed = {
        RENDERING_ROOT / "source_cleanup" / "__init__.py",
        RENDERING_ROOT / "source_cleanup" / "executor.py",
        RENDERING_ROOT / "source_cleanup" / "pdf" / "__init__.py",
        RENDERING_ROOT / "source_cleanup" / "pdf" / "document.py",
    }
    for path in scan_py_files(RENDERING_ROOT / "source_cleanup"):
        if path in source_cleanup_rect_entrypoint_allowed:
            continue
        text = read_text(path)
        rel_path = rel(path)
        if source_cleanup_rect_entrypoint in text:
            errors.append(
                f"{rel_path}: source cleanup orchestration must use BBoxTextStripExecutionPlan instead of low-level rect entrypoint"
            )

    text_token_module = "leepdf_pipeline.render.layout.text_tokens"
    text_token_allowed_roots = {
        RENDERING_TEXT_TOKENS,
    }
    text_token_allowed_roots.update(scan_py_files(RENDERING_TEXT_ANALYSIS_ROOT))
    inline_math_boundary_markers = (
        r"(?<!\\)\$",
        r"\$\$",
        r"[^$\\\n]",
        r"[^$\n]",
    )
    inline_math_boundary_allowed_roots = set(text_token_allowed_roots)
    for path in scan_py_files(RENDERING_ROOT):
        rel_path = rel(path)
        if path not in text_token_allowed_roots:
            for module in imported_modules(path):
                if module_allowed(module, (text_token_module,)):
                    errors.append(
                        f"{rel_path}: use services.rendering.layout.text_analysis instead of text_tokens directly"
                    )
                    break
        if path in inline_math_boundary_allowed_roots:
            continue
        text = read_text(path)
        if "inline_math" not in path.name and "markdown" not in path.name and "formula" not in path.name and "$" not in text:
            continue
        if any(marker in text for marker in inline_math_boundary_markers):
            errors.append(
                f"{rel_path}: inline math token boundaries must be implemented in services.rendering.layout.text_analysis/text_tokens only"
            )

    removed_cleanup_modules = (
        "leepdf_pipeline.render.source.cleanup.analysis",
        "leepdf_pipeline.render.source.cleanup.document_ops",
        "leepdf_pipeline.render.source.cleanup.fill",
        "leepdf_pipeline.render.source.cleanup.geometry",
        "leepdf_pipeline.render.source.cleanup.math_protection",
        "leepdf_pipeline.render.source.cleanup.ops",
        "leepdf_pipeline.render.source.cleanup.plan",
        "leepdf_pipeline.render.source.cleanup.route_selection",
        "leepdf_pipeline.render.source.cleanup.shared",
        "leepdf_pipeline.render.source.cleanup.text_analysis",
        "leepdf_pipeline.render.source.cleanup.text_layer",
        "leepdf_pipeline.render.source.cleanup.text_match",
        "leepdf_pipeline.render.source.cleanup.vector_analysis",
        "leepdf_pipeline.render.source.cleanup.visual_cover",
    )
    for path in scan_py_files(RENDERING_ROOT):
        rel_path = rel(path)
        for module in imported_modules(path):
            if module in removed_cleanup_modules:
                errors.append(
                    f"{rel_path}: cleanup compatibility module '{module}' was removed; import the concrete implementation or source primitive"
                )
                break

    source_background_root = RENDERING_SOURCE_ROOT / "background"
    for path in scan_py_files(source_background_root):
        text = read_text(path)
        rel_path = rel(path)
        forbidden = (
            "from leepdf_pipeline.render.source.cleanup",
            "import leepdf_pipeline.render.source.cleanup",
        )
        for item in forbidden:
            if item in text:
                errors.append(
                    f"{rel_path}: source/background must not import source.cleanup directly; use source-level facades"
                )
                break

    source_preparation_root = RENDERING_SOURCE_ROOT / "preparation"
    preparation_compat_imports = (
        "leepdf_pipeline.render.source.cleanup.analysis",
        "leepdf_pipeline.render.source.cleanup.document_ops",
        "leepdf_pipeline.render.source.cleanup.fill",
        "leepdf_pipeline.render.source.cleanup.geometry",
        "leepdf_pipeline.render.source.cleanup.math_protection",
        "leepdf_pipeline.render.source.cleanup.ops",
        "leepdf_pipeline.render.source.cleanup.plan",
        "leepdf_pipeline.render.source.cleanup.route_selection",
        "leepdf_pipeline.render.source.cleanup.shared",
        "leepdf_pipeline.render.source.cleanup.text_analysis",
        "leepdf_pipeline.render.source.cleanup.text_layer",
        "leepdf_pipeline.render.source.cleanup.text_match",
        "leepdf_pipeline.render.source.cleanup.vector_analysis",
        "leepdf_pipeline.render.source.cleanup.visual_cover",
    )
    for path in scan_py_files(source_preparation_root):
        rel_path = rel(path)
        for module in imported_modules(path):
            if module in preparation_compat_imports:
                errors.append(
                    f"{rel_path}: source/preparation must import source primitives or concrete cleanup modules, not compatibility facade '{module}'"
                )
                break

    for path in scan_py_files(RENDERING_ROOT):
        rel_path = rel(path)
        for module in imported_modules(path):
            if module_allowed(module, REMOVED_SOURCE_PREPARATION_BBOX_MODULES):
                errors.append(
                    f"{rel_path}: removed bbox source-preparation module '{module}'; use services.rendering.source_cleanup boundary"
                )
                break

    for path in scan_py_files(RENDERING_ROOT):
        rel_path = rel(path)
        for module in imported_modules(path):
            if module_allowed(module, SOURCE_CLEANUP_NEXT_EXPERIMENTAL_MODULES):
                errors.append(
                    f"{rel_path}: source_cleanup_next experiment module '{module}' must not be imported by the beta10 cleanup mainline"
                )
                break
        for module, symbol in imported_from_symbols(path):
            if (module, symbol) in SOURCE_CLEANUP_NEXT_EXPERIMENTAL_SYMBOLS:
                errors.append(
                    f"{rel_path}: experimental source cleanup symbol '{symbol}' must not be imported by the beta10 cleanup mainline"
                )
                break

    dev_overlay_compat_imports = (
        "leepdf_pipeline.render.source.cleanup.builders",
        "leepdf_pipeline.render.source.cleanup.text_draw",
    )
    for path in scan_py_files(RENDERING_ROOT):
        rel_path = rel(path)
        for module in imported_modules(path):
            if module in dev_overlay_compat_imports:
                errors.append(
                    f"{rel_path}: cleanup dev overlay compatibility path was removed; import from leepdf_pipeline.render.source.dev_overlay instead of '{module}'"
                )
                break

    for path in scan_py_files(RENDERING_ROOT):
        layer = rendering_layer_for(path)
        if layer is None:
            continue
        allowed_prefixes = RENDERING_LAYER_IMPORT_RULES[layer]
        exception_prefixes = RENDERING_LAYER_IMPORT_EXCEPTIONS.get(path.relative_to(RENDERING_ROOT), ())
        for module in imported_modules(path):
            if not module.startswith("leepdf_pipeline.render."):
                continue
            if module_allowed(module, allowed_prefixes) or module_allowed(module, exception_prefixes):
                continue
            errors.append(
                f"{rel(path)}: rendering layer '{layer}' must not import '{module}' directly"
            )
