import test from 'node:test';
import assert from 'node:assert/strict';
import { Arbiter } from '../src/arbiter.mjs';
import { MIN_DWELL_MS, subForTool } from '../src/states.mjs';

/** 可控时钟：让最小驻留 / 超时逻辑可测 */
function clock(start = 1_000_000) {
  let t = start;
  const now = () => t;
  now.advance = (ms) => { t += ms; };
  return now;
}

function mk() {
  const now = clock();
  const a = new Arbiter(now);
  // 让状态切换不被最小驻留卡住的辅助
  const settle = () => { now.advance(MIN_DWELL_MS); a.tick(); };
  return { a, now, settle };
}

test('SessionStart → idle，SessionEnd 后回到 sleeping', () => {
  const { a, settle } = mk();
  assert.equal(a.snapshot().state, 'sleeping');
  a.ingest('SessionStart', { session_id: 's1', cwd: '/home/me/proj' });
  settle();
  assert.equal(a.snapshot().state, 'idle');
  assert.equal(a.snapshot().winner.name, 'proj');
  a.ingest('SessionEnd', { session_id: 's1' });
  settle();
  assert.equal(a.snapshot().state, 'sleeping');
});

test('完整回合：thinking → working → review', () => {
  const { a, settle } = mk();
  a.ingest('SessionStart', { session_id: 's1' }); settle();
  a.ingest('UserPromptSubmit', { session_id: 's1' }); settle();
  assert.equal(a.snapshot().state, 'thinking');
  a.ingest('PreToolUse', { session_id: 's1', tool_name: 'Edit' }); settle();
  assert.equal(a.snapshot().state, 'working');
  assert.equal(a.snapshot().sub, 'typing');
  a.ingest('Stop', { session_id: 's1', last_assistant_message: '搞定' }); settle();
  assert.equal(a.snapshot().state, 'review');
  assert.equal(a.snapshot().winner.message, '搞定');
});

test('blocked 抢占：即使不满足最小驻留也立即生效', () => {
  const { a, settle } = mk();
  a.ingest('SessionStart', { session_id: 's1' }); settle();
  a.ingest('PreToolUse', { session_id: 's1', tool_name: 'Bash' }); settle();
  assert.equal(a.snapshot().state, 'working');
  // 不推进时钟 —— 普通状态此时切不动
  a.ingest('UserPromptSubmit', { session_id: 's1' });
  assert.equal(a.snapshot().state, 'working', '未满足最小驻留，不该切走');
  // blocked 例外
  a.ingest('PermissionRequest', { session_id: 's1', tool_name: 'Bash' });
  assert.equal(a.snapshot().state, 'blocked', 'blocked 必须立即抢占');
});

test('多会话仲裁：blocked 压过 working，working 压过 idle', () => {
  const { a, settle } = mk();
  a.ingest('SessionStart', { session_id: 'a', cwd: '/x/alpha' });
  a.ingest('SessionStart', { session_id: 'b', cwd: '/x/beta' });
  a.ingest('SessionStart', { session_id: 'c', cwd: '/x/gamma' });
  settle();
  assert.equal(a.snapshot().state, 'idle');

  a.ingest('PreToolUse', { session_id: 'b', tool_name: 'Bash' }); settle();
  assert.equal(a.snapshot().state, 'working');
  assert.equal(a.snapshot().winner.name, 'beta');

  a.ingest('PermissionRequest', { session_id: 'c', tool_name: 'Write' });
  assert.equal(a.snapshot().state, 'blocked');
  assert.equal(a.snapshot().winner.name, 'gamma', '必须指向真正需要人的那个会话');

  assert.equal(a.snapshot().sessions.length, 3);
  assert.equal(a.snapshot().sessions[0].name, 'gamma', '队列按优先级排序');
});

test('失败阈值：连续 3 次才进 failed，中途成功一次即清零', () => {
  const { a, settle } = mk();
  a.ingest('SessionStart', { session_id: 's1' });
  a.ingest('PreToolUse', { session_id: 's1', tool_name: 'Bash' }); settle();

  a.ingest('PostToolUseFailure', { session_id: 's1', tool_name: 'Bash' }); settle();
  a.ingest('PostToolUseFailure', { session_id: 's1', tool_name: 'Bash' }); settle();
  assert.equal(a.snapshot().state, 'working', '2 次失败不该报警');

  a.ingest('PostToolUse', { session_id: 's1', tool_name: 'Bash' });
  a.ingest('PostToolUseFailure', { session_id: 's1', tool_name: 'Bash' }); settle();
  a.ingest('PostToolUseFailure', { session_id: 's1', tool_name: 'Bash' }); settle();
  assert.equal(a.snapshot().state, 'working', '成功一次后计数应清零');

  a.ingest('PostToolUseFailure', { session_id: 's1', tool_name: 'Bash' }); settle();
  assert.equal(a.snapshot().state, 'failed');
});

