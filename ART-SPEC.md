# CC-Pet 美术 / 精灵图规范

**v0.1 · 冻结目标：M3**

本文档定义 CC-Pet 宠物形象的画布、帧、命名、打包与 manifest 格式。任何符合本规范的目录都可以被 CC-Pet 直接加载，无需改代码。

---

## 1. 画布与分辨率

| 项 | 规格 |
|---|---|
| 逻辑画布 | **64 × 64 px** |
| 导出倍率 | `@1x` (64) / `@2x` (128) / `@3x` (192) — **@2x 必须提供**，其余可选 |
| 缩放算法 | 最近邻（`image-rendering: pixelated`），禁止双线性 |
| 格式 | PNG-8 或 PNG-24，带 alpha |
| 安全区 | 四边各留 4px 空白，防止抖动/位移动画切边 |
| 基线 | 角色"脚底"对齐 y=58，为脚下队列点留出空间 |

### 1.1 为什么是 64×64

- 在 Retina 上显示为 32pt，约等于一个 Dock 图标——够看清状态，不遮挡内容
- 像素艺术在 64×64 有足够表达空间（表情、道具），又不至于要求专业美术
- 内存友好：一只完整宠物（全状态 @2x）约 400KB

---

## 2. 调色板

| 约束 | 规格 |
|---|---|
| 最大色数 | **16 色**（含透明），鼓励 12 色以内 |
| 描边 | 建议 1px 深色描边，暗背景下可读性 |
| 状态色 | 角色本体**不使用**下表状态色，避免与状态光晕冲突 |

### 2.1 系统状态色（由渲染器叠加，宠物不自带）

| 状态 | 色值 | 用途 |
|---|---|---|
| `sleeping` | `#6B7280` | 队列点、边光 |
| `idle` | `#9CA3AF` | |
| `thinking` | `#A78BFA` | |
| `working` | `#3B82F6` | |
| `blocked` | `#EF4444` | 边光会呼吸闪烁 |
| `review` | `#22C55E` | |
| `failed` | `#F97316` | |

---

## 3. 状态与帧定义

### 3.1 必需状态（7 个，缺一不可加载）

| state key | 帧数 | 帧率 | 循环 | 描述 |
|---|---|---|---|---|
| `sleeping` | 4 | 4 fps | loop | 蜷缩，呼吸起伏，Zzz |
| `idle` | 6 | 4 fps | loop | 站立呼吸，第 5 帧眨眼 |
| `thinking` | 6 | 8 fps | loop | 挠头 / 头顶转圈 |
| `working` | 8 | 12 fps | loop | 通用忙碌（子表情缺失时的回退） |
| `blocked` | 4 | 6 fps | loop | 停下正视前方，轻微抖动 |
| `review` | 6 | 8 fps | **once → hold** | 举起成果 → 定格在最后一帧 |
| `failed` | 5 | 6 fps | once → hold | 倒下 / 冒烟，定格 |

### 3.2 可选子表情（缺失时回退到 `working`）

| state key | 帧数 | 帧率 | 描述 |
|---|---|---|---|
| `working.reading` | 6 | 10 fps | 翻书 / 看卷轴 |
| `working.typing` | 8 | 12 fps | 敲键盘 |
| `working.running` | 6 | 12 fps | 转扳手 / 跑步 |
| `working.searching` | 6 | 10 fps | 举望远镜，左右扫 |
| `working.delegating` | 6 | 8 fps | 分身 / 指挥小跟班 |
| `working.plugging` | 6 | 10 fps | 插电源线 |
| `working.compacting` | 6 | 8 fps | 打包箱子 |

### 3.3 可选交互动画

| state key | 帧数 | 帧率 | 触发 |
|---|---|---|---|
| `poke` | 5 | 12 fps | 用户点击宠物 |
| `drag` | 2 | 6 fps | 拖拽中 |
| `wake` | 6 | 10 fps | sleeping → idle 的转场 |

---

## 4. Sprite Sheet 打包

### 4.1 布局规则

**每个 state 一张横向单行 sheet**，帧从左到右。

```
working.typing@2x.png   →  宽 = 128 × 8 = 1024,  高 = 128
┌────┬────┬────┬────┬────┬────┬────┬────┐
│ f0 │ f1 │ f2 │ f3 │ f4 │ f5 │ f6 │ f7 │
└────┴────┴────┴────┴────┴────┴────┴────┘
```

- 帧之间**无间距、无 padding**（渲染器按 `frameW × i` 切片）
- 不做 trim / rotation / 图集合并——牺牲一点体积换取零工具链依赖，任何人用 Aseprite 导出即可

### 4.2 文件命名

```
<state-key>@<scale>.png
```

`state-key` 中的 `.` 替换为 `-`：

```
sprites/
├── idle@2x.png
├── thinking@2x.png
├── working@2x.png
├── working-typing@2x.png
├── working-reading@2x.png
├── blocked@2x.png
├── review@2x.png
├── failed@2x.png
├── sleeping@2x.png
└── poke@2x.png          (可选)
```

---

## 5. manifest.json

每只宠物一个 `manifest.json`，位于宠物目录根。

