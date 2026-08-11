# CC-Pet 设计方案

**Claude Code Desktop 桌面状态宠物 · v0.1 设计稿**

> 定位：**Agent 状态信号器**，不是电子宠物。
> 一句话价值：**不切窗口，就知道每个 Claude Code 会话现在在干什么、谁在等你。**

---

## 0. TL;DR

| 维度 | 结论 |
|---|---|
| 产品调性 | 功能派。状态可视化优先，克制、低打扰、不参与对话 |
| 落地形态 | 独立 overlay App（Tauri v2）+ Claude Code hooks 驱动 |
| 状态来源 | `~/.claude/settings.json` 里注册的 **HTTP hooks**，POST 到本地 daemon |
| 核心状态 | 7 态：`idle / thinking / working / blocked / review / failed / sleeping` |
| 差异化 | Codex Pets 服务单会话；CC-Pet 服务**多会话并行**——这是 Claude Code 的真实工况 |
| 首个里程碑 | 2 周出可用 MVP（单形象 + 5 态 + 点击唤起会话） |

---

## 1. 为什么要做，以及为什么不是抄 Codex Pets

### 1.1 真实痛点

Claude Code 的一个 turn 常常跑 30 秒到 10 分钟。这期间开发者处于**信息真空**：

- 它还在想，还是已经卡在权限弹窗上了？
- 那个跑了 8 分钟的重构任务，是在跑测试还是挂了？
- 我同时开了 3 个项目的会话，哪个在等我确认？

现有解法都不够：终端 spinner 要求你盯着窗口；系统通知是**一次性的**，错过就没了；Dock 角标只有二值信息。真正需要的是一个**常驻的、瞥一眼就懂的状态载体**。

### 1.2 与 Codex Pets 的关键分歧

Codex Pets 的三态（running / waiting / review）证明了这个 UX 范式成立。但它假设**一个用户同时只有一个 agent**。Claude Code 的实际用法不是这样：多项目会话、subagent 并行、后台任务、agent teams。

所以 CC-Pet 的设计主轴不是"更可爱的宠物"，而是：

> **把 N 个并行会话的状态，压缩成一个 64×64 的、可在 200ms 内解析的视觉信号。**

| | Codex Pets | CC-Pet |
|---|---|---|
| 会话模型 | 单会话 | **多会话聚合 + 队列可视化** |
| 状态数 | 3 | 7（含 failed / sleeping） |
| 交互 | 观察为主 | **点击宠物 = 跳到那个会话** |
| 工具粒度 | 无 | working 态区分 读/写/执行/搜索 |
| 养成机制 | 无 | 无（刻意不做） |
| 自定义 | `/hatch` 图生宠 | 开放 sprite 规范 + manifest，社区可投稿 |

---

## 2. 状态机设计

### 2.1 七个核心态

| 状态 | 语义 | 视觉隐喻 | 用户该做什么 |
|---|---|---|---|
| `sleeping` | 无会话 / 已退出 | 蜷缩，Zzz 气泡，静止 | 无 |
| `idle` | 会话活着，等你输入 | 呼吸动画，偶尔眨眼 | 该你说话了 |
| `thinking` | 模型推理中，未调工具 | 头顶转圈/挠头 | 等着 |
| `working` | 工具循环执行中 | 跑动 / 敲键盘 / 翻书 | 去喝咖啡 |
| `blocked` | **需要你的确认** | 停下，正视你，抖动，红色边光 | **立刻切回去** |
| `review` | turn 结束，产出待审 | 坐下，抱着代码包，✓ 标 | 去看 diff |
| `failed` | 工具连续失败 / API 错误 | 冒烟，倒地 | 去看发生了什么 |

### 2.2 working 的子表情（不算独立态）

由 `PreToolUse` 的 `tool_name` 驱动，只换动画不换状态：

| tool_name | 子表情 |
|---|---|
| `Read` / `Glob` / `Grep` | 翻书 · `reading` |
| `Edit` / `Write` / `NotebookEdit` | 敲键盘 · `typing` |
| `Bash` | 转扳手 · `running` |
| `WebSearch` / `WebFetch` | 举望远镜 · `searching` |
| `Task`（subagent） | 分身 · `delegating` |
| `mcp__*` | 插电源线 · `plugging` |

### 2.3 状态优先级仲裁

