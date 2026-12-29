// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { MAIN_ENGINE_IDS, type AccountRow, type AccountSnapshot } from '@cosyee/shared';
import { accountAvail, recommendAccount } from '../ui/header/accountAvail';
import { engineModels, selectedAccount, useEngineAccountLists, type EngineAccountLists } from './useEngineData';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
afterEach(() => { act(() => root?.unmount()); root = null; });

const common = (id: string) => ({
  id, label: '', plan: null, active: false, isDefault: false, disabled: false, delegateDefault: false,
  place: 'host' as const, unifiedQuota: { family: 'claude' as const, windows: [], sampledAt: null, unavailableReason: 'no_data' as const },
  showInQuota: true, maxRuns: 12, displayGroupId: null,
  login: { status: 'loggedIn' as const, checkedAt: null, expiresAt: null, lastLoginAt: null },
});
const none = { status: 'unavailable', checkedAt: null, fetchedAt: null } as const;
const kiro = (id: string, extra: object, row: object = {}): AccountRow => ({
  ...common(id), family: 'claude', name: id, subscribedAt: null, quota: none,
  kiro: { method: 'google', proxy: 'stopped', credential: 'unknown', ...extra }, ...row,
} as AccountRow);

function lists(rows: AccountRow[]): EngineAccountLists {
  const state = { installed: true, duplicates: 0 };
  const snapshot: AccountSnapshot = {
    revision: 1, rows, removed: [], apiGroups: {}, displayGroups: [], delegateDefaults: {},
    families: {
      claude: state, agy: state, codex: state, dsh: state, pi: state,
      codebuddy: { ...state, localImport: { available: false, nickname: null, added: false } },
    },
  };
  let out!: EngineAccountLists;
  function Probe() { out = useEngineAccountLists(snapshot); return null; }
  root = createRoot(document.createElement('div'));
  act(() => root!.render(<Probe />));
  return out;
}

