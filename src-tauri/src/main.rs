// CC-Pet —— Claude Code Desktop 桌面状态宠物
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod activate;
mod arbiter;
mod claude_accessibility;
mod ingest;
mod options;
mod transcript;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use arbiter::Arbiter;
use ingest::{AppState, PORT_CANDIDATES};
use notify::{RecursiveMode, Watcher};
use options::Options;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{
    Emitter, LogicalPosition, LogicalSize, Manager, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};
use tokio::sync::{broadcast, Notify};

/// 命中测试的轮询节奏。光标离宠物越远越不需要高频采样 ——
/// 手要够到宠物总得先靠近，先经过 NEAR 带才可能点上。
const HIT_NEAR: f64 = 220.0;
const HIT_POLL_NEAR: Duration = Duration::from_millis(60);
const HIT_POLL_FAR: Duration = Duration::from_millis(220);
const HIT_POLL_HIDDEN: Duration = Duration::from_millis(500);

/// UI 报上来的"宠物实际占据的矩形"（逻辑像素，相对窗口左上角）。
/// 用于命中测试：光标在里面才接管鼠标，否则整窗穿透。
#[derive(Default, Clone, Copy, serde::Deserialize)]
struct HitRect {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}

pub struct Shared {
    app: AppState,
    hit: Mutex<HitRect>,
    opts: Mutex<Options>,
}

