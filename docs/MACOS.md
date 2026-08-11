# 落地成 macOS 应用

从"能跑"到"能发给别人双击就用"，一共四步。**建议严格按顺序来**，
每步都能独立验证，不要跳到最后一步再一起调。

| 步骤 | 产出 | 需要 Apple 开发者账号 |
|---|---|---|
| 1. 本地跑起来 | `npm run dev` 里能看到宠物 | 否 |
| 2. 打出 .app | `CC-Pet.app` / `.dmg`，自己能用 | 否 |
| 3. 签名 + 公证 | 别人双击不被 Gatekeeper 拦 | **是（$99/年）** |
| 4. 发版流水线 | 打 tag 自动出 Release | 是 |

---

## 第 0 步：先确认 hook 是通的

**别跳过这步。** 桌面应用的所有麻烦都在窗口和签名上，而 hook 接线是完全独立的一层。
先用不需要 Rust 的 lite 版把它验证掉，后面出问题时你就知道不是这块的锅。

```bash
node tools/gen-sprites.mjs
node lite/bin/cc-pet.mjs install
node lite/bin/cc-pet.mjs daemon      # 另开终端跑一次 Claude Code
```

看到宠物跟着状态动，就可以往下走了。

---

## 第 1 步：本地跑起来

### 装依赖

```bash
xcode-select --install                                   # Xcode 命令行工具
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh   # Rust
npm ci
```

### 首次编译

```bash
cd src-tauri && cargo check
```

当前版本已经通过 Tauri v2 的实际编译、20 项 Rust 测试以及 macOS Universal
构建验证。若本机工具链版本不同，下面列出了可能遇到的兼容问题。

#### 常见报错与修法

| 报错 | 原因 | 怎么改 |
|---|---|---|
| `no method named 'emit' found` | 少了 trait import | `use tauri::Emitter;` 已在 main.rs，若在别处用到需自行 import |
| `no method named 'get_webview_window'` | 同上 | `use tauri::Manager;` |
| `cursor_position` 不存在 / 返回类型不符 | v2 里这个 API 挪过位置 | 改用 `app.handle().cursor_position()`，或退回 `window.inner_position()` + NSEvent |
| `show_menu_on_left_click` 未知方法 | 早期 v2 里叫 `menu_on_left_click` | 按你装的版本二选一 |
| `CheckMenuItem::with_id` 参数个数不符 | 版本间签名有变动 | `cargo doc --open -p tauri` 查本地版本的真实签名 |
| `icon_as_template` 未知方法 | 旧版本没有 | 删掉这行，菜单栏图标就不会自动反色 |
| axum `Path` 提取器报错 | 你装到了 axum 0.8 | 0.8 路径语法变了：`/h/:token/:event` → `/h/{token}/{event}`。要么改 `ingest.rs`，要么在 Cargo.toml 里锁 `axum = "=0.7"` |
| `autolaunch()` 不存在 | 少了 trait | `use tauri_plugin_autostart::ManagerExt;` 已在 main.rs |

**验证逻辑没被改坏**：Rust 侧带有 20 项测试，改完 API 后运行

```bash
cd src-tauri && cargo test
```

Node 侧另有 108 项状态机、渲染器、设置注入和端到端测试。

### 跑起来

```bash
npm run dev     # = 生成 sprite + 图标 + tauri dev
```

宠物应该出现在主屏右下角，菜单栏出现一个小图标。

#### 这一步的典型问题

**窗口是黑的 / 不透明** — 检查 `tauri.conf.json` 里 `app.macOSPrivateApi` 是 `true`。
透明窗口在 macOS 上必须用私有 API，这也意味着**不能上架 Mac App Store**（我们不上）。

**webview 白屏** — 硬化运行时下缺 JIT 权限。`entitlements.plist` 里必须有
`com.apple.security.cs.allow-jit`。开发模式不签名时不会遇到，打包后才会。

**鼠标穿透不工作 / 整个屏幕点不动了** — 命中测试那段（`main.rs` 里 60ms 的轮询）
是最可疑的地方。应急：`killall CC-Pet`。调试时先把 `set_ignore_cursor_events(true)`
那行注掉，确认其他部分正常再回来调。

**点宠物没反应** — 跑 `open -a Claude` 看能不能唤起。如果你的应用名不叫 Claude：

```bash
mkdir -p ~/.claude/cc-pet
echo '{"activateApp": "你的应用名"}' > ~/.claude/cc-pet/config.json
```

---

## 第 2 步：打出自己能用的 .app

```bash
npm run build
```

产物在 `src-tauri/target/release/bundle/`：

```
macos/CC-Pet.app        ← 拖进「应用程序」就能用
dmg/CC-Pet_0.1.0_*.dmg
```

这一步**不需要开发者账号**。自己机器上双击能开，因为你是本机构建的。

### 菜单栏模式

当前配置使用菜单栏常驻模式，不显示 Dock 或 Cmd-Tab 图标。对应配置位于
`src-tauri/Info.plist`：

```xml
<key>LSUIElement</key>
<true/>
```

应用操作入口位于菜单栏，包括暂停、开机自启、权限状态、关于和退出。

### 开机自启

菜单栏图标 → 勾「开机自启」。底层是 `tauri-plugin-autostart` 装的 LaunchAgent，
文件落在 `~/Library/LaunchAgents/com.ccpet.desktop.plist`。手工检查：

```bash
ls ~/Library/LaunchAgents/ | grep ccpet
launchctl list | grep ccpet
```

---

## 第 3 步：签名 + 公证（要发给别人才需要）

没签名的 .app 发给别人，双击会弹「已损坏，无法打开」——这不是真的损坏，
是 Gatekeeper 对未签名应用的统一提示。绕过的办法（右键打开 / `xattr -cr`）
对普通用户来说门槛太高，正经发布必须签名 + 公证。

