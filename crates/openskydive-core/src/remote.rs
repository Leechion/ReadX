//! Verbatim `reply_id` helper extracted from `ThinkFlowLab/openSkydive/src-tauri/src/remote.rs`
//! (used by verbatim `tracker.rs`).

use serde_json::Value;

/// The id of a step's answer from the bridge, which goes to the one client that sent the step.
pub fn reply_id(line: &str) -> Option<String> {
    let value: Value = serde_json::from_str(line).ok()?;
    if value.get("dir")?.as_str()? != "reply" {
        return None;
    }
    value.get("id")?.as_str().map(str::to_string)
}
