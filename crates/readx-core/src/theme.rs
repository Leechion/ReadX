use serde::{Deserialize, Serialize};

/// ReadX 经典绿白设计系统（移植自 windows/apps/web/src/styles/tokens.css）
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ThemeMode {
    Light,
    Paper,
    Dark,
}

impl ThemeMode {
    pub fn label(&self) -> &'static str {
        match self {
            Self::Light => "浅色",
            Self::Paper => "纸张",
            Self::Dark => "深色",
        }
    }
}

/// RGBA8 颜色结构（框架无关，供 egui 和 wgpu 共同消费）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rgba8(pub u8, pub u8, pub u8, pub u8);

impl Rgba8 {
    pub const fn rgb(r: u8, g: u8, b: u8) -> Self {
        Self(r, g, b, 255)
    }

    pub const fn rgba(r: u8, g: u8, b: u8, a: u8) -> Self {
        Self(r, g, b, a)
    }

    pub fn to_f32_rgb(self) -> [f32; 3] {
        [
            self.0 as f32 / 255.0,
            self.1 as f32 / 255.0,
            self.2 as f32 / 255.0,
        ]
    }

    pub fn to_f32_rgba(self) -> [f32; 4] {
        [
            self.0 as f32 / 255.0,
            self.1 as f32 / 255.0,
            self.2 as f32 / 255.0,
            self.3 as f32 / 255.0,
        ]
    }
}

#[derive(Debug, Clone, Copy)]
pub struct DesignTokens {
    pub mode: ThemeMode,
    pub canvas: Rgba8,
    pub surface: Rgba8,
    pub surface_raised: Rgba8,
    pub surface_sunk: Rgba8,
    pub surface_hover: Rgba8,
    pub line: Rgba8,
    pub line_strong: Rgba8,
    pub ink: Rgba8,
    pub ink_soft: Rgba8,
    pub ink_faint: Rgba8,
    pub accent: Rgba8,
    pub accent_hover: Rgba8,
    pub accent_soft: Rgba8,
    pub on_accent: Rgba8,
    pub good: Rgba8,
    pub warn: Rgba8,
    pub bad: Rgba8,
    pub info: Rgba8,
    // 知识图谱实体色
    pub entity_concept: Rgba8,
    pub entity_method: Rgba8,
    pub entity_conclusion: Rgba8,
    pub entity_paper: Rgba8,
    // 批注色板
    pub ann_amber: Rgba8,
    pub ann_rose: Rgba8,
    pub ann_sky: Rgba8,
    pub ann_green: Rgba8,
    pub ann_violet: Rgba8,
    pub is_dark: bool,
}

