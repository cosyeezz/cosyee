import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CachePoint, DelegateEffort } from '@cosyee/shared';
import {
  AcpBackend,
  AcpPool,
  AcpRpcError,
  DEFAULT_PROMPTS_PER_PROC,
  MAX_DELEGATES_PER_CWD,
  type AcpCachedModels,
  type AcpConfigureSessionContext,
  type AcpFlavor,
  type AcpPoolOptions,
  type AcpSessionRpc,
  type AcpUsageAdapter,
} from './delegate/acpPool.js';
import { type AcpAccountRef } from './delegate/parse/acp.js';
import { agyAcpFlavor } from './delegate/agyAcp.js';
import { codebuddyAcpFlavor } from './delegate/codebuddyAcp.js';
import { resetProxyRuntimeForTest, setProxyRuntime } from './proxy/runtime.js';

type Json = Record<string, any>;
type Reply = { result: Json } | { error: Json } | 'none' | undefined;
type Handler = (m: Json, c: FakeChild) => Reply;

interface FakeChild extends EventEmitter {
  stdout: PassThrough;
  stderr: PassThrough;
  stdin: Writable;
  pid: number;
  msgs: Json[];
  replies: Json[];
  send(o: Json): void;
  reply(id: number, result: Json): void;
  update(sessionId: string, update: Json): void;
  methods(): string[];
}

function createFakeFlavor(overrides: Partial<AcpFlavor> = {}): AcpFlavor {
  return {
    id: 'mockcli',
    label: 'MockCLI',
    spawnArgs: (account) => ['--acp', ...(account.dir ? ['--profile', account.id] : [])],
    spawnEnv: (account) => ({
      ...process.env,
      ...(account.dir ? { MOCKCLI_CONFIG_DIR: account.dir } : {}),
    }),
    newSessionParams: ({ systemPrompt }) =>
      systemPrompt ? { _meta: { mockcli: { appendSystemPrompt: systemPrompt } } } : undefined,
    loadSessionParams: ({ account }) => ({ _meta: { mockcli: { loadedFor: account.id } } }),
    notLoggedInMessage: (account: AcpAccountRef) =>
      account.id === 'default' ? 'MockCLI 未登录' : `MockCLI 账号「${account.label || account.id}」未登录`,
    parseModels: (models, at) => {
      const list: Json[] = Array.isArray(models?.availableModels) ? models.availableModels : [];
      if (!list.length) return null;
      const currentModelId = typeof models?.currentModelId === 'string' && models.currentModelId ? models.currentModelId : undefined;
      const metaById = new Map<string, Json>();
      const parsed = list.map((m) => {
        if (m._meta) metaById.set(m.modelId, m._meta);
        const effortOpts: Json[] = Array.isArray(m._meta?.effortOptions) ? m._meta.effortOptions : [];
        const efforts = effortOpts.map((e) => e.value as DelegateEffort);
        return { value: m.modelId as string, displayName: (m.name as string) || (m.modelId as string), efforts };
      });
      return {
        list: {
          models: parsed,
          current: currentModelId ? { model: currentModelId, effort: null } : null,
          at,
        },
        currentModelId,
        raw: metaById,
      };
    },
    async configureSession({ session, runOptions, isNewSession, isFirstAttempt }) {
      if (isFirstAttempt) {
        const modeId = runOptions.readOnly || runOptions.agentReadOnly ? 'plan' : 'bypassPermissions';
        await session.request('session/set_mode', { sessionId: session.sessionId, modeId });
      }
      if (isNewSession && runOptions.defaults?.model && runOptions.defaults.model !== session.model) {
        await session.request('session/set_model', { sessionId: session.sessionId, modelId: runOptions.defaults.model });
        session.model = runOptions.defaults.model;
      }
      const effort = isNewSession ? (runOptions.defaults?.effort ?? runOptions.effort ?? null) : null;
      if (effort) {
        await session.request('session/set_config_option', {
          sessionId: session.sessionId,
          configId: 'reasoning_effort',
          value: effort,
        });
      }
      if (session.model) {
        runOptions.onModel?.({ model: session.model, effort });
      }
    },
    createUsageAdapter: ({ sessionId, model, cachedModels }): AcpUsageAdapter => {
      const metaById = cachedModels?.raw as Map<string, Json> | undefined;
      let ctxWin: number | null = model ? (metaById?.get(model)?.maxInputTokens ?? null) : null;
      const reasoningById = new Map<string, number>();
      return {
        window: () => ctxWin,
        reasoningOf: (id) => reasoningById.get(id) ?? 0,
        push: (raw): CachePoint[] => {
          const u = raw as Json;
          if (u?.sessionUpdate !== 'usage_update') return [];
          if (typeof u.size === 'number' && u.size > 0) ctxWin = u.size;
          const msgId = u._meta?.['mockcli.ai/messageId'];
          const usage = u._meta?.usage;
          if (!msgId || !usage) return [];
          const id = `mockcli:${sessionId}:${msgId}`;
          const reasoning = Number(usage.completion_tokens_details?.reasoning_tokens ?? 0);
          if (reasoning > 0) reasoningById.set(id, reasoning);
          const read = Number(usage.prompt_tokens_details?.cached_tokens ?? 0);
          const input = Math.max(0, Number(usage.prompt_tokens ?? 0) - read);
          const denom = input + read;
          return [
            {
              id,
              turn: 0,
              input,
              create: 0,
              read,
              rate: denom > 0 ? (read / denom) * 100 : 0,
              output: Number(usage.completion_tokens ?? 0),
              ...(model ? { model } : {}),
            },
          ];
        },
      };
    },
    ...overrides,
  };
}

