import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BackendError, type BackendCompactOptions, type BackendRunOptions } from './delegate/backend.js';
import {
  effortToPiLevel,
  fitPiLevel,
  PiBackend,
  piLevelToEffort,
  piRunArgs,
  supportedPiLevels,
  toPiModelList,
} from './delegate/piBackend.js';
import { parsePiModels, type PiAccountRef, type PiAccountSource } from './delegate/parse/pi.js';
import type { PiInfo } from './delegate/pi.js';
import { parsePiThinkingLevels } from './delegate/piLevels.js';
import { PiAccounts } from './accounts/pi.js';
import { accountUseCount } from './accounts/account-purge.js';
import { StateStore } from './workspaces.js';
import * as proxy from './proxy/runtime.js';
import { PiRpcProcess } from './delegate/piRpc.js';

type Obj = Record<string, any>;

const statusMock = vi.hoisted(() => ({
  caps: {} as Record<string, { levels: string[]; defaultEffort?: string; effortDescriptions?: Record<string, string> }>,
  ensure: vi.fn(async (_dir: string, _refresh?: boolean) => {}),
}));
vi.mock('./accounts/pi-status.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('./accounts/pi-status.js')>();
  return { ...orig, ensurePiCustomCapabilities: statusMock.ensure, readPiCapabilities: () => statusMock.caps };
});

/** 假的 `pi --mode rpc`：stdin 收到一行命令就交给 handler，handler 用 send 回 JSON 行 */
function fakePi(handler: (cmd: Obj, send: (o: Obj) => void, proc: any) => void) {
  const spawned: { args: string[]; env: NodeJS.ProcessEnv; cwd: string; proc: any }[] = [];
  const spawn = vi.fn((command: string, args: string[], opts: any) => {
    const ee = new EventEmitter() as any;
    ee.stdin = new PassThrough();
    ee.stdout = new PassThrough();
    ee.stderr = new PassThrough();
    ee.pid = 1000 + spawned.length;
    ee.exitCode = null;
    ee.exit = (code = 0) => {
      if (ee.exitCode !== null) return;
      ee.exitCode = code;
      ee.emit('exit', code, null);
      if (!ee.delayClose) ee.emit('close', code, null);
    };
    const send = (o: Obj) => {
      if (o && o.id !== undefined) answered.add(o.id);
      if (ee.exitCode === null) ee.stdout.write(`${JSON.stringify(o)}\n`);
    };
    const answered = new Set<unknown>();
    let buf = '';
    ee.stdin.setEncoding('utf8');
    ee.stdin.on('data', (d: string) => {
      buf += d;
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        const cmd = JSON.parse(line) as Obj;
        handler(cmd, send, ee);
        if (cmd.type === 'get_available_thinking_levels') {
          queueMicrotask(() => {
            if (!answered.has(cmd.id)) send(ok(cmd, { levels: ['off', 'minimal', 'low', 'medium', 'high'] }));
          });
        }
      }
    });
    spawned.push({ args, env: opts.env, cwd: opts.cwd, proc: ee });
    return ee;
  });
  const kill = vi.fn((pid: number) => {
    const s = spawned.find((x) => x.proc.pid === pid);
    s?.proc.exit(1);
  });
  return { spawn: spawn as any, kill, spawned };
}

const MODELS = {
  models: [
    { id: 'm-think', name: 'Think', provider: 'prov', reasoning: true, contextWindow: 200_000, thinkingLevelMap: { xhigh: 'xhigh' } },
    { id: 'm-plain', name: 'Plain', provider: 'prov', reasoning: false, contextWindow: 64_000 },
    { id: 'other', name: 'Other', provider: 'elsewhere', reasoning: true },
  ],
};

const ok = (cmd: Obj, data?: unknown) => ({ type: 'response', id: cmd.id, command: cmd.type, success: true, ...(data !== undefined ? { data } : {}) });

/** 一个标准的回合：get_state → prompt → 文字 + 工具 + message_end + agent_settled */
function scriptedTurn(opts: { text?: string; stopReason?: string; errorMessage?: string; promptError?: string; hang?: boolean } = {}) {
  return (cmd: Obj, send: (o: Obj) => void) => {
    if (cmd.type === 'get_available_models') send(ok(cmd, MODELS));
    else if (cmd.type === 'get_available_thinking_levels') send(ok(cmd, { levels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'] }));
    else if (cmd.type === 'get_state') send(ok(cmd, { model: { id: 'm-think', provider: 'prov', contextWindow: 200_000 }, thinkingLevel: 'medium' }));
    else if (cmd.type === 'prompt') {
      if (opts.promptError) {
        send({ type: 'response', id: cmd.id, command: 'prompt', success: false, error: opts.promptError });
        return;
      }
      send(ok(cmd));
      if (opts.hang) {
        send({ type: 'tool_execution_start', toolCallId: 't-hang', toolName: 'bash', args: { command: 'sleep 100' } });
        return;
      }
      setTimeout(() => {
        send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '看一下。' } });
        send({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'read', args: { path: 'a.txt' } });
        send({ type: 'tool_execution_end', toolCallId: 't1', toolName: 'read', result: { content: [{ type: 'text', text: 'hello' }] } });
        send({
          type: 'message_end',
          message: { role: 'assistant', model: 'm-think', responseId: 'r1', stopReason: 'toolUse', usage: { input: 50, cacheRead: 50, cacheWrite: 0, output: 10, reasoning: 4 }, content: [{ type: 'toolCall', id: 't1' }] },
        });
        send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: opts.text ?? '内容是 hello。' } });
        send({
          type: 'message_end',
          message: { role: 'assistant', model: 'm-think', responseId: 'r2', stopReason: opts.stopReason ?? 'stop', ...(opts.errorMessage ? { errorMessage: opts.errorMessage } : {}), usage: { input: 10, cacheRead: 100, cacheWrite: 0, output: 5 } },
        });
        send({ type: 'agent_settled' });
      }, 5);
    } else if (cmd.type === 'abort') {
      send(ok(cmd));
      send({ type: 'agent_settled', aborted: true });
    }
  };
}

let tmp: string;
let acct: PiAccountRef;
const INFO: PiInfo = { rawPath: 'pi', cliJs: '/fake/cli.js', pkgRoot: null, installKind: 'npm' };

function accounts(over: Partial<PiAccountSource> = {}): PiAccountSource & { authErrors: string[]; oks: number; tracked: number } {
  const s = {
    authErrors: [] as string[],
    oks: 0,
    tracked: 0,
    active: () => acct,
    accountFor: (id: string) => (id === acct.id ? acct : null),
    loggedIn: (id: string) => (id === acct.id ? true : null),
    noteAuthError(_id: string, m: string) { s.authErrors.push(m); },
    noteAuthOk() { s.oks += 1; },
    track() { s.tracked += 1; return () => { s.tracked -= 1; }; },
    ...over,
  };
  return s;
}