多会话时，主宠显示**优先级最高**的那个会话的状态：

```
blocked (100) > failed (90) > review (80) > working (50)
              > thinking (40) > idle (20) > sleeping (0)
```

设计理由：**"需要人"永远压过"正在跑"**。你有 3 个会话在跑、1 个在等确认，宠物必须显示 blocked——因为只有那个需要你动手。

### 2.4 状态转移图

```
                    ┌──────────┐
     SessionEnd ───▶│ sleeping │◀─── 超时 30min
                    └────┬─────┘
                         │ SessionStart
                         ▼
                    ┌─────────┐
        ┌──────────▶│  idle   │◀───────────┐
        │           └────┬────┘            │
        │                │ UserPromptSubmit│
        │                ▼                 │
        │           ┌──────────┐           │
        │      ┌───▶│ thinking │           │ 用户下一轮输入
        │      │    └────┬─────┘           │
        │      │         │ PreToolUse      │
        │ PostToolBatch  ▼                 │
        │      │    ┌─────────┐            │
        │      └────┤ working ├────┐       │
        │           └────┬────┘    │       │
        │                │         │ PostToolUseFailure ×N
        │  PermissionRequest /     │       │
        │  Notification:*_input    │       ▼
        │                ▼         │  ┌────────┐
        │           ┌─────────┐    │  │ failed │
        │           │ blocked ├────┘  └───┬────┘
        │           └─────────┘           │
        │                │ 用户响应        │
        │                └────────────────┤
        │                                 │
        │           ┌────────┐  Stop      │
        └───────────┤ review │◀───────────┘
                    └────────┘
```

**关键不变式**：任何状态都能被 `SessionEnd` 拉回 `sleeping`；任何状态都能被 `blocked` 抢占。不存在无出口的状态。

---

## 3. 事件映射：hooks → 状态

Claude Code 的 hook 系统提供 30+ 生命周期事件。CC-Pet 只订阅其中 **14 个**，其余一律不注册——订阅越少，出错面越小。

### 3.1 完整映射表

| Hook 事件 | matcher | 动作 | 备注 |
|---|---|---|---|
| `SessionStart` | — | 注册会话 → `idle` | 拿到 `session_id` / `cwd`，用 cwd basename 作项目名 |
| `UserPromptSubmit` | — | → `thinking` | |
| `PreToolUse` | `*` | → `working`，按 `tool_name` 切子表情 | 高频事件，必须零阻塞 |
| `PostToolBatch` | — | 若无后续工具 → 维持 `working` | 用于批次心跳，刷新"已跑 N 秒" |
| `PostToolUseFailure` | `*` | 失败计数 +1；连续 ≥3 → `failed` | 单次失败不报警，避免噪音 |
| `PermissionRequest` | `*` | → `blocked`，reason=`permission` | **不返回 decision**，纯旁观 |
| `Notification` | `permission_prompt\|idle_prompt\|agent_needs_input\|elicitation_dialog` | → `blocked`，携带 notification 文案 | Claude Code 官方通知类型 |
| `Notification` | `agent_completed` | → `review` | |
| `Elicitation` | `*` | → `blocked`，reason=`mcp_input` | MCP server 要求输入 |
| `SubagentStart` | `*` | 子会话计数 +1，子表情 `delegating` | 用 `agent_type` 显示"正在跑 Explore" |
| `SubagentStop` | `*` | 子会话计数 −1 | |
| `Stop` | — | → `review`，失败计数清零 | |
| `StopFailure` | — | → `failed`，reason=`api_error` | |
| `PreCompact` | — | 子表情 `compacting`（打包箱子） | 彩蛋，可关 |
| `SessionEnd` | — | 注销会话；无会话则 → `sleeping` | |

### 3.2 为什么用 HTTP hook 而不是 command hook

这是整个架构里最重要的一个决定。

`PreToolUse` 在一个 turn 里可能触发**几十次**。如果用 `type: "command"`，每次事件都要 fork 一个进程（Node/Python 冷启动 30–80ms）。即便加了 `async: true`，几十个进程的 fork 开销也会让机器发烫。

`type: "http"` 则是 daemon 常驻、hook 只发一个 localhost POST：