fn main() {
    let arbiter = Arc::new(Mutex::new(Arbiter::new()));
    let (tx, initial_rx) = broadcast::channel(64);
    drop(initial_rx); // 不保留一个永远不读取、会迫使通道缓存旧快照的接收端
    let token = load_or_create_token();

    let app_state =
        AppState { arbiter: arbiter.clone(), token, tx: tx.clone(), wake: Arc::new(Notify::new()) };
    let shared = Arc::new(Shared {
        app: app_state.clone(),
        hit: Mutex::new(HitRect { x: 0.0, y: 0.0, w: 80.0, h: 80.0 }),
        opts: Mutex::new(Options::load()),
    });

    tauri::Builder::default()
        // LaunchAgent 方式的开机自启。传 None 表示启动时不带额外参数。
        .plugin(tauri_plugin_autostart::init(MacosLauncher::LaunchAgent, None))
        .manage(shared.clone())
        .invoke_handler(tauri::generate_handler![
            get_state,
            get_options,
            set_hit_rect,
            set_overlay_height,
            move_window_by,
            activate_session,
            acknowledge,
            open_project_link,
        ])
        .setup({
            let shared = shared.clone();
            let app_state = app_state.clone();
            move |app| {
                // 菜单栏常驻应用：不显示在 Dock / Cmd-Tab。
                // Info.plist 的 LSUIElement 避免启动瞬间闪图标；运行时设置作为开发版兜底。
                #[cfg(target_os = "macos")]
                app.set_activation_policy(tauri::ActivationPolicy::Accessory);

                let win = app.get_webview_window("main").ok_or("找不到 main 窗口")?;
                setup_overlay(&win)?;
                setup_tray(app, shared.clone())?;

                // 启动时把持久化的选项推给 UI
                let _ = app.emit("pet://options", *shared.opts.lock().unwrap());

                // 1) 起 hook 接收端
                let st = app_state.clone();
                tauri::async_runtime::spawn(async move {
                    match ingest::serve(st).await {
                        Ok((port, _h)) => {
                            write_daemon_info(port);
                            eprintln!("cc-pet: 监听 127.0.0.1:{port}");
                        }
                        Err(e) => {
                            eprintln!("cc-pet: 启动失败 {e}（宠物不会动，但不影响 Claude Code）")
                        }
                    }
                });

                // 2) 状态变化 → 推给 webview
                let handle = app.handle().clone();
                let mut rx = tx.subscribe();
                tauri::async_runtime::spawn(async move {
                    loop {
                        match rx.recv().await {
                            Ok(snap) => {
                                let _ = handle.emit("pet://state", snap);
                            }
                            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                            Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                        }
                    }
                });

                // 3) 最小驻留到期后的重评估。
                //    只在有待决切换时才醒 —— 空闲时零唤醒（DESIGN.md §5.4 功耗约束）。
                let st2 = app_state.clone();
                tauri::async_runtime::spawn(async move {
                    loop {
                        let wake = st2.arbiter.lock().unwrap().next_wake();
                        match wake {
                            // 睡到期；期间来了新事件就提前醒 —— 新事件可能把到期时间提早
                            Some(d) => {
                                tokio::select! {
                                    _ = tokio::time::sleep(d + Duration::from_millis(5)) => {}
                                    _ = st2.wake.notified() => continue,
                                }
                                if st2.arbiter.lock().unwrap().reevaluate() {
                                    st2.broadcast();
                                }
                            }
                            // 没有任何待决切换：睡死等事件，而不是每 250ms 空转抢一次锁
                            None => st2.wake.notified().await,
                        }
                    }
                });

                // 4) transcript 通道：Desktop / Cowork 不触发 hooks，只能从会话 JSONL 反推。
            //    与 hook 通道并行；同一会话若收到过真 hook，transcript 会被自动忽略。
            let st3 = app_state.clone();
            tauri::async_runtime::spawn(async move {
                let mut w = transcript::TranscriptWatcher::new();
                let (fs_tx, mut fs_rx) = tokio::sync::mpsc::unbounded_channel();
                let mut watcher = notify::recommended_watcher(
                    move |result: notify::Result<notify::Event>| {
                        let Ok(event) = result else { return };
                        for path in event.paths {
                            let _ = fs_tx.send(path);
                        }
                    },
                )
                .ok();
                let mut watched = std::collections::HashSet::new();

                let mut sync_roots = || {
                    let Some(watcher) = watcher.as_mut() else { return };
                    for root in transcript::transcript_roots() {
                        if watched.insert(root.clone()) {
                            let _ = watcher.watch(&root, RecursiveMode::Recursive);
                        }
                    }
                };
                sync_roots();

                let mut discovered = Vec::new();
                w.scan(&mut discovered);
                handle_transcript_events(&st3, discovered);

                // 文件事件是主路径；150ms tick 只判断 blocked/Stop 的时间阈值，
                // 2 秒全量 pump 是防文件事件丢失的兜底。
                let mut timers = tokio::time::interval(transcript::POLL_INTERVAL);
                timers.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                let mut fallback = tokio::time::interval(Duration::from_secs(2));
                fallback.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                let mut rescan = tokio::time::interval(Duration::from_secs(5));
                rescan.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

                loop {
                    let evs = tokio::select! {
                        Some(path) = fs_rx.recv() => {
                            if path.extension().map(|x| x == "jsonl").unwrap_or(false) {
                                w.pump_path(&path)
                            } else {
                                // 某些 FSEvents 会合并成目录级通知；立即检查已采纳文件，
                                // 不把及时性降级到 2 秒兜底。
                                w.pump()
                            }
                        },
                        _ = timers.tick() => w.check_timers(),
                        _ = fallback.tick() => w.pump(),
                        _ = rescan.tick() => {
                            sync_roots();
                            let mut evs = Vec::new();
                            w.scan(&mut evs);
                            evs
                        }
                    };
                    handle_transcript_events(&st3, evs);
                }
            });

                // 5) 命中测试：光标在宠物上才吃鼠标事件，其余区域穿透
                start_claude_accessibility_fallback(app_state.clone());

                // 6) 命中测试：光标在宠物上才吃鼠标事件，其余区域穿透
                let win2 = win.clone();
                let sh = shared.clone();
                tauri::async_runtime::spawn(async move {
                    let mut ignoring = true;
                    let _ = win2.set_ignore_cursor_events(true);
                    loop {
                        let hit = *sh.hit.lock().unwrap();

                        // 宠物被隐藏（paused / only_blocked）时没有可点区域，
                        // 连光标都不用查 —— 这是最常见的长期待机形态
                        if hit.w <= 0.0 || hit.h <= 0.0 {
                            if !ignoring {
                                ignoring = true;
                                let _ = win2.set_ignore_cursor_events(true);
                            }
                            tokio::time::sleep(HIT_POLL_HIDDEN).await;
                            continue;
                        }

                        let dist = cursor_distance(&win2, hit);
                        let inside = dist.map(|d| d <= 0.0).unwrap_or(false);
                        if inside == ignoring {
                            ignoring = !inside;
                            let _ = win2.set_ignore_cursor_events(!inside);
                        }
                        let wait = match dist {
                            Some(d) if d <= HIT_NEAR => HIT_POLL_NEAR,
                            _ => HIT_POLL_FAR,
                        };
                        tokio::time::sleep(wait).await;
                    }
                });

                Ok(())
            }
        })
        .run(tauri::generate_context!())
        .expect("cc-pet 启动失败");
}

