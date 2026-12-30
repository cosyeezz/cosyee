// 切换账号后会话模型配置对齐：纯函数 alignSessionConfig + Manager.alignConfigToAccount（映射账号 ↔ 订阅账号、记忆优先、默认回落）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiModelMap, CliModel, SessionConfig } from '@cosyee/shared';
import { writeApiConfig } from '../accounts/api-config.js';
import { DotState } from '../state.js';
import { SessionStore } from '../session/store.js';
import { StateStore } from '../workspaces.js';
import { alignSessionConfig, firstAvailableModel, modelAvailable } from './accountAlign.js';
import { Manager, type SessionAccounts } from './manager.js';
import { testDual } from '../engine/testing/testDual.js';

const MAPPED: ApiModelMap = {
  alias: { sonnet: { id: 'glm-5.2' }, haiku: { id: 'glm-5.3-flash' } },
  extra: [{ id: 'deepseek-v4' }],
};
const SUB = { api: false } as const;
const API = { api: true, models: MAPPED } as const;

describe('modelAvailable', () => {
  it('订阅账号：内置别名 / claude-* 可用，第三方型号不可用', () => {
    expect(modelAvailable('sonnet', SUB)).toBe(true);
    expect(modelAvailable('opus[1m]', SUB)).toBe(true);
    expect(modelAvailable('claude-opus-4-8', SUB)).toBe(true);
    expect(modelAvailable('glm-5.2', SUB)).toBe(false);
    expect(modelAvailable('deepseek-v4', SUB)).toBe(false);
  });

  it('订阅账号：CLI 模型表里有的也算可用', () => {
    const list: CliModel[] = [{ value: 'my-custom', displayName: 'My' }];
    expect(modelAvailable('my-custom', { api: false, cliModels: list })).toBe(true);
  });

  it('映射账号：只认映射里配过的别名与 extra', () => {
    expect(modelAvailable('sonnet', API)).toBe(true);
    expect(modelAvailable('haiku', API)).toBe(true);
    expect(modelAvailable('deepseek-v4', API)).toBe(true);
    expect(modelAvailable('opus', API)).toBe(false); // 别名没配
    expect(modelAvailable('claude-opus-4-8', API)).toBe(false);
  });

  it('没配映射的 API 账号：原样发给服务商，任何模型都可用', () => {
    expect(modelAvailable('glm-5.2', { api: true, models: null })).toBe(true);
    expect(modelAvailable('opus', { api: true })).toBe(true);
  });
});

describe('alignSessionConfig', () => {
  const cfg: SessionConfig = { model: 'glm-5.2', effort: 'high', permissionMode: 'auto' };

  it('当前模型可用：原样返回同一个对象', () => {
    expect(alignSessionConfig({ model: 'sonnet', effort: 'low' }, API)).toEqual({ model: 'sonnet', effort: 'low' });
    const same: SessionConfig = { model: 'sonnet', effort: 'low' };
    expect(alignSessionConfig(same, SUB)).toBe(same);
  });

  it('映射账号专属型号切到订阅账号：落到 sonnet，保留 permissionMode', () => {
    expect(alignSessionConfig(cfg, SUB)).toEqual({ model: 'sonnet', effort: 'high', permissionMode: 'auto' });
  });

  it('订阅账号的型号切到映射账号：落到该账号第一个可用模型', () => {
    expect(alignSessionConfig({ model: 'opus', effort: 'medium' }, API)).toEqual({ model: 'sonnet', effort: 'medium' });
    const onlyExtra: ApiModelMap = { extra: [{ id: 'glm-x' }] };
    expect(alignSessionConfig({ model: 'opus', effort: 'medium' }, { api: true, models: onlyExtra }).model).toBe('glm-x');
  });

  it('记忆配置优先于全局默认；记忆不可用时回落到默认', () => {
    const remembered: SessionConfig = { model: 'deepseek-v4', effort: 'low' };
    const defaults: SessionConfig = { model: 'haiku', effort: 'xhigh' };
    expect({ ...alignSessionConfig({ model: 'opus', effort: 'high' }, API, { remembered, defaults }) }).toEqual({ model: 'deepseek-v4', effort: 'low' });
    const stale: SessionConfig = { model: 'qwen-old', effort: 'low' };
    expect(alignSessionConfig({ model: 'opus', effort: 'high' }, API, { remembered: stale, defaults })).toEqual({ model: 'haiku', effort: 'xhigh' });
  });

  it('强度夹取到模型支持的档位', () => {
    const list: CliModel[] = [{ value: 'sonnet', displayName: 'Sonnet', efforts: ['low', 'medium', 'high'] }];
    const out = alignSessionConfig({ model: 'glm-5.2', effort: 'max' }, { api: false, cliModels: list });
    expect(out).toEqual({ model: 'sonnet', effort: 'high' });
  });

  it('firstAvailableModel：优先 sonnet，其次别名顺序，再到 extra', () => {
    expect(firstAvailableModel(API)).toBe('sonnet');
    expect(firstAvailableModel({ api: true, models: { alias: { haiku: { id: 'h' } } } })).toBe('haiku');
    expect(firstAvailableModel(SUB)).toBe('sonnet');
  });
});