- 延迟 < 1ms，对 agent 循环无感知影响
- 零进程创建
- JSON body 就是完整的 hook input，不需要解析 stdin
- **非 2xx / 连接失败 / 超时都是非阻塞错误**——daemon 没开时 Claude Code 照常运行，宠物只是不动

### 3.3 settings.json 配置样例

```jsonc
// ~/.claude/settings.json —— 由 cc-pet install 自动写入，不要求用户手写
{
  "hooks": {
    "SessionStart": [
      { "hooks": [
        { "type": "http", "url": "http://127.0.0.1:47632/h/<token>/SessionStart", "timeout": 2 },
        { "type": "http", "url": "http://127.0.0.1:47633/h/<token>/SessionStart", "timeout": 2 },
        { "type": "http", "url": "http://127.0.0.1:47634/h/<token>/SessionStart", "timeout": 2 }
      ]}
    ],
    "PreToolUse": [
      { "matcher": "*", "hooks": [ /* 同构，url 尾部改 PreToolUse */ ] }
    ],
    "Notification": [
      { "matcher": "permission_prompt|idle_prompt|agent_needs_input|elicitation_dialog|agent_completed",
        "hooks": [ /* 同构 */ ]}
    ]
    // ... 其余事件同构
  }
}
```

**token 为什么放在 URL 里而不是 header 里**（实现时的修正）：
HTTP hook 的 `headers` 走 `$ENV` 插值，依赖用户 shell profile 里导出 `CCPET_TOKEN`。
一旦没导出，header 就是空字符串，鉴权**静默失效**，而且要改用户的 shell 配置。
URL 由 `install` 写死，没有这层依赖。token 落在 settings.json 里是明文，
但那是本机文件、同一信任边界，可接受。

**如何识别自己的条目**（实现时的修正）：原方案想加 `"_ccpet": true` 标记，
但 Claude Code 对未知字段的容忍度没有保证。改为靠 URL 前缀 `http://127.0.0.1:4763`
识别，settings.json 里不出现任何非标准字段。`uninstall` 是 `install` 的严格逆运算
（有测试守着：`install → uninstall` 必须是恒等变换）。

### 3.4 端口冲突处理

HTTP hook 的 `url` 是**静态字符串**，daemon 不能随机选端口。方案：

1. 主端口固定 `47632`（"IPET" 的 T9 谐音）
2. 若被占用，daemon 依次尝试 `47633` / `47634`
3. settings.json 里**同时注册 3 个 URL**——非 2xx 是非阻塞错误，所以另外两个 URL 失败无害，只有活着的那个会收到

```jsonc
"hooks": [
  { "type": "http", "url": "http://127.0.0.1:47632/e/Stop", "timeout": 2 },
  { "type": "http", "url": "http://127.0.0.1:47633/e/Stop", "timeout": 2 },
  { "type": "http", "url": "http://127.0.0.1:47634/e/Stop", "timeout": 2 }
]
```

代价：daemon 未运行时每个事件多 3 次立即失败的本地连接（各 <1ms）。可接受。

### 3.5 安全边界

- daemon **只绑定 `127.0.0.1`**，不监听 `0.0.0.0`
- 首次安装生成随机 token，写入 `~/.claude/cc-pet/token`，并由安装脚本追加 `CCPET_TOKEN` 到 shell profile；daemon 校验 `X-CCPet-Token`，防止本机其他进程伪造事件
- daemon **只读不写**：不返回任何 decision 字段，不干预 agent 行为。所有响应恒为 `200 {}`
- **零网络出站、零遥测**。宠物资源全部本地
- hook payload 里的 `tool_input` 可能含代码片段/密钥 → daemon **只提取 `tool_name`，立即丢弃 `tool_input`**，不落盘、不进日志

---

## 4. 架构

### 4.1 分层

