import { EventEmitter } from 'node:events';
import type { SyncedMcp } from './delegate/mcpSync.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ensureCodexHome } from './accounts/codex-env.js';
import { setBrowserCallerReleaser } from './browser/caller.js';
import { BackendError } from './delegate/backend.js';
import {
  CodexBackend,
  codexNativeSubagentArgs,
  DELEGATE_FEATURE_ARGS,
  CodexPool,
  type CodexPoolOptions,
  type CodexRunOptions,
} from './delegate/codexAppServer.js';
import { type CodexAccountRef, type CodexAccountSource } from './delegate/parse/codex.js';
import { codexDefaultAccountHome } from './paths.js';
import { resetProxyRuntimeForTest, setProxyRuntime } from './proxy/runtime.js';
import { createCodexRunner } from './translate/codexRunner.js';

type Json = Record<string, any>;
type Reply = { result: Json } | { error: Json } | 'none' | undefined;
type Handler = (m: Json, c: FakeChild) => Reply;

interface FakeChild extends EventEmitter {
  stdout: PassThrough;
  stderr: PassThrough;
  stdin: Writable;
  pid: number;
  args: string[];
  env: Record<string, string | undefined>;
  msgs: Json[];
  /** 客户端对服务端请求的应答 */
  replies: Json[];
  send(o: Json): void;
  reply(id: number, result: Json): void;
  notify(method: string, params: Json): void;
  serverRequest(id: number, method: string, params: Json): void;
  methods(): string[];
  /** 把当前 turn 正常结束（带文字与用量） */
  finishTurn(threadId: string, turnId: string, text?: string, status?: string): void;
  crash(code?: number): void;
}

/** 假 codex app-server：拦截 stdin 每行 JSON，用 handler 回复；默认行为 = 正常完成一轮 */
function harness(opts: CodexPoolOptions = {}, handler: Handler = () => undefined) {
  const children: FakeChild[] = [];
  let threadCounter = 0;
  let turnCounter = 0;
  const totals = new Map<string, number>();
  const kill = vi.fn((pid: number) => {
    children.find((c) => c.pid === pid)?.crash();
  });
  const spawn = vi.fn((command: string, args: string[], so: any) => {
    const c = new EventEmitter() as FakeChild;
    c.stdout = new PassThrough();
    c.stderr = new PassThrough();
    c.pid = 2000 + children.length;
    c.args = args;
    c.env = so?.env ?? {};
    c.msgs = [];
    c.replies = [];
    c.send = (o) => void c.stdout.write(JSON.stringify(o) + '\n');
    c.reply = (id, result) => c.send({ jsonrpc: '2.0', id, result });
    c.notify = (method, params) => c.send({ jsonrpc: '2.0', method, params });
    c.serverRequest = (id, method, params) => c.send({ jsonrpc: '2.0', id, method, params });
    c.methods = () => c.msgs.filter((m) => m.method).map((m) => m.method);
    c.finishTurn = (threadId, turnId, text = '好的', status = 'completed') => {
      const total = (totals.get(threadId) ?? 0) + 100;
      totals.set(threadId, total);
      c.notify('item/agentMessage/delta', { threadId, turnId, itemId: `m${turnId}`, delta: text });
      c.notify('thread/tokenUsage/updated', {
        threadId,
        turnId,
        tokenUsage: {
          total: { totalTokens: total, inputTokens: total - 10, cachedInputTokens: 0, outputTokens: 10, reasoningOutputTokens: 0 },
          last: { totalTokens: 100, inputTokens: 90, cachedInputTokens: 0, outputTokens: 10, reasoningOutputTokens: 0 },
        },
      });
      c.notify('turn/completed', { threadId, turn: { id: turnId, status } });
    };
    c.crash = (code = 1) => {
      c.stdout.end();
      c.emit('close', code);
    };
    let buf = '';
    c.stdin = new Writable({
      write(chunk, _enc, cb) {
        buf += chunk.toString();
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const text = buf.slice(0, i);
          buf = buf.slice(i + 1);
          const m = JSON.parse(text);
          c.msgs.push(m);
          if (m.method === undefined) {
            c.replies.push(m);
            continue;
          }
          const r = handler(m, c);
          if (r === 'none' || m.id === undefined) continue;
          if (r && 'error' in r) c.send({ jsonrpc: '2.0', id: m.id, error: r.error });
          else if (r) c.reply(m.id, r.result);
          else if (m.method === 'thread/start') c.reply(m.id, { thread: { id: `th${++threadCounter}` }, model: 'm-def', reasoningEffort: 'medium' });
          else if (m.method === 'thread/resume') c.reply(m.id, { thread: { id: m.params.threadId }, model: 'm-def', reasoningEffort: 'medium' });
          else if (m.method === 'turn/start') {
            const turnId = `tu${++turnCounter}`;
            c.reply(m.id, { turn: { id: turnId, status: 'inProgress' } });
            c.finishTurn(m.params.threadId, turnId);
          } else c.reply(m.id, {});
        }
        cb();
      },
    });
    children.push(c);
    return c;
  }) as any;
  const pool = new CodexPool({ spawn, kill, firstUpdateMs: 10_000, cancelGraceMs: 10_000, versionOf: () => '0.179.0', baseEnv: { PATH: 'p', CODEX_API_KEY: 'sk-secret-key-1', OPENAI_API_KEY: 'sk-secret-key-2', COSYEE_AGENT_TOKEN: 'tok' }, ...opts });
  const all = (method: string) => children.flatMap((c) => c.msgs.filter((m) => m.method === method));
  return { pool, spawn, kill, children, all };
}

const pools: CodexPool[] = [];
afterEach(() => {
  for (const p of pools.splice(0)) p.dispose();
});
function h(opts?: CodexPoolOptions, handler?: Handler) {
  const x = harness(opts, handler);
  pools.push(x.pool);
  return x;
}

function runOpts(over: Partial<CodexRunOptions> = {}): CodexRunOptions {
  return { execPath: 'codex', cwd: process.cwd(), prompt: '做点事', signal: new AbortController().signal, ...over } as CodexRunOptions;
}

