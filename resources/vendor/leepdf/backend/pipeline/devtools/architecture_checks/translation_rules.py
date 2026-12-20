from __future__ import annotations

from pathlib import Path

from devtools.architecture_checks.common import PACKAGE_ROOT
from devtools.architecture_checks.common import SCRIPTS_ROOT
from devtools.architecture_checks.common import TRANSLATION_PACKAGE_ROOT

PIPELINE_ROOT = PACKAGE_ROOT / "runtime" / "pipeline"
DOCUMENT_SCHEMA_ROOT = PACKAGE_ROOT / "ocr" / "document_schema"
# 翻译库本体：独立包 leepdf-translation（backend/translation/leepdf_translation）。
# 只许依赖自己、底座包 leepdf_base 和公式包 leepdf_math，不许 import 流水线。
TRANSLATION_ROOT = TRANSLATION_PACKAGE_ROOT
# 流水线里的翻译 worker 外壳：Rust 用 `python -m leepdf_pipeline.translate` 启动，
# 外壳读 stage spec、建任务目录，再调翻译包的 public 门面。
TRANSLATION_SHELL_ROOT = PACKAGE_ROOT / "translate"
RENDERING_ROOT = PACKAGE_ROOT / "render"
DEVTOOLS_ROOT = SCRIPTS_ROOT / "devtools"
TRANSLATION_STAGE_PIPELINE = TRANSLATION_SHELL_ROOT / "translation_stage.py"

