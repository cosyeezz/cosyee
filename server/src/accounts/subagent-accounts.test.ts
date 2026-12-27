import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AccountRow, SubagentAccountOption, SubagentConfig } from '../../../shared/src/protocol.js';
import { Manager } from '../claude/manager.js';
import { DotState } from '../state.js';
import { testSessions } from '../session/sessionFixture.js';
import { StateStore } from '../workspaces.js';
import {
  filterRunnableAccounts, kiroProjection,
  subagentLabel, subagentOption, type KiroRuntime,
} from './subagent-accounts.js';
import { testDual, testSessionStore } from '../engine/testing/testDual.js';

const common = {
  place: 'host' as const, unifiedQuota: { family: 'claude' as const, windows: Array.of<never>(), sampledAt: null, unavailableReason: 'no_data' as const },
  id: 'same', label: '', active: true, isDefault: false, disabled: false, delegateDefault: true,
  showInQuota: false, maxRuns: 2, running: 1, displayGroupId: 'team', plan: null,
  login: { status: 'loggedIn', checkedAt: 1, lastLoginAt: 1, expiresAt: null },
  quota: { status: 'unavailable', value: null, checkedAt: null, fetchedAt: null },
} as const;
const claude = { ...common, family: 'claude', name: 'Claude' } as const;
const kiro = { method: 'idc', proxy: 'stopped', credential: 'unknown' } as const;
const rows: AccountRow[] = [
  claude,
  { ...common, family: 'agy', email: null },
  { ...common, family: 'codex', email: null, authMode: null, planType: null },
  { ...common, family: 'codebuddy', nickname: null, source: null, credits: common.quota },
  { ...common, family: 'dsh', email: null, authMode: 'apiKey', origin: null },
  { ...common, family: 'pi', email: null, provider: 'test', providerName: 'Test', authType: 'custom' },
];