fn handle_transcript_events(st: &AppState, evs: Vec<transcript::SynthEvent>) {
    if evs.is_empty() {
        return;
    }
    let mut changed = false;
    {
        let mut a = st.arbiter.lock().unwrap();
        for (event, session_id, cwd, tool) in evs {
            let p = arbiter::HookPayload {
                session_id: Some(session_id),
                cwd: if cwd.is_empty() { None } else { Some(cwd) },
                tool_name: if tool.is_empty() { None } else { Some(tool) },
                ..Default::default()
            };
            changed |= a.ingest_transcript(event, p);
        }
    }
    if changed {
        st.broadcast();
    } else {
        // 显示状态没变，但衰减到期时间可能变了
        st.notify_wake();
    }
}

const CLAUDE_REMOTE_SESSION: &str = "cc-pet:claude-desktop-current";

/// 远程 Cowork 不落本地 transcript 时的最后兜底。真实 hook/transcript 会话始终优先。
fn start_claude_accessibility_fallback(st: AppState) {
    tauri::async_runtime::spawn(async move {
        let mut pid = None;
        let mut active = false;
        let mut pid_retry = tokio::time::Instant::now();
        let mut interval = tokio::time::interval(Duration::from_millis(900));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        loop {
            interval.tick().await;

            // 本地精确通道存在时完全停用 AX 兜底。
            if st.arbiter.lock().unwrap().has_session_except(CLAUDE_REMOTE_SESSION) {
                if active {
                    active = false;
                    handle_transcript_events(
                        &st,
                        vec![("SessionEnd", CLAUDE_REMOTE_SESSION.into(), String::new(), String::new())],
                    );
                }
                continue;
            }
            if !claude_accessibility::is_trusted() {
                if active {
                    active = false;
                    handle_transcript_events(
                        &st,
                        vec![(
                            "SessionEnd",
                            CLAUDE_REMOTE_SESSION.into(),
                            String::new(),
                            String::new(),
                        )],
                    );
                }
                continue;
            }
            if pid.is_none() && tokio::time::Instant::now() >= pid_retry {
                pid = tauri::async_runtime::spawn_blocking(claude_accessibility::claude_pid)
                    .await
                    .ok()
                    .flatten();
                pid_retry = tokio::time::Instant::now() + Duration::from_secs(5);
            }
            let Some(current_pid) = pid else { continue };
            let working = tauri::async_runtime::spawn_blocking(move || {
                claude_accessibility::is_working(current_pid)
            })
            .await
            .ok()
            .flatten();
            let Some(working) = working else {
                pid = None;
                if active {
                    active = false;
                    handle_transcript_events(
                        &st,
                        vec![(
                            "SessionEnd",
                            CLAUDE_REMOTE_SESSION.into(),
                            String::new(),
                            String::new(),
                        )],
                    );
                }
                continue;
            };

            if working && !active {
                active = true;
                handle_transcript_events(
                    &st,
                    vec![
                        ("SessionStart", CLAUDE_REMOTE_SESSION.into(), "Claude Desktop".into(), String::new()),
                        ("PreToolUse", CLAUDE_REMOTE_SESSION.into(), "Claude Desktop".into(), "Claude Desktop".into()),
                    ],
                );
            } else if !working && active {
                active = false;
                handle_transcript_events(
                    &st,
                    vec![("Stop", CLAUDE_REMOTE_SESSION.into(), "Claude Desktop".into(), String::new())],
                );
            }
        }
    });
}

fn setup_overlay(win: &WebviewWindow) -> Result<(), Box<dyn std::error::Error>> {
    win.set_decorations(false)?;
    win.set_always_on_top(true)?;
    win.set_skip_taskbar(true)?;
    win.set_resizable(false)?;
    // 跟随所有 Space / 虚拟桌面，否则切个桌面宠物就不见了
    win.set_visible_on_all_workspaces(true)?;
    win.set_size(LogicalSize::new(430.0, 130.0))?;

    // 首次启动放在主屏右下角
    if let Ok(Some(mon)) = win.primary_monitor() {
        let sf = mon.scale_factor();
        let size = mon.size().to_logical::<f64>(sf);
        win.set_position(LogicalPosition::new(size.width - 450.0, size.height - 170.0))?;
    }
    Ok(())
}