function harness(flavor: AcpFlavor, opts: Partial<AcpPoolOptions> = {}, handler: Handler = () => undefined) {
  const children: FakeChild[] = [];
  let sessionCounter = 0;
  const kill = vi.fn();
  const spawn = vi.fn(() => {
    const c = new EventEmitter() as FakeChild;
    c.stdout = new PassThrough();
    c.stderr = new PassThrough();
    c.pid = 2000 + children.length;
    c.msgs = [];
    c.replies = [];
    c.send = (o) => void c.stdout.write(JSON.stringify(o) + '\n');
    c.reply = (id, result) => c.send({ jsonrpc: '2.0', id, result });
    c.update = (sessionId, update) => c.send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } });
    c.methods = () => c.msgs.filter((m) => m.method).map((m) => m.method);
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
          else if (m.method === 'session/new') c.reply(m.id, { sessionId: `ms${++sessionCounter}` });
          else if (m.method === 'session/prompt') c.reply(m.id, { stopReason: 'end_turn' });
          else c.reply(m.id, {});
        }
        cb();
      },
    });
    children.push(c);
    return c;
  }) as any;
  const pool = new AcpPool({ flavor, spawn, kill, firstUpdateMs: 10_000, cancelGraceMs: 10_000, ...opts });
  return { pool, spawn, kill, children };
}

const pools: AcpPool[] = [];
afterEach(() => {
  for (const p of pools.splice(0)) p.dispose();
});

