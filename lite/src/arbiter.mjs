// SessionStore + StateArbiter：把 N 个会话的 hook 事件聚合成一个展示态。
// 纯函数式内核，不碰 IO —— 所以可以完整单测（这正是 lite 版存在的意义）。
// 对应 DESIGN.md §2.3 / §3.1 / §4.3。

import {
  STATES, MIN_DWELL_MS, FAIL_THRESHOLD, SESSION_IDLE_TIMEOUT_MS,
  REVIEW_LINGER_MS, IDLE_TO_SLEEP_MS, subForTool,
} from './states.mjs';

export class Arbiter {
  /**
   * @param {() => number} now 可注入时钟，方便测试
   * @param {{showToolDetail?: boolean, autoTick?: boolean}} opts
   *   showToolDetail 默认 false —— DESIGN.md §3.5 要求丢弃 tool_input。
   *   开启后 blocked 气泡会显示被拦截的命令片段（仅内存，永不落盘）。
   *
   *   autoTick 默认 false。生产环境必须开启：被最小驻留挡下的状态切换需要
   *   在驻留期满时重新评估，否则宠物会静默卡死在旧状态。开启后 Arbiter 自己
   *   按需下一次定时（不是轮询），空闲时零唤醒。测试用固定时钟手动 tick()。
   */
  constructor(now = () => Date.now(), opts = {}) {
    this.now = now;
    this.showToolDetail = opts.showToolDetail === true;
    this.autoTick = opts.autoTick === true;
    // 可覆盖，方便测试和 --review-linger 调参
    this.reviewLingerMs = opts.reviewLingerMs ?? REVIEW_LINGER_MS;
    this.sessions = new Map();          // session_id -> Session
    this.displayed = { state: 'sleeping', sub: '', since: this.now(), sessionId: null };
    this.listeners = new Set();
    this.lastEventAt = 0;
    this.pending = null;                // 待重评估的定时器
    this.hookSessions = new Set();      // 收到过真 hook 事件的会话，transcript 不再插手
  }

  dispose() { if (this.pending) { clearTimeout(this.pending); this.pending = null; } }

