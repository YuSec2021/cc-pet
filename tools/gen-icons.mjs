#!/usr/bin/env node
// 生成 Tauri 需要的全部应用图标，包括 macOS 打包必需的 .icns。
// 全部零依赖：不需要 iconutil / sips / @tauri-apps/cli icon。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Canvas } from './pixel.mjs';
import { encodePNG } from './png.mjs';
import { encodeICNS, readICNS, ICNS_SLOTS } from './icns.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'src-tauri', 'icons');

const BODY = Canvas.color('#CB6246');
const TEMPLATE = Canvas.color('#000000');

function drawMark32(c, color) {
  // 参考图 128×85 像素宠物按 28×20 等比量化：四个身体区段各 4px。
  c.rect(5, 5, 22, 4, color);
  c.rect(5, 9, 4, 4, color);
  c.rect(11, 9, 10, 4, color);
  c.rect(23, 9, 4, 4, color);
  c.rect(2, 13, 28, 4, color);
  c.rect(5, 17, 22, 4, color);
  for (const x of [7, 11, 19, 23]) c.rect(x, 21, 2, 4, color);
}

/** 32×32 应用图标：无底板，仅保留透明背景上的陶土色像素标记。 */
function base32() {
  const c = new Canvas(32, 32);
  drawMark32(c, BODY);
  return c;
}

/** 16×16 单独画一版。直接缩小 32px 版会糊成一团，小图标必须重新设计 */
function base16() {
  const c = new Canvas(16, 16);
  c.rect(2, 3, 12, 2, BODY);
  c.rect(2, 5, 2, 2, BODY);
  c.rect(5, 5, 6, 2, BODY);
  c.rect(12, 5, 2, 2, BODY);
  c.rect(1, 7, 14, 2, BODY);
  c.rect(2, 9, 12, 2, BODY);
  for (const x of [4, 6, 9, 11]) c.rect(x, 11, 1, 2, BODY);
  return c;
}

/** macOS 菜单栏专用透明模板：系统根据深浅色自动着色。 */
function tray32() {
  const c = new Canvas(32, 32);
  // 与应用图标共用同一几何母版；28px 宽度仍保持此前增加 3pt 的菜单栏尺寸。
  drawMark32(c, TEMPLATE);
  return c;
}

const png = (canvas, n) => {
  const up = n === 1 ? canvas : canvas.scale(n);
  return { buf: Buffer.from(encodePNG(up.w, up.h, up.data)), size: up.w };
};

fs.mkdirSync(OUT, { recursive: true });
const b32 = base32();
const b16 = base16();
const tray = tray32();

// ── 普通 PNG 图标（Tauri 在 Linux / 开发模式下用）
const flat = [
  ['32x32.png', b32, 1],
  ['128x128.png', b32, 4],
  ['128x128@2x.png', b32, 8],
  ['icon.png', b32, 32],   // 1024×1024，也是 tauri icon 命令的输入源
];
for (const [name, c, n] of flat) {
  const { buf } = png(c, n);
  fs.writeFileSync(path.join(OUT, name), buf);
}
fs.writeFileSync(path.join(OUT, 'tray-icon.png'), png(tray, 1).buf);

// ── macOS .icns
const slotPng = {};
for (const [type, size] of Object.entries(ICNS_SLOTS)) {
  const src = size === 16 ? b16 : b32;
  const scale = size / src.w;
  if (!Number.isInteger(scale)) throw new Error(`${type}: ${size} 不是 ${src.w} 的整数倍`);
  slotPng[type] = png(src, scale).buf;
}
const icns = encodeICNS(slotPng);
fs.writeFileSync(path.join(OUT, 'icon.icns'), icns);

// ── 自检：解析回来，确认结构与尺寸都对
const parsed = readICNS(icns);
const missing = Object.keys(ICNS_SLOTS).filter((t) => !parsed.some((e) => e.type === t));
if (missing.length) throw new Error(`icns 缺少槽位: ${missing.join(', ')}`);

console.log(`✓ 生成图标 → src-tauri/icons/`);
for (const [name] of flat) {
  const s = fs.statSync(path.join(OUT, name));
  console.log(`  ${name.padEnd(16)} ${String(s.size).padStart(7)} B`);
}
console.log(`  tray-icon.png    ${String(fs.statSync(path.join(OUT, 'tray-icon.png')).size).padStart(7)} B  · macOS template`);
console.log(`  icon.icns        ${String(icns.length).padStart(7)} B  · ${parsed.length} 个槽位: ${parsed.map((e) => e.type).join(' ')}`);
