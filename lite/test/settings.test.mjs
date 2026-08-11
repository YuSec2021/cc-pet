import test from 'node:test';
import assert from 'node:assert/strict';
import { applyHooks, removeHooks, installedEvents, URL_PREFIX, DEFAULT_PORT } from '../src/settings.mjs';
import { M1_EVENTS, EVENT_MATCHER } from '../src/states.mjs';

const TOKEN = 'a'.repeat(32);

test('注入后所有 M1 事件都在，且每个事件只注册一个端口', () => {
  // 真机验证发现的问题：多注册的端口必然连接失败，而 Claude Code 会把
  //   SessionEnd hook [...:47633/...] failed: connect ECONNREFUSED
  // 打印到用户终端。10 个事件 × 2 个死端口 = 每个会话刷一屏红字。
  const s = applyHooks({}, TOKEN);
  assert.deepEqual(installedEvents(s).sort(), [...M1_EVENTS].sort());
  for (const ev of M1_EVENTS) {
    const urls = s.hooks[ev].flatMap((g) => g.hooks).map((h) => h.url);
    assert.equal(urls.length, 1, `${ev} 只能注册 1 个 URL，多的会在终端刷 ECONNREFUSED`);
    assert.ok(urls[0].includes(`:${DEFAULT_PORT}/`));
    assert.ok(urls[0].endsWith(`/${ev}`));
  }
});

test('可以指定端口，install 探测到哪个就写哪个', () => {
  const s = applyHooks({}, TOKEN, 47634);
  const urls = s.hooks.Stop.flatMap((g) => g.hooks).map((h) => h.url);
  assert.equal(urls.length, 1);
  assert.ok(urls[0].includes(':47634/'));
});

test('不支持 matcher 的事件不写 matcher 字段', () => {
  const s = applyHooks({}, TOKEN);
  for (const ev of ['UserPromptSubmit', 'Stop', 'StopFailure', 'SessionStart', 'SessionEnd'])
    for (const g of s.hooks[ev])
      assert.ok(!('matcher' in g), `${ev} 不应带 matcher（Claude Code 会静默忽略，但保持干净）`);
  assert.equal(s.hooks.PreToolUse[0].matcher, '*');
  assert.equal(s.hooks.Notification[0].matcher, EVENT_MATCHER.Notification);
});

test('幂等：重复 install 不会累积重复条目', () => {
  let s = applyHooks({}, TOKEN);
  const count = () => s.hooks.PreToolUse.flatMap((g) => g.hooks).length;
  assert.equal(count(), 1);
  s = applyHooks(s, TOKEN);
  s = applyHooks(s, TOKEN);
  assert.equal(count(), 1, '重复注入必须保持 1 个');
});

test('换 token 后旧条目被替换而不是并存', () => {
  let s = applyHooks({}, TOKEN);
  s = applyHooks(s, 'b'.repeat(32));
  const urls = s.hooks.Stop.flatMap((g) => g.hooks).map((h) => h.url);
  assert.equal(urls.length, 1);
  assert.ok(urls.every((u) => u.includes('bbbb')), '应只剩新 token');
});

test('绝不动用户已有的 hook 配置', () => {
  const userHook = { type: 'command', command: 'npx prettier --write $CLAUDE_FILE' };
  const before = {
    permissions: { allow: ['Bash(git *)'] },
    hooks: {
      PostToolUse: [{ matcher: 'Edit', hooks: [userHook] }],
      PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'echo hi' }] }],
    },
  };
  const after = applyHooks(before, TOKEN);

  assert.deepEqual(after.permissions, before.permissions, '非 hooks 字段必须原样保留');
  assert.ok(after.hooks.PostToolUse.some((g) => g.hooks.some((h) => h.command === userHook.command)),
    '用户的 PostToolUse hook 必须还在');
  // 我们复用了同 matcher 的组，用户的 command hook 应与我们的 http hook 并存
  const preGroup = after.hooks.PreToolUse.find((g) => g.matcher === '*');
  assert.ok(preGroup.hooks.some((h) => h.command === 'echo hi'));
  assert.equal(preGroup.hooks.filter((h) => h.type === 'http').length, 1);
});

test('uninstall 完整还原，用户配置分毫不动', () => {
  const before = {
    permissions: { allow: ['Bash(git *)'] },
    hooks: { PostToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: 'fmt' }] }] },
  };
  const after = removeHooks(applyHooks(before, TOKEN));
  assert.deepEqual(after, before, 'install → uninstall 必须是恒等变换');
});

test('uninstall 在全新配置上不留空壳', () => {
  const after = removeHooks(applyHooks({}, TOKEN));
  assert.deepEqual(after, {}, '不该留下空的 hooks 对象');
});

test('识别自己的条目只靠 URL 前缀，不依赖自定义字段', () => {
  const s = applyHooks({}, TOKEN);
  const all = Object.values(s.hooks).flatMap((gs) => gs.flatMap((g) => g.hooks));
  for (const h of all) {
    assert.ok(h.url.startsWith(URL_PREFIX));
    assert.deepEqual(Object.keys(h).sort(), ['timeout', 'type', 'url'],
      'hook handler 不应包含 Claude Code 不认识的字段');
  }
});

test('applyHooks 是纯函数，不修改入参', () => {
  const before = { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'x' }] }] } };
  const snapshot = structuredClone(before);
  applyHooks(before, TOKEN);
  assert.deepEqual(before, snapshot);
});
