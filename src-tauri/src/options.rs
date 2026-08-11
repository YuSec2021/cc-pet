//! 用户选项。持久化到 ~/.claude/cc-pet/options.json。
//! 这三个开关是 DESIGN.md §5.4 的"三重逃生舱"——每个用户都必须能让宠物闭嘴。

use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Clone, Copy, Debug, Default, PartialEq)]
#[serde(default)]
pub struct Options {
    /// 完全隐藏宠物（daemon 仍在收事件，恢复时状态是准的）
    pub paused: bool,
    /// 只在 blocked 时浮出来，平时隐形
    pub only_blocked: bool,
    /// 折叠成 12px 状态圆点
    pub mini: bool,
}

impl Options {
    fn path() -> std::path::PathBuf {
        crate::home_dir().join("options.json")
    }

    pub fn load() -> Self {
        std::fs::read_to_string(Self::path())
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    }

    pub fn save(&self) {
        let p = Self::path();
        if let Some(d) = p.parent() {
            let _ = std::fs::create_dir_all(d);
        }
        if let Ok(s) = serde_json::to_string_pretty(self) {
            let _ = std::fs::write(p, s);
        }
    }
}
