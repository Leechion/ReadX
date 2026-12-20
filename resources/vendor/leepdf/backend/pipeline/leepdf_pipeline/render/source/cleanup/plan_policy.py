from __future__ import annotations

from leepdf_pipeline.render.source.cleanup.plan_types import RedactionPlan
from leepdf_pipeline.render.source.vector_profile import page_is_vector_heavy_count
from leepdf_pipeline.render.source.vector_profile import page_should_use_cover_only
from leepdf_pipeline.render.source.vector_profile import page_should_use_cover_only_count


def page_prefers_cover_only(plan: RedactionPlan) -> bool:
    return page_should_use_cover_only(plan.drawing_rects)


def page_prefers_cover_only_by_count(plan: RedactionPlan) -> bool:
    return page_should_use_cover_only_count(plan.drawing_count)


def page_is_vector_heavy_by_count(plan: RedactionPlan) -> bool:
    return page_is_vector_heavy_count(plan.drawing_count)
