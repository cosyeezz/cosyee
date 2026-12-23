/**
 * 供 CLI 进程里的钩子、插件脚本使用的管道客户端源码：发一行、等一行。
 * 连不上、超时、断开、回复无效都得到 null，调用方保留原结果。
 */
export const PIPE_CLIENT = `
import { connect } from 'node:net';
function ask(pipe, params, ms) {
  return new Promise(resolve => {
    let text = '';
    const socket = connect(pipe);
    const done = value => {
      clearTimeout(timer);
      socket.destroy();
      resolve(typeof value === 'string' ? value : null);
    };
    const timer = setTimeout(done, ms, null);
    socket.setEncoding('utf8');
    socket.on('error', () => done(null));
    socket.on('close', () => done(null));
    socket.on('connect', () => socket.write(JSON.stringify({ id: 1, method: 'toolResult', params }) + '\\n'));
    socket.on('data', chunk => {
      text += chunk;
      const end = text.indexOf('\\n');
      if (end < 0) return;
      try { done(JSON.parse(text.slice(0, end)).result); } catch { done(null); }
    });
  });
}
`;

/** 宿主截短自身最多 3 秒，这里多留一点往返时间。 */
export const PIPE_WAIT_MS = 3_500;
