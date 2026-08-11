#!/usr/bin/env node
// 生成 CC-Pet 内置的 Claude Code 正视像素宠物。
// 身体始终正对屏幕；动画只使用眼睛、双臂和四足，不生成侧身或立体明暗面。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Canvas, toStrip } from './pixel.mjs';
import { encodePNG } from './png.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'ui', 'pets', 'claude-clawd');
const BODY = Canvas.color('#CB6246');
const BLACK = Canvas.color('#000000');
const BUBBLE = Canvas.color('#D88972');
const BUBBLE_WAND = Canvas.color('#F7F7F2');
const BUBBLE_WAND_DARK = Canvas.color('#17578A');
const SLEEP_Z = Canvas.color('#F0A28C');
const HEADSET_WHITE = Canvas.color('#F7F7F2');
const HEADSET_BLUE = Canvas.color('#17578A');
const HEADSET_DARK = Canvas.color('#0D365E');
const STATE_OUTLINE = {
  thinking: Canvas.color('#A78BFA', 217),
  working: Canvas.color('#3B82F6', 217),
  blocked: Canvas.color('#EF4444', 217),
  review: Canvas.color('#22C55E', 217),
  failed: Canvas.color('#F97316', 217),
};
const CX = 32;
const BY = 58;

function mirrorRect(c, x, y, w, h, color) {
  c.rect(x, y, w, h, color);
  c.rect(64 - x - w, y, w, h, color);
}

/**
 * 绘制参考图中的官方像素轮廓。
 * 默认轮廓以 x=31.5 为镜像轴，保证待机正视图可以逐像素左右对称。
 */
function officialMark(c, {
  dx = 0,
  dy = 0,
  bodySquash = 0,
  armLeft = 0,
  armRight = 0,
  reachLeft = 0,
  reachRight = 0,
  legStep = 0,
  legLift = 0,
  outerLegLift = 0,
  innerLegLift = 0,
  legLength = 10,
  notchDepth = 8,
  eye = 'open',
} = {}) {
  const x = 9 + dx;
  const top = 10 + dy + bodySquash;
  const bottom = 42 + dy;
  const notchY = top + 8;
  const notchBottom = Math.min(bottom, notchY + notchDepth);

  // 上沿与两个矩形凹口。分段绘制可让凹口保持真实透明。
  c.rect(x, top, 46, 8, BODY);
  c.rect(x, notchY, 8, notchBottom - notchY, BODY);
  c.rect(x + 12, notchY, 22, notchBottom - notchY, BODY);
  c.rect(x + 38, notchY, 8, notchBottom - notchY, BODY);
  if (notchBottom < bottom) c.rect(x, notchBottom, 46, bottom - notchBottom, BODY);

  // 官方双凹口同时作为眼睛：用纯黑硬边像素填充，桌面上也能稳定读到眨眼。
  if (eye === 'happy') {
    mirrorRect(c, x + 7, top + 11, 3, 2, BLACK);
    mirrorRect(c, x + 10, top + 13, 4, 2, BLACK);
    mirrorRect(c, x + 14, top + 11, 3, 2, BLACK);
  } else {
    if (eye === 'closed') {
      // 黑色桌面背景会透过原本的竖向眼槽；睡眠时先封住眼槽，再画横向闭眼线。
      c.rect(x + 8, notchY, 4, notchBottom - notchY, BODY);
      c.rect(x + 34, notchY, 4, notchBottom - notchY, BODY);
    }
    const eyeSpec = eye === 'closed'
      ? { inset: 3, h: 2 }
      : eye === 'half'
        ? { inset: 2, h: 4 }
        : { inset: 0, h: 8 };
    c.rect(x + 8, top + 8 + eyeSpec.inset, 4, eyeSpec.h, BLACK);
    c.rect(x + 34, top + 8 + eyeSpec.inset, 4, eyeSpec.h, BLACK);
  }

  // 两侧臂与主体直接相接。
  c.rect(2 - reachLeft + dx, 26 + dy + armLeft, 8 + reachLeft, 8, BODY);
  c.rect(54 + dx, 26 + dy + armRight, 8 + reachRight, 8, BODY);

  // 四足保持短而清晰；比旧母版增加 2px，避免待机与睡眠时看起来像没有腿。
  const feet = [13, 21, 39, 47];
  feet.forEach((baseX, index) => {
    const step = index % 2 === 0 ? legStep : -legStep;
    const pairLift = index === 0 || index === 3 ? outerLegLift : innerLegLift;
    const height = Math.max(2, legLength - legLift - pairLift);
    c.rect(baseX + dx + step, bottom, 4, height, BODY);
  });

  return { x, y: top, bottom, w: 46, h: bottom - top };
}

