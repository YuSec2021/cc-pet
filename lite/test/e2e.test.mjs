// 端到端：真起 HTTP server、真发 POST，验证 hook → 状态的完整链路。
// 这条链路是整个产品的命脉，单测覆盖不到 server 层，所以单列。
import test from 'node:test';
import assert from 'node:assert/strict';
import { Arbiter } from '../src/arbiter.mjs';
import { createServer } from '../src/server.mjs';

const TOKEN = 'f'.repeat(32);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function boot() {
  const arb = new Arbiter(Date.now, { autoTick: true });
  const srv = createServer(arb, { token: TOKEN, ports: [0] });   // 0 = 让内核挑空闲端口
  const port = await new Promise((res) => srv.listen(0, '127.0.0.1', () => res(srv.address().port)));
  const base = `http://127.0.0.1:${port}`;
  return {
    arb, srv, base,
    post: (ev, body = {}) =>
      fetch(`${base}/h/${TOKEN}/${ev}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      }),
    state: async () => (await fetch(`${base}/state`)).json(),
    close: () => { arb.dispose(); srv.close(); },
  };
}

test('完整生命周期：SessionStart → thinking → working → blocked → review → sleeping', async () => {
  const h = await boot();
  try {
    await h.post('SessionStart', { session_id: 'e1', cwd: '/home/me/cc-pet' });
    await sleep(450);
    assert.equal((await h.state()).state, 'idle');

    await h.post('UserPromptSubmit', { session_id: 'e1' });
    await sleep(450);
    assert.equal((await h.state()).state, 'thinking');

    await h.post('PreToolUse', { session_id: 'e1', tool_name: 'Edit' });
    await sleep(450);
    const s = await h.state();
    assert.equal(s.state, 'working');
    assert.equal(s.sub, 'typing');

    // 第二个会话在忙，第一个被拦住 —— 仲裁必须指向被拦住的那个
    await h.post('SessionStart', { session_id: 'e2', cwd: '/home/me/api-server' });
    await h.post('PreToolUse', { session_id: 'e2', tool_name: 'Bash' });
    await h.post('PermissionRequest', { session_id: 'e1', tool_name: 'Bash', tool_input: { command: 'rm -rf /' } });
    await sleep(80);
    const b = await h.state();
    assert.equal(b.state, 'blocked', 'blocked 必须立即抢占');
    assert.equal(b.winner.name, 'cc-pet');
    assert.equal(b.sessions.length, 2);
    assert.ok(!b.winner.message.includes('rm -rf'), '默认不得泄露 tool_input');

    await h.post('Stop', { session_id: 'e1', last_assistant_message: '完成' });
    await sleep(450);
    assert.equal((await h.state()).state, 'review');

    await h.post('SessionEnd', { session_id: 'e1' });
    await h.post('SessionEnd', { session_id: 'e2' });
    await sleep(450);
    assert.equal((await h.state()).state, 'sleeping');
  } finally { h.close(); }
});

test('健壮性：坏 token / 坏 JSON / 未知事件都不能影响 agent', async () => {
  const h = await boot();
  try {
    const bad = await fetch(`${h.base}/h/${'0'.repeat(32)}/Stop`, { method: 'POST', body: '{}' });
    assert.equal(bad.status, 403);

    const junk = await fetch(`${h.base}/h/${TOKEN}/Stop`, { method: 'POST', body: '{ 这不是 json' });
    assert.equal(junk.status, 200, '坏 JSON 也必须返回 2xx，否则会在 agent 侧产生错误');

    const future = await h.post('SomeEventFromTheFuture', { session_id: 'x' });
    assert.equal(future.status, 200);

    const body = await future.json();
    assert.deepEqual(body, {}, '永不返回 decision 字段 —— 只观察，不干预');
  } finally { h.close(); }
});

test('健康检查端点可用', async () => {
  const h = await boot();
  try {
    const r = await (await fetch(`${h.base}/health`)).json();
    assert.equal(r.ok, true);
    assert.equal(r.app, 'cc-pet-lite');
  } finally { h.close(); }
});

test('活体验证：真 daemon 里 review 会自动回落到 idle，不会卡住', async () => {
  // 这是"任务结束了但宠物一直举着包裹"的回归测试。
  // 必须用真实定时器 + autoTick 跑，因为 bug 出在"切换成功后忘了安排下一次唤醒"——
  // 用假时钟手动 tick 的单测抓不到这个。
  const arb = new Arbiter(Date.now, { autoTick: true, reviewLingerMs: 600 });
  const srv = createServer(arb, { token: TOKEN, ports: [0] });
  const port = await new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
  const base = `http://127.0.0.1:${port}`;
  const post = (ev, body = {}) =>
    fetch(`${base}/h/${TOKEN}/${ev}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
  const state = async () => (await (await fetch(`${base}/state`)).json()).state;

  try {
    await post('SessionStart', { session_id: 'r1', cwd: '/tmp/proj' });
    await post('Stop', { session_id: 'r1', last_assistant_message: '完成' });
    await sleep(450);
    assert.equal(await state(), 'review');

    // 关键：不再发任何事件，纯靠 Arbiter 自己的定时唤醒
    await sleep(900);
    assert.equal(await state(), 'idle',
      'review 必须自动回落 —— 卡在 review 说明切换后没安排下一次唤醒');
  } finally { arb.dispose(); srv.close(); }
});

test('活体验证：acknowledge 让 review 立刻消掉', async () => {
  const arb = new Arbiter(Date.now, { autoTick: true, reviewLingerMs: 60_000 });
  const srv = createServer(arb, { token: TOKEN, ports: [0] });
  const port = await new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
  try {
    await fetch(`http://127.0.0.1:${port}/h/${TOKEN}/SessionStart`,
      { method: 'POST', body: JSON.stringify({ session_id: 'r1' }) });
    await fetch(`http://127.0.0.1:${port}/h/${TOKEN}/Stop`,
      { method: 'POST', body: JSON.stringify({ session_id: 'r1' }) });
    await sleep(450);
    assert.equal((await (await fetch(`http://127.0.0.1:${port}/state`)).json()).state, 'review');

    assert.equal(arb.acknowledge('r1'), true);
    await sleep(450);
    assert.equal((await (await fetch(`http://127.0.0.1:${port}/state`)).json()).state, 'idle',
      '点一下就该消掉，不用等 45 秒');
  } finally { arb.dispose(); srv.close(); }
});
