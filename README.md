# CC-Pet

**Claude Code Desktop 的桌面状态宠物 —— 一个 Agent 状态信号器。**

不切窗口，就知道每个 Claude Code 会话现在在干什么、谁在等你。

[![Release](https://img.shields.io/github/v/release/YuSec2021/cc-pet?display_name=tag)](https://github.com/YuSec2021/cc-pet/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![macOS](https://img.shields.io/badge/macOS-11%2B-black?logo=apple)](docs/MACOS.md)

## 下载与安装

从 [GitHub Releases](https://github.com/YuSec2021/cc-pet/releases/latest) 下载最新的
Universal DMG，打开后将 `CC-Pet.app` 拖入“应用程序”文件夹。

- 支持 macOS 11 及以上版本
- 同时支持 Apple Silicon 与 Intel Mac
- CC-Pet 仅显示在菜单栏，不占用 Dock
- 当前发布包未经过 Apple Developer ID 公证；如果 Gatekeeper 拦截，请在
  “系统设置 → 隐私与安全性”中选择“仍要打开”

## 主要功能

- 根据 Claude Code 的 `sleeping`、`idle`、`thinking`、`working`、`blocked`、
  `review`、`failed` 状态播放不同的像素动画
- 气泡显示当前任务概况，多任务时支持折叠查看
- 同时支持 Claude Code hooks 与本地 transcript 状态源
- 菜单栏提供暂停、极简模式、开机自启、状态识别授权和关于窗口
- 本地运行、无遥测，不上传会话内容

- 设计方案 → [DESIGN.md](DESIGN.md)
- 美术规范 → [ART-SPEC.md](ART-SPEC.md)
- 设计原型 → [prototype.html](prototype.html)

---

> ### ⚠️ 先看这个：Desktop 上宠物不动？
>
> Claude Code **Desktop / Cowork 不触发** `~/.claude/settings.json` 里的 hooks
> （官方 issue [#63360](https://github.com/anthropics/claude-code/issues/63360)、
> [#40495](https://github.com/anthropics/claude-code/issues/40495)，仍未修）。
> 只靠 hook 通道，宠物在 Desktop 上永远是 sleeping。
>
> CC-Pet 因此有**第二条通道**：直接监听 Claude Code 落盘的会话 JSONL 反推状态，
> Desktop 也能用。先跑 `node lite/bin/cc-pet.mjs probe` 看你机器上哪条通道可用。
> 细节见 **[docs/STATE-SOURCES.md](docs/STATE-SOURCES.md)**。

## 5 分钟跑通（不需要 Rust）

`cc-pet-lite` 是纯 Node 实现，用来验证整条链路最容易出问题的一环：
**hook 到底有没有接上**。装 Rust 之前先把这步跑通。

```bash
cd cc-pet
node tools/gen-sprites.mjs        # 生成宠物 sprite（零依赖，几百毫秒）
node lite/bin/cc-pet.mjs install  # 往 ~/.claude/settings.json 注入 hooks
node lite/bin/cc-pet.mjs daemon   # 启动接收端 + 终端状态视图
```

然后在**另一个终端**里随便找个项目跑一次 Claude Code，回来看 daemon 的画面——
宠物会跟着 agent 的状态动，事件流实时打印在下面。

想先看效果而不动真实的 Claude Code：

```bash
node lite/bin/cc-pet.mjs replay   # 回放一段 28 秒的真实事件流
```

不想要了：

```bash
node lite/bin/cc-pet.mjs uninstall   # 严格逆运算，有测试守着
```

出问题先跑诊断：

```bash
node lite/bin/cc-pet.mjs doctor    # hooks / 端口 / 宠物包
node lite/bin/cc-pet.mjs probe     # 状态源：hook 通道 vs transcript 通道
```

### 在浏览器里看真正的 overlay UI

```bash
node tools/serve.mjs              # → http://127.0.0.1:5173
```

配合上面的 `daemon` + `replay`，浏览器里就是完整的 overlay 界面（像素宠物、
状态色描边、气泡、队列点），只是没有透明置顶窗口。

---

## 完整桌面版（需要 Rust）

```bash
# 前置：Rust 工具链 + 平台依赖
#   macOS   xcode-select --install
#   Windows Visual Studio Build Tools + WebView2
#   Linux   libwebkit2gtk-4.1-dev libayatana-appindicator3-dev

npm ci
npm run dev        # = gen-sprites + gen-icons + tauri dev
npm run build      # 出 .app / .dmg
```

打包、签名和公证说明见 [docs/MACOS.md](docs/MACOS.md)。当前 Rust 状态逻辑包含
20 项测试，并已通过 Apple Silicon 与 Intel 的 Universal 构建验证。

### 桌面版特有的东西

| 能力 | 说明 |
|---|---|
| 菜单栏图标 | 暂停 / 只在 blocked 出现 / 极简模式 / 开机自启 / 退出 |
| 鼠标穿透 | 只有宠物和气泡吃鼠标事件，其余区域点得到下面的编辑器 |
| 点宠物唤起 Claude Code | 走 `open -a`，**不需要任何系统权限**（见下） |
| 跟随所有 Space | 切桌面宠物不会消失 |
| 选项持久化 | `~/.claude/cc-pet/options.json` |

**为什么唤起应用不用 osascript**：那是 Apple Event，属于 macOS 的 Automation 权限，
会弹授权框、用户点了拒绝之后就永久静默失败，签名后还要额外的 entitlement。
`open -a` 走 LaunchServices，零权限。代价是只能激活应用整体而不是特定窗口——
但 Claude Code Desktop 本来也没暴露按 session 定位窗口的接口，现阶段没有损失。

---

## 它是怎么工作的

```
Claude Code (N 个会话)
      │  HTTP POST（hook 事件）
      ▼
127.0.0.1:47632  ──►  SessionStore  ──►  优先级仲裁  ──►  overlay 窗口
                                          │
                      blocked > failed > review > working > thinking > idle > sleeping
```

**两条状态通道**：`hook`（CLI 上精确）+ `transcript`（监听会话 JSONL，覆盖 Desktop）。
同一会话两边都有数据时以 hook 为准。见 [docs/STATE-SOURCES.md](docs/STATE-SOURCES.md)。

hook 通道用的是 **HTTP hook**（`type: "http"`）而不是 command hook：
`PreToolUse` 一个回合能触发几十次，command hook 每次都要 fork 一个进程；
HTTP hook 打 localhost 是零进程、亚毫秒。daemon 没开时连接失败，
而 Claude Code 把 HTTP hook 的连接失败当作**非阻塞错误**——
agent 照常跑，只是宠物不动。

### 七个状态

| 状态 | 含义 | 你该做什么 |
|---|---|---|
| `sleeping` | 无会话 | — |
| `idle` | 等你输入 | 该你说话了 |
| `thinking` | 模型推理中 | 等着 |
| `working` | 工具执行中 | 去喝咖啡 |
| `blocked` | **需要你确认** | **立刻切回去** |
| `review` | 完成待审（45 秒后自动回落 idle） | 去看 diff |
| `failed` | 连续失败 / API 错误 | 去看发生了什么 |

`review` 是**瞬时提示**不是长期状态：宠物举着包裹提示你"完成了"，45 秒后
或者你点它一下，就回落到 `idle`（呼吸动画 = 活着、等你说话），
再闲 5 分钟才进 `sleeping`。正在干活的会话（working/thinking/blocked/failed）
**永不因超时被回收**——否则一个跑十分钟的构建会让宠物在 agent 还在忙时睡过去。

多会话时主宠显示优先级最高的那个，脚下队列点是每个会话的状态色。
**点宠物 = 跳到那个会话**。

---

## 隐私与安全

- daemon 只绑 `127.0.0.1`，带 token 鉴权，**零网络出站、零遥测**
- 只观察不干预：永不返回 hook decision，恒回 `200 {}`
- **`tool_input` 不进内存也不落盘**。Rust 侧的 `HookPayload` 结构体里
  根本没有这个字段，从类型上杜绝泄露；Node 侧默认丢弃，
  `--detail` 可以打开（仅内存）
- 会话状态全在内存，进程重启从 `SessionStart` 重建

---

## 开发

```bash
npm test                          # 108 个测试
node tools/gen-sprites.mjs --sheet   # 生成总览图，肉眼审所有状态的所有帧
node lite/bin/cc-pet.mjs validate ui/pets/claude-clawd
```

测试分三层：

| 文件 | 覆盖 |
|---|---|
| `lite/test/arbiter.test.mjs` | 状态机：优先级仲裁、最小驻留去抖、失败阈值、隐私 |
| `lite/test/settings.test.mjs` | settings.json 注入：幂等、可逆、不碰用户已有配置 |
| `lite/test/e2e.test.mjs` | 真起 HTTP server 跑完整生命周期 + 健壮性 |
| `lite/test/renderer.test.mjs` | 无头渲染器：manifest ↔ sprite 契约、动画推进、fps 夹紧 |
| `lite/test/transcript.test.mjs` | transcript 通道：事件推导、blocked 启发式、双通道融合优先级 |
| `lite/test/daemon-smoke.test.mjs` | 真 spawn 一个 `cc-pet daemon` 子进程，验证启动不崩、端口通、事件能进能出 |

### 做一只自己的宠物

`tools/gen-sprites.mjs` 就是 ART-SPEC 的参考实现，照着改即可。
产出必须通过 `cc-pet validate`：7 个必需状态、≤16 色、
PNG 尺寸与 manifest 声明的帧数严格一致，**且各状态剪影两两可区分**
（IoU ≥ 0.97 判错）——最后这条是 ART-SPEC §8.1 的硬要求，
靠人眼审图守不住，所以做成了自动检查。

---

## 作者与许可证

- 作者：[YuSec2021](https://github.com/YuSec2021)
- 仓库：`git@github.com:YuSec2021/cc-pet.git`
- 许可证：[MIT License](LICENSE)
