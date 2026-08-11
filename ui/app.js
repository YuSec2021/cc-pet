import { PetRenderer, STATE_COLOR } from './renderer.js';
import {
  activeTasks,
  activityLabel,
  overlayHeight,
  stateLabel,
} from './task-bubble.js';

const $ = (id) => document.getElementById(id);
const petEl = $('pet');

// Tauri 环境下用 IPC，浏览器里退化成轮询 /state（方便不装 Rust 也能开发 UI）
const tauri = globalThis.__TAURI__;
const invoke = tauri?.core?.invoke;

const renderer = new PetRenderer($('petCanvas'), {
  petUrl: new URLSearchParams(location.search).get('pet') || './pets/claude-clawd',
  spriteElement: $('petSprite'),
  spriteViewport: $('petSpriteViewport'),
  reduceMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
});

// 与 src-tauri/src/options.rs 的字段一一对应（Rust 侧是 snake_case）
let opts = { mini: false, only_blocked: false, paused: false };
let snap = null;

await renderer.load();
renderer.start();

// ── 状态订阅 ────────────────────────────────────────────
function apply(s) {
  snap = s;
  renderer.setState(s.state, s.sub);
  const color = STATE_COLOR[s.state];

  $('mini').style.background = color;
  $('mini').style.color = color;

  // 队列点
  const dots = $('dots');
  dots.innerHTML = '';
  const shown = s.sessions.slice(0, 6);
  for (const x of shown) {
    const i = document.createElement('i');
    i.style.background = x.color;
    i.title = `${x.name} · ${x.state}`;
    dots.appendChild(i);
  }
  if (s.sessions.length > 6) {
    const b = document.createElement('b');
    b.textContent = `+${s.sessions.length - 6}`;
    dots.appendChild(b);
  }

  // subagent 角标
  const n = s.winner?.subagents || 0;
  $('sub').style.display = n ? 'block' : 'none';
  $('sub').textContent = n;

  // Codex Pet 风格任务胶囊：工作状态常驻，多任务可折叠。
  renderBubble(s);

  // 可见性：paused 完全隐藏；only_blocked 只在需要人的时候浮出来
  const hidden = opts.paused || (opts.only_blocked && s.state !== 'blocked');
  petEl.classList.toggle('mini', opts.mini);
  document.body.style.visibility = hidden ? 'hidden' : 'visible';
  renderer.setVisible(!hidden && !document.hidden);

  reportHit(hidden);
}

// 把"实际可点击区域"报给原生层做命中测试。
// 窗口比宠物大得多，剩下的区域必须鼠标穿透，否则会挡住下面的编辑器。
let lastHit = '';
function reportHit(hidden = false) {
  if (!invoke) return;
  let rect = { x: 0, y: 0, w: 0, h: 0 };
  if (!hidden) {
    const r = petEl.getBoundingClientRect();
    let [x0, y0, x1, y1] = [r.left, r.top, r.right, r.bottom];
    const b = $('bubble');
    if (b.classList.contains('on')) {            // 气泡可见时也要能点
      const br = b.getBoundingClientRect();
      x0 = Math.min(x0, br.left);  y0 = Math.min(y0, br.top);
      x1 = Math.max(x1, br.right); y1 = Math.max(y1, br.bottom);
    }
    rect = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }
  const key = JSON.stringify(rect);
  if (key === lastHit) return;
  lastHit = key;
  invoke('set_hit_rect', { rect }).catch(() => {});
}

let expanded = false;

function renderBubble(s) {
  const b = $('bubble');
  const tasks = activeTasks(s.sessions);
  if (tasks.length < 2) expanded = false;

  b.replaceChildren();
  b.classList.toggle('on', tasks.length > 0);
  b.classList.toggle('stacked', tasks.length > 1 && !expanded);
  b.classList.toggle('expanded', tasks.length > 1 && expanded);

  if (!tasks.length) {
    resizeOverlay(130);
    requestAnimationFrame(() => reportHit());
    return;
  }

  const card = document.createElement('div');
  card.className = 'task-card';

  if (expanded) {
    const header = document.createElement('div');
    header.className = 'task-list-header';
    const summary = document.createElement('span');
    summary.textContent = `${tasks.length} 个进行中的任务`;
    const toggle = document.createElement('button');
    toggle.className = 'task-toggle';
    toggle.type = 'button';
    toggle.textContent = '收起';
    toggle.addEventListener('click', (event) => {
      event.stopPropagation();
      expanded = false;
      renderBubble(snap);
    });
    header.append(summary, toggle);
    card.appendChild(header);

    const list = document.createElement('div');
    list.className = 'task-list';
    for (const task of tasks.slice(0, 5)) list.appendChild(taskRow(task));
    card.appendChild(list);
    if (tasks.length > 5) {
      const more = document.createElement('div');
      more.className = 'task-more';
      more.textContent = `还有 ${tasks.length - 5} 个任务`;
      card.appendChild(more);
    }
  } else {
    const task = s.winner && tasks.find((x) => x.id === s.winner.id) || tasks[0];
    card.appendChild(taskRow(task, tasks.length));
    if (tasks.length > 1) {
      card.title = `展开 ${tasks.length} 个任务`;
      card.addEventListener('click', () => {
        expanded = true;
        renderBubble(snap);
      });
    }
  }

  b.appendChild(card);
  resizeOverlay(overlayHeight(tasks.length, expanded));
  requestAnimationFrame(() => reportHit());
}