describe('useEngineAccountLists', () => {
  it.each(['failed', 'expired'] as const)('%s 旧值不参与换号和推荐，关联账号也不例外', status => {
    const at = Date.now();
    const window = { key: 'cb:m', kind: 'scoped' as const, label: 'm', usedPercent: 42, sampledAt: at, resetsAt: null,
      severity: 'normal' as const, rejected: false, unavailableReason: null };
    const stale = { status, checkedAt: at, fetchedAt: at };
    const out = lists([
      { ...common('a'), family: 'agy', quota: stale, unifiedQuota: { family: 'agy', windows: [window], sampledAt: at, unavailableReason: null } },
      { ...common('x'), family: 'codex', authMode: 'chatgpt', quota: stale, unifiedQuota: { family: 'codex', windows: [window], sampledAt: at, unavailableReason: null } },
      { ...common('b'), family: 'codebuddy', nickname: null, source: null, quota: stale,
        credits: stale, unifiedQuota: { family: 'codebuddy', sampledAt: at, unavailableReason: null,
          windows: [window, { ...window, kind: 'credit', key: 'cr:total' }] } },
      { ...common('c'), family: 'claude', name: 'c', subscribedAt: null, quota: none, codebuddy: { accountId: 'b', loggedIn: true } },
    ]);
    for (const quota of [out.agy?.quotas?.a, out.codex?.quotas?.x, out.codebuddy?.quotas?.b, out.claude?.quotas?.c]) {
      expect(accountAvail({ quota }).state).toBe('unknown');
      expect(recommendAccount([{ id: 'other', quota }], null)).toBeNull();
    }
  });

  it('积分不用完整窗口时间，按自身采集时间到期', () => {
    const at = Date.now();
    const out = lists([{ ...common('b'), family: 'codebuddy', nickname: null, source: null, quota: none,
      credits: { status: 'ok', checkedAt: at, fetchedAt: at },
      unifiedQuota: { family: 'codebuddy', sampledAt: at, unavailableReason: null, windows: [
        { kind: 'credit', key: 'cr:total', label: '总计', usedPercent: 20, sampledAt: at, resetsAt: null,
          rejected: false, severity: 'normal', unavailableReason: null },
      ] } }]);
    expect(out.codebuddy?.quotas?.b).toMatchObject([{ key: 'cr:total', adviceUntil: at + 900_000 }]);
  });

  it('普通窗口刚采集不能延长积分的换号期限', () => {
    const at = Date.now();
    const out = lists([{ ...common('b'), family: 'codebuddy', nickname: null, source: null,
      quota: { status: 'ok', checkedAt: at, fetchedAt: at, fullAt: at },
      credits: { status: 'ok', checkedAt: at - 100, fetchedAt: at - 100 },
      unifiedQuota: { family: 'codebuddy', sampledAt: at, unavailableReason: null, windows: [
        { kind: 'credit', key: 'cr:total', label: '总计', usedPercent: 20, sampledAt: at - 100, resetsAt: null,
          rejected: false, severity: 'normal', unavailableReason: null },
      ] } }]);
    const candidates = [{ id: 'b', quota: out.codebuddy?.quotas?.b }];
    expect(recommendAccount(candidates, null, at + 899_899)).toBe('b');
    expect(recommendAccount(candidates, null, at + 899_900)).toBeNull();
  });

  it('原址失效立即取消推荐，CodeBuddy 局部模型不能绕过积分失效', () => {
    const at = Date.now();
    const ok = { status: 'ok' as const, checkedAt: at, fetchedAt: at, fullAt: at };
    const lost = { ...ok, bindingLost: true as const };
    const w = { key: 'cb:m', kind: 'scoped' as const, label: 'm', usedPercent: 12, sampledAt: at, resetsAt: null,
      severity: 'normal' as const, rejected: false, unavailableReason: null };
    const out = lists([
      { ...common('a'), family: 'claude', name: 'a', subscribedAt: null, quota: lost,
        unifiedQuota: { family: 'claude', windows: [w], sampledAt: at, unavailableReason: null } },
      { ...common('b'), family: 'codebuddy', nickname: null, source: null, quota: ok, credits: lost,
        unifiedQuota: { family: 'codebuddy', sampledAt: at, unavailableReason: null, windows: [w, { ...w, kind: 'credit', key: 'cr:total' }] } },
    ]);
    for (const quota of [out.claude?.quotas?.a, out.codebuddy?.quotas?.b]) {
      expect(recommendAccount([{ id: 'other', quota }], null)).toBeNull();
    }
  });

  it('完整失败后局部成功不恢复推荐，重新完整成功后只在有效期内推荐', () => {
    const at = Date.now();
    const window = { key: 'weekly', kind: 'weekly' as const, label: '本周', usedPercent: 42, sampledAt: at, resetsAt: null,
      severity: 'normal' as const, rejected: false, unavailableReason: null };
    const out = lists(['failed', 'recovered', 'partial'].map(id => ({
      ...common(id), family: 'claude', name: id, subscribedAt: null,
      quota: { status: 'ok', checkedAt: at, fetchedAt: at, fullAt: id === 'partial' ? null : id === 'failed' ? at - 2 : at,
        ...(id === 'failed' && { fullFailureAt: at - 1 }) },
      unifiedQuota: { family: 'claude', windows: [window], sampledAt: at, unavailableReason: null },
    })));
    const pick = (id: string, now: number) => recommendAccount([{ id, quota: out.claude?.quotas?.[id] }], null, now);
    expect.soft(pick('failed', at)).toBeNull();
    expect.soft(pick('partial', at)).toBeNull();
    expect(out.claude?.quotas?.partial).toBeNull();
    expect(pick('recovered', at)).toBe('recovered');
    expect(pick('recovered', at + 900_000)).toBeNull();
  });

  it('一个窗口到点只排除该窗口，其余窗口照常参与换号', () => {
    const at = Date.now();
    const live = { key: 'weekly', kind: 'weekly' as const, label: '本周', usedPercent: 95, sampledAt: at, resetsAt: at + 60_000,
      severity: 'critical' as const, rejected: false, unavailableReason: null };
    const due = { ...live, key: 'session', kind: 'session' as const, label: '5h', usedPercent: 100, resetsAt: at - 1, unavailableReason: 'expired' as const };
    const quota = { status: 'resetPending' as const, checkedAt: at, fetchedAt: at, fullAt: at };
    const out = lists([
      { ...common('x'), family: 'codex', authMode: 'chatgpt', quota: quota,
        unifiedQuota: { family: 'codex', windows: [due, live], sampledAt: at, unavailableReason: null } },
      { ...common('c'), family: 'claude', name: 'c', subscribedAt: null, quota: quota,
        unifiedQuota: { family: 'claude', windows: [due, live], sampledAt: at, unavailableReason: null } },
    ]);
    for (const q of [out.codex?.quotas?.x, out.claude?.quotas?.c]) {
      expect(accountAvail({ quota: q }, at)).toMatchObject({ state: 'low', remain: 5, windows: [{ key: 'weekly' }] });
    }
  });

  it('七种主代理都有各自的列表', () => {
    expect(Object.keys(lists([])).sort()).toEqual([...MAIN_ENGINE_IDS].sort());
  });

  it('CodeBuddy 名称取昵称；DeepSeek Harness 没有按窗口的额度', () => {
    const out = lists([
      { ...common('c'), family: 'codebuddy', nickname: '小码', source: null, active: true, quota: none, credits: none },
      { ...common('d'), family: 'dsh', origin: null, email: 'd@x', authMode: 'apiKey', quota: none },
    ]);
    expect(out.codebuddy?.list).toMatchObject([{ id: 'c', name: '小码', active: true, loggedIn: true }]);
    expect(out.dsh?.list).toMatchObject([{ id: 'd', name: 'd@x' }]);
    expect(out.dsh?.quotas).toEqual({ d: null });
  });

  it('虚拟机里登录的 Kiro 账号只进 Kiro 列表，不给 Claude 会话用', () => {
    const out = lists([
      kiro('local', { kirocli: true }),
      kiro('vm', { kirocli: true, vm: true }),
    ]);
    expect(out.claude?.list.map((a) => a.id)).toEqual(['local']);
    expect(out.kirocli?.list.map((a) => a.id)).toEqual(['local', 'vm']);
  });

  it('没指定 Kiro 账号时用第一个确认可用的；没有确认可用的才用状态未知的，但不能发送', () => {
    const off = kiro('off', { kirocli: true }, { disabled: true });
    const out = kiro('out', { kirocli: false, kirocliReason: '还没有登录' });
    const maybe = kiro('maybe', {});
    const ok = kiro('ok', { kirocli: true });
    expect(selectedAccount(lists([off, out, maybe, ok]).kirocli!)?.id).toBe('ok');
    act(() => root?.unmount());
    const unknown = lists([off, out, maybe]).kirocli!;
    expect(unknown.list.find((a) => a.active)?.id).toBe('maybe');
    expect(selectedAccount(unknown)).toBeUndefined();
    expect(selectedAccount(unknown, 'out')).toBeUndefined();
  });
});

