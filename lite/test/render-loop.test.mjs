// 渲染调度的端到端测试：start() → schedule() → step() → schedule() 整条链。
//
// renderer.test.mjs 是手动调 step() 验证动画数学的，绕开了调度器本身 ——
// 而"待机小动作播完卡死"这类回归恰恰只发生在调度器里。
// 这里用假时钟驱动 rAF 和 setTimeout，直接断言"一秒内醒了几次、画了几次"，
// 把 DESIGN.md §5.4 的功耗约束变成可执行的检查。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readPNGSize } from '../../tools/png.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PET = path.join(ROOT, 'ui', 'pets', 'claude-clawd');

// ── 假时钟 ──────────────────────────────────────────────
let now = 0, queue = [], seq = 0, draws = 0, wakes = 0;
const push = (at, fn) => { const id = ++seq; queue.push({ at, fn, id }); return id; };
const cancel = (id) => { queue = queue.filter((t) => t.id !== id); };

globalThis.performance = { now: () => now };
globalThis.requestAnimationFrame = (fn) => push(now + 1000 / 120, fn);   // 假装 120Hz 屏
globalThis.cancelAnimationFrame = cancel;
globalThis.setTimeout = (fn, ms) => push(now + ms, fn);
globalThis.clearTimeout = cancel;

/** 推进假时钟 ms 毫秒，按到期顺序执行排队的回调 */
function run(ms) {
  const end = now + ms;
  for (;;) {
    queue.sort((a, b) => a.at - b.at);
    if (!queue.length || queue[0].at > end) break;
    const t = queue.shift();
    now = t.at;
    wakes++;
    t.fn(now);
  }
  now = end;
}

const ctxStub = () => ({
  imageSmoothingEnabled: true, globalAlpha: 1, globalCompositeOperation: '', fillStyle: '',
  clearRect() { draws++; }, fillRect() {},
  save() {}, restore() {}, beginPath() {}, rect() {}, clip() {},
  drawImage() {},
});
globalThis.document = { createElement: () => ({ width: 0, height: 0, getContext: ctxStub }) };
globalThis.devicePixelRatio = 2;
globalThis.Image = class {
  set src(p) {
    const { w, h } = readPNGSize(fs.readFileSync(p.replace(/^file:\/\//, '')));
    this.width = w; this.height = h;
    queueMicrotask(() => this.onload?.());
  }
};
globalThis.fetch = async (u) => ({ json: async () => JSON.parse(fs.readFileSync(String(u), 'utf8')) });

const { PetRenderer } = await import('../../ui/renderer.js');

/** 造一个已 load、已 setState、已 start 的渲染器，并把计数器归零 */
async function mk(state, opts = {}) {
  now = 0; queue = []; seq = 0;
  const r = new PetRenderer({ width: 0, height: 0, getContext: ctxStub },
                            { petUrl: PET, random: () => 0.99, ...opts });
  await r.load();
  r.setState(state);
  draws = 0; wakes = 0;
  r.start();
  return r;
}

test('idle(4fps) 一秒只重绘约 4 次，不跟随屏幕刷新率', async () => {
  await mk('idle');
  run(1000);
  assert.ok(draws >= 3 && draws <= 6, `一秒重绘 ${draws} 次，应约等于 4`);
  assert.ok(wakes <= 12, `一秒唤醒 ${wakes} 次，退化成满帧轮询了`);
});

test('working(8fps) 按节能帧率走', async () => {
  await mk('working');
  run(1000);
  assert.ok(draws >= 7 && draws <= 10, `working 一秒应重绘约 8 次，实际 ${draws}`);
});

test('sleeping 十秒唤醒次数远低于屏幕刷新率（功耗底线）', async () => {
  await mk('sleeping');
  run(10000);
  assert.ok(wakes <= 100, `10 秒唤醒 ${wakes} 次，应约等于 40`);
});

test('定格动画播完后彻底静默：零唤醒零重绘', async () => {
  const r = await mk('review');
  run(3000);
  assert.equal(r.frame, r.manifest.states.review.frames - 1, 'review 应已定格');
  assert.ok(draws > 0, '播放阶段本身要有重绘');
  draws = 0; wakes = 0;
  run(5000);
  assert.equal(wakes, 0, '定格后不该再有任何定时唤醒');
  assert.equal(draws, 0, '定格后不该再碰画布');
});

test('静默后 setState 能重新拉起动画', async () => {
  const r = await mk('review');
  run(3000);
  assert.equal(queue.length, 0, '定格后不该还有待执行任务');
  r.setState('working');
  draws = 0; wakes = 0;
  run(1000);
  assert.ok(draws >= 7, `状态变化后必须恢复动画，实际只重绘 ${draws} 次`);
});

test('reduceMotion 画完首帧就完全静默', async () => {
  await mk('working', { reduceMotion: true });
  run(5000);
  assert.equal(wakes, 1, 'reduceMotion 下只该有首帧那一次，之后零唤醒');
});

// 这条是回归守卫：曾经因为"定格即停止排期"把待机小动作也算了进去，
// 而小动作要靠再推进一帧才会 finishIdleAction —— 结果宠物永远卡在小动作最后一帧。
test('待机小动作播完必须回到基础 idle，不能卡住', async () => {
  const r = await mk('idle', { random: () => 0 });   // 0 → 取最短等待
  run(4000);
  assert.ok(r.activeIdleAction, '待机动作没被调度器叫起来');
  const started = r.activeIdleAction.id;
  run(2500);                                          // 最长的小动作也就 1.7s
  assert.equal(r.activeIdleAction, null, `${started} 播完没有自动结束`);
  assert.equal(r.resolveKey(), 'idle');
  assert.ok(r.nextIdleActionAt > now, '结束后必须重新排下一次');
});

test('待机小动作能反复循环，不是只触发一次', async () => {
  const r = await mk('idle', { random: () => 0 });
  const seen = [];
  let last = '';
  for (let target = 0; target <= 12000; target += 50) {
    run(target - now);
    const k = r.resolveKey();
    if (k !== last) { seen.push(k); last = k; }
  }
  const actions = seen.filter((k) => k !== 'idle');
  assert.ok(actions.length >= 2, `12 秒内只播了 ${actions.length} 个小动作：${seen.join(' → ')}`);
  assert.equal(seen.at(-1), 'idle', '最后应回到基础 idle');
});

test('sleeping 也会触发小动作，播完回到 sleeping', async () => {
  const r = await mk('sleeping', { random: () => 0 });
  run(4000);
  assert.ok(r.activeIdleAction, 'sleeping 下待机动作没被调度器叫起来');
  run(2500);
  assert.equal(r.activeIdleAction, null);
  assert.equal(r.resolveKey(), 'sleeping');
});