/// 显示独立的关于窗口。
///
/// UIElement / Accessory 应用没有 Dock 图标，系统默认 About 面板可能落在其他窗口后面。
/// 使用一个可复用的置顶窗口，确保从菜单栏打开后立即可见且不会重复创建。
fn show_about_window(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("about") {
        let _ = win.set_always_on_top(true);
        let _ = win.center();
        let _ = win.show();
        let _ = win.set_focus();
        return;
    }

    match WebviewWindowBuilder::new(app, "about", WebviewUrl::App("about.html".into()))
        .title("关于 CC-Pet")
        .inner_size(400.0, 390.0)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .center()
        .build()
    {
        Ok(win) => {
            let _ = win.set_focus();
        }
        Err(err) => eprintln!("cc-pet: 无法打开关于窗口: {err}"),
    }
}

/// 菜单栏图标。没有它的话，一个无边框透明置顶窗口没有任何退出入口。
fn setup_tray(app: &tauri::App, shared: Arc<Shared>) -> Result<(), Box<dyn std::error::Error>> {
    let o = *shared.opts.lock().unwrap();
    let autostart_on = app.autolaunch().is_enabled().unwrap_or(false);

    let pause = CheckMenuItem::with_id(app, "pause", "暂停（隐藏宠物）", true, o.paused, None::<&str>)?;
    let only_blocked = CheckMenuItem::with_id(
        app, "only_blocked", "只在需要我确认时出现", true, o.only_blocked, None::<&str>)?;
    let mini = CheckMenuItem::with_id(app, "mini", "极简模式（小圆点）", true, o.mini, None::<&str>)?;
    let autostart = CheckMenuItem::with_id(app, "autostart", "开机自启", true, autostart_on, None::<&str>)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let sep3 = PredefinedMenuItem::separator(app)?;
    let reveal = MenuItem::with_id(app, "reveal", "打开配置目录", true, None::<&str>)?;
    let accessibility = MenuItem::with_id(
        app,
        "accessibility",
        if claude_accessibility::is_trusted() {
            "Claude Desktop 状态识别：已启用"
        } else {
            "启用 Claude Desktop 状态识别…"
        },
        true,
        None::<&str>,
    )?;
    let about = MenuItem::with_id(app, "about", "关于 CC-Pet", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出 CC-Pet", true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[
            &pause,
            &only_blocked,
            &mini,
            &sep1,
            &autostart,
            &accessibility,
            &reveal,
            &sep2,
            &about,
            &sep3,
            &quit,
        ],
    )?;

    let tray_icon = tauri::image::Image::from_bytes(include_bytes!("../icons/tray-icon.png"))?;

    TrayIconBuilder::with_id("main")
        .icon(tray_icon)
        .icon_as_template(true) // macOS 菜单栏图标随深浅色自动反色
        .tooltip("CC-Pet")
        .menu(&menu)
        .show_menu_on_left_click(true)
        .on_menu_event(move |app, event| {
            let shared: tauri::State<'_, Arc<Shared>> = app.state();
            match event.id.as_ref() {
                "quit" => app.exit(0),
                "reveal" => {
                    let _ = std::process::Command::new("open").arg(home_dir()).status();
                }
                "accessibility" => {
                    let _ = claude_accessibility::request_permission();
                }
                "about" => show_about_window(app),
                "autostart" => {
                    let al = app.autolaunch();
                    let on = al.is_enabled().unwrap_or(false);
                    let _ = if on { al.disable() } else { al.enable() };
                }
                id => {
                    let mut o = shared.opts.lock().unwrap();
                    match id {
                        "pause" => o.paused = !o.paused,
                        "only_blocked" => o.only_blocked = !o.only_blocked,
                        "mini" => o.mini = !o.mini,
                        _ => return,
                    }
                    o.save();
                    let _ = app.emit("pet://options", *o);
                }
            }
        })
        .build(app)?;

    Ok(())
}

/// 光标到宠物矩形的距离（逻辑像素）。0 表示在矩形内。
/// 返回距离而不是布尔，是为了让轮询间隔能随距离退避。
fn cursor_distance(win: &WebviewWindow, hit: HitRect) -> Option<f64> {
    let sf = win.scale_factor().ok()?;
    let cur = win.cursor_position().ok()?.to_logical::<f64>(sf);
    let pos = win.outer_position().ok()?.to_logical::<f64>(sf);
    let (x, y) = (cur.x - pos.x, cur.y - pos.y);
    let dx = (hit.x - x).max(x - (hit.x + hit.w)).max(0.0);
    let dy = (hit.y - y).max(y - (hit.y + hit.h)).max(0.0);
    Some((dx * dx + dy * dy).sqrt())
}

