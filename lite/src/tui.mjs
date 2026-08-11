// 终端状态视图。没有 Rust / 没有 GUI 也能立刻看到宠物在动，
// 用来验证 hook 接线是否真的通了。

const ESC = '\x1b[';
const C = {
  dim: (s) => `${ESC}2m${s}${ESC}0m`,
  bold: (s) => `${ESC}1m${s}${ESC}0m`,
  hex: (hex, s) => {
    const n = parseInt(hex.slice(1), 16);
    return `${ESC}38;2;${(n >> 16) & 255};${(n >> 8) & 255};${n & 255}m${s}${ESC}0m`;
  },
};

// 每个状态一张 5 行小脸。剪影必须两两可区分（ART-SPEC §8.1）
const FACES = {
  sleeping: ['        z z', '  ,-------.', ' ( -- -- )', '  `-------\'', '           '],
  idle:     ['   ,-----.  ', '  / o   o \\ ', ' |         |', '  \\_______/ ', '   ^^   ^^  '],
  thinking: ['   . * .    ', '   ,-----.  ', '  / o   o \\ ', '  \\_______/ ', '   ^^   ^^  '],
  working:  ['   ,-----.  ', '=</ o   o \\>=', ' |         |', '  \\_______/ ', '  ^^     ^^ '],
  blocked:  ['      !     ', '   ,-----.  ', '  / O   O \\ ', '  \\_______/ ', '   ^^   ^^  '],
  review:   ['  [#####]   ', '   \\ v /    ', '  / o   o \\ ', '  \\_______/ ', '            '],
  failed:   ['      ~ ~   ', '  ,--------.', ' ( x    x  )', '  `--------\'', '            '],
};

const SUB_LABEL = {
  reading: '读文件', typing: '写代码', running: '跑命令',
  searching: '搜网络', delegating: '派子代理', plugging: 'MCP', compacting: '压缩上下文',
};

export function render(snap, { events = [], port, token } = {}) {
  const out = [];
  const face = FACES[snap.state] || FACES.idle;
  const col = snap.color;

  out.push('');
  out.push(C.bold('  CC-Pet lite') + C.dim(`   127.0.0.1:${port}  ·  hook 就绪`));
  out.push('');

  // 宠物 + 右侧状态
  const info = [
    C.hex(col, C.bold(snap.state.toUpperCase())) + (snap.sub ? C.dim(` · ${SUB_LABEL[snap.sub] || snap.sub}`) : ''),
    snap.winner
      ? C.dim(`会话 ${snap.winner.name}`) + (snap.winner.source === 'transcript' ? C.dim('  [文件推导]') : '')
      : C.dim('无活跃会话'),
    snap.winner?.tool ? C.dim(`工具 ${snap.winner.tool}`) : '',
    C.dim(`已保持 ${fmt(snap.elapsedMs)}`),
    snap.winner?.message ? C.hex(col, snap.winner.message.slice(0, 44)) : '',
  ];
  face.forEach((line, i) => out.push('  ' + C.hex(col, line) + '   ' + (info[i] || '')));
  out.push('');

  // 队列点 + 会话表
  const dots = snap.sessions.map((s) => C.hex(s.color, '●')).join(' ') || C.dim('·');
  out.push('  ' + dots + C.dim(`   ${snap.sessions.length} 个会话`));
  out.push('');
  if (snap.sessions.length) {
    out.push(C.dim('  项目              状态       时长     子代理'));
    for (const s of snap.sessions.slice(0, 6)) {
      out.push(
        '  ' + pad(s.name, 18) +
        C.hex(s.color, pad(s.state, 11)) +
        C.dim(pad(fmt(s.elapsedMs), 9)) +
        C.dim(s.subagents ? String(s.subagents) : '-')
      );
    }
    out.push('');
  }

  // 事件流
  out.push(C.dim('  最近 hook 事件'));
  const tail = events.slice(-8);
  if (!tail.length) out.push(C.dim('    （等待 Claude Code 触发事件…）'));
  for (const e of tail)
    out.push(
      C.dim(`    ${e.t}  `) +
      C.dim(e.src === 'file' ? '[文件] ' : '[hook] ') +
      C.hex(e.src === 'file' ? '#FBBF24' : '#7DD3FC', pad(e.event, 20)) +
      C.dim(e.detail || '')
    );
  out.push('');
  out.push(C.dim('  Ctrl-C 退出  ·  cc-pet doctor 诊断  ·  cc-pet replay 自测'));

  return out.join('\n');
}

export function paint(str) {
  process.stdout.write(`${ESC}H${ESC}2J${ESC}3J` + str + '\n');
}

function pad(s, n) { s = String(s ?? ''); return s.length >= n ? s.slice(0, n - 1) + ' ' : s + ' '.repeat(n - s.length); }
function fmt(ms) {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;
}
