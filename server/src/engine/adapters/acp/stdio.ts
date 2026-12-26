import { randomUUID } from 'node:crypto';
import type { Socket } from 'node:net';
import { PrivateListener } from './privateListener.js';
import path from 'node:path';
import { Transform } from 'node:stream';
import type { McpServerSpec } from '@cosyee/shared';
import type { DriverContext, DriverInventory, DriverProcess, DriverStart } from '../../contract.js';
import { resolveNodeBin } from '../../runtime/nodeBin.js';
import { toolCategory, type EffectiveToolPolicy } from '../../resources/tools.js';
import { effectivePolicy } from '../../resources/tools.js';
import { policyAllowed } from './policy.js';
import type { Json } from './rpc.js';

export function privatePipe(ctx: DriverContext, dir: string) {
  const key = randomUUID().slice(0, 12);
  return ctx.platform === 'win32' ? '\\\\.\\pipe\\cosyee-' + randomUUID() : path.join(dir, key + '.sock');
}

function lines(filter: (msg: Json) => boolean) {
  let buffer = '';
  const stream = new Transform({
    decodeStrings: false,
    transform(chunk, _, cb) {
      buffer += chunk;
      const parts = buffer.split('\n');
      buffer = parts.pop()!;
      if (buffer.length > 8 * 1024 * 1024) return cb(new Error('MCP frame too large'));
      try {
        for (const line of parts) {
          if (!line.trim()) continue;
          const msg = JSON.parse(line);
          if (filter(msg)) this.push(JSON.stringify(msg) + '\n');
        }
        cb();
      } catch { cb(new Error('Invalid MCP frame')); }
    },
  });
  return stream;
}

/** 保留完整 stdio 协议，只过滤真实 tools/list 和调用。子进程跟随账号和会话退出。 */
export class StdioRelay {
  private socket?: Socket;
  private proc?: DriverProcess;
  private server = new PrivateListener((client) => this.accept(client));
  private readonly pipe: string;
  private tools: DriverInventory['tools'] = [];
  private state: DriverInventory['mcp'][number]['state'] = 'unknown';
  private stopping?: Promise<void>;
  private readonly bootPolicy: EffectiveToolPolicy;

  constructor(private ctx: DriverContext, dir: string, private s: DriverStart, private engine: string,
    private spec: Extract<McpServerSpec, { transport: 'stdio' }>, private current: () => EffectiveToolPolicy) {
    this.pipe = privatePipe(ctx, dir);
    this.bootPolicy = effectivePolicy(s.resources.tools, !s.spec.policy.interactive);
  }

  async listen(file: string): Promise<McpServerSpec> {
    await this.server.listen(this.pipe);
    return { name: this.spec.name, transport: 'stdio', command: resolveNodeBin(), args: [file, this.pipe] };
  }

  inventory(): DriverInventory {
    return { tools: this.tools, mcp: [{ name: this.spec.name, state: this.state,
      source: 'session', toolIds: this.tools.map(t => t.id) }] };
  }

  private accept(socket: Socket) {
    if (this.socket || this.stopping) return socket.destroy();
    this.socket = socket;
    this.state = 'connecting';
    const fail = () => { this.state = 'failed'; socket.destroy(); };
    socket.on('error', fail);
    socket.once('close', () => {
      this.tools = [];
      if (!this.stopping) this.state = 'failed';
      void this.stop().catch(() => {});
    });
    const env: Record<string, string | undefined> = {};
    for (const k of this.s.account.unset ?? []) env[k] = undefined;
    try {
      this.proc = this.ctx.spawn(this.spec.command, this.spec.args ?? [], {
        cwd: this.s.cwd, env: Object.assign(env, this.spec.env),
      });
    } catch { return fail(); }
    const child = this.proc.child;
    child.on('error', fail);
    child.stderr?.on('error', fail).resume();
    void this.proc.exited.then(fail, fail);
    if (!child.stdout || !child.stdin) return fail();
    const pending = new Map<unknown, boolean>();
    const idOf = (name: string) => 'mcp__' + this.spec.name + '__' + name;
    const allowed = (id: string) => policyAllowed(this.engine, this.bootPolicy, id) && policyAllowed(this.engine, this.current(), id);
    const filter = lines(m => {
      if (m.method === 'tools/list') {
        if (pending.size >= 32) throw new Error();
        pending.set(m.id, !!m.params?.cursor);
      }
      if (m.method === 'tools/call' && !allowed(idOf(m.params?.name))) {
        socket.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'Tool disabled' } }) + '\n');
        return false;
      }
      return true;
    });
    const observe = lines(m => {
      if (!m.method && pending.has(m.id)) {
        const more = pending.get(m.id);
        pending.delete(m.id);
        if (!Array.isArray(m.result?.tools)) { this.state = 'failed'; return true; }
        if (!more) this.tools = [];
        m.result.tools = m.result.tools.filter((t: Json) => typeof t?.name === 'string' && allowed(idOf(t.name)));
        if (this.tools.length + m.result.tools.length > 4096) throw new Error();
        for (const t of m.result.tools) {
          const id = idOf(t.name);
          this.tools.push({ id, name: id, source: 'mcp', server: this.spec.name, category: toolCategory(id), visible: true });
        }
        this.state = 'connected';
      }
      return true;
    });
    socket.setEncoding('utf8').pipe(filter.on('error', fail)).pipe(child.stdin.on('error', fail));
    child.stdout.on('error', fail).setEncoding('utf8').pipe(observe.on('error', fail)).pipe(socket);
  }

  private stop() {
    return this.stopping ??= (async () => {
      this.socket?.destroy();
      await this.proc?.stop();
    })();
  }

  async close() {
    if (this.server.listening) this.server.close();
    await this.stop();
  }
}