async function until(cond: () => boolean, ms = 2000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('until 超时');
    await new Promise((r) => setTimeout(r, 2));
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('Codex 执行代次', () => {
  it.each([undefined, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, 'throw'])('注入返回 %s 时不启动、不读模型', async value => {
    const { pool, spawn } = h({ executionGeneration: () => {
      if (typeof value === 'string') throw new Error('private');
      return value;
    } });
    const options = { execPath: 'codex', cwd: process.cwd() };
    pool.prewarm('codex', options.cwd);
    await expect(pool.run(runOpts())).rejects.toThrow('账号已失效');
    await expect(pool.models(options)).rejects.toThrow('账号已失效');
    expect(spawn).not.toHaveBeenCalled();
  });

  it('显式旧代在启动前拒绝，同代可正常复用', async () => {
    const { pool, spawn } = h({ executionGeneration: () => 2 });
    const account = { id: 'default', dir: null, generation: 1 };
    await expect(pool.run(runOpts({ account }))).rejects.toThrow('失效');
    expect(spawn).not.toHaveBeenCalled();
    account.generation++;
    await pool.run(runOpts({ account }));
    await pool.run(runOpts({ account }));
    expect(spawn).toHaveBeenCalledOnce();
  });

  it('队首失效或取消不阻塞随后合法请求，同代目录冲突不能复用', async () => {
    let generation: number | undefined = 1;
    let delay = true;
    const { pool, all, children, spawn } = h({
      executionGeneration: () => generation, maxPromptsPerProc: 1, maxProcsPerCwd: 1,
    }, (m, c) => {
      if (m.method === 'turn/start' && delay) {
        c.reply(m.id, { turn: { id: 'active', status: 'inProgress' } });
        return 'none';
      }
    });
    const active = pool.run(runOpts());
    await until(() => all('turn/start').length === 1);
    const stale = expect(pool.run(runOpts())).rejects.toThrow('账号已失效');
    const cancel = new AbortController();
    const cancelled = expect(pool.run(runOpts({ signal: cancel.signal }))).rejects.toThrow('取消');
    cancel.abort();
    await cancelled;
    generation = undefined;
    await expect(pool.run(runOpts())).rejects.toThrow('账号已失效');
    generation = 2;
    const current = pool.run(runOpts());
    await until(() => all('turn/start').length === 2);
    const next = pool.run(runOpts());
    expect(pool.runningCount()).toBe(4);
    delay = false;
    const fresh = children[1]!;
    fresh.finishTurn('th2', 'active');
    await Promise.all([stale, current, next]);
    const child = children[0]!;
    child.finishTurn('th1', 'active');
    await active;
    const other = { id: 'default', generation, dir: os.tmpdir() };
    await expect(pool.run(runOpts({ account: other }))).rejects.toThrow('账号已失效');
    expect(all('turn/start')).toHaveLength(3);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(pool.runningCount()).toBe(0);
  });

  it.each([true, false])('旧 waiter 不能随重登跨代，新请求先到=%s', async early => {
    let generation = 1;
    const { pool, children, all, spawn, kill } = h({
      executionGeneration: () => generation, maxPromptsPerProc: 1, maxProcsPerCwd: 1,
    }, (m, c) => {
      if (m.method === 'turn/start' && generation === 1) {
        c.reply(m.id, { turn: { id: 'active', status: 'inProgress' } });
        return 'none';
      }
    });
    kill.mockImplementation(() => {});
    const first = pool.run(runOpts());
    await until(() => all('turn/start').length === 1);
    const waiting = expect(pool.run(runOpts())).rejects.toThrow('账号已失效');
    expect(pool.runningCount()).toBe(2);
    generation++;
    if (early) await pool.run(runOpts());
    expect(kill).not.toHaveBeenCalled();
    const child = children[0]!;
    child.finishTurn('th1', 'active');
    expect((await first).stopReason).toBe('end_turn');
    await waiting;
    expect(spawn).toHaveBeenCalledTimes(early ? 2 : 1);
    expect(pool.stats().processes).toBe(early ? 2 : 1);
    child.emit('close', 0);
    if (!early) await pool.run(runOpts());
    expect(all('turn/start')).toHaveLength(2);
    expect(pool.stats().processes).toBe(1);
    expect(pool.runningCount()).toBe(0);
    children[1]!.emit('close', 0);
  });

  it.each(['thread/start', 'thread/resume', 'onSession'])('%s 等待或回调中失效，不发送正文', async phase => {
    let generation: number | undefined = 1;
    const { pool, all, children } = h({ executionGeneration: () => generation },
      m => m.method === phase ? 'none' : undefined);
    const pending = pool.run(runOpts({
      sessionId: phase === 'thread/resume' ? 'saved' : undefined,
      onSession: () => { if (phase === 'onSession') generation = undefined; },
    }));
    if (phase !== 'onSession') {
      await until(() => !!all(phase).length);
      generation = 2;
      children[0]!.reply(all(phase)[0]!.id, { thread: { id: 'saved' } });
    }
    await expect(pending).rejects.toThrow('失效');
    expect(all('turn/start')).toHaveLength(0);
    expect(pool.runningCount()).toBe(0);
  });

  it('崩溃后重试仍使用原代次，不新建另一代进程', async () => {
    let generation = 1;
    const { pool, spawn, all, children } = h({ executionGeneration: () => generation },
      m => m.method === 'turn/start' ? 'none' : undefined);
    const pending = pool.run(runOpts());
    await until(() => !!all('turn/start').length);
    generation++;
    children[0]!.emit('close', 1);
    await expect(pending).rejects.toThrow('失效');
    expect(spawn).toHaveBeenCalledOnce();
  });

  it('等待模型时换代不允许继续发送', async () => {
    let generation = 1;
    const { pool, all, children } = h({ executionGeneration: () => generation },
      m => m.method === 'model/list' ? 'none' : undefined);
    const pending = pool.run(runOpts());
    await until(() => !!all('model/list').length);
    generation++;
    children[0]!.reply(all('model/list')[0]!.id, { data: [] });
    await expect(pending).rejects.toThrow('失效');
    expect(all('turn/start')).toHaveLength(0);
    expect(pool.runningCount()).toBe(0);
  });

  it('压缩等待恢复时换代，不发 thread/compact/start', async () => {
    let generation = 1;
    const { pool, all } = h({ executionGeneration: () => generation }, m => {
      if (m.method === 'thread/resume') generation++;
      return undefined;
    });
    const result = await pool.compact({ execPath: 'codex', cwd: process.cwd(), sessionId: 's', accountId: 'default',
      signal: new AbortController().signal });
    expect(result).toMatchObject({ ok: false, detail: expect.stringContaining('失效') });
    expect(all('thread/compact/start')).toHaveLength(0);
    expect(pool.runningCount()).toBe(0);
  });

  it('只有进程身份校验时也复核发送窗口', async () => {
    let valid = true;
    const { pool, all } = h({ captureAccount: () => () => valid });
    await expect(pool.run(runOpts({ onSession: () => { valid = false; } }))).rejects.toThrow('失效');
    expect(all('turn/start')).toHaveLength(0);
  });
});

it('启用代理后旧 Codex 不再进池，下一轮使用当前网关', async () => {
  const { pool, children, kill } = h();
  try {
    await pool.run(runOpts());
    expect(children[0]!.env.HTTPS_PROXY).toBeUndefined();
    setProxyRuntime({ mode: 'kernel', gatewayPort: 18080 });
    expect(kill).toHaveBeenCalledWith(children[0]!.pid);
    await pool.run(runOpts());
    expect(children).toHaveLength(2);
    expect(children[1]!.env.HTTPS_PROXY).toBe('http://127.0.0.1:18080');
    expect(children[1]!.env.http_proxy).toBe('http://127.0.0.1:18080');
  } finally {
    resetProxyRuntimeForTest();
  }
});

describe('CodexPool 文本模式', () => {
  const initialized = { result: { userAgent: 'cosyee/0.175.0 (test)' } };
  const config = (enabled: boolean) => ({
    result: { config: { mcp_servers: { 'foo.bar': { enabled }, 'with-hyphen': { enabled } } } },
  });

  it('译文从选号到临时线程启动固定代次，重登只能由新运行器发起', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-text-'));
    let generation = 1;
    const executionGeneration = (id: string) => id === 'same' ? generation : undefined;
    const { pool, children, all } = h({ textOnly: true, executionGeneration }, m => {
      if (m.method === 'initialize') return initialized;
      if (m.method === 'config/read') return config(false);
      if (m.method === 'thread/start' && generation === 1) return 'none';
    });
    const backend = new CodexBackend({
      pool, resolve: () => ({ execPath: 'codex', rawPath: 'codex', installKind: 'custom' }),
      version: () => '0.150.0',
      accounts: { active: () => { throw new Error('禁止回退'); }, accountFor: id => ({ id, dir }), activeLoggedIn: () => true },
    });
    const create = () => createCodexRunner({
      backend: () => backend, cwd: () => dir, candidates: () => ['same'], executionGeneration,
    }, { backend: 'codex', group: 'codex', model: null, effort: null });
    const old = create();
    const run = (runner: typeof old) => runner.run({ text: 'hi', lang: 'zh', signal: new AbortController().signal, onDelta: vi.fn() });
    try {
      const pending = run(old);
      await until(() => all('thread/start').length === 1);
      generation++;
      children[0]!.reply(all('thread/start')[0]!.id, { thread: { id: 'old' } });
      await expect(pending).rejects.toThrow('账号已失效');
      await expect(run(old)).rejects.toThrow('账号已失效');
      expect(all('turn/start')).toHaveLength(0);
      const fresh = create();
      try {
        old.dispose();
        await run(fresh);
        expect(all('turn/start')).toHaveLength(1);
        expect(children).toHaveLength(2);
        expect(pool.runningCount()).toBe(0);
      } finally { fresh.dispose(); }
    } finally {
      old.dispose();
      pool.dispose();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('先验证继承的 MCP 已关闭，再开临时线程；调用方 MCP 不下发', async () => {
    const { pool, children, all, kill } = h({ textOnly: true }, (m, c) => {
      if (m.method === 'initialize') return initialized;
      if (m.method === 'config/read') return config(c.pid === 2000);
      if (m.method === 'turn/start') c.serverRequest(777, 'item/commandExecution/requestApproval', { threadId: m.params.threadId });
    });
    const r = await pool.run(runOpts({
      developerInstructions: 'SYS',
      mcpServers: [{ name: 'caller', type: 'stdio', command: 'never-spawn', args: [], env: {} }],
    }));
    expect(children[0]!.methods()).toEqual(['initialize', 'initialized', 'config/read']);
    expect(kill).toHaveBeenCalledWith(children[0]!.pid);
    expect(children[1]!.args).toContain('mcp_servers={ "foo.bar"={ enabled=false }, "with-hyphen"={ enabled=false } }');
    expect(all('initialize').map((m) => m.params.capabilities.experimentalApi)).toEqual([true, true]);
    expect(all('thread/start')[0]!.params).toMatchObject({
      developerInstructions: 'SYS', sandbox: 'read-only', ephemeral: true, environments: [],
      config: {
        'features.shell_tool': false, 'features.view_image': false, web_search: 'disabled',
        'features.apps': false, 'features.plugins': false, 'features.browser_use': false,
        'features.computer_use': false, 'features.image_generation': false, 'features.hooks': false,
        'features.multi_agent': false, 'features.multi_agent_v2.disable_native_tools': true,
      },
    });
    expect(JSON.stringify(all('thread/start'))).not.toContain('never-spawn');
    expect(all('turn/start')[0]!.params).toMatchObject({
      environments: [], sandboxPolicy: { type: 'readOnly', networkAccess: false },
    });
    expect(children[1]!.replies).toContainEqual(expect.objectContaining({ id: 777, result: { decision: 'decline' } }));
    await expect(pool.run(runOpts({ sessionId: r.sessionId }))).rejects.toThrow('文本模式不支持恢复会话');
    expect(all('thread/resume')).toHaveLength(0);
  });

  it('MCP 配置覆盖未生效时拒绝开启线程', async () => {
    const { pool, all } = h({ textOnly: true }, (m) => {
      if (m.method === 'initialize') return initialized;
      if (m.method === 'config/read') return config(true);
    });
    await expect(pool.run(runOpts())).rejects.toThrow('无法关闭 Codex 文本模式继承的 MCP 服务');
    expect(all('thread/start')).toHaveLength(0);
  });

  it('拒绝可能忽略实验字段的旧版本', async () => {
    const { pool, all } = h({ textOnly: true }, () => ({ result: { userAgent: 'cosyee/0.174.0 (test)' } }));
    await expect(pool.run(runOpts())).rejects.toThrow('当前 Codex 版本不支持安全的文本模式，请升级');
    expect(all('thread/start')).toHaveLength(0);
  });

  it.each(['thread/start', 'turn/start'])('%s 拒绝 environments 时明确报错，不重试取消限制', async (method) => {
    const { pool, all } = h({ textOnly: true }, (m) => {
      if (m.method === 'initialize') return initialized;
      if (m.method === 'config/read') return { result: { config: {} } };
      if (m.method === method) return { error: { code: -32600, message: 'Invalid request: unknown field environments' } };
    });
    await expect(pool.run(runOpts())).rejects.toThrow('当前 Codex 版本不支持安全的文本模式，请升级');
    expect(all(method)).toHaveLength(1);
    expect(all(method)[0]!.params.environments).toEqual([]);
  });
});

describe('CodexPool 基本流程', () => {
  it('握手顺序 + thread/start 参数（只读也给完全访问沙箱、developerInstructions、模型 / 强度）+ 汇总结果', async () => {
    const { pool, children } = h();
    const updates: string[] = [];
    const models: any[] = [];
    const sessions: any[] = [];
    const r = await pool.run(
      runOpts({
        readOnly: true,
        systemPrompt: 'SYS',
        defaults: { model: 'gpt-x', effort: 'high' },
        onUpdate: (u: any) => void updates.push(u.sessionUpdate),
        onModel: (m) => void models.push(m),
        onSession: (id, acc) => void sessions.push([id, acc]),
      }),
    );
    expect(r).toMatchObject({ stopReason: 'end_turn', response: '好的', sessionId: 'th1', accountId: 'default', toolCalls: 0, usage: { totalTokens: 100 } });
    expect(children[0]!.methods()).toEqual(['initialize', 'initialized', 'model/list', 'thread/start', 'turn/start']);
    expect(children[0]!.msgs[0]!.params).toMatchObject({ clientInfo: { name: 'cosyee' } });
    expect(children[0]!.msgs[0]!.params.capabilities).toEqual({ experimentalApi: false, requestAttestation: false });
    const ts = children[0]!.msgs[3]!.params;
    expect(ts).toMatchObject({ cwd: process.cwd(), approvalPolicy: 'never', sandbox: 'read-only', developerInstructions: 'SYS', model: 'gpt-x' });
    const turn = children[0]!.msgs[4]!.params;
    expect(ts).not.toHaveProperty('ephemeral');
    expect(ts).not.toHaveProperty('environments');
    expect(turn).not.toHaveProperty('environments');
    expect(turn).toMatchObject({
      threadId: 'th1',
      input: [{ type: 'text', text: '做点事' }],
      approvalPolicy: 'never',
      sandboxPolicy: { type: 'dangerFullAccess' },
      model: 'gpt-x',
      effort: 'high',
    });
    expect(sessions).toEqual([['th1', 'default']]);
    expect(models).toEqual([{ model: 'm-def', effort: 'high' }]); // onModel 报告服务端实际生效的模型
    expect(updates).toContain('agent_message_chunk');
    const overrides = [
      'features.computer_use=false',
      'features.multi_agent=false',
      'features.goals=false',
      'features.sleep_tool=false',
      'features.plugins=false',
      'features.apps=false',
      'features.tool_suggest=false',
      'features.image_generation=false',
      'features.browser_use=false',
      'skills.include_instructions=false',
      'skills.bundled.enabled=false',
      'tools.experimental_request_user_input.enabled=false',
    ];
    // 固定在最后，前面的参数盖不掉
    const native = [
      'features.multi_agent_v2=false',
      'features.multi_agent_v2.max_concurrent_threads_per_session=1',
      'agents.enabled=false',
      'features.multi_agent_v2.disable_native_tools=true',
    ];
    const caller = children[0]!.args.find((a) => a.startsWith('shell_environment_policy.set.COSYEE_BROWSER_CALLER='))!;
    expect(caller).toMatch(/^shell_environment_policy\.set\.COSYEE_BROWSER_CALLER="p[0-9a-f]{10}"$/);
    expect(children[0]!.args).toEqual(['-c', 'cli_auth_credentials_store="file"', ...overrides.flatMap((v) => ['-c', v]), '-c', caller, ...native.flatMap((v) => ['-c', v]), 'app-server', '--listen', 'stdio://']);
  });

  it('原生子代理禁用参数按 Codex 版本分层', () => {
    const base = [
      '-c', 'features.multi_agent_v2=false',
      '-c', 'features.multi_agent_v2.max_concurrent_threads_per_session=1',
      '-c', 'agents.enabled=false',
    ];
    expect(codexNativeSubagentArgs('0.144.0')).toEqual(base);
    expect(codexNativeSubagentArgs('0.145.0')).toEqual(base);
    expect(codexNativeSubagentArgs('0.162.0')).toEqual(base);
    expect(codexNativeSubagentArgs('0.163.0')).toEqual([
      ...base, '-c', 'features.multi_agent_v2.disable_native_tools=true',
    ]);
    expect(codexNativeSubagentArgs('0.179.0')).toEqual(codexNativeSubagentArgs('0.163.0'));
    // 未知版本只传各版本都认识的三项，握手确认后再补
    expect(codexNativeSubagentArgs(null)).toEqual(base);
    expect(codexNativeSubagentArgs()).toEqual(base);
  });

  it('默认池冷启动无版本缓存时主动探测版本；探测和握手都没有版本时拒绝启动', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-codex-version-'));
    const script = (name: string, stdout: string) => {
      const file = path.join(dir, process.platform === 'win32' ? name + '.cmd' : name);
      if (process.platform === 'win32') fs.writeFileSync(file, `@echo off\r\necho ${stdout}\r\n`);
      else fs.writeFileSync(file, `#!/bin/sh\necho "${stdout}"\n`, { mode: 0o755 });
      return file;
    };
    try {
      for (const c of [
        { name: 'v179', stdout: 'codex-cli 0.179.0', old: false, disable: true },
        { name: 'v145', stdout: 'codex-cli 0.145.0', old: false, disable: false },
        { name: 'v144', stdout: 'codex-cli 0.144.0', old: true, disable: false },
        { name: 'unknown', stdout: 'not-a-version', old: false, disable: null },
      ]) {
        const { pool, children } = h({ versionOf: undefined });
        const execPath = script(c.name, c.stdout);
        if (c.old) {
          await expect(pool.run(runOpts({ execPath }))).rejects.toThrow(/Codex CLI 版本过低（0\.144\.0，需要 0\.145\.0 或更新），请升级/);
          expect(children, c.name).toHaveLength(0);
          continue;
        }
        if (c.disable === null) {
          await expect(pool.run(runOpts({ execPath }))).rejects.toThrow('无法确认 Codex 版本');
          expect(children, c.name).toHaveLength(1);
          expect(children[0]!.methods(), c.name).toEqual(['initialize']);
          continue;
        }
        await pool.run(runOpts({ execPath }));
        const args = children[0]!.args.join(' ');
        expect(args.includes('agents.enabled=false'), c.name).toBe(true);
        expect(args.includes('features.multi_agent_v2.disable_native_tools=true'), c.name).toBe(c.disable);
        expect(args.includes('features.multi_agent_v2=false'), c.name).toBe(true);
        expect(args.includes('features.multi_agent_v2.max_concurrent_threads_per_session=1'), c.name).toBe(true);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('探测版本与实际版本', () => {
    const shake = (version: () => string | null): Handler => (m) => m.method === 'initialize'
      ? { result: version() ? { userAgent: `cosyee/${version()} (test)` } : {} } : undefined;
    const natives = (args: string[]) => args.filter((a) => /^(features\.multi_agent_v2|agents)\b/.test(a));
    const wanted = (v: string | null) => codexNativeSubagentArgs(v).filter((a) => a !== '-c');

    it.each<[string | null, string, number]>([
      ['0.145.0', '0.145.0', 1], ['0.162.9', '0.162.9', 1], ['0.163.0', '0.163.0', 1], ['0.179.0', '0.179.0', 1],
      [null, '0.145.0', 1], [null, '0.162.9', 1], [null, '0.163.0', 2], [null, '0.179.0', 2],
      ['0.162.0', '0.179.0', 2], ['0.179.0', '0.162.0', 2],
    ])('探测 %s、实际 %s：共启动 %i 次，确认参数合适后才进入 initialized', async (probed, actual, starts) => {
      const { pool, children } = h({ versionOf: () => probed }, shake(() => actual));
      expect((await pool.run(runOpts())).stopReason).toBe('end_turn');
      expect(children).toHaveLength(starts);
      expect(natives(children[0]!.args)).toEqual(wanted(probed));
      const args = children.at(-1)!.args;
      expect(natives(args)).toEqual(wanted(actual));
      const keys = args.filter((_, i) => args[i - 1] === '-c').map((v) => v.slice(0, v.indexOf('=')));
      expect(new Set(keys).size).toBe(keys.length);
      if (starts === 2) expect(children[0]!.methods()).toEqual(['initialize']);
      expect(pool.stats().processes).toBe(1);
    });

    it.each<[string | null, string | null, RegExp]>([
      [null, '0.144.9', /版本过低（0\.144\.9，需要 0\.145\.0/],
      ['0.179.0', '0.144.9', /版本过低（0\.144\.9，需要 0\.145\.0/],
      [null, null, /无法确认 Codex 版本，不能保证原生子代理已禁用/],
    ])('探测 %s、实际 %s：拒绝，不建线程，不留进程', async (probed, actual, message) => {
      const { pool, children } = h({ versionOf: () => probed }, shake(() => actual));
      await expect(pool.run(runOpts())).rejects.toThrow(message);
      expect(children.map((c) => c.methods())).toEqual([['initialize']]);
      await until(() => pool.stats().processes === 0);
    });

    it('重开后实际版本又变了：拒绝，不第三次启动', async () => {
      const versions = ['0.179.0', '0.162.0'];
      const { pool, children } = h({ versionOf: () => null }, (m) => m.method === 'initialize'
        ? { result: { userAgent: `cosyee/${versions.shift()} (test)` } } : undefined);
      await expect(pool.run(runOpts())).rejects.toThrow('无法确认 Codex 版本');
      expect(children.map((c) => c.methods())).toEqual([['initialize'], ['initialize']]);
      await until(() => pool.stats().processes === 0);
    });

    it.each([null, '0.179.0'])('探测 %s：握手报错只启动一次，不改成版本诊断', async (probed) => {
      const { pool, children } = h({ versionOf: () => probed }, (m) => m.method === 'initialize'
        ? { error: { code: -32000, message: 'connection reset' } } : undefined);
      const error = await pool.run(runOpts()).then(() => null, (e: Error) => e);
      expect(error?.message).toContain('connection reset');
      expect(error?.message).not.toContain('无法确认 Codex 版本');
      expect(children).toHaveLength(1);
    });

    it('探测不到版本且进程在握手前退出：给出版本诊断，不重试', async () => {
      const { pool, children } = h({ versionOf: () => null }, (m, c) => {
        if (m.method !== 'initialize') return undefined;
        c.crash(1);
        return 'none';
      });
      await expect(pool.run(runOpts())).rejects.toThrow('无法确认 Codex 版本');
      expect(children).toHaveLength(1);
    });

    it('重开途中关闭池：两个进程都结束，不再启动', async () => {
      const { pool, children, kill } = h({ versionOf: () => null }, (m) => {
        if (m.method !== 'initialize') return undefined;
        return children.length === 1 ? { result: { userAgent: 'cosyee/0.179.0 (test)' } } : 'none';
      });
      const failed = expect(pool.run(runOpts())).rejects.toThrow();
      await until(() => children.length === 2 && children[1]!.methods().length === 1);
      pool.stopAll(true);
      await failed;
      expect(new Set(kill.mock.calls.map(([pid]) => pid))).toEqual(new Set([2000, 2001]));
      await until(() => pool.stats().processes === 0);
      expect(children).toHaveLength(2);
    });
  });

  it('0.144.0 委派池在创建进程前拒绝并提示升级', async () => {
    const { pool, children } = h({ versionOf: () => '0.144.0' });
    await expect(pool.run(runOpts())).rejects.toThrow(/Codex CLI 版本过低（0\.144\.0，需要 0\.145\.0 或更新），请升级/);
    expect(children).toHaveLength(0);
  });

  it('同步的 MCP 作为线程级 config 覆盖传给 thread/start 与 thread/resume；没有时不带 config', async () => {
    const { pool, children } = h();
    const mcpServers: SyncedMcp[] = [
      { name: 'my.db', type: 'stdio', command: 'node', args: ['s.js'], env: { K: 'v' } },
      { name: 'web', type: 'http', url: 'https://x/mcp', headers: { Authorization: 'Bearer t' } },
    ];
    const r = await pool.run(runOpts({ mcpServers }));
    const config = {
      'mcp_servers.my_db': { command: 'node', args: ['s.js'], env: { K: 'v' } },
      'mcp_servers.web': { url: 'https://x/mcp', http_headers: { Authorization: 'Bearer t' } },
    };
    expect(children[0]!.msgs.find((m) => m.method === 'thread/start')!.params.config).toEqual(config);
    pool.stopAll();
    await pool.run(runOpts({ sessionId: r.sessionId, mcpServers }));
    expect(children.at(-1)!.msgs.find((m) => m.method === 'thread/resume')!.params.config).toEqual(config);
    await pool.run(runOpts());
    const starts = children.flatMap((c) => c.msgs.filter((m) => m.method === 'thread/start'));
    expect(starts.at(-1)!.params).not.toHaveProperty('config');
  });

  it('会话身份：线程级 config 带 COSYEE_TASK_ID / COSYEE_SESSION_ID，进程级参数不带', async () => {
    const { pool, children } = h();
    const r = await pool.run(runOpts({ taskId: 'job-1', parentSessionId: 'sess-1' }));
    const cfg = children[0]!.msgs.find((m) => m.method === 'thread/start')!.params.config as Record<string, string>;
    expect(cfg['shell_environment_policy.set.COSYEE_TASK_ID']).toBe('job-1');
    expect(cfg['shell_environment_policy.set.COSYEE_SESSION_ID']).toBe('sess-1');
    expect(children[0]!.args.some((a) => a.includes('COSYEE_TASK_ID') || a.includes('COSYEE_SESSION_ID'))).toBe(false);
    pool.stopAll();
    await pool.run(runOpts({ sessionId: r.sessionId, taskId: 'job-1', parentSessionId: 'sess-1' }));
    const resumed = children.at(-1)!.msgs.find((m) => m.method === 'thread/resume')!.params.config as Record<string, string>;
    expect(resumed['shell_environment_policy.set.COSYEE_TASK_ID']).toBe('job-1');
  });

  it('浏览器调用方：进程级 -c 默认值；有 taskId 时线程级 config 按任务覆盖（与 MCP 合并）；进程退出释放进程级 caller', async () => {
    const released: string[] = [];
    setBrowserCallerReleaser((c) => void released.push(c));
    try {
      const { pool, children } = h();
      const mcpServers: SyncedMcp[] = [{ name: 'web', type: 'http', url: 'https://x/mcp', headers: {} }];
      const r = await pool.run(runOpts({ taskId: 'job-1', mcpServers }));
      const key = 'shell_environment_policy.set.COSYEE_BROWSER_CALLER';
      expect(children[0]!.msgs.find((m) => m.method === 'thread/start')!.params.config).toEqual({
        'mcp_servers.web': { url: 'https://x/mcp' },
        [key]: 'job-1',
        'shell_environment_policy.set.COSYEE_TASK_ID': 'job-1',
      });
      pool.stopAll();
      await pool.run(runOpts({ sessionId: r.sessionId, taskId: 'job-1' }));
      expect(children.at(-1)!.msgs.find((m) => m.method === 'thread/resume')!.params.config).toEqual({ [key]: 'job-1', 'shell_environment_policy.set.COSYEE_TASK_ID': 'job-1' });
      // 没有 taskId：不带线程级 config，只剩进程级默认值
      await pool.run(runOpts());
      const starts = children.flatMap((c) => c.msgs.filter((m) => m.method === 'thread/start'));
      expect(starts.at(-1)!.params).not.toHaveProperty('config');
      // 进程退出（stopAll）时释放进程级 caller
      const procCaller = /="(p[0-9a-f]{10})"$/.exec(children[0]!.args.find((a) => a.includes('COSYEE_BROWSER_CALLER'))!)![1];
      expect(released).toContain(procCaller);
    } finally {
      setBrowserCallerReleaser(null);
    }
  });

  it('processFor 带出进程级 browserCaller，与 -c 参数一致', async () => {
    const { pool, children } = h();
    const r = await pool.run(runOpts());
    const info = pool.processFor(r.sessionId);
    expect(children[0]!.args.some((a) => a.endsWith(`="${info?.browserCaller}"`))).toBe(true);
    expect(info?.browserCaller).toMatch(/^p[0-9a-f]{10}$/);
  });

  it('可写：每轮 danger-full-access（无人值守，写工作区外也不失败）；线程本身以只读打开，免得 Codex 把目录写进信任列表', async () => {
    const { pool, children } = h();
    const r = await pool.run(runOpts());
    const ts = children[0]!.msgs.find((m) => m.method === 'thread/start')!.params;
    const turn = children[0]!.msgs.find((m) => m.method === 'turn/start')!.params;
    expect(ts.sandbox).toBe('read-only');
    expect(ts.approvalPolicy).toBe('never');
    expect(turn.sandboxPolicy).toEqual({ type: 'dangerFullAccess' });
    // 续接（换进程走 thread/resume）也只读打开，权限仍由每轮决定
    pool.stopAll();
    await pool.run(runOpts({ sessionId: r.sessionId }));
    const last = children.at(-1)!;
    expect(last.msgs.find((m) => m.method === 'thread/resume')!.params.sandbox).toBe('read-only');
    expect(last.msgs.find((m) => m.method === 'turn/start')!.params.sandboxPolicy).toEqual({ type: 'dangerFullAccess' });
  });

  it('默认模型兜底：未指定模型时显式传入 model/list 的 isDefault；不在列表的模型回退 current 并报告实际模型', async () => {
    const { pool, children } = h({}, (m) => {
      if (m.method === 'model/list') {
        return {
          result: {
            data: [
              { id: 'gpt-5', model: 'gpt-5', displayName: 'GPT-5', hidden: false, isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }, { reasoningEffort: 'ultra' }] },
              { id: 'gpt-5-mini', model: 'gpt-5-mini', displayName: 'GPT-5 Mini', hidden: false, isDefault: false, defaultReasoningEffort: 'low', supportedReasoningEfforts: [{ reasoningEffort: 'none' }, { reasoningEffort: 'low' }] },
            ],
            nextCursor: null,
          },
        };
      }
      if (m.method === 'thread/start') {
        return { result: { thread: { id: 'th-' + Math.random().toString(36).slice(2, 6) }, model: m.params.model ?? 'bad-config-model', reasoningEffort: 'medium' } };
      }
      return undefined;
    });
    const seen1: any[] = [];
    await pool.run(runOpts({ onModel: (m) => seen1.push(m) }));
    const ts1 = children[0]!.msgs.filter((m) => m.method === 'thread/start')[0]!.params;
    expect(ts1.model).toBe('gpt-5');
    expect(seen1).toEqual([{ model: 'gpt-5', effort: 'medium' }]);

    const seen2: any[] = [];
    await pool.run(runOpts({ defaults: { model: 'gpt-6.1-sol-unavailable', effort: 'ultra' }, onModel: (m) => seen2.push(m) }));
    const ts2 = children[0]!.msgs.filter((m) => m.method === 'thread/start')[1]!.params;
    expect(ts2.model).toBe('gpt-5');
    expect(seen2).toEqual([{ model: 'gpt-5', effort: 'ultra' }]);
  });

  it('旧代通知被丢弃，忙任务自然收尾；同账号新进程和另一账号可继续复用', async ({ onTestFinished }) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-owner-'));
    onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
    const a = { id: 'a', dir: path.join(root, 'a') }, b = { id: 'b', dir: path.join(root, 'b') };
    let generation = 1;
    const captureAccount = vi.fn((id: string) => {
      const at = generation;
      return () => id === 'b' || at === generation;
    });
    const onRateLimits = vi.fn();
    const { pool, children, kill, spawn } = h({ onRateLimits, captureAccount, maxProcsPerCwd: 1 }, (m, c) => {
      if (m.method === 'turn/start' && c.pid === 2000) {
        c.reply(m.id, { turn: { id: 't', status: 'inProgress' } });
        return 'none';
      }
    });
    const old = pool.run(runOpts({ account: a }));
    await until(() => !!children[0]?.methods().includes('turn/start'));
    await pool.run(runOpts({ account: b }));
    const notify = (index: number) => children[index]!.notify('account/rateLimits/updated', { index });
    notify(0);
    generation++;
    notify(0);
    notify(1);
    await pool.run(runOpts({ account: a }));
    await pool.run(runOpts({ account: b }));
    await pool.run(runOpts({ account: a }));
    notify(2);
    expect(kill).not.toHaveBeenCalled();
    expect(spawn).toHaveBeenCalledTimes(3);
    expect(captureAccount).toHaveBeenCalledTimes(3);
    expect(pool.stats('a').processes).toBe(2);
    expect(pool.runningCount('a')).toBe(1);
    expect(onRateLimits.mock.calls).toEqual([['a', { index: 0 }], ['b', { index: 1 }], ['a', { index: 2 }]]);
    children[0]!.finishTurn('th1', 't');
    await expect(old).resolves.toMatchObject({ accountId: 'a' });
    expect(kill).toHaveBeenCalledWith(2000);
    expect(pool.stats('a').processes).toBe(1);
    expect(pool.stats('b').processes).toBe(1);
  });

  it('捕获或复核异常时不启动、不发通知，不泄露原因，恢复后可重新预热', async () => {
    let enabled = true;
    const onRateLimits = vi.fn();
    const captureAccount = vi.fn(() => {
      if (!enabled) throw Error('fake capture');
      return () => {
        if (!enabled) throw Error('fake check');
        return true;
      };
    });
    const { pool, children, spawn } = h({ captureAccount, onRateLimits });
    await pool.run(runOpts());
    enabled = false;
    children[0]!.notify('account/rateLimits/updated', {});
    await expect(pool.run(runOpts())).rejects.toThrow(/^账号已失效$/);
    expect(onRateLimits).not.toHaveBeenCalled();
    expect(spawn).toHaveBeenCalledOnce();
    expect(pool.stats().processes).toBe(0);
    enabled = true;
    pool.prewarm('codex', process.cwd());
    await pool.run(runOpts());
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it('account/rateLimits/updated 推送触发 onRateLimits 回调', async () => {
    const got: Array<{ id: string; raw: unknown }> = [];
    const { pool, children } = h({ onRateLimits: (id, raw) => got.push({ id, raw }) });
    await pool.run(runOpts());
    children[0]!.notify('account/rateLimits/updated', { rateLimits: { limitId: 'codex', primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 1760000000 } } });
    expect(got).toHaveLength(1);
    expect(got[0]!.id).toBe('default');
  });

  it('turn 失败：unauthorized → 统一未登录提示；其它 → BackendError 带 sessionId', async () => {
    const mk = (error: any) =>
      h({}, (m, c) => {
        if (m.method !== 'turn/start') return undefined;
        c.reply(m.id, { turn: { id: 'tu1', status: 'inProgress' } });
        c.notify('turn/completed', { threadId: m.params.threadId, turn: { id: 'tu1', status: 'failed', error } });
        return 'none';
      });
    const a = mk({ message: 'x', codexErrorInfo: 'unauthorized' });
    const e1 = await a.pool.run(runOpts()).catch((e) => e);
    expect(e1).toBeInstanceOf(Error);
    expect(e1).not.toBeInstanceOf(BackendError);
    expect(e1.message).toContain('登录');
    const b = mk({ message: '模型炸了', codexErrorInfo: null });
    const e2 = await b.pool.run(runOpts()).catch((e) => e);
    expect(e2).toBeInstanceOf(BackendError);
    expect(e2.message).toBe('模型炸了');
    expect(e2.sessionId).toBe('th1');
  });

  it('模型强度校正：模型缓存里不支持的强度落到该模型默认', async () => {
    const { pool, children } = h({}, (m) => {
      if (m.method !== 'model/list') return undefined;
      return { result: { data: [{ id: 'g', model: 'g', displayName: 'G', hidden: false, isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }] }], nextCursor: null } };
    });
    await pool.run(runOpts({ defaults: { model: 'g', effort: 'max' } }));
    const turn = children[0]!.msgs.find((m) => m.method === 'turn/start')!;
    expect(turn.params.effort).toBe('medium');
  });

  it('默认强度解析为模型默认真实值，支持 persistent 且不下发 default 占位', async () => {
    const { pool, children } = h({}, (m) => {
      if (m.method !== 'model/list') return undefined;
      return { result: { data: [{
        id: 'g', model: 'g', displayName: 'G', hidden: false, isDefault: true,
        defaultReasoningEffort: 'low',
        supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }, { reasoningEffort: 'persistent' }],
      }], nextCursor: null } };
    });
    await pool.run(runOpts({ defaults: { model: 'g', effort: null } }));
    expect(children[0]!.msgs.find((m) => m.method === 'turn/start')!.params.effort).toBe('low');
    await pool.run(runOpts({ defaults: { model: 'g', effort: 'persistent' } }));
    const turns = children[0]!.msgs.filter((m) => m.method === 'turn/start');
    expect(turns.at(-1)!.params.effort).toBe('persistent');
    expect(turns.every((m) => m.params.effort !== 'default')).toBe(true);
  });
});