```
┌─────────────────────────────────────────────────────────┐
│  Claude Code Desktop / CLI  (N 个会话)                   │
└───────────────────────┬─────────────────────────────────┘
                        │ HTTP POST (hook events)
                        ▼
┌─────────────────────────────────────────────────────────┐
│  cc-petd  (Rust, 常驻后台)                               │
│  ┌───────────┐  ┌──────────────┐  ┌──────────────────┐  │
│  │ ingest    │─▶│ SessionStore │─▶│ StateArbiter     │  │
│  │ (axum)    │  │ Map<sid,S>   │  │ 优先级仲裁 + 去抖 │  │
│  └───────────┘  └──────────────┘  └────────┬─────────┘  │
│                                             │ PetState   │
│                            ┌────────────────▼─────────┐  │
│                            │ Broadcast (tokio channel)│  │
│                            └────────────────┬─────────┘  │
└─────────────────────────────────────────────┼───────────┘
                                              │ Tauri IPC
                        ┌─────────────────────▼───────────┐
                        │  Overlay Window (WebView)        │
                        │  透明 / 置顶 / 点击穿透(除宠物)   │
                        │  ┌────────────────────────────┐  │
                        │  │ SpriteRenderer (canvas2d)  │  │
                        │  │ BubbleLayer / QueueDots    │  │
                        │  └────────────────────────────┘  │
                        └──────────────────────────────────┘
```

### 4.2 技术选型

| 组件 | 选择 | 理由 |
|---|---|---|
| 外壳 | **Tauri v2** | 产物 ~6MB（Electron ~120MB）；原生支持透明窗口 / always-on-top / 点击穿透；内存占用约为 Electron 的 1/5。宠物是常驻进程，体积和内存是硬指标 |
| HTTP server | `axum` + `tokio` | 与 Tauri 同 runtime，无额外线程池 |
| 渲染 | WebView + Canvas2D | sprite 动画用不上 GPU；Canvas2D 足够且调试成本最低。社区做自定义宠物只需出 PNG，不需要碰 Rust |
| 状态存储 | 纯内存 `DashMap` | 会话状态是易失的，进程重启从 `SessionStart` 重建即可。**不落盘 = 无隐私面** |
| 配置 | `~/.claude/cc-pet/config.toml` | |

**为什么不用 Electron**：宠物 24h 常驻，Electron 的 120MB 安装体积 + 200MB 常驻内存对一个"状态指示器"来说不成比例。

**为什么不用纯原生（SwiftUI/Win32）**：需要跨平台，且要让社区能低成本贡献宠物形象。WebView 让 sprite 渲染逻辑一次写完，三端复用。

### 4.3 去抖与降噪（防止宠物抽搐）

原始 hook 事件密度极高，直接映射会导致宠物疯狂闪烁。三道过滤：

1. **最小驻留时间**：任何状态至少显示 400ms 才允许切走。例外：切到 `blocked` 立即生效（人在等）
2. **子表情合并**：500ms 窗口内的多次 `PreToolUse` 只取最后一次
3. **失败阈值**：`PostToolUseFailure` 连续 3 次才进 `failed`；任一次 `PostToolUse` 成功即清零

### 4.4 平台适配

| 平台 | 窗口方案 | 状态 |
|---|---|---|
| macOS | `NSWindow` level `.floating` + `ignoresMouseEvents` 动态切换 + `collectionBehavior` 跟随所有 Space | P0 |
| Windows | `WS_EX_LAYERED \| WS_EX_TOPMOST`，点击穿透用 `WS_EX_TRANSPARENT` 动态切 | P1 |
| Linux | X11 `_NET_WM_WINDOW_TYPE_DOCK` + input shape；Wayland 需 `wlr-layer-shell`（部分 DE 不支持，降级为普通小窗） | P2 |

---

## 5. 交互设计

### 5.1 手势

| 操作 | 行为 |
|---|---|
| 单击 | **激活对应会话**：唤起 Claude Code Desktop 并切到该 session（这是宠物最大的实用价值） |
| 拖拽 | 移动，松手吸附最近屏幕边缘，位置持久化 |
| 悬停 | Tooltip：项目名 · 当前状态 · 已耗时 · 当前工具 |
| 右键 | 菜单：切换形象 / 静音 / 暂停 / 只显 blocked / 退出 |
| 双击 | 折叠为 12px 状态圆点（极简模式），再双击展开 |
| 滚轮 | 多会话时轮转"主宠"指向的会话 |

### 5.2 气泡策略（功能派的克制）

**气泡只在三种状态出现，且只出现一次**：

| 触发 | 文案 | 存续 |
|---|---|---|
| → `blocked` | `cc-pet 需要确认：Bash(rm -rf …)` | 常驻，直到状态离开 blocked |
| → `review` | `✓ 完成 · 4m12s · 改了 7 个文件` | 6s 后淡出 |
| → `failed` | `✗ 测试连续失败 3 次` | 常驻，点击消掉 |