describe('通用 AcpFlavor 抽象', () => {
  it('网关未就绪时阻断 CodeBuddy 模型探测，就绪后直连委派不继承代理环境', async () => {
    const flavor = createFakeFlavor({
      id: codebuddyAcpFlavor.id,
      gatewayDomains: codebuddyAcpFlavor.gatewayDomains,
      spawnEnv: () => ({ No_Proxy: '*', HTTPS_PROXY: 'http://old' }),
    });
    const { pool, spawn } = harness(flavor, {}, m => m.method === 'session/new'
      ? { result: { sessionId: 'cb', models: { availableModels: [{ modelId: 'mock' }] } } } : undefined);
    pools.push(pool);
    try {
      const models = () => pool.models({ binPath: 'mockcli', cwd: process.cwd(), account: { id: 'cb', label: 'test', dir: null } });
      for (const directBackends of [[], ['codebuddy' as const]]) {
        setProxyRuntime({ mode: 'kernel', gatewayPort: null, directBackends });
        pool.prewarm('mockcli', process.cwd());
        await expect(models()).rejects.toThrow('代理未就绪');
        expect(spawn).not.toHaveBeenCalled();
      }
      setProxyRuntime({ gatewayPort: 3128 });
      await models();
      expect(Object.keys(spawn.mock.calls[0][2].env).filter(k => /_proxy$|^JAVA_TOOL_OPTIONS$|^GIT_SSH_COMMAND$/i.test(k))).toEqual([]);
    } finally {
      resetProxyRuntimeForTest();
    }
  });

  it('CodeBuddy 最终启动环境只绕过本地域名，切换网关回收旧进程', async () => {
    const flavor = createFakeFlavor({
      gatewayDomains: codebuddyAcpFlavor.gatewayDomains,
      spawnEnv: () => ({ No_Proxy: '*', no_proxy: '.tencent.com', WorkBuddy_Proxy_Source: 'system', HTTPS_PROXY: 'http://old' }),
    });
    const { pool, spawn, kill } = harness(flavor, {}, m => m.method === 'session/new'
      ? { result: { sessionId: 'cb', models: { availableModels: [{ modelId: 'mock' }] } } } : undefined);
    pools.push(pool);
    try {
      setProxyRuntime({ mode: 'kernel', gatewayPort: 3128, directDomains: ['localhost', '.local', '.ts.net', 'tencent.com'] });
      await pool.models({ binPath: 'mockcli', cwd: process.cwd(), account: { id: 'cb', label: 'test', dir: null } });
      const env = spawn.mock.calls[0][2].env;
      expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:3128');
      expect(env.NO_PROXY).toBe(env.no_proxy);
      expect(env.NO_PROXY.split(',')).toEqual(expect.arrayContaining(['localhost', '.local', '.ts.net']));
      expect(env.NO_PROXY).not.toContain('tencent.com');
      expect(env.WorkBuddy_Proxy_Source).toBeUndefined();
      expect(env.No_Proxy).toBeUndefined();
      setProxyRuntime({ gatewayPort: null });
      expect(kill).toHaveBeenCalledWith(2000);
    } finally {
      resetProxyRuntimeForTest();
    }
  });

  it('spawnArgs / spawnEnv / newSessionParams / configureSession / parseModels / createUsageAdapter 全部正确触发', async () => {
    const flavor = createFakeFlavor();
    const modelsPayload = {
      currentModelId: 'glm-5',
      availableModels: [
        {
          modelId: 'glm-5',
          name: 'GLM-5',
          _meta: {
            maxInputTokens: 200000,
            effortOptions: [
              { value: 'low', name: 'Low' },
              { value: 'high', name: 'High' },
            ],
            credits: 1,
          },
        },
        {
          modelId: 'deepseek-v3',
          name: 'DeepSeek V3',
          _meta: { maxInputTokens: 128000, effortOptions: [] },
        },
      ],
    };

    const { pool, spawn, children } = harness(flavor, {}, (m, c) => {
      if (m.method === 'session/new') return { result: { sessionId: 'cb-1', models: modelsPayload } };
      if (m.method === 'session/prompt') {
        c.update('cb-1', {
          sessionUpdate: 'usage_update',
          used: 1500,
          size: 200000,
          _meta: {
            'mockcli.ai/messageId': 'msg-1',
            usage: {
              prompt_tokens: 1000,
              completion_tokens: 500,
              prompt_tokens_details: { cached_tokens: 400 },
              completion_tokens_details: { reasoning_tokens: 120 },
            },
          },
        });
        c.update('cb-1', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } });
        return { result: { stopReason: 'end_turn' } };
      }
      return undefined;
    });
    pools.push(pool);

    const acc: AcpAccountRef = { id: 'acc-cb', dir: '/tmp/cb-acc', label: '测试号' };
    const reportedModels: unknown[] = [];
    const reportedUsage: Array<{ point: CachePoint; window: number | null; extra?: { reasoning?: number } }> = [];

    const res = await pool.run({
      binPath: 'mockcli',
      cwd: process.cwd(),
      account: acc,
      prompt: '写代码',
      systemPrompt: '你是专家',
      readOnly: true,
      defaults: { model: 'deepseek-v3', effort: 'high' },
      signal: new AbortController().signal,
      onModel: (m) => reportedModels.push(m),
      onUsage: (point, window, extra) => reportedUsage.push({ point, window, extra }),
    });

    expect(res).toMatchObject({ stopReason: 'end_turn', response: 'done', sessionId: 'cb-1', accountId: 'acc-cb' });

    // 验证 spawn 参数与 env
    const [, args, spawnOpts] = spawn.mock.calls[0]!;
    expect(args).toEqual(['--acp', '--profile', 'acc-cb']);
    expect(spawnOpts.env.MOCKCLI_CONFIG_DIR).toBe('/tmp/cb-acc');

    // 验证 session/new 附加参数
    const newReq = children[0]!.msgs.find((m) => m.method === 'session/new')!;
    expect(newReq.params).toEqual({
      cwd: process.cwd(),
      mcpServers: [],
      _meta: { mockcli: { appendSystemPrompt: '你是专家' } },
    });

    // 验证 configureSession 调用了 set_mode / set_model / set_config_option
    expect(children[0]!.methods()).toEqual([
      'initialize',
      'session/new',
      'session/set_mode',
      'session/set_model',
      'session/set_config_option',
      'session/prompt',
    ]);
    expect(children[0]!.msgs[2]!.params).toEqual({ sessionId: 'cb-1', modeId: 'plan' });
    expect(children[0]!.msgs[3]!.params).toEqual({ sessionId: 'cb-1', modelId: 'deepseek-v3' });
    expect(children[0]!.msgs[4]!.params).toEqual({ sessionId: 'cb-1', configId: 'reasoning_effort', value: 'high' });
    expect(reportedModels).toEqual([{ model: 'deepseek-v3', effort: 'high' }]);

    // 验证 parseModels 缓存生效（非后缀分组）
    const list = await pool.models({ binPath: 'mockcli', cwd: process.cwd(), account: acc });
    expect(list.models).toEqual([
      { value: 'glm-5', displayName: 'GLM-5', efforts: ['low', 'high'] },
      { value: 'deepseek-v3', displayName: 'DeepSeek V3', efforts: [] },
    ]);
    expect(list.current).toEqual({ model: 'glm-5', effort: null });

    // 验证 createUsageAdapter 逐次增量 usage + reasoning
    expect(reportedUsage).toHaveLength(1);
    expect(reportedUsage[0]!.window).toBe(200000);
    expect(reportedUsage[0]!.extra).toEqual({ reasoning: 120 });
    expect(reportedUsage[0]!.point).toMatchObject({
      id: 'mockcli:cb-1:msg-1',
      input: 600,
      read: 400,
      output: 500,
      rate: 40,
      model: 'deepseek-v3',
    });
  });

  it('认证失败识别：JSON-RPC error data.category === "auth" 与自定义 isAuthStderr 均上抛为 notLoggedInMessage', async () => {
    const isAuthErrorSpy = vi.fn((err: unknown) => {
      return err instanceof AcpRpcError && (err.data as Json)?.category === 'auth';
    });
    const flavor = createFakeFlavor({
      isAuthError: isAuthErrorSpy,
      isAuthStderr: (s) => /TOKEN_EXPIRED/.test(s),
    });

    // Case 1: session/new 返回 { code: -32000, message: '...', data: { category: 'auth' } }（即使 message 不含 auth）
    const h1 = harness(flavor, {}, (m) =>
      m.method === 'session/new' ? { error: { code: -32000, message: 'Unauthorized', data: { category: 'auth' } } } : undefined,
    );
    pools.push(h1.pool);
    const acc: AcpAccountRef = { id: 'acc-1', dir: '/tmp/a1', label: '团队号' };
    await expect(
      h1.pool.run({ binPath: 'mockcli', cwd: process.cwd(), account: acc, prompt: 'hi', signal: new AbortController().signal }),
    ).rejects.toThrow('MockCLI 账号「团队号」未登录');
    expect(isAuthErrorSpy).toHaveBeenCalled();

    // Case 2: 默认 isAuthError 也能直接识别 data.category === 'auth'
    const defaultAuthFlavor = createFakeFlavor();
    const h2 = harness(defaultAuthFlavor, {}, (m) =>
      m.method === 'session/new' ? { error: { code: -32000, message: 'Need credentials', data: { category: 'auth' } } } : undefined,
    );
    pools.push(h2.pool);
    await expect(
      h2.pool.run({ binPath: 'mockcli', cwd: process.cwd(), prompt: 'hi', signal: new AbortController().signal }),
    ).rejects.toThrow('MockCLI 未登录');

    // Case 3: 自定义 isAuthStderr
    const h3 = harness(flavor, {}, (m) => (m.method === 'session/prompt' ? 'none' : undefined));
    pools.push(h3.pool);
    const p = h3.pool
      .run({ binPath: 'mockcli', cwd: process.cwd(), account: acc, prompt: 'hi', signal: new AbortController().signal })
      .catch((e) => e);
    await new Promise((r) => setTimeout(r, 20));
    h3.children[0]!.stderr.write('FATAL: TOKEN_EXPIRED\n');
    expect((await p).message).toBe('MockCLI 账号「团队号」未登录');
  });

  it('自定义 handlePermissionRequest、loadSessionParams 与 shouldReloadAndRetry', async () => {
    const handlePermissionRequest = vi.fn((params: Json) => ({
      outcome: { outcome: 'selected', optionId: params.options?.[0]?.optionId ?? 'custom-allow' },
    }));
    const shouldReloadAndRetry = vi.fn((result, ctx) => !ctx.reloaded && result.response.includes('RETRY_ME'));
    const flavor = createFakeFlavor({ handlePermissionRequest, shouldReloadAndRetry });

    let promptCount = 0;
    const { pool, children } = harness(flavor, {}, (m, c) => {
      if (m.method === 'session/prompt') {
        promptCount++;
        if (promptCount === 1) {
          c.send({
            jsonrpc: '2.0',
            id: 99,
            method: 'session/request_permission',
            params: { sessionId: m.params.sessionId, options: [{ optionId: 'opt-1', kind: 'allow_always' }] },
          });
          c.update(m.params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'RETRY_ME' } });
        } else {
          c.update(m.params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'SUCCESS' } });
        }
        return { result: { stopReason: 'end_turn' } };
      }
      return undefined;
    });
    pools.push(pool);

    const acc: AcpAccountRef = { id: 'acc-x', dir: '/tmp/x' };
    const r = await pool.run({
      binPath: 'mockcli',
      cwd: process.cwd(),
      account: acc,
      prompt: 'test',
      signal: new AbortController().signal,
    });

    expect(r.response).toBe('SUCCESS');
    expect(handlePermissionRequest).toHaveBeenCalledTimes(1);
    expect(children[0]!.replies.find((x) => x.id === 99)?.result).toEqual({
      outcome: { outcome: 'selected', optionId: 'opt-1' },
    });
    expect(shouldReloadAndRetry).toHaveBeenCalledTimes(2);
    const loadReq = children[0]!.msgs.find((m) => m.method === 'session/load')!;
    expect(loadReq.params).toEqual({
      sessionId: 'ms1',
      cwd: process.cwd(),
      mcpServers: [],
      _meta: { mockcli: { loadedFor: 'acc-x' } },
    });
  });

  it('cancelSettleMs：会话取消后，下一次在同一会话上 prompt 要等够收尾时间', async () => {
    const flavor = createFakeFlavor({ cancelSettleMs: 300 });
    let pendingPrompt: number | undefined;
    const times: Record<string, number[]> = { cancel: [], prompt: [] };
    const { pool, children } = harness(flavor, {}, (m, c) => {
      if (m.method === 'session/prompt') {
        times.prompt!.push(Date.now());
        if (pendingPrompt === undefined && times.prompt!.length === 1) {
          pendingPrompt = m.id;
          return 'none';
        }
        return { result: { stopReason: 'end_turn' } };
      }
      if (m.method === 'session/cancel') {
        times.cancel!.push(Date.now());
        if (pendingPrompt !== undefined) c.reply(pendingPrompt, { stopReason: 'cancelled' });
      }
      return undefined;
    });
    pools.push(pool);
    const ac = new AbortController();
    let sid = '';
    const first = pool.run({
      binPath: 'mockcli',
      cwd: process.cwd(),
      prompt: 'long',
      signal: ac.signal,
      onSession: (id) => void (sid = id),
    });
    await vi.waitFor(() => expect(children[0]?.methods()).toContain('session/prompt'));
    ac.abort();
    await expect(first).rejects.toThrow(/取消/);
    const r = await pool.run({ binPath: 'mockcli', cwd: process.cwd(), prompt: 'next', sessionId: sid, signal: new AbortController().signal });
    expect(r.stopReason).toBe('end_turn');
    expect(times.prompt!.length).toBe(2);
    expect(times.prompt![1]! - times.cancel![0]!).toBeGreaterThanOrEqual(280);

    // 已经等过一次，再跑不重复等待
    const t0 = Date.now();
    const r3 = await pool.run({ binPath: 'mockcli', cwd: process.cwd(), prompt: 'x', sessionId: sid, signal: new AbortController().signal });
    expect(r3.stopReason).toBe('end_turn');
    expect(Date.now() - t0).toBeLessThan(250);
  });

  it('maxPromptsPerProc：flavor 设 1 时每个委派各用一个进程，同工作区最多 MAX_DELEGATES_PER_CWD 个并发，其余排队', async () => {
    const held: Array<{ c: FakeChild; id: number }> = [];
    const { pool, children } = harness(createFakeFlavor({ maxPromptsPerProc: 1 }), {}, (m, c) => {
      if (m.method === 'session/prompt') {
        held.push({ c, id: m.id });
        return 'none';
      }
      return undefined;
    });
    pools.push(pool);
    const n = MAX_DELEGATES_PER_CWD + 1;
    const runs = Array.from({ length: n }, (_, i) =>
      pool.run({ binPath: 'mockcli', cwd: process.cwd(), prompt: `p${i}`, signal: new AbortController().signal }),
    );
    await vi.waitFor(() => expect(held.length).toBe(MAX_DELEGATES_PER_CWD));
    expect(children.length).toBe(MAX_DELEGATES_PER_CWD);
    // 每个进程上只有一个 prompt
    expect(new Set(held.map((h) => h.c)).size).toBe(MAX_DELEGATES_PER_CWD);
    // 第 13 个在排队：放掉一个才轮到它，并复用空出来的进程
    held[0]!.c.reply(held[0]!.id, { stopReason: 'end_turn' });
    await vi.waitFor(() => expect(held.length).toBe(n));
    expect(children.length).toBe(MAX_DELEGATES_PER_CWD);
    expect(held[n - 1]!.c).toBe(held[0]!.c);
    for (const h of held.slice(1)) h.c.reply(h.id, { stopReason: 'end_turn' });
    const rs = await Promise.all(runs);
    expect(rs.every((r) => r.stopReason === 'end_turn')).toBe(true);
  });

  it('maxPromptsPerProc 缺省：一个进程同时跑 DEFAULT_PROMPTS_PER_PROC 个，满了再开进程，总数同样封顶', async () => {
    const held: Array<{ c: FakeChild; id: number }> = [];
    const { pool, children } = harness(createFakeFlavor(), {}, (m, c) => {
      if (m.method === 'session/prompt') {
        held.push({ c, id: m.id });
        return 'none';
      }
      return undefined;
    });
    pools.push(pool);
    const runs = Array.from({ length: MAX_DELEGATES_PER_CWD + 1 }, (_, i) =>
      pool.run({ binPath: 'mockcli', cwd: process.cwd(), prompt: `p${i}`, signal: new AbortController().signal }),
    );
    await vi.waitFor(() => expect(held.length).toBe(MAX_DELEGATES_PER_CWD));
    expect(children.length).toBe(MAX_DELEGATES_PER_CWD / DEFAULT_PROMPTS_PER_PROC);
    held[0]!.c.reply(held[0]!.id, { stopReason: 'end_turn' });
    await vi.waitFor(() => expect(held.length).toBe(MAX_DELEGATES_PER_CWD + 1));
    for (const h of held.slice(1)) h.c.reply(h.id, { stopReason: 'end_turn' });
    await Promise.all(runs);
  });

  it('agyAcpFlavor 并发上限：maxPromptsPerProc=1，并发任务各占独立进程，同工作区最多 12 个', async () => {
    expect(agyAcpFlavor.maxPromptsPerProc).toBe(1);
    const held: Array<{ c: FakeChild; id: number }> = [];
    const { pool, children } = harness(
      { ...agyAcpFlavor, spawnArgs: () => ['acp'], spawnEnv: () => ({}) },
      {},
      (m, c) => {
        if (m.method === 'session/prompt') {
          held.push({ c, id: m.id });
          return 'none';
        }
        return undefined;
      },
    );
    pools.push(pool);
    const runs = Array.from({ length: 3 }, (_, i) =>
      pool.run({ binPath: 'agy', cwd: process.cwd(), prompt: `p${i}`, signal: new AbortController().signal }),
    );
    await vi.waitFor(() => expect(held.length).toBe(3));
    expect(children.length).toBe(3);
    expect(new Set(held.map((h) => h.c)).size).toBe(3);
    for (const h of held) h.c.reply(h.id, { stopReason: 'end_turn' });
    await Promise.all(runs);
  });

  it('AcpBackend 通用后端：availability / accountAvailability / run / prewarm / hold', async () => {
    const flavor = createFakeFlavor();
    const { pool, spawn } = harness(flavor);
    pools.push(pool);

    const noCli = new AcpBackend({ flavor, pool, binPath: null });
    expect(noCli.id).toBe('mockcli');
    expect(noCli.label).toBe('MockCLI');
    expect(noCli.available()).toBe(false);
    expect(noCli.availability()).toEqual({ ok: false, reason: '未安装 MockCLI CLI' });

    const acc1: AcpAccountRef = { id: 'a1', dir: '/tmp/a1', label: '一号' };
    let loggedIn: boolean | null = true;
    const backend = new AcpBackend({
      flavor,
      pool,
      binPath: 'mockcli',
      accounts: {
        activeAccount: () => acc1,
        accountFor: (id) => (id === 'a1' ? acc1 : null),
        isLoggedIn: () => loggedIn,
        isAccountLoggedIn: (id) => (id === 'a1' ? loggedIn : null),
      },
    });

    expect(backend.available()).toBe(true);
    expect(backend.accountAvailability('a1')).toEqual({ ok: true });
    expect(backend.accountAvailability('missing')).toEqual({ ok: false, reason: 'MockCLI 账号已移除' });

    loggedIn = false;
    expect(backend.availability()).toEqual({ ok: false, reason: 'MockCLI 账号未登录' });
    expect(backend.accountAvailability('a1')).toEqual({ ok: false, reason: 'MockCLI 账号未登录' });

    loggedIn = true;
    const release = backend.hold(process.cwd());
    backend.prewarm(process.cwd());
    expect(spawn).toHaveBeenCalledTimes(1);
    const res = await backend.run({ cwd: process.cwd(), prompt: 'hello', signal: new AbortController().signal });
    expect(res.stopReason).toBe('end_turn');
    expect(res.accountId).toBe('a1');
    release();
  });
});

