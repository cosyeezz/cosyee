// 驱动侧入口。只依赖 Node 内置模块和类型，SDK、HTTP 共用同一个会话级处理器。
import { bindTools } from './capabilityTools.js';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { CapabilityToolSpec, HostServices } from '../contract.js';

type RequestId = string | number;
interface CallContext {
  turnId?: string;
  toolUseId?: string;
  signal?: AbortSignal;
}

function object(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function validId(id: unknown): id is RequestId {
  return typeof id === 'string' || typeof id === 'number';
}

export function createCosyeeMcp(
  host: Pick<HostServices, 'callTool'>,
  sessionId: string,
  specs: readonly CapabilityToolSpec[],
) {
  // Revoke immediately; never reinterpret a stale definition as a new tool.
  const boot = bindTools(structuredClone(specs));
  let live = boot;
  const allowed = (tool: CapabilityToolSpec) => boot.matches(tool.name, live)
    && live.resolve(tool.name, current => current.category === tool.category) !== undefined;
  let closed = false;
  const pending = new Map<RequestId, AbortController>();

  async function handle(message: unknown, context: CallContext = {}) {
    const msg = object(message) ? message : {};
    const { id, method, params } = msg;
    const envelope = { jsonrpc: '2.0', id: validId(id) ? id : null };
    const reply = (result: Record<string, unknown>) => ({ ...envelope, result });
    const error = (code: number, text: string) => ({ ...envelope, error: { code, message: text } });
    if (typeof method !== 'string' || (msg.jsonrpc !== undefined && msg.jsonrpc !== '2.0')) {
      return error(-32600, 'Invalid Request');
    }
    if (id === undefined) {
      if (method === 'notifications/cancelled' && object(params) && validId(params.requestId)) {
        pending.get(params.requestId)?.abort();
      }
      return;
    }
    if (!validId(id) || pending.has(id)) return error(-32600, 'Invalid Request');
    if (closed) return error(-32000, 'Session closed');
    if (method === 'initialize') {
      const version = object(params) ? params.protocolVersion : undefined;
      return reply({
        protocolVersion: typeof version === 'string' ? version : '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'cosyee', version: '1.0.0' },
      });
    }
    if (method === 'ping') return reply({});
    if (method === 'tools/list') return reply({ tools: boot.list(allowed) });
    if (method !== 'tools/call') return error(-32601, 'Method not found');
    if (!object(params) || typeof params.name !== 'string') return error(-32602, 'Invalid tool name');
    const name = params.name;
    const args = params.arguments === undefined ? {} : params.arguments;
    if (!object(args)) return error(-32602, 'Invalid arguments');
    const failure = (text: string) => reply({ isError: true, content: [{ type: 'text', text }] });
    if (!boot.resolve(name, allowed)) return failure('工具未启用');
    const controller = new AbortController();
    const signal = context.signal ? AbortSignal.any([controller.signal, context.signal]) : controller.signal;
    if (signal.aborted) return error(-32800, 'Request cancelled');
    // 转发层可能延迟处理甚至忽略 signal，取消后本地不能一直占着请求 id 和 HTTP 响应。
    let cancel!: () => void;
    const cancelled = new Promise<null>(resolve => { cancel = () => resolve(null); });
    signal.addEventListener('abort', cancel, { once: true });
    pending.set(id, controller);
    try {
      // 会话与调用归属只信驱动上下文，忽略模型或 HTTP 客户端传来的同名字段。
      const invocation = host.callTool({
        sessionId, name, args, turnId: context.turnId, toolUseId: context.toolUseId,
      }, { signal });
      const result = await Promise.race([invocation, cancelled]);
      if (result === null || signal.aborted) return error(-32800, 'Request cancelled');
      return reply({
        content: result.content.map(c => c.type === 'image' ? { type: 'image', data: c.data, mimeType: c.mediaType } : c),
        ...(result.isError !== undefined && { isError: result.isError }),
      });
    } catch {
      return signal.aborted ? error(-32800, 'Request cancelled') : failure('宿主工具调用失败');
    } finally {
      signal.removeEventListener('abort', cancel);
      pending.delete(id);
    }
  }

  return {
    handle,
    update(next: readonly CapabilityToolSpec[]) {
      live = bindTools(structuredClone(next));
    },
    close() {
      closed = true;
      for (const controller of pending.values()) controller.abort();
      pending.clear();
    },
  };
}

/** 无状态的 Streamable HTTP POST 入口。只给当前驱动启动的 CLI 使用，地址不得写入日志。 */
export async function listenCosyeeMcp(mcp: ReturnType<typeof createCosyeeMcp>) {
  const route = '/' + randomBytes(32).toString('hex');
  const server = createServer(async (req, res) => {
    if (req.url !== route || req.headers.host !== host || req.headers.origin) return res.writeHead(404).end();
    if (req.method !== 'POST') return res.writeHead(405, { Allow: 'POST' }).end();
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 8 * 1024 * 1024) return res.writeHead(413).end();
        chunks.push(chunk);
      }
      const message: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const response = await mcp.handle(message, { signal: controller.signal });
      if (!response) return res.writeHead(202).end();
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(response));
    } catch {
      if (!res.headersSent) res.writeHead(400);
      res.end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('MCP 回环地址不可用');
  const host = '127.0.0.1:' + address.port;
  return {
    url: 'http://' + host + route,
    close: () => new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}