`working` / `thinking` **永不弹气泡**——那是干扰。状态靠动画本身传达。

### 5.3 多会话表达

主宠脚下一排**队列点**，每个点代表一个会话，颜色 = 该会话状态色：

```
        ╭───────╮
        │  🦊   │   ← 主宠 = 最高优先级会话
        ╰───────╯
         ● ● ● ●    ← 4 个会话；红=blocked 蓝=working 灰=idle
```

超过 6 个会话时折叠为 `● ● ● +3`。悬停某个点显示该会话项目名，点击直接跳过去。

### 5.4 不打扰原则（硬性）

- 检测到**全屏应用 / 屏幕共享 / 演示模式** → 自动隐藏
- `idle` / `sleeping` 时动画降到 **4fps**；`working` 12fps；窗口不可见时**完全停止 requestAnimationFrame**
- 渲染按"下一帧真正到期的时间"调度，不跟随屏幕刷新率。帧号没变不碰画布 ——
  这是透明置顶层，每次重绘都要让合成器重刷整块区域。定格动画（review / failed）
  和 `reduceMotion` 播完后**完全不再排期**，直到状态变化才唤醒
- 原生侧三个常驻循环都不做定频空转：
  - 重评估循环用 `Notify`，没有待决切换时睡死（零唤醒）
  - 命中测试按光标到宠物的距离退避（近 60ms / 远 220ms / 隐藏时 500ms）
  - transcript 轮询 150ms，是唯一的定频源
- 描边缓存按 sheet × 颜色，不按帧 —— 否则缓存对象数随帧数线性膨胀
- 目标：空闲态 CPU < 0.3%，常驻内存 < 60MB
- 支持"只在 blocked 时出现"模式——宠物平时完全隐形，只有需要你时才浮出来。给极简主义者的逃生舱

---

## 6. 目录结构

```
cc-pet/
├── DESIGN.md                     # 本文档
├── ART-SPEC.md                   # 美术 / sprite 规范
├── prototype.html                # 设计阶段的可交互原型
├── package.json                  # Node 工具链入口
│
├── tools/                        # 零依赖构建工具（不引入任何 npm 包）
│   ├── png.mjs                   #   PNG 编码器（只用 node:zlib）
│   ├── pixel.mjs                 #   像素画布
│   ├── gen-sprites.mjs           #   生成 Claude Code 官方像素标记全状态 sprite
│   ├── gen-icons.mjs             #   生成应用图标
│   └── serve.mjs                 #   静态服务器，浏览器里开发 UI 用
│
├── lite/                         # cc-pet-lite：纯 Node，无需 Rust 即可跑通
│   ├── bin/cc-pet.mjs            #   CLI: install/daemon/doctor/replay/validate
│   ├── src/
│   │   ├── states.mjs            #   状态与事件定义（单一事实来源）
│   │   ├── arbiter.mjs           #   SessionStore + 优先级仲裁 + 去抖
│   │   ├── server.mjs            #   HTTP ingest
│   │   ├── settings.mjs          #   settings.json 注入 / 移除
│   │   ├── tui.mjs               #   终端状态视图
│   │   └── validate.mjs          #   宠物包校验
│   └── test/                     #   35 个测试：单元 + 端到端 + 渲染器无头测试
│
├── src-tauri/                    # Rust daemon + 窗口外壳
│   ├── Cargo.toml
│   ├── tauri.conf.json
│   ├── capabilities/default.json #   最小权限集
│   └── src/
│       ├── main.rs               #   窗口 / 命中测试 / 命令
│       ├── arbiter.rs            #   状态机（与 lite 版逻辑对齐，自带 8 个测试）
│       ├── ingest.rs             #   axum 路由 /h/:token/:event
│       └── activate.rs           #   唤起 Claude Code（平台相关）
│
└── ui/                           # overlay 前端（同时是 Tauri 的 frontendDist）
    ├── index.html
    ├── renderer.js               #   sprite 播放器 + 状态色描边
    └── pets/claude-clawd/        #   内置形象（由 gen-sprites 产出）
        ├── manifest.json
        └── sprites/*.png
```

**为什么内置宠物放在 `ui/` 下**：它是前端资源，跟着 `frontendDist` 一起打包，
浏览器开发模式和 Tauri 打包用同一个相对路径，省掉一层资源同步。
用户自制宠物则放 `~/.claude/cc-pet/pets/`，运行时扫描。

