//! 本地 hook 接收端（axum）。
//! 安全边界见 DESIGN.md §3.5：只绑 127.0.0.1、只读不写、恒返回 200 {}。

use axum::{
    extract::{Path, State as AxumState},
    http::StatusCode,
    routing::{get, post},
    Json, Router,
};
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use tokio::sync::{broadcast, Notify};

use crate::arbiter::{Arbiter, HookPayload, Snapshot};

/// 候选端口。**只用来挑一个**，不是全部注册到 settings.json。
/// 真机验证：多注册的端口每次事件都会连接失败，而 Claude Code 会把
/// `failed: connect ECONNREFUSED` 打印到用户终端，刷屏且泄露 token。
pub const PORT_CANDIDATES: [u16; 3] = [47632, 47633, 47634];
pub const DEFAULT_PORT: u16 = PORT_CANDIDATES[0];

/// 读 cc-pet install 选定的端口（~/.claude/cc-pet/config.json）
pub fn configured_port() -> u16 {
    let p = dirs::home_dir()
        .unwrap_or_default()
        .join(".claude").join("cc-pet").join("config.json");
    std::fs::read_to_string(p)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.get("port").and_then(|x| x.as_u64()))
        .map(|x| x as u16)
        .unwrap_or(DEFAULT_PORT)
}

#[derive(Clone)]
pub struct AppState {
    pub arbiter: Arc<Mutex<Arbiter>>,
    pub token: String,
    pub tx: broadcast::Sender<Snapshot>,
    /// 叫醒重评估循环。有它之后循环才能在无事可做时睡死，
    /// 而不是每 250ms 空转一次抢锁（DESIGN.md §5.4 功耗约束）。
    pub wake: Arc<Notify>,
}

impl AppState {
    /// 广播当前快照给 UI。
    pub fn broadcast(&self) {
        let snap = self.arbiter.lock().unwrap().snapshot();
        let _ = self.tx.send(snap);
        self.notify_wake();
    }

    /// 摄入了新事件 —— 下一次到期时间可能变了，让重评估循环重新算。
    ///
    /// 注意要在**每次 ingest 后**调用，而不只是在状态真的变了之后：
    /// 新会话进 idle 不会改变显示状态，但会排一个 idle→sleeping 的衰减，
    /// 漏掉这次通知，宠物就再也等不到那次衰减了。
    pub fn notify_wake(&self) {
        self.wake.notify_one();
    }
}

pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/state", get(state_handler))
        .route("/accessibility", get(accessibility_handler))
        .route("/h/:token/:event", post(hook))
        .with_state(state)
}

async fn accessibility_handler() -> Json<crate::claude_accessibility::Diagnostic> {
    Json(crate::claude_accessibility::diagnose())
}

async fn health(AxumState(s): AxumState<AppState>) -> Json<Value> {
    let snap = s.arbiter.lock().unwrap().snapshot();
    Json(json!({ "ok": true, "app": "cc-pet", "state": snap.state }))
}

async fn state_handler(AxumState(s): AxumState<AppState>) -> Json<Snapshot> {
    let snap = s.arbiter.lock().unwrap().snapshot();
    Json(snap)
}

/// Claude Code 的 HTTP hook 打到这里。
///
/// 无论发生什么都返回 200 和空 body：
/// - 空 body 意味着没有 decision 字段，绝不干预 agent 的行为
/// - 非 2xx 会在用户的 transcript 里留下错误提示，宠物没资格制造噪音
async fn hook(
    AxumState(s): AxumState<AppState>,
    Path((token, event)): Path<(String, String)>,
    body: String,
) -> (StatusCode, Json<Value>) {
    if token != s.token {
        return (StatusCode::FORBIDDEN, Json(json!({})));
    }

    // 坏 JSON 也不能影响 agent —— 用默认值继续
    let payload: HookPayload = serde_json::from_str(&body).unwrap_or_default();

    let changed = {
        let mut a = s.arbiter.lock().unwrap();
        a.ingest(&event, payload)
    };
    if changed {
        s.broadcast();
    } else {
        s.notify_wake();     // 显示状态没变，但衰减到期时间可能变了
    }

    (StatusCode::OK, Json(json!({})))
}

/// 绑定 install 选定的那个端口。
///
/// **不自动换端口**：settings.json 里写死的是哪个就必须是哪个，否则 hook
/// 打过来连接失败，而失败会被 Claude Code 打印到用户终端。
/// 端口被占就明确报错，让用户去释放或重跑 `cc-pet install`。
pub async fn serve(state: AppState) -> std::io::Result<(u16, tokio::task::JoinHandle<()>)> {
    for port in [configured_port()] {
        let addr = SocketAddr::from(([127, 0, 0, 1], port));
        match tokio::net::TcpListener::bind(addr).await {
            Ok(listener) => {
                let app = router(state);
                let handle = tokio::spawn(async move {
                    let _ = axum::serve(listener, app).await;
                });
                return Ok((port, handle));
            }
            Err(e) if e.kind() == std::io::ErrorKind::AddrInUse => continue,
            Err(e) => return Err(e),
        }
    }
    Err(std::io::Error::new(
        std::io::ErrorKind::AddrInUse,
        format!(
            "端口 {} 被占用。settings.json 里注册的就是它，换端口会让 hook 连接失败\
             并在终端刷 ECONNREFUSED。请释放该端口，或重跑 cc-pet install。",
            configured_port()
        ),
    ))
}
