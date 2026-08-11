//! transcript 通道：监听 Claude Code 写的会话 JSONL，反推状态。
//!
//! 为什么需要：Claude Code Desktop / Cowork **不触发** ~/.claude/settings.json 里的 hooks
//! （anthropics/claude-code#63360、#40495）。只靠 hook 通道，宠物在 Desktop 上永远不动。
//!
//! 设计：产出与 hook 完全相同的合成事件名，直接喂给现有 Arbiter，状态机零改动。
//!
//! 这是 lite/src/transcript.mjs 的 Rust 镜像。那边有 21 个测试 + 真实 709 行会话回放
//! 验证过启发式参数，改这里请同步改那边并跑 `npm test`。
//!
//! ⚠️ 目录布局和字段都是未公开的内部实现，升级可能失效。所有解析必须容错。

use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime};

pub const BLOCKED_AFTER: Duration = Duration::from_millis(8_000);
/// 回合结束的**兜底**超时。首选是结构信号（见 consume 里的 "prompt" 分支）。
///
/// 设到 60 秒是因为：助手调工具前常先写开场白，transcript 里是一条 assistant_text，
/// 之后隔几秒到几十秒才出现 tool_use。实测一个会话 assistant_text 出现 75 次，
/// 只有 15 次是真回合结束，另外 61 次都是开场白。短超时 = 每写一次开场白就闪一下"完成"。
///
/// 真实会话实测（基准 18 个回合）：1.5s→74 次误入 review；60s→15 次；纯结构→14 次。
pub const STOP_AFTER: Duration = Duration::from_secs(60);

/// 文件轮询间隔。Claude Code 落盘本身要 ~2s，这里不该再叠加明显延迟。
pub const POLL_INTERVAL: Duration = Duration::from_millis(150);
pub const STALE_AFTER: Duration = Duration::from_secs(30 * 60);
const SLOW_FACTOR: u32 = 4;

/// 天然慢的工具放宽 blocked 阈值，否则 WebFetch 会被当成"在等人确认"
fn blocked_limit(tool: &str) -> Duration {
    let slow = tool.starts_with("mcp__")
        || matches!(tool, "WebFetch" | "WebSearch" | "Task" | "Agent");
    if slow { BLOCKED_AFTER * SLOW_FACTOR } else { BLOCKED_AFTER }
}

/// 候选 transcript 根目录
pub fn transcript_roots() -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Some(home) = dirs::home_dir() {
        // Claude Code CLI
        push_dir(&mut out, home.join(".claude").join("projects"));
        // 兜底：Application Support
        let app = home.join("Library").join("Application Support").join("Claude");
        push_dir(&mut out, app.join("projects"));

        // Claude Desktop / Cowork 的持久会话不在 projects 直属目录，而是：
        // local-agent-mode-sessions/<org>/<plugin>/local_*/.claude/projects。
        // 不能直接递归 watch 整个 local-agent-mode-sessions（里面还有大量缓存），
        // 只发现并监听精确的 .claude/projects 根目录。
        find_cowork_project_roots(
            &app.join("local-agent-mode-sessions"),
            0,
            &mut out,
        );
    }
    // Desktop / Cowork：$TMPDIR/claude-hostloop-*/<hash>/projects
    let tmp = std::env::temp_dir();
    if let Ok(rd) = fs::read_dir(&tmp) {
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            if !name.starts_with("claude-hostloop") {
                continue;
            }
            let base = e.path();
            push_dir(&mut out, base.join("projects"));
            if let Ok(sub) = fs::read_dir(&base) {
                for s in sub.flatten() {
                    push_dir(&mut out, s.path().join("projects"));
                }
            }
        }
    }
    out
}

fn find_cowork_project_roots(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    // 实际布局从 local-agent-mode-sessions 到 projects 为 5 层；留一层兼容余量。
    if depth > 6 {
        return;
    }
    let Ok(rd) = fs::read_dir(dir) else { return };
    for entry in rd.flatten() {
        let path = entry.path();
        let Ok(meta) = entry.metadata() else { continue };
        if !meta.is_dir() {
            continue;
        }
        if entry.file_name() == "projects"
            && path.parent().and_then(Path::file_name).map(|n| n == ".claude").unwrap_or(false)
        {
            out.push(path);
            continue;
        }
        find_cowork_project_roots(&path, depth + 1, out);
    }
}

