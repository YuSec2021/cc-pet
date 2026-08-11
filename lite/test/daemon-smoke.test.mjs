// daemon 启动冒烟测试。
//
// 补的是一个真实漏过的洞：之前所有测试都直接构造 Arbiter / Server / Watcher，
// 从来没有真正跑过 `cc-pet daemon` 这条命令，结果 bin 里一个 TDZ 错误
// （TranscriptWatcher.start() 同步回调 draw，而 draw 声明在它下面）
// 一路溜到了用户机器上。
//
// 这个测试真的 spawn 一个子进程，验证：启动不崩、端口通、事件能进能出。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BIN = path.join(ROOT, 'lite', 'bin', 'cc-pet.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 起一个隔离 HOME 的 daemon 子进程 */
async function startDaemon(extraArgs = []) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ccpet-home-'));
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });

  const child = spawn(process.execPath, [BIN, 'daemon', ...extraArgs], {
    env: { ...process.env, HOME: home, USERPROFILE: home },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '', stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });

  let exited = null;
  child.on('exit', (code) => { exited = code; });

  // 等它把端口起来
  let port = null;
  for (let i = 0; i < 60 && exited === null; i++) {
    await sleep(100);
    for (const p of [47632, 47633, 47634]) {
      try {
        const r = await fetch(`http://127.0.0.1:${p}/health`, { signal: AbortSignal.timeout(200) });
        if (r.ok) { port = p; break; }
      } catch { /* 还没起来 */ }
    }
    if (port) break;
  }

  return {
    child, port, home,
    get exited() { return exited; },
    get stderr() { return stderr; },
    get stdout() { return stdout; },
    token: () => fs.readFileSync(path.join(home, '.claude', 'cc-pet', 'token'), 'utf8').trim(),
    stop: () => {
      try { child.kill('SIGKILL'); } catch {}
      try { fs.rmSync(home, { recursive: true, force: true }); } catch {}
    },
  };
}

test('daemon 能启动并保持存活，不抛未捕获异常', async () => {
  const d = await startDaemon();
  try {
    assert.equal(d.exited, null,
      `daemon 启动即退出（code=${d.exited}）\n--- stderr ---\n${d.stderr}`);
    assert.ok(!/ReferenceError|TypeError|SyntaxError|Cannot access/.test(d.stderr),
      `stderr 里出现了异常:\n${d.stderr}`);
    assert.ok(d.port, `没能在任何候选端口上起来\n--- stderr ---\n${d.stderr}`);
  } finally { d.stop(); }
});

test('daemon 起来后 hook 事件能进能出', async () => {
  const d = await startDaemon(['--no-transcript']);
  try {
    assert.ok(d.port, d.stderr);
    const token = d.token();
    const post = (ev, body) =>
      fetch(`http://127.0.0.1:${d.port}/h/${token}/${ev}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });

    await post('SessionStart', { session_id: 'smoke1', cwd: '/tmp/smoke-proj' });
    await sleep(600);
    const s = await (await fetch(`http://127.0.0.1:${d.port}/state`)).json();
    assert.equal(s.state, 'idle');
    assert.equal(s.winner.name, 'smoke-proj');

    assert.equal(d.exited, null, `处理事件后进程死了:\n${d.stderr}`);
  } finally { d.stop(); }
});

test('--no-transcript 也能正常启动', async () => {
  const d = await startDaemon(['--no-transcript']);
  try {
    assert.equal(d.exited, null, `启动失败:\n${d.stderr}`);
    assert.ok(d.port, d.stderr);
  } finally { d.stop(); }
});

test('transcript 通道存在真实会话文件时，daemon 依然稳', async () => {
  // 在隔离 HOME 里造一个像模像样的会话文件，逼 watcher 走 adopt 路径 ——
  // 这正是 TDZ bug 触发的那条路径
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ccpet-home-'));
  const pdir = path.join(home, '.claude', 'projects', '-tmp-fake-proj');
  fs.mkdirSync(pdir, { recursive: true });
  fs.writeFileSync(path.join(pdir, 'fake-session.jsonl'),
    JSON.stringify({
      type: 'assistant', uuid: 'u1', sessionId: 'fake-session', cwd: '/tmp/fake-proj',
      timestamp: new Date().toISOString(), isSidechain: false,
      message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
    }) + '\n');

  const child = spawn(process.execPath, [BIN, 'daemon'], {
    env: { ...process.env, HOME: home, USERPROFILE: home },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '', exited = null;
  child.stderr.on('data', (d) => { stderr += d; });
  child.on('exit', (c) => { exited = c; });

  try {
    await sleep(2500);
    assert.equal(exited, null, `有真实会话文件时 daemon 崩了:\n${stderr}`);
    assert.ok(!/ReferenceError|Cannot access/.test(stderr), `TDZ 类错误复发:\n${stderr}`);
  } finally {
    try { child.kill('SIGKILL'); } catch {}
    fs.rmSync(home, { recursive: true, force: true });
  }
});
