//! SessionStore + StateArbiter。
//!
//! 与 lite/src/arbiter.mjs 是同一套逻辑的两个实现，行为必须一致。
//! JS 侧有 25 个测试守着；改这里时请同步改那边，并跑 `npm test`。
//! 对应 DESIGN.md §2.3 / §3.1 / §4.3。

use serde::Serialize;
use std::collections::HashMap;
use std::time::{Duration, Instant};

pub const MIN_DWELL: Duration = Duration::from_millis(400);
pub const FAIL_THRESHOLD: u32 = 3;
/// review 停留多久后自动回落到 idle。
/// review 的语义是"刚完成，去看看 diff"，是瞬时提示而非长期状态；
/// 没有衰减的话宠物会一直举着包裹，看起来像卡死。
pub const REVIEW_LINGER: Duration = Duration::from_secs(45);

/// idle 持续多久进入 sleeping。只对 idle 生效 ——
/// working / thinking / blocked / failed 一律豁免，否则一个跑十分钟的构建
/// 期间没有任何事件，宠物会在 agent 还在干活时睡过去。
pub const IDLE_TO_SLEEP: Duration = Duration::from_secs(5 * 60);

/// 兜底：任何会话这么久没事件都强制回收
pub const SESSION_IDLE_TIMEOUT: Duration = Duration::from_secs(30 * 60);

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum State {
    Sleeping,
    Idle,
    Thinking,
    Working,
    Review,
    Failed,
    Blocked,
}

impl State {
    /// DESIGN.md §2.3：优先级仲裁。"需要人"永远压过"正在跑"。
    pub fn priority(self) -> u8 {
        match self {
            State::Sleeping => 0,
            State::Idle => 20,
            State::Thinking => 40,
            State::Working => 50,
            State::Review => 80,
            State::Failed => 90,
            State::Blocked => 100,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            State::Sleeping => "sleeping",
            State::Idle => "idle",
            State::Thinking => "thinking",
            State::Working => "working",
            State::Review => "review",
            State::Failed => "failed",
            State::Blocked => "blocked",
        }
    }

    pub fn color(self) -> &'static str {
        match self {
            State::Sleeping => "#6B7280",
            State::Idle => "#9CA3AF",
            State::Thinking => "#A78BFA",
            State::Working => "#3B82F6",
            State::Review => "#22C55E",
            State::Failed => "#F97316",
            State::Blocked => "#EF4444",
        }
    }
}

/// DESIGN.md §2.2：tool_name → working 子表情
pub fn sub_for_tool(tool: &str) -> &'static str {
    match tool {
        "Read" | "Glob" | "Grep" | "NotebookRead" => "reading",
        "Edit" | "Write" | "NotebookEdit" | "MultiEdit" => "typing",
        "Bash" | "BashOutput" => "running",
        "WebSearch" | "WebFetch" => "searching",
        "Task" | "Agent" => "delegating",
        "ToolSearch" | "Skill" => "searching",
        "TaskCreate" | "TaskUpdate" | "TaskList" | "TaskGet" | "TaskStop" => "typing",
        t if t.starts_with("mcp__") => "plugging",
        _ => "",
    }
}

#[derive(Clone, Debug)]
struct Session {
    id: String,
    name: String,
    cwd: String,
    state: State,
    sub: &'static str,
    source: &'static str,   // "hook" | "transcript"，UI 用来提示精度差异
    tool: String,
    failures: u32,
    subagents: u32,
    message: String,
    since: Instant,
    touched: Instant,
}