describe('engineModels', () => {
  it.each(['codebuddy', 'dsh'] as const)('%s 保留真实档位和默认模型，没给档位就是没有强度', (engine) => {
    const models = [{ id: 'a', name: 'A' }, { id: 'b', name: 'B', efforts: ['high', 'low'], isDefault: true }];
    expect(engineModels({ models }, engine)).toEqual([
      { value: 'a', displayName: 'A', efforts: [] },
      { value: 'b', displayName: 'B', efforts: ['low', 'high'], isDefault: true },
    ]);
  });

  it('Pi 不提供服务端校验会拒绝的动态档位和默认值', () => {
    const models = [{ id: 'a', name: 'A', efforts: ['high', 'bad value', 'off'], defaultEffort: 'bad value' }];
    expect(engineModels({ models }, 'pi')).toEqual([{
      value: 'a', displayName: 'A', efforts: ['high', 'bad value', 'none'], unsupportedEfforts: ['bad value'],
    }]);
  });

  it('Kiro 即使目录误报也没有可选档位', () => {
    expect(engineModels({ models: [{ id: 'a', name: 'A', efforts: ['high'], isDefault: true }] }, 'kirocli'))
      .toEqual([{ value: 'a', displayName: 'A', efforts: [], isDefault: true }]);
  });

  it('Codex 没给档位表示能力未知', () => {
    expect(engineModels({ models: [{ id: 'a', name: 'A' }] }, 'codex')).toEqual([{ value: 'a', displayName: 'A' }]);
  });
});