TRANSLATE_ONLY_ENTRYPOINT = TRANSLATION_SHELL_ROOT / "entrypoints" / "translate_only_pipeline.py"
FROM_OCR_ENTRYPOINT = TRANSLATION_SHELL_ROOT / "entrypoints" / "from_ocr_pipeline.py"
TRANSLATION_ALLOWED_ROOT_DIRS = {
    "artifacts",
    "core",
    "llm",
    "prompts",
    "public",
    "services",
    "workflow",
}
TRANSLATION_ALLOWED_ROOT_FILES = {
    "__init__.py",
    "prompt_loader.py",
}
TRANSLATION_SHELL_ALLOWED_DIRS = {
    "entrypoints",
}
TRANSLATION_SHELL_ALLOWED_FILES = {
    "__init__.py",
    "__main__.py",
    "README.md",
    "translation_stage.py",
}
TRANSLATION_WORKFLOW_ALLOWED_DIRS = {
    "__pycache__",
    ".ipynb_checkpoints",
    "batching",
    "checkpoint",
    "legacy",
    "phases",
    "scheduling",
}
TRANSLATION_WORKFLOW_ALLOWED_FILES = {
    "__init__.py",
    "README.md",
    "batch_plan.py",
    "batch_runner.py",
    "book_flow.py",
    "editorial.py",
    "execution.py",
    "execution_plan.py",
    "execution_runner.py",
    "page_policies.py",
    "page_range.py",
    "pages.py",
    "recovery.py",
    "refine.py",
    "revision.py",
    "stages.py",
    "translation_workflow.py",
    "workers.py",
}
TRANSLATION_WORKFLOW_SUBPACKAGE_RULES: dict[str, tuple[str, ...]] = {
    "checkpoint": (
        "leepdf_translation.workflow.checkpoint",
        "leepdf_translation.workflow.execution",
        "leepdf_translation.workflow.execution_plan",
        "leepdf_translation.core.engine_identity",
        "leepdf_translation.core.payload.parts.fingerprints",
        "leepdf_translation.core.payload.parts.units",
        # 「这个块算不算跑完、跑完了阻不阻断导出」的唯一真相源。提交门禁必须和
        # 导出门禁用同一套口径,否则会出现 blocking_after=0 放行了导出、
        # pending_item_count 却不为零把 validating 崩掉。方向是 workflow -> artifacts,
        # 与 phases 层已有的那条一致。
        "leepdf_translation.artifacts",
    ),
    "phases": (
        "leepdf_translation.workflow.phases",
        "leepdf_translation.workflow.batching.pending_units",
        "leepdf_translation.workflow.pages",
        "leepdf_translation.workflow.page_policies",
        "leepdf_translation.artifacts",
        # provider 身份判定的唯一真相源;阶段代码只准读它,不准自己嗅 base_url/model。
        "leepdf_translation.core.provider_identity",
        "leepdf_translation.llm.shared.control_context",
        "leepdf_translation.llm.shared.provider_runtime",
        "leepdf_translation.services.agents",
        "leepdf_translation.services.finalization",
        "leepdf_translation.services.policy",
        "leepdf_translation.services.postprocess",
        "leepdf_base.events",
    ),
    "scheduling": (
        "leepdf_translation.workflow.scheduling",
        "leepdf_translation.llm.shared.control_context",
        "leepdf_translation.llm.shared.orchestration.batched_plain_single",
        "leepdf_translation.llm.shared.orchestration.terminal_payloads",
        "leepdf_translation.llm.shared.tail_retry_queue",
        "leepdf_translation.services.results.applier",
        "leepdf_translation.services.results.flush",
    ),
    "batching": (
        "leepdf_translation.workflow.batching",
        "leepdf_translation.workflow.batch_runner",
        "leepdf_translation.workflow.scheduling",
        "leepdf_translation.core",
        "leepdf_translation.llm",
        "leepdf_translation.services.context",
        "leepdf_translation.services.fast_path",
        "leepdf_translation.services.memory",
        "leepdf_translation.services.results",
    ),
    "legacy": (
        "leepdf_translation.workflow.legacy",
        "leepdf_translation.core.payload",
        "leepdf_translation.llm.shared.orchestration",
        "leepdf_translation.llm.shared.provider_runtime",
        "leepdf_translation.services.continuation",
        "leepdf_translation.services.policy",
    ),
}
TRANSLATION_WORKFLOW_PRIVATE_IMPORT_EXCEPTIONS: dict[Path, tuple[str, ...]] = {
    # Compatibility facades intentionally re-export old private names while callers migrate.
    Path("workflow/stages.py"): (
        "leepdf_translation.workflow.phases.repair._agent_repair_limit_from_env",
    ),
    Path("workflow/workers.py"): (
        "leepdf_translation.workflow.scheduling.allocation._",
    ),
    Path("workflow/batch_plan.py"): (
        "leepdf_translation.workflow.scheduling.allocation._",
    ),
    Path("workflow/batch_runner.py"): (
        "leepdf_translation.workflow.batching.executor._translate_batch_or_keep_origin",
        "leepdf_translation.workflow.scheduling.failures._failed_results_for_unhandled_batch_exception",
        "leepdf_translation.workflow.scheduling.tail_retry._",
    ),
    Path("workflow/batch_plan.py"): (
        "leepdf_translation.workflow.batching.plan._",
        "leepdf_translation.workflow.scheduling.allocation._",
    ),
    Path("workflow/execution_plan.py"): (
        "leepdf_translation.workflow.scheduling.allocation._adaptive_floor_limit",
        "leepdf_translation.workflow.scheduling.allocation._adaptive_initial_limit",
    ),
    Path("workflow/batching/plan.py"): (
        "leepdf_translation.workflow.batching.batching._",
        "leepdf_translation.workflow.batching.dedupe._",
        "leepdf_translation.workflow.scheduling.allocation._",
    ),
    Path("workflow/batching/pending_units.py"): (
        "leepdf_translation.workflow.batching.executor._",
        "leepdf_translation.workflow.batching.plan._",
        "leepdf_translation.workflow.scheduling.allocation._",
    ),
    Path("workflow/scheduling/tail_retry.py"): (
        "leepdf_translation.workflow.scheduling.failures._failed_results_for_unhandled_batch_exception",
    ),
}
TRANSLATION_LAYER_IMPORT_RULES: dict[str, tuple[str, ...]] = {
    "entrypoints": (
        "leepdf_pipeline.translate.entrypoints",
        "leepdf_translation.artifacts",
        "leepdf_translation.llm",
        "leepdf_translation.services.terms",
        "leepdf_translation.workflow",
        "leepdf_pipeline.translate.translation_stage",
    ),
    "core": (
        "leepdf_translation.core",
        "leepdf_translation.prompt_loader",
    ),
    "workflow": (
        "leepdf_translation.workflow",
        "leepdf_translation.workflow.batching",
        "leepdf_translation.workflow.legacy",
        "leepdf_translation.workflow.phases",
        "leepdf_translation.workflow.scheduling",
        "leepdf_translation.services.classification",
        "leepdf_translation.core",
        "leepdf_translation.services.context",
        "leepdf_translation.services.continuation",
        "leepdf_translation.artifacts",
        "leepdf_translation.services.fast_path",
        "leepdf_translation.services.finalization",
        "leepdf_translation.llm",
        "leepdf_translation.services.memory",
        "leepdf_translation.core.ocr",
        "leepdf_translation.core.orchestration",
        "leepdf_translation.core.payload",
        "leepdf_translation.services.agents",
        "leepdf_translation.services.policy",
        "leepdf_translation.services.postprocess",
        # 译前准备（术语预扫 / 风格指南）在建执行计划时跑一次，产物冻结后注入上下文。
        "leepdf_translation.services.preparation",
        "leepdf_translation.services.results",
        "leepdf_translation.services.terms",
        # 翻译收尾生成确定性 QA 报告（translation_qa.v1.json），只读 payload、只写报告。
        "leepdf_translation.services.quality.qa",
        # 译后精修（workflow/refine.py）：挑错 / 定点修改的纯逻辑，写回仍走 workflow/revision.py。
        "leepdf_translation.services.refine",
        # 编辑部（workflow/editorial.py）：台账、主编规则框、整块重写的纯逻辑；写回同样走 revision.py。
        "leepdf_translation.services.editorial",
    ),
    "llm": (
        "leepdf_translation.llm",
        "leepdf_translation.core",
        "leepdf_translation.artifacts",
        "leepdf_translation.core.payload",
        "leepdf_translation.prompt_loader",
    ),
    "services": (
        "leepdf_translation.services",
        "leepdf_translation.core",
        "leepdf_translation.core.item_reader",
        "leepdf_translation.llm",
        "leepdf_translation.artifacts",
        "leepdf_translation.prompt_loader",
    ),
    "artifacts": (
        "leepdf_translation.artifacts",
        "leepdf_translation.core",
        "leepdf_translation.core.payload",
    ),
    "prompts": (
        "leepdf_translation.prompts",
    ),
    "public": (
        "leepdf_translation.public",
        "leepdf_translation.artifacts",
        "leepdf_translation.core",
        "leepdf_translation.core.payload",
        "leepdf_translation.core.terms",
        "leepdf_translation.llm.shared.provider_runtime",
        "leepdf_translation.workflow",
    ),
    "policy": (
        "leepdf_translation.services.policy",
        "leepdf_translation.prompt_loader",
        # Historical policy modules still inspect OCR contracts and LLM domain hints.
        # T17-T18 will narrow this to decision-only inputs.
        "leepdf_translation.services.classification",
        "leepdf_translation.core",
        "leepdf_translation.services.context",
        "leepdf_translation.llm.domain_context",
        "leepdf_translation.llm.shared.provider_runtime",
        "leepdf_translation.core.ocr",
        "leepdf_translation.core.payload",
    ),
    "payload": (
        "leepdf_translation.core.payload",
        "leepdf_translation.core",
        "leepdf_translation.core.ocr",
    ),
    "memory": (
        "leepdf_translation.services.memory",
        "leepdf_translation.services.terms",
    ),
    "context": (
        "leepdf_translation.services.context",
        "leepdf_translation.core.context",
        "leepdf_translation.llm.shared.control_context",
        "leepdf_translation.llm.style_hints",
        "leepdf_translation.services.policy",
        "leepdf_translation.services.terms",
    ),
    "ocr": (
        "leepdf_translation.core.ocr",
        "leepdf_translation.core.continuation_hints",
        "leepdf_translation.core.legacy_compat",
        "leepdf_translation.core.classification",
        "leepdf_translation.core.text_flow",
    ),
    "orchestration": (
        "leepdf_translation.core.orchestration",
        "leepdf_translation.core",
        "leepdf_translation.services.context",
        "leepdf_translation.services.continuation",
        "leepdf_translation.core.ocr",
        "leepdf_translation.core.payload",
    ),
    "continuation": (
        "leepdf_translation.services.continuation",
        "leepdf_translation.prompt_loader",
        "leepdf_translation.services.context",
        # Continuation review currently asks LLM for borderline cases.
        "leepdf_translation.llm",
    ),
    "classification": (
        "leepdf_translation.services.classification",
        "leepdf_translation.prompt_loader",
        "leepdf_translation.core",
        "leepdf_translation.services.context",
        "leepdf_translation.llm",
        "leepdf_translation.core.ocr",
        "leepdf_translation.services.policy",
    ),
    "terms": (
        "leepdf_translation.services.terms",
        "leepdf_translation.core.terms",
    ),
    "diagnostics": (
        "leepdf_translation.artifacts",
        "leepdf_translation.services.agents",
        "leepdf_translation.core",
        "leepdf_translation.llm.shared.control_context",
        "leepdf_translation.core.payload",
    ),
    "agents": (
        "leepdf_translation.services.agents",
        "leepdf_translation.llm",
        "leepdf_translation.services.quality",
        "leepdf_translation.services.terms",
    ),
    "quality": (
        "leepdf_translation.core",
        "leepdf_translation.core.item_reader",
        "leepdf_translation.llm",
        "leepdf_translation.services.quality",
        "leepdf_translation.services.terms",
    ),
    "postprocess": (
        "leepdf_translation.services.postprocess",
        "leepdf_translation.llm",
    ),
}
TRANSLATION_LAYER_IMPORT_EXCEPTIONS: dict[Path, tuple[str, ...]] = {
    # Current llm orchestration still bridges workflow-ish retry behavior until T04-T10 migrate runtime flow.
    Path("llm/shared/orchestration/fallbacks.py"): (
        "leepdf_translation.services.postprocess",
    ),
}
# Frozen migration debt: exact importing file AND exact imported module only.
# These are existing orchestration/validation bridges, not permission for a
# whole package to depend on another layer. Remove each edge as owners converge.
TRANSLATION_LAYER_FROZEN_IMPORTS: dict[Path, frozenset[str]] = {
    Path("services/agents/repair_pipeline.py"): frozenset({
        "leepdf_translation.artifacts.status",
        "leepdf_translation.core.payload",
        "leepdf_translation.core.payload.parts.diagnostics",
        "leepdf_translation.services.policy",
    }),
    Path("services/agents/review_artifact.py"): frozenset({
        "leepdf_translation.artifacts.review",
    }),
    Path("services/continuation/orchestrator.py"): frozenset({
        "leepdf_translation.core.orchestration.units",
        "leepdf_translation.core.orchestration.zones",
    }),
    Path("services/postprocess/garbled_reconstruction.py"): frozenset({
        "leepdf_translation.artifacts.status",
        "leepdf_translation.core.payload.formula_protection",
        "leepdf_translation.core.payload.parts.apply",
        "leepdf_translation.core.payload.parts.common",
        "leepdf_translation.core.payload.parts.diagnostics",
        "leepdf_translation.core.payload.parts.final_status",
        "leepdf_translation.core.payload.parts.policy_state",
        "leepdf_translation.core.payload.parts.result_entries",
        "leepdf_translation.core.payload.parts.units",
        "leepdf_translation.services.policy",
        "leepdf_translation.services.quality",
    }),
}
# 以前 workflow/execution_runner.py 能启动渲染预热（leepdf_pipeline.render.source.prewarm），
# 那处 import 早已不在；翻译拆成独立包以后也不可能再 import 渲染（流水线依赖翻译包，反过来成环）。
TRANSLATION_RENDERING_IMPORT_EXCEPTIONS: dict[Path, tuple[str, ...]] = {}
TRANSLATION_SHARED_COMPAT_IMPORTS = (
    "leepdf_translation.core.item_reader",
    "leepdf_translation.services.context.session_context",
)
TRANSLATION_REMOVED_COMPAT_IMPORTS = (
    "leepdf_pipeline.translate.from_ocr_pipeline",
    "leepdf_pipeline.translate.translate_only_pipeline",
    "leepdf_pipeline.translate.item_reader",
    "leepdf_pipeline.translate.session_context",
    "leepdf_translation.services.context.models",
    "leepdf_translation.services.context.unit_context",
    "leepdf_translation.services.terms.glossary",
    "leepdf_translation.services.terms.abbreviations",
    "leepdf_translation.services.terms.injection",
    "leepdf_translation.services.quality.checks",
)
DEVTOOLS_TRANSLATION_INTERNAL_IMPORT_ALLOWLIST = {
    Path("inspect_translation_repair_candidates.py"),
    Path("job_debug_runner.py"),
    Path("replay_translation_item.py"),
    Path("run_translation_qa.py"),
    Path("run_golden_flow.py"),
    Path("translation_repair_runner.py"),
}
DEVTOOLS_TRANSLATION_INTERNAL_DIR_ALLOWLIST = {
    "experiments",
    "promptfoo",
    "tests",
}


def translation_layer_for(path: Path) -> str | None:
    try:
        shell_parts = path.relative_to(TRANSLATION_SHELL_ROOT).parts
    except ValueError:
        shell_parts = ()
    if shell_parts:
        return "entrypoints" if shell_parts[0] == "entrypoints" else None
    try:
        parts = path.relative_to(TRANSLATION_ROOT).parts
    except ValueError:
        return None
    if not parts:
        return None
    first = parts[0]
    if len(parts) > 2 and (first == "services" or
                           (first == "core" and parts[1] in {"payload", "ocr", "orchestration"})):
        specific = parts[1]
        if specific in TRANSLATION_LAYER_IMPORT_RULES:
            return specific
    return first if first in TRANSLATION_ALLOWED_ROOT_DIRS else None