describe('取消 / 卡死时的最终用量上报', () => {
  /** 记录每个适配器实例收到的收尾调用 */
  function trackingFlavor() {
    const turns: Array<{ responses: unknown[]; settles: number }> = [];
    const flavor = createFakeFlavor({
      createUsageAdapter: (): AcpUsageAdapter => {
        const turn = { responses: [] as unknown[], settles: 0 };
        turns.push(turn);
        return {
          window: () => null,
          push: (raw) => {
            const r = raw as Json;
            if (r?.type !== 'prompt_response') return [];
            turn.responses.push(r.usage);
            return [{ id: 'final', turn: 0, input: 1, create: 0, read: 0, rate: 0, output: 1 }];
          },
          settle: async () => {
            turn.settles++;
            return [{ id: 'settled', turn: 0, input: 2, create: 0, read: 0, rate: 0, output: 2 }];
          },
        };
      },
    });
    return { flavor, turns };
  }

  const usage = { inputTokens: 10, outputTokens: 2 };

  it.each<[string, Json | null, unknown[], string[]]>([
    ['cancel 后返回结果（带 usage）', { result: { stopReason: 'cancelled', usage } }, [usage], ['final', 'settled']],
    ['cancel 后返回错误', { error: { code: -32000, message: 'cancelled' } }, [], ['settled']],
    ['cancel 后一直不返回', null, [], ['settled']],
  ])('用户取消：%s，只收尾一次', async (_name, reply, responses, ids) => {
    const { flavor, turns } = trackingFlavor();
    let promptId: number | undefined;
    const { pool, children } = harness(flavor, { cancelGraceMs: 50 }, (m, c) => {
      if (m.method === 'session/prompt') {
        promptId = m.id;
        return 'none';
      }
      if (m.method === 'session/cancel' && reply) c.send({ jsonrpc: '2.0', id: promptId, ...reply });
      return undefined;
    });
    pools.push(pool);
    const ac = new AbortController();
    const got: string[] = [];
    const p = pool.run({ binPath: 'mockcli', cwd: process.cwd(), prompt: 'long', signal: ac.signal, onUsage: (pt) => got.push(pt.id) });
    const rejected = expect(p).rejects.toThrow(/取消/);
    await vi.waitFor(() => expect(children[0]?.methods()).toContain('session/prompt'));
    ac.abort();
    await rejected;
    expect(turns).toEqual([{ responses, settles: 1 }]);
    expect(got).toEqual(ids);
  });

  it.each<[string, Json | null, number]>([
    ['cancel 后返回 cancelled', { result: { stopReason: 'cancelled', usage } }, 1],
    ['cancel 后恰好正常完成', { result: { stopReason: 'end_turn', usage } }, 1],
    ['cancel 后返回错误', { error: { code: -32000, message: 'boom' } }, 0],
    ['cancel 后一直不返回', null, 0],
  ])('卡死：%s，每一轮都只收尾一次', async (_name, reply, responsesPerTurn) => {
    const { flavor, turns } = trackingFlavor();
    const promptIds = new Map<unknown, number>();
    const { pool } = harness(flavor, { firstUpdateMs: 40, idleUpdateMs: 40, cancelGraceMs: 40 }, (m, c) => {
      if (m.method === 'session/prompt') {
        promptIds.set(c, m.id);
        return 'none';
      }
      if (m.method === 'session/cancel' && reply) c.send({ jsonrpc: '2.0', id: promptIds.get(c), ...reply });
      return undefined;
    });
    pools.push(pool);
    await pool
      .run({ binPath: 'mockcli', cwd: process.cwd(), prompt: 'long', signal: new AbortController().signal, onUsage: () => {} })
      .catch(() => {});
    expect(turns.length).toBeGreaterThan(0);
    for (const t of turns) {
      expect(t.settles).toBe(1);
      expect(t.responses).toHaveLength(responsesPerTurn);
    }
  });
});

