// transcript 通道：监听 Claude Code 写的会话 JSONL，反推出状态。
//
// 存在的理由：Claude Code Desktop / Cowork 不触发 ~/.claude/settings.json 的 hooks
// （anthropics/claude-code#63360、#40495），hook 通道在那里拿不到任何东西。
//
// 核心设计：**产出与 hook 完全相同的合成事件**（SessionStart / PreToolUse / Stop …），
// 这样 Arbiter 一行都不用改，两条通道共用同一套状态机和同一批测试。
//
// ⚠️ transcript 的目录布局和字段是未公开的内部实现，升级可能失效。
// 所有解析都容错：读不懂就跳过，绝不抛异常影响宠物本身。

import fs from 'node:fs';
import { transcriptRoots, findTranscripts, tailRecords, classify } from './discover.mjs';

/** transcript 里没有"权限弹窗"事件。tool_use 写进去后迟迟等不到 tool_result，多半是在等人点确认。 */
export const BLOCKED_AFTER_MS = 8000;

/**
 * 回合结束的**兜底**超时。首选是结构信号（见 consume 里的 'prompt' 分支）。
 *
 * 为什么设到 60 秒这么长：
 * 助手在调工具前常会先写一段开场白，transcript 里就是一条 assistant_text，
 * 之后隔几秒到几十秒才出现 tool_use。实测一个会话里 assistant_text 出现 75 次，
 * 其中只有 15 次是真回合结束，**另外 61 次都是开场白**。
 * 用短超时去猜，等于每写一次开场白宠物就闪一下"完成"。
 *
 * 同一份真实会话上的实测（基准 18 个真实回合）：
 *
 *   方案                      进入 review   "闪一下又变回忙"   状态切换总数
 *   1.5s 超时（旧）              74            59              196
 *   结构信号 + 12s 兜底          38            23              127
 *   结构信号 + 60s 兜底          15             3               80
 *   纯结构信号（无兜底）         14             2               78
 *
 * 60 秒兜底几乎等同于纯结构信号，同时保留了 Claude Code 改格式时的安全网。
 */
export const STOP_AFTER_MS = 60_000;

/** 文件轮询间隔。Claude Code 自己落盘要 ~2s，这里不该再叠加明显延迟。 */
export const POLL_MS = 150;

/** 文件这么久没动过就当会话结束 */
export const STALE_AFTER_MS = 30 * 60 * 1000;

/**
 * 不同工具的"正常耗时"差别巨大，用统一阈值会把慢命令误判成 blocked。
 * 这里给天然慢的工具放宽，给常见会弹权限的工具收紧。
 */
const SLOW_TOOLS = /^(WebFetch|WebSearch|Task|Agent|mcp__)/;
const SLOW_FACTOR = 4;

export function blockedThreshold(tool, base = BLOCKED_AFTER_MS) {
  return SLOW_TOOLS.test(tool || '') ? base * SLOW_FACTOR : base;
}

export class TranscriptWatcher {
  /**
   * @param {{
   *   onEvent: (event: string, payload: object) => void,
   *   now?: () => number,
   *   blockedAfterMs?: number,
   *   stopAfterMs?: number,
   *   rescanMs?: number,
   *   pollMs?: number,
   *   roots?: Array<{label:string,dir:string}>,
   * }} opts
   */
  constructor({
    onEvent,
    now = () => Date.now(),
    blockedAfterMs = BLOCKED_AFTER_MS,
    stopAfterMs = STOP_AFTER_MS,
    rescanMs = 5000,
    pollMs = POLL_MS,
    roots = null,
  }) {
    this.onEvent = onEvent;
    this.now = now;
    this.blockedAfterMs = blockedAfterMs;
    this.stopAfterMs = stopAfterMs;
    this.rescanMs = rescanMs;
    this.pollMs = pollMs;
    this.roots = roots;
    this.files = new Map();     // path -> FileState
    this.timers = [];
  }

  start() {
    this.scan();
    this.timers.push(setInterval(() => this.scan(), this.rescanMs));
    this.timers.push(setInterval(() => this.pump(), this.pollMs));
    for (const t of this.timers) t.unref?.();
  }