test('最小驻留：400ms 内的抖动被吸收', () => {
  const { a, now } = mk();
  a.ingest('SessionStart', { session_id: 's1' });
  now.advance(MIN_DWELL_MS); a.tick();
  assert.equal(a.snapshot().state, 'idle');

  a.ingest('UserPromptSubmit', { session_id: 's1' });
  assert.equal(a.snapshot().state, 'idle', '刚切过来，不该立刻再切');
  now.advance(MIN_DWELL_MS - 1); a.tick();
  assert.equal(a.snapshot().state, 'idle');
  now.advance(1); a.tick();
  assert.equal(a.snapshot().state, 'thinking');
});

test('未知事件静默忽略，不改变状态', () => {
  const { a, settle } = mk();
  a.ingest('SessionStart', { session_id: 's1' }); settle();
  const r = a.ingest('SomeFutureEventName', { session_id: 's1' });
  assert.equal(r.ignored, true);
  assert.equal(a.snapshot().state, 'idle');
});

test('子代理计数不会变成负数', () => {
  const { a } = mk();
  a.ingest('SessionStart', { session_id: 's1' });
  a.ingest('SubagentStop', { session_id: 's1' });
  assert.equal(a.snapshot().sessions[0].subagents, 0);
  a.ingest('SubagentStart', { session_id: 's1' });
  a.ingest('SubagentStart', { session_id: 's1' });
  assert.equal(a.snapshot().sessions[0].subagents, 2);
});

test('隐私：默认不泄露 tool_input', () => {
  const now = clock();
  const a = new Arbiter(now);
  a.ingest('SessionStart', { session_id: 's1' });
  a.ingest('PermissionRequest', { session_id: 's1', tool_name: 'Bash', tool_input: { command: 'cat ~/.ssh/id_rsa' } });
  const msg = a.snapshot().winner.message;
  assert.ok(!msg.includes('id_rsa'), `默认不该出现命令内容，实际: ${msg}`);

  const b = new Arbiter(clock(), { showToolDetail: true });
  b.ingest('SessionStart', { session_id: 's1' });
  b.ingest('PermissionRequest', { session_id: 's1', tool_name: 'Bash', tool_input: { command: 'npm test' } });
  assert.ok(b.snapshot().winner.message.includes('npm test'), '开启 --detail 后应显示');
});

test('会话空闲超时后被回收', () => {
  const { a, now } = mk();
  a.ingest('SessionStart', { session_id: 's1' });
  now.advance(31 * 60 * 1000);
  a.tick();
  assert.equal(a.snapshot().sessions.length, 0);
  assert.equal(a.snapshot().state, 'sleeping');
});

test('Notification 分流：agent_completed → review，其余 → blocked', () => {
  const { a, settle } = mk();
  a.ingest('SessionStart', { session_id: 's1' }); settle();
  a.ingest('Notification', { session_id: 's1', notification_type: 'agent_completed' }); settle();
  assert.equal(a.snapshot().state, 'review');
  a.ingest('Notification', { session_id: 's1', notification_type: 'agent_needs_input' }); settle();
  assert.equal(a.snapshot().state, 'blocked');
});

test('tool_name → 子表情映射覆盖设计表', () => {
  assert.equal(subForTool('Read'), 'reading');
  assert.equal(subForTool('Grep'), 'reading');
  assert.equal(subForTool('Write'), 'typing');
  assert.equal(subForTool('NotebookEdit'), 'typing');
  assert.equal(subForTool('Bash'), 'running');
  assert.equal(subForTool('WebSearch'), 'searching');
  assert.equal(subForTool('Task'), 'delegating');
  assert.equal(subForTool('mcp__memory__search'), 'plugging');
  assert.equal(subForTool('SomethingElse'), '');
});

test('状态图无死角：任意状态都能被 SessionEnd 拉回 sleeping', () => {
  for (const seq of [
    ['UserPromptSubmit'], ['PreToolUse'], ['PermissionRequest'],
    ['Stop'], ['StopFailure'],
  ]) {
    const { a, settle } = mk();
    a.ingest('SessionStart', { session_id: 's1' });
    for (const e of seq) a.ingest(e, { session_id: 's1', tool_name: 'Bash' });
    settle();
    a.ingest('SessionEnd', { session_id: 's1' });
    settle();
    assert.equal(a.snapshot().state, 'sleeping', `序列 ${seq} 后应能回到 sleeping`);
  }
});

// ── review 衰减：修"任务结束了但宠物一直举着包裹"───────────
import { REVIEW_LINGER_MS, IDLE_TO_SLEEP_MS } from '../src/states.mjs';