#[tauri::command]
fn open_project_link() -> Result<(), String> {
    std::process::Command::new("open")
        .arg("https://github.com/YuSec2021/cc-pet")
        .status()
        .map_err(|err| err.to_string())?
        .success()
        .then_some(())
        .ok_or_else(|| "无法打开项目链接".to_string())
}

// ── Tauri 命令 ─────────────────────────────────────────
#[tauri::command]
fn get_state(shared: tauri::State<'_, Arc<Shared>>) -> arbiter::Snapshot {
    shared.app.arbiter.lock().unwrap().snapshot()
}

#[tauri::command]
fn get_options(shared: tauri::State<'_, Arc<Shared>>) -> Options {
    *shared.opts.lock().unwrap()
}

/// UI 在布局变化时把宠物的实际矩形报上来（含气泡时矩形会变大）
#[tauri::command]
fn set_hit_rect(shared: tauri::State<'_, Arc<Shared>>, rect: HitRect) {
    *shared.hit.lock().unwrap() = rect;
}

/// 展开任务栈时向上增加窗口高度，同时保持窗口底边位置不变。
#[tauri::command]
fn set_overlay_height(win: WebviewWindow, height: f64) -> Result<(), String> {
    let height = height.clamp(130.0, 410.0);
    let sf = win.scale_factor().map_err(|e| e.to_string())?;
    let old_size = win
        .outer_size()
        .map_err(|e| e.to_string())?
        .to_logical::<f64>(sf);
    let old_pos = win
        .outer_position()
        .map_err(|e| e.to_string())?
        .to_logical::<f64>(sf);
    let delta = height - old_size.height;
    win.set_size(LogicalSize::new(430.0, height))
        .map_err(|e| e.to_string())?;
    if delta.abs() > 0.5 {
        win.set_position(LogicalPosition::new(old_pos.x, old_pos.y - delta))
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn move_window_by(win: WebviewWindow, dx: f64, dy: f64) -> Result<(), String> {
    let sf = win.scale_factor().map_err(|e| e.to_string())?;
    let pos = win
        .outer_position()
        .map_err(|e| e.to_string())?
        .to_logical::<f64>(sf);
    // 单帧位移做安全限制；连续拖动仍可覆盖任意距离。
    let dx = dx.clamp(-240.0, 240.0);
    let dy = dy.clamp(-240.0, 240.0);
    win.set_position(LogicalPosition::new(pos.x + dx, pos.y + dy))
        .map_err(|e| e.to_string())
}

/// 点击宠物 = 我看过了：review / failed 立刻降回 idle
#[tauri::command]
fn acknowledge(shared: tauri::State<'_, Arc<Shared>>, session_id: Option<String>) {
    let changed = shared.app.arbiter.lock().unwrap().acknowledge(session_id.as_deref());
    if changed {
        shared.app.broadcast();
    } else {
        // 消掉的可能是非获胜会话：显示状态没变，但它排了新的 idle→sleeping 衰减
        shared.app.notify_wake();
    }
}

#[tauri::command]
fn activate_session(
    shared: tauri::State<'_, Arc<Shared>>,
    session_id: Option<String>,
) -> Result<(), String> {
    let cwd = session_id.and_then(|id| shared.app.arbiter.lock().unwrap().cwd_of(&id));
    activate::activate_session(cwd)
}

// ── 本地文件 ───────────────────────────────────────────
pub fn home_dir() -> std::path::PathBuf {
    dirs::home_dir().unwrap_or_default().join(".claude").join("cc-pet")
}

/// token 与 cc-pet-lite 共用同一个文件，两边可以互换使用
fn load_or_create_token() -> String {
    use rand::Rng;
    let dir = home_dir();
    let f = dir.join("token");
    if let Ok(s) = std::fs::read_to_string(&f) {
        let t = s.trim().to_string();
        if !t.is_empty() {
            return t;
        }
    }
    let t: String = (0..32)
        .map(|_| std::char::from_digit(rand::thread_rng().gen_range(0..16), 16).unwrap())
        .collect();
    let _ = std::fs::create_dir_all(&dir);
    let _ = std::fs::write(&f, format!("{t}\n"));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&f, std::fs::Permissions::from_mode(0o600));
    }
    t
}

/// 写下实际端口，供 `cc-pet doctor` 诊断
fn write_daemon_info(port: u16) {
    let dir = home_dir();
    let _ = std::fs::create_dir_all(&dir);
    let _ = std::fs::write(
        dir.join("daemon.json"),
        serde_json::json!({ "port": port, "pid": std::process::id(), "candidates": PORT_CANDIDATES }).to_string(),
    );
}
