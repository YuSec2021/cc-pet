# Claude 图标黑色背景与描边审计

审计范围：桌面宠物背景、运行时状态描边、应用图标背景、macOS 菜单栏模板图标。当前实现的灰色观感有两个独立来源：应用图标底色是深灰 `#2B3039`；宠物 PNG 本身没有灰色像素，但渲染器会给 `idle`/`sleeping` 叠加灰色状态描边。

## 结论与精确修改点

### 1. 应用图标背景改为纯黑

- 文件：`tools/gen-icons.mjs`
- 位置：第 16 行
- 当前：`const APP_BG = Canvas.color('#2B3039');`
- 建议：改为 `const APP_BG = Canvas.color('#000000');`

`base32()` 第 30–35 行和 `base16()` 第 38–49 行都复用 `APP_BG`，因此一次修改会同步更新：

- `src-tauri/icons/32x32.png`
- `src-tauri/icons/128x128.png`
- `src-tauri/icons/128x128@2x.png`
- `src-tauri/icons/icon.png`
- `src-tauri/icons/icon.icns`
- “关于 CC-Pet”窗口中的图标；`src-tauri/src/main.rs` 第 205–214 行使用 `app.default_window_icon()`，无需额外改 Rust。

应保留 `base32()` 的圆角黑底和圆角外透明区域；这里的“全黑”应理解为图标底板使用纯黑而非深灰，不应把整个方形画布填黑，否则会丢失参考图的圆角胶囊轮廓。

修改生成器后必须运行 `npm run icons`，不能只手改输出 PNG，否则下次构建会被生成器覆盖。

### 2. 宠物灰色描边并不在 sprite 内

- 文件：`tools/gen-sprites.mjs`
- 第 13 行仅定义陶土色主体 `#B56550`
- `officialMark()` 第 21–59 行只绘制该主体色，没有调用 `Canvas.outline()`，生成的 sprite 是“陶土色 + 透明背景”，本身已满足无灰色描边。

真正的灰色来自运行时：

- `ui/renderer.js` 第 5–8 行：
  - `sleeping: '#6B7280'`
  - `idle: '#9CA3AF'`
- `ui/renderer.js` 第 123–129 行：根据当前状态合成描边
- `ui/renderer.js` 第 138–160 行：`glowFor()` 用 sprite alpha 外扩一逻辑像素
- `tools/gen-sprites.mjs` 第 288 行：manifest 默认写入 `glow: { mode: 'outline', opacity: 0.85 }`
- 生成结果 `ui/pets/claude-clawd/manifest.json` 第 102–105 行也因此启用了描边。

推荐方案：官方极简像素轮廓在全部状态下都不叠加运行时描边，将 `tools/gen-sprites.mjs` 第 288 行改为：

```js
glow: { mode: 'none', opacity: 0 },
```

然后运行 `npm run sprites`。状态仍可由动作、任务气泡圆点和队列点表达，不需要用外描边重复表达。

如果产品只想去掉“待机”描边，而保留工作/阻塞的蓝红描边，则不要硬编码颜色为黑色；应扩展 manifest，例如：

```js
glow: { mode: 'outline', opacity: 0.85, disabledStates: ['idle', 'sleeping'] },
```

并在 `ui/renderer.js` 第 123–129 行判断 `disabledStates.includes(this.state)`。需要同时禁用 `sleeping`，因为应用无会话时初始展示态是 `sleeping`（`lite/src/arbiter.mjs` 第 28 行），只禁用 `idle` 仍会看到灰色轮廓。

不建议删除 `STATE_COLOR.idle`/`sleeping`：这些颜色还被 `ui/app.js` 第 32–45 行用于极简模式和队列点。删除会使极简模式失去颜色，且破坏状态颜色契约。

### 3. WebView/桌面宠物背景已经透明

- `ui/index.html` 第 8 行：`html, body` 是 `background: transparent`
- `src-tauri/tauri.conf.json` 第 20–23 行：窗口 `transparent: true`、`shadow: false`
- `ui/index.html` 第 14–16 行：宠物 canvas 没有 CSS 背景或滤镜
- `ui/renderer.js` 第 120 行：每帧先 `clearRect`

因此桌面宠物周围不存在需要改成黑色的面板。不要给 `#petCanvas`、`#pet` 或 WebView 添加黑色背景；那会在桌面上形成 80×80 黑方块，与用户要求的“宠物无灰色描边”相冲突。

任务气泡使用的深灰背景位于 `ui/index.html` 第 38–68 行，与宠物 sprite/应用图标无关。本次“应用图标背景全黑”不应顺带把任务气泡改为纯黑，除非用户另行要求气泡视觉也调整。

### 4. 菜单栏图标当前结构正确，应保持透明模板

- `tools/gen-icons.mjs` 第 19–27 行：应用图标和菜单栏共用同一个官方像素轮廓 `drawMark32()`
- `tools/gen-icons.mjs` 第 51–56 行：`tray32()` 只绘制黑色轮廓，背景透明
- 第 79 行：输出 `src-tauri/icons/tray-icon.png`
- `src-tauri/src/main.rs` 第 234–239 行：读取该文件并设置 `.icon_as_template(true)`

菜单栏图标不应添加纯黑底板。macOS template image 的正确形式就是透明背景 + 单色 alpha 轮廓，由系统在浅色/深色菜单栏中自动反色。给它增加黑色背景会让整块矩形都成为模板遮罩，最终显示为实心菜单栏方块。

本次只需重新运行 `npm run icons`，菜单栏会继续和应用图标使用相同的官方像素轮廓；`APP_BG` 改黑不会影响 `tray-icon.png`，这是预期行为。

## 建议测试

1. 新增 `lite/test/icons.test.mjs`，使用现有 `tools/png.mjs` 的 `decodePNG()` 检查：
   - 应用图标非透明底板像素只有纯黑 `0,0,0,255` 和陶土色 `181,101,80,255`
   - 圆角外仍有透明像素
   - `tray-icon.png` 的非透明像素全部为模板黑色，且背景保持透明
   - tray 尺寸为 32×32。
2. 在 `lite/test/renderer.test.mjs` 增加 draw-path 断言：
   - 若采用全局 `glow.mode = none`，每个状态每帧只绘制一次 sprite，不绘制 outline
   - 若采用按状态禁用，至少断言 `idle` 和 `sleeping` 不调用 `glowFor()`，`working`/`blocked` 仍调用。
3. 保留第 139–148 行 `glowFor()` 缓存测试；即使 Claude 内置宠物关闭描边，渲染器仍可能服务启用描边的第三方宠物。
4. 生成与契约检查：
   - `npm run sprites:sheet`
   - `npm run icons`
   - `node lite/bin/cc-pet.mjs validate ui/pets/claude-clawd`
   - `npm test`
   - `npm run test:rust`
5. macOS 实机视觉检查：
   - Finder、Dock 和“关于 CC-Pet”中的底板为纯黑，不是 `#2B3039`
   - 浅色与深色菜单栏下轮廓都清晰，且没有实心背景块
   - 无会话的 `sleeping` 与短时待机的 `idle` 都没有灰色外描边
   - 透明悬浮窗口周围没有黑色 80×80 方块。