---

## 7. 内置形象（首发 4 只，克制）

不做 8 只。首发 4 只打磨到位，其余交给社区。

| 形象 | 性格 | 说明 |
|---|---|---|
| **Claude Code Pixel Mark** | 专注 | 默认。复用官方极简像素标记的单色轮廓 |
| **Ferris-ish** 🦀 | 严谨 | 螃蟹，写 Rust 时的默认推荐 |
| **Otter** 🦦 | 勤快 | 水獭，抱着工具敲敲打打，working 态最生动 |
| **Ghost** 👻 | 极简 | 半透明幽灵，几乎只有轮廓和颜色变化，给不喜欢花哨的人 |

自定义走 `pets/<name>/manifest.json` + PNG，详见 `ART-SPEC.md`。**不做"图生宠"**——那是 Codex 的路子，依赖图像模型额度，且生成质量不稳定。我们做**开放规范 + 社区仓库**，质量可控。

---

## 8. 路线图

### M1 · MVP（2 周）— ✅ 已实现
- daemon + **10 个** hook 事件。原计划只做 5 个核心事件，但那样 `blocked` 和
  `failed` 两个状态不可达，而 `blocked` 恰恰是本产品的核心价值。补上了
  `PermissionRequest` / `Notification` / `PostToolUse(Failure)` / `StopFailure`
- 单形象 Claude Code Pixel Mark，**7 个状态 + 6 个子表情**（sprite 由代码生成，1 色）
- macOS overlay，拖拽 + 单击唤起 + 命中测试穿透
- `cc-pet install` 自动写 settings.json（幂等、可逆、有备份）
- 附赠 `cc-pet-lite`：纯 Node，不装 Rust 也能验证 hook 接线

### M2 · 完整状态（+2 周）
- 全部 14 事件，7 状态 + 6 子表情
- blocked / failed 气泡
- 多会话队列点
- 右键菜单 + 极简模式

### M3 · 生态（+3 周）
- sprite manifest 规范冻结 + 校验 CLI（`cc-pet validate ./my-pet`）
- 4 只内置形象全部完成
- Windows 支持
- 社区宠物仓库

### M4 · 打磨
- Linux（X11 优先）
- `cc-pet doctor`：诊断 hook 是否生效、端口是否通
- 性能：空闲 CPU < 0.3% 达标验证

---

## 9. 风险与对策

| 风险 | 影响 | 对策 |
|---|---|---|
| hook 事件名/字段随 Claude Code 版本变动 | 状态失准 | daemon 对未知事件**静默忽略**；`cc-pet doctor` 检测事件覆盖率并提示升级 |
| 用户手改过 settings.json，install 覆盖丢配置 | 破坏用户环境 | 只增不删，所有注入项带 `"_ccpet": true` 标记；install 前自动备份 |
| 固定端口被别的软件占用 | 宠物不动 | 3 端口候选 + `doctor` 明确报错 |
| Wayland 不支持置顶穿透窗口 | Linux 部分环境不可用 | 降级为常规小窗，并在 doctor 里说明 |
| 宠物本身成为干扰源 | 用户卸载 | 极简模式 + "只在 blocked 出现"模式 + 全屏自动隐藏，三重逃生舱 |
| hook payload 含敏感代码 | 隐私 | daemon 只取 `tool_name`，`tool_input` 立即丢弃，不落盘不日志 |

---

## 10. 成功指标

| 指标 | 目标 |
|---|---|
| 安装后 7 日留存 | > 60% |
| blocked → 用户响应中位时延 | 相比无宠物**降低 50%**（这是核心价值的唯一硬证据） |
| 空闲 CPU | < 0.3% |
| 常驻内存 | < 60MB |
| 用户主动切"极简模式"比例 | < 25%（高于此说明默认态太吵） |

---

## 附：设计原则

1. **状态优先于可爱**。任何影响状态可读性的美术表达都要砍。
2. **"需要人"压倒一切**。blocked 永远抢占。
3. **只观察，不干预**。daemon 永不返回 decision，永不阻塞 agent。
4. **不说话**。宠物不参与对话，不做角色扮演。它是仪表盘，不是同事。
5. **随时可以完全消失**。每个用户都必须能一键让它隐形。
