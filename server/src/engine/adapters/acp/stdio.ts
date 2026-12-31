import { McpToolSession } from '../../resources/capabilityTools.js';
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
  private session?: McpToolSession;
  private state: DriverInventory['mcp'][number]['state'] = 'unknown';
  private stopping?: Promise<void>;
  private readonly bootPolicy: EffectiveToolPolicy;

  constructor(private ctx: DriverContext, dir: string, private s: DriverStart, private engine: string,
    private spec: Extract<McpServerSpec, { transport: 'stdio' }>, private current: () => EffectiveToolPolicy, private active: () => boolean) {
    this.pipe = privatePipe(ctx, dir);
    this.bootPolicy = effectivePolicy(s.resources.tools, !s.spec.policy.interactive);
  }

  async listen(file: string): Promise<McpServerSpec> {
    await this.server.listen(this.pipe);
    return { name: this.spec.name, transport: 'stdio', command: resolveNodeBin(), args: [file, this.pipe] };
  }

  inventory(): DriverInventory {
    const tools: DriverInventory['tools'] = (this.session?.definitions() ?? []).map(t => {
      const id = 'mcp__' + this.spec.name + '__' + t.name;
      return { id, name: id, source: 'mcp', server: this.spec.name, category: toolCategory(id), visible: true };
    });
    return { tools, mcp: [{ name: this.spec.name, state: this.state,
      source: 'session', toolIds: tools.map(t => t.id) }] };
  }

  private accept(socket: Socket) {
    if (this.socket || this.stopping || !this.active()) return socket.destroy();
    this.socket = socket;
    this.state = 'connecting';
    const fail = () => { this.state = 'failed'; socket.destroy(); };
    socket.on('error', fail);
    socket.once('close', () => {
      this.session = undefined;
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
    const session = this.session = new McpToolSession(name => {
      const id = 'mcp__' + this.spec.name + '__' + name;
      return this.active() && policyAllowed(this.engine, this.bootPolicy, id) && policyAllowed(this.engine, this.current(), id);
    });
    const filter = lines(m => {
      if ((!this.active() && m?.method !== 'notifications/cancelled') || !session.request(m)) {
        socket.write(JSON.stringify({ jsonrpc: '2.0', id: m?.id ?? null, error: { code: -32602, message: 'Tool disabled' } }) + '\n');
        return false;
      }
      return true;
    });
    const observe = lines(m => {
      const result = session.response(m);
      if (result) this.state = result === 'listed' ? 'connected' : 'failed';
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