/// 从 hook payload 里挑出需要的字段。
/// 注意：`tool_input` 不在这里 —— DESIGN.md §3.5 要求立即丢弃，不进内存也不落盘。
#[derive(Debug, Default, serde::Deserialize)]
pub struct HookPayload {
    pub session_id: Option<String>,
    pub cwd: Option<String>,
    pub tool_name: Option<String>,
    pub notification_type: Option<String>,
    pub message: Option<String>,
    pub last_assistant_message: Option<String>,
    pub agent_type: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
pub struct SessionView {
    pub id: String,
    pub name: String,
    pub cwd: String,
    pub state: String,
    pub sub: String,
    pub source: String,
    pub tool: String,
    pub subagents: u32,
    pub message: String,
    pub color: String,
    #[serde(rename = "elapsedMs")]
    pub elapsed_ms: u64,
}

#[derive(Serialize, Clone, Debug)]
pub struct Snapshot {
    pub state: String,
    pub sub: String,
    pub color: String,
    #[serde(rename = "elapsedMs")]
    pub elapsed_ms: u64,
    pub winner: Option<SessionView>,
    pub sessions: Vec<SessionView>,
}

pub struct Arbiter {
    sessions: HashMap<String, Session>,
    /// 收到过真 hook 事件的会话。transcript 通道对这些会话不再插手 ——
    /// hook 有明确的 PermissionRequest，transcript 只能靠超时猜。
    hook_sessions: std::collections::HashSet<String>,
    displayed: State,
    displayed_sub: &'static str,
    displayed_since: Instant,
    displayed_session: Option<String>,
}

impl Default for Arbiter {
    fn default() -> Self {
        Self::new()
    }
}

impl Arbiter {
    pub fn new() -> Self {
        Self {
            sessions: HashMap::new(),
            hook_sessions: std::collections::HashSet::new(),
            displayed: State::Sleeping,
            displayed_sub: "",
            displayed_since: Instant::now(),
            displayed_session: None,
        }
    }

    fn touch(&mut self, id: &str, cwd: Option<&str>) -> &mut Session {
        let now = Instant::now();
        let s = self.sessions.entry(id.to_string()).or_insert_with(|| Session {
            id: id.to_string(),
            name: cwd.map(basename).unwrap_or_else(|| id.chars().take(8).collect()),
            cwd: cwd.unwrap_or_default().to_string(),
            state: State::Idle,
            sub: "",
            source: "hook",
            tool: String::new(),
            failures: 0,
            subagents: 0,
            message: String::new(),
            since: now,
            touched: now,
        });
        if let Some(c) = cwd {
            if s.cwd.is_empty() {
                s.cwd = c.to_string();
                s.name = basename(c);
            }
        }
        s.touched = now;
        s
    }

    /// 消费一个 hook 事件（来自 Claude Code CLI 的真实 hook）
    pub fn ingest(&mut self, event: &str, p: HookPayload) -> bool {
        let id = p.session_id.clone().unwrap_or_else(|| "unknown".into());
        self.hook_sessions.insert(id.clone());
        self.ingest_inner(event, p, false)
    }

    /// 消费一个 transcript 反推出来的合成事件。
    /// 该会话若已被真 hook 覆盖，直接丢弃，避免两条通道打架。
    pub fn ingest_transcript(&mut self, event: &str, p: HookPayload) -> bool {
        let id = p.session_id.clone().unwrap_or_default();
        if self.hook_sessions.contains(&id) {
            return false;
        }
        self.ingest_inner(event, p, true)
    }

    fn ingest_inner(&mut self, event: &str, p: HookPayload, from_transcript: bool) -> bool {
        let id = p.session_id.clone().unwrap_or_else(|| "unknown".into());

        if event == "SessionEnd" {
            self.sessions.remove(&id);
            return self.reevaluate();
        }

        let cwd = p.cwd.as_deref();
        let s = self.touch(&id, cwd);
        s.source = if from_transcript { "transcript" } else { "hook" };
        let tool = p.tool_name.clone().unwrap_or_default();

        match event {
            "SessionStart" => {
                s.failures = 0;
                s.subagents = 0;
                set(s, State::Idle, "");
            }
            "UserPromptSubmit" => set(s, State::Thinking, ""),
            "PreToolUse" => {
                s.tool = tool.clone();
                let sub = sub_for_tool(&tool);
                set(s, State::Working, sub);
            }
            "PostToolUse" => s.failures = 0, // 任一次成功即清零
            "PostToolUseFailure" => {
                s.failures += 1;
                if s.failures >= FAIL_THRESHOLD {
                    s.message = format!(
                        "{} 连续失败 {} 次",
                        if tool.is_empty() { "工具" } else { &tool },
                        s.failures
                    );
                    set(s, State::Failed, "");
                }
            }
            "PermissionRequest" => {
                s.message = format!("{} 需要确认", if tool.is_empty() { "工具" } else { &tool });
                set(s, State::Blocked, "");
            }
            "Elicitation" => {
                s.message = "MCP 需要输入".into();
                set(s, State::Blocked, "");
            }
            "Notification" => {
                let kind = p.notification_type.clone().unwrap_or_default();
                if kind == "agent_completed" {
                    set(s, State::Review, "");
                } else {
                    s.message = p.message.clone().unwrap_or_else(|| {
                        if kind.is_empty() { "需要你的输入".into() } else { kind.clone() }
                    });
                    set(s, State::Blocked, "");
                }
            }
            "SubagentStart" => s.subagents += 1,
            "SubagentStop" => s.subagents = s.subagents.saturating_sub(1),
            "Stop" => {
                s.failures = 0;
                s.message = p
                    .last_assistant_message
                    .as_deref()
                    .map(summarize)
                    .unwrap_or_else(|| "完成".into());
                set(s, State::Review, "");
            }
            "StopFailure" => {
                s.message = "API 错误，回合中断".into();
                set(s, State::Failed, "");
            }
            // 未知事件静默忽略（§9 风险对策：hook 事件名随版本变动时不炸）
            _ => return false,
        }

        self.reevaluate()
    }