describe('子代理展示候选', () => {
  it('按账号的登录方式投影委派计费，缺少 Codex 登录方式时不猜', () => {
    const codex = { ...common, family: 'codex', email: null, planType: null } as const;
    expect(subagentOption({ ...codex, authMode: 'apiKey' })?.subscription).toBe(false);
    expect(subagentOption({ ...codex, authMode: 'chatgpt' })?.subscription).toBe(true);
    expect(subagentOption({ ...codex, authMode: null })?.subscription).toBeUndefined();
    expect(subagentOption(rows[4])?.subscription).toBe(false);
    expect(subagentOption(rows[5])?.subscription).toBe(false);
    expect(subagentOption({ ...common, family: 'pi', email: null, provider: 'test', providerName: 'Test', authType: 'oauth' })?.subscription).toBe(true);
  });

  it.each(rows)('$family 排除停用、没选位置、已退出和确认失效；未知只保留旧列表允许的非默认账号', row => {
    expect(subagentOption(row)).toBeDefined();
    expect(subagentOption({ ...row, disabled: true })).toBeUndefined();
    expect(subagentOption({ ...row, place: null })).toBeUndefined();
    for (const status of ['loggedOut', 'invalid'] as const) {
      expect(subagentOption({ ...row, login: { ...row.login, status } })).toBeUndefined();
    }
    const unknown: AccountRow = { ...row, login: { ...row.login, status: 'unknown' } };
    expect(!!subagentOption(unknown)).toBe(row.family !== 'claude' && row.family !== 'pi');
    expect(subagentOption({ ...unknown, id: 'default', isDefault: true })).toBeUndefined();
  });

  it('Kiro 分组优先于 API；missing/disabled 否决可用标记，未知凭据只保留已核实的候选', () => {
    const row = { ...claude, api: { origin: null, authType: 'apiKey' }, kiro } as const;
    expect(subagentOption(row)).toStrictEqual({ backend: 'claude', id: 'same', label: 'Claude', group: 'kiro' });
    const runtime: KiroRuntime = { proxy: 'ready', credential: 'ok', legacy: false, kirocliInstalled: true };
    for (const credential of ['ok', 'quota', 'unknown', 'missing', 'disabled'] as const) {
      const state = { ...runtime, credential };
      const projected = kiroProjection(state, true);
      expect(projected.eligible).toBe(credential !== 'missing' && credential !== 'disabled');
      expect(kiroProjection(state, false).eligible).toBe(false);
      expect(kiroProjection({ ...state, legacy: true }, true).eligible).toBe(false);
      expect(kiroProjection({ ...state, legacy: undefined }, true).eligible).toBe(false);
      expect(kiroProjection({ ...state, kirocliInstalled: false }, true).eligible).toBe(false);
    }
    expect(kiroProjection(undefined, true)).toStrictEqual({ fields: { proxy: 'stopped', credential: 'unknown' }, eligible: false });
  });

  it('非 ready 或未识别的凭据不复用旧结果，任意本机状态文本不能进入公开字段', () => {
    for (const proxy of ['stopped', 'starting', 'failed'] as const) {
      expect(kiroProjection({ proxy, credential: 'ok', legacy: false, kirocliInstalled: true }, true))
        .toStrictEqual({ fields: { proxy, credential: 'unknown' }, eligible: true });
    }
    const bad: KiroRuntime = { proxy: 'ready', credential: 'ok', kirocliInstalled: true };
    Object.assign(bad, { credential: 'unexpected', legacy: 'false', reason: 'raw', credentialReason: 'raw' });
    expect(kiroProjection(bad, true)).toStrictEqual({ fields: { proxy: 'ready', credential: 'unknown' }, eligible: false });
    Object.assign(bad, { proxy: 'unexpected' });
    expect(kiroProjection(bad, true)).toStrictEqual({ fields: { proxy: 'stopped', credential: 'unknown' }, eligible: false });
  });

  it('上次凭据不改变当前状态、CLI 资格、可用性和额度原因', () => {
    const runtime: KiroRuntime = { proxy: 'ready', credential: 'unknown', legacy: false, kirocliInstalled: true };
    for (const state of ['ok', 'quota', 'missing', 'disabled'] as const) {
      const lastCredential = { state, at: 123 };
      const projection = kiroProjection({ ...runtime, lastCredential }, true, 123);
      expect(projection.fields.lastCredential).toStrictEqual({ state, at: 123 });
      expect(projection.fields.lastCredential).not.toBe(lastCredential);
      expect(projection.eligible).toBe(true);
      expect(projection.fields.credential).toBe('unknown');
      expect(projection.fields).not.toHaveProperty('kirocli');
      expect(projection.fields).not.toHaveProperty('kirocliReason');
      for (const credential of ['ok', 'quota', 'missing', 'disabled'] as const) {
        expect(kiroProjection({ ...runtime, credential, lastCredential }, true))
          .toStrictEqual(kiroProjection({ ...runtime, credential }, true));
      }
      for (const proxy of ['stopped', 'starting', 'failed'] as const) {
        expect(kiroProjection({ ...runtime, proxy, lastCredential }, true).fields).not.toHaveProperty('lastCredential');
      }
      for (const legacy of [true, undefined]) {
        expect(kiroProjection({ ...runtime, legacy, lastCredential }, true).fields).not.toHaveProperty('lastCredential');
      }
    }
  });

  it('历史只复制受控状态和原确认时间，拒绝非法时间、错误枚举及非明确 unknown 的当前值', () => {
    const runtime: KiroRuntime = { proxy: 'ready', credential: 'unknown', legacy: false, kirocliInstalled: false };
    const last = { state: 'missing', at: 99, id: 'other', dir: 'a/b', url: 'https://example.test', reason: 'text', raw: {}, error: 'text' } as const;
    const projected = kiroProjection({ ...runtime, lastCredential: last }, false, 100);
    expect(projected).toStrictEqual({ fields: {
      proxy: 'ready', credential: 'unknown', lastCredential: { state: 'missing', at: 99 },
      kirocli: false, kirocliReason: '未安装 Kiro CLI',
    }, eligible: false });
    for (const at of [-1, 0, 0.5, 101, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      const now = at > Number.MAX_SAFE_INTEGER ? at : 100;
      expect(kiroProjection({ ...runtime, lastCredential: { state: 'ok', at } }, true, now).fields).not.toHaveProperty('lastCredential');
    }
    for (const patch of [{ state: 'unknown' }, { state: 'other' }, { state: {} }, { at: '99' }, { at: null }]) {
      const value: KiroRuntime = { ...runtime, lastCredential: { state: 'ok', at: 99 } };
      Object.assign(value.lastCredential!, patch);
      expect(kiroProjection(value, true, 100).fields).not.toHaveProperty('lastCredential');
    }
    const bad: KiroRuntime = { ...runtime, lastCredential: last };
    Object.assign(bad, { credential: 'other' });
    expect(kiroProjection(bad, true, 100).fields).not.toHaveProperty('lastCredential');
  });

  it('候选文案拒绝路径、凭据和异常文本，保留 Unicode、冒号、模型名及邮箱', () => {
    for (const label of ['a/b', 'a\\b', 'a\nb', '{raw}', 'token=sample', 'Bearer sample', 'TypeError: sample', 'cbk_sample00']) {
      expect(subagentLabel(label)).toBe('委派账号');
    }
    for (const label of ['测试团队 🚀', '模型: Qwen3.5-Plus', 'claude-opus-4-6', 'a+b@example.test', 'API Key · example.test:8443']) {
      expect(subagentLabel(label)).toBe(label);
    }
  });

  it('Dsh API Key 标签只回退主机和端口，用户备注与邮箱优先', () => {
    const row = { ...common, family: 'dsh', email: null, authMode: 'apiKey', origin: 'https://example.test:8443' } as const;
    expect(subagentOption(row)?.label).toBe('API Key · example.test:8443');
    for (const origin of [null, 'bad', 'file:///tmp', 'https://u:p@example.test/path?token=value']) {
      expect(subagentOption({ ...row, origin })?.label).toBe('API Key');
    }
    expect(subagentOption({ ...row, label: 'a/b' })?.label).toBe('API Key · example.test:8443');
    expect(subagentOption({ ...row, email: 'a@example.test' })?.label).toBe('a@example.test');
    expect(subagentOption({ ...row, label: '自定义', email: 'a@example.test' })?.label).toBe('自定义');
  });

  describe('本机未安装 Claude CLI 时按账号位置展示委派候选', () => {
    const cleanups: (() => void)[] = [];
    afterEach(() => {
      for (const fn of cleanups.splice(0).reverse()) fn();
    });

    async function createManagerForMode(guestReady: boolean, localClaudeInstalled: boolean) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-subagent-vm-'));
      const store = new StateStore(path.join(dir, 'state.json'));
      cleanups.push(() => {
        store.closeAccounts();
        fs.rmSync(dir, { recursive: true, force: true });
      });
      await store.load();
      const dots = new DotState(store);
      const sessions = testSessions(dots);
      const rawAccounts: SubagentAccountOption[] = [
        { backend: 'claude', id: 'local-sub', label: '本机订阅', group: 'claude' },
        { backend: 'claude', id: 'iso-sub', label: 'VM 订阅', group: 'claude' },
        { backend: 'claude', id: 'iso-api', label: 'VM API', group: 'api' },
      ];
      const isolatedIds = new Set(['iso-sub', 'iso-api']);
      const installed = guestReady || localClaudeInstalled;
      const envReason = installed ? undefined : '未安装 Claude CLI';
      const config: SubagentConfig = {
        delegate: {
          default: { backend: 'claude', group: 'api', model: null, effort: null },
          agents: {
            explore: { backend: 'claude', group: 'claude', model: null, effort: null },
          },
        },
      };
      const manager = new Manager({ sessionStore: testSessionStore(),
        dual: testDual(),
        sessions,
        dots,
        subagents: {
          get: () => config,
          set: () => {},
        },
        delegateDefaultAccounts: () => ({ api: 'iso-api', claude: 'iso-sub' }),
        subagentStateAccounts: () => ({
          accounts: filterRunnableAccounts(rawAccounts, (_, id) => isolatedIds.has(id) ? guestReady : localClaudeInstalled),
          unavailableReason: id => id === 'claude' ? envReason : undefined,
        }),
      });
      return manager;
    }

    it('虚拟机可用、本机未安装 Claude CLI：独立候选可见、默认账号标记正确、路线 ok', async () => {
      expect((await createManagerForMode(true, true)).subagentState().accounts?.map(a => a.id)).toEqual(['local-sub', 'iso-sub', 'iso-api']);

      const manager = await createManagerForMode(true, false);
      const state = manager.subagentState();
      expect(state.accounts?.map(a => a.id)).toEqual(['iso-sub', 'iso-api']);
      expect(state.accounts?.find(a => a.id === 'iso-api')).toMatchObject({ group: 'api', delegateDefault: true });
      expect(state.accounts?.find(a => a.id === 'iso-sub')).toMatchObject({ group: 'claude', delegateDefault: true });
      expect(state.defaultAccounts).toEqual({ claude: 'iso-sub', api: 'iso-api' });
      expect(state.routeStatus?.default).toEqual({ ok: true });
      expect(state.routeStatus?.['agent:explore']).toEqual({ ok: true });
    });

    it('虚拟机不可用、本机未安装 Claude CLI：仍隐藏 Claude 候选且路线显示「未安装 Claude CLI」', async () => {
      expect((await createManagerForMode(false, true)).subagentState().accounts?.map(a => a.id)).toEqual(['local-sub']);

      const manager = await createManagerForMode(false, false);
      const state = manager.subagentState();
      expect(state.accounts).toEqual([]);
      expect(state.defaultAccounts).toEqual({});
      expect(state.routeStatus?.default).toEqual({ ok: false, reason: '未安装 Claude CLI' });
      expect(state.routeStatus?.['agent:explore']).toEqual({ ok: false, reason: '未安装 Claude CLI' });
    });
  });
});

