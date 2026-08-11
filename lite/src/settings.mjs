// 往 Claude Code 的 settings.json 里注入 / 移除 CC-Pet 的 hook 配置。
// 原则（DESIGN.md §9）：只增不删、幂等、写前备份、靠 URL 前缀识别自己的条目。
// 不往 settings.json 里塞任何自定义字段 —— 未知键有被 Claude Code 校验拒绝的风险。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { M1_EVENTS, EVENT_MATCHER } from './states.mjs';

/**
 * 候选端口。**只用来在 install 时挑一个**，不是"全都注册"。
 *
 * 原来的做法是把三个端口全写进 settings.json，理由是"连接失败是非阻塞错误，
 * 没监听的那两个失败无害"。在真机上验证发现这个判断是错的：
 * Claude Code 会把每次失败**打印到终端**——
 *
 *   SessionEnd hook [http://127.0.0.1:47633/h/<token>/SessionEnd] failed:
 *     connect ECONNREFUSED 127.0.0.1:47633
 *
 * 10 个事件 × 2 个死端口 = 每个会话刷一屏红字，还把 token 一起打出来。
 * 这违反了"宠物没资格制造噪音"的原则。现在改成 install 时探测一次，
 * 只注册实际能用的那一个端口。
 */
export const PORT_CANDIDATES = [47632, 47633, 47634];
export const DEFAULT_PORT = PORT_CANDIDATES[0];
export const URL_PREFIX = 'http://127.0.0.1:4763';
export const HOME_DIR = path.join(os.homedir(), '.claude', 'cc-pet');
const CONFIG_FILE = path.join(HOME_DIR, 'config.json');

/** 读 install 时选定的端口；没有就用默认 */
export function configuredPort() {
  try {
    const c = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    if (Number.isInteger(c.port)) return c.port;
  } catch { /* 没配置过 */ }
  return DEFAULT_PORT;
}

export function saveConfiguredPort(port) {
  let c = {};
  try { c = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch {}
  c.port = port;
  fs.mkdirSync(HOME_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(c, null, 2) + '\n');
}

/** 探测第一个能绑上的候选端口。全被占则返回 null。 */
export async function probePort(candidates = PORT_CANDIDATES) {
  const net = await import('node:net');
  for (const port of candidates) {
    const ok = await new Promise((res) => {
      const srv = net.createServer();
      srv.once('error', () => res(false));
      srv.listen(port, '127.0.0.1', () => srv.close(() => res(true)));
    });
    if (ok) return port;
  }
  return null;
}

export function settingsPath(scope = 'user', projectDir = process.cwd()) {
  return scope === 'project'
    ? path.join(projectDir, '.claude', 'settings.json')
    : path.join(os.homedir(), '.claude', 'settings.json');
}

// ── token ────────────────────────────────────────────────
// token 放在 URL 路径里而不是 header 里。
// 原因：HTTP hook 的 header 走 $ENV 插值，依赖用户 shell profile 里导出变量；
// 一旦没导出，header 就是空字符串，鉴权静默失效。URL 由 install 写死，无此问题。
export function loadToken() {
  const f = path.join(HOME_DIR, 'token');
  if (fs.existsSync(f)) return fs.readFileSync(f, 'utf8').trim();
  const t = crypto.randomBytes(16).toString('hex');
  fs.mkdirSync(HOME_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(f, t + '\n', { mode: 0o600 });
  return t;
}

export function hookUrl(token, event, port = DEFAULT_PORT) {
  return `http://127.0.0.1:${port}/h/${token}/${event}`;
}

function handlersFor(token, event, port) {
  // 只注册一个端口。多注册的那些必然连接失败，而失败会被 Claude Code 打印到终端。
  return [{ type: 'http', url: hookUrl(token, event, port), timeout: 2 }];
}

const isOurs = (h) => h && h.type === 'http' && typeof h.url === 'string' && h.url.startsWith(URL_PREFIX);

export function readSettings(file) {
  if (!fs.existsSync(file)) return {};
  const raw = fs.readFileSync(file, 'utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch (e) {
    throw new Error(`settings.json 解析失败，已中止以免破坏你的配置：${file}\n  ${e.message}`);
  }
}

export function writeSettings(file, obj, { backup = true } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (backup && fs.existsSync(file)) {
    const b = `${file}.ccpet-backup-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    fs.copyFileSync(file, b);
    return b;
  }
  return null;
}

/** 纯函数：把 CC-Pet 的 hooks 合并进 settings 对象。幂等。 */
export function applyHooks(settings, token, port = DEFAULT_PORT, events = M1_EVENTS) {
  const out = structuredClone(settings);
  out.hooks ||= {};

  for (const ev of events) {
    const matcher = EVENT_MATCHER[ev];
    const groups = (out.hooks[ev] ||= []);

    // 先把本事件下所有属于我们的 handler 清掉，保证重复执行不累积
    stripOurs(groups);

    const want = handlersFor(token, ev, port);
    // 找一个 matcher 相同的已有组复用；没有就新建
    let g = groups.find((x) => (x.matcher ?? undefined) === (matcher ?? undefined));
    if (!g) {
      g = matcher === undefined ? { hooks: [] } : { matcher, hooks: [] };
      groups.push(g);
    }
    g.hooks ||= [];
    g.hooks.push(...want);
  }
  return out;
}

/** 纯函数：移除 CC-Pet 的 hooks，尽量把 settings 还原成安装前的形状。 */
export function removeHooks(settings) {
  const out = structuredClone(settings);
  if (!out.hooks) return out;
  for (const ev of Object.keys(out.hooks)) {
    if (!Array.isArray(out.hooks[ev])) continue;
    stripOurs(out.hooks[ev]);
    if (out.hooks[ev].length === 0) delete out.hooks[ev];
  }
  if (Object.keys(out.hooks).length === 0) delete out.hooks;
  return out;
}

function stripOurs(groups) {
  for (const g of groups) {
    if (!Array.isArray(g.hooks)) continue;
    g.hooks = g.hooks.filter((h) => !isOurs(h));
  }
  // 清掉因此变空的组（但保留用户本来就为空的组？无法区分，空组本身无意义，删掉更干净）
  for (let i = groups.length - 1; i >= 0; i--)
    if (Array.isArray(groups[i].hooks) && groups[i].hooks.length === 0) groups.splice(i, 1);
}

/** 统计 settings 里已生效的 CC-Pet 事件（doctor 用） */
export function installedEvents(settings) {
  const found = [];
  for (const [ev, groups] of Object.entries(settings.hooks || {})) {
    if (!Array.isArray(groups)) continue;
    if (groups.some((g) => Array.isArray(g.hooks) && g.hooks.some(isOurs))) found.push(ev);
  }
  return found;
}