  stop() {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  /** 找出活跃的会话文件。新文件从**当前文件尾**开始读，不回放历史。 */
  scan() {
    const roots = this.roots ?? transcriptRoots();
    const now = this.now();
    for (const r of roots) {
      for (const t of findTranscripts(r.dir, { limit: 40 })) {
        if (now - t.mtime > STALE_AFTER_MS) continue;
        if (this.files.has(t.file)) continue;
        this.adopt(t.file, r.label);
      }
    }
  }

  adopt(file, source = 'transcript') {
    let size = 0;
    try { size = fs.statSync(file).size; } catch { return; }

    // 读尾部若干条，拿到 sessionId / cwd，但**不**把它们当作新事件发出去
    const recs = tailRecords(file, { keep: 20 }).map(classify).filter(Boolean);
    const meta = [...recs].reverse().find((c) => c.sessionId);
    if (!meta) return;

    const st = {
      file,
      source,
      offset: size,            // 从当前尾部开始，等价于 tail -f
      sessionId: meta.sessionId,
      cwd: meta.cwd || '',
      pending: null,           // { id, tool, at } —— 已发出但没等到结果的 tool_use
      blockedSent: false,
      lastActivity: this.now(),
      lastKind: null,
      stopSent: true,          // 采纳时不补发 Stop
      turnActive: true,        // 回合是否在进行中（决定 thinking 算不算新回合起点）
      turnEnd: false,          // 助手已说完话、正在等安静 —— 回合结束的候选态
      lastPromptText: [...recs].reverse().find((c) => c.kind === 'prompt')?.text ?? null,
      seen: new Set(),
    };
    this.files.set(file, st);
    this.emit(st, 'SessionStart', {});
  }

  /** 读所有被监听文件的增量，翻译成合成事件 */
  pump() {
    const now = this.now();
    for (const [file, st] of [...this.files]) {
      let size;
      try { size = fs.statSync(file).size; } catch { this.retire(st); continue; }

      if (size < st.offset) st.offset = 0;           // 文件被截断/重建
      if (size > st.offset) {
        const chunk = this.read(file, st.offset, size);
        st.offset = size;
        for (const line of chunk.split('\n')) {
          const s = line.trim();
          if (!s) continue;
          let rec;
          try { rec = JSON.parse(s); } catch { continue; }
          this.consume(st, rec);
        }
      }

      this.timers_check(st, now);

      if (now - st.lastActivity > STALE_AFTER_MS) this.retire(st);
    }
  }

  read(file, from, to) {
    let fd;
    try {
      fd = fs.openSync(file, 'r');
      const buf = Buffer.alloc(to - from);
      fs.readSync(fd, buf, 0, buf.length, from);
      return buf.toString('utf8');
    } catch {
      return '';
    } finally {
      if (fd !== undefined) try { fs.closeSync(fd); } catch {}
    }
  }

  consume(st, rec) {
    const c = classify(rec);
    if (!c) return;
    if (rec.uuid) {
      if (st.seen.has(rec.uuid)) return;
      st.seen.add(rec.uuid);
      if (st.seen.size > 2000) st.seen = new Set([...st.seen].slice(-500));
    }

    // ── 回合结束的精确信号（关键）──────────────────────
    // 助手写完最终回复后，Claude Code 会立刻补一条 last-prompt 检查点。
    // 实测：assistant_text 后面跟 last-prompt = 真回合结束（14 次，0 误报）；
    //       assistant_text 后面跟 tool_use    = 只是开场白（61 次）。
    // 所以在 turnEnd 状态下收到 prompt，就是回合结束的确认 —— 零延迟，
    // 不用等静默超时去猜（那个猜法 80% 是误报）。
    if (c.kind === 'prompt' && st.turnEnd && !st.pending) {
      st.lastActivity = this.now();
      st.stopSent = true;
      st.turnActive = false;
      st.turnEnd = false;
      this.emit(st, 'Stop', {});
      return;
    }

    // ── 噪音过滤 ────────────────────────────────────────
    // transcript 里混着大量不表达 agent 状态的记录：
    //   mode / attachment / queue-operation，以及文本没变的 last-prompt 检查点。
    //
    // 实测每个回合都以固定模式收尾：
    //   assistant_text → prompt → queue-operation → queue-operation
    // 如果让这些记录参与推导，它们会把 lastKind 从 assistant_text 覆盖掉，
    // 回合结束就**永远判定不出来**，宠物卡死在 working —— 这正是线上现象。
    //
    // 它们必须被完全跳过：不改 lastKind、不重置 stopSent、也不刷新 lastActivity
    // （刷新的话安静计时会被无限推后）。
    const isNoise =
      c.kind === 'other' ||
      c.kind === 'assistant_other' ||
      (c.kind === 'prompt' && (!c.text || c.text === st.lastPromptText));
    if (isNoise) return;

    // 子代理的动作不单独算一个会话，但要驱动主会话的 delegating 表现
    const sub = c.isSidechain;
    st.lastActivity = this.now();
    if (c.cwd && !st.cwd) st.cwd = c.cwd;

    // 任何新记录都意味着"还在动"，重新武装回合结束检测。
    // 不这么做的话：助手在同一回合里追加第二段文本时，Stop 就永远不会再触发。
    st.stopSent = false;

    switch (c.kind) {
      // type:'user' 且不是 tool_result —— 这是真·用户发言，最可靠的回合起点
      case 'user_message':
        st.lastPromptText = c.text ?? st.lastPromptText;
        st.turnActive = true;
        st.turnEnd = false;
        this.clearPending(st);
        this.emit(st, 'UserPromptSubmit', {});
        break;

      // type:'last-prompt' 是**中途反复写入的检查点标记**，不是"提交了新消息"。
      // 实测一个会话里出现 57 次，但只对应 5 条真实用户消息。
      // 只有文本变了才算新回合，否则宠物会在 working↔thinking 之间疯狂抽搐。
      case 'prompt':
        if (c.text && c.text !== st.lastPromptText) {
          st.lastPromptText = c.text;
          st.turnActive = true;
          st.turnEnd = false;
          this.clearPending(st);
          this.emit(st, 'UserPromptSubmit', {});
        }
        break;

      case 'thinking':
        // 工具循环中间的 thinking（tool_result → thinking → 下一个 tool_use）
        // 只是 agent 在决定下一步，**仍然算 working**；只有回合还没开始时
        // 的 thinking 才是真正的"在想"。
        // 不区分的话真实会话里会 working↔thinking 反复横跳
        // （实测 709 行的会话：不修 205 次切换，修完 60 次左右）。
        st.turnEnd = false;
        if (!st.turnActive) {
          st.turnActive = true;
          this.emit(st, 'UserPromptSubmit', {});
        }
        break;

      case 'tool_use':
        st.turnActive = true;
        st.turnEnd = false;
        if (sub) {
          this.emit(st, 'SubagentStart', { agent_type: c.tool });
        } else {
          st.pending = { id: c.id, tool: c.tool, at: this.now() };
          st.blockedSent = false;
          this.emit(st, 'PreToolUse', { tool_name: c.tool });
        }
        break;

      case 'tool_result':
        st.turnEnd = false;
        if (sub) {
          this.emit(st, 'SubagentStop', {});
        } else {
          const tool = st.pending?.tool;
          this.clearPending(st);
          this.emit(st, c.isError ? 'PostToolUseFailure' : 'PostToolUse', { tool_name: tool });
          // 之前误判成 blocked 的话，结果一到就要退回 working
          if (st.blockedSent) {
            st.blockedSent = false;
            this.emit(st, 'PreToolUse', { tool_name: tool });
          }
        }
        break;

      case 'assistant_text':
        // 助手说完了话。是不是真的回合结束，看接下来会不会安静，交给 timers_check。
        st.turnEnd = true;
        this.clearPending(st);
        break;
    }
    st.lastKind = c.kind;
  }

  /** 超时类判断：blocked 启发式 + 回合结束 */
  timers_check(st, now) {
    // 1) tool_use 迟迟等不到 tool_result → 多半在等人点确认
    if (st.pending && !st.blockedSent) {
      const limit = blockedThreshold(st.pending.tool, this.blockedAfterMs);
      if (now - st.pending.at >= limit) {
        st.blockedSent = true;
        this.emit(st, 'PermissionRequest', { tool_name: st.pending.tool });
      }
    }

    // 2) 助手说完话之后安静下来 → 回合结束。
    //    用显式的 turnEnd 标志而不是 lastKind：后者会被后续记录覆盖，
    //    而 transcript 里回合收尾后必定还跟着 last-prompt / queue-operation。
    if (!st.stopSent && !st.pending && st.turnEnd
        && now - st.lastActivity >= this.stopAfterMs) {
      st.stopSent = true;
      st.turnActive = false;                 // 回合结束，下一个 thinking 才算新回合
      st.turnEnd = false;
      this.emit(st, 'Stop', {});
    }
  }

  clearPending(st) {
    st.pending = null;
  }

  retire(st) {
    this.files.delete(st.file);
    this.emit(st, 'SessionEnd', {});
  }

  emit(st, event, extra) {
    this.onEvent(event, {
      session_id: st.sessionId,
      cwd: st.cwd,
      _source: 'transcript',
      ...extra,
    });
  }
}
