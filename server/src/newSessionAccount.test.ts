import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerMsg } from '@cosyee/shared';
import { Manager } from './claude/manager.js';
import { trustedUserInput } from './server.js';
import type { IncomingMessage } from 'node:http';
import { DotState } from './state.js';
import { StateStore } from './workspaces.js';
import { stubFixtureHome } from '../test-setup/fixture-home.js';
import { TestStores } from '../test-setup/state-stores.js';
import { SessionStore } from './session/store.js';
import { testDual } from './engine/testing/testDual.js';

const SID = '22222222-2222-4222-8222-222222222222';
const CONFIG = { model: 'opus', effort: 'high' } as const;

const stores = new TestStores();
let dir: string;
let store: StateStore;

async function openStore() {
  store = stores.track(new StateStore(path.join(dir, 'state.json')));
  await store.load();
}

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-newacct-'));
  stubFixtureHome(dir);
  await openStore();
});

afterEach(async () => {
  try { await stores.close(); } finally {
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

it('仅本机有 Origin 且不带 agent 头的 WS 是可信界面，空头也不可信', () => {
  const origin = 'http://127.0.0.1';
  const check = (headers: Record<string, string>, remoteAddress = '127.0.0.1') =>
    trustedUserInput({ headers, socket: { remoteAddress } } as IncomingMessage);
  expect(check({ origin })).toBe(true);
  expect(check({ origin, 'x-cosyee-agent-token': '' })).toBe(false);
  expect(check({ origin, 'x-cosyee-agent-token': 'agent' })).toBe(false);
  expect(check({})).toBe(false);
  expect(check({ origin }, '100.64.0.1')).toBe(false);
});

describe('新会话首条消息指定执行账号', () => {

  function setup(validate: (acc: string) => any, withAccounts = true) {
    const pinned: [string, string][] = [];
    const defaults: string[] = [];
    const started: [string, unknown][] = [];
    const sessionStore = new SessionStore({ state: store, enginesFile: path.join(dir, 'session-engines.json'), log: () => {} });
    const origBind = sessionStore.bind.bind(sessionStore);
    sessionStore.bind = (id, b) => {
      if (b.engine === 'claude' && b.accountId) pinned.push([id, b.accountId]);
      origBind(id, b);
    };
    const m = new Manager({
      dual: testDual(),
      sessionStore,
      dots: new DotState(store),
      delegateBackends: {},
      onNewSessionStart: (acc: string, cfg: unknown) => started.push([acc, cfg]),
      ...(withAccounts
        ? {
            accounts: {
              validateTarget: validate,
              // 绑定优先，否则回落默认账号 acc1
              resolve: (id: string) => ({ id: sessionStore.boundClaudeAccount(id) ?? 'acc1', dir: null }),
              setDefaultAccount: (acc: string) => { defaults.push(acc); },
            } as any,
          }
        : {}),
    } as any);
    const sent: any[] = [];
    (m as any).sendInternal = (...a: any[]) => { sent.push(a); return { duplicate: false, messageId: 'first' }; };
    vi.spyOn(m as any, 'sessionConfigOf').mockReturnValue(CONFIG);
    const got: ServerMsg[] = [];
    const client = { trustedUserInput: true, send: (msg: ServerMsg) => got.push(msg) } as any;
    const send = (extra: Record<string, unknown>) =>
      m.handle(client, { t: 'send', sessionId: SID, cwd: dir, text: '你好', ...(extra.isNew ? { config: CONFIG } : {}), ...extra } as any);
    return { m, pinned, defaults, started, sent, got, send, client };
  }

  it('isNew 带账号：先绑定再发送', () => {
    const { pinned, sent, send } = setup(() => ({ ok: true, dir: '/acc2' }));
    send({ isNew: true, account: 'acc2' });
    expect(pinned).toEqual([[SID, 'acc2']]);
    expect(sent).toHaveLength(1);
  });

  it('草稿已有探测进程时照样绑定（投递前按账号不符重建进程）', () => {
    const { pinned, sent, send, m } = setup(() => ({ ok: true, dir: '/acc2' }));
    (m as any).runners.set(SID, { sessionId: SID, accountId: 'acc1', status: 'idle' });
    send({ isNew: true, account: 'acc2' });
    expect(pinned).toEqual([[SID, 'acc2']]);
    expect(sent).toHaveLength(1);
  });

  it('账号无效：报错，不绑定也不发送', () => {
    const { pinned, sent, got, send } = setup(() => ({ ok: false, code: 400, error: '该账号还没有登录' }));
    send({ isNew: true, account: 'acc2' });
    expect(pinned).toHaveLength(0);
    expect(sent).toHaveLength(0);
    expect(got.some((x) => x.t === 'error' && JSON.stringify(x).includes('该账号还没有登录'))).toBe(true);
  });

  it('旧页面给已有会话随消息提交模型时要求刷新，不受理也不记默认值', () => {
    const { send, got, sent, defaults, started } = setup(() => ({ ok: true, dir: null }));
    send({ isNew: false, config: { ...CONFIG, model: 'opus' } });
    expect(got).toContainEqual(expect.objectContaining({ t: 'error', message: expect.stringContaining('请刷新页面') }));
    expect([sent, defaults, started]).toEqual([[], [], []]);
  });

  it('不是新会话时忽略账号', () => {
    const { pinned, sent, send } = setup(() => ({ ok: true, dir: null }));
    send({ isNew: false, account: 'acc2' });
    expect(pinned).toHaveLength(0);
    expect(sent).toHaveLength(1);
  });

  it('未启用多账号时指定账号报错', () => {
    const { sent, got, send } = setup(() => ({ ok: true, dir: null }), false);
    send({ isNew: true, account: 'acc2' });
    expect(sent).toHaveLength(0);
    expect(got.some((x) => x.t === 'error')).toBe(true);
  });

  it('isNew 带账号：setDefaultAccount 以绑定账号调用，onNewSessionStart 收到 (账号, 对齐后配置)', async () => {
    const { defaults, started, send } = setup(() => ({ ok: true, dir: '/acc2' }));
    send({ isNew: true, account: 'acc2' });
    expect(defaults).toEqual([]);
    await Promise.resolve();
    expect(defaults).toEqual(['acc2']);
    expect(started).toEqual([['acc2', CONFIG]]);
  });

  it('isNew 不带账号：按 resolve 出的实际账号（默认 acc1）同样记录', async () => {
    const { defaults, pinned, started, send } = setup(() => ({ ok: true, dir: null }));
    send({ isNew: true });
    expect(pinned).toHaveLength(0);
    await Promise.resolve();
    expect(defaults).toEqual(['acc1']);
    expect(started).toEqual([['acc1', CONFIG]]);
  });

  it('非 isNew 消息不触发 setDefaultAccount / onNewSessionStart', () => {
    const { defaults, started, sent, send } = setup(() => ({ ok: true, dir: null }));
    send({ isNew: false });
    expect(sent).toHaveLength(1);
    expect(defaults).toHaveLength(0);
    expect(started).toHaveLength(0);
  });

  it.each(['拒绝', '重复', '非界面', '伪造来源'])('%s不记默认账号和模型', async cause => {
    const { m, client, defaults, started, send } = setup(() => ({ ok: true, dir: null }));
    if (cause === '拒绝') (m as any).sendInternal = async () => { throw new Error('未受理'); };
    if (cause === '重复') (m as any).sendInternal = async () => ({ duplicate: true });
    if (cause === '非界面') client.trustedUserInput = false;
    send({ isNew: true, ...(cause === '伪造来源' ? { peer: { machine: 'local' } } : {}) });
    await new Promise(resolve => setImmediate(resolve));
    expect(defaults).toEqual([]);
    expect(started).toEqual([]);
  });

  it('setDefaultAccount 抛错被吞掉，仍记录模型并发送', async () => {
    const { m, started, sent, send } = setup(() => ({ ok: true, dir: null }));
    (m as any).accounts.setDefaultAccount = () => { throw new Error('该账号已停用'); };
    send({ isNew: true });
    await Promise.resolve();
    expect(started).toEqual([['acc1', CONFIG]]);
    expect(sent).toHaveLength(1);
  });
});

describe('StateStore：新会话模型 / 账号记忆', () => {
  it('rememberModelChoice：写 defaults.model/effort 保留其它字段，并写 accountConfigs[account]', async () => {
    const s = store.state as any;
    s.defaults = { ...s.defaults, permissionMode: 'auto', model: 'sonnet', effort: 'low' };
    store.rememberModelChoice({ model: 'opus', effort: 'high' } as any, 'acc2');
    expect(s.defaults).toMatchObject({ model: 'opus', effort: 'high', permissionMode: 'auto' });
    expect(s.accountConfigs.acc2).toEqual({ model: 'opus', effort: 'high' });
    // 不带账号只改 defaults
    store.rememberModelChoice({ model: 'haiku', effort: 'low' } as any);
    expect(s.defaults).toMatchObject({ model: 'haiku', effort: 'low', permissionMode: 'auto' });
    expect(s.accountConfigs.acc2).toEqual({ model: 'opus', effort: 'high' });
    await stores.close();
    await openStore();
    const re = store.state;
    expect(re.defaults).toEqual({ model: 'haiku', effort: 'low' }); // 加载时 defaults 只保留 model / effort
    expect(re.accountConfigs.acc2).toEqual({ model: 'opus', effort: 'high' });
  });

  it('setLastDraftAccount：写入、不合法 / 空清除', async () => {
    const s = store.state as any;
    store.setLastDraftAccount('acc2');
    expect(s.lastDraftAccount).toBe('acc2');
    store.setLastDraftAccount('bad id!');
    expect(s.lastDraftAccount).toBeUndefined();
    store.setLastDraftAccount('default');
    expect(s.lastDraftAccount).toBe('default');
    store.setLastDraftAccount(null);
    expect(s.lastDraftAccount).toBeUndefined();
    await stores.close();
    await openStore();
    expect(store.state.lastDraftAccount).toBeUndefined();
  });
});