describe('服务端请求', () => {
  async function approvals(readOnly: boolean) {
    const { pool, children } = h({}, (m, c) => {
      if (m.method !== 'turn/start') return undefined;
      const th = m.params.threadId;
      c.reply(m.id, { turn: { id: 'tu1', status: 'inProgress' } });
      c.serverRequest(101, 'item/commandExecution/requestApproval', { threadId: th, turnId: 'tu1', itemId: 'c1' });
      c.serverRequest(102, 'item/fileChange/requestApproval', { threadId: th, turnId: 'tu1', itemId: 'f1' });
      c.serverRequest(103, 'item/permissions/requestApproval', { threadId: th, turnId: 'tu1', itemId: 'p1', permissions: { network: { enabled: true } } });
      c.serverRequest(104, 'applyPatchApproval', { conversationId: th });
      c.serverRequest(105, 'item/tool/requestUserInput', { threadId: th, turnId: 'tu1', itemId: 'q', questions: [{ id: 'q1', options: [{ label: '选项A' }, { label: '选项B' }] }, { id: 'q2', options: null }] });
      c.serverRequest(106, 'mcpServer/elicitation/request', { threadId: th });
      c.serverRequest(107, 'item/tool/call', { threadId: th, tool: 'x' });
      c.serverRequest(108, 'account/chatgptAuthTokens/refresh', {});
      c.serverRequest(109, 'something/unknown', {});
      setTimeout(() => c.notify('turn/completed', { threadId: th, turn: { id: 'tu1', status: 'completed' } }), 20);
      return 'none';
    });
    await pool.run(runOpts({ readOnly }));
    await until(() => children[0]!.replies.length >= 9);
    const by = (id: number) => children[0]!.replies.find((r) => r.id === id)!;
    return by;
  }

  it('只读也放行审批；提问不挂起；未知请求回 -32601', async () => {
    const by = await approvals(true);
    expect(by(101).result).toEqual({ decision: 'accept' });
    expect(by(102).result).toEqual({ decision: 'accept' });
    expect(by(103).result).toEqual({ permissions: { network: { enabled: true } }, scope: 'turn' });
    expect(by(104).result).toEqual({ decision: 'approved' });
    expect(by(105).result.answers.q1.answers).toEqual(['选项A']);
    expect(by(105).result.answers.q2.answers[0]).toContain('无人值守');
    expect(by(106).result).toMatchObject({ action: 'decline' });
    expect(by(107).result).toMatchObject({ success: false });
    expect(by(108).error.code).toBe(-32601);
    expect(by(109).error.code).toBe(-32601);
  });

  it('可写：审批放行', async () => {
    const by = await approvals(false);
    expect(by(101).result).toEqual({ decision: 'accept' });
    expect(by(102).result).toEqual({ decision: 'accept' });
    expect(by(103).result).toEqual({ permissions: { network: { enabled: true } }, scope: 'turn' });
    expect(by(104).result).toEqual({ decision: 'approved' });
  });
});