function drawBubbleWand(c, frame) {
  // 右手举起泡泡框：框、短柄与手连成一个整体，避免像悬浮图标。
  const lift = [0, 2, 4, 4, 4, 4, 4, 3, 1, 0][frame] ?? 0;
  const ringX = 47;
  const ringY = 10 - lift;
  c.rect(ringX + 2, ringY, 6, 2, BUBBLE_WAND);
  c.rect(ringX, ringY + 2, 2, 6, BUBBLE_WAND);
  c.rect(ringX + 8, ringY + 2, 2, 6, BUBBLE_WAND);
  c.rect(ringX + 2, ringY + 8, 6, 2, BUBBLE_WAND);
  c.rect(ringX + 2, ringY + 2, 6, 6, BUBBLE_WAND_DARK);
  c.rect(ringX + 3, ringY + 3, 4, 4, BLACK);

  // 框柄斜向右手，并在接触点画出握持手掌。
  c.line(ringX + 7, ringY + 9, 58, 22, BUBBLE_WAND_DARK);
  c.line(ringX + 8, ringY + 9, 59, 22, BUBBLE_WAND);
  c.rect(56, 20, 6, 5, BODY);
}

function drawBlownBubble(c, frame) {
  // 泡泡从框口长出；前后帧与框保持接触，中段才短暂漂起。
  const sizes = [0, 0, 3, 5, 7, 9, 10, 8, 5, 0];
  const size = sizes[frame] ?? 0;
  if (!size) return;
  const x = 44 - Math.floor(size / 2) - Math.max(0, frame - 4);
  const y = 7 - Math.floor(size / 2) - Math.max(0, frame - 5);
  const radius = size >= 7 ? 2 : 1;
  c.roundRect(x, y, size, size, radius, BUBBLE);
  if (size >= 5) c.roundRect(x + 2, y + 2, Math.max(1, size - 4),
                             Math.max(1, size - 4), 1, BLACK);
  c.rect(x + 1, y + 1, Math.min(2, size), 1, BUBBLE_WAND);
}

function drawPixelZ(c, x, y, size) {
  c.rect(x, y, size, 1, SLEEP_Z);
  for (let i = 1; i < size - 1; i++) c.set(x + size - 1 - i, y + i, SLEEP_Z);
  c.rect(x, y + size - 1, size, 1, SLEEP_Z);
}

function drawSleepingZs(c, frame) {
  // 从头顶右侧依次冒出三个 Z，循环末尾淡出最小的一个。
  const visible = [1, 2, 3, 2][frame] ?? 1;
  const bob = frame === 2 ? -1 : 0;
  const glyphs = [
    { x: 39, y: 17 + bob, size: 3 },
    { x: 45, y: 11 + bob, size: 4 },
    { x: 53, y: 3 + bob, size: 5 },
  ];
  for (let i = 0; i < visible; i++) drawPixelZ(c, glyphs[i].x, glyphs[i].y, glyphs[i].size);
}

function drawHeadphonesBack(c) {
  mirrorRect(c, 13, 7, 5, 4, HEADSET_WHITE);
  mirrorRect(c, 9, 11, 6, 5, HEADSET_WHITE);
  mirrorRect(c, 7, 16, 6, 20, HEADSET_WHITE);
  c.rect(16, 5, 32, 5, HEADSET_WHITE);
  c.rect(17, 8, 30, 4, HEADSET_BLUE);
  mirrorRect(c, 10, 14, 5, 22, HEADSET_BLUE);
}

function drawHeadphonesFront(c) {
  mirrorRect(c, 7, 20, 7, 18, HEADSET_DARK);
  mirrorRect(c, 10, 18, 6, 20, HEADSET_BLUE);
  mirrorRect(c, 10, 35, 6, 3, HEADSET_DARK);
}

