#!/usr/bin/env node
// cc-pet-lite —— 纯 Node，无需 Rust 工具链即可验证 hook 接线是否跑通。
//
//   cc-pet install [--project] [--detail]   注入 hooks 到 settings.json
//   cc-pet uninstall [--project]            移除
//   cc-pet daemon [--detail]                启动接收端 + 终端状态视图
//   cc-pet doctor                           诊断
//   cc-pet replay                           向运行中的 daemon 回放一段事件流（自测）
//   cc-pet validate <petDir>                校验宠物包

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Arbiter } from '../src/arbiter.mjs';
import { createServer } from '../src/server.mjs';
import { render, paint } from '../src/tui.mjs';
import { validatePet } from '../src/validate.mjs';
import {
  settingsPath, readSettings, writeSettings, applyHooks, removeHooks,
  installedEvents, loadToken, HOME_DIR,
  PORT_CANDIDATES, DEFAULT_PORT, configuredPort, saveConfiguredPort, probePort, hookUrl,
} from '../src/settings.mjs';
import { M1_EVENTS } from '../src/states.mjs';
import { transcriptRoots, findTranscripts, tailRecords, classify } from '../src/discover.mjs';
import { TranscriptWatcher } from '../src/transcript.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const argv = process.argv.slice(2);
const cmd = argv[0];
const has = (f) => argv.includes(f);
const scope = has('--project') ? 'project' : 'user';

const ok = (s) => console.log(`\x1b[32m✓\x1b[0m ${s}`);
const warn = (s) => console.log(`\x1b[33m!\x1b[0m ${s}`);
const bad = (s) => console.log(`\x1b[31m✗\x1b[0m ${s}`);
const dim = (s) => `\x1b[2m${s}\x1b[0m`;

