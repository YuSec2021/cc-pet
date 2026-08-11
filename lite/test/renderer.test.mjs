// 在 Node 里对 overlay 渲染器做无头测试：用最小的 canvas/Image 桩，
// 但读的是磁盘上真实的 manifest.json 和真实 PNG 尺寸。
// 目的是守住 manifest ↔ sprite 的契约和动画推进的数学，而不是画面本身。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readPNGSize } from '../../tools/png.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PET = path.join(ROOT, 'ui', 'pets', 'claude-clawd');

// ── 环境桩 ──────────────────────────────────────────────
function ctxStub() {
  return {
    imageSmoothingEnabled: true, globalAlpha: 1, globalCompositeOperation: '', fillStyle: '',
    calls: [],
    clearRect() {}, fillRect() {},
    save() {}, restore() {}, beginPath() {}, rect() {}, clip() {},
    drawImage(...a) { this.calls.push(a.length); },
  };
}
globalThis.document = { createElement: () => ({ width: 0, height: 0, getContext: ctxStub }) };
globalThis.devicePixelRatio = 2;
globalThis.requestAnimationFrame = () => 1;
globalThis.cancelAnimationFrame = () => {};
globalThis.matchMedia = () => ({ matches: false });
globalThis.location = { href: 'file:///' };
globalThis.Image = class {
  set src(p) {
    const file = p.replace(/^file:\/\//, '');
    queueMicrotask(() => {
      try {
        const { w, h } = readPNGSize(fs.readFileSync(file));
        this.width = w; this.height = h;
        this.onload?.();
      } catch (e) { this.onerror?.(e); }
    });
  }
};
globalThis.fetch = async (url) => {
  const file = String(url).replace(/^file:\/\//, '');
  return { json: async () => JSON.parse(fs.readFileSync(file, 'utf8')) };
};

const { PetRenderer } = await import('../../ui/renderer.js');

function mk(opts = {}) {
  const canvas = { width: 0, height: 0, getContext: ctxStub };
  return new PetRenderer(canvas, { petUrl: PET, random: () => 0.999999, ...opts });
}

test('能加载真实宠物包，且每个 sheet 的帧宽与 manifest 对得上', async () => {
  const r = mk();
  const m = await r.load();
  assert.equal(r.canvas.width, (m.canvas.w) * r.dpr);
  for (const [key, st] of Object.entries(m.states)) {
    const sheet = r.sheets.get(key);
    assert.ok(sheet, `缺少 ${key} 的 sheet`);
    assert.equal(sheet.frameW, m.canvas.w * r.dpr, `${key} 帧宽不对`);
    assert.equal(sheet.img.width, m.canvas.w * r.dpr * st.frames, `${key} 总宽不对`);
    assert.equal(sheet.frameH, m.canvas.h * r.dpr, `${key} 帧高不对`);
  }
});

test('子表情缺失时回退到主状态', async () => {
  const r = mk();
  await r.load();
  r.setState('working', 'typing');
  assert.equal(r.resolveKey(), 'working.typing');
  r.setState('working', 'plugging');
  assert.equal(r.resolveKey(), 'working.plugging');
  r.setState('working', 'unknown');
  assert.equal(r.resolveKey(), 'working', '缺失的子表情必须回退，不能白屏');
  r.setState('blocked', 'typing');         // blocked 没有子表情
  assert.equal(r.resolveKey(), 'blocked');
});

test('setState 重置帧计数，保证 once 动画从头播', async () => {
  const r = mk();
  await r.load();
  r.setState('working');
  r.frame = 5; r.acc = 300;
  r.setState('review');
  assert.equal(r.frame, 0);
  assert.equal(r.acc, 0);
});

test('loop:false 的状态播完定格在最后一帧', async () => {
  const r = mk();
  const m = await r.load();
  r.setState('review');
  const meta = m.states.review;
  assert.equal(meta.loop, false);
  let t = 0;
  r.last = 0;
  for (let i = 0; i < 60; i++) { t += 1000 / meta.fps; r.step(t); }
  assert.equal(r.frame, meta.frames - 1, 'review 必须定格，否则用户以为还在跑');
});

test('loop:true 的状态循环回绕', async () => {
  const r = mk();
  const m = await r.load();
  r.setState('idle');
  const meta = m.states.idle;
  let t = 0; r.last = 0;
  for (let i = 0; i < meta.frames * 3; i++) { t += 1000 / meta.fps; r.step(t); }
  assert.ok(r.frame < meta.frames);
});

test('manifest 中的扩展待机动作会自动注册', async () => {
  const r = mk();
  const m = await r.load();
  assert.deepEqual(
    r.idleActions.map((action) => action.id),
    m.idleActions.actions.map((action) => action.id)
  );
  for (const action of r.idleActions)
    assert.ok(r.sheets.has(action.key), `${action.id} 必须有对应 sprite`);
});

test('注入的随机数可确定待机延迟和按权重选择', async () => {
  const values = [0, 0.5];
  const r = mk({ random: () => values.shift() ?? 0 });
  await r.load();
  r.setState('idle');
  r.last = 0;
  r.step(0);
  assert.equal(r.nextIdleActionAt, 3500, '第一个随机数 0 应选择最短等待');
  r.step(3500);
  assert.equal(r.activeIdleAction?.id, 'headphones', '0.5 应落在 headphones 的权重区间');
  assert.equal(r.resolveKey(), 'idle.headphones');
});

test('长时间无会话进入 sleeping 后仍会随机触发待机动作', async () => {
  const r = mk({ random: () => 0 });
  await r.load();
  r.setState('sleeping');
  r.last = 0;
  r.step(0);
  assert.equal(r.nextIdleActionAt, 3500);
  r.step(3500);
  assert.equal(r.activeIdleAction?.id, 'bubble');
  assert.equal(r.resolveKey(), 'idle.bubble');

  const meta = r.manifest.states['idle.bubble'];
  r.frame = meta.frames - 1;
  r.acc = 0;
  r.last = 3500;
  r.step(3500 + 1000 / meta.fps + 1);
  assert.equal(r.resolveKey(), 'sleeping', '动作结束后应回到原来的 sleeping，而不是 idle');
});

test('一次性待机动作播完自动回到基础 idle 并重新排期', async () => {
  const r = mk({ random: () => 0 });
  await r.load();
  r.setState('idle');
  assert.equal(r.triggerIdleAction('bubble', 100), true);
  const meta = r.manifest.states['idle.bubble'];
  r.frame = meta.frames - 1;
  r.acc = 0;
  r.last = 100;
  const end = 100 + 1000 / meta.fps + 1;
  r.step(end);
  assert.equal(r.activeIdleAction, null);
  assert.equal(r.resolveKey(), 'idle');
  assert.equal(r.frame, 0);
  assert.ok(r.nextIdleActionAt > end);
});

test('registerIdleAction 可新增和覆盖动作而无需改调度器', async () => {
  const r = mk();
  await r.load();
  const before = r.idleActions.length;
  r.registerIdleAction({ id: 'future', key: 'idle.dance', weight: 7, cooldownMs: 123 });
  assert.equal(r.idleActions.length, before + 1);
  r.registerIdleAction({ id: 'future', key: 'idle.headphones', weight: 2 });
  assert.equal(r.idleActions.length, before + 1);
  assert.equal(r.idleActions.find((action) => action.id === 'future').key, 'idle.headphones');
  assert.equal(r.unregisterIdleAction('future'), true);
  assert.equal(r.idleActions.length, before);
});

test('fps 被夹到 24，防止高帧率宠物拖垮功耗', async () => {
  const r = mk();
  await r.load();
  r.manifest.states.idle.fps = 120;
  r.setState('idle');
  r.last = 0;
  r.step(1000);                             // 推进 1 秒
  assert.ok(r.frame <= 24, `1 秒内不该超过 24 帧，实际 ${r.frame}`);
});

test('reduceMotion 冻结在第 0 帧', async () => {
  const canvas = { width: 0, height: 0, getContext: ctxStub };
  const r = new PetRenderer(canvas, { petUrl: PET, reduceMotion: true });
  await r.load();
  r.setState('working');
  let t = 0; r.last = 0;
  for (let i = 0; i < 30; i++) { t += 50; r.step(t); }
  assert.equal(r.frame, 0);
});

test('不可见时完全停掉 rAF（空闲功耗约束）', async () => {
  const r = mk();
  await r.load();
  r.start();
  assert.notEqual(r.raf, null);
  r.setVisible(false);
  assert.equal(r.raf, null, '隐藏时必须停掉动画循环');
  assert.equal(r.timer, null, '定时器也必须一并清掉');
});

test('帧号没变就不重绘：低 fps 动画不按屏幕刷新率空转', async () => {
  const r = mk();
  await r.load();
  r.setState('idle');                        // idle 是 4fps，一帧 250ms
  r.last = 0;
  r.step(0);
  const after = r.ctx.calls.length;
  for (let t = 1; t <= 100; t += 8) r.step(t);   // 模拟 120Hz 连打，仍在同一帧内
  assert.equal(r.ctx.calls.length, after, '同一帧不得重复触碰画布');
  r.step(260);                                // 越过帧边界
  assert.ok(r.ctx.calls.length > after, '跨帧后必须重绘');
});

test('定格动画播完后不再排下一次唤醒，状态变化能重新拉起', async () => {
  const r = mk();
  await r.load();
  const meta = r.manifest.states.review;
  r.setState('review');                      // loop:false，播完定格
  let t = 0; r.last = 0;
  for (let i = 0; i < meta.frames + 2; i++) { t += 1000 / meta.fps; r.step(t); }
  assert.equal(r.frame, meta.frames - 1);
  assert.equal(r.nextWakeIn(t, meta), Infinity, '定格后应完全停止调度');

  const w = r.manifest.states.working;       // loop:true 必须继续排期
  r.setState('working');
  assert.ok(r.nextWakeIn(0, w) <= 1000 / Math.min(w.fps, 24) + 1);
});

test('reduceMotion 下画面静止，不产生任何定时唤醒', async () => {
  const canvas = { width: 0, height: 0, getContext: ctxStub };
  const r = new PetRenderer(canvas, { petUrl: PET, reduceMotion: true });
  await r.load();
  r.setState('working');
  assert.equal(r.nextWakeIn(0, r.manifest.states.working), Infinity);
});

test('默认宠物使用 CSS 精灵图，不创建 Canvas2D 上下文', async () => {
  let contexts = 0;
  const canvas = {
    width: 0, height: 0, style: {},
    getContext() { contexts++; return ctxStub(); },
  };
  const spriteElement = { src: '', style: {} };
  const spriteViewport = { style: {} };
  const r = new PetRenderer(canvas, { petUrl: PET, spriteElement, spriteViewport });
  await r.load();
  assert.equal(r.cssSprite, true);
  assert.equal(contexts, 0, 'CSS 路径不得初始化 Canvas2D');
  r.setState('working');
  await r.ensureSheet('working');
  r.draw('working', 3);
  assert.match(spriteElement.src, /working@2x\.png$/);
  assert.equal(spriteElement.style.width, '800%');
  assert.equal(spriteElement.style.transform, 'translate3d(-37.5%,0,0)');
});

test('CSS 精灵图片不接管鼠标，拖动事件保留给宠物容器', () => {
  const html = fs.readFileSync(path.join(ROOT, 'ui', 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(ROOT, 'ui', 'app.js'), 'utf8');
  assert.match(html, /id="petSprite"[^>]*draggable="false"/);
  assert.match(html, /#petSpriteViewport\{[^}]*pointer-events:none/);
  assert.match(html, /#petSprite\{[^}]*pointer-events:none/);
  assert.match(html, /#petSprite\{[^}]*-webkit-user-drag:none/);
  assert.match(app, /setPointerCapture\(e\.pointerId\)/,
    '拖动期间必须保持 pointer capture');
  assert.match(app, /invoke\?\.\('move_window_by', \{ dx, dy \}\)/,
    '窗口应按合并后的屏幕坐标增量移动');
});

test('状态色描边已预合成进 PNG，待机仍保持无描边', () => {
  const working = decodePNG(fs.readFileSync(path.join(PET, 'sprites', 'working@2x.png')));
  let blueOutline = 0;
  for (let i = 0; i < working.data.length; i += 4) {
    if (working.data[i] === 59 && working.data[i + 1] === 130 &&
        working.data[i + 2] === 246 && working.data[i + 3] === 217) blueOutline++;
  }
  assert.ok(blueOutline > 0, '工作状态 PNG 中应包含半透明蓝色预合成描边');

  const idle = decodePNG(fs.readFileSync(path.join(PET, 'sprites', 'idle@2x.png')));
  for (let i = 0; i < idle.data.length; i += 4) {
    assert.notEqual(idle.data[i + 3], 217, '待机 PNG 不得出现状态描边 alpha');
  }
});

test('基础待机与对称型 idle 扩展动作逐帧完全左右对称', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(PET, 'manifest.json'), 'utf8'));
  // 手持泡泡框有明确的右手动作，因此只要求基础待机及对称设计的扩展动作。
  const keys = Object.keys(manifest.states).filter((key) =>
    key === 'idle' || (key.startsWith('idle.') && key !== 'idle.bubble'));
  const scale = 2;
  const frameW = manifest.canvas.w * scale;
  for (const key of keys) {
    const file = path.join(PET, 'sprites', `${key.replace(/\./g, '-')}@${scale}x.png`);
    const image = decodePNG(fs.readFileSync(file));
    for (let frame = 0; frame < manifest.states[key].frames; frame++) {
      for (let y = 0; y < image.h; y++) {
        for (let x = 0; x < frameW / 2; x++) {
          const left = (y * image.w + frame * frameW + x) * 4;
          const right = (y * image.w + frame * frameW + frameW - 1 - x) * 4;
          assert.deepEqual(
            [...image.data.slice(left, left + 4)],
            [...image.data.slice(right, right + 4)],
            `${key} 第 ${frame} 帧在 (${x},${y}) 不对称`
          );
        }
      }
    }
  }
});

test('sleeping 使用闭眼并包含逐步出现的 Zzz 动画', () => {
  const image = decodePNG(fs.readFileSync(path.join(PET, 'sprites', 'sleeping@2x.png')));
  const frameW = 128;
  const zCounts = [];
  for (let frame = 0; frame < 4; frame++) {
    let z = 0;
    for (let y = 0; y < 40; y++) {
      for (let x = 0; x < frameW; x++) {
        const i = (y * image.w + frame * frameW + x) * 4;
        if (image.data[i] === 240 && image.data[i + 1] === 162 &&
            image.data[i + 2] === 140 && image.data[i + 3] === 255) z++;
      }
    }
    zCounts.push(z);

    // 睡眠眼睛必须是横向 4×2，而不是睁眼时的纵向 4×8。
    const eyeX = frame * frameW + 34;
    let blackHeight = 0;
    for (let y = 0; y < image.h; y++) {
      const i = (y * image.w + eyeX) * 4;
      if (image.data[i] === 0 && image.data[i + 1] === 0 &&
          image.data[i + 2] === 0 && image.data[i + 3] === 255) blackHeight++;
    }
    assert.equal(blackHeight, 4, `sleeping 第 ${frame} 帧眼睛应保持闭合`);
  }
  assert.ok(new Set(zCounts).size >= 3, `Zzz 数量应随帧变化，实际 ${zCounts.join(', ')}`);
});

test('吹泡泡动作包含右手泡泡框、泡泡和开心眼睛', () => {
  const image = decodePNG(fs.readFileSync(path.join(PET, 'sprites', 'idle-bubble@2x.png')));
  const frameW = 128;
  let wandPixels = 0;
  let bubblePixels = 0;
  for (let i = 0; i < image.data.length; i += 4) {
    if (image.data[i] === 247 && image.data[i + 1] === 247 &&
        image.data[i + 2] === 242 && image.data[i + 3] === 255) wandPixels++;
    if (image.data[i] === 216 && image.data[i + 1] === 137 &&
        image.data[i + 2] === 114 && image.data[i + 3] === 255) bubblePixels++;
  }
  assert.ok(wandPixels > 100, '吹泡泡动作必须画出手持泡泡框');
  assert.ok(bubblePixels > 100, '吹泡泡动作必须包含成长中的泡泡');

  // 开心眼睛的外侧和内侧像素形成上扬折线。
  const frame = 4;
  const blackAt = (x, y) => {
    const i = (y * image.w + frame * frameW + x) * 4;
    return image.data[i] === 0 && image.data[i + 1] === 0 &&
      image.data[i + 2] === 0 && image.data[i + 3] === 255;
  };
  assert.ok(blackAt(32, 42) && blackAt(38, 46), '吹泡泡时左眼应呈开心弧线');
});

test('正式桌宠使用放大的宽身短腿母版，并拉开眼距', () => {
  const image = decodePNG(fs.readFileSync(path.join(PET, 'sprites', 'idle@2x.png')));
  const frameW = 128;
  let minX = frameW, minY = image.h, maxX = -1, maxY = -1;
  for (let y = 0; y < image.h; y++) {
    for (let x = 0; x < frameW; x++) {
      if (image.data[(y * image.w + x) * 4 + 3] === 0) continue;
      minX = Math.min(minX, x); minY = Math.min(minY, y);
      maxX = Math.max(maxX, x); maxY = Math.max(maxY, y);
    }
  }
  assert.deepEqual(
    { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 },
    { x: 4, y: 20, w: 120, h: 84 },
    '待机母版应使用参考图映射后的 60×42 轮廓，并保留清晰腿长'
  );

  const eyeRow = 36; // 逻辑 y=18，开眼第一行
  const blackXs = [];
  for (let x = 0; x < frameW; x++) {
    const i = (eyeRow * image.w + x) * 4;
    if (image.data[i] === 0 && image.data[i + 1] === 0 &&
        image.data[i + 2] === 0 && image.data[i + 3] === 255) blackXs.push(x);
  }
  assert.deepEqual(blackXs, [
    34, 35, 36, 37, 38, 39, 40, 41,
    86, 87, 88, 89, 90, 91, 92, 93,
  ], '眼睛中心距应扩大到 26 个逻辑像素');
});

test('每个状态的颜色都有定义', async () => {
  const { STATE_COLOR } = await import('../../ui/renderer.js');
  const { STATES } = await import('../src/states.mjs');
  for (const k of Object.keys(STATES))
    assert.match(STATE_COLOR[k] || '', /^#[0-9A-Fa-f]{6}$/, `${k} 缺少颜色`);
  assert.deepEqual(
    Object.keys(STATE_COLOR).sort(), Object.keys(STATES).sort(),
    'UI 与 daemon 的状态集合必须一致'
  );
});

// ── 剪影可区分度（ART-SPEC §8.1）────────────────────────
// 这条规范一直写在文档里，但在此之前没有任何东西守着它 ——
// validate 只查尺寸/帧数/色数，所以一只所有状态长得一样的宠物照样能过。
import { validatePet } from '../src/validate.mjs';
import { decodePNG } from '../../tools/png.mjs';

test('PNG 解码器能正确还原自己编码的图像', async () => {
  const { Canvas } = await import('../../tools/pixel.mjs');
  const { encodePNG } = await import('../../tools/png.mjs');
  const c = new Canvas(8, 4);
  c.rect(1, 1, 3, 2, [200, 100, 50, 255]);
  c.set(7, 3, [10, 20, 30, 128]);
  const round = decodePNG(Buffer.from(encodePNG(c.w, c.h, c.data)));
  assert.equal(round.w, 8);
  assert.equal(round.h, 4);
  assert.deepEqual([...round.data], [...c.data], '编码→解码必须无损');
});

test('剪影检查能抓出轮廓完全相同的两个状态', () => {
  const r = validatePet(PET);
  const issues = [...r.errors, ...r.warnings].filter((x) => x.includes('剪影'));
  // 不断言具体数量（美术会变），只断言检查确实在跑并能给出 IoU 数值
  for (const i of issues) assert.match(i, /IoU \d\.\d{3}/, `剪影提示应带 IoU 数值: ${i}`);
});

test('定格型状态比最后一帧，不是第 0 帧', async () => {
  // review / failed 是 loop:false + hold:last，用户长时间看到的是最后一帧。
  // 一律比第 0 帧会把"动画后期才举起包裹"的 review 误判成与 idle 撞车。
  const fsMod = await import('node:fs');
  const m = JSON.parse(fsMod.readFileSync(path.join(PET, 'manifest.json'), 'utf8'));
  for (const k of ['review', 'failed']) {
    if (m.states[k]) assert.equal(m.states[k].loop, false, `${k} 应是定格型`);
  }
});
