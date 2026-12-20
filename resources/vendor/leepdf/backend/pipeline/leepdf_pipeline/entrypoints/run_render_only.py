"""Render from source PDF and translation artifacts only."""

from leepdf_pipeline.foundation.shared.structured_errors import run_with_structured_failure
from leepdf_pipeline.runtime.pipeline.render_only_pipeline import main


if __name__ == "__main__":
    run_with_structured_failure(main, default_stage="rendering", provider="rendering")