test('review 停留一段时间后自动回落到 idle', () => {
  const { a, now, settle } = mk();
  a.ingest('SessionStart', { session_id: 's1', cwd: '/x/proj' });
  a.ingest('Stop', { session_id: 's1' });
  settle();
  assert.equal(a.snapshot().state, 'review');

  // settle() 已经消耗了 MIN_DWELL_MS，衰减是从会话进入 review 那一刻开始算的
  now.advance(REVIEW_LINGER_MS - MIN_DWELL_MS - 1); a.tick();
  assert.equal(a.snapshot().state, 'review', '还没到时间不能提前消失');

  now.advance(2); a.tick();
  assert.equal(a.snapshot().state, 'idle', 'review 是瞬时提示，该回落到 idle 而不是卡住');
  assert.equal(a.snapshot().sessions.length, 1, '会话还在，只是不再高亮');
});

test('idle 挂太久才进 sleeping', () => {
  const { a, now, settle } = mk();
  a.ingest('SessionStart', { session_id: 's1' });
  settle();
  assert.equal(a.snapshot().state, 'idle');

  now.advance(IDLE_TO_SLEEP_MS - MIN_DWELL_MS - 1); a.tick();
  assert.equal(a.snapshot().state, 'idle');

  now.advance(2); a.tick();
  assert.equal(a.snapshot().state, 'sleeping');
});

test('工作中的会话永不因超时被回收', () => {
  // 一个跑十分钟的构建期间 transcript 没有任何写入。
  // 按时间回收会让宠物在 agent 还在干活时睡过去。
  for (const st of ['working', 'thinking', 'blocked', 'failed']) {
    const { a, now, settle } = mk();
    a.ingest('SessionStart', { session_id: 's1' });
    const ev = { working: 'PreToolUse', thinking: 'UserPromptSubmit',
                 blocked: 'PermissionRequest', failed: 'StopFailure' }[st];
    a.ingest(ev, { session_id: 's1', tool_name: 'Bash' });
    settle();
    assert.equal(a.snapshot().state, st);

    now.advance(IDLE_TO_SLEEP_MS * 2); a.tick();
    assert.equal(a.snapshot().state, st, `${st} 的会话不该因闲置超时被回收`);
  }
});

test('review → idle 后，新回合仍能正常进入 working', () => {
  const { a, now, settle } = mk();
  a.ingest('SessionStart', { session_id: 's1' });
  a.ingest('Stop', { session_id: 's1' });
  settle();
  now.advance(REVIEW_LINGER_MS + 1); a.tick();
  assert.equal(a.snapshot().state, 'idle');

  a.ingest('UserPromptSubmit', { session_id: 's1' }); settle();
  assert.equal(a.snapshot().state, 'thinking');
  a.ingest('PreToolUse', { session_id: 's1', tool_name: 'Edit' }); settle();
  assert.equal(a.snapshot().state, 'working');
});

test('acknowledge：点一下宠物，review 立刻消掉', () => {
  const { a, settle } = mk();
  a.ingest('SessionStart', { session_id: 's1' });
  a.ingest('Stop', { session_id: 's1' });
  settle();
  assert.equal(a.snapshot().state, 'review');

  assert.equal(a.acknowledge(), true);
  settle();
  assert.equal(a.snapshot().state, 'idle', '不该还要等 45 秒');
});

test('acknowledge：failed 也能点掉', () => {
  const { a, settle } = mk();
  a.ingest('SessionStart', { session_id: 's1' });
  a.ingest('StopFailure', { session_id: 's1' });
  settle();
  assert.equal(a.snapshot().state, 'failed');
  assert.equal(a.acknowledge(), true);
  settle();
  assert.equal(a.snapshot().state, 'idle');
});

test('acknowledge：working / blocked 点不掉（那不是"已读"能解决的）', () => {
  const { a, settle } = mk();
  a.ingest('SessionStart', { session_id: 's1' });
  a.ingest('PermissionRequest', { session_id: 's1', tool_name: 'Bash' });
  settle();
  assert.equal(a.acknowledge(), false, 'blocked 要真的去点确认，不能靠已读消掉');
  assert.equal(a.snapshot().state, 'blocked');
});

test('多会话：一个 review 衰减后，另一个 working 正常接管', () => {
  const { a, now, settle } = mk();
  a.ingest('SessionStart', { session_id: 'a', cwd: '/x/alpha' });
  a.ingest('SessionStart', { session_id: 'b', cwd: '/x/beta' });
  a.ingest('Stop', { session_id: 'a' });
  settle();
  assert.equal(a.snapshot().state, 'review');
  assert.equal(a.snapshot().winner.name, 'alpha');

  a.ingest('PreToolUse', { session_id: 'b', tool_name: 'Bash' });
  now.advance(REVIEW_LINGER_MS + 1); a.tick();
  const s = a.snapshot();
  assert.equal(s.state, 'working', 'alpha 的 review 衰减后应让位给还在干活的 beta');
  assert.equal(s.winner.name, 'beta');
});