```jsonc
{
  "schema": 1,
  "id": "clyde",                    // 唯一，小写 kebab-case，作为目录名
  "name": "Clyde",                  // 显示名
  "author": "cc-pet",
  "version": "1.0.0",
  "license": "CC-BY-4.0",
  "description": "沉稳的橙色小生物，只有一双眼睛。",

  "canvas": { "w": 64, "h": 64, "baseline": 58 },
  "scales": [2, 3],                 // 提供了哪些倍率
  "palette": 12,                    // 实际色数，用于校验

  "anchor": { "x": 32, "y": 58 },   // 队列点/气泡的挂载锚点（逻辑坐标）
  "bubbleOffset": { "x": 34, "y": 8 }, // 气泡尾巴指向点

  "states": {
    "idle":      { "frames": 6, "fps": 4,  "loop": true  },
    "thinking":  { "frames": 6, "fps": 8,  "loop": true  },
    "working":   { "frames": 8, "fps": 12, "loop": true  },
    "blocked":   { "frames": 4, "fps": 6,  "loop": true  },
    "review":    { "frames": 6, "fps": 8,  "loop": false, "hold": "last" },
    "failed":    { "frames": 5, "fps": 6,  "loop": false, "hold": "last" },
    "sleeping":  { "frames": 4, "fps": 4,  "loop": true  },

    "working.typing":    { "frames": 8, "fps": 12, "loop": true },
    "working.reading":   { "frames": 6, "fps": 10, "loop": true },
    "working.running":   { "frames": 6, "fps": 12, "loop": true },
    "working.searching": { "frames": 6, "fps": 10, "loop": true },

    "poke": { "frames": 5, "fps": 12, "loop": false, "returnTo": "prev" }
  },

  "glow": {                         // 状态边光渲染方式
    "mode": "outline",              // "outline" | "halo" | "none"
    "opacity": 0.85
  }
}
```

### 5.1 字段约束

| 字段 | 必需 | 校验规则 |
|---|---|---|
| `schema` | ✅ | 必须为 `1` |
| `id` | ✅ | `^[a-z0-9-]{2,32}$`，与目录名一致 |
| `states` | ✅ | 必须包含全部 7 个必需状态 |
| `frames` | ✅ | 1–16；必须与 PNG 实际宽度整除结果一致 |
| `fps` | ✅ | 1–24。**> 24 会被夹到 24**（功耗约束） |
| `anchor.y` | ✅ | ≤ canvas.h，队列点在其下方 6px 绘制 |
| `palette` | — | 若填写，校验工具会比对实际色数并警告 |

### 5.2 校验

```bash
cc-pet validate ./pets/my-pet
```

检查项：manifest 合法性 · 必需状态齐全 · PNG 尺寸与 frames 一致 · 色数超限警告 · alpha 通道存在 · 安全区未越界。

---

## 6. 渲染器叠加层（宠物不需要画）

以下由渲染器统一绘制，**宠物美术不要自己画**，否则会重复：

| 层 | z | 说明 |
|---|---|---|
| 状态边光 | 宠物下方 | 按 `glow.mode` 从 alpha 生成描边或光晕，用状态色 |
| 队列点 | anchor 下方 6px | 每点 4px 直径，间距 3px，最多 6 个 + `+N` |
| 气泡 | bubbleOffset | 系统统一样式，圆角矩形 + 尾巴 |
| subagent 角标 | 右上角 | 有 subagent 运行时显示数字 |
| 耗时读数 | 悬停时 tooltip 内 | 不画在画布上 |

---

## 7. 制作流程建议（Aseprite）

1. 新建 64×64 画布，设置 12 色调色板
2. 每个状态一个 tag，按 3.1 的帧数画
3. `File → Export Sprite Sheet`：
   - Layout: **Horizontal strip**
   - Split by: **Tag**（每 tag 一个文件）
   - Filename: `{tag}@2x.png`，Scale **200%**，Nearest neighbor
   - 关闭 Trim、关闭 Padding、关闭 Merge duplicates
4. 写 `manifest.json`
5. `cc-pet validate` 通过后，`cc-pet preview ./my-pet` 逐态预览

---

## 8. 动画设计要点

**可读性 > 精细度。** 用户是余光扫一眼，不是盯着看。

| 状态 | 关键设计要求 |
|---|---|
| `idle` | 动作幅度必须**极小**（±1px 呼吸），否则余光里会误判成 working |
| `working` | 必须有**明确的重复节奏**，让人一眼看出"在动=在跑" |
| `blocked` | 必须**朝向用户**且动作停滞——"停下来看着你"是最强的求助信号 |
| `review` | 必须**定格**。持续动画会让人以为还在跑 |
| `failed` | 与 review 剪影差异要大，不能只靠颜色区分（色盲可达性） |
| `sleeping` | 几乎静止，4fps 足够 |

### 8.1 无障碍

- 七个状态的**剪影必须两两可区分**——不依赖颜色也能辨识

  这一条现在由 `cc-pet validate` **自动检查**：取每个必需状态的代表帧
  （`loop:false` 取最后一帧，因为那是定格后用户长时间看到的；循环态取第 0 帧），
  两两计算 alpha 掩码的 IoU（交并比）：

  | IoU | 判定 |
  |---|---|
  | ≥ 0.97 | **错误** —— 轮廓几乎相同，这两个状态不可读 |
  | ≥ 0.90 | 警告 —— 余光可能分不出 |

  加这条检查时立刻发现**参考实现 clyde 自己就不达标**：`idle` vs `working`
  IoU 0.979。肉眼看总览图会觉得"能区分"（working 多了两个小手臂），
  但量化之后才知道剪影变化根本不够。
  **靠人眼审图守不住这条规范，必须量化。**
- 提供 `reduceMotion` 模式：所有状态只取第 1 帧静态显示，仅保留边光颜色变化
- 边光在 `blocked` 下的闪烁频率 **< 3Hz**（光敏性癫痫安全阈值）

---

## 9. 版权

- 内置宠物：CC-BY-4.0
- 社区宠物：manifest 必须声明 `license`，仓库只收录允许再分发的协议
- **禁止收录**：真实人物形象、受版权保护的商业角色（Clippy、宝可梦等）——本地自用不管，官方仓库不收