fn push_dir(v: &mut Vec<PathBuf>, p: PathBuf) {
    if p.is_dir() {
        v.push(p);
    }
}

fn find_jsonl(dir: &Path, depth: usize, out: &mut Vec<(PathBuf, SystemTime)>) {
    if depth > 4 {
        return;
    }
    let Ok(rd) = fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let p = e.path();
        let Ok(md) = e.metadata() else { continue };
        if md.is_dir() {
            find_jsonl(&p, depth + 1, out);
        } else if p.extension().map(|x| x == "jsonl").unwrap_or(false) {
            if let Ok(m) = md.modified() {
                out.push((p, m));
            }
        }
    }
}

/// 一条记录里对状态有意义的部分
#[derive(Debug, Clone, Default)]
struct Rec {
    kind: &'static str, // prompt | user_message | thinking | tool_use | tool_result | assistant_text | other
    session_id: String,
    cwd: String,
    uuid: String,
    tool: String,
    text: String,
    is_sidechain: bool,
    is_error: bool,
}

fn classify(v: &Value) -> Option<Rec> {
    let ty = v.get("type")?.as_str()?;
    let mut r = Rec {
        session_id: v.get("sessionId").and_then(|x| x.as_str()).unwrap_or("").to_string(),
        cwd: v.get("cwd").and_then(|x| x.as_str()).unwrap_or("").to_string(),
        uuid: v.get("uuid").and_then(|x| x.as_str()).unwrap_or("").to_string(),
        is_sidechain: v.get("isSidechain").and_then(|x| x.as_bool()).unwrap_or(false),
        ..Default::default()
    };

    if ty == "last-prompt" {
        r.kind = "prompt";
        r.text = v.get("lastPrompt").and_then(|x| x.as_str()).unwrap_or("").to_string();
        return Some(r);
    }

    let content = v.get("message").and_then(|m| m.get("content"));
    let blocks: Vec<&Value> = match content {
        Some(Value::Array(a)) => a.iter().collect(),
        _ => Vec::new(),
    };
    let block_type = |t: &str| blocks.iter().find(|b| b.get("type").and_then(|x| x.as_str()) == Some(t));

    match ty {
        "assistant" => {
            if let Some(tu) = block_type("tool_use") {
                r.kind = "tool_use";
                r.tool = tu.get("name").and_then(|x| x.as_str()).unwrap_or("").to_string();
            } else if block_type("thinking").is_some() {
                r.kind = "thinking";
            } else if block_type("text").is_some() {
                r.kind = "assistant_text";
            } else {
                r.kind = "other";
            }
        }
        "user" => {
            if let Some(tr) = block_type("tool_result") {
                r.kind = "tool_result";
                r.is_error = tr.get("is_error").and_then(|x| x.as_bool()).unwrap_or(false);
            } else {
                r.kind = "user_message";
                r.text = match content {
                    Some(Value::String(s)) => s.chars().take(200).collect(),
                    _ => blocks
                        .iter()
                        .filter_map(|b| b.get("text").and_then(|x| x.as_str()))
                        .collect::<Vec<_>>()
                        .join(" ")
                        .chars()
                        .take(200)
                        .collect(),
                };
            }
        }
        _ => r.kind = "other",
    }
    Some(r)
}

struct FileState {
    offset: u64,
    session_id: String,
    cwd: String,
    pending: Option<(String, Instant)>, // (tool, 发出时间)
    blocked_sent: bool,
    last_activity: Instant,
    last_kind: &'static str,
    stop_sent: bool,
    turn_active: bool,
    turn_end: bool,          // 助手已说完话、正在等安静 —— 回合结束的候选态
    last_prompt: String,
    seen: HashSet<String>,
}

pub struct TranscriptWatcher {
    files: HashMap<PathBuf, FileState>,
}