describe('Manager.alignConfigToAccount', () => {
  let tmp = '';
  let prevHome: string | undefined;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-align-'));
    prevHome = process.env.COSYEE_HOME;
    process.env.COSYEE_HOME = path.join(tmp, 'home');
  });
  afterEach(() => {
    if (prevHome === undefined) delete process.env.COSYEE_HOME;
    else process.env.COSYEE_HOME = prevHome;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function setup(extra: { deferRecover?: boolean; remembered?: Record<string, SessionConfig>; defaults?: SessionConfig | null } = {}) {
    const apiDir = path.join(tmp, 'acc-api');
    const credentials = { baseUrl: 'https://gw.example.com', apiKey: 'sk-x', authType: 'apiKey' as const };
    writeApiConfig(apiDir, credentials);
    const subDir = path.join(tmp, 'acc-sub');
    fs.mkdirSync(subDir, { recursive: true });
    const dirs: Record<string, string | null> = { api1: apiDir, sub1: subDir, default: null };
    const bindings = new Map<string, string>();
    const accounts: SessionAccounts = {
      boundAccount: sid => bindings.get(sid) ?? null,
      sessionAccountState: sid => {
        const id = bindings.get(sid) ?? 'default';
        return { id, missing: !Object.hasOwn(dirs, id) };
      },
      resolve: sid => {
        const { id, missing } = accounts.sessionAccountState!(sid);
        if (missing) throw new Error('会话账号不可用');
        return { id, dir: dirs[id]! };
      },
      resolveApi: (id, dir) => id === 'api1' && dir === apiDir
        ? { ...credentials, models: MAPPED, modelsCustom: true } : null,
      prepare: () => {},
      validateTarget: id => Object.hasOwn(dirs, id) ? { ok: true, dir: dirs[id]! } : { ok: false, code: 404, error: '账号不存在' },
    };
    const stateDir = fs.mkdtempSync(path.join(tmp, 'state-'));
    const file = path.join(stateDir, 'state.json');
    fs.writeFileSync(file, '{}');
    const store = new StateStore(file, { groupsFile: null });
    const sessionStore = new SessionStore({ state: store, enginesFile: path.join(stateDir, 'session-engines.json') });
    const cfgMap = {
      get: (id: string) => sessionStore.configOf(id),
      set: (id: string, c: SessionConfig) => sessionStore.setConfig(id, c),
    };
    const bindAccount = (sid: string, id: string) => { if (Object.hasOwn(dirs, id)) { bindings.set(sid, id); sessionStore.bind(sid, { engine: 'claude', accountId: id }); } };
    const manager = new Manager({
      dual: testDual(),
      deferRecover: extra.deferRecover,
      dots: new DotState(store),
      sessions: { findCwd: async () => tmp, locate: async () => null, scan: async () => null } as any,
      sessionStore,
      accounts,
      accountModels: { remembered: (a) => extra.remembered?.[a] ?? null, defaults: () => extra.defaults ?? null },
    });
    const msgs: any[] = [];
    manager.addClient({ send: (m: any) => msgs.push(m) } as any);
    store.closeAccounts();
    return { manager, cfgMap, msgs, accounts, bindAccount };
  }

  it('deferRecover 延后恢复且只启动一次', async () => {
    const recover = vi.spyOn((await import('../session/coordinator/startup.js')).Startup.prototype as any, 'recoverInterrupted');
    try {
      const { manager } = setup({ deferRecover: true });
      expect(recover).not.toHaveBeenCalled();
      const first = manager.coordinator.recovery.startRecovery();
      const second = manager.coordinator.recovery.startRecovery();
      expect(second).toBe(first);
      await Promise.all([first, second]);
      expect(recover).toHaveBeenCalledTimes(1);
    } finally {
      recover.mockRestore();
    }
  });

  it('映射账号专属型号切到订阅账号：写回会话配置并广播 session.config', () => {
    const { manager, cfgMap, msgs } = setup();
    cfgMap.set('s1', { model: 'deepseek-v4', effort: 'high' });
    const out = manager.alignConfigToAccount('s1', 'sub1');
    expect(out).toEqual({ model: 'sonnet', effort: 'high' });
    expect(cfgMap.get('s1')).toEqual({ model: 'sonnet', effort: 'high' });
    expect(msgs.find((m) => m.t === 'session.config')).toMatchObject({ sessionId: 's1', account: 'sub1', config: { model: 'sonnet' } });
  });

  it('订阅账号型号切到映射账号：记忆优先', () => {
    const { manager, cfgMap, bindAccount } = setup({ remembered: { api1: { model: 'deepseek-v4', effort: 'low' } }, defaults: { model: 'haiku', effort: 'medium' } });
    bindAccount('s1', 'api1');
    cfgMap.set('s1', { model: 'opus', effort: 'high' });
    expect(manager.alignConfigToAccount('s1', 'api1')).toEqual({ model: 'deepseek-v4', effort: 'low' });
  });

  it('没有记忆时回落到全局默认，再回落到第一个可用模型', () => {
    const a = setup({ defaults: { model: 'haiku', effort: 'medium' } });
    a.bindAccount('s1', 'api1');
    a.cfgMap.set('s1', { model: 'opus', effort: 'high' });
    expect(a.manager.alignConfigToAccount('s1', 'api1')).toEqual({ model: 'haiku', effort: 'medium' });
    const b = setup();
    b.bindAccount('s1', 'api1');
    b.cfgMap.set('s1', { model: 'opus', effort: 'high' });
    expect(b.manager.alignConfigToAccount('s1', 'api1')).toEqual({ model: 'sonnet', effort: 'high' });
  });

  it('模型本来就可用：不改、不广播；没有配置返回 null', () => {
    const { manager, cfgMap, msgs } = setup();
    cfgMap.set('s1', { model: 'sonnet', effort: 'medium' });
    expect(manager.alignConfigToAccount('s1', 'api1')).toEqual({ model: 'sonnet', effort: 'medium' });
    expect(msgs.some((m) => m.t === 'session.config')).toBe(false);
    expect(manager.alignConfigToAccount('unknown', 'api1')).toBeNull();
  });
});