describe('并发 / 排队 / 续接', () => {
  it('单进程多线程并发；超过 maxPromptsPerProc 扩容新进程；超过 maxProcsPerCwd 排队', async () => {
    const held: Array<() => void> = [];
    const { pool, children } = h({ maxPromptsPerProc: 2, maxProcsPerCwd: 2 }, (m, c) => {
      if (m.method !== 'turn/start') return undefined;
      const turnId = `u${m.id}`;
      c.reply(m.id, { turn: { id: turnId, status: 'inProgress' } });
      held.push(() => c.finishTurn(m.params.threadId, turnId));
      return 'none';
    });
    const rs = [1, 2, 3, 4, 5].map(() => pool.run(runOpts()));
    await until(() => held.length === 4);
    expect(children).toHaveLength(2);
    expect(pool.runningCount()).toBe(5);
    expect(pool.stats('default')).toEqual({ processes: 2, sessions: 4, busy: 4 });
    expect(pool.stats('default')).toEqual(pool.stats());
    expect(held).toHaveLength(4);
    held.shift()!();
    await until(() => held.length === 4); // 第 5 个拿到槽位
    for (const f of held.splice(0)) f();
    const res = await Promise.all(rs);
    expect(res).toHaveLength(5);
    expect(new Set(res.map((r) => r.sessionId)).size).toBe(5);
    expect(pool.runningCount()).toBe(0);
  });

  it('排队中的任务可取消', async () => {
    const { pool } = h({ maxPromptsPerProc: 1, maxProcsPerCwd: 1 }, (m, c) => {
      if (m.method !== 'turn/start') return undefined;
      c.reply(m.id, { turn: { id: 'u', status: 'inProgress' } });
      return 'none';
    });
    void pool.run(runOpts()).catch(() => {});
    await sleep(30);
    const ac = new AbortController();
    const p = pool.run(runOpts({ signal: ac.signal }));
    await sleep(10);
    ac.abort();
    await expect(p).rejects.toThrow('已取消');
  });

  it('续接：同进程复用线程不再 thread/resume；进程换了则 thread/resume；用量取差值', async () => {
    const { pool, children, all } = h();
    const r1 = await pool.run(runOpts());
    const r2 = await pool.run(runOpts({ sessionId: r1.sessionId }));
    expect(r2.sessionId).toBe(r1.sessionId);
    expect(all('thread/resume')).toHaveLength(0);
    expect(all('thread/start')).toHaveLength(1);
    expect(r2.usage?.totalTokens).toBe(100); // 累计 200 - 基线 100
    pool.retireAll();
    await until(() => children[0]!.msgs.length > 0 && pool.stats().processes === 0);
    const r3 = await pool.run(runOpts({ sessionId: r1.sessionId }));
    expect(r3.sessionId).toBe(r1.sessionId);
    expect(children).toHaveLength(2);
    expect(children[1]!.methods()).toEqual(['initialize', 'initialized', 'thread/resume', 'turn/start']);
    expect(children[1]!.msgs[2]!.params).toMatchObject({ threadId: r1.sessionId, approvalPolicy: 'never' });
  });

  it('同一会话并发续接 → 正在执行中', async () => {
    const { pool } = h({}, (m, c) => {
      if (m.method === 'turn/interrupt') {
        c.reply(m.id, {});
        c.notify('turn/completed', { threadId: m.params.threadId, turn: { id: 'u', status: 'interrupted' } });
        return 'none';
      }
      if (m.method !== 'turn/start') return undefined;
      c.reply(m.id, { turn: { id: 'u', status: 'inProgress' } });
      return 'none';
    });
    const ac = new AbortController();
    let sid = '';
    const p1 = pool.run(runOpts({ signal: ac.signal, onSession: (id) => void (sid = id) }));
    await until(() => !!sid);
    await sleep(10);
    const e = await pool.run(runOpts({ sessionId: sid })).catch((x) => x);
    expect(e).toBeInstanceOf(BackendError);
    expect(e.message).toContain('正在执行中');
    ac.abort();
    await p1.catch(() => {});
  });
});