function runOpts(o: Partial<BackendRunOptions> = {}): BackendRunOptions & { updates: any[]; usage: any[]; sessions: any[]; models: any[] } {
  const updates: any[] = [];
  const usage: any[] = [];
  const sessions: any[] = [];
  const models: any[] = [];
  return {
    cwd: tmp,
    prompt: '读 a.txt',
    signal: new AbortController().signal,
    onUpdate: (u: any) => updates.push(u),
    onUsage: (p: any, w: any, x: any) => usage.push({ p, w, x }),
    onSession: (id: any, a: any) => sessions.push({ id, a }),
    onModel: (m: any) => models.push(m),
    updates,
    usage,
    sessions,
    models,
    ...o,
  } as any;
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-pi-be-'));
  vi.stubEnv('COSYEE_PI_ACCOUNTS_DIR', tmp);
  fs.mkdirSync(path.join(tmp, 'acct'));
  acct = { id: 'p1', dir: path.join(tmp, 'acct'), provider: 'prov', label: '测试' };
  statusMock.caps = {};
  statusMock.ensure.mockClear();
});
afterEach(() => {
  vi.unstubAllEnvs();
  expect(path.dirname(tmp)).toBe(os.tmpdir());
  expect(path.basename(tmp)).toMatch(/^cosyee-pi-be-/);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe('思考强度与模型列表', () => {
  it('档位映射', () => {
    expect(piLevelToEffort('off')).toBe('none');
    expect(piLevelToEffort('high')).toBe('high');
    expect(effortToPiLevel('none')).toBe('off');
    expect(effortToPiLevel('ultra')).toBe('ultra');
    expect(effortToPiLevel('persistent' as any)).toBe('persistent');
    expect(supportedPiLevels({ reasoning: false })).toEqual(['off']);
    expect(supportedPiLevels({ reasoning: true })).toEqual(['off', 'minimal', 'low', 'medium', 'high']);
    expect(supportedPiLevels({ reasoning: true, thinkingLevelMap: { xhigh: 'x', minimal: null } })).toEqual(['off', 'low', 'medium', 'high', 'xhigh']);
  });

  it('parsePiModels 只取账号提供方的模型；toPiModelList 给出强度与当前', () => {
    const ms = parsePiModels(MODELS, 'prov');
    expect(ms.map((m) => m.id)).toEqual(['m-think', 'm-plain']);
    const list = toPiModelList(ms, { model: 'm-think', level: 'high' }, 1);
    expect(list.models[0]).toMatchObject({ value: 'm-think', displayName: 'Think' });
    expect(list.models[0]!.efforts).toContain('xhigh');
    expect(list.models[1]!.efforts).toEqual([]);
    expect(list.current).toEqual({ model: 'm-think', effort: 'high' });
    expect(toPiModelList(ms, { model: 'm-plain', level: 'high' }, 1).current).toEqual({ model: 'm-plain', effort: null });
  });

  it('fitPiLevel 落到最近的支持档；不支持强度返回 null', () => {
    const [think, plain] = parsePiModels(MODELS, 'prov');
    expect(fitPiLevel(think, 'xhigh')).toBe('xhigh');
    expect(fitPiLevel(think, 'max')).toBe('xhigh');
    expect(fitPiLevel(plain, 'high')).toBeNull();
    expect(fitPiLevel(undefined, 'low')).toBe('low');
    expect(fitPiLevel(undefined, 'ultra')).toBeNull();
    expect(fitPiLevel(think, null)).toBeNull();
  });

  it('自定义能力按声明顺序取交集，扩展档位进入 unsupportedEfforts，默认档与描述经校验透传', () => {
    const caps = {
      'm-think': {
        levels: ['high', 'off', 'ultra', 'persistent'],
        defaultEffort: 'off',
        effortDescriptions: { off: '关闭', high: '高强度' },
      },
    };
    const ms = parsePiModels(MODELS, 'prov', caps);
    const list = toPiModelList(ms, { model: 'm-think', level: 'high' }, 1);
    expect(list.models[0]).toMatchObject({
      value: 'm-think',
      efforts: ['high', 'none'],
      unsupportedEfforts: ['ultra', 'persistent'],
      defaultEffort: 'none',
      effortDescriptions: { none: '关闭', high: '高强度' },
    });
    expect(list.current).toEqual({ model: 'm-think', effort: 'high' });
    // 默认档不在交集内时不冒充支持
    const bad = parsePiModels(MODELS, 'prov', { 'm-think': { levels: ['low', 'high'], defaultEffort: 'max' } })[0]!;
    expect(bad.defaultEffort).toBeUndefined();
    const plainCaps = parsePiModels(MODELS, 'prov', { 'm-plain': { levels: ['high'], defaultEffort: 'high' } })
      .find((m) => m.id === 'm-plain')!;
    expect(plainCaps.defaultEffort).toBeUndefined();
    expect(toPiModelList([plainCaps], null, 1).models[0]!.efforts).toEqual([]);
  });

  it('当前模型 RPC 空级别不回填默认档；单个非 off 支持档不丢；非推理仅 off', () => {
    const empty = parsePiModels(MODELS, 'prov', undefined, { model: 'm-think', levels: [] })[0]!;
    expect(empty.levels).toEqual([]);
    expect(toPiModelList([empty], { model: 'm-think', level: 'medium' }, 1)).toMatchObject({
      models: [{ value: 'm-think', efforts: [] }], current: { model: 'm-think', effort: null },
    });
    const single = parsePiModels({ models: [{ id: 's', provider: 'prov', reasoning: true,
      thinkingLevelMap: { off: null, minimal: null, low: null, medium: null } }] }, 'prov')[0]!;
    expect(single.levels).toEqual(['high']);
    expect(toPiModelList([single], null, 1).models[0]!.efforts).toEqual(['high']);
    expect(fitPiLevel(single, 'high')).toBe('high');
    const nonReasoning = parsePiModels(MODELS, 'prov', undefined, { model: 'm-think', levels: ['off'] })[0]!;
    expect(nonReasoning.levels).toEqual(['off']);
    expect(toPiModelList([nonReasoning], { model: 'm-think', level: 'off' }, 1).models[0]!.efforts).toEqual([]);
  });

  it('动态新原生档位不受固定常量白名单限制；非当前模型优先使用 thinkingLevelMap 动态键', () => {
    expect(effortToPiLevel('turbo' as any)).toBe('turbo');
    expect(parsePiThinkingLevels({ levels: ['off', 'low', 'turbo'] })).toEqual(['off', 'low', 'turbo']);
    const current = parsePiModels(MODELS, 'prov', undefined, { model: 'm-think', levels: ['off', 'low', 'turbo'] })[0]!;
    expect(current.levels).toEqual(['off', 'low', 'turbo']);
    expect(toPiModelList([current], { model: 'm-think', level: 'turbo' }, 1)).toMatchObject({
      models: [{ value: 'm-think', efforts: ['none', 'low', 'turbo'] }],
      current: { model: 'm-think', effort: 'turbo' },
    });
    const metadata = parsePiModels({ models: [{
      id: 'future', provider: 'prov', reasoning: true,
      thinkingLevelMap: { off: 'off', minimal: null, low: 'low', medium: null, high: 'high', turbo: 'turbo' },
    }] }, 'prov')[0]!;
    expect(metadata.levels).toEqual(['off', 'low', 'high', 'turbo']);
    expect(toPiModelList([metadata], null, 1).models[0]!.efforts).toEqual(['none', 'low', 'high', 'turbo']);
    expect(fitPiLevel(metadata, 'turbo' as any)).toBe('turbo');
  });

  it('PiBackend.models 读取动态档位与自定义能力，refresh 刷新能力缓存', async () => {
    statusMock.caps = {
      'm-think': { levels: ['off', 'medium', 'high', 'ultra'], defaultEffort: 'high', effortDescriptions: { high: '高' } },
    };
    const f = fakePi(scriptedTurn());
    const be = new PiBackend({ resolve: () => INFO, accounts: accounts(), spawn: f.spawn, kill: f.kill });
    const list = await be.models({ cwd: tmp });
    expect(statusMock.ensure).toHaveBeenCalledWith(acct.dir, false, (await import('./paths.js')).piAccountsRoot());
    expect(list.models.find((m) => m.value === 'm-think')).toMatchObject({
      efforts: ['none', 'medium', 'high'],
      defaultEffort: 'high',
      effortDescriptions: { high: '高' },
      unsupportedEfforts: ['ultra'],
    });
    expect(list.models.find((m) => m.value === 'm-plain')!.efforts).toEqual([]);
    expect(list.current).toEqual({ model: 'm-think', effort: 'medium' });

    statusMock.ensure.mockClear();
    statusMock.caps = { 'm-think': { levels: ['off', 'high'] } };
    const refreshed = await be.models({ cwd: tmp, refresh: true });
    expect(statusMock.ensure).toHaveBeenCalledWith(acct.dir, true, (await import('./paths.js')).piAccountsRoot());
    expect(refreshed.models.find((m) => m.value === 'm-think')!.efforts).toEqual(['none', 'high']);
    expect(refreshed.current).toEqual({ model: 'm-think', effort: null });
  });

  it('OAuth 账号同样从当前模型 RPC 与能力声明合并档位', async () => {
    const oauth = { ...acct, id: 'oauth1', provider: 'openai-codex' };
    statusMock.caps = {
      'codex-model': { levels: ['low', 'max', 'ultra'], defaultEffort: 'max' },
    };
    const models = { models: [
      { id: 'codex-model', provider: 'openai-codex', reasoning: true, thinkingLevelMap: { max: 'max' } },
    ] };
    const f = fakePi((cmd, send) => {
      if (cmd.type === 'get_available_models') send(ok(cmd, models));
      else if (cmd.type === 'get_state') send(ok(cmd, {
        model: { id: 'codex-model', provider: 'openai-codex' }, thinkingLevel: 'low',
      }));
      else if (cmd.type === 'get_available_thinking_levels') send(ok(cmd, { levels: ['off', 'low', 'medium', 'high', 'max'] }));
    });
    const src = accounts({
      active: () => oauth,
      accountFor: (id) => (id === oauth.id ? oauth : null),
      loggedIn: (id) => (id === oauth.id ? true : null),
    });
    const be = new PiBackend({ resolve: () => INFO, accounts: src, spawn: f.spawn, kill: f.kill });
    const list = await be.models({ cwd: tmp });
    expect(list.models[0]).toMatchObject({
      value: 'codex-model', efforts: ['low', 'max'], defaultEffort: 'max', unsupportedEfforts: ['ultra'],
    });
    expect(list.current).toEqual({ model: 'codex-model', effort: 'low' });
  });

  it('piRunArgs：工具一律全给（不按只读拦截），禁用扩展 / 技能 / MCP，续聊用同一会话 id', () => {
    const base = { dir: '/a', sessionId: 's', provider: 'prov', model: 'm', level: 'high' as const, promptFile: '/a/p.md', offline: true };
    const ro = piRunArgs({ ...base, platform: 'linux' });
    expect(ro[ro.indexOf('--tools') + 1]).toBe('read,grep,find,ls,bash,edit,write');
    for (const f of ['--no-extensions', '--no-skills', '--no-prompt-templates', '--no-mcp', '--offline']) expect(ro).toContain(f);
    expect(ro.slice(ro.indexOf('--session-id'), ro.indexOf('--session-id') + 2)).toEqual(['--session-id', 's']);
    expect(ro).toEqual(expect.arrayContaining(['--provider', 'prov', '--model', 'm', '--thinking', 'high', '--append-system-prompt', '/a/p.md']));
    const rw = piRunArgs({ ...base, platform: 'win32', model: null, level: null, promptFile: null, offline: false });
    expect(rw[rw.indexOf('--tools') + 1]).toBe('read,grep,find,ls,bash,edit,write,powershell');
    expect(rw).not.toContain('--model');
    expect(rw).not.toContain('--thinking');
    expect(rw).not.toContain('--offline');
  });
});

describe('PiBackend SQL 执行资格', () => {
  const sid = '11111111-2222-3333-4444-555555555555';
  const key = { family: 'pi' as const, id: 'pdisabled' };
  let store: StateStore;
  let source: PiAccounts;
  beforeEach(async () => {
    // 初建空库时不把已有的合成目录当作待迁移的旧账号根。
    vi.unstubAllEnvs();
    store = new StateStore(path.join(tmp, 'state.json'));
    await store.load();
    vi.stubEnv('COSYEE_PI_ACCOUNTS_DIR', tmp);
    source = new PiAccounts({ store, resolvePi: () => INFO, accountsRoot: () => path.join(tmp, 'pi-accounts') });
    for (const id of ['pactive', key.id]) {
      const dir = path.join(tmp, id);
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({ prov: { type: 'api_key', key: 'mock-' + id } }));
      store.accountDb.write([{ op: 'add', family: 'pi', account: {
        id, dir, label: '', provider: 'prov', authType: 'apiKey', createdAt: Date.now(),
      } }]);
    }
    store.accountDb.write([{ op: 'active', family: 'pi', id: 'pactive' }]);
  });
  afterEach(() => {
    source.dispose();
    vi.restoreAllMocks();
    store.closeAccounts();
  });

  function disable(disabled = true) {
    store.accountDb.write([{ op: 'patch', key, patch: { disabled } }]);
  }

  it.each(['accountId', 'routeAccountId'])('停用账号 %s 不得启动或回落', async field => {
    const f = fakePi(scriptedTurn());
    const be = new PiBackend({ resolve: () => INFO, accounts: source, spawn: f.spawn, kill: f.kill });
    disable();
    expect(source.loggedIn(key.id)).toBe(true);
    await expect(be.run(runOpts({ [field]: key.id }))).rejects.toThrow(/账号/);
    expect(be.accountAvailability(key.id).ok).toBe(false);
    await expect(be.models({ cwd: tmp, accountId: key.id })).rejects.toThrow(/账号/);
    expect((await be.compact({ cwd: tmp, sessionId: sid, accountId: key.id, signal: new AbortController().signal })).ok).toBe(false);
    expect(f.spawned).toHaveLength(0);
    expect((await be.run(runOpts())).accountId).toBe('pactive');
  });

  function waitForProxy(wait: () => Promise<void>) {
    vi.spyOn(proxy, 'proxyPending').mockReturnValueOnce(true);
    vi.spyOn(proxy, 'waitProxyReady').mockImplementationOnce(wait);
  }

  function cycle() {
    disable();
    disable(false);
  }

  const resume = () => runOpts({ sessionId: sid, accountId: key.id });
  const compact = () => ({ cwd: tmp, sessionId: sid, accountId: key.id, signal: new AbortController().signal });
  const uses = () => accountUseCount(store.accountDb, key, 'operation');

  it('新会话拒绝冲突选择；续聊坚持原绑定，账号失效或换代均不得改用其他路线', async () => {
    const f = fakePi(scriptedTurn());
    const be = new PiBackend({ resolve: () => INFO, accounts: source, ...f });
    await expect(be.run(runOpts({ accountId: key.id, routeAccountId: 'pactive' }))).rejects.toThrow(/冲突/);
    await expect(be.run(runOpts({ accountId: 'pactive', routeAccountId: '' }))).rejects.toThrow(/冲突/);
    await expect(be.run(runOpts({ accountId: '', routeAccountId: 'pactive' }))).rejects.toThrow(/移除/);
    await expect(be.run(runOpts({ sessionId: sid }))).rejects.toThrow(/缺少账号绑定/);
    await expect(be.run(runOpts({ sessionId: sid, routeAccountId: 'pactive' }))).rejects.toThrow(/缺少账号绑定/);
    expect(f.spawned).toHaveLength(0);
    expect((await be.run({ ...resume(), routeAccountId: 'pactive' })).accountId).toBe(key.id);
    await expect(be.run({ ...resume(), accountId: 'pactive' })).rejects.toThrow(/变化/);
    disable();
    await expect(be.run(runOpts({ sessionId: sid, routeAccountId: 'pactive' }))).rejects.toThrow(/账号/);
    disable(false);
    await expect(be.run(resume())).rejects.toThrow(/变化/);
    expect((await be.compact(compact())).ok).toBe(false);
    expect(f.spawned).toHaveLength(1);
  });

  it('未绑定只选启用的默认项，指定账号失效不能跳到另一目录', async () => {
    const f = fakePi(scriptedTurn());
    const be = new PiBackend({ resolve: () => INFO, accounts: source, ...f });
    const activeKey = { family: 'pi' as const, id: 'pactive' };
    store.accountDb.write([{ op: 'active', family: 'pi', id: null },
      { op: 'patch', key: activeKey, patch: { disabled: true } }]);
    const read = vi.spyOn(fs, 'readFileSync');
    try {
      expect((await be.run(runOpts())).accountId).toBe(key.id);
      expect(read.mock.calls.some(([p]) => String(p).startsWith(path.join(tmp, 'pactive')))).toBe(false);
    } finally { read.mockRestore(); }
    store.accountDb.write([{ op: 'patch', key: activeKey, patch: { disabled: false } },
      { op: 'active', family: 'pi', id: key.id }]);
    fs.rmSync(path.join(tmp, key.id, 'auth.json'));
    await expect(be.run(runOpts())).rejects.toThrow();
    expect(f.spawned).toHaveLength(2);
  });

  it('同一会话不能抢占正在执行的任务或另起压缩进程', async () => {
    const turn = scriptedTurn();
    let finish!: () => void;
    const f = fakePi((cmd, send) => {
      if (cmd.type === 'prompt') finish = () => turn(cmd, send);
      else turn(cmd, send);
    });
    const be = new PiBackend({ resolve: () => INFO, accounts: source, ...f });
    const pending = be.run(resume());
    await vi.waitFor(() => expect(finish).toBeDefined());
    try {
      expect((await be.compact(compact())).ok).toBe(false);
      await expect(be.run(resume())).rejects.toThrow(/仍在执行/);
      expect(f.kill).not.toHaveBeenCalled();
      expect(f.spawned).toHaveLength(1);
      expect(uses()).toBe(1);
    } finally { finish(); }
    expect((await pending).response).toContain('hello');
    expect(uses()).toBe(0);
  });

  it('模型等待期间停用再启用，禁止回退旧模型或启动委派', async () => {
    const f = fakePi(scriptedTurn());
    const be = new PiBackend({ resolve: () => INFO, accounts: source, ...f });
    waitForProxy(async () => { cycle(); });
    await expect(be.run(runOpts({ routeAccountId: key.id }))).rejects.toThrow(/失效/);
    expect(f.spawned).toHaveLength(0);
    expect(uses()).toBe(0);
    expect(be.cachedModels(key.id)).toBeNull();
  });

  it('模型缓存及在途强刷只属于原代次，迟到结果不能覆盖新缓存', async () => {
    const f = fakePi(scriptedTurn());
    const be = new PiBackend({ resolve: () => INFO, accounts: source, ...f });
    const opts = { cwd: tmp, accountId: key.id };
    const old = await be.models(opts);
    expect(be.cachedModels(key.id)).toBe(old);
    let resumeLoad!: () => void;
    waitForProxy(() => new Promise<void>(r => { resumeLoad = r; }));
    const pending = be.models({ ...opts, refresh: true });
    expect(uses()).toBe(1);
    disable();
    expect(be.cachedModels(key.id)).toBeNull();
    disable(false);
    expect(be.cachedModels(key.id)).toBeNull();
    const fresh = await be.models(opts);
    expect(fresh).not.toBe(old);
    resumeLoad();
    await expect(pending).rejects.toThrow(/失效/);
    expect(be.cachedModels(key.id)).toBe(fresh);
    expect(f.spawned).toHaveLength(2);
    expect(uses()).toBe(0);
  });

  it('旧账号缺少登记哈希时，同路径换身份也不能沿用在途模型或缓存', async () => {
    const f = fakePi(scriptedTurn());
    const be = new PiBackend({ resolve: () => INFO, accounts: source, ...f });
    const opts = { cwd: tmp, accountId: key.id };
    await be.models(opts);
    waitForProxy(async () => {
      const dir = path.join(tmp, key.id);
      fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({ prov: { type: 'api_key', key: 'mock-replaced' } }));
    });
    await expect(be.models({ ...opts, refresh: true })).rejects.toThrow(/失效/);
    expect(be.cachedModels(key.id)).toBeNull();
    expect(f.spawned).toHaveLength(1);
    expect(uses()).toBe(0);
  });

  it('能力刷新期间换代，释放查询占用且不启动旧代进程', async () => {
    const f = fakePi(scriptedTurn());
    const be = new PiBackend({ resolve: () => INFO, accounts: source, ...f });
    statusMock.ensure.mockImplementationOnce(async () => {
      expect(uses()).toBe(1);
      cycle();
    });
    await expect(be.models({ cwd: tmp, accountId: key.id, refresh: true })).rejects.toThrow(/失效/);
    expect(f.spawned).toHaveLength(0);
    expect(be.cachedModels(key.id)).toBeNull();
    expect(uses()).toBe(0);
  });

  it.each(['get_state', 'get_available_thinking_levels'])('模型进程 %s 回包时换代，拒绝写入缓存，真实 close 前仍占用目录', async command => {
    const turn = scriptedTurn();
    const f = fakePi((cmd, send, proc) => {
      proc.delayClose = true;
      if (cmd.type === command) cycle();
      turn(cmd, send);
    });
    const be = new PiBackend({ resolve: () => INFO, accounts: source, ...f });
    await expect(be.models({ cwd: tmp, accountId: key.id })).rejects.toThrow(/失效/);
    expect(be.cachedModels(key.id)).toBeNull();
    expect(source.running(key.id)).toBe(0);
    expect(uses()).toBe(1);
    f.spawned[0]!.proc.emit('close', 1, null);
    await vi.waitFor(() => expect(uses()).toBe(0));
  });

  it('续聊等待时原址重登，旧请求不会启动，旧会话也不能沿用新凭据', async () => {
    const id = 'prelogin';
    const dir = path.join(tmp, id);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({ anthropic: { type: 'api_key', key: 'mock-before' } }));
    store.accountDb.write([{ op: 'add', family: 'pi', account: {
      id, dir, label: '', provider: 'anthropic', authType: 'apiKey', createdAt: Date.now(),
    } }]);
    const f = fakePi(scriptedTurn());
    const be = new PiBackend({ resolve: () => INFO, accounts: source, ...f });
    const opts = { ...resume(), accountId: id };
    expect((await be.run(opts)).accountId).toBe(id);
    expect(source.accountFor(id)?.generation).toBe(1);
    const pending = be.run(opts);
    const login = source.startLogin({ method: 'apiKey', accountId: id, apiKey: 'mock-after' });
    await expect(pending).rejects.toThrow(/失效/);
    await vi.waitFor(() => expect(source.getLogin(login.loginId).status).toBe('done'));
    expect(source.accountFor(id)).toMatchObject({ id, dir, generation: 2 });
    await expect(be.run(opts)).rejects.toThrow(/变化/);
    expect(f.spawned).toHaveLength(1);
    expect(accountUseCount(store.accountDb, { family: 'pi', id })).toBe(0);
  });

  it('续聊与压缩等待后换代，均不启动 RPC', async () => {
    const f = fakePi(scriptedTurn());
    const be = new PiBackend({ resolve: () => INFO, accounts: source, ...f });
    const run = be.run(resume());
    cycle();
    await expect(run).rejects.toThrow(/失效/);
    const pending = be.compact(compact());
    cycle();
    expect((await pending).ok).toBe(false);
    expect(f.spawned).toHaveLength(0);
    expect(uses()).toBe(0);
  });

  it.each(['prompt', 'compact'])('%s 投递前再次检查账号', async command => {
    const turn = scriptedTurn();
    const sent: string[] = [];
    const f = fakePi((cmd, send) => {
      sent.push(cmd.type);
      if (command === 'compact' && cmd.type === 'get_state') cycle();
      turn(cmd, send);
    });
    const be = new PiBackend({ resolve: () => INFO, accounts: source, ...f });
    if (command === 'prompt') await expect(be.run({ ...resume(), onSession: cycle })).rejects.toThrow(/失效/);
    else expect((await be.compact(compact())).ok).toBe(false);
    expect(sent).toEqual(['get_state']);
    expect(uses()).toBe(0);
  });

  it.each([false, true])('已投递任务不中断，换代后不回写认证，close 才释放占用（失败=%s）', async fail => {
    const turn = scriptedTurn(fail ? { promptError: 'HTTP 401 invalid x-api-key' } : {});
    const authOk = vi.spyOn(source, 'noteAuthOk');
    const authError = vi.spyOn(source, 'noteAuthError');
    const f = fakePi((cmd, send, proc) => {
      if (cmd.type === 'prompt') {
        proc.delayClose = true;
        cycle();
      }
      turn(cmd, send);
    });
    const be = new PiBackend({ resolve: () => INFO, accounts: source, ...f });
    if (fail) await expect(be.run(resume())).rejects.toThrow(/未登录/);
    else expect((await be.run(resume())).response).toContain('hello');
    expect(authOk).not.toHaveBeenCalled();
    expect(authError).not.toHaveBeenCalled();
    expect(f.spawned[0]!.proc.exitCode).toBe(1);
    expect(source.running(key.id)).toBe(1);
    expect(uses()).toBe(1);
    const other = new PiAccounts({ store, resolvePi: () => INFO });
    try { await expect(other.remove(key.id)).rejects.toMatchObject({ status: 409 }); }
    finally { other.dispose(); }
    f.spawned[0]!.proc.emit('close', 1, null);
    await vi.waitFor(() => expect(uses()).toBe(0));
    expect(source.running(key.id)).toBe(0);
  });

  it('启动抛错时续聊、压缩和模型请求都不泄漏占用', async () => {
    const f = fakePi(scriptedTurn());
    f.spawn.mockImplementation(() => { throw new Error('mock spawn'); });
    const be = new PiBackend({ resolve: () => INFO, accounts: source, ...f });
    await expect(be.run(resume())).rejects.toThrow(/mock spawn/);
    expect((await be.compact(compact())).ok).toBe(false);
    await expect(be.models({ cwd: tmp, accountId: key.id })).rejects.toThrow(/mock spawn/);
    expect(uses()).toBe(0);
    expect(source.running(key.id)).toBe(0);
  });
});

