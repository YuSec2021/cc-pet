// 探测本机有哪些 Claude Code 会话记录（transcript JSONL）。
//
// 背景：Claude Code Desktop / Cowork 不触发 ~/.claude/settings.json 里的 hooks
//   - anthropics/claude-code#63360（Cowork 不 fire hooks）
//   - anthropics/claude-code#40495（Cowork sandbox 平台不匹配，settings 解析失效）
// 所以 hook 通道在 Desktop 上拿不到状态，需要一条基于文件的备用通道。
//
// ⚠️ transcript 的目录布局和 JSONL 字段都是**未公开的内部实现**，
// Claude Code 升级随时可能变。所有解析都必须容错：读不懂就跳过，绝不抛异常。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** 候选根目录。每一项 = { label, dir, why } */
export function transcriptRoots() {
  const home = os.homedir();
  const roots = [];

  // 1) Claude Code CLI：稳定、有文档提到（hook 的 transcript_path 就指这里）
  roots.push({
    label: 'CLI',
    dir: path.join(home, '.claude', 'projects'),
    why: 'Claude Code 命令行版',
  });

  // 2) Cowork / Desktop：宿主机临时目录下的 claude-hostloop-*
  //    形如 $TMPDIR/claude-hostloop-plugins/<hash>/projects/<encoded-cwd>/<session>.jsonl
  const tmp = os.tmpdir();
  for (const d of safeReaddir(tmp)) {
    if (!d.startsWith('claude-hostloop')) continue;
    const base = path.join(tmp, d);
    for (const sub of safeReaddir(base)) {
      const p = path.join(base, sub, 'projects');
      if (isDir(p)) roots.push({ label: 'Desktop/Cowork', dir: p, why: `宿主临时目录 ${d}/${sub}` });
    }
    const direct = path.join(base, 'projects');
    if (isDir(direct)) roots.push({ label: 'Desktop/Cowork', dir: direct, why: `宿主临时目录 ${d}` });
  }

  // 3) 兜底：Application Support 下可能另有一份
  const appSup = path.join(home, 'Library', 'Application Support', 'Claude');
  for (const cand of ['projects', path.join('local-agent-mode-sessions')]) {
    const p = path.join(appSup, cand);
    if (isDir(p)) roots.push({ label: 'Desktop', dir: p, why: 'Application Support' });
  }

  return roots.filter((r) => isDir(r.dir));
}

/** 递归找 .jsonl，返回按 mtime 倒序的会话文件 */
export function findTranscripts(dir, { maxDepth = 4, limit = 200 } = {}) {
  const out = [];
  const walk = (d, depth) => {
    if (depth > maxDepth || out.length >= limit) return;
    for (const name of safeReaddir(d)) {
      const p = path.join(d, name);
      let st;
      try { st = fs.statSync(p); } catch { continue; }
      if (st.isDirectory()) walk(p, depth + 1);
      else if (name.endsWith('.jsonl')) out.push({ file: p, mtime: st.mtimeMs, size: st.size });
    }
  };
  walk(dir, 0);
  return out.sort((a, b) => b.mtime - a.mtime);
}

/**
 * 只读文件尾部若干字节，解析出最后 N 条能读懂的记录。
 * transcript 可能有几十 MB，绝不整个读进内存。
 */
export function tailRecords(file, { bytes = 256 * 1024, keep = 40 } = {}) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const text = buf.toString('utf8');
    // 从中间截断的首行丢掉
    const lines = text.split('\n').slice(start > 0 ? 1 : 0);
    const recs = [];
    for (const line of lines) {
      const s = line.trim();
      if (!s) continue;
      try { recs.push(JSON.parse(s)); } catch { /* 半行 / 格式变了，跳过 */ }
    }
    return recs.slice(-keep);
  } catch {
    return [];
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
  }
}

/** 从一条记录里提炼出对状态有意义的信息。读不懂就返回 null。 */
export function classify(rec) {
  if (!rec || typeof rec !== 'object') return null;
  const type = rec.type;
  const ts = Date.parse(rec.timestamp || '') || null;
  const base = {
    type,
    ts,
    sessionId: rec.sessionId,
    cwd: rec.cwd,
    isSidechain: rec.isSidechain === true,
  };

  if (type === 'last-prompt') return { ...base, kind: 'prompt', text: rec.lastPrompt };

  const content = rec.message?.content;
  const blocks = Array.isArray(content) ? content : typeof content === 'string' ? [{ type: 'text' }] : [];

  if (type === 'assistant') {
    const tool = blocks.find((b) => b?.type === 'tool_use');
    if (tool) return { ...base, kind: 'tool_use', tool: tool.name, id: tool.id };
    if (blocks.some((b) => b?.type === 'thinking')) return { ...base, kind: 'thinking' };
    if (blocks.some((b) => b?.type === 'text')) return { ...base, kind: 'assistant_text' };
    return { ...base, kind: 'assistant_other' };
  }

  if (type === 'user') {
    const res = blocks.find((b) => b?.type === 'tool_result');
    if (res) return { ...base, kind: 'tool_result', id: res.tool_use_id, isError: res.is_error === true };
    const text = typeof content === 'string'
      ? content
      : blocks.filter((b) => b?.type === 'text').map((b) => b.text || '').join(' ');
    return { ...base, kind: 'user_message', text: text.slice(0, 200) };
  }

  return { ...base, kind: 'other' };
}

function safeReaddir(d) {
  try { return fs.readdirSync(d); } catch { return []; }
}
function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}