    /// 重新评估展示态。返回 true 表示变了，调用方据此广播。
    /// 需要被定时调用 —— 被最小驻留挡下的切换要在期满时重评估，
    /// 否则宠物会静默卡死（这个坑 JS 侧的端到端测试踩到过）。
    pub fn reevaluate(&mut self) -> bool {
        let now = Instant::now();

        // 状态衰减：review 是瞬时提示，停一会儿就回落到 idle
        for s in self.sessions.values_mut() {
            if s.state == State::Review && now.duration_since(s.since) >= REVIEW_LINGER {
                s.state = State::Idle;
                s.sub = "";
                s.since = now;
            }
        }

        // 会话回收：只有 idle 的会话才因闲置被回收
        self.sessions.retain(|_, s| {
            let idle_too_long =
                s.state == State::Idle && now.duration_since(s.since) >= IDLE_TO_SLEEP;
            let hard_expired = now.duration_since(s.touched) > SESSION_IDLE_TIMEOUT;
            !idle_too_long && !hard_expired
        });

        let winner = self.winner_id();
        let (target, target_sub) = match winner.as_ref().and_then(|id| self.sessions.get(id)) {
            Some(s) => (s.state, s.sub),
            None => (State::Sleeping, ""),
        };

        if target == self.displayed && target_sub == self.displayed_sub {
            if winner != self.displayed_session {
                self.displayed_session = winner;
                return true;
            }
            return false;
        }

        // blocked 立即抢占；其余需满足最小驻留（§4.3）
        if target != State::Blocked && now.duration_since(self.displayed_since) < MIN_DWELL {
            return false;
        }

        self.displayed = target;
        self.displayed_sub = target_sub;
        self.displayed_since = now;
        self.displayed_session = winner;
        true
    }

    /// 下一次需要重评估的时刻。None 表示当前没有待决切换。
    pub fn next_wake(&self) -> Option<Duration> {
        let now = Instant::now();
        let winner = self.winner_id();
        let (target, target_sub) = match winner.as_ref().and_then(|id| self.sessions.get(id)) {
            Some(s) => (s.state, s.sub),
            None => (State::Sleeping, ""),
        };
        if target == self.displayed && target_sub == self.displayed_sub {
            return self.next_decay(now);
        }
        let elapsed = now.duration_since(self.displayed_since);
        let dwell = (elapsed < MIN_DWELL).then(|| MIN_DWELL - elapsed);
        // 与最近一个衰减截止取更早的：少了这个，review 永远等不到衰减
        [dwell, self.next_decay(now)].into_iter().flatten().min()
    }

    /// 最近一个状态衰减 / 会话回收的截止时间
    pub fn next_decay(&self, now: Instant) -> Option<Duration> {
        self.sessions
            .values()
            .filter_map(|s| match s.state {
                State::Review => REVIEW_LINGER.checked_sub(now.duration_since(s.since)),
                State::Idle => IDLE_TO_SLEEP.checked_sub(now.duration_since(s.since)),
                _ => None,
            })
            .min()
    }

