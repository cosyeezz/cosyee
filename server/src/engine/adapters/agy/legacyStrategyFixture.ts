import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { expect, onTestFinished, vi } from 'vitest';
import type { DriverContext, DriverEvent, DriverProcess, DriverStart } from '../../contract.js';
import { testDriverStart, type LegacyDriverStartInput } from '../../testing/specFixture.js';
import { Bridge } from '../codex/common/resources.js';
import type { Json } from '../codex/common/rpc.js';
import { createAgyDriver } from './driver.js';

export const legacy = { kind: 'session', id: '11111111-1111-4111-8111-111111111111' };
export const prompt = (text: string) => ({
  turnId: text, messages: [{ messageId: text, source: 'user' as const, content: [{ type: 'text' as const, text }] }],
});

type Script = (peer: AcpPeer, request: Json) => boolean | void;

// 只在标准流另一端模拟 ACP。保留真实 Rpc 的分发、挂起请求、退出和 stderr 监听。
export class AcpPeer {
  readonly calls: Json[] = [];
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly id = randomUUID();
  stopped = false;

  constructor(readonly command: string, readonly argv: readonly string[], readonly hook: string | undefined, script?: Script) {
    this.stdin.on('data', chunk => {
      const msg = JSON.parse(String(chunk));
      this.calls.push(msg);
      if (!msg.method || script?.(this, msg) || msg.id == null) return;
      switch (msg.method) {
        case 'session/load': return this.reply(msg, { sessionId: msg.params.sessionId });
        case 'session/new': return this.reply(msg, { sessionId: this.id });
        case 'session/prompt':
          this.text(msg.params.sessionId, '回答');
          return this.reply(msg, { stopReason: 'end_turn' });
        default: return this.reply(msg, {});
      }
    });
  }

  process(): DriverProcess {
    const child = Object.assign(new EventEmitter(), {
      stdin: this.stdin, stdout: this.stdout, stderr: this.stderr,
    }) as unknown as DriverProcess['child'];
    let exit!: () => void;
    const exited: DriverProcess['exited'] = new Promise(resolve => {
      exit = () => resolve({ code: 0, signal: null });
    });
    return { child, pid: 0, exited, stop: async () => { this.stopped = true; exit(); } };
  }

  send(frame: Json) {
    this.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
  }

  reply(request: Json, result: Json) {
    this.send({ id: request.id, result });
    return true;
  }

  update(sessionId: string, update: Json) {
    this.send({ method: 'session/update', params: { sessionId, update } });
  }

  text(sessionId: string, text: string, sessionUpdate = 'agent_message_chunk') {
    this.update(sessionId, { sessionUpdate, content: { type: 'text', text } });
  }

  params(method: string) { return this.calls.find(m => m.method === method)?.params; }

  arg(flag: string) {
    const i = this.argv.indexOf(flag);
    return i < 0 ? undefined : this.argv[i + 1];
  }

  agent(cwd: string, tools: string[]) {
    const name = this.arg('--agent');
    expect(name).toEqual(expect.stringMatching(/^(?:policy|summary)-[0-9a-f]{16}$/));
    const content = readFileSync(path.join(cwd, 'config', 'agents', name + '.md'), 'utf8');
    expect(content.split('\n')).toEqual(expect.arrayContaining([
      'name: ' + name, 'tools: [' + tools.join(', ') + ']', 'excludeDefaultComponents: false',
    ]));
    return name;
  }
}

export function fixture(script?: Script, fetch?: DriverContext['fetch']) {
  // server/test-setup/isolate-home.ts 为每个测试文件建临时根并负责回收。
  const root = process.env.COSYEE_HOME;
  const relative = path.relative(tmpdir(), root ?? '');
  if (!root || relative.startsWith('..') || path.isAbsolute(relative)) throw Error('Agy 离线夹具需要临时 COSYEE_HOME');
  const cwd = path.join(root, 'cosyee-agy-' + randomUUID());
  const events: DriverEvent[] = [];
  const peers: AcpPeer[] = [];
  const listen = vi.spyOn(Bridge.prototype, 'listen').mockImplementation(async function (this: Bridge) {
    this.hookUrl = 'memory://hook/' + randomUUID();
    if (this.inventory().tools.length) this.url = 'memory://bridge';
  });
  const unexpected = async () => { throw Error('未安排的宿主或网络调用'); };
  const ctx: DriverContext = {
    workDir: cwd, machine: 'local', platform: process.platform, cli: { command: 'agy' }, log() {},
    host: { api: unexpected, callTool: unexpected, call: unexpected },
    fetch: fetch ?? unexpected,
    spawn(command, argv, options) {
      const peer = new AcpPeer(command, argv, options?.env?.COSYEE_AGY_MAIN_HOOK, script);
      peers.push(peer);
      return peer.process();
    },
  };
  const base: LegacyDriverStartInput = {
    sessionId: 'host', cwd, account: { accountId: 'memory', home: path.join(cwd, 'app'), env: {} },
    kind: 'chat', unattended: false, ephemeral: false, systemPrompt: '当前系统提示',
    resources: { revision: '1', tools: {}, skills: [], mcp: [], cosyeeTools: [] },
  };
  const spec: DriverStart = testDriverStart('agy', base);
  const driver = createAgyDriver(ctx);
  onTestFinished(async () => {
    try {
      await driver.dispose();
      for (const [i, peer] of peers.entries()) {
        expect(peer.stopped, 'ACP ' + i + ' 未停止').toBe(true);
        expect(peer.stderr.listenerCount('data'), 'ACP ' + i + ' 仍监听 stderr').toBe(0);
      }
    } finally {
      listen.mockRestore();
      for (const p of peers) { p.stdin.destroy(); p.stdout.destroy(); p.stderr.destroy(); }
    }
  });
  const start = (overrides: Partial<LegacyDriverStartInput> = {}) =>
    driver.start(testDriverStart('agy', { ...base, ...overrides }), e => events.push(e));
  const data = <K extends DriverEvent['kind']>(kind: K) => events.filter(
    (e): e is Extract<DriverEvent, { kind: K }> => e.kind === kind,
  ).map(e => e.data);
  return { spec, driver, start, peers, events, data };
}
