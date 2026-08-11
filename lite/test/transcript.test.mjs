// transcript 通道测试：写真实格式的 JSONL 到临时文件，验证能否反推出正确的状态。
// 这条通道依赖未公开的内部格式，测试就是这里唯一的护栏。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TranscriptWatcher, blockedThreshold, BLOCKED_AFTER_MS } from '../src/transcript.mjs';
import { classify } from '../src/discover.mjs';
import { Arbiter } from '../src/arbiter.mjs';
import { MIN_DWELL_MS } from '../src/states.mjs';

const SID = 'sess-abc123';
const CWD = '/Users/me/code/my-proj';

// ── 构造真实格式的记录（字段名照抄实际 transcript）
let uuidN = 0;
const uuid = () => `u${++uuidN}`;
const ts = () => new Date().toISOString();

const rUserPrompt = () => ({ type: 'last-prompt', lastPrompt: '帮我改个 bug', leafUuid: uuid(), sessionId: SID });
const rThinking = () => ({
  type: 'assistant', uuid: uuid(), sessionId: SID, cwd: CWD, timestamp: ts(), isSidechain: false,
  message: { role: 'assistant', content: [{ type: 'thinking', thinking: '...' }] },
});
const rToolUse = (name, id) => ({
  type: 'assistant', uuid: uuid(), sessionId: SID, cwd: CWD, timestamp: ts(), isSidechain: false,
  message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input: { command: 'ls' } }] },
});
const rToolResult = (id, isError = false) => ({
  type: 'user', uuid: uuid(), sessionId: SID, cwd: CWD, timestamp: ts(), isSidechain: false,
  toolUseResult: [], message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: isError }] },
});
const rText = () => ({
  type: 'assistant', uuid: uuid(), sessionId: SID, cwd: CWD, timestamp: ts(), isSidechain: false,
  message: { role: 'assistant', content: [{ type: 'text', text: '改好了。' }] },
});
const rSubToolUse = (name, id) => ({ ...rToolUse(name, id), isSidechain: true });