describe('中断 / 看门狗 / 崩溃', () => {
  it('取消：发 turn/interrupt，收到 interrupted 后抛已取消，进程保持可用', async ({ onTestFinished }) => {
    const { pool, children } = h({}, (m, c) => {
      if (m.method === 'turn/start' && m.params.threadId === 'th1') {
        c.reply(m.id, { turn: { id: 'u1', status: 'inProgress' } });
        return 'none';
      }
      if (m.method === 'turn/interrupt') {
        c.reply(m.id, {});
        c.notify('turn/completed', { threadId: m.params.threadId, turn: { id: 'u1', status: 'interrupted' } });
        return 'none';
      }
      return undefined;
    });
    const ac = new AbortController();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-cancel-'));
    onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
    const account = { id: 'a1', dir: path.join(root, 'a1') };
    const p = pool.run(runOpts({ signal: ac.signal, account }));
    await until(() => children[0]?.methods().includes('turn/start') === true);
    await sleep(10);
    expect(pool.stats('a1')).toEqual({ processes: 1, sessions: 1, busy: 1 });
    expect(pool.stats('a2')).toEqual({ processes: 0, sessions: 0, busy: 0 });
    expect(pool.stopAccount('a1')).toBe(false);
    await pool.run(runOpts({ account: { id: 'a2', dir: path.join(root, 'a2') } }));
    expect(pool.stats('a2')).toEqual({ processes: 1, sessions: 1, busy: 0 });
    expect(pool.stats('a1')).toEqual({ processes: 1, sessions: 1, busy: 1 });
    expect(pool.stats()).toEqual({ processes: 2, sessions: 2, busy: 1 });
    ac.abort();
    await expect(p).rejects.toThrow('已取消');
    expect(pool.stats('a2')).toEqual({ processes: 1, sessions: 1, busy: 0 });
    expect(pool.stopAccount('a2')).toBe(true);
    const itr = children[0]!.msgs.find((m) => m.method === 'turn/interrupt')!;
    expect(itr.params).toEqual({ threadId: 'th1', turnId: 'u1' });
    expect(children[0]!.msgs.filter((m) => m.method === 'thread/unsubscribe').length).toBe(0);
    expect(pool.stats().processes).toBe(1);
    expect(pool.stats('a1')).toEqual({ processes: 1, sessions: 1, busy: 0 });
    expect(pool.runningCount()).toBe(0);
  });

  it('取消后宽限期内没有收尾：进程标记排空，空闲后被回收', async ({ onTestFinished }) => {
    const { pool, children } = h({ cancelGraceMs: 30 }, (m, c) => {
      if (m.method === 'turn/start') {
        c.reply(m.id, { turn: { id: 'u1', status: 'inProgress' } });
        return 'none';
      }
      if (m.method === 'turn/interrupt') return 'none';
      return undefined;
    });
    const ac = new AbortController();
    const account = { id: 'a2', dir: fs.mkdtempSync(path.join(os.tmpdir(), 'codex-drain-')) };
    onTestFinished(() => fs.rmSync(account.dir, { recursive: true, force: true }));
    const p = pool.run(runOpts({ signal: ac.signal, account }));
    await until(() => children[0]?.methods().includes('turn/start') === true);
    await sleep(10);
    expect(pool.stats('a2')).toEqual({ processes: 1, sessions: 1, busy: 1 });
    ac.abort();
    await expect(p).rejects.toThrow('已取消');
    await until(() => pool.stats().processes === 0);
    expect(pool.stats('a2')).toEqual({ processes: 0, sessions: 0, busy: 0 });
  });

  it('首次输出看门狗：第一次卡死 interrupt 后重试，第二次仍卡死 → 无响应错误', async () => {
    const { pool, children } = h({ firstUpdateMs: 30, cancelGraceMs: 30 }, (m, c) => {
      if (m.method === 'turn/start') {
        c.reply(m.id, { turn: { id: `u${m.id}`, status: 'inProgress' } });
        return 'none';
      }
      if (m.method === 'turn/interrupt') {
        c.reply(m.id, {});
        c.notify('turn/completed', { threadId: m.params.threadId, turn: { id: m.params.turnId, status: 'interrupted' } });
        return 'none';
      }
      return undefined;
    });
    const e = await pool.run(runOpts()).catch((x) => x);
    expect(e).toBeInstanceOf(BackendError);
    expect(e.message).toContain('委派任务无响应');
    expect(e.sessionId).toBe('th1');
    expect(children[0]!.msgs.filter((m) => m.method === 'turn/interrupt')).toHaveLength(2);
  });

  it('空闲看门狗：有进度之后长时间无任何通知 → 卡死；工具执行期间暂停', async () => {
    const { pool } = h({ firstUpdateMs: 10_000, idleUpdateMs: 40, cancelGraceMs: 30 }, (m, c) => {
      if (m.method === 'turn/start') {
        c.reply(m.id, { turn: { id: `u${m.id}`, status: 'inProgress' } });
        c.notify('item/agentMessage/delta', { threadId: m.params.threadId, itemId: 'a', delta: '开头' });
        return 'none';
      }
      if (m.method === 'turn/interrupt') {
        c.reply(m.id, {});
        c.notify('turn/completed', { threadId: m.params.threadId, turn: { id: m.params.turnId, status: 'interrupted' } });
        return 'none';
      }
      return undefined;
    });
    const e = await pool.run(runOpts()).catch((x) => x);
    expect(e).toBeInstanceOf(BackendError);
    expect(e.message).toContain('无响应');

    const t = h({ idleUpdateMs: 40, cancelGraceMs: 30 }, (m, c) => {
      if (m.method !== 'turn/start') return undefined;
      const th = m.params.threadId;
      c.reply(m.id, { turn: { id: 'u1', status: 'inProgress' } });
      c.notify('item/started', { threadId: th, turnId: 'u1', item: { type: 'commandExecution', id: 'c1', command: 'sleep' } });
      setTimeout(() => {
        c.notify('item/completed', { threadId: th, turnId: 'u1', item: { type: 'commandExecution', id: 'c1', command: 'sleep', status: 'completed', exitCode: 0 } });
        c.notify('turn/completed', { threadId: th, turn: { id: 'u1', status: 'completed' } });
      }, 150);
      return 'none';
    });
    const r = await t.pool.run(runOpts());
    expect(r.toolCalls).toBe(1);
  });

  it('进程中途崩溃：新进程 thread/resume 重试一次（带重试前缀）；再崩溃则 BackendError', async () => {
    let turns = 0;
    const { pool, children } = h({}, (m, c) => {
      if (m.method !== 'turn/start') return undefined;
      turns++;
      if (turns === 1) {
        c.reply(m.id, { turn: { id: 'u1', status: 'inProgress' } });
        setTimeout(() => c.crash(3), 5);
        return 'none';
      }
      return undefined;
    });
    const r = await pool.run(runOpts({ prompt: '原任务' }));
    expect(r.stopReason).toBe('end_turn');
    expect(children).toHaveLength(2);
    expect(children[1]!.methods()).toEqual(['initialize', 'initialized', 'thread/resume', 'turn/start']);
    const text = children[1]!.msgs[3]!.params.input[0].text as string;
    expect(text.endsWith('原任务')).toBe(true);
    expect(text.length).toBeGreaterThan('原任务'.length);

    const t = h({}, (m, c) => {
      if (m.method !== 'turn/start') return undefined;
      c.reply(m.id, { turn: { id: 'u', status: 'inProgress' } });
      setTimeout(() => c.crash(9), 5);
      return 'none';
    });
    const e = await t.pool.run(runOpts()).catch((x) => x);
    expect(e).toBeInstanceOf(BackendError);
    expect(e.message).toContain('委派进程意外退出');
    expect(t.children).toHaveLength(2);
  });
});

