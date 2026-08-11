//! 点击宠物 → 把对应会话的 Claude Code 窗口唤到前台。
//! 这是宠物最大的实用价值，也是最依赖平台的一块。
//!
//! ## 为什么用 `open -a` 而不是 osascript
//!
//! 直觉上会写 `osascript -e 'tell application "Claude" to activate'`，但那是 Apple Event，
//! 在 macOS 上属于 **Automation 权限**：
//!   - 首次调用会弹一个"CC-Pet 想要控制 Claude"的系统对话框
//!   - 用户点了"不允许"之后就永久静默失败，且没有明显的重新授权入口
//!   - 签名 + 硬化运行时下还需要 `com.apple.security.automation.apple-events` entitlement
//!     和 Info.plist 里的 NSAppleEventsUsageDescription
//!
//! `open -a` 走的是 LaunchServices，**不需要任何权限**，也能把已运行的应用激活到前台。
//! 代价是只能激活应用整体，不能精确切到某个 session 的窗口 —— 但 Claude Code Desktop
//! 本来也没有暴露按 session 定位窗口的接口，所以现阶段没有损失。
//!
//! 将来如果要做窗口级精确跳转，再引入 Apple Event 那套权限声明不迟。

use std::path::PathBuf;

/// 默认候选。用户可以在 ~/.claude/cc-pet/config.json 里用 `activateApp` 覆盖。
#[cfg(target_os = "macos")]
const MAC_CANDIDATES: &[&str] = &["Claude", "Claude Code"];

fn config_path() -> PathBuf {
    dirs::home_dir()
        .unwrap_or_default()
        .join(".claude")
        .join("cc-pet")
        .join("config.json")
}

/// 读取用户覆盖的应用名/Bundle ID
fn configured_app() -> Option<String> {
    let raw = std::fs::read_to_string(config_path()).ok()?;
    let v: serde_json::Value = serde_json::from_str(&raw).ok()?;
    v.get("activateApp")?.as_str().map(str::to_string)
}

/// 把 Claude Code 唤到前台。
/// `_cwd` 是目标会话的工作目录，留给将来做窗口级精确跳转。
pub fn activate_session(_cwd: Option<String>) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let mut names: Vec<String> = Vec::new();
        if let Some(c) = configured_app() {
            names.push(c);
        }
        names.extend(MAC_CANDIDATES.iter().map(|s| s.to_string()));

        for name in &names {
            // Bundle ID 形式（含点且不含空格）用 -b，否则按应用名用 -a
            let flag = if name.contains('.') && !name.contains(' ') { "-b" } else { "-a" };
            let ok = std::process::Command::new("open")
                .args([flag, name])
                .status()
                .map(|s| s.success())
                .unwrap_or(false);
            if ok {
                return Ok(());
            }
        }
        Err(format!(
            "没找到 Claude Code（试过 {names:?}）。\
             如果你的应用名不同，在 {} 里写 {{\"activateApp\": \"你的应用名\"}}",
            config_path().display()
        ))
    }

    #[cfg(target_os = "windows")]
    {
        let app = configured_app().unwrap_or_else(|| "Claude".into());
        let script = format!(
            "$p = Get-Process -Name '{app}*' -ErrorAction SilentlyContinue | \
             Where-Object {{ $_.MainWindowHandle -ne 0 }} | Select-Object -First 1; \
             if ($p) {{ \
               Add-Type -AssemblyName Microsoft.VisualBasic; \
               [Microsoft.VisualBasic.Interaction]::AppActivate($p.Id) \
             }} else {{ exit 1 }}"
        );
        let ok = std::process::Command::new("powershell")
            .args(["-NoProfile", "-WindowStyle", "Hidden", "-Command", &script])
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        if ok { Ok(()) } else { Err("没找到 Claude Code 窗口".into()) }
    }

    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        let app = configured_app().unwrap_or_else(|| "Claude".into());
        std::process::Command::new("wmctrl")
            .args(["-a", &app])
            .status()
            .map_err(|_| "需要安装 wmctrl".to_string())
            .and_then(|s| if s.success() { Ok(()) } else { Err("没找到窗口".into()) })
    }
}

/// 供 `cc-pet doctor` 用：探测本机装了哪个 Claude 应用
#[cfg(target_os = "macos")]
pub fn detect_app() -> Option<String> {
    for name in MAC_CANDIDATES {
        let out = std::process::Command::new("mdfind")
            .arg(format!("kMDItemKind == 'Application' && kMDItemDisplayName == '{name}*'"))
            .output()
            .ok()?;
        if !out.stdout.is_empty() {
            return Some(name.to_string());
        }
    }
    None
}