const DRAW = {
  idle(frame) {
    const c = new Canvas(64, 64);
    const eye = frame === 1 || frame === 3
      ? 'half'
      : frame === 2
        ? 'closed'
        : 'open';
    officialMark(c, { eye });
    return c;
  },

  'idle.bubble'(frame) {
    const c = new Canvas(64, 64);
    const armRight = frame === 0 || frame === 9 ? 0 : frame === 1 || frame === 8 ? -2 : -4;
    officialMark(c, { armRight, eye: 'happy' });
    drawBubbleWand(c, frame);
    drawBlownBubble(c, frame);
    return c;
  },

  'idle.headphones'(frame) {
    const c = new Canvas(64, 64);
    drawHeadphonesBack(c);
    const pulse = frame % 6;
    const arm = pulse === 1 || pulse === 2 ? -4 : pulse === 3 ? -2 : 0;
    const outerLegLift = pulse === 1 || pulse === 2 ? 3 : 0;
    const innerLegLift = pulse === 4 || pulse === 5 ? 3 : 0;
    officialMark(c, { armLeft: arm, armRight: arm, outerLegLift, innerLegLift, eye: 'happy' });
    drawHeadphonesFront(c);
    return c;
  },

  'idle.dance'(frame) {
    const c = new Canvas(64, 64);
    const raised = frame === 1 || frame === 2 || frame === 5 || frame === 6;
    officialMark(c, {
      armLeft: raised ? -5 : 0,
      armRight: raised ? -5 : 0,
      outerLegLift: frame === 1 || frame === 2 ? 4 : 0,
      innerLegLift: frame === 5 || frame === 6 ? 4 : 0,
      eye: frame === 3 ? 'closed' : 'open',
    });
    return c;
  },

  thinking(frame) {
    const c = new Canvas(64, 64);
    const lift = frame === 1 || frame === 2 ? -8 : frame === 4 ? -5 : -6;
    officialMark(c, {
      armLeft: lift,
      armRight: lift,
      reachLeft: 3,
      reachRight: 3,
      innerLegLift: frame === 2 || frame === 3 ? 2 : 0,
      eye: frame === 3 ? 'closed' : 'half',
    });
    return c;
  },

  working(frame) {
    const c = new Canvas(64, 64);
    const swap = frame % 4 < 2;
    officialMark(c, {
      dy: swap ? 0 : -1,
      armLeft: swap ? -4 : 3,
      armRight: swap ? 3 : -4,
      legStep: swap ? -1 : 1,
    });
    return c;
  },

  blocked(frame) {
    const c = new Canvas(64, 64);
    officialMark(c, {
      armLeft: frame % 2 ? -7 : -5,
      armRight: 3,
      reachLeft: 2,
      notchDepth: 11,
    });
    return c;
  },

  review(frame) {
    const c = new Canvas(64, 64);
    const lift = [0, 1, 3, 5, 5, 5][frame];
    officialMark(c, {
      dy: lift >= 3 ? -1 : 0,
      armLeft: -lift,
      armRight: -lift,
      reachLeft: lift >= 3 ? 1 : 0,
      reachRight: lift >= 3 ? 1 : 0,
      notchDepth: Math.max(5, 9 - Math.floor(lift / 2)),
    });
    return c;
  },

  failed(frame) {
    const c = new Canvas(64, 64);
    const sink = Math.min(3, frame);
    officialMark(c, {
      dy: sink,
      bodySquash: 7,
      armLeft: 5,
      armRight: 5,
      legLift: 4,
      notchDepth: 7,
    });
    return c;
  },

  sleeping(frame) {
    const c = new Canvas(64, 64);
    officialMark(c, {
      dy: frame === 1 || frame === 2 ? 1 : 0,
      bodySquash: frame === 1 || frame === 2 ? 11 : 10,
      armLeft: 5,
      armRight: 5,
      legLift: 4,
      notchDepth: 5,
      eye: 'closed',
    });
    drawSleepingZs(c, frame);
    return c;
  },

  'working.typing'(frame) {
    const c = new Canvas(64, 64);
    officialMark(c, {
      armLeft: frame % 2 ? 5 : 3,
      armRight: frame % 2 ? 3 : 5,
      legStep: frame % 2 ? 1 : -1,
    });
    return c;
  },

  'working.reading'(frame) {
    const c = new Canvas(64, 64);
    officialMark(c, {
      armLeft: frame % 3 === 1 ? 3 : 1,
      armRight: frame % 3 === 1 ? 3 : 1,
      innerLegLift: frame === 2 || frame === 5 ? 2 : 0,
      eye: frame === 3 ? 'closed' : 'half',
    });
    return c;
  },

  'working.running'(frame) {
    const c = new Canvas(64, 64);
    const swap = frame % 4 < 2;
    officialMark(c, {
      armLeft: swap ? -5 : 2,
      armRight: swap ? 2 : -5,
      legStep: swap ? -2 : 2,
    });
    return c;
  },

  'working.searching'(frame) {
    const c = new Canvas(64, 64);
    const spread = frame === 1 || frame === 4;
    officialMark(c, {
      armLeft: spread ? -5 : 0,
      armRight: spread ? -5 : 0,
      reachLeft: spread ? 2 : 0,
      reachRight: spread ? 2 : 0,
      outerLegLift: frame === 2 || frame === 5 ? 2 : 0,
      eye: frame === 3 ? 'closed' : 'open',
    });
    return c;
  },

  'working.delegating'(frame) {
    const c = new Canvas(64, 64);
    const swap = frame < 3;
    officialMark(c, {
      armLeft: swap ? -6 : 1,
      armRight: swap ? 1 : -6,
      reachLeft: 2,
      reachRight: 2,
    });
    return c;
  },

  'working.plugging'(frame) {
    const c = new Canvas(64, 64);
    officialMark(c, {
      armLeft: 2,
      armRight: -2 - (frame % 3),
      reachRight: 1 + (frame % 3),
      notchDepth: frame % 3 === 2 ? 7 : 9,
    });
    return c;
  },

  poke(frame) {
    const c = new Canvas(64, 64);
    officialMark(c, {
      bodySquash: [0, 4, 2, -2, 0][frame],
      armLeft: frame === 1 ? 2 : 0,
      armRight: frame === 1 ? 2 : 0,
      legStep: frame === 1 ? 1 : 0,
    });
    return c;
  },
};