describe('协议不兼容 / 模型 / 账号读取', () => {
  it('-32601 → 标记协议不兼容，availability 给出升级提示，clearIncompatible 后恢复', async () => {
    const { pool } = h({}, (m) => (m.method === 'thread/start' ? { error: { code: -32601, message: 'Method not found: thread/start' } } : undefined));
    let changed = 0;
    const be = new CodexBackend({ pool, resolve: () => ({ execPath: 'codex', rawPath: 'codex', installKind: 'custom' }), version: () => '0.150.0', onChanged: () => void changed++ });
    expect(be.availability()).toEqual({ ok: true });
    await expect(be.run({ cwd: process.cwd(), prompt: 'x', signal: new AbortController().signal })).rejects.toThrow();
    const a = be.availability();
    expect(a.ok).toBe(false);
    expect((a as any).reason).toContain('升级');
    expect(changed).toBe(1);
    be.clearIncompatible();
    expect(be.availability()).toEqual({ ok: true });
  });

  it('availability 顺序：未安装 → 版本过低 → 协议不兼容 → 账号未登录', () => {
    const { pool } = h();
    const info = { execPath: 'codex', rawPath: 'codex', installKind: 'custom' as const };
    let installed: typeof info | null = null;
    let version: string | null = '0.143.9';
    let logged: boolean | 'unknown' = false;
    const accounts: CodexAccountSource = { active: () => ({ id: 'default', dir: null }), accountFor: () => null, activeLoggedIn: () => logged };
    const be = new CodexBackend({ pool, resolve: () => installed, version: () => version, accounts });
    expect((be.availability() as any).reason).toContain('未安装');
    installed = info;
    expect((be.availability() as any).reason).toContain('版本过低');
    version = '0.144.0';
    expect((be.availability() as any).reason).toContain('0.145.0');
    version = '0.145.0';
    expect((be.availability() as any).reason).toContain('未登录');
    logged = 'unknown';
    expect(be.availability()).toEqual({ ok: true });
    version = null;
    expect(be.available()).toBe(true);
  });

  it.each(['account/read', 'account/rateLimits/read', 'model/list'])('%s 换代后拒收迟到结果', async method => {
    let generation = 1;
    const { pool, children, spawn } = h({ captureAccount: () => {
      const at = generation;
      return () => generation === at;
    } }, m => m.method === method && generation === 1 ? 'none' : undefined);
    const o = { execPath: 'codex', cwd: process.cwd() };
    const pending = method === 'account/read' ? pool.readAccount(o)
      : method === 'model/list' ? pool.models(o) : pool.readRateLimitsRaw(o);
    await until(() => !!children[0]?.methods().includes(method));
    const child = children[0]!;
    const query = child.msgs.find(m => m.method === method)!;
    generation++;
    child.reply(query.id, { account: null, data: [{ id: 'old', model: 'old', isDefault: true }], rateLimits: {} });
    await expect(pending).rejects.toThrow('账号已失效');
    expect(pool.cachedModels('codex', 'default')).toBeNull();
    await pool.readRateLimitsRaw(o);
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it('旧账号读取迟到的协议错误不封锁其他账号', async ({ onTestFinished }) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-late-'));
    onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
    let valid = true;
    const { pool, children } = h({ captureAccount: id => () => id === 'b' || valid },
      m => m.method === 'account/read' ? 'none' : undefined);
    const pending = pool.readAccount({ execPath: 'codex', cwd: root, account: { id: 'a', dir: path.join(root, 'a') } });
    await until(() => !!children[0]?.methods().includes('account/read'));
    const child = children[0]!;
    const id = child.msgs.find(m => m.method === 'account/read')!.id;
    valid = false;
    child.send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
    await expect(pending).rejects.toThrow(/^账号已失效$/);
    expect(pool.protocolIncompatible()).toBeNull();
    await expect(pool.run(runOpts({ account: { id: 'b', dir: path.join(root, 'b') } }))).resolves.toMatchObject({ accountId: 'b' });
  });

  it('旧代模型和强度表一起失效，迟到分页不能覆盖新代缓存', async () => {
    let generation = 1;
    let pause = false;
    const page = (effort: string) => ({ data: [{
      id: 'model', model: 'model', displayName: 'Model', isDefault: true,
      defaultReasoningEffort: effort, supportedReasoningEfforts: [{ reasoningEffort: effort }],
    }], nextCursor: null });
    const { pool, children, all, kill } = h({ captureAccount: () => {
      const at = generation;
      return () => generation === at;
    } }, m => m.method !== 'model/list' ? undefined
      : pause ? 'none' : { result: page(generation === 1 ? 'low' : 'high') });
    kill.mockImplementation(() => {});
    const o = { execPath: 'codex', cwd: process.cwd() };
    await pool.models(o);
    expect(pool.cachedModels('codex', 'default')?.current?.effort).toBe('low');
    pause = true;
    const old = pool.models({ ...o, refresh: true });
    await until(() => all('model/list').length === 2);
    generation++;
    expect(pool.cachedModels('codex', 'default')).toBeNull();
    pause = false;
    await pool.models(o);
    children[0]!.reply(all('model/list')[1]!.id, page('low'));
    await expect(old).rejects.toThrow('账号已失效');
    expect(pool.cachedModels('codex', 'default')?.current?.effort).toBe('high');
    await pool.run(runOpts({ defaults: { model: 'model', effort: 'low' } }));
    expect(all('turn/start')[0]!.params.effort).toBe('high');
    expect(children).toHaveLength(2);
    children.forEach(c => c.crash());
  });

  it('最终停服等待枚举进程的 close，阻止关停后再次拉起', async () => {
    const kill = vi.fn();
    const { pool, children } = h({ kill }, m => m.method === 'model/list'
      ? { result: { data: [{ id: 'm', model: 'm', displayName: 'M' }], nextCursor: null } } : undefined);
    const opts = { execPath: 'codex', cwd: process.cwd(), refresh: true };
    await pool.models(opts);
    const closed = vi.fn();
    const before = pool.close();
    expect(pool.close()).toBe(before);
    void before.then(closed);
    expect(kill).toHaveBeenCalledTimes(1);
    children[0]!.emit('exit', 0);
    await expect(pool.models(opts)).rejects.toThrow('已关闭');
    expect(closed).not.toHaveBeenCalled();
    expect(children).toHaveLength(1);
    children[0]!.crash(0);
    await before;
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('model/list 分页拉全并缓存；refresh 强制重取；readAccount 解析登录态', async () => {
    const { pool, all } = h({}, (m) => {
      if (m.method === 'model/list') {
        return m.params.cursor
          ? { result: { data: [{ id: 'b', model: 'b', displayName: 'B', isDefault: true, defaultReasoningEffort: 'low', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] }], nextCursor: null } }
          : { result: { data: [{ id: 'a', model: 'a', displayName: 'A', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }, { id: 'h', model: 'h', hidden: true }], nextCursor: 'c2' } };
      }
      if (m.method === 'account/read') return { result: { account: { type: 'chatgpt', email: 'a@b.c', planType: 'plus' }, requiresOpenaiAuth: true } };
      return undefined;
    });
    const l1 = await pool.models({ execPath: 'codex', cwd: process.cwd() });
    expect(l1.models.map((x) => x.value)).toEqual(['a', 'b']);
    expect(l1.current).toEqual({ model: 'b', effort: 'low' });
    expect(all('model/list')).toHaveLength(2);
    await pool.models({ execPath: 'codex', cwd: process.cwd() });
    expect(all('model/list')).toHaveLength(2);
    await pool.models({ execPath: 'codex', cwd: process.cwd(), refresh: true });
    expect(all('model/list')).toHaveLength(4);
    const acc = await pool.readAccount({ execPath: 'codex', cwd: process.cwd() });
    expect(acc.account).toMatchObject({ type: 'chatgpt', email: 'a@b.c' });
  });

  it('并发刷新模型列表：旧结果不能覆盖新缓存（含新增档位、移除档位与默认变化）', async () => {
    const pending: Array<{ m: Json; c: FakeChild }> = [];
    const { pool } = h({}, (m, c) => {
      if (m.method !== 'model/list') return undefined;
      pending.push({ m, c });
      return 'none';
    });
    const p1 = pool.models({ execPath: 'codex', cwd: process.cwd(), refresh: true });
    const p2 = pool.models({ execPath: 'codex', cwd: process.cwd(), refresh: true });
    await until(() => pending.length === 2);
    const newer = pending[1]!;
    newer.c.reply(newer.m.id, { data: [{
      id: 'g', model: 'g', displayName: 'G', hidden: false, isDefault: true,
      defaultReasoningEffort: 'high', supportedReasoningEfforts: [{ reasoningEffort: 'high' }],
    }], nextCursor: null });
    const latest = await p2;
    expect(latest.models[0]).toMatchObject({ value: 'g', efforts: ['high'], defaultEffort: 'high' });

    const older = pending[0]!;
    older.c.reply(older.m.id, { data: [{
      id: 'g', model: 'g', displayName: 'G', hidden: false, isDefault: true,
      defaultReasoningEffort: 'low', supportedReasoningEfforts: [{ reasoningEffort: 'low' }],
    }], nextCursor: null });
    await p1;
    expect(pool.cachedModels('codex', 'default')?.models[0]).toMatchObject({
      value: 'g', efforts: ['high'], defaultEffort: 'high',
    });
    await expect(pool.models({ execPath: 'codex', cwd: process.cwd() })).resolves.toMatchObject({
      models: [{ value: 'g', efforts: ['high'], defaultEffort: 'high' }],
    });
  });
});

describe('回收 / 保活 / 账号', () => {
  it('sweep：空闲线程被关闭（thread/unsubscribe），空闲主进程超时回收；hold 期间保活', async () => {
    let now = 1_000_000;
    const { pool, all } = h({ now: () => now, sessionIdleMs: 1000, processIdleMs: 5000, activeAccountId: () => 'default' });
    await pool.run(runOpts());
    expect(pool.stats()).toMatchObject({ processes: 1, sessions: 1, busy: 0 });
    const release = pool.hold('codex', process.cwd());
    now += 2000;
    pool.sweep();
    await until(() => all('thread/unsubscribe').length === 1);
    expect(pool.stats().sessions).toBe(0);
    now += 10_000;
    pool.sweep();
    expect(pool.stats().processes).toBe(1); // 被 hold
    release();
    release(); // 幂等
    pool.sweep();
    expect(pool.stats().processes).toBe(0);
  });

  it('retireAll：空闲进程立即回收；执行中进程排空后回收', async () => {
    const turns: Array<() => void> = [];
    const { pool, kill } = h({}, (m, c) => {
      if (m.method !== 'turn/start') return undefined;
      c.reply(m.id, { turn: { id: 'u', status: 'inProgress' } });
      turns.push(() => c.finishTurn(m.params.threadId, 'u'));
      return 'none';
    });
    const p = pool.run(runOpts());
    await until(() => turns.length === 1);
    pool.retireAll();
    expect(pool.stats().processes).toBe(1);
    expect(kill).not.toHaveBeenCalled();
    turns[0]!();
    await p;
    await until(() => pool.stats().processes === 0);
    expect(kill).toHaveBeenCalledTimes(1);
  });

  it('迟到 reset 不排空当前代任务，完成后原进程可继续复用', async () => {
    let hold = true;
    const { pool, children, spawn, kill } = h({ captureAccount: () => () => true }, (m, c) => {
      if (hold && m.method === 'turn/start') {
        c.reply(m.id, { turn: { id: 'active', status: 'inProgress' } });
        return 'none';
      }
    });
    const task = pool.run(runOpts());
    await until(() => !!children[0]?.methods().includes('turn/start'));
    pool.resetAccount('default');
    hold = false;
    children[0]!.finishTurn('th1', 'active');
    await task;
    await pool.run(runOpts());
    expect(kill).not.toHaveBeenCalled();
    expect(spawn).toHaveBeenCalledOnce();
  });

  it('resetAccount 只影响该账号，跨工作目录汇总同账号的全部进程', async ({ onTestFinished }) => {
    const { pool } = h();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-stats-'));
    onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
    const a: CodexAccountRef = { id: 'a1', dir: path.join(root, 'a1') };
    const b: CodexAccountRef = { id: 'a2', dir: path.join(root, 'a2') };
    await pool.run(runOpts({ account: a }));
    await pool.run(runOpts({ account: b }));
    expect(pool.stats().processes).toBe(2);
    await pool.run(runOpts({ account: a, cwd: root }));
    expect(pool.stats()).toEqual({ processes: 3, sessions: 3, busy: 0 });
    expect(pool.stats('a1')).toEqual({ processes: 2, sessions: 2, busy: 0 });
    expect(pool.stats('a2')).toEqual({ processes: 1, sessions: 1, busy: 0 });
    expect(pool.stats('')).toEqual({ processes: 0, sessions: 0, busy: 0 });
    pool.resetAccount('a1');
    await until(() => pool.stats().processes === 1);
    expect(pool.stats('a1')).toEqual({ processes: 0, sessions: 0, busy: 0 });
    expect(pool.stats('a2')).toEqual(pool.stats());
    expect(pool.stopAccount('a2')).toBe(true);
    expect(pool.stats().processes).toBe(0);
    expect(pool.stats('a2')).toEqual({ processes: 0, sessions: 0, busy: 0 });
  });

  it('stopAll：有任务时 force=false 不动；dispose 杀掉全部', async () => {
    const { pool, kill } = h({}, (m, c) => {
      if (m.method !== 'turn/start') return undefined;
      c.reply(m.id, { turn: { id: 'u', status: 'inProgress' } });
      return 'none';
    });
    const ac = new AbortController();
    const p = pool.run(runOpts({ signal: ac.signal, }));
    p.catch(() => {});
    await sleep(40);
    expect(pool.stopAll()).toEqual({ stopped: false, running: 1 });
    expect(pool.stopAll(true).stopped).toBe(true);
    expect(kill).toHaveBeenCalled();
    await p.catch(() => {});
  });
});

describe('进程环境', () => {
  it('默认账号与添加的账号都用自己的 CODEX_HOME 且不泄漏宿主密钥；Cosyee 内部变量一律清掉', async () => {
    const { pool, children } = h();
    await pool.run(runOpts());
    const defaultHome = codexDefaultAccountHome();
    expect(defaultHome).toBe(path.join(process.env.COSYEE_HOME!, 'codex-accounts', 'default'));
    expect(children[0]!.env.CODEX_HOME).toBe(path.resolve(defaultHome));
    expect(children[0]!.env.CODEX_API_KEY).toBeUndefined();
    expect(children[0]!.env.OPENAI_API_KEY).toBeUndefined();
    expect(children[0]!.env.COSYEE_AGENT_TOKEN).toBeUndefined();
    const caller0 = children[0]!.args.find((a) => a.startsWith('shell_environment_policy.set.COSYEE_BROWSER_CALLER='))!;
    expect(caller0).toMatch(/^shell_environment_policy\.set\.COSYEE_BROWSER_CALLER="p[0-9a-f]{10}"$/);
    expect(children[0]!.args).toEqual(['-c', 'cli_auth_credentials_store="file"', ...DELEGATE_FEATURE_ARGS, '-c', caller0, ...codexNativeSubagentArgs('0.179.0'), 'app-server', '--listen', 'stdio://']);
    expect(fs.existsSync(path.join(defaultHome, 'config.toml'))).toBe(true);

    const dir = path.join(os.tmpdir(), `cosyee-codex-env-${Date.now()}`);
    await pool.run(runOpts({ account: { id: 'acc', dir } }));
    const env = children[1]!.env;
    expect(env.CODEX_HOME).toBe(path.resolve(dir));
    expect(env.CODEX_API_KEY).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.COSYEE_AGENT_TOKEN).toBeUndefined();
    const caller1 = children[1]!.args.find((a) => a.startsWith('shell_environment_policy.set.COSYEE_BROWSER_CALLER='))!;
    expect(caller1).toMatch(/^shell_environment_policy\.set\.COSYEE_BROWSER_CALLER="p[0-9a-f]{10}"$/);
    expect(children[1]!.args).toEqual(['-c', 'cli_auth_credentials_store="file"', ...DELEGATE_FEATURE_ARGS, '-c', caller1, ...codexNativeSubagentArgs('0.179.0'), 'app-server', '--listen', 'stdio://']);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('ensureCodexHome 首次生成最小 config.toml，已存在时不覆盖', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-codex-home-'));
    const dir = path.join(root, 'default');
    const file = path.join(dir, 'config.toml');
    ensureCodexHome(dir);
    const settings = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim() && !l.startsWith('#'));
    expect(settings).toEqual(['cli_auth_credentials_store = "file"']);
    fs.writeFileSync(file, 'model = "mine"\n');
    ensureCodexHome(dir);
    expect(fs.readFileSync(file, 'utf8')).toBe('model = "mine"\n');
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe('按需压缩与原生兜底', () => {
  const mkBackend = (pool: CodexPool) =>
    new CodexBackend({
      pool,
      resolve: () => ({ execPath: 'codex', rawPath: 'codex', installKind: 'custom' }),
      version: () => '0.174.0',
    });

  it('原生兜底：进程参数不写死 19 万；已知窗口模型按 nativeCompactTokens(window) 下发，未知窗口不设', async () => {
    const { pool, children } = h();
    // gpt-5（400k 窗口）→ 360000
    await pool.run(runOpts({ defaults: { model: 'gpt-5', effort: null } }));
    expect(children[0]!.args.some((a) => a.includes('model_auto_compact_token_limit'))).toBe(false);
    const ts1 = children[0]!.msgs.filter((m) => m.method === 'thread/start')[0]!.params;
    expect(ts1.config).toEqual({
      model_auto_compact_token_limit: 360_000,
      model_auto_compact_token_limit_scope: 'total',
    });
    // gpt-5.4（1050k 窗口）→ 945000
    await pool.run(runOpts({ defaults: { model: 'gpt-5.4', effort: null } }));
    const ts2 = children[0]!.msgs.filter((m) => m.method === 'thread/start')[1]!.params;
    expect(ts2.config).toEqual({
      model_auto_compact_token_limit: 945_000,
      model_auto_compact_token_limit_scope: 'total',
    });
    // 未知窗口模型 → 不设 config
    await pool.run(runOpts({ defaults: { model: 'custom-unknown-model', effort: null } }));
    const ts3 = children[0]!.msgs.filter((m) => m.method === 'thread/start')[2]!.params;
    expect(ts3).not.toHaveProperty('config');
  });

  it('compact 成功：发 thread/compact/start，上报 before/after、进度与用量，压缩后线程可继续 run', async () => {
    const { pool, children } = h({}, (m, c) => {
      if (m.method !== 'thread/compact/start') return undefined;
      const tid = m.params.threadId;
      c.reply(m.id, {});
      c.notify('turn/started', { threadId: tid, turn: { id: 'tc1', status: 'inProgress' } });
      c.notify('item/started', { threadId: tid, turnId: 'tc1', item: { type: 'contextCompaction', id: 'cc1', startedAtMs: 1000, completedAtMs: null } });
      c.notify('item/completed', { threadId: tid, turnId: 'tc1', item: { type: 'contextCompaction', id: 'cc1', startedAtMs: 1000, completedAtMs: 2000 } });
      c.notify('thread/tokenUsage/updated', {
        threadId: tid,
        turnId: 'tc1',
        tokenUsage: {
          total: { totalTokens: 130, inputTokens: 115, cachedInputTokens: 0, outputTokens: 15, reasoningOutputTokens: 0 },
          last: { totalTokens: 30, inputTokens: 25, cachedInputTokens: 10, outputTokens: 5, reasoningOutputTokens: 0 },
          modelContextWindow: 400_000,
        },
      });
      c.notify('turn/completed', { threadId: tid, turn: { id: 'tc1', status: 'completed' } });
      return 'none';
    });
    const be = mkBackend(pool);
    const r1 = await be.run({ cwd: process.cwd(), prompt: '第一轮', signal: new AbortController().signal });
    const updates: Json[] = [];
    const usages: Array<{ pt: any; win: number | null }> = [];
    const cr = await be.compact({
      cwd: process.cwd(),
      sessionId: r1.sessionId,
      accountId: 'default',
      signal: new AbortController().signal,
      onUpdate: (u) => void updates.push(u),
      onUsage: (pt, win) => void usages.push({ pt, win }),
    });
    expect(cr).toEqual({ ok: true, before: 90, after: 25 });
    expect(children[0]!.msgs.filter((m) => m.method === 'thread/compact/start').map((m) => m.params)).toEqual([{ threadId: r1.sessionId }]);
    expect(updates.map((u) => u.content?.text)).toEqual(['正在压缩上下文…\n', '上下文压缩完成\n']);
    expect(usages).toHaveLength(1);
    expect(usages[0]!.win).toBe(400_000);
    expect(usages[0]!.pt).toMatchObject({ input: 15, read: 10, output: 5 });
    // 压缩后线程可继续 turn/start，不需重新 resume
    const r2 = await be.run({ cwd: process.cwd(), sessionId: r1.sessionId, accountId: 'default', prompt: '续接', signal: new AbortController().signal });
    expect(r2.stopReason).toBe('end_turn');
    expect(children[0]!.msgs.filter((m) => m.method === 'thread/resume')).toHaveLength(0);
  });

  it('compact 兜底：缺少 item/completed 时仅凭 turn/completed(completed) 返回 ok:true；线程未加载时先 thread/resume', async () => {
    const { pool, children } = h({}, (m, c) => {
      if (m.method !== 'thread/compact/start') return undefined;
      const tid = m.params.threadId;
      c.reply(m.id, {});
      c.notify('turn/started', { threadId: tid, turn: { id: 'tc2', status: 'inProgress' } });
      c.notify('turn/completed', { threadId: tid, turn: { id: 'tc2', status: 'completed' } });
      return 'none';
    });
    const be = mkBackend(pool);
    const cr = await be.compact({
      cwd: process.cwd(),
      sessionId: 'th-cold',
      accountId: 'default',
      signal: new AbortController().signal,
    });
    expect(cr).toEqual({ ok: true });
    expect(children[0]!.methods()).toEqual(['initialize', 'initialized', 'thread/resume', 'thread/compact/start']);
  });

  it('compact 失败：error 通知 + turn/completed(failed) 返回 ok:false 带错误文字；RPC 报错也返回 ok:false 不标记不兼容', async () => {
    const { pool } = h({}, (m, c) => {
      if (m.method !== 'thread/compact/start') return undefined;
      const tid = m.params.threadId;
      c.reply(m.id, {});
      c.notify('turn/started', { threadId: tid, turn: { id: 'tc-err', status: 'inProgress' } });
      c.notify('error', { threadId: tid, turnId: 'tc-err', error: { message: 'quota exhausted', codexErrorInfo: 'usageLimitExceeded' }, willRetry: false });
      c.notify('turn/completed', { threadId: tid, turn: { id: 'tc-err', status: 'failed' } });
      return 'none';
    });
    const be = mkBackend(pool);
    const r1 = await be.run({ cwd: process.cwd(), prompt: 'x', signal: new AbortController().signal });
    const cr = await be.compact({ cwd: process.cwd(), sessionId: r1.sessionId, accountId: 'default', signal: new AbortController().signal });
    expect(cr.ok).toBe(false);
    expect(cr.before).toBe(90);
    expect(cr.detail).toContain('额度');

    const rpc = h({}, (m) => (m.method === 'thread/compact/start' ? { error: { code: -32601, message: 'Method not found: thread/compact/start' } } : undefined));
    const be2 = mkBackend(rpc.pool);
    const cr2 = await be2.compact({ cwd: process.cwd(), sessionId: 'th-x', accountId: 'default', signal: new AbortController().signal });
    expect(cr2.ok).toBe(false);
    expect(cr2.detail).toContain('Method not found');
    expect(be2.availability()).toEqual({ ok: true });
  });

  it('compact 超时：发 turn/interrupt 并返回 ok:false', async () => {
    const { pool, children } = h({ compactTimeoutMs: 40, cancelGraceMs: 40 }, (m, c) => {
      if (m.method === 'thread/compact/start') {
        c.reply(m.id, {});
        c.notify('turn/started', { threadId: m.params.threadId, turn: { id: 'tc-slow', status: 'inProgress' } });
        return 'none';
      }
      if (m.method === 'turn/interrupt') {
        c.reply(m.id, {});
        c.notify('turn/completed', { threadId: m.params.threadId, turn: { id: m.params.turnId, status: 'interrupted' } });
        return 'none';
      }
      return undefined;
    });
    const be = mkBackend(pool);
    const r1 = await be.run({ cwd: process.cwd(), prompt: 'x', signal: new AbortController().signal });
    const cr = await be.compact({ cwd: process.cwd(), sessionId: r1.sessionId, accountId: 'default', signal: new AbortController().signal });
    expect(cr.ok).toBe(false);
    expect(cr.detail).toContain('超时');
    const itr = children[0]!.msgs.find((m) => m.method === 'turn/interrupt');
    expect(itr?.params).toEqual({ threadId: r1.sessionId, turnId: 'tc-slow' });
  });

  it('compact 线程 busy：返回 ok:false 且不发 thread/compact/start', async () => {
    const { pool, children } = h({}, (m, c) => {
      if (m.method === 'turn/start') {
        c.reply(m.id, { turn: { id: 'u-busy', status: 'inProgress' } });
        return 'none';
      }
      if (m.method === 'turn/interrupt') {
        c.reply(m.id, {});
        c.notify('turn/completed', { threadId: m.params.threadId, turn: { id: 'u-busy', status: 'interrupted' } });
        return 'none';
      }
      return undefined;
    });
    const be = mkBackend(pool);
    const ac = new AbortController();
    let sid = '';
    const p = be.run({ cwd: process.cwd(), prompt: '跑着', signal: ac.signal, onSession: (id) => void (sid = id) });
    await until(() => !!sid);
    await sleep(10);
    const cr = await be.compact({ cwd: process.cwd(), sessionId: sid, accountId: 'default', signal: new AbortController().signal });
    expect(cr.ok).toBe(false);
    expect(cr.detail).toContain('正在执行中');
    expect(children[0]!.msgs.filter((m) => m.method === 'thread/compact/start')).toHaveLength(0);
    ac.abort();
    await p.catch(() => {});
  });

  it('compact 取消：o.signal 中止时发 turn/interrupt 并抛已取消，进程保持可用', async () => {
    const { pool, children } = h({}, (m, c) => {
      if (m.method === 'thread/compact/start') {
        c.reply(m.id, {});
        c.notify('turn/started', { threadId: m.params.threadId, turn: { id: 'tc-abort', status: 'inProgress' } });
        return 'none';
      }
      if (m.method === 'turn/interrupt') {
        c.reply(m.id, {});
        c.notify('turn/completed', { threadId: m.params.threadId, turn: { id: 'tc-abort', status: 'interrupted' } });
        return 'none';
      }
      return undefined;
    });
    const be = mkBackend(pool);
    const r1 = await be.run({ cwd: process.cwd(), prompt: 'x', signal: new AbortController().signal });
    const ac = new AbortController();
    const p = be.compact({ cwd: process.cwd(), sessionId: r1.sessionId, accountId: 'default', signal: ac.signal });
    await until(() => children[0]!.msgs.some((m) => m.method === 'thread/compact/start'));
    await sleep(10);
    ac.abort();
    await expect(p).rejects.toThrow('已取消');
    const itr = children[0]!.msgs.find((m) => m.method === 'turn/interrupt');
    expect(itr?.params).toEqual({ threadId: r1.sessionId, turnId: 'tc-abort' });
    expect(pool.stats().processes).toBe(1);
    expect(pool.runningCount()).toBe(0);
  });
});