    /// 用户已读：把 review / failed 立刻降回 idle，不用等衰减到期
    pub fn acknowledge(&mut self, session_id: Option<&str>) -> bool {
        let id = match session_id {
            Some(x) => x.to_string(),
            None => match &self.displayed_session {
                Some(x) => x.clone(),
                None => return false,
            },
        };
        let Some(s) = self.sessions.get_mut(&id) else { return false };
        if s.state != State::Review && s.state != State::Failed {
            return false;
        }
        s.state = State::Idle;
        s.sub = "";
        s.message.clear();
        s.since = Instant::now();
        self.reevaluate();
        true
    }

    fn winner_id(&self) -> Option<String> {
        self.sessions
            .values()
            .max_by(|a, b| {
                a.state
                    .priority()
                    .cmp(&b.state.priority())
                    // 同优先级取更早进入该状态的，避免来回跳
                    .then_with(|| b.since.cmp(&a.since))
            })
            .map(|s| s.id.clone())
    }

    pub fn snapshot(&self) -> Snapshot {
        let now = Instant::now();
        let view = |s: &Session| SessionView {
            id: s.id.clone(),
            name: s.name.clone(),
            cwd: s.cwd.clone(),
            state: s.state.as_str().into(),
            sub: s.sub.into(),
            source: s.source.into(),
            tool: s.tool.clone(),
            subagents: s.subagents,
            message: s.message.clone(),
            color: s.state.color().into(),
            elapsed_ms: now.duration_since(s.since).as_millis() as u64,
        };

        let mut sessions: Vec<_> = self.sessions.values().collect();
        sessions.sort_by(|a, b| b.state.priority().cmp(&a.state.priority()));

        Snapshot {
            state: self.displayed.as_str().into(),
            sub: self.displayed_sub.into(),
            color: self.displayed.color().into(),
            elapsed_ms: now.duration_since(self.displayed_since).as_millis() as u64,
            winner: self
                .displayed_session
                .as_ref()
                .and_then(|id| self.sessions.get(id))
                .map(view),
            sessions: sessions.into_iter().map(view).collect(),
        }
    }

    /// 供 activate_session 命令查会话工作目录
    pub fn cwd_of(&self, id: &str) -> Option<String> {
        self.sessions.get(id).map(|s| s.cwd.clone())
    }