const STATES = {
  idle: { frames: 8, fps: 4, loop: true },
  'idle.bubble': { frames: 10, fps: 6, loop: false, returnTo: 'idle' },
  'idle.headphones': { frames: 12, fps: 8, loop: false, returnTo: 'idle' },
  'idle.dance': { frames: 8, fps: 8, loop: false, returnTo: 'idle' },
  thinking: { frames: 6, fps: 8, loop: true },
  working: { frames: 8, fps: 8, loop: true },
  blocked: { frames: 4, fps: 6, loop: true },
  review: { frames: 6, fps: 8, loop: false, hold: 'last' },
  failed: { frames: 5, fps: 6, loop: false, hold: 'last' },
  sleeping: { frames: 4, fps: 4, loop: true },
  'working.typing': { frames: 8, fps: 8, loop: true },
  'working.reading': { frames: 6, fps: 8, loop: true },
  'working.running': { frames: 6, fps: 8, loop: true },
  'working.searching': { frames: 6, fps: 8, loop: true },
  'working.delegating': { frames: 6, fps: 8, loop: true },
  'working.plugging': { frames: 6, fps: 8, loop: true },
  poke: { frames: 5, fps: 8, loop: false, returnTo: 'prev' },
};
const SCALES = [2, 3];

function keyToFile(key) {
  return key.replace(/\./g, '-');
}

function renderFrame(key, frame) {
  return DRAW[key](frame);
}

/**
 * 把状态色描边固化到 PNG，运行时只移动精灵图，不再创建离屏 Canvas。
 * 8 邻域 1px、alpha 217 与旧渲染器的 0.85 opacity 等价。
 */
function renderAssetFrame(key, frame) {
  const source = renderFrame(key, frame);
  const state = key.split('.')[0];
  const outline = STATE_OUTLINE[state];
  if (!outline) return source;

  const out = new Canvas(source.w, source.h);
  const alphaAt = (x, y) => source.get(x, y)[3];
  for (let y = 0; y < source.h; y++) {
    for (let x = 0; x < source.w; x++) {
      if (alphaAt(x, y)) continue;
      let neighbor = false;
      for (let dy = -1; dy <= 1 && !neighbor; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if ((dx || dy) && alphaAt(x + dx, y + dy)) {
            neighbor = true;
            break;
          }
        }
      }
      if (neighbor) out.set(x, y, outline);
    }
  }
  out.blit(source, 0, 0);
  return out;
}