describe('PiBackend 可用性', () => {
  it('没装 / 没账号 / 未登录 / 正常', () => {
    expect(new PiBackend({ resolve: () => null, accounts: accounts() }).availability()).toEqual({ ok: false, reason: '未安装 Pi' });
    expect(new PiBackend({ resolve: () => INFO, accounts: accounts({ active: () => null }) }).availability().ok).toBe(false);
    const off = new PiBackend({ resolve: () => INFO, accounts: accounts({ loggedIn: () => false }) });
    expect(off.availability()).toEqual({ ok: false, reason: 'Pi 账号未登录' });
    expect(off.accountAvailability('p1')).toEqual({ ok: false, reason: 'Pi 账号未登录' });
    const good = new PiBackend({ resolve: () => INFO, accounts: accounts() });
    expect(good.available()).toBe(true);
    expect(good.accountAvailability('p1')).toEqual({ ok: true });
    expect(good.accountAvailability('gone')).toEqual({ ok: false, reason: 'Pi 账号已移除' });
  });
});

describe('PiBackend 委派', () => {
  it('一次完整委派：模型列表、会话、进度、用量、结果；进程用完杀掉', async () => {
    const f = fakePi(scriptedTurn());
    const acc = accounts();
    const be = new PiBackend({ resolve: () => INFO, accounts: acc, spawn: f.spawn, kill: f.kill });
    const o = runOpts({ systemPrompt: '你是测试智能体', defaults: { model: 'm-think', effort: 'high' } as any, taskId: 'dlg_abc', parentSessionId: 'sess-1' });
    const r = await be.run(o);
    expect(r.response).toBe('内容是 hello。');
    expect(r.toolCalls).toBe(1);
    expect(r.stopReason).toBe('end_turn');
    expect(r.accountId).toBe('p1');
    expect(r.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    // onSession 在 prompt 之前
    expect(o.sessions).toEqual([{ id: r.sessionId, a: 'p1' }]);
    expect(o.models[0]).toEqual({ model: 'm-think', effort: 'medium' });
    expect(o.updates.map((u) => u.sessionUpdate)).toEqual(['agent_message_chunk', 'tool_call', 'tool_call_update', 'agent_message_chunk']);
    expect(o.usage).toHaveLength(2);
    expect(o.usage[0].p.id).toBe(`pi:${r.sessionId}:r1`);
    expect(o.usage[0].w).toBe(200_000);
    expect(o.usage[0].x).toEqual({ reasoning: 4 });
    expect(acc.oks).toBe(1);
    expect(acc.tracked).toBe(0);
    // 第一个进程读模型列表，第二个跑委派
    expect(f.spawned).toHaveLength(2);
    const runArgs = f.spawned[1]!.args;
    expect(runArgs).toEqual(expect.arrayContaining(['--model', 'm-think', '--thinking', 'high', '--session-id', r.sessionId]));
    expect(f.spawned[1]!.env.PI_CODING_AGENT_DIR).toBe(path.resolve(acct.dir));
    // 内置浏览器：委派任务 id 作为调用方（每个委派一个独立会话）；读模型列表的进程没有
    expect(f.spawned[1]!.env.COSYEE_BROWSER_CALLER).toBe('dlg_abc');
    expect(f.spawned[0]!.env.COSYEE_BROWSER_CALLER).toBeUndefined();
    // 会话身份：任务 id 与父会话 id（cosyee-evolve / cosyee-hello 上报时带上）
    expect(f.spawned[1]!.env.COSYEE_TASK_ID).toBe('dlg_abc');
    expect(f.spawned[1]!.env.COSYEE_SESSION_ID).toBe('sess-1');
    expect(f.spawned[0]!.env.COSYEE_TASK_ID).toBeUndefined();
    // 系统提示词写在账号目录里，含角色说明与智能体正文
    const pf = runArgs[runArgs.indexOf('--append-system-prompt') + 1]!;
    expect(pf.startsWith(acct.dir)).toBe(true);
    expect(fs.readFileSync(pf, 'utf8')).toContain('你是测试智能体');
    await new Promise((res) => setTimeout(res, 10));
    expect(be.processes).toBe(0);
  });

  it('自动压缩设置：读到模型列表就写；之后起委派进程前按缓存补写', async () => {
    const file = path.join(acct.dir, 'settings.json');
    const atSpawn: (string | null)[] = [];
    const f = fakePi(scriptedTurn());
    const spawn = ((...a: any[]) => {
      atSpawn.push(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null);
      return f.spawn(...a);
    }) as any;
    const be = new PiBackend({ resolve: () => INFO, accounts: accounts(), spawn, kill: f.kill });
    await be.models({ cwd: tmp });
    const expected = { compaction: { enabled: true, modelOverrides: { 'prov/m-think': { reserveTokens: 10_000 } } } };
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(expected);
    fs.rmSync(file);
    await be.run(runOpts());
    // 用缓存的模型，不额外起进程；委派进程启动时文件已经在了
    expect(f.spawned).toHaveLength(2);
    expect(JSON.parse(atSpawn[1]!)).toEqual(expected);
  });

  it('配置的模型不在账号提供方下：改用提供方的当前模型；读模型列表不传 --provider（Pi 要求必须配 --model）', async () => {
    const f = fakePi(scriptedTurn());
    const be = new PiBackend({ resolve: () => INFO, accounts: accounts(), spawn: f.spawn, kill: f.kill });
    await be.run(runOpts({ defaults: { model: 'gpt-x', effort: null } as any }));
    const a = f.spawned[1]!.args;
    expect(a).not.toContain('gpt-x');
    expect(a[a.indexOf('--provider') + 1]).toBe('prov');
    expect(a[a.indexOf('--model') + 1]).toMatch(/^m/);
    expect(f.spawned[0]!.args).not.toContain('--provider');
    expect(piRunArgs({ dir: '/d', sessionId: 's', provider: 'prov', model: null, level: null, promptFile: null, offline: true })).not.toContain('--provider');
  });

  it('续聊：同一会话 id、沿用模型；只读也给全部工具；带新提示时重写提示词文件', async () => {
    const f = fakePi(scriptedTurn());
    const be = new PiBackend({ resolve: () => INFO, accounts: accounts(), spawn: f.spawn, kill: f.kill });
    const first = await be.run(runOpts({ systemPrompt: '旧系统提示', defaults: { model: 'm-think', effort: 'low' } as any }));
    const firstPf = f.spawned.at(-1)!.args[f.spawned.at(-1)!.args.indexOf('--append-system-prompt') + 1]!;
    expect(fs.readFileSync(firstPf, 'utf8')).toContain('旧系统提示');
    const second = await be.run(runOpts({ sessionId: first.sessionId, accountId: 'p1', readOnly: true, prompt: '继续', systemPrompt: '新系统提示' }));
    expect(second.sessionId).toBe(first.sessionId);
    const args = f.spawned.at(-1)!.args;
    expect(args).toEqual(expect.arrayContaining(['--session-id', first.sessionId, '--model', 'm-think', '--thinking', 'low']));
    expect(args[args.indexOf('--tools') + 1]).toMatch(/^read,grep,find,ls,bash,edit,write/);
    const secondPf = args[args.indexOf('--append-system-prompt') + 1]!;
    expect(secondPf).toBe(firstPf);
    const secondContent = fs.readFileSync(secondPf, 'utf8');
    expect(secondContent).toContain('新系统提示');
    expect(secondContent).not.toContain('旧系统提示');
    // 续聊不再读模型列表
    expect(f.spawned).toHaveLength(3);
  });

  it('续聊：会话 id 非法 / 账号已移除', async () => {
    const be = new PiBackend({ resolve: () => INFO, accounts: accounts() });
    await expect(be.run(runOpts({ sessionId: '../x', accountId: 'p1' }))).rejects.toThrow('会话 id 无效');
    await expect(be.run(runOpts({ sessionId: 'x', accountId: 'gone' }))).rejects.toThrow('账号已移除');
  });

  it('取消：发 abort，等 agent_settled，抛「已取消」并带会话 id', async () => {
    const f = fakePi(scriptedTurn({ hang: true }));
    const be = new PiBackend({ resolve: () => INFO, accounts: accounts(), spawn: f.spawn, kill: f.kill });
    const ac = new AbortController();
    const o = runOpts({ signal: ac.signal, sessionId: undefined });
    const p = be.run(o);
    await vi.waitFor(() => expect(o.updates.some((u) => u.sessionUpdate === 'tool_call')).toBe(true));
    ac.abort();
    const err = await p.catch((e) => e);
    expect(err).toBeInstanceOf(BackendError);
    expect(err.message).toBe('已取消');
    expect(err.sessionId).toBe(o.sessions[0].id);
    // 开着的工具标失败
    expect(o.updates.at(-1)).toMatchObject({ sessionUpdate: 'tool_call_update', toolCallId: 't-hang', status: 'failed' });
    const abortSent = f.spawned.at(-1)!;
    expect(abortSent.proc.exitCode).not.toBeNull();
  });

  it('取消：abort 后迟迟不收尾，宽限期到了直接杀进程', async () => {
    const f = fakePi((cmd, send) => {
      if (cmd.type === 'get_available_models') send(ok(cmd, MODELS));
      else if (cmd.type === 'get_state') send(ok(cmd, {}));
      else if (cmd.type === 'prompt') send(ok(cmd));
      // abort 不回应
    });
    const be = new PiBackend({ resolve: () => INFO, accounts: accounts(), spawn: f.spawn, kill: f.kill, abortGraceMs: 20 });
    const ac = new AbortController();
    const o = runOpts({ signal: ac.signal });
    const p = be.run(o);
    await vi.waitFor(() => expect(o.sessions).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 10));
    ac.abort();
    await expect(p).rejects.toThrow('已取消');
    expect(f.kill).toHaveBeenCalled();
  });

  it('认证失败：标记账号、通知界面、提示重新登录', async () => {
    const f = fakePi(scriptedTurn({ stopReason: 'error', errorMessage: '401 Unauthorized: invalid x-api-key' }));
    const acc = accounts();
    const onChanged = vi.fn();
    const be = new PiBackend({ resolve: () => INFO, accounts: acc, spawn: f.spawn, kill: f.kill, onChanged });
    const err = await be.run(runOpts()).catch((e) => e);
    expect(err).toBeInstanceOf(BackendError);
    expect(err.message).toContain('重新登录');
    expect(err.accountId).toBe('p1');
    expect(acc.authErrors).toHaveLength(1);
    expect(onChanged).toHaveBeenCalled();
    expect(acc.oks).toBe(0);
  });

  it('prompt 被拒（没有 Key）：当认证失败处理', async () => {
    const f = fakePi(scriptedTurn({ promptError: 'No API key found for prov' }));
    const acc = accounts();
    const be = new PiBackend({ resolve: () => INFO, accounts: acc, spawn: f.spawn, kill: f.kill });
    await expect(be.run(runOpts())).rejects.toThrow('未登录或凭据已失效');
    expect(acc.authErrors).toEqual(['No API key found for prov']);
  });

  it('模型报错（非认证）：带原因抛出，不标记账号', async () => {
    const f = fakePi(scriptedTurn({ stopReason: 'error', errorMessage: '500 overloaded' }));
    const acc = accounts();
    const be = new PiBackend({ resolve: () => INFO, accounts: acc, spawn: f.spawn, kill: f.kill });
    await expect(be.run(runOpts())).rejects.toThrow('Pi：500 overloaded');
    expect(acc.authErrors).toEqual([]);
  });

  it('进程中途退出：带 stderr 报错', async () => {
    const f = fakePi((cmd, send, proc) => {
      if (cmd.type === 'get_available_models') send(ok(cmd, MODELS));
      else if (cmd.type === 'get_state') send(ok(cmd, {}));
      else if (cmd.type === 'prompt') {
        send(ok(cmd));
        proc.stderr.write('fatal: boom\n');
        setTimeout(() => proc.exit(3), 5);
      }
    });
    const be = new PiBackend({ resolve: () => INFO, accounts: accounts(), spawn: f.spawn, kill: f.kill });
    await expect(be.run(runOpts())).rejects.toThrow(/Pi 进程退出（3）：fatal: boom/);
  });

  it('账号未登录：不起进程，直接报错', async () => {
    const f = fakePi(scriptedTurn());
    const be = new PiBackend({ resolve: () => INFO, accounts: accounts({ loggedIn: () => false }), spawn: f.spawn, kill: f.kill });
    await expect(be.run(runOpts())).rejects.toThrow('未登录');
    expect(f.spawned).toHaveLength(0);
  });

  it('models()：缓存 + refresh；读不到模型报错', async () => {
    const f = fakePi(scriptedTurn());
    let t = 0;
    const be = new PiBackend({ resolve: () => INFO, accounts: accounts(), spawn: f.spawn, kill: f.kill, now: () => t });
    const a = await be.models({ cwd: tmp });
    expect(a.models.map((m) => m.value)).toEqual(['m-think', 'm-plain']);
    expect(a.current).toEqual({ model: 'm-think', effort: 'medium' });
    await be.models({ cwd: tmp });
    expect(f.spawned).toHaveLength(1);
    await be.models({ cwd: tmp, refresh: true });
    expect(f.spawned).toHaveLength(2);
    be.invalidate('p1');
    t = 1;
    await be.models({ cwd: tmp });
    expect(f.spawned).toHaveLength(3);

    const empty = fakePi((cmd, send) => send(ok(cmd, cmd.type === 'get_available_models' ? { models: [] } : {})));
    const be2 = new PiBackend({ resolve: () => INFO, accounts: accounts(), spawn: empty.spawn, kill: empty.kill });
    await expect(be2.models({ cwd: tmp })).rejects.toThrow('没有可用模型');
  });

  it('普通加载未结束时强刷不复用普通结果；并发强刷合并，旧结果不覆盖新缓存', async () => {
    const pending: { pid: number; cmd: Obj; send: (o: Obj) => void }[] = [];
    const f = fakePi((cmd, send, proc) => {
      if (cmd.type === 'get_available_models' || cmd.type === 'get_state') pending.push({ pid: proc.pid, cmd, send });
    });
    const waitFor = async (fn: () => boolean) => {
      for (let i = 0; i < 2000; i++) {
        if (fn()) return;
        await new Promise((r) => setTimeout(r, 1));
      }
      throw new Error('等待超时');
    };
    const respond = async (pid: number, modelId: string) => {
      await waitFor(() => ['get_available_models', 'get_state'].every(
        (type) => pending.some((p) => p.pid === pid && p.cmd.type === type),
      ));
      for (const type of ['get_available_models', 'get_state']) {
        const p = pending.find((x) => x.pid === pid && x.cmd.type === type)!;
        if (type === 'get_available_models') {
          p.send(ok(p.cmd, { models: [{ id: modelId, name: modelId, provider: 'prov', reasoning: true }] }));
        } else {
          p.send(ok(p.cmd, { model: { id: modelId, provider: 'prov', contextWindow: 1000 }, thinkingLevel: 'medium' }));
        }
      }
    };

    const be = new PiBackend({ resolve: () => INFO, accounts: accounts(), spawn: f.spawn, kill: f.kill });
    const normalP = be.models({ cwd: tmp });
    await waitFor(() => f.spawned.length === 1);
    const oldPid = f.spawned[0]!.proc.pid;

    const refreshP = be.models({ cwd: tmp, refresh: true });
    const refreshP2 = be.models({ cwd: tmp, refresh: true });
    await waitFor(() => f.spawned.length === 2);
    expect(f.spawned).toHaveLength(2);
    expect(statusMock.ensure.mock.calls.filter((c) => c[1] === true)).toHaveLength(1);
    const newPid = f.spawned[1]!.proc.pid;

    await respond(newPid, 'm-new');
    const refreshed = await refreshP;
    expect(refreshed.models.map((m) => m.value)).toEqual(['m-new']);
    expect((await refreshP2).models.map((m) => m.value)).toEqual(['m-new']);
    expect(be.cachedModels()!.models.map((m) => m.value)).toEqual(['m-new']);

    await respond(oldPid, 'm-old');
    expect((await normalP).models.map((m) => m.value)).toEqual(['m-old']);
    expect(be.cachedModels()!.models.map((m) => m.value)).toEqual(['m-new']);
    expect((await be.models({ cwd: tmp })).models.map((m) => m.value)).toEqual(['m-new']);
    expect(f.spawned).toHaveLength(2);
  });

  it('invalidate 后迟到的模型结果不回填缓存', async () => {
    const pending: { pid: number; cmd: Obj; send: (o: Obj) => void }[] = [];
    const f = fakePi((cmd, send, proc) => {
      if (cmd.type === 'get_available_models' || cmd.type === 'get_state') pending.push({ pid: proc.pid, cmd, send });
    });
    const waitFor = async (fn: () => boolean) => {
      for (let i = 0; i < 2000; i++) {
        if (fn()) return;
        await new Promise((r) => setTimeout(r, 1));
      }
      throw new Error('等待超时');
    };
    const respond = async (pid: number, modelId: string) => {
      await waitFor(() => ['get_available_models', 'get_state'].every(
        (type) => pending.some((p) => p.pid === pid && p.cmd.type === type),
      ));
      for (const type of ['get_available_models', 'get_state']) {
        const p = pending.find((x) => x.pid === pid && x.cmd.type === type)!;
        if (type === 'get_available_models') {
          p.send(ok(p.cmd, { models: [{ id: modelId, name: modelId, provider: 'prov', reasoning: true }] }));
        } else {
          p.send(ok(p.cmd, { model: { id: modelId, provider: 'prov', contextWindow: 1000 }, thinkingLevel: 'medium' }));
        }
      }
    };

    const be = new PiBackend({ resolve: () => INFO, accounts: accounts(), spawn: f.spawn, kill: f.kill });
    const staleP = be.models({ cwd: tmp });
    await waitFor(() => f.spawned.length === 1);
    const stalePid = f.spawned[0]!.proc.pid;
    be.invalidate();
    const freshP = be.models({ cwd: tmp });
    await waitFor(() => f.spawned.length === 2);
    const freshPid = f.spawned[1]!.proc.pid;

    await respond(freshPid, 'm-fresh');
    expect((await freshP).models.map((m) => m.value)).toEqual(['m-fresh']);
    await respond(stalePid, 'm-stale');
    await staleP;
    expect(be.cachedModels()!.models.map((m) => m.value)).toEqual(['m-fresh']);
  });
});