### 3.1 拿证书

1. 注册 [Apple Developer Program](https://developer.apple.com/programs/)（$99/年）
2. 钥匙串访问 → 证书助理 → 从证书颁发机构请求证书 → 存成 `.certSigningRequest`
3. [developer.apple.com/account/resources/certificates](https://developer.apple.com/account/resources/certificates)
   → 新建 **Developer ID Application** 证书，上传上一步的 CSR
4. 下载 `.cer` 双击导入钥匙串

确认装好了：

```bash
security find-identity -v -p codesigning
# 应该看到：Developer ID Application: Your Name (TEAMID)
```

### 3.2 本地签名 + 公证

```bash
export APPLE_SIGNING_IDENTITY="Developer ID Application: Your Name (TEAMID)"
export APPLE_ID="you@example.com"
export APPLE_PASSWORD="xxxx-xxxx-xxxx-xxxx"   # App 专用密码，不是 Apple ID 密码
export APPLE_TEAM_ID="TEAMID"

npm run build:universal
```

**App 专用密码**在 [appleid.apple.com](https://appleid.apple.com) →
登录与安全 → App 专用密码 生成。不要用 Apple ID 本身的密码。

Tauri 会自动做签名 → 公证 → 装订（staple）。公证要上传到 Apple 服务器等审核，
**通常 2–15 分钟**，第一次可能更久。

### 3.3 验证

```bash
APP=src-tauri/target/universal-apple-darwin/release/bundle/macos/CC-Pet.app

codesign -dv --verbose=4 "$APP"        # 看签名信息
spctl -a -vvv -t install "$APP"        # 应输出 accepted / source=Notarized Developer ID
xcrun stapler validate "$APP"          # 应输出 The validate action worked!
```

三条都过了，才算真的能发给别人。

### 3.4 公证失败怎么查

```bash
xcrun notarytool history --apple-id "$APPLE_ID" --password "$APPLE_PASSWORD" --team-id "$APPLE_TEAM_ID"
xcrun notarytool log <submission-id> --apple-id "$APPLE_ID" --password "$APPLE_PASSWORD" --team-id "$APPLE_TEAM_ID"
```

最常见的两个原因：

- **`The signature does not include a secure timestamp`** — 签名时机器没联网
- **`The executable does not have the hardened runtime enabled`** — 一般是
  `entitlements.plist` 路径写错，检查 `tauri.conf.json` 的 `bundle.macOS.entitlements`

---

## 第 4 步：GitHub Release 流水线

`.github/workflows/release.yml` 已经写好了。需要在
**Settings → Secrets and variables → Actions** 里配这几个 Secret：

| Secret | 从哪来 |
|---|---|
| `APPLE_CERTIFICATE` | 钥匙串导出 `.p12` → `base64 -i cert.p12 \| pbcopy` |
| `APPLE_CERTIFICATE_PASSWORD` | 导出 `.p12` 时设的密码 |
| `APPLE_SIGNING_IDENTITY` | `Developer ID Application: Your Name (TEAMID)` |
| `APPLE_ID` | 你的 Apple ID 邮箱 |
| `APPLE_PASSWORD` | App 专用密码 |
| `APPLE_TEAM_ID` | 开发者后台右上角的 Team ID |

签名信息全部配置正确后，再在仓库 **Settings → Secrets and variables → Actions → Variables**
中添加 `ENABLE_APPLE_SIGNING=true`。未设置这个变量时，流水线会发布明确标注为
“未公证”的 Universal DMG，不会尝试读取证书 Secret。

然后：

```bash
git tag v0.1.0 && git push origin v0.1.0
```

流水线会先跑 Node 测试（快，早失败早止损），再在 macOS runner 上编 universal binary、
签名、公证，最后建一个**草稿** Release。确认没问题后手动发布。

> 首次构建大约 15–25 分钟（Rust 全量编译 + 公证排队），
> 之后有 `rust-cache` 会快很多。

---

## 可选：自动更新

没有默认开启，因为它需要额外一对签名密钥，配错了会让 `npm run build` 直接失败。
要加的话：

```bash
npm run tauri signer generate -- -w ~/.tauri/ccpet.key
```

然后在 `tauri.conf.json` 顶层加：

```json
"plugins": {
  "updater": {
    "endpoints": ["https://github.com/YOUR_ORG/cc-pet/releases/latest/download/latest.json"],
    "pubkey": "上一步输出的公钥"
  }
}
```

再装 `tauri-plugin-updater` 和 `tauri-plugin-process`，
并把私钥作为 `TAURI_SIGNING_PRIVATE_KEY` Secret 加进 CI。

---

## 分发之后：用户怎么装 hooks

**应用本身不会去改用户的 `~/.claude/settings.json`。** 这是刻意的——
一个 GUI 应用悄悄改用户的 Claude Code 配置，是个很糟糕的默认行为。

所以 Release 说明里要告诉用户跑一次：

```bash
node lite/bin/cc-pet.mjs install
```

如果嫌这样门槛高，M2 可以做成首次启动时弹一个引导窗口，
把要写入的内容原样展示出来，用户点「确认」再写。**但仍然要让用户显式同意。**

---

## 速查

```bash
npm run dev                # 本地开发
npm run build              # 打本机架构的包
npm run build:universal    # 打 universal binary（Intel + Apple Silicon）
npm test                   # Node 侧 35 个测试
cd src-tauri && cargo test # Rust 侧 8 个测试

killall CC-Pet             # 宠物卡住了 / 鼠标穿透出问题时的应急
node lite/bin/cc-pet.mjs doctor    # 诊断 hooks / 端口 / 宠物包
```