/// 合成事件：(事件名, session_id, cwd, tool_name)
pub type SynthEvent = (&'static str, String, String, String);

impl Default for TranscriptWatcher {
    fn default() -> Self {
        Self::new()
    }
}

impl TranscriptWatcher {
    pub fn new() -> Self {
        Self { files: HashMap::new() }
    }

    /// 发现新的活跃会话文件。新文件从**当前文件尾**开始读，不回放历史。
    pub fn scan(&mut self, out: &mut Vec<SynthEvent>) {
        let now = SystemTime::now();
        for root in transcript_roots() {
            let mut found = Vec::new();
            find_jsonl(&root, 0, &mut found);
            for (path, mtime) in found {
                if now.duration_since(mtime).map(|d| d > STALE_AFTER).unwrap_or(true) {
                    continue;
                }
                if self.files.contains_key(&path) {
                    continue;
                }
                self.adopt(&path, out);
            }
        }
    }

    fn adopt(&mut self, path: &Path, out: &mut Vec<SynthEvent>) {
        let Ok(md) = fs::metadata(path) else { return };
        let size = md.len();

        // 读尾部拿 sessionId / cwd，但不当作新事件
        let tail = read_range(path, size.saturating_sub(256 * 1024), size);
        let recs: Vec<Rec> = tail.lines().filter_map(|l| serde_json::from_str::<Value>(l).ok())
            .filter_map(|v| classify(&v)).collect();
        let Some(meta) = recs.iter().rev().find(|r| !r.session_id.is_empty()) else { return };

        let st = FileState {
            offset: size,
            session_id: meta.session_id.clone(),
            cwd: meta.cwd.clone(),
            pending: None,
            blocked_sent: false,
            last_activity: Instant::now(),
            last_kind: "",
            stop_sent: true,
            turn_active: true,
            turn_end: false,
            last_prompt: recs.iter().rev().find(|r| r.kind == "prompt")
                .map(|r| r.text.clone()).unwrap_or_default(),
            seen: HashSet::new(),
        };
        out.push(("SessionStart", st.session_id.clone(), st.cwd.clone(), String::new()));
        self.files.insert(path.to_path_buf(), st);
    }

    /// 读增量 + 超时判断，返回这一轮产生的合成事件
    pub fn pump(&mut self) -> Vec<SynthEvent> {
        let mut out = Vec::new();
        let now = Instant::now();
        let paths: Vec<PathBuf> = self.files.keys().cloned().collect();

        for path in paths {
            self.pump_one(&path, now, &mut out);
        }
        out
    }

    /// 文件系统通知路径：只读取真正发生变化的 JSONL。
    /// 新文件仍从当前尾部采纳，保持“不回放历史”的既有语义。
    pub fn pump_path(&mut self, path: &Path) -> Vec<SynthEvent> {
        let mut out = Vec::new();
        if path.extension().map(|x| x == "jsonl").unwrap_or(false)
            && !self.files.contains_key(path)
        {
            let fresh = fs::metadata(path)
                .and_then(|m| m.modified())
                .ok()
                .and_then(|m| SystemTime::now().duration_since(m).ok())
                .map(|age| age <= STALE_AFTER)
                .unwrap_or(false);
            if fresh {
                self.adopt(path, &mut out);
            }
        }
        if self.files.contains_key(path) {
            self.pump_one(path, Instant::now(), &mut out);
        }
        out
    }

    /// blocked / Stop 的时间阈值仍按 150ms 检查，但不再为此 stat 每个文件。
    pub fn check_timers(&mut self) -> Vec<SynthEvent> {
        let mut out = Vec::new();
        let now = Instant::now();
        let paths: Vec<PathBuf> = self.files.keys().cloned().collect();
        for path in paths {
            if !self.files.contains_key(&path) {
                continue;
            }
            self.timers_check(&path, now, &mut out);
            if now.duration_since(self.files[&path].last_activity) > STALE_AFTER {
                self.retire(&path, &mut out);
            }
        }
        out
    }

    fn pump_one(&mut self, path: &Path, now: Instant, out: &mut Vec<SynthEvent>) {
        let size = match fs::metadata(path) {
            Ok(m) => m.len(),
            Err(_) => {
                self.retire(path, out);
                return;
            }
        };

        {
            let st = self.files.get_mut(path).unwrap();
            if size < st.offset {
                st.offset = 0; // 被截断/重建
            }
        }
        let from = self.files[path].offset;
        if size > from {
            let chunk = read_range(path, from, size);
            self.files.get_mut(path).unwrap().offset = size;
            for line in chunk.lines() {
                let line = line.trim();
                if line.is_empty() {
                    continue;
                }
                if let Ok(v) = serde_json::from_str::<Value>(line) {
                    if let Some(r) = classify(&v) {
                        self.consume(path, r, out);
                    }
                }
            }
        }

        self.timers_check(path, now, out);
        if now.duration_since(self.files[path].last_activity) > STALE_AFTER {
            self.retire(path, out);
        }
    }

    fn consume(&mut self, path: &Path, r: Rec, out: &mut Vec<SynthEvent>) {
        let st = self.files.get_mut(path).unwrap();
        if !r.uuid.is_empty() {
            if !st.seen.insert(r.uuid.clone()) {
                return;
            }
            if st.seen.len() > 2000 {
                st.seen.clear();
            }
        }
        // ── 噪音过滤（关键）────────────────────────────
        // transcript 里混着 mode / attachment / queue-operation，以及文本没变的
        // last-prompt 检查点。实测每个回合都以固定模式收尾：
        //   assistant_text → prompt → queue-operation → queue-operation
        // 让它们参与推导会覆盖 last_kind，回合结束**永远判定不出来**，
        // 宠物卡死在 working。必须完全跳过：不改 last_kind、不重置 stop_sent、
        // 也不刷新 last_activity（刷新会把安静计时无限推后）。
        let is_noise = r.kind == "other"
            || r.kind == "assistant_other"
            || (r.kind == "prompt" && (r.text.is_empty() || r.text == st.last_prompt));
        if is_noise {
            return;
        }

        // ── 回合结束的精确信号（关键）────────────────────
        // 助手写完最终回复后，Claude Code 立刻补一条 last-prompt 检查点。
        // 实测：assistant_text 后面跟 last-prompt = 真回合结束（14 次，0 误报）；
        //       assistant_text 后面跟 tool_use    = 只是开场白（61 次）。
        // 在 turn_end 状态下收到 prompt 就是结束确认 —— 零延迟，不用等静默超时去猜。
        if r.kind == "prompt" && st.turn_end && st.pending.is_none() {
            st.last_activity = Instant::now();
            st.stop_sent = true;
            st.turn_active = false;
            st.turn_end = false;
            out.push(("Stop", st.session_id.clone(), st.cwd.clone(), String::new()));
            return;
        }

        st.last_activity = Instant::now();
        if st.cwd.is_empty() && !r.cwd.is_empty() {
            st.cwd = r.cwd.clone();
        }
        // 任何新记录都意味着"还在动"，重新武装回合结束检测
        st.stop_sent = false;

        let sid = st.session_id.clone();
        let cwd = st.cwd.clone();
        let mut emit = |ev: &'static str, tool: String| out.push((ev, sid.clone(), cwd.clone(), tool));

        match r.kind {
            // type:'user' 且非 tool_result —— 真·用户发言，最可靠的回合起点
            "user_message" => {
                st.last_prompt = r.text.clone();
                st.turn_active = true;
                st.turn_end = false;
                st.pending = None;
                emit("UserPromptSubmit", String::new());
            }
            // type:'last-prompt' 是中途反复写入的检查点，不是"提交了新消息"。
            // 实测一个会话出现 57 次但只对应 5 条真实用户消息，必须按文本去重。
            "prompt" => {
                if !r.text.is_empty() && r.text != st.last_prompt {
                    st.last_prompt = r.text.clone();
                    st.turn_active = true;
                    st.turn_end = false;
                    st.pending = None;
                    emit("UserPromptSubmit", String::new());
                }
            }
            // 工具循环中间的 thinking 仍算 working；只有回合没开始时才是真"在想"
            "thinking" => {
                st.turn_end = false;
                if !st.turn_active {
                    st.turn_active = true;
                    emit("UserPromptSubmit", String::new());
                }
            }
            "tool_use" => {
                st.turn_active = true;
                st.turn_end = false;
                if r.is_sidechain {
                    emit("SubagentStart", r.tool.clone());
                } else {
                    st.pending = Some((r.tool.clone(), Instant::now()));
                    st.blocked_sent = false;
                    emit("PreToolUse", r.tool.clone());
                }
            }
            "tool_result" => {
                st.turn_end = false;
                if r.is_sidechain {
                    emit("SubagentStop", String::new());
                } else {
                    let tool = st.pending.take().map(|(t, _)| t).unwrap_or_default();
                    emit(
                        if r.is_error { "PostToolUseFailure" } else { "PostToolUse" },
                        tool.clone(),
                    );
                    // 之前误判成 blocked 的，结果一到就退回 working
                    if st.blocked_sent {
                        st.blocked_sent = false;
                        emit("PreToolUse", tool);
                    }
                }
            }
            "assistant_text" => {
                // 助手说完了话。是不是真回合结束，看接下来会不会安静
                st.turn_end = true;
                st.pending = None;
            }
            _ => {}
        }
        st.last_kind = r.kind;
    }

    fn timers_check(&mut self, path: &Path, now: Instant, out: &mut Vec<SynthEvent>) {
        let st = self.files.get_mut(path).unwrap();
        let (sid, cwd) = (st.session_id.clone(), st.cwd.clone());

        // 1) tool_use 迟迟等不到结果 → 多半在等人点确认
        if let Some((tool, at)) = st.pending.clone() {
            if !st.blocked_sent && now.duration_since(at) >= blocked_limit(&tool) {
                st.blocked_sent = true;
                out.push(("PermissionRequest", sid.clone(), cwd.clone(), tool));
            }
        }

        // 2) 助手说完话之后安静下来 → 回合结束。
        //    用显式的 turn_end 标志而不是 last_kind：后者会被后续记录覆盖，
        //    而 transcript 里回合收尾后必定还跟着 last-prompt / queue-operation。
        if !st.stop_sent
            && st.pending.is_none()
            && st.turn_end
            && now.duration_since(st.last_activity) >= STOP_AFTER
        {
            st.stop_sent = true;
            st.turn_active = false;
            st.turn_end = false;
            out.push(("Stop", sid, cwd, String::new()));
        }
    }

    fn retire(&mut self, path: &Path, out: &mut Vec<SynthEvent>) {
        if let Some(st) = self.files.remove(path) {
            out.push(("SessionEnd", st.session_id, st.cwd, String::new()));
        }
    }
}

fn read_range(path: &Path, from: u64, to: u64) -> String {
    if to <= from {
        return String::new();
    }
    let Ok(mut f) = fs::File::open(path) else { return String::new() };
    if f.seek(SeekFrom::Start(from)).is_err() {
        return String::new();
    }
    let mut buf = vec![0u8; (to - from) as usize];
    match f.read_exact(&mut buf) {
        Ok(_) => String::from_utf8_lossy(&buf).into_owned(),
        Err(_) => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn discovers_nested_cowork_projects_root() {
        let unique = format!(
            "cc-pet-cowork-root-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        let root = std::env::temp_dir().join(unique);
        let projects = root
            .join("org")
            .join("plugin")
            .join("local_session")
            .join(".claude")
            .join("projects");
        fs::create_dir_all(&projects).unwrap();

        let mut found = Vec::new();
        find_cowork_project_roots(&root, 0, &mut found);
        assert_eq!(found, vec![projects]);

        fs::remove_dir_all(root).unwrap();
    }
    use serde_json::json;

    #[test]
    fn classify_tool_use() {
        let v = json!({
            "type": "assistant", "sessionId": "s1", "cwd": "/a/b", "uuid": "u1",
            "message": { "role": "assistant", "content": [{ "type": "tool_use", "name": "Edit", "id": "t1" }] }
        });
        let r = classify(&v).unwrap();
        assert_eq!(r.kind, "tool_use");
        assert_eq!(r.tool, "Edit");
        assert_eq!(r.session_id, "s1");
    }

    #[test]
    fn classify_tool_result_error() {
        let v = json!({
            "type": "user", "sessionId": "s1",
            "message": { "content": [{ "type": "tool_result", "tool_use_id": "t1", "is_error": true }] }
        });
        let r = classify(&v).unwrap();
        assert_eq!(r.kind, "tool_result");
        assert!(r.is_error);
    }

    #[test]
    fn classify_last_prompt() {
        let v = json!({ "type": "last-prompt", "lastPrompt": "帮我改bug", "sessionId": "s1" });
        let r = classify(&v).unwrap();
        assert_eq!(r.kind, "prompt");
        assert_eq!(r.text, "帮我改bug");
    }

    #[test]
    fn classify_unknown_is_safe() {
        assert_eq!(classify(&json!({ "type": "some-future-type" })).unwrap().kind, "other");
        assert!(classify(&json!({ "no_type": 1 })).is_none());
    }

    #[test]
    fn slow_tools_get_longer_blocked_window() {
        assert_eq!(blocked_limit("Bash"), BLOCKED_AFTER);
        assert_eq!(blocked_limit("Edit"), BLOCKED_AFTER);
        assert!(blocked_limit("WebFetch") > BLOCKED_AFTER);
        assert!(blocked_limit("mcp__x__y") > BLOCKED_AFTER);
    }
}
