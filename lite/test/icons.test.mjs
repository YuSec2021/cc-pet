import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodePNG } from '../../tools/png.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ICONS = path.join(ROOT, 'src-tauri', 'icons');

function pixels(name) {
  const png = decodePNG(fs.readFileSync(path.join(ICONS, name)));
  const colors = new Set();
  let transparent = 0;
  for (let i = 0; i < png.data.length; i += 4) {
    const rgba = [...png.data.slice(i, i + 4)];
    if (rgba[3] === 0) transparent++;
    else colors.add(rgba.join(','));
  }
  return { ...png, colors, transparent };
}

function alphaBounds(png) {
  let minX = png.w, minY = png.h, maxX = -1, maxY = -1;
  for (let y = 0; y < png.h; y++) {
    for (let x = 0; x < png.w; x++) {
      if (png.data[(y * png.w + x) * 4 + 3] === 0) continue;
      minX = Math.min(minX, x); minY = Math.min(minY, y);
      maxX = Math.max(maxX, x); maxY = Math.max(maxY, y);
    }
  }
  return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

test('应用图标只保留透明背景上的陶土色像素标记', () => {
  const icon = pixels('32x32.png');
  assert.equal(icon.w, 32);
  assert.equal(icon.h, 32);
  assert.deepEqual([...icon.colors], ['203,98,70,255']);
  assert.ok(icon.transparent > icon.w * icon.h / 2, '图标周围必须大面积透明，不能保留任何底板');
  assert.deepEqual(alphaBounds(icon), { x: 2, y: 5, w: 28, h: 20 }, '应用图标应使用放大的宽身短腿轮廓');
  assert.equal(icon.w * icon.h - icon.transparent, 392, '32px 图标必须保持参考图量化后的精确像素面积');
});

test('macOS 菜单栏图标保持透明单色模板', () => {
  const tray = pixels('tray-icon.png');
  assert.equal(tray.w, 32);
  assert.equal(tray.h, 32);
  assert.deepEqual([...tray.colors], ['0,0,0,255']);
  assert.ok(tray.transparent > 0, '菜单栏模板必须保留透明背景');
  assert.deepEqual(alphaBounds(tray), { x: 2, y: 5, w: 28, h: 20 }, '菜单栏应与应用图标共用宽身短腿轮廓');
  assert.equal(tray.w * tray.h - tray.transparent, 392, '菜单栏必须与应用图标使用完全相同的轮廓');
});