describe('PiBackend.compact：宿主按需压缩', () => {
  const SID = '11111111-2222-3333-4444-555555555555';
  function compactOpts(o: Partial<BackendCompactOptions> = {}): BackendCompactOptions & { updates: any[]; usage: any[] } {
    const updates: any[] = [];
    const usage: any[] = [];
    return {
      cwd: tmp,
      sessionId: SID,
      accountId: 'p1',
      signal: new AbortController().signal,
      onUpdate: (u: any) => updates.push(u),
      onUsage: (p: any, w: any) => usage.push({ p, w }),
      updates,
      usage,
      ...o,
    } as any;
  }

  it('成功：发 compact 命令带 customInstructions，收 compaction_end 返回 before/after，上报用量并杀进程', async () => {
    const seen: Obj[] = [];
    const f = fakePi((cmd, send) => {
      seen.push(cmd);
      if (cmd.type === 'get_state') {
        send(ok(cmd, { model: { id: 'm-think', provider: 'prov', contextWindow: 200_000 }, thinkingLevel: 'medium' }));
      } else if (cmd.type === 'compact') {
        send({ type: 'compaction_start', reason: 'manual' });
        setTimeout(() => {
          const result = {
            summary: '摘要',
            firstKeptEntryId: 'e1',
            tokensBefore: 192_000,
            estimatedTokensAfter: 28_000,
            usage: { input: 8000, cacheRead: 2000, cacheWrite: 0, output: 500 },
          };
          send({ type: 'compaction_end', reason: 'manual', result, aborted: false, willRetry: false });
          send(ok(cmd, result));
        }, 5);
      }
    });
    const acc = accounts();
    const be = new PiBackend({ resolve: () => INFO, accounts: acc, spawn: f.spawn, kill: f.kill });
    const o = compactOpts({ instructions: '保留文件路径' });
    const res = await be.compact(o);
    expect(res).toEqual({ ok: true, before: 192_000, after: 28_000 });
    expect(seen.find((c) => c.type === 'compact')).toMatchObject({ type: 'compact', customInstructions: '保留文件路径' });
    expect(f.spawned).toHaveLength(1);
    expect(f.spawned[0]!.args).toEqual(expect.arrayContaining(['--mode', 'rpc', '--offline', '--session-id', SID, '--session-dir', path.join(acct.dir, 'sessions')]));
    expect(f.spawned[0]!.env.PI_CODING_AGENT_DIR).toBe(path.resolve(acct.dir));
    expect(f.spawned[0]!.cwd).toBe(tmp);
    expect(o.updates.map((u) => u.sessionUpdate)).toEqual(['agent_thought_chunk', 'agent_thought_chunk']);
    expect(o.usage).toHaveLength(1);
    expect(o.usage[0].p).toMatchObject({ input: 8000, read: 2000, output: 500, model: 'm-think' });
    expect(o.usage[0].w).toBe(200_000);
    expect(acc.tracked).toBe(0);
    expect(f.kill).toHaveBeenCalledTimes(1);
  });

  it('compaction_end.aborted 为 true：返回 ok:false', async () => {
    const f = fakePi((cmd, send) => {
      if (cmd.type === 'get_state') send(ok(cmd, {}));
      else if (cmd.type === 'compact') {
        send({ type: 'compaction_start', reason: 'manual' });
        send({ type: 'compaction_end', reason: 'manual', result: undefined, aborted: true, willRetry: false });
        send({ type: 'response', id: cmd.id, command: 'compact', success: false, error: 'Compaction cancelled' });
      }
    });
    const be = new PiBackend({ resolve: () => INFO, accounts: accounts(), spawn: f.spawn, kill: f.kill });
    const res = await be.compact(compactOpts());
    expect(res).toEqual({ ok: false, detail: '压缩已取消' });
    expect(f.kill).toHaveBeenCalledTimes(1);
  });

  it('compaction_end.errorMessage：返回 ok:false 带 detail；认证错误标记账号', async () => {
    const f = fakePi((cmd, send) => {
      if (cmd.type === 'get_state') send(ok(cmd, {}));
      else if (cmd.type === 'compact') {
        send({ type: 'compaction_start', reason: 'manual' });
        send({ type: 'compaction_end', reason: 'manual', result: undefined, aborted: false, willRetry: false, errorMessage: 'Compaction failed: 401 Unauthorized' });
        send({ type: 'response', id: cmd.id, command: 'compact', success: false, error: '401 Unauthorized' });
      }
    });
    const acc = accounts();
    const onChanged = vi.fn();
    const be = new PiBackend({ resolve: () => INFO, accounts: acc, spawn: f.spawn, kill: f.kill, onChanged });
    const res = await be.compact(compactOpts());
    expect(res).toEqual({ ok: false, detail: 'Compaction failed: 401 Unauthorized' });
    expect(acc.authErrors).toEqual(['Compaction failed: 401 Unauthorized']);
    expect(onChanged).toHaveBeenCalled();
  });

  it('willRetry 为 true 时继续等，直到后续 compaction_end 成功', async () => {
    const f = fakePi((cmd, send) => {
      if (cmd.type === 'get_state') send(ok(cmd, {}));
      else if (cmd.type === 'compact') {
        send({ type: 'compaction_start', reason: 'manual' });
        send({ type: 'compaction_end', reason: 'manual', result: undefined, aborted: false, willRetry: true, errorMessage: '429 rate limited' });
        setTimeout(() => {
          const result = { summary: 'ok', firstKeptEntryId: 'e1', tokensBefore: 190_000, estimatedTokensAfter: 25_000 };
          send({ type: 'compaction_end', reason: 'manual', result, aborted: false, willRetry: false });
          send(ok(cmd, result));
        }, 10);
      }
    });
    const be = new PiBackend({ resolve: () => INFO, accounts: accounts(), spawn: f.spawn, kill: f.kill });
    const res = await be.compact(compactOpts());
    expect(res).toEqual({ ok: true, before: 190_000, after: 25_000 });
  });

  it('进程提前退出：返回 ok:false 带 stderr', async () => {
    const f = fakePi((cmd, send, proc) => {
      if (cmd.type === 'get_state') send(ok(cmd, {}));
      else if (cmd.type === 'compact') {
        send({ type: 'compaction_start', reason: 'manual' });
        proc.stderr.write('compact crashed\n');
        setTimeout(() => proc.exit(2), 5);
      }
    });
    const be = new PiBackend({ resolve: () => INFO, accounts: accounts(), spawn: f.spawn, kill: f.kill });
    const res = await be.compact(compactOpts());
    expect(res.ok).toBe(false);
    expect(res.detail).toMatch(/Pi 进程退出（2）：compact crashed/);
  });

  it('o.signal 取消：发 abort 并 dispose，返回 ok:false', async () => {
    const seen: Obj[] = [];
    const f = fakePi((cmd, send) => {
      seen.push(cmd);
      if (cmd.type === 'get_state') send(ok(cmd, {}));
      else if (cmd.type === 'compact') {
        send({ type: 'compaction_start', reason: 'manual' });
      }
    });
    const be = new PiBackend({ resolve: () => INFO, accounts: accounts(), spawn: f.spawn, kill: f.kill });
    const ac = new AbortController();
    const o = compactOpts({ signal: ac.signal });
    const p = be.compact(o);
    await vi.waitFor(() => expect(seen.some((c) => c.type === 'compact')).toBe(true));
    ac.abort();
    const res = await p;
    expect(res).toEqual({ ok: false, detail: '已取消' });
    expect(seen.some((c) => c.type === 'abort')).toBe(true);
    expect(f.kill).toHaveBeenCalledTimes(1);
  });

  it('超时：dispose 进程并返回 ok:false', async () => {
    const f = fakePi((cmd, send) => {
      if (cmd.type === 'get_state') send(ok(cmd, {}));
      else if (cmd.type === 'compact') send({ type: 'compaction_start', reason: 'manual' });
    });
    const be = new PiBackend({ resolve: () => INFO, accounts: accounts(), spawn: f.spawn, kill: f.kill, compactTimeoutMs: 25 });
    const res = await be.compact(compactOpts());
    expect(res.ok).toBe(false);
    expect(res.detail).toContain('超时');
    expect(f.kill).toHaveBeenCalledTimes(1);
  });
});