/** 临时会话文件 + 可控时钟的 watcher */
function harness({ blockedAfterMs = 1000, stopAfterMs = 300 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccpet-t-'));
  const file = path.join(dir, `${SID}.jsonl`);
  // 采纳时要能从尾部读到 sessionId，所以先写一条种子记录
  fs.writeFileSync(file, JSON.stringify(rThinking()) + '\n');

  let t = 1_000_000;
  const now = () => t;
  const events = [];

  const w = new TranscriptWatcher({
    onEvent: (event, payload) => events.push({ event, ...payload }),
    now,
    blockedAfterMs,
    stopAfterMs,
    roots: [{ label: 'test', dir }],
  });
  w.scan();                       // 手动采纳，不起定时器

  return {
    dir, file, events, w,
    advance: (ms) => { t += ms; },
    append: (...recs) => { for (const r of recs) fs.appendFileSync(file, JSON.stringify(r) + '\n'); },
    pump: () => w.pump(),
    names: () => events.map((e) => e.event),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

test('采纳会话时发出 SessionStart，并带上 sessionId / cwd', () => {
  const h = harness();
  try {
    assert.deepEqual(h.names(), ['SessionStart']);
    assert.equal(h.events[0].session_id, SID);
    assert.equal(h.events[0].cwd, CWD);
    assert.equal(h.events[0]._source, 'transcript');
  } finally { h.cleanup(); }
});

test('采纳时不回放历史 —— 已有内容不会被当成新事件', () => {
  const h = harness();
  try {
    // 种子记录已在文件里，pump 不该产出任何新事件
    h.pump();
    assert.deepEqual(h.names(), ['SessionStart'], '历史内容不得回放，否则宠物一启动就乱跳');
  } finally { h.cleanup(); }
});

test('完整回合：prompt → tool_use → tool_result → text 安静 → Stop', () => {
  const h = harness();
  try {
    h.append(rUserPrompt());
    h.pump();
    assert.ok(h.names().includes('UserPromptSubmit'));

    h.append(rToolUse('Edit', 't1'));
    h.pump();
    const pre = h.events.find((e) => e.event === 'PreToolUse');
    assert.ok(pre, '应发出 PreToolUse');
    assert.equal(pre.tool_name, 'Edit', '工具名要带上，否则子表情出不来');

    h.append(rToolResult('t1'));
    h.pump();
    assert.ok(h.names().includes('PostToolUse'));

    h.append(rText());
    h.pump();
    assert.ok(!h.names().includes('Stop'), '刚说完话不能立刻判定回合结束');

    h.advance(400);
    h.pump();
    assert.ok(h.names().includes('Stop'), '安静下来之后才判定回合结束');
  } finally { h.cleanup(); }
});

test('Stop 只发一次，不会反复刷', () => {
  const h = harness();
  try {
    h.append(rText());
    h.pump();
    h.advance(400); h.pump();
    h.advance(400); h.pump();
    h.advance(400); h.pump();
    assert.equal(h.names().filter((n) => n === 'Stop').length, 1);
  } finally { h.cleanup(); }
});

test('blocked 启发式：tool_use 迟迟等不到结果 → PermissionRequest', () => {
  const h = harness({ blockedAfterMs: 1000 });
  try {
    h.append(rToolUse('Bash', 't1'));
    h.pump();
    assert.ok(!h.names().includes('PermissionRequest'));

    h.advance(999); h.pump();
    assert.ok(!h.names().includes('PermissionRequest'), '没到阈值不能报 blocked');

    h.advance(2); h.pump();
    const p = h.events.find((e) => e.event === 'PermissionRequest');
    assert.ok(p, '超过阈值应判定为在等人确认');
    assert.equal(p.tool_name, 'Bash');
  } finally { h.cleanup(); }
});

test('blocked 误判后，结果一到就退回 working', () => {
  const h = harness({ blockedAfterMs: 500 });
  try {
    h.append(rToolUse('Bash', 't1'));
    h.pump();
    h.advance(600); h.pump();
    assert.ok(h.names().includes('PermissionRequest'));

    h.append(rToolResult('t1'));
    h.pump();
    const after = h.names().slice(h.names().indexOf('PermissionRequest'));
    assert.ok(after.includes('PostToolUse'));
    assert.ok(after.includes('PreToolUse'), '误判的 blocked 必须能自己纠正回 working');
  } finally { h.cleanup(); }
});

test('慢工具放宽阈值，避免把 WebFetch 当成在等人', () => {
  assert.equal(blockedThreshold('Bash'), BLOCKED_AFTER_MS);
  assert.equal(blockedThreshold('Edit'), BLOCKED_AFTER_MS);
  assert.ok(blockedThreshold('WebFetch') > BLOCKED_AFTER_MS);
  assert.ok(blockedThreshold('Task') > BLOCKED_AFTER_MS);
  assert.ok(blockedThreshold('mcp__x__y') > BLOCKED_AFTER_MS);
});

test('工具失败走 PostToolUseFailure', () => {
  const h = harness();
  try {
    h.append(rToolUse('Bash', 't1'), rToolResult('t1', true));
    h.pump();
    assert.ok(h.names().includes('PostToolUseFailure'));
    assert.ok(!h.names().includes('PostToolUse'));
  } finally { h.cleanup(); }
});

test('子代理的 tool_use 映射成 SubagentStart/Stop，不污染主会话状态', () => {
  const h = harness();
  try {
    h.append(rSubToolUse('Read', 's1'));
    h.pump();
    assert.ok(h.names().includes('SubagentStart'));
    assert.ok(!h.names().includes('PreToolUse'), '子代理的工具调用不该直接改主会话的子表情');
  } finally { h.cleanup(); }
});

test('坏行 / 半行不会让整条通道崩掉', () => {
  const h = harness();
  try {
    fs.appendFileSync(h.file, '{ 这不是 json\n');
    fs.appendFileSync(h.file, '{"type":"assist\n');            // 被截断的半行
    h.append(rToolUse('Edit', 't1'));
    h.pump();
    assert.ok(h.names().includes('PreToolUse'), '坏行之后的好行仍要被处理');
  } finally { h.cleanup(); }
});

test('同一条记录不会因重复读被处理两次', () => {
  const h = harness();
  try {
    h.append(rToolUse('Edit', 't1'));
    h.pump();
    h.w.files.get(h.file).offset = 0;   // 模拟文件被重读
    h.pump();
    assert.equal(h.names().filter((n) => n === 'PreToolUse').length, 1);
  } finally { h.cleanup(); }
});

test('未知格式的记录被安全忽略', () => {
  assert.equal(classify(null), null);
  assert.equal(classify('字符串'), null);
  const c = classify({ type: 'some-future-type', sessionId: 'x' });
  assert.equal(c.kind, 'other');
});

// ── 与 Arbiter 打通 ────────────────────────────────────
test('端到端：transcript 事件能驱动出正确的宠物状态', () => {
  const h = harness({ blockedAfterMs: 500, stopAfterMs: 300 });
  let t = 2_000_000;
  const now = () => t;
  const arb = new Arbiter(now);
  const settle = () => { t += MIN_DWELL_MS; arb.tick(); };

  // 把 watcher 的事件直接喂给 Arbiter
  const drain = () => { for (const e of h.events.splice(0)) arb.ingest(e.event, e); };

  try {
    drain(); settle();
    assert.equal(arb.snapshot().state, 'idle');
    assert.equal(arb.snapshot().winner.name, 'my-proj', 'cwd 要能解析出项目名');
    assert.equal(arb.snapshot().winner.source, 'transcript', '来源要标出来');

    h.append(rToolUse('Edit', 't1')); h.pump(); drain(); settle();
    let s = arb.snapshot();
    assert.equal(s.state, 'working');
    assert.equal(s.sub, 'typing');

    h.advance(600); h.pump(); drain();
    assert.equal(arb.snapshot().state, 'blocked', '超时后应变成 blocked');

    h.append(rToolResult('t1')); h.pump(); drain(); settle();
    assert.equal(arb.snapshot().state, 'working', '结果到了要退回 working');

    h.append(rText()); h.pump(); h.advance(400); h.pump(); drain(); settle();
    assert.equal(arb.snapshot().state, 'review');
  } finally { h.cleanup(); }
});

// ── 双通道融合 ────────────────────────────────────────
test('融合：同一会话收到过真 hook 后，transcript 事件被丢弃', () => {
  const arb = new Arbiter();
  arb.ingest('SessionStart', { session_id: 's1', cwd: '/a/proj' });
  arb.ingest('PreToolUse', { session_id: 's1', tool_name: 'Bash' });

  const r = arb.ingest('Stop', { session_id: 's1', _source: 'transcript' });
  assert.equal(r.ignored, true, 'hook 已覆盖该会话，transcript 不得插手');
  assert.equal(arb.snapshot().sessions[0].state, 'working', '状态不该被 transcript 改掉');
});

test('融合：hook 没覆盖的会话，transcript 正常驱动', () => {
  const arb = new Arbiter();
  arb.ingest('SessionStart', { session_id: 'hooked' });
  const r = arb.ingest('SessionStart', { session_id: 'desktop', cwd: '/b/other', _source: 'transcript' });
  assert.ok(!r.ignored);
  const ids = arb.snapshot().sessions.map((s) => s.id).sort();
  assert.deepEqual(ids, ['desktop', 'hooked'], '两条通道的会话应能并存');
});

test('融合：transcript 先到，hook 后到，该会话切换为 hook 主导', () => {
  const arb = new Arbiter();
  arb.ingest('SessionStart', { session_id: 's1', cwd: '/a/proj', _source: 'transcript' });
  assert.equal(arb.snapshot().sessions[0].source, 'transcript');

  arb.ingest('PreToolUse', { session_id: 's1', tool_name: 'Bash' });   // 真 hook
  assert.equal(arb.snapshot().sessions[0].source, 'hook');

  const r = arb.ingest('Stop', { session_id: 's1', _source: 'transcript' });
  assert.equal(r.ignored, true, '切换后 transcript 就该闭嘴');
});

// ── 回归：真实世界的回合收尾模式 ────────────────────────
// 线上现象：任务结束了但宠物卡在 working，永远进不了 review。
// 根因：真实 transcript 里每个回合都以固定模式收尾 ——
//   assistant_text → last-prompt(文本没变) → queue-operation → queue-operation
// 这些尾巴会把 lastKind 从 assistant_text 覆盖掉，Stop 判定永不成立。
const rNoise = (type) => ({ type, sessionId: SID, uuid: uuid() });
const rLastPromptSame = (text) => ({ type: 'last-prompt', lastPrompt: text, leafUuid: uuid(), sessionId: SID });

test('回归：assistant_text 之后跟着 last-prompt + queue-operation，仍能判定回合结束', () => {
  const h = harness({ stopAfterMs: 300 });
  try {
    h.append(rUserPrompt());
    h.pump();
    h.append(rToolUse('Edit', 't1'), rToolResult('t1'));
    h.pump();

    // 真实收尾序列
    h.append(rText());
    h.append(rLastPromptSame('帮我改个 bug'));      // 文本与当前回合相同 = 检查点，不是新消息
    h.append(rNoise('queue-operation'));
    h.append(rNoise('queue-operation'));
    h.pump();

    h.advance(400);
    h.pump();
    assert.ok(h.names().includes('Stop'),
      `真实收尾模式下必须能判定回合结束，否则宠物卡死在 working。实际事件: ${h.names().join(' → ')}`);
  } finally { h.cleanup(); }
});

test('回归：mode / attachment 记录不打断回合结束判定', () => {
  const h = harness({ stopAfterMs: 300 });
  try {
    h.append(rUserPrompt(), rToolUse('Bash', 't1'), rToolResult('t1'));
    h.pump();
    h.append(rText(), rNoise('mode'), rNoise('attachment'), rNoise('attachment'));
    h.pump();
    h.advance(400); h.pump();
    assert.ok(h.names().includes('Stop'));
  } finally { h.cleanup(); }
});

test('回归：噪音记录不刷新安静计时，否则 Stop 会被无限推后', () => {
  const h = harness({ stopAfterMs: 300 });
  try {
    h.append(rText());
    h.pump();
    h.advance(200);
    h.append(rNoise('queue-operation'));       // 中途插一条噪音
    h.pump();
    h.advance(150);                            // 累计 350ms > 300ms 阈值
    h.pump();
    assert.ok(h.names().includes('Stop'), '噪音不该把安静计时重置');
  } finally { h.cleanup(); }
});

test('回归：Stop 之后来的噪音不会触发第二次 Stop', () => {
  const h = harness({ stopAfterMs: 300 });
  try {
    h.append(rText());
    h.pump(); h.advance(400); h.pump();
    assert.equal(h.names().filter((n) => n === 'Stop').length, 1);

    h.append(rNoise('queue-operation'), rLastPromptSame(null));
    h.pump(); h.advance(400); h.pump();
    assert.equal(h.names().filter((n) => n === 'Stop').length, 1, 'Stop 不能被噪音重复触发');
  } finally { h.cleanup(); }
});

test('回归：文本变了的 last-prompt 仍然算新回合', () => {
  const h = harness({ stopAfterMs: 300 });
  try {
    h.append(rText());
    h.pump(); h.advance(400); h.pump();
    const before = h.names().length;
    h.append(rLastPromptSame('一个全新的问题'));
    h.pump();
    assert.ok(h.names().slice(before).includes('UserPromptSubmit'), '换了文本必须当作新回合');
  } finally { h.cleanup(); }
});

// ── 回合结束：结构信号优先于超时猜测 ────────────────────
// 背景：assistant_text 在真实会话里 75 次只有 15 次是真结束，
// 另外 61 次是"开场白 → 调工具"。靠静默超时猜 = 80% 误报，
// 宠物每写一次开场白就闪一下"完成"。
const rCheckpoint = (text = '帮我改个 bug') =>
  ({ type: 'last-prompt', lastPrompt: text, leafUuid: uuid(), sessionId: SID });

test('结构信号：assistant_text 后跟 last-prompt → 立即 Stop，不等超时', () => {
  const h = harness({ stopAfterMs: 60_000 });     // 超时设得很长，证明不是它触发的
  try {
    h.append(rUserPrompt(), rToolUse('Edit', 't1'), rToolResult('t1'));
    h.pump();
    h.append(rText());
    h.pump();
    assert.ok(!h.names().includes('Stop'));

    h.append(rCheckpoint());                       // 回合结束检查点
    h.pump();
    assert.ok(h.names().includes('Stop'), '收到检查点应立即判定结束，不该等 60 秒');
  } finally { h.cleanup(); }
});

test('开场白不算结束：assistant_text 后跟 tool_use，短时间内绝不发 Stop', () => {
  const h = harness({ stopAfterMs: 60_000 });
  try {
    h.append(rUserPrompt());
    h.pump();
    h.append(rText());                             // 开场白
    h.pump();

    // 模拟真实场景：开场白之后隔 8 秒才调工具，期间持续轮询
    for (let i = 0; i < 40; i++) { h.advance(200); h.pump(); }
    assert.ok(!h.names().includes('Stop'),
      '开场白后 8 秒内不能误判成回合结束 —— 这正是宠物闪"完成"的根因');

    h.append(rToolUse('Bash', 't1'));
    h.pump();
    assert.ok(!h.names().includes('Stop'));
  } finally { h.cleanup(); }
});

test('兜底超时仍然有效：没有检查点时，静默足够久也能判定结束', () => {
  const h = harness({ stopAfterMs: 2000 });
  try {
    h.append(rUserPrompt(), rText());
    h.pump();
    h.advance(2100); h.pump();
    assert.ok(h.names().includes('Stop'), '结构信号缺失时兜底必须生效');
  } finally { h.cleanup(); }
});

test('工具还没返回时，检查点不触发 Stop', () => {
  const h = harness({ stopAfterMs: 60_000 });
  try {
    h.append(rUserPrompt(), rText());
    h.pump();
    h.append(rToolUse('Bash', 't1'));              // 工具挂起中
    h.pump();
    h.append(rCheckpoint());
    h.pump();
    assert.ok(!h.names().includes('Stop'), '有工具挂起就不是回合结束');
  } finally { h.cleanup(); }
});

test('结构信号只发一次 Stop，后续检查点不重复触发', () => {
  const h = harness({ stopAfterMs: 60_000 });
  try {
    h.append(rUserPrompt(), rText(), rCheckpoint());
    h.pump();
    assert.equal(h.names().filter((n) => n === 'Stop').length, 1);
    h.append(rCheckpoint(), rCheckpoint());
    h.pump();
    assert.equal(h.names().filter((n) => n === 'Stop').length, 1);
  } finally { h.cleanup(); }
});

test('新回合的 last-prompt（文本变了）走 UserPromptSubmit 而不是 Stop', () => {
  const h = harness({ stopAfterMs: 60_000 });
  try {
    h.append(rUserPrompt(), rText(), rCheckpoint());
    h.pump();
    const before = h.names().length;
    h.append(rCheckpoint('一个全新的问题'));
    h.pump();
    const after = h.names().slice(before);
    assert.ok(after.includes('UserPromptSubmit'), '换了文本应开新回合');
    assert.ok(!after.includes('Stop'));
  } finally { h.cleanup(); }
});
