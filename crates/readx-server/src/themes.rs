//! 外部 JSON 主题调色板热加载器（借鉴 OpenBot `README.md#theme-palette-files`）。
//! 从 `<data_root>/app/themes/*.json` 读取自定义配色方案（支持 `#rrggbb` / `#rrggbbaa`），
//! 修改文件后刷新接口或重启均即时生效，无需重新编译。

use crate::state::AppState;
use axum::extract::State;
use axum::response::IntoResponse;
use axum::Json;
use serde_json::{json, Map, Value};
use std::fs;
use std::path::Path;
use std::sync::Arc;

const REQUIRED_COLOR_KEYS: &[&str] = &[
    "canvas", "frame", "sidebar", "surface", "text", "textMuted",
    "border", "accent", "accentForeground", "success", "warning", "danger",
];

fn is_valid_theme_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 48
        && id
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

fn is_valid_hex_color(s: &str) -> bool {
    let Some(hex) = s.trim().strip_prefix('#') else {
        return false;
    };
    (hex.len() == 6 || hex.len() == 8) && hex.chars().all(|c| c.is_ascii_hexdigit())
}

pub fn load_external_themes(data_root: &Path) -> Vec<Value> {
    let dir = data_root.join("app").join("themes");
    let Ok(entries) = fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let Some(id) = path.file_stem().and_then(|s| s.to_str()).map(str::to_string) else {
            continue;
        };
        if !is_valid_theme_id(&id) {
            continue;
        }
        let Ok(raw) = fs::read_to_string(&path) else {
            continue;
        };
        let trimmed = raw.strip_prefix('\u{feff}').unwrap_or(&raw);
        let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let appearance = val.get("appearance").and_then(|v| v.as_str()).unwrap_or("");
        if appearance != "light" && appearance != "dark" {
            continue;
        }
        let Some(colors_obj) = val.get("colors").and_then(|v| v.as_object()) else {
            continue;
        };
        let mut valid_colors = Map::new();
        let mut all_ok = true;
        for &key in REQUIRED_COLOR_KEYS {
            if let Some(hex) = colors_obj.get(key).and_then(|v| v.as_str()) {
                if is_valid_hex_color(hex) {
                    valid_colors.insert(key.to_string(), json!(hex.trim()));
                    continue;
                }
            }
            all_ok = false;
            break;
        }
        if !all_ok {
            continue;
        }
        let name = val
            .get("name")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&id)
            .to_string();
        out.push(json!({
            "id": id,
            "name": name,
            "appearance": appearance,
            "colors": valid_colors,
        }));
    }
    out.sort_by(|a, b| {
        a.get("id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .cmp(b.get("id").and_then(|v| v.as_str()).unwrap_or(""))
    });
    out
}

pub async fn themes_list_get(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let dir = state.cfg.data_root.join("app").join("themes");
    Json(json!({
        "themesDir": dir.display().to_string(),
        "themes": load_external_themes(&state.cfg.data_root),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_theme_ids_and_hex_colors() {
        assert!(is_valid_theme_id("omarchy-dark"));
        assert!(!is_valid_theme_id("Bad_Theme"));
        assert!(is_valid_hex_color("#1a1b26"));
        assert!(is_valid_hex_color("#1a1b26cc"));
        assert!(!is_valid_hex_color("red"));
        assert!(!is_valid_hex_color("#12345"));
    }
}