    /// 辅助功能通道只在没有任何真实 hook/transcript 会话时兜底。
    pub fn has_session_except(&self, excluded_id: &str) -> bool {
        self.sessions.keys().any(|id| id != excluded_id)
    }
}

fn set(s: &mut Session, state: State, sub: &'static str) {
    if s.state == state && s.sub == sub {
        return;
    }
    s.state = state;
    s.sub = sub;
    s.since = Instant::now();
}

fn basename(p: &str) -> String {
    p.trim_end_matches(['/', '\\'])
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(p)
        .to_string()
}

fn summarize(m: &str) -> String {
    let one_line: String = m.split_whitespace().collect::<Vec<_>>().join(" ");
    one_line.chars().take(60).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn payload(id: &str) -> HookPayload {
        HookPayload { session_id: Some(id.into()), ..Default::default() }
    }

    fn tool_payload(id: &str, tool: &str) -> HookPayload {
        HookPayload {
            session_id: Some(id.into()),
            tool_name: Some(tool.into()),
            ..Default::default()
        }
    }

    /// 绕过最小驻留，模拟"已经过了 400ms"
    fn settle(a: &mut Arbiter) {
        a.displayed_since = Instant::now() - MIN_DWELL - Duration::from_millis(1);
        a.reevaluate();
    }

    #[test]
    fn lifecycle() {
        let mut a = Arbiter::new();
        assert_eq!(a.snapshot().state, "sleeping");
        a.ingest("SessionStart", HookPayload {
            session_id: Some("s1".into()),
            cwd: Some("/home/me/proj".into()),
            ..Default::default()
        });
        settle(&mut a);
        assert_eq!(a.snapshot().state, "idle");
        assert_eq!(a.snapshot().winner.unwrap().name, "proj");

        a.ingest("UserPromptSubmit", payload("s1"));
        settle(&mut a);
        assert_eq!(a.snapshot().state, "thinking");

        a.ingest("PreToolUse", tool_payload("s1", "Edit"));
        settle(&mut a);
        let s = a.snapshot();
        assert_eq!(s.state, "working");
        assert_eq!(s.sub, "typing");

        a.ingest("Stop", payload("s1"));
        settle(&mut a);
        assert_eq!(a.snapshot().state, "review");

        a.ingest("SessionEnd", payload("s1"));
        settle(&mut a);
        assert_eq!(a.snapshot().state, "sleeping");
    }

    #[test]
    fn blocked_preempts_immediately() {
        let mut a = Arbiter::new();
        a.ingest("SessionStart", payload("s1"));
        settle(&mut a);
        a.ingest("PreToolUse", tool_payload("s1", "Bash"));
        settle(&mut a);
        assert_eq!(a.snapshot().state, "working");

        // 不 settle：普通状态切不动
        a.ingest("UserPromptSubmit", payload("s1"));
        assert_eq!(a.snapshot().state, "working");

        // blocked 例外
        a.ingest("PermissionRequest", tool_payload("s1", "Bash"));
        assert_eq!(a.snapshot().state, "blocked");
    }

    #[test]
    fn multi_session_arbitration() {
        let mut a = Arbiter::new();
        for (id, cwd) in [("a", "/x/alpha"), ("b", "/x/beta"), ("c", "/x/gamma")] {
            a.ingest("SessionStart", HookPayload {
                session_id: Some(id.into()),
                cwd: Some(cwd.into()),
                ..Default::default()
            });
        }
        settle(&mut a);
        a.ingest("PreToolUse", tool_payload("b", "Bash"));
        settle(&mut a);
        assert_eq!(a.snapshot().winner.unwrap().name, "beta");

        a.ingest("PermissionRequest", tool_payload("c", "Write"));
        let s = a.snapshot();
        assert_eq!(s.state, "blocked");
        assert_eq!(s.winner.unwrap().name, "gamma");
        assert_eq!(s.sessions.len(), 3);
        assert_eq!(s.sessions[0].name, "gamma");
    }

    #[test]
    fn failure_threshold() {
        let mut a = Arbiter::new();
        a.ingest("SessionStart", payload("s1"));
        a.ingest("PreToolUse", tool_payload("s1", "Bash"));
        settle(&mut a);
        a.ingest("PostToolUseFailure", tool_payload("s1", "Bash"));
        a.ingest("PostToolUseFailure", tool_payload("s1", "Bash"));
        settle(&mut a);
        assert_eq!(a.snapshot().state, "working", "2 次失败不该报警");

        a.ingest("PostToolUse", tool_payload("s1", "Bash"));
        a.ingest("PostToolUseFailure", tool_payload("s1", "Bash"));
        a.ingest("PostToolUseFailure", tool_payload("s1", "Bash"));
        settle(&mut a);
        assert_eq!(a.snapshot().state, "working", "成功一次应清零");

        a.ingest("PostToolUseFailure", tool_payload("s1", "Bash"));
        settle(&mut a);
        assert_eq!(a.snapshot().state, "failed");
    }

    #[test]
    fn unknown_events_ignored() {
        let mut a = Arbiter::new();
        a.ingest("SessionStart", payload("s1"));
        settle(&mut a);
        assert!(!a.ingest("SomeFutureEvent", payload("s1")));
        assert_eq!(a.snapshot().state, "idle");
    }

    #[test]
    fn subagent_count_never_negative() {
        let mut a = Arbiter::new();
        a.ingest("SessionStart", payload("s1"));
        a.ingest("SubagentStop", payload("s1"));
        assert_eq!(a.snapshot().sessions[0].subagents, 0);
    }

    #[test]
    fn no_tool_input_in_messages() {
        // HookPayload 里根本没有 tool_input 字段，从类型上杜绝泄露
        let mut a = Arbiter::new();
        a.ingest("SessionStart", payload("s1"));
        a.ingest("PermissionRequest", tool_payload("s1", "Bash"));
        let msg = a.snapshot().winner.unwrap().message;
        assert!(msg.contains("Bash"));
        assert!(!msg.contains("rm"));
    }

    #[test]
    fn sub_expression_mapping() {
        assert_eq!(sub_for_tool("Read"), "reading");
        assert_eq!(sub_for_tool("Write"), "typing");
        assert_eq!(sub_for_tool("Bash"), "running");
        assert_eq!(sub_for_tool("WebSearch"), "searching");
        assert_eq!(sub_for_tool("Task"), "delegating");
        assert_eq!(sub_for_tool("mcp__memory__search"), "plugging");
        assert_eq!(sub_for_tool("Whatever"), "");
    }

    /// 绕过衰减计时：把会话的 since 往前拨
    fn age_session(a: &mut Arbiter, id: &str, d: Duration) {
        if let Some(s) = a.sessions.get_mut(id) {
            s.since = Instant::now() - d;
        }
    }

    #[test]
    fn review_decays_to_idle() {
        let mut a = Arbiter::new();
        a.ingest("SessionStart", payload("s1"));
        a.ingest("Stop", payload("s1"));
        settle(&mut a);
        assert_eq!(a.snapshot().state, "review");

        age_session(&mut a, "s1", REVIEW_LINGER - Duration::from_millis(50));
        settle(&mut a);
        assert_eq!(a.snapshot().state, "review", "没到时间不该提前消失");

        age_session(&mut a, "s1", REVIEW_LINGER + Duration::from_millis(50));
        settle(&mut a);
        assert_eq!(a.snapshot().state, "idle", "review 是瞬时提示，应回落到 idle 而不是卡住");
        assert_eq!(a.snapshot().sessions.len(), 1, "会话还在，只是不再高亮");
    }

    #[test]
    fn working_sessions_never_expire_by_idle_timeout() {
        // 一个跑十分钟的构建期间没有任何事件，按时间回收会让宠物在 agent 干活时睡过去
        for (ev, want) in [
            ("PreToolUse", "working"),
            ("UserPromptSubmit", "thinking"),
            ("PermissionRequest", "blocked"),
            ("StopFailure", "failed"),
        ] {
            let mut a = Arbiter::new();
            a.ingest("SessionStart", payload("s1"));
            a.ingest(ev, tool_payload("s1", "Bash"));
            settle(&mut a);
            assert_eq!(a.snapshot().state, want);

            age_session(&mut a, "s1", IDLE_TO_SLEEP * 2);
            settle(&mut a);
            assert_eq!(a.snapshot().state, want, "{want} 的会话不该因闲置超时被回收");
        }
    }

    #[test]
    fn acknowledge_clears_review_and_failed() {
        for ev in ["Stop", "StopFailure"] {
            let mut a = Arbiter::new();
            a.ingest("SessionStart", payload("s1"));
            a.ingest(ev, payload("s1"));
            settle(&mut a);
            assert!(matches!(a.snapshot().state.as_str(), "review" | "failed"));
            assert!(a.acknowledge(Some("s1")));
            settle(&mut a);
            assert_eq!(a.snapshot().state, "idle");
        }
    }

    #[test]
    fn acknowledge_does_not_clear_blocked() {
        let mut a = Arbiter::new();
        a.ingest("SessionStart", payload("s1"));
        a.ingest("PermissionRequest", tool_payload("s1", "Bash"));
        settle(&mut a);
        assert!(!a.acknowledge(Some("s1")), "blocked 要真去点确认，不能靠已读消掉");
        assert_eq!(a.snapshot().state, "blocked");
    }

    #[test]
    fn next_wake_accounts_for_decay() {
        let mut a = Arbiter::new();
        a.ingest("SessionStart", payload("s1"));
        a.ingest("Stop", payload("s1"));
        settle(&mut a);
        // 少了这个，review 永远等不到衰减 —— 宠物就停在 review 上不动
        assert!(a.next_wake().is_some(), "处于 review 时必须安排下一次唤醒");
    }

    #[test]
    fn priorities_match_design() {
        assert!(State::Blocked.priority() > State::Failed.priority());
        assert!(State::Failed.priority() > State::Review.priority());
        assert!(State::Review.priority() > State::Working.priority());
        assert!(State::Working.priority() > State::Thinking.priority());
        assert!(State::Thinking.priority() > State::Idle.priority());
        assert!(State::Idle.priority() > State::Sleeping.priority());
    }
}