describe('PiRpcProcess', () => {
  it('响应按 id 配对；扩展 UI 请求自动取消；退出时挂起的请求失败', async () => {
    const seen: Obj[] = [];
    const f = fakePi((cmd, send) => {
      seen.push(cmd);
      if (cmd.type === 'get_state') {
        send({ type: 'extension_ui_request', id: 'ui1', method: 'confirm' });
        send({ type: 'some_event', x: 1 });
        send(ok(cmd, { a: 1 }));
      }
    });
    const events: Obj[] = [];
    const p = new PiRpcProcess({ command: 'pi', args: [], verbatim: false, cwd: tmp, env: {} }, { spawn: f.spawn, kill: f.kill, onEvent: (e) => events.push(e) });
    const r = await p.request('get_state');
    expect(r).toEqual({ success: true, data: { a: 1 } });
    expect(events).toEqual([{ type: 'some_event', x: 1 }]);
    await vi.waitFor(() => expect(seen.some((c) => c.type === 'extension_ui_response' && c.id === 'ui1' && c.cancelled === true)).toBe(true));
    const pending = p.request('prompt', {}, 0);
    f.spawned[0]!.proc.stderr.write('bye\n');
    await new Promise((r2) => setTimeout(r2, 5));
    f.spawned[0]!.proc.exit(2);
    await expect(pending).rejects.toThrow('Pi 进程退出（2）：bye');
    expect(p.alive).toBe(false);
    await expect(p.request('get_state')).rejects.toThrow();
    p.dispose();
  });

  it('请求超时', async () => {
    const f = fakePi(() => {});
    const p = new PiRpcProcess({ command: 'pi', args: [], verbatim: false, cwd: tmp, env: {} }, { spawn: f.spawn, kill: f.kill });
    await expect(p.request('get_state', {}, 20)).rejects.toThrow('Pi 没有响应 get_state');
    p.dispose();
    expect(f.kill).toHaveBeenCalledTimes(1);
    p.dispose();
    expect(f.kill).toHaveBeenCalledTimes(1);
  });
});