function taskRow(task, count = 1) {
  const row = document.createElement('button');
  row.type = 'button';
  row.className = 'task-row';
  row.dataset.sessionId = task.id;
  row.title = `${task.name} · ${activityLabel(task)}`;

  const dot = document.createElement('span');
  dot.className = 'task-dot';
  dot.style.color = task.color || STATE_COLOR[task.state];
  dot.style.background = task.color || STATE_COLOR[task.state];

  const copy = document.createElement('span');
  copy.className = 'task-copy';
  const titleLine = document.createElement('span');
  titleLine.className = 'task-title-line';
  const title = document.createElement('span');
  title.className = 'task-title';
  title.textContent = task.name || 'Claude Code';
  const state = document.createElement('span');
  state.className = 'task-state';
  state.textContent = stateLabel(task.state);
  titleLine.append(title, state);
  const activity = document.createElement('span');
  activity.className = 'task-activity';
  activity.textContent = activityLabel(task);
  copy.append(titleLine, activity);

  const end = document.createElement('span');
  end.className = 'task-end';
  if (count > 1) {
    const badge = document.createElement('span');
    badge.className = 'task-count';
    badge.textContent = `+${count - 1}`;
    end.appendChild(badge);
  }

  row.append(dot, copy);
  if (end.childElementCount) row.appendChild(end);
  row.addEventListener('click', (event) => {
    if (count > 1 && !expanded) return;
    event.stopPropagation();
    activateTask(task);
  });
  return row;
}

function activateTask(task) {
  invoke?.('activate_session', { sessionId: task.id });
  if (task.state === 'review' || task.state === 'failed') {
    invoke?.('acknowledge', { sessionId: task.id }).catch(() => {});
  }
}

let lastOverlayHeight = 0;
function resizeOverlay(height) {
  if (!invoke || height === lastOverlayHeight) return;
  lastOverlayHeight = height;
  invoke('set_overlay_height', { height }).catch(() => {});
}

// ── 交互（DESIGN.md §5.1）────────────────────────────────
let drag = null;
petEl.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  e.preventDefault();
  drag = {
    x: e.screenX,
    y: e.screenY,
    lastX: e.screenX,
    lastY: e.screenY,
    dx: 0,
    dy: 0,
    raf: null,
    pointerId: e.pointerId,
    moved: false,
  };
  try { petEl.setPointerCapture(e.pointerId); } catch {}
});
petEl.addEventListener('pointermove', (e) => {
  if (!drag || e.pointerId !== drag.pointerId) return;
  const d = drag;
  if (!d.moved && Math.abs(e.screenX - d.x) + Math.abs(e.screenY - d.y) > 3) {
    d.moved = true;
  }
  if (d.moved) {
    e.preventDefault();
    d.dx += e.screenX - d.lastX;
    d.dy += e.screenY - d.lastY;
    queueWindowMove(d);
  }
  d.lastX = e.screenX;
  d.lastY = e.screenY;
});
petEl.addEventListener('pointerup', (e) => {
  const d = drag;
  try {
    if (petEl.hasPointerCapture(e.pointerId)) petEl.releasePointerCapture(e.pointerId);
  } catch {}
  if (d?.raf != null) {
    cancelAnimationFrame(d.raf);
    d.raf = null;
    flushWindowMove(d);
  }
  if (d && !d.moved) {
    invoke?.('activate_session', { sessionId: snap?.winner?.id ?? null });
    // review / failed 是"看一眼就该消掉"的提示，点了就别再占着宠物
    if (snap?.state === 'review' || snap?.state === 'failed') {
      invoke?.('acknowledge', { sessionId: snap?.winner?.id ?? null }).catch(() => {});
    }
    renderer.setState(renderer.state, renderer.sub);        // 触发 poke
  }
  drag = null;
});

function queueWindowMove(d) {
  if (!invoke || d.raf != null) return;
  d.raf = requestAnimationFrame(() => {
    d.raf = null;
    flushWindowMove(d);
  });
}

function flushWindowMove(d) {
  const dx = d.dx;
  const dy = d.dy;
  d.dx = 0;
  d.dy = 0;
  if (dx || dy) invoke?.('move_window_by', { dx, dy }).catch(() => {});
}
petEl.addEventListener('dblclick', () => { opts.mini = !opts.mini; if (snap) apply(snap); });
// 右键菜单是 M2 的内容；M1 先只阻止系统菜单弹出
petEl.addEventListener('contextmenu', (e) => e.preventDefault());

petEl.addEventListener('pointerenter', () => {
  const w = snap?.winner;
  if (!w) return;
  $('tip').textContent = `${w.name} · ${w.state}${w.tool ? ' · ' + w.tool : ''} · ${fmt(w.elapsedMs)}`;
  $('tip').classList.add('on');
});
petEl.addEventListener('pointerleave', () => $('tip').classList.remove('on'));

document.addEventListener('visibilitychange', () => renderer.setVisible(!document.hidden));

// ── 数据源 ──────────────────────────────────────────────
if (tauri) {
  tauri.event.listen('pet://state', (e) => apply(e.payload));
  invoke('get_state').then(apply).catch(() => {});
  // 菜单栏勾选项的变化会通过这个事件推下来
  tauri.event.listen('pet://options', (e) => { opts = { ...opts, ...e.payload }; if (snap) apply(snap); });
  invoke('get_options').then((o) => { opts = { ...opts, ...o }; if (snap) apply(snap); }).catch(() => {});
} else {
  // 浏览器开发模式：轮询 cc-pet-lite 的 /state
  const poll = async () => {
    for (const url of ['/state', ...[47632, 47633, 47634].map((p) => `http://127.0.0.1:${p}/state`)]) {
      try {
        const r = await fetch(url, { signal: AbortSignal.timeout(500) });
        if (r.ok) return apply(await r.json());
      } catch { /* 试下一个端口 */ }
    }
  };
  poll();
  setInterval(poll, 400);
}

function fmt(ms) {
  const s = Math.floor(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;
}
