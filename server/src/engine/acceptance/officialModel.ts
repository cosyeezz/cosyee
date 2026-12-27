import { randomUUID } from 'node:crypto';
import http from 'node:http';
import type { Json } from '../shared/jsonLines.js';

export async function listen(server: http.Server) {
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw Error('没有监听端口');
  return `http://127.0.0.1:${addr.port}`;
}

export function denyProxy() {
  const blocked = new Set<string>();
  function record(url: string) {
    try { blocked.add(new URL(url).hostname); } catch { blocked.add('invalid'); }
  }
  const server = http.createServer((req, res) => {
    record(req.url!); res.writeHead(403).end();
  });
  server.on('connect', (req, socket) => {
    record('http://' + req.url); socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
  });
  return { server, blocked };
}

export function modelService() {
  const requests: string[] = [], cancelled: string[] = [];
  const server = http.createServer(async (req, res) => {
    try {
      const pi = req.url === '/pi/chat/completions';
      if (!pi && req.url !== '/codex/responses') { res.writeHead(404).end(); return; }
      if (req.method !== 'POST') { res.writeHead(405).end(); return; }
      let raw = '';
      for await (const chunk of req.setEncoding('utf8')) raw += chunk;
      const body = JSON.parse(raw);
      const messages: Json[] = pi ? body.messages : body.input;
      let user = messages.length - 1;
      while (user >= 0 && !(messages[user].role === 'user' && JSON.stringify(messages[user].content).includes('ACCEPT:'))) user--;
      const tag = JSON.stringify(messages[user]?.content ?? '').match(/ACCEPT:([a-z-]+)/)?.[1];
      if (!tag) throw Error('没有用户标记');
      const result = messages.slice(user + 1).find(m => m.role === 'tool' || m.type === 'function_call_output');
      const key = `${pi ? 'pi' : 'codex'}:${tag}${result ? ':result' : ''}`;
      requests.push(key); console.log('request', key);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.flushHeaders();
      if (tag.startsWith('hold-')) {
        res.on('close', () => cancelled.push(key));
        return;
      }
      const dispatch = !result && (tag === 'dispatch' || tag === 'busy');
      const namespace = body.tools?.find((t: Json) => t.name === 'mcp__cosyee' && t.tools?.some((n: Json) => n.name === 'delegate'))?.name;
      const name = namespace ? 'delegate' : body.tools?.map((t: Json) => t.function?.name ?? t.name).find((n: string) => /(^|__)delegate$/.test(n));
      if (dispatch && !name) throw Error('没有 delegate 工具');
      const args = JSON.stringify({ agent: 'general-purpose', description: tag, run_in_background: false,
        prompt: 'ACCEPT:' + (tag === 'busy' ? 'hold-child' : 'child') });
      const text = result && tag === 'dispatch' && !JSON.stringify(result).includes('reply-child') ? 'missing-child' : 'reply-' + tag;
      const call = 'call_' + randomUUID(), id = 'resp_' + randomUUID();
      const data = (value: Json) => res.write('data: ' + JSON.stringify(value) + '\n\n');
      if (pi) {
        const chunk = (delta: Json, finish_reason: string | null = null) => data({ id, object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000), model: body.model, choices: [{ index: 0, delta, finish_reason }] });
        chunk({ role: 'assistant', ...dispatch ? { tool_calls: [{ index: 0, id: call, type: 'function', function: { name, arguments: args } }] } : { content: text } });
        chunk({}, dispatch ? 'tool_calls' : 'stop');
        res.end('data: [DONE]\n\n');
      } else {
        const item = dispatch ? { id: 'fc_' + randomUUID(), type: 'function_call', namespace, name, call_id: call, arguments: args } :
          { id: 'msg_' + randomUUID(), type: 'message', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] };
        data({ type: 'response.created', response: { id, status: 'in_progress', output: [] } });
        data({ type: 'response.output_item.added', output_index: 0, item: { ...item, ...dispatch ? { arguments: '' } : { content: [] } } });
        if (!dispatch) data({ type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: text });
        data({ type: 'response.output_item.done', output_index: 0, item });
        data({ type: 'response.completed', response: { id, status: 'completed', output: [item], usage: { input_tokens: 20, output_tokens: 5, total_tokens: 25 } } });
        res.end();
      }
    } catch (e) {
      console.error('model', e instanceof SyntaxError ? 'invalid JSON' : e);
      res.destroy();
    }
  });
  return { server, requests, cancelled };
}