describe('agy / CodeBuddy 续接恢复模型与强度', () => {
  function makeSession(initialModel?: string) {
    const calls: Array<{ method: string; params: Json }> = [];
    const session: AcpSessionRpc = {
      sessionId: 'sess-1',
      account: { id: 'acc-1', dir: '/tmp/acc-1', label: '测试号' },
      model: initialModel,
      request: vi.fn(async (method: string, params: Json) => {
        calls.push({ method, params });
        return {};
      }),
      notify: vi.fn(),
    };
    return { session, calls };
  }

  function agyCachedModels(): AcpCachedModels {
    const parsed = agyAcpFlavor.parseModels(
      {
        currentModelId: 'gemini-4-neon-high',
        availableModels: [
          { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
          { modelId: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)' },
          { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
        ],
      },
      100,
    )!;
    return { list: parsed.list, currentModelId: parsed.currentModelId ?? null, raw: parsed.raw, at: 100 };
  }

  function codebuddyCachedModels(): AcpCachedModels {
    const parsed = codebuddyAcpFlavor.parseModels(
      {
        currentModelId: 'hy4std',
        availableModels: [
          {
            modelId: 'hy4std',
            name: 'HY4 Std',
            _meta: { effortOptions: [{ value: 'low' }, { value: 'high' }] },
          },
          {
            modelId: 'glm-5',
            name: 'GLM-5',
            _meta: { effortOptions: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] },
          },
        ],
      },
      100,
    )!;
    return { list: parsed.list, currentModelId: parsed.currentModelId ?? null, raw: parsed.raw, at: 100 };
  }

  function runCtx(
    session: AcpSessionRpc,
    cached: AcpCachedModels | undefined,
    isNewSession: boolean,
    overrides: Partial<AcpConfigureSessionContext['runOptions']>,
    extra: Partial<Pick<AcpConfigureSessionContext, 'isFirstAttempt' | 'getCachedModels' | 'ensureModels'>> = {},
  ): AcpConfigureSessionContext {
    return {
      session,
      isNewSession,
      isFirstAttempt: extra.isFirstAttempt ?? true,
      getCachedModels: extra.getCachedModels ?? (() => cached),
      ensureModels: extra.ensureModels ?? (async () => cached),
      runOptions: {
        binPath: 'cli',
        cwd: process.cwd(),
        prompt: 'hi',
        signal: new AbortController().signal,
        ...overrides,
      },
    };
  }

  it('agy 续接时按 resume 拼接强度后缀并调用 session/set_model', async () => {
    const { session, calls } = makeSession('gemini-4-neon-high');
    const reported: Array<{ model: string; effort?: string | null }> = [];
    await agyAcpFlavor.configureSession!(
      runCtx(session, agyCachedModels(), false, {
        sessionId: 'sess-1',
        resume: { model: 'gemini-4-neon', effort: 'medium' },
        onModel: (m) => reported.push(m),
      }),
    );
    expect(calls).toEqual([{ method: 'session/set_model', params: { sessionId: 'sess-1', modelId: 'gemini-4-neon-medium' } }]);
    expect(session.model).toBe('gemini-4-neon-medium');
    expect(reported).toEqual([{ model: 'gemini-4-neon', effort: 'medium' }]);
  });

  it('agy 续接时 resume 与当前模型一致则不调用 session/set_model', async () => {
    const { session, calls } = makeSession('gemini-4-neon-medium');
    await agyAcpFlavor.configureSession!(
      runCtx(session, agyCachedModels(), false, {
        sessionId: 'sess-1',
        resume: { model: 'gemini-4-neon', effort: 'medium' },
      }),
    );
    expect(calls).toEqual([]);
  });

  it('agy 新会话仍按 defaults / effort 配置，忽略 resume', async () => {
    const { session, calls } = makeSession('gemini-4-neon-high');
    await agyAcpFlavor.configureSession!(
      runCtx(session, agyCachedModels(), true, {
        defaults: { model: 'gemini-4-neon', effort: 'low' },
        resume: { model: 'gemini-4-neon', effort: 'medium' },
      }),
    );
    expect(calls).toEqual([{ method: 'session/set_model', params: { sessionId: 'sess-1', modelId: 'gemini-4-neon-low' } }]);
    expect(session.model).toBe('gemini-4-neon-low');
  });

  it('CodeBuddy 新会话直接设配置模型且不查列表；与 session.model 相同时跳过', async () => {
    const getCachedModels = vi.fn(() => codebuddyCachedModels());
    const ensureModels = vi.fn(async () => codebuddyCachedModels());
    const { session: s1, calls: c1 } = makeSession('hy4std');
    await codebuddyAcpFlavor.configureSession!(
      runCtx(s1, undefined, true, { defaults: { model: 'custom-unlisted-model', effort: null } }, { getCachedModels, ensureModels }),
    );
    expect(c1).toEqual([
      { method: 'session/set_mode', params: { sessionId: 'sess-1', modeId: 'fullAccess' } },
      { method: 'session/set_model', params: { sessionId: 'sess-1', modelId: 'custom-unlisted-model' } },
    ]);
    expect(s1.model).toBe('custom-unlisted-model');
    expect(getCachedModels).not.toHaveBeenCalled();
    expect(ensureModels).not.toHaveBeenCalled();

    // 新会话目标模型与 session.model 相同时跳过 set_model
    const { session: s2, calls: c2 } = makeSession('hy4std');
    await codebuddyAcpFlavor.configureSession!(
      runCtx(s2, undefined, true, { defaults: { model: 'hy4std', effort: null } }, { getCachedModels, ensureModels }),
    );
    expect(c2).toEqual([{ method: 'session/set_mode', params: { sessionId: 'sess-1', modeId: 'fullAccess' } }]);
    expect(getCachedModels).not.toHaveBeenCalled();
    expect(ensureModels).not.toHaveBeenCalled();
  });

  it('CodeBuddy 续接时按 resume 切模型并设置 thought_level', async () => {
    const { session, calls } = makeSession('hy4std');
    const reported: Array<{ model: string; effort?: string | null }> = [];
    await codebuddyAcpFlavor.configureSession!(
      runCtx(session, codebuddyCachedModels(), false, {
        sessionId: 'sess-1',
        resume: { model: 'glm-5', effort: 'medium' },
        onModel: (m) => reported.push(m),
      }),
    );
    expect(calls).toEqual([
      { method: 'session/set_mode', params: { sessionId: 'sess-1', modeId: 'fullAccess' } },
      { method: 'session/set_model', params: { sessionId: 'sess-1', modelId: 'glm-5' } },
      { method: 'session/set_config_option', params: { sessionId: 'sess-1', configId: 'thought_level', value: 'medium' } },
    ]);
    expect(session.model).toBe('glm-5');
    expect(reported).toEqual([{ model: 'glm-5', effort: 'medium' }]);
  });

  it('CodeBuddy 续接 / 重载时 session.model 与目标相同仍显式调用 session/set_model，并设 thought_level', async () => {
    const { session, calls } = makeSession('glm-5');
    await codebuddyAcpFlavor.configureSession!(
      runCtx(session, codebuddyCachedModels(), false, {
        sessionId: 'sess-1',
        resume: { model: 'glm-5', effort: 'high' },
      }),
    );
    expect(calls).toEqual([
      { method: 'session/set_mode', params: { sessionId: 'sess-1', modeId: 'fullAccess' } },
      { method: 'session/set_model', params: { sessionId: 'sess-1', modelId: 'glm-5' } },
      { method: 'session/set_config_option', params: { sessionId: 'sess-1', configId: 'thought_level', value: 'high' } },
    ]);

    // 新会话崩溃/取消后重载（isFirstAttempt === false）同模型也必须显式设一次
    const { session: sReload, calls: cReload } = makeSession('glm-5');
    await codebuddyAcpFlavor.configureSession!(
      runCtx(sReload, codebuddyCachedModels(), true, { defaults: { model: 'glm-5', effort: null } }, { isFirstAttempt: false }),
    );
    expect(cReload).toEqual([
      { method: 'session/set_mode', params: { sessionId: 'sess-1', modeId: 'fullAccess' } },
      { method: 'session/set_model', params: { sessionId: 'sess-1', modelId: 'glm-5' } },
    ]);
  });

  it('CodeBuddy 续接无目标模型时显式设账号当前模型；缓存为空且无当前模型时跳过并告警，不调用 ensureModels', async () => {
    const ensureModels = vi.fn(async () => codebuddyCachedModels());

    const { session: s0, calls: c0 } = makeSession('hy4std');
    await codebuddyAcpFlavor.configureSession!(
      runCtx(s0, codebuddyCachedModels(), false, { sessionId: 'sess-1', resume: { model: null, effort: null } }, { ensureModels }),
    );
    expect(c0).toEqual([
      { method: 'session/set_mode', params: { sessionId: 'sess-1', modeId: 'fullAccess' } },
      { method: 'session/set_model', params: { sessionId: 'sess-1', modelId: 'hy4std' } },
    ]);
    expect(s0.model).toBe('hy4std');

    // session.model 为空时从缓存的 currentModelId 取
    const { session: s0b, calls: c0b } = makeSession(undefined);
    await codebuddyAcpFlavor.configureSession!(
      runCtx(s0b, codebuddyCachedModels(), false, { sessionId: 'sess-1' }, { ensureModels }),
    );
    expect(c0b).toEqual([
      { method: 'session/set_mode', params: { sessionId: 'sess-1', modeId: 'fullAccess' } },
      { method: 'session/set_model', params: { sessionId: 'sess-1', modelId: 'hy4std' } },
    ]);
    expect(s0b.model).toBe('hy4std');

    // 缓存为空且 session.model 为空：不调 ensureModels，跳过 set_model 并告警
    const warns: string[] = [];
    const { session: sEmpty, calls: cEmpty } = makeSession(undefined);
    await codebuddyAcpFlavor.configureSession!(
      runCtx(sEmpty, undefined, false, { sessionId: 'sess-1', onWarn: (m) => warns.push(m) }, { ensureModels }),
    );
    expect(cEmpty).toEqual([{ method: 'session/set_mode', params: { sessionId: 'sess-1', modeId: 'fullAccess' } }]);
    expect(warns).toHaveLength(1);
    expect(ensureModels).not.toHaveBeenCalled();

    // 新会话仍按 defaults 配置，忽略 resume
    const { session: s2, calls: c2 } = makeSession('hy4std');
    await codebuddyAcpFlavor.configureSession!(
      runCtx(s2, codebuddyCachedModels(), true, {
        defaults: { model: 'glm-5', effort: 'low' },
        resume: { model: 'hy4std', effort: 'high' },
      }),
    );
    expect(c2).toEqual([
      { method: 'session/set_mode', params: { sessionId: 'sess-1', modeId: 'fullAccess' } },
      { method: 'session/set_model', params: { sessionId: 'sess-1', modelId: 'glm-5' } },
      { method: 'session/set_config_option', params: { sessionId: 'sess-1', configId: 'thought_level', value: 'low' } },
    ]);
  });

  it('CodeBuddy set_model 失败：续接告警并退回账号当前模型（退回失败再告警）；新会话仅告警不退回', async () => {
    // Case 1: 续接目标模型失败，退回账号当前模型成功
    const warns1: string[] = [];
    const calls1: Array<{ method: string; params: Json }> = [];
    const s1: AcpSessionRpc = {
      sessionId: 'sess-1',
      account: { id: 'acc-1', dir: '/tmp/acc-1', label: '测试号' },
      model: 'hy4std',
      request: vi.fn(async (method: string, params: Json) => {
        calls1.push({ method, params });
        if (method === 'session/set_model' && params.modelId === 'bad-model') throw new Error('model not allowed');
        return {};
      }),
      notify: vi.fn(),
    };
    const reported1: Array<{ model: string; effort?: string | null }> = [];
    await codebuddyAcpFlavor.configureSession!(
      runCtx(s1, codebuddyCachedModels(), false, {
        sessionId: 'sess-1',
        resume: { model: 'bad-model', effort: 'high' },
        onModel: (m) => reported1.push(m),
        onWarn: (msg) => warns1.push(msg),
      }),
    );
    expect(calls1).toEqual([
      { method: 'session/set_mode', params: { sessionId: 'sess-1', modeId: 'fullAccess' } },
      { method: 'session/set_model', params: { sessionId: 'sess-1', modelId: 'bad-model' } },
      { method: 'session/set_model', params: { sessionId: 'sess-1', modelId: 'hy4std' } },
      { method: 'session/set_config_option', params: { sessionId: 'sess-1', configId: 'thought_level', value: 'high' } },
    ]);
    expect(warns1).toHaveLength(1);
    expect(warns1[0]).toContain('session/set_model(bad-model)');
    expect(s1.model).toBe('hy4std');
    expect(reported1).toEqual([{ model: 'hy4std', effort: 'high' }]);

    // Case 2: 续接目标模型与退回模型均失败，且 set_config_option 也失败 -> 各告警一次
    const warns2: string[] = [];
    const s2: AcpSessionRpc = {
      sessionId: 'sess-1',
      account: { id: 'acc-1', dir: '/tmp/acc-1', label: '测试号' },
      model: 'hy4std',
      request: vi.fn(async (method: string) => {
        if (method === 'session/set_model') throw new Error('model rejected');
        if (method === 'session/set_config_option') throw new Error('effort rejected');
        return {};
      }),
      notify: vi.fn(),
    };
    const reported2: Array<{ model: string; effort?: string | null }> = [];
    await codebuddyAcpFlavor.configureSession!(
      runCtx(s2, codebuddyCachedModels(), false, {
        sessionId: 'sess-1',
        resume: { model: 'glm-5', effort: 'high' },
        onModel: (m) => reported2.push(m),
        onWarn: (msg) => warns2.push(msg),
      }),
    );
    expect(warns2).toHaveLength(3);
    expect(warns2[0]).toContain('session/set_model(glm-5)');
    expect(warns2[0]).toContain('model rejected');
    expect(warns2[1]).toContain('session/set_model(hy4std)');
    expect(warns2[1]).toContain('model rejected');
    expect(warns2[2]).toContain('session/set_config_option(thought_level=high)');
    expect(warns2[2]).toContain('effort rejected');
    expect(s2.model).toBe('hy4std');
    expect(reported2).toEqual([{ model: 'hy4std', effort: null }]);

    // Case 3: 新会话 set_model 失败：只告警一次、不退回再设，沿用当前模型
    const warns3: string[] = [];
    const calls3: Array<{ method: string; params: Json }> = [];
    const s3: AcpSessionRpc = {
      sessionId: 'sess-1',
      account: { id: 'acc-1', dir: '/tmp/acc-1', label: '测试号' },
      model: 'hy4std',
      request: vi.fn(async (method: string, params: Json) => {
        calls3.push({ method, params });
        if (method === 'session/set_model') throw new Error('unknown model');
        return {};
      }),
      notify: vi.fn(),
    };
    await codebuddyAcpFlavor.configureSession!(
      runCtx(s3, codebuddyCachedModels(), true, {
        defaults: { model: 'bad-model', effort: null },
        onWarn: (msg) => warns3.push(msg),
      }),
    );
    expect(calls3).toEqual([
      { method: 'session/set_mode', params: { sessionId: 'sess-1', modeId: 'fullAccess' } },
      { method: 'session/set_model', params: { sessionId: 'sess-1', modelId: 'bad-model' } },
    ]);
    expect(warns3).toHaveLength(1);
    expect(warns3[0]).toContain('session/set_model(bad-model)');
    expect(s3.model).toBe('hy4std');
  });

  it('CodeBuddy 缓存为空时不调用 ensureModels，推理强度按配置值原样设置（失败告警并置 effort=null）', async () => {
    const ensureModels = vi.fn(async () => codebuddyCachedModels());

    // 原样设置成功
    const { session: s1, calls: c1 } = makeSession('hy4std');
    const reported1: Array<{ model: string; effort?: string | null }> = [];
    await codebuddyAcpFlavor.configureSession!(
      runCtx(
        s1,
        undefined,
        true,
        {
          defaults: { model: 'custom-model', effort: 'xhigh' },
          onModel: (m) => reported1.push(m),
        },
        { ensureModels },
      ),
    );
    expect(c1).toEqual([
      { method: 'session/set_mode', params: { sessionId: 'sess-1', modeId: 'fullAccess' } },
      { method: 'session/set_model', params: { sessionId: 'sess-1', modelId: 'custom-model' } },
      { method: 'session/set_config_option', params: { sessionId: 'sess-1', configId: 'thought_level', value: 'xhigh' } },
    ]);
    expect(reported1).toEqual([{ model: 'custom-model', effort: 'xhigh' }]);
    expect(ensureModels).not.toHaveBeenCalled();

    // 原样设置失败：告警并置 effort=null
    const warns: string[] = [];
    const reported2: Array<{ model: string; effort?: string | null }> = [];
    const s2: AcpSessionRpc = {
      sessionId: 'sess-1',
      account: { id: 'acc-1', dir: '/tmp/acc-1', label: '测试号' },
      model: 'hy4std',
      request: vi.fn(async (method: string) => {
        if (method === 'session/set_config_option') throw new Error('unsupported effort');
        return {};
      }),
      notify: vi.fn(),
    };
    await codebuddyAcpFlavor.configureSession!(
      runCtx(
        s2,
        undefined,
        true,
        {
          defaults: { model: 'custom-model', effort: 'xhigh' },
          onModel: (m) => reported2.push(m),
          onWarn: (msg) => warns.push(msg),
        },
        { ensureModels },
      ),
    );
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain('session/set_config_option(thought_level=xhigh)');
    expect(warns[0]).toContain('unsupported effort');
    expect(reported2).toEqual([{ model: 'custom-model', effort: null }]);
    expect(ensureModels).not.toHaveBeenCalled();
  });
});