  #reschedule(ms) {
    if (!this.autoTick) return;
    if (this.pending) clearTimeout(this.pending);
    this.pending = setTimeout(() => { this.pending = null; this.tick(); }, Math.max(1, ms));
    this.pending.unref?.();             // 不阻止进程退出
  }

  onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  #emit() { for (const fn of this.listeners) fn(this.snapshot()); }

  #session(id, cwd) {
    let s = this.sessions.get(id);
    if (!s) {
      s = {
        id,
        name: cwd ? basename(cwd) : id.slice(0, 8),
        cwd: cwd || '',
        state: 'idle',
        sub: '',
        tool: '',
        source: 'hook',                 // 'hook' | 'transcript'，UI 用来提示精度差异
        failures: 0,
        subagents: 0,
        blockedReason: '',
        lastMessage: '',
        since: this.now(),
        touched: this.now(),
      };
      this.sessions.set(id, s);
    }
    if (cwd && !s.cwd) { s.cwd = cwd; s.name = basename(cwd); }
    s.touched = this.now();
    return s;
  }

  #set(s, state, sub = '') {
    if (s.state === state && s.sub === sub) return;
    s.state = state;
    s.sub = sub;
    s.since = this.now();
  }

  /**
   * 消费一个事件。
   *
   * 两条来源：
   *   - hook（payload._source 未设）：Claude Code CLI 的真实 hook，精确
   *   - transcript（payload._source === 'transcript'）：从会话 JSONL 反推，覆盖 Desktop
   *
   * 同一个会话如果两边都有数据，**以 hook 为准**：hook 有明确的 PermissionRequest，
   * transcript 只能靠超时猜。一旦某会话收到过真 hook 事件，
   * 后续该会话的 transcript 事件全部丢弃，避免两条通道互相打架。
   *
   * @param {string} event hook_event_name
   * @param {object} payload 事件体
   */
  ingest(event, payload = {}) {
    const id = payload.session_id || 'unknown';
    const fromTranscript = payload._source === 'transcript';

    if (fromTranscript && this.hookSessions.has(id)) {
      return { ok: true, ignored: true, reason: 'hook 通道已覆盖该会话' };
    }
    if (!fromTranscript) this.hookSessions.add(id);

    this.lastEventAt = this.now();
    const s = this.#session(id, payload.cwd);
    s.source = fromTranscript ? 'transcript' : 'hook';

    switch (event) {
      case 'SessionStart':
        s.failures = 0; s.subagents = 0; s.blockedReason = '';
        this.#set(s, 'idle');
        break;

      case 'UserPromptSubmit':
        s.blockedReason = '';
        this.#set(s, 'thinking');
        break;

      case 'PreToolUse': {
        s.tool = payload.tool_name || '';
        s.blockedReason = '';
        this.#set(s, 'working', subForTool(s.tool));
        break;
      }

      case 'PostToolUse':
        s.failures = 0;                       // 任一次成功即清零（§4.3）
        break;

      case 'PostToolUseFailure':
        s.failures += 1;
        if (s.failures >= FAIL_THRESHOLD) {
          s.lastMessage = `${payload.tool_name || '工具'} 连续失败 ${s.failures} 次`;
          this.#set(s, 'failed');
        }
        break;

      case 'PermissionRequest':
        s.blockedReason = 'permission';
        s.lastMessage = describeTool(payload, this.showToolDetail);
        this.#set(s, 'blocked');
        break;

      case 'Elicitation':
        s.blockedReason = 'mcp_input';
        s.lastMessage = 'MCP 需要输入';
        this.#set(s, 'blocked');
        break;

      case 'Notification': {
        const kind = payload.notification_type || payload.matcher || '';
        if (kind === 'agent_completed') {
          this.#set(s, 'review');
        } else {
          s.blockedReason = kind || 'notification';
          s.lastMessage = payload.message || kind || '需要你的输入';
          this.#set(s, 'blocked');
        }
        break;
      }

      case 'SubagentStart': s.subagents += 1; break;
      case 'SubagentStop':  s.subagents = Math.max(0, s.subagents - 1); break;

      case 'Stop':
        s.failures = 0;
        s.blockedReason = '';
        s.lastMessage = summarizeTurn(payload);
        this.#set(s, 'review');
        break;

      case 'StopFailure':
        s.lastMessage = 'API 错误，回合中断';
        this.#set(s, 'failed');
        break;

      case 'SessionEnd':
        this.sessions.delete(id);
        break;

      default:
        return { ok: true, ignored: true };   // 未知事件静默忽略（§9 风险对策）
    }

    this.tick();
    return { ok: true };
  }

  /** 重新评估展示态。由 ingest 触发，或由 #reschedule 在驻留期满 / 状态衰减时触发。 */
  tick() {
    const t = this.now();

    // ── 状态衰减 ────────────────────────────────────────
    // review 是"刚完成，去看看"的瞬时提示，停一会儿就该回落到 idle，
    // 否则宠物一直举着包裹，看起来像卡死了。
    for (const s of this.sessions.values()) {
      if (s.state === 'review' && t - s.since >= this.reviewLingerMs) {
        s.state = 'idle';
        s.sub = '';
        s.since = t;
      }
    }

    // ── 会话回收 ────────────────────────────────────────
    for (const [id, s] of this.sessions) {
      // 只有 idle 的会话才因"闲太久"被回收。working / thinking / blocked / failed
      // 一律豁免：一个跑十分钟的构建期间 transcript 没有任何写入，
      // 按时间回收会让宠物在 agent 还在干活时睡过去。
      const idleTooLong = s.state === 'idle' && t - s.since >= IDLE_TO_SLEEP_MS;
      const hardExpired = t - s.touched > SESSION_IDLE_TIMEOUT_MS;
      if (idleTooLong || hardExpired) this.sessions.delete(id);
    }

    // 下一次需要醒来的时刻：取所有衰减/回收截止时间里最早的一个。
    // 不安排的话这些定时变化永远不会发生（Arbiter 是事件驱动的）。
    let earliest = Infinity;
    for (const s of this.sessions.values()) {
      if (s.state === 'review') earliest = Math.min(earliest, this.reviewLingerMs - (t - s.since));
      if (s.state === 'idle') earliest = Math.min(earliest, IDLE_TO_SLEEP_MS - (t - s.since));
      earliest = Math.min(earliest, SESSION_IDLE_TIMEOUT_MS - (t - s.touched));
    }

    const winner = this.winner();
    const target = winner ? { state: winner.state, sub: winner.sub } : { state: 'sleeping', sub: '' };

    if (target.state === this.displayed.state && target.sub === this.displayed.sub) {
      if (winner && this.displayed.sessionId !== winner.id) {
        this.displayed.sessionId = winner.id;
        this.#emit();
      }
      if (earliest !== Infinity) this.#reschedule(earliest);
      return;
    }

    // blocked 立即抢占；其余需满足最小驻留（§4.3）
    const remaining = MIN_DWELL_MS - (t - this.displayed.since);
    if (target.state !== 'blocked' && remaining > 0) {
      // 取"驻留期满"和"最近一个衰减截止"里更早的那个
      this.#reschedule(Math.min(remaining, earliest));
      return;
    }

    this.displayed = {
      state: target.state,
      sub: target.sub,
      since: t,
      sessionId: winner ? winner.id : null,
    };
    this.#emit();

    // 切换成功后同样要安排下一次唤醒，否则 review 永远等不到衰减 ——
    // 少了这一句，宠物就会停在 review 上不动（正是线上现象）。
    if (earliest !== Infinity) this.#reschedule(earliest);
  }

  /**
   * 用户已读。点击宠物时调用：把 review / failed 立刻降回 idle，
   * 不用等 REVIEW_LINGER 到期。
   * @param {string|null} sessionId 不传则对当前主宠指向的会话生效
   */
  acknowledge(sessionId = null) {
    const id = sessionId ?? this.displayed.sessionId;
    const s = id ? this.sessions.get(id) : null;
    if (!s || (s.state !== 'review' && s.state !== 'failed')) return false;
    s.state = 'idle';
    s.sub = '';
    s.message = '';
    s.since = this.now();
    this.tick();
    return true;
  }

  /** 优先级最高的会话（§2.3）；同优先级取更早进入该状态的 */
  winner() {
    let best = null;
    for (const s of this.sessions.values()) {
      if (!best) { best = s; continue; }
      const a = STATES[s.state].pri, b = STATES[best.state].pri;
      if (a > b || (a === b && s.since < best.since)) best = s;
    }
    return best;
  }

  snapshot() {
    const w = this.winner();
    return {
      state: this.displayed.state,
      sub: this.displayed.sub,
      color: STATES[this.displayed.state].color,
      elapsedMs: this.now() - this.displayed.since,
      winner: w ? publicSession(w, this.now()) : null,
      sessions: [...this.sessions.values()]
        .sort((a, b) => STATES[b.state].pri - STATES[a.state].pri)
        .map((s) => publicSession(s, this.now())),
    };
  }
}

function publicSession(s, now) {
  return {
    id: s.id, name: s.name, cwd: s.cwd, source: s.source,
    state: s.state, sub: s.sub, tool: s.tool,
    subagents: s.subagents, failures: s.failures,
    blockedReason: s.blockedReason,
    message: s.lastMessage,
    color: STATES[s.state].color,
    elapsedMs: now - s.since,
  };
}

function basename(p) {
  const parts = String(p).replace(/[/\\]+$/, '').split(/[/\\]/);
  return parts[parts.length - 1] || p;
}

function describeTool(p, withDetail) {
  const t = p.tool_name || '工具';
  if (!withDetail) return `${t} 需要确认`;
  const i = p.tool_input || {};
  const detail = i.command || i.file_path || i.path || i.url || '';
  return detail ? `${t}(${String(detail).slice(0, 48)})` : `${t} 需要确认`;
}

function summarizeTurn(p) {
  const m = p.last_assistant_message;
  if (typeof m === 'string' && m.trim()) return m.trim().replace(/\s+/g, ' ').slice(0, 60);
  return '完成';
}