it('筛选可用的虚拟机 Agy 账号，本机没装 agy 也可用；其他类型不受影响', () => {
  const list = [{ id: 'iso', backend: 'agy' }, { id: 'host', backend: 'agy' }, { id: 'c', backend: 'codebuddy' }] as never[];
  const ids = (missing: boolean) => filterRunnableAccounts(list, (type, id) => type !== 'agy' || !missing || id === 'iso')
    .map(a => (a as { id: string }).id);
  expect(ids(true)).toEqual(['iso', 'c']);
  expect(ids(false)).toEqual(['iso', 'host', 'c']);

});

it('筛选虚拟机 Kiro 账号，能否使用只看虚拟机里是否已登录', () => {
  const list = [{ id: 'iso', backend: 'kirocli' }, { id: 'host', backend: 'kirocli' }, { id: 'c', backend: 'codebuddy' }] as never[];
  const ids = (missing: boolean) => filterRunnableAccounts(list, (type, id) => type !== 'kirocli' || !missing || id === 'iso')
    .map(a => (a as { id: string }).id);
  expect(ids(true)).toEqual(['iso', 'c']);
  expect(ids(false)).toEqual(['iso', 'host', 'c']);


  const runtime = (loggedIn: boolean): KiroRuntime => ({ proxy: 'stopped', credential: 'unknown', kirocliInstalled: false, vm: { loggedIn } });
  expect(kiroProjection(runtime(true), true)).toMatchObject({ eligible: true, fields: { vm: true, kirocli: true } });
  expect(kiroProjection(runtime(true), false).eligible).toBe(false);
  expect(kiroProjection(runtime(false), true)).toMatchObject({ eligible: false, fields: { kirocli: false, kirocliReason: '还没有登录' } });
});