function build({ preview = false } = {}) {
  fs.mkdirSync(path.join(OUT, 'sprites'), { recursive: true });
  const allColors = new Set();
  let files = 0;

  for (const [key, meta] of Object.entries(STATES)) {
    if (!DRAW[key]) throw new Error(`缺少绘制函数: ${key}`);
    const frames = Array.from({ length: meta.frames }, (_, frame) => renderAssetFrame(key, frame));
    const strip = toStrip(frames);
    strip.colorSet().forEach((value) => allColors.add(value));
    for (const scale of SCALES) {
      const up = strip.scale(scale);
      const file = path.join(OUT, 'sprites', `${keyToFile(key)}@${scale}x.png`);
      fs.writeFileSync(file, encodePNG(up.w, up.h, up.data));
      files++;
    }
    if (preview) {
      console.log(`\n── ${key} (${meta.frames}f @ ${meta.fps}fps)`);
      console.log(ascii(frames[Math.min(2, frames.length - 1)]));
    }
  }

  const manifest = {
    schema: 1,
    id: 'claude-clawd',
    name: 'Claude Code Pixel Mark',
    author: 'cc-pet',
    version: '2.5.0',
    license: 'Reference-based integration; Claude is a trademark of Anthropic',
    description: '以 Claude Code 官方极简像素标记为母版的多状态桌面宠物。',
    canvas: { w: 64, h: 64, baseline: BY },
    scales: SCALES,
    palette: allColors.size,
    anchor: { x: CX, y: BY },
    bubbleOffset: { x: 34, y: 8 },
    render: {
      mode: 'css-sprite',
      precomposedOutline: true,
    },
    states: STATES,
    idleActions: {
      schema: 1,
      states: ['idle', 'sleeping'],
      minDelayMs: 3500,
      maxDelayMs: 8500,
      actions: [
        { id: 'bubble', key: 'idle.bubble', weight: 3, cooldownMs: 9000 },
        { id: 'headphones', key: 'idle.headphones', weight: 2, cooldownMs: 14000 },
        { id: 'dance', key: 'idle.dance', weight: 2, cooldownMs: 10000 },
      ],
    },
    glow: { mode: 'none', opacity: 0.85, exclude: ['idle', 'sleeping'] },
  };
  fs.writeFileSync(path.join(OUT, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`\n✓ 生成 ${files} 张 PNG + manifest.json → ui/pets/claude-clawd/`);
  console.log(`  实际色数 ${allColors.size} / 上限 16 ${allColors.size <= 16 ? '✓' : '✗ 超限'}`);
  if (process.argv.includes('--sheet')) contactSheet();
  return allColors.size;
}

function contactSheet() {
  const keys = Object.keys(STATES);
  const cols = Math.max(...keys.map((key) => STATES[key].frames));
  const sheet = new Canvas(cols * 64, keys.length * 64);
  sheet.rect(0, 0, sheet.w, sheet.h, BLACK);
  keys.forEach((key, row) => {
    for (let frame = 0; frame < STATES[key].frames; frame++) {
      sheet.blit(renderAssetFrame(key, frame), frame * 64, row * 64);
    }
    sheet.rect(0, row * 64, sheet.w, 1, Canvas.color('#331811'));
  });
  const up = sheet.scale(2);
  const output = path.join(OUT, 'contact-sheet.png');
  fs.writeFileSync(output, encodePNG(up.w, up.h, up.data));
  console.log(`  总览图 → ${path.relative(ROOT, output)} (行序: ${keys.join(', ')})`);

  // 聚焦 QA：基础待机逐帧，以及各扩展待机动作的代表帧。
  const idleFrames = Array.from({ length: STATES.idle.frames }, (_, frame) => renderFrame('idle', frame));
  writeQaStrip('qa-idle.png', idleFrames);

  const idleActionFrames = [
    renderFrame('idle', 0),
    renderFrame('idle.bubble', 4),
    renderFrame('idle.bubble', 5),
    renderFrame('idle.headphones', 0),
    renderFrame('idle.headphones', 2),
    renderFrame('idle.headphones', 5),
    renderFrame('idle.dance', 2),
    renderFrame('idle.dance', 6),
  ];
  writeQaStrip('qa-idle-actions.png', idleActionFrames);
  fs.rmSync(path.join(OUT, 'qa-directions.png'), { force: true });
}

function writeQaStrip(name, frames) {
  const strip = new Canvas(frames.length * 64, 64);
  strip.rect(0, 0, strip.w, strip.h, BLACK);
  frames.forEach((frame, index) => strip.blit(frame, index * 64, 0));
  const up = strip.scale(3);
  const output = path.join(OUT, name);
  fs.writeFileSync(output, encodePNG(up.w, up.h, up.data));
  console.log(`  QA 图 → ${path.relative(ROOT, output)}`);
}

function ascii(c) {
  const lines = [];
  for (let y = 8; y < 62; y += 2) {
    let line = '';
    for (let x = 2; x < 62; x++) line += c.get(x, y)[3] ? '█' : ' ';
    lines.push(line.replace(/\s+$/, ''));
  }
  return lines.filter((line, i, all) => line.trim() || (i > 0 && all[i - 1].trim())).join('\n');
}

build({ preview: process.argv.includes('--preview') });
