#!/usr/bin/env node
// 零依赖静态服务器，用来在浏览器里开发 overlay UI（不需要 Rust）。
//   node tools/serve.mjs   → http://127.0.0.1:5173
// UI 会自动轮询 cc-pet-lite 的 /state，所以配合 `cc-pet daemon` + `cc-pet replay`
// 就能在浏览器里看到宠物按真实事件流动起来。

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui');
const PORT = Number(process.argv[2] || 5173);
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.css': 'text/css; charset=utf-8',
};

http.createServer(async (req, res) => {
  const rel = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (rel === '/state') {
    for (const port of [47632, 47633, 47634]) {
      try {
        const upstream = await fetch(`http://127.0.0.1:${port}/state`, {
          signal: AbortSignal.timeout(300),
        });
        if (upstream.ok) {
          res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
          res.end(await upstream.text());
          return;
        }
      } catch { /* 试下一个端口 */ }
    }
    res.writeHead(503).end('daemon unavailable');
    return;
  }
  const file = path.join(UI, rel === '/' ? 'index.html' : rel);
  // 防目录穿越
  if (!file.startsWith(UI)) { res.writeHead(403).end(); return; }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404).end('not found'); return; }
    res.writeHead(200, {
      'content-type': TYPES[path.extname(file)] || 'application/octet-stream',
      'cache-control': 'no-store',
    });
    res.end(buf);
  });
}).listen(PORT, '127.0.0.1', () => {
  console.log(`ui → http://127.0.0.1:${PORT}\n（配合 cc-pet daemon + cc-pet replay 看真实事件流）`);
});
