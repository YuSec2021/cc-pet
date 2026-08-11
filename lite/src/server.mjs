// 本地 hook 接收端。只监听 127.0.0.1，只读不写，恒返回 200 {}。
// 对应 DESIGN.md §3.5 安全边界。

import http from 'node:http';
import { configuredPort } from './settings.mjs';

/**
 * @param {import('./arbiter.mjs').Arbiter} arbiter
 * @param {{token:string, onEvent?:Function, ports?:number[]}} opts
 */
export function createServer(arbiter, { token, onEvent, ports = null } = {}) {
  const server = http.createServer((req, res) => {
    const reply = (code, body) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body ?? {}));
    };

    // 只接受回环地址的连接
    const ra = req.socket.remoteAddress || '';
    if (!/^(::1|::ffff:127\.|127\.)/.test(ra)) { res.destroy(); return; }

    if (req.method === 'GET' && req.url === '/health') {
      return reply(200, { ok: true, app: 'cc-pet-lite', state: arbiter.snapshot().state });
    }
    if (req.method === 'GET' && req.url === '/state') {
      return reply(200, arbiter.snapshot());
    }

    const m = /^\/h\/([a-f0-9]{8,64})\/([A-Za-z]+)$/.exec(req.url || '');
    if (req.method !== 'POST' || !m) return reply(404, { error: 'not found' });
    if (m[1] !== token) return reply(403, { error: 'bad token' });

    const event = m[2];
    let raw = '';
    req.on('data', (c) => {
      raw += c;
      if (raw.length > 1_000_000) req.destroy();     // hook payload 不该这么大
    });
    req.on('end', () => {
      let payload = {};
      try { payload = raw ? JSON.parse(raw) : {}; } catch { /* 容错：坏 JSON 也不能影响 agent */ }

      // 隐私：只留需要的字段，tool_input 之外的原始 payload 立即丢弃（§3.5）
      const slim = {
        session_id: payload.session_id,
        cwd: payload.cwd,
        tool_name: payload.tool_name,
        tool_input: payload.tool_input,
        notification_type: payload.notification_type,
        message: payload.message,
        last_assistant_message: payload.last_assistant_message,
        agent_type: payload.agent_type,
      };
      payload = null;

      try { arbiter.ingest(event, slim); } catch (e) { /* 永不因宠物崩掉 agent */ }
      onEvent?.(event, slim);
      reply(200, {});                                 // 永不返回 decision，纯旁观
    });
  });

  /**
   * 绑定 install 时选定的那个端口。
   * **不再自动换端口** —— settings.json 里写死的是哪个，就必须是哪个，
   * 否则 hook 打过来会连接失败，而失败会被 Claude Code 打印到用户终端。
   * 端口被占就明确失败，让 doctor 去提示重跑 install。
   */
  server.listenAny = () => {
    const list = ports ?? [configuredPort()];
    return new Promise((resolve, reject) => {
      let i = 0;
      const tryNext = () => {
        if (i >= list.length) {
          return reject(new Error(
            `端口 ${list.join('/')} 被占用。settings.json 里注册的就是这个端口，` +
            `换端口会让 hook 连接失败并在终端刷错误。请释放它，或重跑 cc-pet install 选新端口。`));
        }
        const p = list[i++];
        server.once('error', (e) => (e.code === 'EADDRINUSE' ? tryNext() : reject(e)));
        server.listen(p, '127.0.0.1', () => resolve(p));
      };
      tryNext();
    });
  };

  return server;
}
