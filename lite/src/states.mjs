// 状态定义的单一事实来源。Rust 侧 crates/cc-petd/src/arbiter.rs 必须与本文件保持一致。
// 对应 DESIGN.md §2。

export const STATES = {
  sleeping: { pri: 0,   color: '#6B7280' },
  idle:     { pri: 20,  color: '#9CA3AF' },
  thinking: { pri: 40,  color: '#A78BFA' },
  working:  { pri: 50,  color: '#3B82F6' },
  review:   { pri: 80,  color: '#22C55E' },
  failed:   { pri: 90,  color: '#F97316' },
  blocked:  { pri: 100, color: '#EF4444' },
};

export const STATE_KEYS = Object.keys(STATES);

/** DESIGN.md §2.2：tool_name → working 子表情 */
export function subForTool(tool = '') {
  if (/^(Read|Glob|Grep|NotebookRead)$/.test(tool)) return 'reading';
  if (/^(Edit|Write|NotebookEdit|MultiEdit)$/.test(tool)) return 'typing';
  if (/^Bash(Output)?$/.test(tool)) return 'running';
  if (/^(WebSearch|WebFetch)$/.test(tool)) return 'searching';
  if (/^(Task|Agent)$/.test(tool)) return 'delegating';
  if (/^(ToolSearch|Skill)$/.test(tool)) return 'searching';
  if (/^Task(Create|Update|List|Get|Stop)$/.test(tool)) return 'typing';
  if (/^mcp__/.test(tool)) return 'plugging';
  return '';
}

/** DESIGN.md §4.3：最小驻留时间，防止宠物抽搐 */
export const MIN_DWELL_MS = 400;

/** 连续失败多少次才进 failed */
export const FAIL_THRESHOLD = 3;

/**
 * review 停留多久后自动回落到 idle。
 *
 * review 的语义是"刚完成，去看看 diff"，是个**瞬时提示**而不是长期状态。
 * 没有这个衰减的话，一个回合结束后宠物会一直举着包裹，直到会话超时才突然睡着——
 * 看起来就像卡死了。回落到 idle（呼吸动画）才是"活着、等你说话"的正确表达。
 */
export const REVIEW_LINGER_MS = 45 * 1000;

/**
 * idle 状态持续多久后进入 sleeping。
 * 只对 idle 生效：working / thinking / blocked / failed 的会话**永不因超时被回收**，
 * 否则一个跑了十分钟的构建命令会让宠物在 agent 还在干活时睡过去。
 */
export const IDLE_TO_SLEEP_MS = 5 * 60 * 1000;

/** 兜底：任何会话这么久没有任何事件都强制回收（防止状态泄漏） */
export const SESSION_IDLE_TIMEOUT_MS = 30 * 60 * 1000;

/** M1 订阅的 hook 事件。注意：设计文档 M1 只列了 5 个核心事件，
 *  这里额外加入 PermissionRequest / Notification / PostToolUse(Failure) / StopFailure，
 *  否则 blocked 和 failed 两个状态在 M1 不可达，而 blocked 恰恰是本产品的核心价值。 */
export const M1_EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'PermissionRequest',
  'Notification',
  'Stop',
  'StopFailure',
  'SessionEnd',
];

/** 各事件的 matcher（Claude Code 中部分事件不支持 matcher，必须省略） */
export const EVENT_MATCHER = {
  PreToolUse: '*',
  PostToolUse: '*',
  PostToolUseFailure: '*',
  PermissionRequest: '*',
  Notification: 'permission_prompt|idle_prompt|agent_needs_input|elicitation_dialog|agent_completed',
  // SessionStart / UserPromptSubmit / Stop / StopFailure / SessionEnd 不写 matcher
};
