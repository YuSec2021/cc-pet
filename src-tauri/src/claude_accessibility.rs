//! Claude Desktop 远程 Cowork 状态兜底。
//!
//! 远程任务不会写本机 JSONL，也不会触发 Claude Code hooks。这里通过 macOS
//! Accessibility 读取当前 Claude 窗口的固定状态标签。只做精确字符串匹配，
//! 不返回、不记录任何聊天正文。

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Diagnostic {
    pub trusted: bool,
    pub pid: Option<i32>,
    pub app_element: bool,
    pub focused_window: bool,
    pub visited_nodes: usize,
    pub working: bool,
    pub reason: &'static str,
}

#[cfg(target_os = "macos")]
mod macos {
    use super::Diagnostic;
    use std::ffi::{c_char, c_int, c_long, c_void, CString};
    use std::process::Command;
    use std::ptr;

    type CFTypeRef = *const c_void;
    type CFStringRef = *const c_void;
    type CFArrayRef = *const c_void;
    type CFDictionaryRef = *const c_void;
    type AXUIElementRef = *const c_void;

    const UTF8: u32 = 0x0800_0100;
    const AX_OK: i32 = 0;
    const MAX_NODES: usize = 2_500;
    const MAX_DEPTH: usize = 28;

    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn AXIsProcessTrusted() -> bool;
        fn AXIsProcessTrustedWithOptions(options: CFDictionaryRef) -> bool;
        fn AXUIElementCreateApplication(pid: c_int) -> AXUIElementRef;
        fn AXUIElementCopyAttributeValue(
            element: AXUIElementRef,
            attribute: CFStringRef,
            value: *mut CFTypeRef,
        ) -> i32;
        static kAXTrustedCheckOptionPrompt: CFStringRef;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFRelease(value: CFTypeRef);
        fn CFGetTypeID(value: CFTypeRef) -> usize;
        fn CFStringGetTypeID() -> usize;
        fn CFArrayGetTypeID() -> usize;
        fn CFStringCreateWithCString(
            allocator: *const c_void,
            string: *const c_char,
            encoding: u32,
        ) -> CFStringRef;
        fn CFStringGetCString(
            string: CFStringRef,
            buffer: *mut c_char,
            buffer_size: c_long,
            encoding: u32,
        ) -> bool;
        fn CFArrayGetCount(array: CFArrayRef) -> c_long;
        fn CFArrayGetValueAtIndex(array: CFArrayRef, index: c_long) -> CFTypeRef;
        fn CFDictionaryCreate(
            allocator: *const c_void,
            keys: *const *const c_void,
            values: *const *const c_void,
            count: c_long,
            key_callbacks: *const c_void,
            value_callbacks: *const c_void,
        ) -> CFDictionaryRef;
        static kCFBooleanTrue: CFTypeRef;
        static kCFTypeDictionaryKeyCallBacks: c_void;
        static kCFTypeDictionaryValueCallBacks: c_void;
    }

    struct OwnedCf(CFTypeRef);
    impl Drop for OwnedCf {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { CFRelease(self.0) };
            }
        }
    }

    fn cf_string(value: &str) -> Option<OwnedCf> {
        let value = CString::new(value).ok()?;
        let raw = unsafe { CFStringCreateWithCString(ptr::null(), value.as_ptr(), UTF8) };
        (!raw.is_null()).then_some(OwnedCf(raw))
    }

    fn attribute(element: AXUIElementRef, name: &str) -> Option<OwnedCf> {
        let name = cf_string(name)?;
        let mut value: CFTypeRef = ptr::null();
        let result = unsafe {
            AXUIElementCopyAttributeValue(element, name.0 as CFStringRef, &mut value)
        };
        (result == AX_OK && !value.is_null()).then_some(OwnedCf(value))
    }

    fn matches_working_label(value: CFTypeRef) -> bool {
        if value.is_null() || unsafe { CFGetTypeID(value) } != unsafe { CFStringGetTypeID() } {
            return false;
        }
        let mut buffer = [0_i8; 256];
        if !unsafe {
            CFStringGetCString(
                value as CFStringRef,
                buffer.as_mut_ptr(),
                buffer.len() as c_long,
                UTF8,
            )
        } {
            return false;
        }
        let bytes: Vec<u8> = buffer
            .iter()
            .take_while(|&&c| c != 0)
            .map(|&c| c as u8)
            .collect();
        matches!(
            bytes.as_slice(),
            b"Claude is responding"
                | b"Currently streaming message"
                | b"Stop response"
                | b"Claude \xe6\xad\xa3\xe5\x9c\xa8\xe5\x93\x8d\xe5\xba\x94"
                | b"\xe5\x81\x9c\xe6\xad\xa2\xe5\x93\x8d\xe5\xba\x94"
        )
    }

    fn tree_has_working_label(element: AXUIElementRef, depth: usize, seen: &mut usize) -> bool {
        if element.is_null() || depth > MAX_DEPTH || *seen >= MAX_NODES {
            return false;
        }
        *seen += 1;

        for name in ["AXTitle", "AXValue", "AXDescription", "AXHelp"] {
            if let Some(value) = attribute(element, name) {
                if matches_working_label(value.0) {
                    return true;
                }
            }
        }

        // Chromium 不同版本对 Web 内容可能暴露不同的 children 属性。
        for children_name in ["AXChildren", "AXVisibleChildren", "AXChildrenInNavigationOrder"] {
            let Some(children) = attribute(element, children_name) else { continue };
            if unsafe { CFGetTypeID(children.0) } != unsafe { CFArrayGetTypeID() } {
                continue;
            }
            let array = children.0 as CFArrayRef;
            let count = unsafe { CFArrayGetCount(array) }.max(0);
            if count == 0 {
                continue;
            }
            for index in 0..count {
                let child = unsafe { CFArrayGetValueAtIndex(array, index) };
                if tree_has_working_label(child as AXUIElementRef, depth + 1, seen) {
                    return true;
                }
            }
            // 三个属性通常指向同一批元素；只遍历首个非空结果，避免重复扫描。
            return false;
        }
        false
    }

    pub fn is_trusted() -> bool {
        unsafe { AXIsProcessTrusted() }
    }

    pub fn request_permission() -> bool {
        unsafe {
            let key = kAXTrustedCheckOptionPrompt as *const c_void;
            let value = kCFBooleanTrue as *const c_void;
            let options = CFDictionaryCreate(
                ptr::null(),
                &key,
                &value,
                1,
                &kCFTypeDictionaryKeyCallBacks as *const _ as *const c_void,
                &kCFTypeDictionaryValueCallBacks as *const _ as *const c_void,
            );
            if options.is_null() {
                return false;
            }
            let trusted = AXIsProcessTrustedWithOptions(options);
            CFRelease(options);
            trusted
        }
    }

    pub fn claude_pid() -> Option<i32> {
        let output = Command::new("pgrep").args(["-x", "Claude"]).output().ok()?;
        if !output.status.success() {
            return None;
        }
        String::from_utf8_lossy(&output.stdout)
            .lines()
            .find_map(|line| line.trim().parse::<i32>().ok())
    }

    pub fn is_working(pid: i32) -> Option<bool> {
        if !is_trusted() {
            return None;
        }
        let app = unsafe { AXUIElementCreateApplication(pid as c_int) };
        if app.is_null() {
            return None;
        }
        let app = OwnedCf(app);

        // 优先当前窗口，避免后台历史窗口中的不可见控件造成误报。
        if let Some(window) = attribute(app.0 as AXUIElementRef, "AXFocusedWindow") {
            let mut seen = 0;
            return Some(tree_has_working_label(window.0 as AXUIElementRef, 0, &mut seen));
        }
        Some(false)
    }

    pub fn diagnose() -> Diagnostic {
        let trusted = is_trusted();
        if !trusted {
            return Diagnostic {
                trusted,
                pid: None,
                app_element: false,
                focused_window: false,
                visited_nodes: 0,
                working: false,
                reason: "accessibility_not_trusted",
            };
        }
        let Some(pid) = claude_pid() else {
            return Diagnostic {
                trusted,
                pid: None,
                app_element: false,
                focused_window: false,
                visited_nodes: 0,
                working: false,
                reason: "claude_process_not_found",
            };
        };
        let raw_app = unsafe { AXUIElementCreateApplication(pid as c_int) };
        if raw_app.is_null() {
            return Diagnostic {
                trusted,
                pid: Some(pid),
                app_element: false,
                focused_window: false,
                visited_nodes: 0,
                working: false,
                reason: "application_element_unavailable",
            };
        }
        let app = OwnedCf(raw_app);
        let Some(window) = attribute(app.0 as AXUIElementRef, "AXFocusedWindow") else {
            return Diagnostic {
                trusted,
                pid: Some(pid),
                app_element: true,
                focused_window: false,
                visited_nodes: 0,
                working: false,
                reason: "focused_window_unavailable",
            };
        };
        let mut visited_nodes = 0;
        let working = tree_has_working_label(window.0 as AXUIElementRef, 0, &mut visited_nodes);
        Diagnostic {
            trusted,
            pid: Some(pid),
            app_element: true,
            focused_window: true,
            visited_nodes,
            working,
            reason: if working { "working_label_found" } else { "working_label_not_found" },
        }
    }
}

#[cfg(target_os = "macos")]
pub use macos::{claude_pid, diagnose, is_trusted, is_working, request_permission};

#[cfg(not(target_os = "macos"))]
pub fn is_trusted() -> bool { false }
#[cfg(not(target_os = "macos"))]
pub fn request_permission() -> bool { false }
#[cfg(not(target_os = "macos"))]
pub fn claude_pid() -> Option<i32> { None }
#[cfg(not(target_os = "macos"))]
pub fn is_working(_: i32) -> Option<bool> { None }
#[cfg(not(target_os = "macos"))]
pub fn diagnose() -> Diagnostic {
    Diagnostic {
        trusted: false,
        pid: None,
        app_element: false,
        focused_window: false,
        visited_nodes: 0,
        working: false,
        reason: "unsupported_platform",
    }
}
