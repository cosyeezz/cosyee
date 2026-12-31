import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { parseDelegateNotification } from '@cosyee/shared';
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

function receipt(value: any): Json | undefined {
  if (typeof value === 'string') {
    try { return receipt(JSON.parse(value)); } catch { return; }
  }
  if (Array.isArray(value)) return value.map(receipt).find(Boolean);
  if (!value || typeof value !== 'object') return;
  if (value.status === 'accepted' && value.session_id && value.task_id) return value;
  return receipt(value.text ?? value.content ?? value.output);
}

export function modelStep(body: Json, pi: boolean) {
  const messages: Json[] = pi ? body.messages : body.input;
  let result: Json | undefined, tag = '';
  let notice: ReturnType<typeof parseDelegateNotification> = null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === 'tool' || m.type === 'function_call_output') result ??= m;
    if (m.role !== 'user') continue;
    const text = typeof m.content === 'string' ? m.content : m.content.map((p: Json) => p.text).join('\n');
    const wire = text.match(/<delegate-notification>[\s\S]*?<\/delegate-notification>/)?.[0];
    if (wire) {
      notice = parseDelegateNotification(wire);
      if (!notice || wire.includes('reply-child')) throw Error('无效终态通知');
      tag = notice.description;
      break;
    }
    tag = text.match(/ACCEPT:([a-z-]+)/)?.[1] ?? '';
    if (tag) break;
  }
  if (!tag) throw Error('没有用户标记');
  const key = `${pi ? 'pi' : 'codex'}:${tag}`;
  if (notice) return { key: key + ':notice', text: 'notice-' + tag, notice };
  if (tag !== 'dispatch' && tag !== 'busy') return { key, text: 'reply-' + tag };
  if (result) {
    const accepted = receipt(result);
    if (!accepted || JSON.stringify(result).includes('reply-child')) throw Error('无效 AgentStart 受理回执');
    return { key: key + ':result', text: 'reply-' + tag, accepted };
  }
  // 独立核对实际下发的工具，不推测其他引擎的前缀，也不在重复登记时任选一个。
  const candidates: { name: string; namespace?: string }[] = [];
  for (const tool of body.tools ?? []) {
    if (pi) {
      if (tool.function?.name === 'AgentStart') candidates.push({ name: 'AgentStart' });
    } else if (tool.name === 'mcp__cosyee') {
      for (const child of tool.tools ?? []) {
        if (child.name === 'AgentStart') candidates.push({ name: child.name, namespace: tool.name });
      }
    } else if (tool.name === 'mcp__cosyee__AgentStart') candidates.push({ name: tool.name });
  }
  if (candidates.length !== 1) throw Error('AgentStart 登记缺失或重复');
  const { name, namespace } = candidates[0]!;
  const args = JSON.stringify({ type: 'implement', description: tag, prompt: 'ACCEPT:' + (tag === 'busy' ? 'hold-child' : 'child') });
  return { key, name, namespace, args };
}

export function modelService() {
  const requests: string[] = [], cancelled: string[] = [];
  const receipts = new Map<string, Json>(), notices = new Map<string, Json>();
  const server = http.createServer(async (req, res) => {
    try {
      const pi = req.url === '/pi/chat/completions';
      if (!pi && req.url !== '/codex/responses') { res.writeHead(404).end(); return; }
      if (req.method !== 'POST') { res.writeHead(405).end(); return; }
      let raw = '';
      for await (const chunk of req.setEncoding('utf8')) raw += chunk;
      const body = JSON.parse(raw);
      const { key, name, namespace, args, text, accepted, notice } = modelStep(body, pi);
      if (accepted) receipts.set(key, accepted);
      if (notice) notices.set(key, notice);
      requests.push(key); console.log('request', key);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.flushHeaders();
      if (key.includes(':hold-')) {
        res.on('close', () => cancelled.push(key));
        return;
      }
      const dispatch = !!name;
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
  return { server, requests, cancelled, receipts, notices };
}