impl DesignTokens {
    pub fn for_mode(mode: ThemeMode) -> Self {
        match mode {
            ThemeMode::Light => Self {
                mode,
                canvas: Rgba8::rgb(0xF6, 0xF7, 0xF4),
                surface: Rgba8::rgb(0xFC, 0xFC, 0xFC),
                surface_raised: Rgba8::rgb(0xFF, 0xFF, 0xFF),
                surface_sunk: Rgba8::rgb(0xEE, 0xF2, 0xEE),
                surface_hover: Rgba8::rgb(0xEB, 0xF1, 0xEC),
                line: Rgba8::rgba(0x1C, 0x2A, 0x23, 0x18),
                line_strong: Rgba8::rgba(0x1C, 0x2A, 0x23, 0x30),
                ink: Rgba8::rgb(0x1C, 0x2A, 0x23),
                ink_soft: Rgba8::rgb(0x4A, 0x5A, 0x50),
                ink_faint: Rgba8::rgb(0x5F, 0x6E, 0x64),
                accent: Rgba8::rgb(0x2B, 0x66, 0x51),
                accent_hover: Rgba8::rgb(0x23, 0x56, 0x45),
                accent_soft: Rgba8::rgb(0xE4, 0xEF, 0xE8),
                on_accent: Rgba8::rgb(0xFF, 0xFF, 0xFF),
                good: Rgba8::rgb(0x2F, 0x7A, 0x4B),
                warn: Rgba8::rgb(0x9A, 0x6A, 0x1F),
                bad: Rgba8::rgb(0xB0, 0x3A, 0x2E),
                info: Rgba8::rgb(0x2F, 0x66, 0x90),
                entity_concept: Rgba8::rgb(0x2B, 0x66, 0x51),
                entity_method: Rgba8::rgb(0x2F, 0x66, 0x90),
                entity_conclusion: Rgba8::rgb(0x9A, 0x6A, 0x1F),
                entity_paper: Rgba8::rgb(0x74, 0x54, 0xA8),
                ann_amber: Rgba8::rgb(0xD9, 0x9A, 0x2B),
                ann_rose: Rgba8::rgb(0xE0, 0x75, 0x6B),
                ann_sky: Rgba8::rgb(0x5B, 0x9F, 0xE8),
                ann_green: Rgba8::rgb(0x5A, 0xA8, 0x77),
                ann_violet: Rgba8::rgb(0x9B, 0x7F, 0xD4),
                is_dark: false,
            },
            ThemeMode::Paper => Self {
                mode,
                canvas: Rgba8::rgb(0xF3, 0xEC, 0xDD),
                surface: Rgba8::rgb(0xFB, 0xF7, 0xEE),
                surface_raised: Rgba8::rgb(0xFF, 0xFC, 0xF5),
                surface_sunk: Rgba8::rgb(0xEC, 0xE3, 0xD0),
                surface_hover: Rgba8::rgb(0xF2, 0xEB, 0xDC),
                line: Rgba8::rgb(0xE0, 0xD4, 0xBC),
                line_strong: Rgba8::rgb(0xCB, 0xBB, 0x9C),
                ink: Rgba8::rgb(0x2B, 0x22, 0x19),
                ink_soft: Rgba8::rgb(0x5F, 0x52, 0x3F),
                ink_faint: Rgba8::rgb(0x6E, 0x5F, 0x48),
                accent: Rgba8::rgb(0x4A, 0x6A, 0x4F),
                accent_hover: Rgba8::rgb(0x3D, 0x5A, 0x42),
                accent_soft: Rgba8::rgb(0xE3, 0xE7, 0xD2),
                on_accent: Rgba8::rgb(0xFF, 0xFF, 0xFF),
                good: Rgba8::rgb(0x4E, 0x7A, 0x45),
                warn: Rgba8::rgb(0x94, 0x64, 0x21),
                bad: Rgba8::rgb(0xA8, 0x41, 0x2F),
                info: Rgba8::rgb(0x3C, 0x62, 0x83),
                entity_concept: Rgba8::rgb(0x4A, 0x6A, 0x4F),
                entity_method: Rgba8::rgb(0x3C, 0x62, 0x83),
                entity_conclusion: Rgba8::rgb(0x94, 0x64, 0x21),
                entity_paper: Rgba8::rgb(0x6E, 0x55, 0x94),
                ann_amber: Rgba8::rgb(0xD9, 0x9A, 0x2B),
                ann_rose: Rgba8::rgb(0xE0, 0x75, 0x6B),
                ann_sky: Rgba8::rgb(0x5B, 0x9F, 0xE8),
                ann_green: Rgba8::rgb(0x5A, 0xA8, 0x77),
                ann_violet: Rgba8::rgb(0x9B, 0x7F, 0xD4),
                is_dark: false,
            },
            ThemeMode::Dark => Self {
                mode,
                canvas: Rgba8::rgb(0x11, 0x17, 0x14),
                surface: Rgba8::rgb(0x17, 0x1F, 0x1B),
                surface_raised: Rgba8::rgb(0x1D, 0x27, 0x22),
                surface_sunk: Rgba8::rgb(0x0D, 0x12, 0x0F),
                surface_hover: Rgba8::rgb(0x20, 0x2B, 0x25),
                line: Rgba8::rgb(0x27, 0x33, 0x2C),
                line_strong: Rgba8::rgb(0x3A, 0x4A, 0x40),
                ink: Rgba8::rgb(0xE6, 0xED, 0xE8),
                ink_soft: Rgba8::rgb(0xB4, 0xC2, 0xB8),
                ink_faint: Rgba8::rgb(0x8A, 0x9A, 0x8F),
                accent: Rgba8::rgb(0x8C, 0xCB, 0xA6),
                accent_hover: Rgba8::rgb(0xA3, 0xD8, 0xB9),
                accent_soft: Rgba8::rgb(0x1F, 0x3A, 0x2C),
                on_accent: Rgba8::rgb(0x0F, 0x21, 0x18),
                good: Rgba8::rgb(0x5A, 0xC1, 0x84),
                warn: Rgba8::rgb(0xE0, 0xA8, 0x4A),
                bad: Rgba8::rgb(0xE0, 0x6B, 0x60),
                info: Rgba8::rgb(0x6B, 0xA8, 0xDE),
                entity_concept: Rgba8::rgb(0x6C, 0xCB, 0x9D),
                entity_method: Rgba8::rgb(0x6B, 0xA8, 0xDE),
                entity_conclusion: Rgba8::rgb(0xE0, 0xA8, 0x4A),
                entity_paper: Rgba8::rgb(0xB5, 0x94, 0xEC),
                ann_amber: Rgba8::rgb(0xD9, 0x9A, 0x2B),
                ann_rose: Rgba8::rgb(0xE0, 0x75, 0x6B),
                ann_sky: Rgba8::rgb(0x5B, 0x9F, 0xE8),
                ann_green: Rgba8::rgb(0x5A, 0xA8, 0x77),
                ann_violet: Rgba8::rgb(0x9B, 0x7F, 0xD4),
                is_dark: true,
            },
        }
    }
}
