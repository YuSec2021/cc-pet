# 状态来源：为什么有两条通道

## 结论先行

| 你在用 | hook 通道 | transcript 通道 | 宠物能动吗 |
|---|---|---|---|
| Claude Code **CLI**（终端里的 `claude`） | ✅ 有效 | ✅ 有效（会被 hook 通道接管） | ✅ 完整，含精确的 blocked |
| Claude Code **Desktop** / **Cowork** | ❌ **不触发** | ✅ 有效 | ✅ 能动，blocked 靠推断 |

如果你部署了 .app 却发现宠物一直不动，**几乎可以肯定是因为你在用 Desktop**。
这不是配置问题，也不是 CC-Pet 的 bug。

---

## 根因

Claude Code Desktop 把 claude-code 跑在 **stream-json 服务模式**，而不是交互式 CLI 模式，
hook 生命周期整个不走。`~/.claude/settings.json` 里配的 `UserPromptSubmit`、`Stop`、
`PreToolUse` 等等，在 Desktop 里一个都不会触发。

官方 issue（截至 2026 年 7 月仍开着）：

- [anthropics/claude-code#63360](https://github.com/anthropics/claude-code/issues/63360) —
  Cowork 不 fire `~/.claude/settings.json` 里的 hooks；`/hooks` 命令在 Cowork 里也不存在
- [anthropics/claude-code#40495](https://github.com/anthropics/claude-code/issues/40495) —
  Cowork sandbox 是 Linux/aarch64，与宿主 macOS 平台不匹配，settings 解析整体失效

CC-Pet 最初的设计完全押在 hook 通道上，所以在 Desktop 上必然拿不到任何状态。

---

## 第二条通道：transcript

Claude Code 会把**完整会话**以 JSONL 落盘，Desktop 也不例外。这条通道就是去 tail 那些文件。

### 文件在哪

| 来源 | 路径 |
|---|---|
| CLI | `~/.claude/projects/<编码过的cwd>/<session-id>.jsonl` |
| Desktop / Cowork | `$TMPDIR/claude-hostloop-*/<hash>/projects/<编码过的cwd>/<session-id>.jsonl` |

自己确认一下：

```bash
node lite/bin/cc-pet.mjs probe          # 列出所有能用的状态源
node lite/bin/cc-pet.mjs probe --watch  # 实时看事件流
```

### 能读出什么

| JSONL 记录 | 合成事件 | 宠物状态 |
|---|---|---|
| `type:"user"`，非 tool_result | `UserPromptSubmit` | thinking |
| `type:"assistant"` + `content[].type=="tool_use"` | `PreToolUse`（带 `name`） | working + 子表情 |
| `type:"user"` + `tool_result` | `PostToolUse` / `PostToolUseFailure` | working / failed |
| 同上但 `isSidechain:true` | `SubagentStart` / `SubagentStop` | 子代理角标 |
| 助手文本 → `last-prompt` 检查点 | `Stop` | review |
| `tool_use` 后 8s 没等到结果 | `PermissionRequest` | **blocked（推断）** |

关键设计：**transcript 通道产出与 hook 完全相同的事件名**，直接喂给同一个 Arbiter。
状态机、优先级仲裁、去抖逻辑一行都没改，两条通道共用同一批测试。

### 回合结束靠结构信号，不靠超时

助手在调工具前常先写一段开场白，transcript 里就是一条 `assistant_text`。
**实测一个会话里 `assistant_text` 出现 75 次，只有 15 次是真回合结束，另外 61 次都是开场白。**
所以"助手说完话 + 静默 N 秒 = 回合结束"这个猜法在真实数据上 80% 是误报——
宠物每写一次开场白就闪一下"完成"。

真正可靠的是 Claude Code 在助手写完最终回复后立刻补的那条 `last-prompt` 检查点：

| `assistant_text` 后面跟什么 | 次数 | 含义 |
|---|---|---|
| `tool_use` | 61 | 开场白，回合还没完 |
| `last-prompt` | 14 | **真回合结束**（0 误报） |

所以规则是：**处于"刚写完 assistant_text"状态时收到 `last-prompt` → 立即发 Stop**。
零延迟，不用等。静默超时降级为兜底，设到 60 秒——只有 Claude Code 哪天不再写
检查点时才会用到。

同一份真实会话上的对比（基准 18 个真实回合）：

| 方案 | 进入 review | "闪一下又变回忙" | 状态切换总数 |
|---|---|---|---|
| 1.5s 静默超时（旧） | 77 | 62 | 202 |
| 结构信号 + 12s 兜底 | 40 | 25 | 131 |
| **结构信号 + 60s 兜底** | **15** | **3** | **80** |
| 纯结构信号（无兜底） | 14 | 2 | 78 |

### blocked 只能靠推断

transcript 里**没有**"权限弹窗"这种记录。唯一能用的信号是：
tool_use 写进去了，但迟迟等不到对应的 tool_result。

阈值默认 8 秒，且按工具区分——`WebFetch`/`WebSearch`/`Task`/`mcp__*` 这些天然慢的
放宽到 32 秒，否则一个慢网络请求就会被当成"在等你确认"。

误判会自我纠正：结果一到就立刻退回 working。

### 两条通道怎么融合

同一个会话如果两边都有数据，**以 hook 为准**——hook 有明确的 `PermissionRequest`，
transcript 只能猜。一旦某会话收到过真 hook 事件，该会话后续的 transcript 事件全部丢弃。

所以在 CLI 上你拿到的是精确状态，在 Desktop 上拿到的是推断状态，两者不会互相打架。
UI 上 `session.source` 字段会标出来是哪一种。

---

## 这条通道的风险

**transcript 的目录布局和字段都是未公开的内部实现。** Claude Code 任何一次升级都可能改动。

已经做的防护：

- 所有解析容错——读不懂的行直接跳过，绝不抛异常影响宠物本身
- 未知记录类型静默忽略
- 目录探测有多个候选路径，找不到就降级
- Node 侧 16 个测试盯着推导逻辑，其中一条用**真实的 709 行会话**做回放

真实会话回放的意义在于：光靠构造的测试数据发现不了真问题。实际跑下来抓到三个：

1. `last-prompt` 记录**不是**"用户提交了新消息"，而是中途反复写入的检查点。
   一个会话里出现 57 次，但只对应 5 条真实用户消息。照字面理解会让宠物
   在 working↔thinking 之间疯狂横跳。改成按文本去重才对。
2. 工具循环中间的 `thinking` 块只是 agent 在决定下一步，**仍然算 working**。
   当成"新回合开始"同样会造成横跳。
3. **回合结束永远判定不出来，宠物卡死在 working。**
   真实会话里每个回合的收尾是固定模式：

   ```
   assistant_text → last-prompt(文本没变) → queue-operation → queue-operation
   ```

   原来的 Stop 判定要求"最后一条记录是 assistant_text"，但安静下来的那一刻，
   `lastKind` 早被后面的检查点和 `queue-operation` 覆盖掉了，条件**永不成立**。
   一个会话里有 `mode` 54 条、`attachment` 60 条、`queue-operation` 16 条这类
   与状态无关的记录，随时可能插在中间。

   修法两步：
   - 噪音记录（`mode`/`attachment`/`queue-operation`/文本没变的 `last-prompt`）
     **完全跳过**——不改 `lastKind`、不重置 `stopSent`、也不刷新安静计时
   - 回合结束改用显式的 `turnEnd` 标志，不再依赖"最后一条是什么"这种脆弱判断

前两个修完，709 行会话的状态切换从 205 降到 84，thinking 从 164 条降到 22 条。
第三个修完，`review` 才第一次出现（7 次，对应 7 个完成的回合）——在那之前
整个回放里一次都没进过 review。

---

## 关掉 transcript 通道

只想用 hook、不想读那些内部文件：

```bash
node lite/bin/cc-pet.mjs daemon --no-transcript
```

桌面版目前没有开关，要关的话改 `src-tauri/src/main.rs` 里第 4 段的 spawn。