const COMMANDS = {
  async install() {
    const file = settingsPath(scope);
    const token = loadToken();

    // 只注册一个端口。多注册的必然连接失败，而 Claude Code 会把失败打印到终端。
    const port = (await probePort()) ?? configuredPort();
    if (!(await probePort([port]))) {
      warn(`端口 ${port} 当前被占用，仍按它写入；启动 daemon 前请先释放`);
    }
    saveConfiguredPort(port);

    const before = readSettings(file);
    const after = applyHooks(before, token, port);
    const backup = writeSettings(file, after);
    fs.writeFileSync(file, JSON.stringify(after, null, 2) + '\n');

    ok(`已注入 ${M1_EVENTS.length} 个 hook 事件 → ${file}`);
    if (backup) console.log(dim(`  备份: ${path.basename(backup)}`));
    console.log(dim(`  端口: ${port}（单端口，避免终端刷 ECONNREFUSED）   token: ${token.slice(0, 8)}…`));
    console.log(dim(`  事件: ${M1_EVENTS.join(', ')}`));
    console.log(`\n下一步: ${dim('cc-pet daemon')} 然后在任意项目里跑一次 Claude Code。`);
  },

  uninstall() {
    const file = settingsPath(scope);
    if (!fs.existsSync(file)) return warn(`没有 ${file}，无需清理`);
    const before = readSettings(file);
    const after = removeHooks(before);
    const backup = writeSettings(file, after);
    fs.writeFileSync(file, JSON.stringify(after, null, 2) + '\n');
    ok(`已从 ${file} 移除 CC-Pet hooks`);
    if (backup) console.log(dim(`  备份: ${path.basename(backup)}`));
  },

  async daemon() {
    const token = loadToken();
    const arb = new Arbiter(Date.now, { showToolDetail: has('--detail'), autoTick: true });
    const events = [];

    // 注意：draw 必须在任何可能同步回调的东西之前声明。
    // TranscriptWatcher.start() 会同步 scan → adopt → onEvent，
    // 之前 draw 声明在下面，一启动就是 TDZ 报错。
    let dirty = true;
    const draw = () => { dirty = true; };

    const pushEvent = (event, detail, src) => {
      events.push({ t: new Date().toTimeString().slice(0, 8), event, detail: detail || '', src });
      if (events.length > 50) events.shift();
      draw();
    };

    const server = createServer(arb, {
      token,
      onEvent: (event, p) =>
        pushEvent(event, p.tool_name || p.notification_type || p.agent_type, 'hook'),
    });

    const port = await server.listenAny();
    if (port !== configuredPort()) {
      warn(`实际监听 ${port}，但 settings.json 里注册的是 ${configuredPort()} —— hook 打不进来，请重跑 cc-pet install`);
    }

    // transcript 通道：Claude Code Desktop / Cowork 不触发 hooks，只能从会话 JSONL 反推。
    // --no-transcript 可以关掉，只用 hook 通道。
    let watcher = null;
    if (!has('--no-transcript')) {
      watcher = new TranscriptWatcher({
        onEvent: (event, payload) => {
          const r = arb.ingest(event, payload);
          if (r?.ignored) return;                 // 该会话已被 hook 通道接管
          pushEvent(event, payload.tool_name || payload.agent_type, 'file');
        },
      });
      watcher.start();
    }

    arb.onChange(draw);
    // Arbiter 自己按需定时（autoTick），这里只负责刷新"已保持 Xs"的读数
    setInterval(draw, 1000).unref?.();
    setInterval(() => {
      if (!dirty) return;
      dirty = false;
      paint(render(arb.snapshot(), { events, port, token }));
    }, 120);
    draw();

    process.on('SIGINT', () => { console.log('\n再见。'); process.exit(0); });
  },

  doctor() {
    let fail = 0;
    console.log('');

    // 1. settings.json
    for (const sc of ['user', 'project']) {
      const file = settingsPath(sc);
      if (!fs.existsSync(file)) { console.log(dim(`  ${sc}: 无 ${file}`)); continue; }
      let s;
      try { s = readSettings(file); } catch (e) { bad(e.message); fail++; continue; }
      const evs = installedEvents(s);
      if (!evs.length) { console.log(dim(`  ${sc}: 未安装 CC-Pet hooks`)); continue; }
      const missing = M1_EVENTS.filter((e) => !evs.includes(e));
      if (missing.length) { warn(`${sc}: 已装 ${evs.length}/${M1_EVENTS.length} 个事件，缺 ${missing.join(', ')} — 重跑 cc-pet install`); }
      else ok(`${sc}: ${evs.length} 个 hook 事件已注册 (${file})`);
    }

    // 2. token
    const tf = path.join(HOME_DIR, 'token');
    if (fs.existsSync(tf)) {
      const mode = (fs.statSync(tf).mode & 0o777).toString(8);
      mode === '600' ? ok(`token 文件权限 0600`) : warn(`token 文件权限 0${mode}，建议 chmod 600 ${tf}`);
    } else { warn('还没有 token，运行 cc-pet install 会生成'); }

    // 3. daemon 是否在跑
    Promise.any([configuredPort(), ...PORT_CANDIDATES].map((p) =>
      fetch(`http://127.0.0.1:${p}/health`, { signal: AbortSignal.timeout(800) })
        .then((r) => r.json().then((j) => ({ p, j })))
    )).then(({ p, j }) => {
      ok(`daemon 在线 :${p}  当前状态 ${j.state}`);
      finish();
    }).catch(() => {
      warn('daemon 未运行 — 这不会影响 Claude Code（HTTP hook 连接失败是非阻塞错误），但宠物不会动');
      finish();
    });

    // 4. 宠物包
    function finish() {
      const petDir = path.join(ROOT, 'ui', 'pets', 'claude-clawd');
      if (fs.existsSync(petDir)) {
        const r = validatePet(petDir);
        r.ok ? ok(`宠物包 claude-clawd 校验通过 (${Object.keys(r.manifest.states).length} 个状态)`)
             : (bad(`宠物包 claude-clawd 校验失败:\n    ${r.errors.join('\n    ')}`), fail++);
        r.warnings.forEach((w) => warn(w));
      } else warn('未找到 ui/pets/claude-clawd，运行 node tools/gen-sprites.mjs 生成');

      console.log('');
      process.exit(fail ? 1 : 0);
    }
  },

  async replay() {
    const token = loadToken();
    let port = null;
    for (const p of [configuredPort(), ...PORT_CANDIDATES]) {
      try {
        const r = await fetch(`http://127.0.0.1:${p}/health`, { signal: AbortSignal.timeout(600) });
        if (r.ok) { port = p; break; }
      } catch { /* 试下一个 */ }
    }
    if (!port) return bad('daemon 没在跑。先开一个终端执行 cc-pet daemon');

    const SID = 'replay-' + Math.random().toString(16).slice(2, 8);
    const SID2 = 'replay2-' + Math.random().toString(16).slice(2, 8);
    const cwd1 = '/Users/you/code/cc-pet', cwd2 = '/Users/you/code/api-server';
    const script = [
      [0,    'SessionStart',       { session_id: SID,  cwd: cwd1 }],
      [900,  'UserPromptSubmit',   { session_id: SID }],
      [2000, 'PreToolUse',         { session_id: SID,  tool_name: 'Glob' }],
      [2800, 'PreToolUse',         { session_id: SID,  tool_name: 'Read' }],
      [3800, 'PreToolUse',         { session_id: SID,  tool_name: 'Edit' }],
      [4600, 'SessionStart',       { session_id: SID2, cwd: cwd2 }],
      [4800, 'UserPromptSubmit',   { session_id: SID2 }],
      [5400, 'PreToolUse',         { session_id: SID2, tool_name: 'Bash' }],
      [6200, 'PreToolUse',         { session_id: SID,  tool_name: 'Task' }],
      [6400, 'SubagentStart',      { session_id: SID,  agent_type: 'Explore' }],
      [8000, 'SubagentStop',       { session_id: SID,  agent_type: 'Explore' }],
      [8600, 'PreToolUse',         { session_id: SID,  tool_name: 'Bash' }],
      [9400, 'PermissionRequest',  { session_id: SID,  tool_name: 'Bash', tool_input: { command: 'rm -rf ./dist' } }],
      [13000,'PreToolUse',         { session_id: SID,  tool_name: 'Bash' }],
      [13800,'PostToolUseFailure', { session_id: SID,  tool_name: 'Bash' }],
      [14400,'PostToolUseFailure', { session_id: SID,  tool_name: 'Bash' }],
      [15000,'PostToolUseFailure', { session_id: SID,  tool_name: 'Bash' }],
      [18000,'UserPromptSubmit',   { session_id: SID }],
      [19000,'PreToolUse',         { session_id: SID,  tool_name: 'Write' }],
      [20500,'Stop',               { session_id: SID2, last_assistant_message: '测试全绿，已提交。' }],
      [22000,'Stop',               { session_id: SID,  last_assistant_message: '改了 7 个文件。' }],
      [26000,'SessionEnd',         { session_id: SID2 }],
      [28000,'SessionEnd',         { session_id: SID }],
    ];

    console.log(dim(`向 :${port} 回放 ${script.length} 个事件（约 28 秒），去另一个终端看 daemon 的画面。\n`));
    for (const [ms, ev, body] of script) {
      setTimeout(async () => {
        await fetch(`http://127.0.0.1:${port}/h/${token}/${ev}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }).catch(() => {});
        console.log(dim(`  ${String(ms).padStart(6)}ms  `) + ev);
      }, ms);
    }
    setTimeout(() => console.log('\n' + dim('回放结束。')), 28500);
  },

  validate() {
    const dir = path.resolve(argv[1] || path.join(ROOT, 'ui', 'pets', 'claude-clawd'));
    const r = validatePet(dir);
    console.log('');
    r.errors.forEach(bad);
    r.warnings.forEach(warn);
    if (r.ok) ok(`${path.basename(dir)} 通过校验 · ${Object.keys(r.manifest.states).length} 个状态 · ${r.manifest.palette} 色`);
    console.log('');
    process.exit(r.ok ? 0 : 1);
  },

  /**
   * 探测本机可用的状态源。
   * 用来判断：hook 通道在你的环境里到底通不通，以及有没有 transcript 备用通道。
   */
  probe() {
    console.log('');
    console.log('── 1. hook 通道 ───────────────────────────────────');
    let anyHook = false;
    for (const sc of ['user', 'project']) {
      const file = settingsPath(sc);
      if (!fs.existsSync(file)) continue;
      try {
        const evs = installedEvents(readSettings(file));
        if (evs.length) { ok(`${sc}: ${evs.length} 个事件已注册 ${dim(file)}`); anyHook = true; }
      } catch (e) { bad(e.message); }
    }
    if (!anyHook) warn('settings.json 里没有 CC-Pet 的 hooks —— 先跑 cc-pet install');
    else {
      console.log(dim('  注意：Claude Code Desktop / Cowork 不会触发这些 hooks。'));
      console.log(dim('  只有命令行版的 claude 会。见 anthropics/claude-code#63360'));
    }

    console.log('');
    console.log('── 2. transcript 通道（Desktop 的备用状态源）─────────');
    const roots = transcriptRoots();
    if (!roots.length) {
      bad('没找到任何会话记录目录');
      console.log(dim('  找过：~/.claude/projects、$TMPDIR/claude-hostloop-*、~/Library/Application Support/Claude'));
    }

    const now = Date.now();
    let newest = null;
    for (const r of roots) {
      const ts = findTranscripts(r.dir);
      if (!ts.length) { console.log(dim(`  [${r.label}] ${r.dir} —— 空`)); continue; }
      const fresh = ts.filter((t) => now - t.mtime < 24 * 3600 * 1000);
      ok(`[${r.label}] ${ts.length} 个会话，24h 内活跃 ${fresh.length} 个 ${dim(r.why)}`);
      console.log(dim(`     ${r.dir}`));
      for (const t of ts.slice(0, 3)) {
        const recs = tailRecords(t.file, { keep: 6 });
        const c = recs.map(classify).filter(Boolean).at(-1);
        console.log(dim(
          `     · ${path.basename(t.file).slice(0, 12)}…  ${ago(now - t.mtime)}前  ` +
          `${(t.size / 1024).toFixed(0)}KB  最后=${c ? c.kind + (c.tool ? '(' + c.tool + ')' : '') : '解析不出'}`
        ));
        if (c?.cwd) console.log(dim(`       cwd=${c.cwd}`));
      }
      if (!newest || ts[0].mtime > newest.mtime) newest = ts[0];
    }

    console.log('');
    console.log('── 3. 结论 ────────────────────────────────────────');
    if (newest && now - newest.mtime < 10 * 60 * 1000) {
      ok('transcript 通道可用：10 分钟内有会话在写盘，可以据此推导状态');
      console.log(dim(`  最新: ${newest.file}`));
      console.log(`\n看它实时变化: ${dim('cc-pet probe --watch')}`);
    } else if (newest) {
      warn(`transcript 通道存在但不活跃（最近一次 ${ago(now - newest.mtime)}前）`);
      console.log(dim('  去 Claude Code 里发一条消息，再跑一次 probe'));
    } else {
      bad('两条通道都不可用');
    }
    console.log('');

    if (has('--watch') && newest) watchTranscript(newest.file);
  },

  urls() {
    const token = loadToken();
    const port = configuredPort();
    console.log(JSON.stringify(
      Object.fromEntries(M1_EVENTS.map((e) => [e, hookUrl(token, e, port)])), null, 2));
  },
};

function ago(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}秒`;
  if (s < 3600) return `${Math.round(s / 60)}分钟`;
  if (s < 86400) return `${Math.round(s / 3600)}小时`;
  return `${Math.round(s / 86400)}天`;
}

/** 实时 tail 一个 transcript，把每条新记录翻译成"宠物会显示什么" */
function watchTranscript(file) {
  console.log(`盯着 ${dim(path.basename(file))}，去 Claude Code 里发条消息试试。Ctrl-C 退出。\n`);
  let offset = fs.statSync(file).size;
  const seen = new Set();

  const pump = () => {
    let st;
    try { st = fs.statSync(file); } catch { return; }
    if (st.size <= offset) { offset = Math.min(offset, st.size); return; }
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(st.size - offset);
    fs.readSync(fd, buf, 0, buf.length, offset);
    fs.closeSync(fd);
    offset = st.size;

    for (const line of buf.toString('utf8').split('\n')) {
      if (!line.trim()) continue;
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      const c = classify(rec);
      if (!c || seen.has(rec.uuid)) continue;
      if (rec.uuid) seen.add(rec.uuid);
      const t = new Date().toTimeString().slice(0, 8);
      const guess = {
        prompt: 'thinking', user_message: 'thinking', thinking: 'thinking',
        tool_use: 'working', tool_result: 'working（工具返回）',
        assistant_text: 'review?（回合可能结束）',
      }[c.kind] || '—';
      console.log(
        `${dim(t)}  ${String(c.kind).padEnd(16)}` +
        `${(c.tool || '').padEnd(24)}` +
        `${c.isSidechain ? dim('[子代理] ') : ''}` +
        `${dim('→ ' + guess)}`
      );
    }
  };

  fs.watchFile(file, { interval: 300 }, pump);
  setInterval(pump, 500);
}

if (!cmd || cmd === '--help' || cmd === '-h' || !COMMANDS[cmd]) {
  console.log(`
  cc-pet-lite — Claude Code 桌面状态宠物（Node 验证版）

  ${dim('cc-pet')} install [--project]     注入 hooks 到 settings.json
  ${dim('cc-pet')} uninstall [--project]   移除 hooks
  ${dim('cc-pet')} daemon [--detail]       启动接收端 + 终端状态视图
  ${dim('cc-pet')} doctor                  诊断安装 / 端口 / 宠物包
  ${dim('cc-pet')} probe [--watch]         探测可用的状态源（hook 不通时先跑这个）
  ${dim('cc-pet')} replay                  回放一段事件流做自测
  ${dim('cc-pet')} validate [petDir]       校验宠物包是否符合 ART-SPEC
  ${dim('cc-pet')} urls                    打印本机的 hook URL

  ${dim('--detail')}  在 blocked 气泡里显示被拦截的命令片段（默认关闭，见 DESIGN.md §3.5）
`);
  process.exit(cmd && !COMMANDS[cmd] ? 1 : 0);
}

await COMMANDS[cmd]();
