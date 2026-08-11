// 宠物包校验器（ART-SPEC §5.2）。社区做宠物时用它自查。
import fs from 'node:fs';
import path from 'node:path';
import { readPNGSize, decodePNG } from '../../tools/png.mjs';

const REQUIRED = ['idle', 'thinking', 'working', 'blocked', 'review', 'failed', 'sleeping'];

export function validatePet(dir) {
  const errors = [], warnings = [];
  const mf = path.join(dir, 'manifest.json');
  if (!fs.existsSync(mf)) return { ok: false, errors: [`缺少 manifest.json: ${mf}`], warnings };

  let m;
  try { m = JSON.parse(fs.readFileSync(mf, 'utf8')); }
  catch (e) { return { ok: false, errors: [`manifest.json 不是合法 JSON: ${e.message}`], warnings }; }

  if (m.schema !== 1) errors.push(`schema 必须为 1，实际 ${m.schema}`);
  if (!/^[a-z0-9-]{2,32}$/.test(m.id || '')) errors.push(`id 不合法: ${m.id}`);
  if (m.id !== path.basename(dir)) errors.push(`id (${m.id}) 必须与目录名 (${path.basename(dir)}) 一致`);
  if (!m.license) warnings.push('未声明 license，官方仓库不会收录');

  const cw = m.canvas?.w ?? 64, ch = m.canvas?.h ?? 64;
  const scales = m.scales?.length ? m.scales : [2];
  if (!scales.includes(2)) errors.push('必须提供 @2x');
  if (m.palette != null && m.palette > 16) warnings.push(`色数 ${m.palette} 超过 ART-SPEC 的 16 色上限`);
  if (m.anchor && m.anchor.y > ch) errors.push(`anchor.y (${m.anchor.y}) 超出画布高度 ${ch}`);

  for (const k of REQUIRED)
    if (!m.states?.[k]) errors.push(`缺少必需状态: ${k}`);

  for (const [key, st] of Object.entries(m.states || {})) {
    if (!(st.frames >= 1 && st.frames <= 16)) errors.push(`${key}.frames 必须在 1–16，实际 ${st.frames}`);
    if (!(st.fps >= 1 && st.fps <= 24)) {
      if (st.fps > 24) warnings.push(`${key}.fps ${st.fps} 超过 24，运行时会被夹到 24`);
      else errors.push(`${key}.fps 不合法: ${st.fps}`);
    }
    for (const s of scales) {
      const f = path.join(dir, 'sprites', `${key.replace(/\./g, '-')}@${s}x.png`);
      if (!fs.existsSync(f)) { errors.push(`缺少 sprite: ${path.relative(dir, f)}`); continue; }
      try {
        const { w, h } = readPNGSize(fs.readFileSync(f));
        const expW = cw * s * st.frames, expH = ch * s;
        if (w !== expW || h !== expH)
          errors.push(`${path.relative(dir, f)} 尺寸 ${w}×${h}，期望 ${expW}×${expH}（${st.frames} 帧 × ${cw * s}px）`);
      } catch (e) { errors.push(`${path.relative(dir, f)} 读取失败: ${e.message}`); }
    }
  }

  // ART-SPEC §8.1：七个必需状态的剪影必须两两可区分
  try {
    silhouetteCheck(dir, m, scales, warnings, errors);
  } catch (e) {
    warnings.push(`剪影检查跳过: ${e.message}`);
  }

  return { ok: errors.length === 0, errors, warnings, manifest: m };
}

/**
 * 剪影可区分度检查。
 *
 * ART-SPEC §8.1 写着「七个状态的剪影必须两两可区分 —— 不依赖颜色也能辨识」，
 * 但在此之前没有任何东西守着这条：validate 只查尺寸、帧数、色数上限，
 * 所以一只所有状态长得一模一样的宠物照样能通过。
 *
 * 做法：取每个必需状态的**代表帧**，比对 alpha 掩码的 IoU（交并比）。
 * IoU 越接近 1 说明轮廓越像。用户是余光扫一眼，轮廓撞车就等于状态不可读。
 *
 * 代表帧的选法很关键：
 *   - loop:false 的状态（review / failed）播完会**定格在最后一帧**，
 *     用户绝大多数时间看到的是那一帧，所以比最后一帧
 *   - loop:true 的状态取第 0 帧即可
 * 一开始一律取第 0 帧，会把"动画后期才举起包裹"的 review 误判成和 idle 撞车。
 */
const IOU_ERROR = 0.97;    // 几乎完全相同
const IOU_WARN = 0.90;     // 相似到余光分不出

function silhouetteCheck(dir, m, scales, warnings, errors) {
  const scale = scales.includes(2) ? 2 : scales[0];
  const cw = (m.canvas?.w ?? 64) * scale;

  const masks = new Map();
  for (const key of REQUIRED) {
    const st = m.states?.[key];
    if (!st) continue;
    const f = path.join(dir, 'sprites', `${key.replace(/\./g, '-')}@${scale}x.png`);
    if (!fs.existsSync(f)) continue;
    const img = decodePNG(fs.readFileSync(f));

    // 定格型状态比最后一帧（那才是用户长时间看到的），循环型比第 0 帧
    const idx = st.loop === false ? Math.max(0, (st.frames ?? 1) - 1) : 0;
    const x0 = idx * cw;
    if (x0 + cw > img.w) continue;

    const mask = new Uint8Array(cw * img.h);
    for (let y = 0; y < img.h; y++)
      for (let x = 0; x < cw; x++)
        mask[y * cw + x] = img.data[(y * img.w + x0 + x) * 4 + 3] > 8 ? 1 : 0;
    masks.set(key, mask);
  }

  const pairs = [];
  const keys = [...masks.keys()];
  for (let i = 0; i < keys.length; i++) {
    for (let j = i + 1; j < keys.length; j++) {
      const a = masks.get(keys[i]), b = masks.get(keys[j]);
      let inter = 0, union = 0;
      for (let k = 0; k < a.length; k++) {
        if (a[k] || b[k]) union++;
        if (a[k] && b[k]) inter++;
      }
      if (union) pairs.push({ a: keys[i], b: keys[j], iou: inter / union });
    }
  }

  const same = pairs.filter((p) => p.iou >= IOU_ERROR);
  const close = pairs.filter((p) => p.iou >= IOU_WARN && p.iou < IOU_ERROR);

  for (const p of same)
    errors.push(
      `剪影几乎相同: ${p.a} vs ${p.b}（IoU ${p.iou.toFixed(3)}）—— ` +
      `ART-SPEC §8.1 要求状态不依赖颜色也能辨识，撞轮廓等于这两个状态不可读`);
  for (const p of close)
    warnings.push(`剪影偏像: ${p.a} vs ${p.b}（IoU ${p.iou.toFixed(3)}），余光可能分不出`);
}
