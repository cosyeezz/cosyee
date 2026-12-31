import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { familyForBackend, hasImplicitHostDefault, type AccountFamilyStates, type AccountKey } from '../../../shared/src/protocol.js';
import { makeSubagentAccountPatch } from '../../../shared/src/subagentAccountPatch.js';
import { AccountDatabase, type AccountCommit, type AccountRecord, type AccountSnapshot } from './database.js';
import * as subagents from './subagent-accounts.js';
import { mergeObservation, OBSERVATION_TTL_MS } from './account-observation.js';
import { AccountSnapshotIndex } from './account-snapshot.js';

const secret = 'PRIVATE_MARKER';
const extra = { error: secret, raw: secret, keyHint: secret, url: 'https://example.test/?code=' + secret };
function account(family: AccountKey['family'], id: string, position = 1, patch: Partial<AccountRecord> = {}): AccountRecord {
  return {
    family, id, place: 'host', position, createdAt: position, generation: 1, label: '', dir: secret,
    removedAt: null, disabled: false, shown: true,
    observation: mergeObservation(family, undefined, { at: 10, login: { status: 'loggedIn' } }),
    ...patch,
  };
}
function state(accounts: AccountRecord[], revision = 1): AccountSnapshot {
  return {
    revision, accounts, active: { claude: null, codex: null, agy: null, dsh: null, pi: null, codebuddy: null },
    delegateDefaults: {}, displayGroups: [], groups: {},
  };
}
function event(s: AccountSnapshot, patch: Partial<AccountCommit> = {}): AccountCommit {
  return {
    revision: s.revision, keys: s.accounts.map(({ family, id }) => ({ family, id })),
    active: [], delegates: [], tags: [], displayGroups: [], panelInitialized: false, ...patch,
  };
}

it.each(['pending', 'invalid', 'vm', 'host'] as const)('目录受阻 %s 时不调用 Kiro 运行态探测', directoryPlace => {
  const row = account('claude', 'blocked', 1, { api: { kind: 'kiro' }, directoryPlace,
    place: directoryPlace === 'host' ? 'vm' : 'host' });
  const kiroRuntime = vi.fn((): subagents.KiroRuntime => ({ proxy: 'ready', credential: 'unknown', kirocliInstalled: true }));
  const index = new AccountSnapshotIndex(state([row]), { kiroRuntime });
  index.projectionChanges([], 'all');
  expect(kiroRuntime).not.toHaveBeenCalled();
  expect(index.snapshot().rows.some(a => a.id === row.id)).toBe(true);
});

describe('账号来源合同', () => {
  // 引擎、存储族、隐式目录、展示本机默认、额度、积分、探测、未知登录委派、本机未知自动选中、虚拟机未知自动选中。
  const matrix = [
    ['claude', 'claude', true, true, 'failed', false, true, false, false, false],
    ['agy', 'agy', false, false, 'failed', false, true, true, true, true],
    ['codex', 'codex', false, true, 'failed', false, true, true, false, true],
    ['pi', 'pi', false, false, 'unavailable', false, false, false, true, true],
    ['codebuddy', 'codebuddy', false, false, 'failed', true, false, true, true, true],
    ['dsh', 'dsh', false, false, 'failed', false, false, true, true, true],
    ['kirocli', 'claude', false, false, 'failed', false, true, false, false, false],
  ] as const;
  for (const [engine, family, implicit, local, quota, credits, probe, delegate, host, vm] of matrix) {
    it(engine, () => {
      expect(familyForBackend(engine)).toBe(family);
      expect(hasImplicitHostDefault(engine)).toBe(implicit);
      const observation = mergeObservation(family, undefined, { at: 5, quotaFailed: true, creditsFailed: true,
        resetProbe: { enabled: true, window: '5h', state: 'idle' } });
      expect(observation.quota.status).toBe(quota);
      expect(observation.credits?.status).toBe(credits ? 'failed' : undefined);
      expect(!!observation.resetProbe).toBe(probe);
      const api = engine === 'kirocli' ? { kind: 'kiro' as const } : undefined;
      const localRow = new AccountSnapshotIndex(state([account(family, 'default')])).snapshot().rows[0];
      expect(!!localRow && !api).toBe(local);
      for (const place of ['host', 'vm'] as const) {
        const index = new AccountSnapshotIndex(state([account(family, 'acct', 1, { place, observation, api })]));
        expect(index.snapshot().rows[0].login.status).toBe('unknown');
        expect(index.activeId(family)).toBe((place === 'host' ? host : vm) ? 'acct' : null);
        expect(index.subagentAccounts(true).length).toBe(delegate ? 1 : 0);
      }
      const logged = new AccountSnapshotIndex(state([account(family, 'acct', 1, { api })]));
      expect(logged.subagentAccounts(true).map(a => a.group)).toEqual([api ? 'kiro' : family]);
      const competing = new AccountSnapshotIndex(state([account(family, 'first', 1, { observation, api }), account(family, 'second', 2)]));
      expect(competing.activeId(family)).toBe(host && engine !== 'pi' ? 'first' : 'second');
    });
  }
});

describe('AccountSnapshotIndex', () => {
  it('Claude 族墓碑的快照及增量保留清理需要的对外类型', () => {
    const records = (['api', 'kiro', 'codebuddy'] as const).map((kind, i) =>
      account('claude', kind, i + 1, { api: { kind }, removedAt: 10 }));
    const index = new AccountSnapshotIndex(state([]));
    const changed = state(records, 2);
    const delta = index.apply(event(changed), changed);
    const expected = records.map(({ id }) => ({ family: 'claude', id, kind: id === 'kiro' ? 'kiro' : 'api', label: '', removedAt: 10 }));
    expect(delta.removedUpserts).toEqual(expect.arrayContaining(expected));
    expect(new AccountSnapshotIndex(changed).snapshot().removed).toEqual(expect.arrayContaining(expected));
  });

  it('Pi 同身份按位置展示，本机未装时未知登录的虚拟机账号也可作默认', () => {
    const rows = [account('pi', 'local', 1, { place: 'host', identityHash: 'same' }),
      account('pi', 'guest', 2, { place: 'vm', identityHash: 'same', observation: undefined })];
    const initial = state(rows);
    initial.active.pi = 'local';
    const index = new AccountSnapshotIndex(initial, { families: () => ({ pi: { installed: false, duplicates: 0 } }) });
    expect(index.snapshot().rows.map(a => a.id).sort()).toEqual(['guest', 'local']);
    expect(index.activeId('pi')).toBe('guest');
  });

  it('六种 API 登录的同密钥账号在同一位置也各占一行', () => {
    for (const [family, fields] of [
      ['claude', { api: { kind: 'api' } }],
      ['claude', { api: { kind: 'kiro', kiroMethod: 'apiKey', kiroEmail: 'same@example.test' } }],
      ['pi', { authType: 'custom' }], ['pi', { authType: 'apiKey' }], ['codex', {}], ['dsh', {}],
    ] as const) {
      const rows = ['first', 'second'].map((id, i) => account(family, id, i + 1, { ...fields, place: 'host', identityHash: 'same' }));
      if (family === 'codex' || family === 'dsh') for (const row of rows) row.observation!.authMode = 'apiKey';
      expect(new AccountSnapshotIndex(state(rows)).snapshot().rows.map(row => row.id).sort()).toEqual(['first', 'second']);
    }
  });

  it('Kiro 同一登录仅大小写不同时合并为一行', () => {
    const rows = ['K@Example.test', 'k@example.test'].map((kiroEmail, i) => account('claude', 'k' + i, i + 1, { api: { kind: 'kiro', kiroEmail } }));
    expect(new AccountSnapshotIndex(state(rows)).snapshot().rows.map(a => a.id)).toEqual(['k0']);
  });

  it('DeepSeek 同身份按位置计数，未安装时跳过本机，虚拟机未知登录也能成为默认', () => {
    const rows = (['host', 'vm', 'vm'] as const).map((place, i) => account('dsh', 'row' + i, i + 1, { place, identityHash: 'same' }));
    rows[1].observation = undefined;
    const initial = state(rows);
    initial.active.dsh = 'row0';
    const index = new AccountSnapshotIndex(initial, { families: () => ({ dsh: { installed: false, duplicates: 0 } }) });
    expect(index.activeId('dsh')).toBe('row1');
    expect(index.snapshot().families.dsh.duplicates).toBe(1);
  });

  it('CodeBuddy 按位置去重，本机没装时保留未观测的虚拟机候选，桥接不采用客体登录', () => {
    const host = account('codebuddy', 'host', 1, { place: 'host', identityHash: 'same' });
    const guest = account('codebuddy', 'guest', 2, { place: 'vm', identityHash: 'same', observation: undefined });
    const main = account('claude', 'main', 3, { api: { kind: 'codebuddy', codebuddyAccountId: 'guest' } });
    const initial = state([host, guest, main]);
    initial.active.codebuddy = 'host';
    const index = new AccountSnapshotIndex(initial, { families: () => ({ codebuddy: { installed: false } } as Partial<AccountFamilyStates>) });
    expect(index.snapshot().rows.map(a => a.id).sort()).toEqual(['guest', 'host', 'main']);
    expect(index.activeId('codebuddy')).toBe('guest');
    guest.observation = mergeObservation('codebuddy', undefined, { at: 10, login: { status: 'loggedIn' } });
    expect(new AccountSnapshotIndex(initial).snapshot().rows.find(a => a.id === 'main')?.login.status).not.toBe('loggedIn');
  });

  it('Codex 两处同身份各占一行；本机没装命令行时默认落到虚拟机账号，装好后换回', () => {
    const records = ['host', 'vm'].map((place, i) => account('codex', place, i + 1, { place: place as 'host' | 'vm', identityHash: 'same' }));
    records.push(account('codex', 'again', 3, { place: 'vm', identityHash: 'same' }));
    const families = { codex: { installed: false, duplicates: 0 } } as Partial<AccountFamilyStates>;
    const initial = state(records);
    initial.active.codex = 'host';
    const index = new AccountSnapshotIndex(initial, { families: () => families });
    expect(index.snapshot().rows.map(a => a.id).sort()).toEqual(['host', 'vm']);
    expect(index.snapshot().families.codex.duplicates).toBe(1);
    expect(index.activeId('codex')).toBe('vm');
    expect(index.accountUsage({ family: 'codex', id: 'host' })).toMatchObject({ isDefault: false, delegateDefault: [] });
    families.codex!.installed = true;
    const next = { ...initial, revision: 2 };
    index.apply(event(next, { keys: [], projectionFamilies: ['codex'] }), next);
    expect(index.activeId('codex')).toBe('host');
    // 没有指定当前账号时，按候选次序选出的默认账号同样要跟着变。
    families.codex!.installed = false;
    const unset = { ...initial, active: { ...initial.active, codex: null } };
    const auto = new AccountSnapshotIndex(unset, { families: () => families });
    expect(auto.activeId('codex')).toBe('vm');
    families.codex!.installed = true;
    const later = { ...unset, revision: 2 };
    auto.apply(event(later, { keys: [], projectionFamilies: ['codex'] }), later);
    expect(auto.activeId('codex')).toBe('host');
    // 虚拟机账号还没读到登录状态时照样可以做默认；明确未登录的不行。
    families.codex!.installed = false;
    const pick = (observation: AccountRecord['observation']) => {
      const rows = records.slice(0, 2).map(a => a.place === 'vm' ? { ...a, observation } : a);
      return new AccountSnapshotIndex({ ...state(rows), active: unset.active }, { families: () => families }).activeId('codex');
    };
    expect(pick(undefined)).toBe('vm');
    expect(pick(mergeObservation('codex', undefined, { at: 10 }))).toBe('vm');
    expect(pick(mergeObservation('codex', undefined, { at: 10, login: { status: 'loggedOut' } }))).not.toBe('vm');
    // 没有虚拟机账号时，没装也维持原有选择。
    families.codex!.installed = false;
    expect(new AccountSnapshotIndex(state(records.slice(0, 1)), { families: () => families }).activeId('codex')).toBe('host');
  });

  it('同一快照七类账号：两处同列，留空不做默认、换号或子代理候选', () => {
    const families = ['claude', 'agy', 'codex', 'pi', 'codebuddy', 'dsh'] as const;
    const records = families.flatMap(family => [
      account(family, `${family}-unset`, 1, { place: undefined }),
      account(family, `${family}-host`, 2),
      account(family, `${family}-next`, 3, { place: family === 'claude' || family === 'agy' ? 'vm' : 'host' }),
    ]);
    for (const [i, place] of ([undefined, 'host', 'vm'] as const).entries()) {
      records.push(account('claude', `kiro-${place ?? 'unset'}`, 4 + i, { place, api: { kind: 'kiro' } }));
    }
    const initial = state(records);
    for (const family of families) initial.active[family] = `${family}-unset`;
    initial.delegateDefaults.kirocli = 'kiro-unset';
    const index = new AccountSnapshotIndex(initial, {
      kiroRuntime: () => ({ proxy: 'ready', credential: 'unknown', legacy: false, kirocliInstalled: true }),
    });
    const rows = index.snapshot().rows;
    const options = index.subagentAccounts(true);
    expect(rows.filter(r => r.place === null)).toHaveLength(7);
    expect(rows.filter(r => r.place === 'vm')).toHaveLength(3);
    expect(options.some(o => o.id.endsWith('-unset'))).toBe(false);
    for (const family of families) {
      const id = `${family}-host`;
      expect(rows.find(r => r.family === family && r.active)?.id).toBe(id);
      expect(index.accountUsage({ family, id })).toMatchObject({ isDefault: true, nextDefault: `${family}-next` });
      expect(options.filter(o => o.backend === family).map(o => o.id)).toEqual(expect.arrayContaining([id, `${family}-next`]));
    }
    expect(index.accountUsage({ family: 'claude', id: 'kiro-host' })?.delegateDefault).toContain('kirocli');
    expect(options.filter(o => o.backend === 'kirocli').map(o => o.id)).toEqual(['kiro-host', 'kiro-vm']);
  });

  it('直接输入的对象、非法枚举及回显的认证信息不能进入快照、增量或重建结果', () => {
    const raw = 'opaque-raw-123';
    const auth = 'opaque-auth-456';
    const bad = { nested: { token: secret } };
    const codex = account('codex', 'bad');
    Object.assign(codex.observation!, {
      email: bad, plan: bad, planType: bad, authMode: bad, nickname: bad, name: bad,
      login: { status: 'loggedIn', checkedAt: 10, expiresAt: bad, lastLoginAt: 8 },
      quota: { status: bad, fetchedAt: bad, checkedAt: bad, value: null },
      lastTest: { ok: true, ms: 8, at: 10, model: 'valid', raw: bad },
    });
    const api = account('claude', 'api');
    Object.assign(api, { api: {
      kind: 'api', authType: auth, raw, origin: 'https://user:pass@example.test:8443/path',
      models: {
        fallback: auth, alias: { opus: { id: 'valid', label: bad, m1: true }, sonnet: { id: bad } },
        extra: [{ id: 'm', label: raw, raw: auth }, { id: 'keep', label: '保留', m1: false }],
      },
    } });
    const changed = state([api, codex], 2);
    const index = new AccountSnapshotIndex(state([]));
    const delta = index.apply(event(changed), changed);
    const snapshot = index.snapshot();
    const rebuilt = new AccountSnapshotIndex(changed).snapshot();
    for (const dto of [snapshot, rebuilt, delta, index.view(api), index.view(codex)]) {
      for (const marker of [secret, raw, auth, 'user:pass']) expect(JSON.stringify(dto)).not.toContain(marker);
    }
    expect(rebuilt).toEqual(snapshot);
    expect(delta.upserts).toEqual(snapshot.rows);
    expect(index.view(codex)).toMatchObject({
      email: null, plan: null, planType: null, authMode: null, lastTest: { model: 'valid' },
      login: { status: 'loggedIn', checkedAt: 10, lastLoginAt: 8, expiresAt: null },
    });
    expect(index.view(api)).toMatchObject({ api: {
      authType: 'apiKey', origin: 'https://example.test:8443',
      models: { alias: { opus: { id: 'valid', m1: true } }, extra: [{ id: 'm' }, { id: 'keep', label: '保留', m1: false }] },
    } });
  });

  it('运行时仅提供部分族时补齐默认值，逐字段校验回调值', () => {
    const bad = { token: secret };
    const row = account('codex', 'safe');
    let families = { codex: { installed: true, duplicates: 0 } } as Partial<AccountFamilyStates>;
    const index = new AccountSnapshotIndex(state([row]), {
      families: () => families, running: () => bad as unknown as number,
    });
    const snapshot = index.snapshot();
    expect(snapshot.families.claude).toEqual({ installed: false, duplicates: 0 });
    expect(snapshot.families.codebuddy.localImport).toEqual({ available: false, nickname: null, added: false });
    expect(snapshot.rows[0]).not.toHaveProperty('running');
    families = {
      claude: { installed: bad, subagent: { claude: bad } },
      codebuddy: { localImport: { available: true, nickname: bad, added: bad } },
      codex: { installed: true, login: bad },
    } as unknown as AccountFamilyStates;
    const next = state([], 2);
    const delta = index.apply(event(next), next);
    expect(delta.families).not.toHaveProperty('codex');
    expect(index.snapshot().families.codex).not.toHaveProperty('login');
    expect(delta.families?.codebuddy?.localImport).toEqual({ available: true, nickname: null, added: false });
    expect(JSON.stringify([snapshot, index.snapshot(), delta, index.view(row)])).not.toContain(secret);
  });

  it('组映射、展示组、委派指针和墓碑都只保留合法字段', () => {
    const bad = { token: secret };
    const a = account('claude', 'api', 1, { api: { kind: 'api', tag: 'team', authType: 'authToken' } });
    const k = account('claude', 'kiro', 2);
    Object.assign(k, { api: { kind: 'kiro', kiroEmail: bad, kiroMethod: bad, tag: bad, modelsCustom: bad } });
    Object.assign(a, { maxRuns: bad, displayGroup: bad, shown: bad, disabled: bad, label: bad });
    const removed = account('pi', 'removed', 3, { removedAt: 40 });
    Object.assign(removed, { label: bad });
    const changed = state([a, k, removed], 2);
    const group = { family: 'claude', id: 'group', name: 'before', position: 0 } as const;
    changed.displayGroups.push(Object.assign({ ...group }, { name: bad }));
    Object.assign(changed.delegateDefaults, { api: bad, kiro: 'kiro' });
    const models = {
      fallback: bad, alias: { haiku: { id: 'vendor/model:1', label: '正常', m1: bad } },
      extra: [null, bad, { id: 'gpt-5', label: bad }, { id: 'sk-abcdefg' }, { id: 'ok', label: 'Bearer abc' }],
    };
    Object.assign(changed.groups, { team: { models }, other: { models: { extra: bad, fallback: 'fallback' } } });
    const index = new AccountSnapshotIndex(state([]));
    const delta = index.apply(event(changed, { displayGroups: [group], tags: ['team', 'other'] }), changed);
    expect(delta.apiGroups).toEqual({
      team: { models: { alias: { haiku: { id: 'vendor/model:1', label: '正常' } }, extra: [{ id: 'gpt-5' }, { id: 'ok' }] } },
      other: { models: { fallback: 'fallback' } },
    });
    expect(delta.delegateDefaults).toEqual({ kiro: 'kiro' });
    expect(delta.removedUpserts).toEqual([{ family: 'pi', kind: 'pi', id: 'removed', label: '', removedAt: 40 }]);
    expect(index.view(a)).toMatchObject({ displayGroupId: null, api: { authType: 'authToken', models: delta.apiGroups!.team!.models } });
    expect(index.snapshot()).toEqual(new AccountSnapshotIndex(changed).snapshot());
    expect(JSON.stringify([delta, index.snapshot()])).not.toContain(secret);
  });

  it('保留合法资料、登录时钟和两条额度通道各自的失败及采样时间', () => {
    const codex = account('codex', 'cx');
    const profile = { email: 'a@example.test', plan: 'Pro', planType: 'team', authMode: 'chatgpt' };
    Object.assign(codex.observation!, profile);
    const b = account('codebuddy', 'cb', 1, { source: 'importLocal' });
    b.observation = mergeObservation('codebuddy', b.observation, {
      at: 20, nickname: '小明', credits: { at: 16, groups: [], credits: 0 },
      quota: [{ model: 'm', at: 12, resetAt: null, percent: 0 }],
    });
    b.observation = mergeObservation('codebuddy', b.observation, { at: 30, creditsFailed: true });
    const index = new AccountSnapshotIndex(state([b, codex]), { now: () => 40 });
    expect(index.view(codex)).toMatchObject(profile);
    expect(index.view(b)).toMatchObject({
      source: 'importLocal', nickname: '小明', login: { checkedAt: 10 },
      credits: { status: 'failed', checkedAt: 30, fetchedAt: 16 },
      quota: { status: 'ok', checkedAt: 20, fetchedAt: 12 },
      unifiedQuota: { detail: { credits: { credits: 0 } }, windows: [{ usedPercent: 0 }] },
    });
    const changed = state([b, codex], 2);
    for (const row of [...index.snapshot().rows, ...index.apply(event(changed), changed).upserts]) {
      expect(row.quota).not.toHaveProperty('value');
      if ('credits' in row) expect(row.credits).not.toHaveProperty('value');
    }
  });

  it.each(['default', 'remote'])('Codex %s 切换为 API Key 后遮蔽旧额度，重算和重建不复活，恢复登录沿用原时间', id => {
    let now = 12;
    const cx = account('codex', id);
    const window = { usedPercent: 20, windowMins: 300, resetsAt: 20 };
    cx.observation = mergeObservation('codex', cx.observation, {
      at: 11, authMode: 'chatgpt', quota: { fetchedAt: 8, groups: [{ limitId: 'codex', primary: window, secondary: null }] },
    });
    const old = structuredClone(cx.observation.quota);
    expect(old).toMatchObject({ status: 'ok', checkedAt: 11, fetchedAt: 8 });
    const index = new AccountSnapshotIndex(state([cx]), { now: () => now });
    const { value: _value, ...status } = { ...old, bindingLost: true };
    expect(index.view(cx)?.quota).toEqual(status);
    cx.observation = mergeObservation('codex', cx.observation, { at: now, authMode: 'apiKey' });
    const changed = state([cx], 2);
    const delta = index.apply(event(changed), changed);
    const unavailable = { status: 'unavailable', checkedAt: null, fetchedAt: null };
    expect(delta.upserts[0]).toMatchObject({ authMode: 'apiKey', quota: unavailable });
    for (now of [12, 20, 8 + OBSERVATION_TTL_MS]) {
      expect(index.view(cx)?.quota).toEqual(unavailable);
      expect(index.snapshot().rows[0].quota).toEqual(unavailable);
      expect(new AccountSnapshotIndex(changed, { now: () => now }).view(cx)?.quota).toEqual(unavailable);
    }
    expect(JSON.stringify([delta, index.snapshot()])).not.toContain(secret);
    expect(cx.observation.quota).toEqual(old);
    cx.observation = mergeObservation('codex', cx.observation, { at: ++now, authMode: 'chatgpt', login: { status: 'loggedIn' } });
    const restored = state([cx], 3);
    const expired = { ...status, status: 'expired' };
    expect(index.apply(event(restored), restored).upserts[0].quota).toEqual(expired);
    expect(index.view(cx)?.quota).toEqual(expired);
    expect(cx.observation.quota).toEqual(old);
  });

  it('Codex 非本机未标认证模式仍为 unknown；仅确认退出遮蔽，重新登录不改采样时钟', () => {
    const cx = account('codex', 'remote', 1, { observation: undefined });
    const index = new AccountSnapshotIndex(state([cx]), { now: () => 30 });
    expect(index.view(cx)).toMatchObject({ authMode: null, login: { status: 'unknown' }, quota: { status: 'unknown' } });
    cx.observation = mergeObservation('codex', undefined, {
      at: 10, quota: { fetchedAt: 8, groups: [{ limitId: 'codex', primary: { usedPercent: 25, windowMins: 300, resetsAt: null }, secondary: null }] },
    });
    const old = structuredClone(cx.observation.quota);
    expect(old).toMatchObject({ status: 'ok', checkedAt: 10, fetchedAt: 8 });
    const unknown = state([cx], 2);
    const { value: _value, ...status } = { ...old, bindingLost: true };
    expect(index.apply(event(unknown), unknown).upserts[0].quota).toEqual(status);
    cx.observation = mergeObservation('codex', cx.observation, { at: 20, login: { status: 'loggedOut' } });
    const out = state([cx], 3);
    const unavailable = { status: 'unavailable', checkedAt: null, fetchedAt: null };
    expect(index.apply(event(out), out).upserts[0].quota).toEqual(unavailable);
    expect(index.view(cx)?.quota).toEqual(unavailable);
    expect(index.snapshot().rows[0].quota).toEqual(unavailable);
    expect(cx.observation.quota).toEqual(old);
    cx.observation = mergeObservation('codex', cx.observation, { at: 30, login: { status: 'loggedIn' } });
    const back = state([cx], 4);
    expect(index.apply(event(back), back).upserts[0].quota).toEqual(status);
    expect(index.view(cx)?.quota).toEqual(status);
  });

  it('深层白名单、只传 origin，额度按读取时间过期，外部改写不污染索引', () => {
    let now = 11;
    const codex = account('codex', 'a', 1, { identityHash: secret, baseUrl: secret });
    const o = codex.observation!;
    o.login = { ...o.login, ...extra };
    const window = { usedPercent: 20, windowMins: 300, resetsAt: 20, ...extra };
    const value = { fetchedAt: 8, groups: [{ limitId: 'codex', primary: window, secondary: null, ...extra }], ...extra };
    o.quota = { status: 'ok', checkedAt: 10, fetchedAt: 8, fullAt: 7, value, ...extra };
    o.lastTest = { ok: false, at: 7, ms: 1, model: 'test', ...extra };
    o.resetProbe = { enabled: true, state: 'warn', window: 'weekly', lastTest: o.lastTest, ...extra };
    const api = account('claude', 'a', 1, {
      api: { kind: 'api', authType: 'authToken', origin: 'https://u:p@example.test:8443/' + secret, tag: 'team', ...extra },
    });
    const dsh = account('dsh', 'a');
    dsh.observation!.origin = 'https://example.test/' + secret;
    const pi = account('pi', 'a', 1, { provider: 'custom', authType: 'custom', baseUrl: secret });
    const s = state([codex, dsh, pi, api]);
    const target = { id: 'model', label: 'Model', m1: true, ...extra };
    s.groups.team = { models: { alias: { opus: target }, extra: [target], ...extra } };
    const plain = { installed: true, duplicates: 100, ...extra } as const;
    const families: AccountFamilyStates = {
      claude: { ...plain, subagent: { claude: 'a', ...extra } }, codex: plain, agy: plain, pi: plain, dsh: plain,
      codebuddy: { ...plain, localImport: { available: true, added: true, nickname: 'Nick', ...extra } },
    };
    const index = new AccountSnapshotIndex(s, { now: () => now, families: () => families });
    const first = index.snapshot();
    expect(JSON.stringify(first)).not.toContain(secret);
    expect(first.rows[0]).toMatchObject({ api: { origin: 'https://example.test:8443', authType: 'authToken', followsGroup: true } });
    expect(first.rows[1]).toMatchObject({ quota: { status: 'ok' }, resetProbe: { lastTest: { ok: false } } });
    expect(first.rows[2]).toMatchObject({ origin: 'https://example.test' });
    expect(first.rows[3]).toMatchObject({ providerName: 'custom', quota: { status: 'unavailable' } });
    first.rows[1].login.status = 'invalid';
    now = 20;
    expect(index.snapshot().rows[1]).toMatchObject({ login: { status: 'loggedIn' }, quota: { status: 'resetPending', fullAt: 7 } });
    expect(index.snapshot().rows[1].unifiedQuota.windows[0].unavailableReason).toBe('expired');
    now = 8 + OBSERVATION_TTL_MS;
    expect(index.snapshot().rows[1].quota).toMatchObject({ status: 'expired', fullAt: 7 });
    const changed = state([{ ...codex, label: 'changed' }], 2);
    const delta = index.apply(event(changed), changed);
    expect(delta.upserts[0].quota.status).toBe('expired');
    expect(JSON.stringify(delta)).not.toContain(secret);
  });

  it('按族处理同名 default，隐藏、未知或占位不入列，停用留在管理面板', () => {
    const local = account('claude', 'default', 0, { dir: null });
    const codex = account('codex', 'default', 0);
    const agy = account('agy', 'default', 0);
    const disabled = account('agy', 'x', 1, { disabled: true });
    const s = state([local, codex, agy, disabled, account('agy', 'y', 2), account('claude', 'y', 2)]);
    s.delegateDefaults.agy = 'x';
    const index = new AccountSnapshotIndex(s);
    const snap = index.snapshot();
    expect(snap.rows.filter(r => r.isDefault).map(r => r.family)).toEqual(['claude', 'codex']);
    expect(snap.rows[0]).toMatchObject({ disabled: true, delegateDefault: false, active: false });
    expect(snap.rows[1]).toMatchObject({ active: true, delegateDefault: true });
    const next = state([{ ...local, hiddenIdentity: secret }, { ...codex, observation: undefined }], 2);
    next.delegateDefaults = s.delegateDefaults;
    const delta = index.apply(event(next), next);
    expect(delta.removals).toEqual([{ family: 'claude', id: 'default' }, { family: 'codex', id: 'default' }]);
    expect(delta.upserts).toMatchObject([{ family: 'claude', id: 'y', active: true, delegateDefault: true }]);
    expect(delta.removedUpserts).toBeUndefined();
  });

  it('移除预览只查目标的实时任务，排除堆顶时取较优子节点，显式当前不一定是本机账号', () => {
    const local = account('codex', 'default', 0);
    const later = account('codex', 'late', 4);
    const earlier = account('codex', 'soon', 3);
    const disabled = account('codex', 'idle', 1, { disabled: true });
    const unknown = account('codex', 'none', 2, { observation: undefined });
    const running = vi.fn((_key: AccountKey) => 1);
    const index = new AccountSnapshotIndex(state([local, later, earlier, disabled, unknown]), { running });
    running.mockClear().mockReturnValue(4);
    expect(index.accountUsage(local)).toEqual({ running: 4, isDefault: true, nextDefault: 'soon', delegateDefault: ['codex'] });
    expect(running.mock.calls).toEqual([[{ family: 'codex', id: 'default' }]]);
    const next = state([], 2);
    next.active.codex = later.id;
    index.apply(event(next, { active: ['codex'] }), next);
    expect(index.accountUsage(later)).toEqual({ running: 4, isDefault: true, nextDefault: 'default', delegateDefault: [] });
    expect(index.accountUsage(local)).toEqual({ running: 4, isDefault: false, delegateDefault: ['codex'] });
    expect(index.accountUsage(disabled)).toEqual({ running: 4, isDefault: false, delegateDefault: [] });
  });

  it('按 position 穿插 Claude 三组，随后五族和核验过的 Kiro CLI；只发候选白名单', () => {
    const buddy = account('codebuddy', 'same');
    buddy.observation!.nickname = 'Nick';
    const dsh = account('dsh', 'same', 1, { baseUrl: secret });
    dsh.observation!.authMode = 'apiKey';
    dsh.observation!.origin = `https://user:pass@example.test:8443/${secret}?code=${secret}`;
    const agy = account('agy', 'same');
    agy.observation!.email = 'agy@example.test';
    const initial = state([
      account('pi', 'custom', 3, { provider: 'private', authType: 'custom', label: 'Custom' }),
      account('pi', 'key', 2, { provider: 'mock', authType: 'apiKey' }),
      account('pi', 'same', 1, { provider: 'mock', authType: 'oauth' }),
      dsh, buddy, account('codex', 'same', 1, { observation: undefined }), agy,
      account('claude', 'main', 4, { api: { kind: 'codebuddy', codebuddyAccountId: 'same' } }),
      account('claude', 'same', 3, { label: '备注' }),
      account('claude', 'k', 2, { api: { kind: 'kiro', kiroEmail: 'k@example.test' } }),
      account('claude', 'tag', 1, { api: { kind: 'api', tag: 'kiro' } }),
    ]);
    const index = new AccountSnapshotIndex(initial, {
      kiroRuntime: () => ({ proxy: 'ready', credential: 'unknown', legacy: false, kirocliInstalled: true }),
    });
    const expected = [
      { backend: 'claude', id: 'tag', label: 'tag', group: 'api' },
      { backend: 'claude', id: 'k', label: 'k@example.test', group: 'kiro' },
      { backend: 'claude', id: 'same', label: '备注', group: 'claude' },
      { backend: 'claude', id: 'main', label: 'CodeBuddy · Nick', group: 'api' },
      { backend: 'agy', id: 'same', label: 'agy@example.test', group: 'agy', subscription: true },
      { backend: 'codex', id: 'same', label: 'same', group: 'codex' },
      { backend: 'codebuddy', id: 'same', label: 'Nick', group: 'codebuddy', subscription: true },
      { backend: 'dsh', id: 'same', label: 'API Key · example.test:8443', group: 'dsh', subscription: false },
      { backend: 'pi', id: 'same', label: 'mock', group: 'pi', subscription: true },
      { backend: 'pi', id: 'key', label: 'mock', group: 'pi', subscription: false },
      { backend: 'pi', id: 'custom', label: 'Custom', group: 'pi', subscription: false },
      { backend: 'kirocli', id: 'k', label: 'k', group: 'kirocli' },
    ];
    expect(index.subagentAccounts(false)).toStrictEqual(expected.slice(0, -1));
    const result = index.subagentAccounts(true);
    expect(result).toStrictEqual(expected);
    for (const option of result) Object.assign(option, { label: secret, delegateDefault: true });
    result.pop();
    expect(index.subagentAccounts(true)).toStrictEqual(expected);
  });

  it('六族及额外 Kiro CLI 候选在 Manager 之前就能通过补丁校验，不改账号行的展示文本', () => {
    const dsh = account('dsh', 'dsh1', 1, { label: 'a/b' });
    dsh.observation!.authMode = 'apiKey';
    dsh.observation!.origin = 'https://example.test:8443';
    const buddy = account('codebuddy', 'buddy', 1, { label: 'a/b' });
    const index = new AccountSnapshotIndex(state([
      account('claude', 'kiro', 1, { api: { kind: 'kiro' }, label: 'a/b' }),
      account('claude', 'main', 2, { label: 'a/b', api: { kind: 'codebuddy', codebuddyAccountId: 'buddy' } }),
      account('agy', 'agy1', 1, { label: 'a/b' }),
      account('codex', 'codex1', 1, { label: 'a\\b' }), buddy, dsh,
      account('pi', 'pi01', 1, { provider: 'test', authType: 'custom', label: 'a/b' }),
      account('pi', 'pi02', 2, { provider: 'test', authType: 'custom', label: '模型: Qwen3.5-Plus' }),
    ]), { kiroRuntime: () => ({ proxy: 'ready', credential: 'ok', legacy: false, kirocliInstalled: true }) });
    const accounts = index.subagentAccounts(true);
    expect(accounts.map(o => [o.group, o.label])).toStrictEqual([
      ['kiro', '委派账号'], ['api', '委派账号'], ['agy', '委派账号'], ['codex', '委派账号'], ['codebuddy', '委派账号'],
      ['dsh', 'API Key · example.test:8443'], ['pi', '委派账号'], ['pi', '模型: Qwen3.5-Plus'], ['kirocli', '委派账号'],
    ]);
    const before = { accounts: [], routeFallbacks: {} };
    expect(makeSubagentAccountPatch(before, { ...before, accounts }, 1)?.upserts.map(item => item.account)).toStrictEqual(accounts);
    expect(index.view({ family: 'claude', id: 'kiro' })?.label).toBe('a/b');
    expect(index.view(dsh)?.label).toBe('a/b');
    expect(index.view(buddy)?.label).toBe('a/b');
  });

  it('额外 Kiro CLI 要求安装且当前代次已核验，未登录、已停用和旧版均不入列', () => {
    const k = account('claude', 'k', 1, { api: { kind: 'kiro' }, label: '备注' });
    const s = state([k, { ...k, id: 'off', disabled: true }, { ...k, id: 'out', observation: undefined }]);
    const cached = new Map<string, boolean>([['off:1', false], ['out:1', false]]);
    const kiroRuntime = vi.fn((id: string, generation: number): subagents.KiroRuntime => ({
      proxy: 'ready', credential: 'unknown', legacy: cached.get(`${id}:${generation}`), kirocliInstalled: true,
    }));
    const index = new AccountSnapshotIndex(s, { kiroRuntime });
    kiroRuntime.mockClear();
    const main = { backend: 'claude', id: 'k', group: 'kiro', label: '备注' };
    const cli = { backend: 'kirocli', id: 'k', group: 'kirocli', label: '备注' };
    expect(index.subagentAccounts(false)).toStrictEqual([main]);
    expect(index.subagentAccounts(true)).toStrictEqual([main]);
    expect(kiroRuntime).not.toHaveBeenCalled();
    const key = { family: 'claude', id: 'k' } as const;
    const refresh = (revision: number, generation: number) => {
      const target = { id: key.id, generation };
      expect(index.projectionChanges([], [target, target])).toStrictEqual([{ op: 'invalidateProjection', key, generation }]);
      const changed = state([], revision);
      return index.apply(event(changed, { projectionKeys: [key] }), changed);
    };
    cached.set('k:1', false);
    expect(index.subagentAccounts(true)).toStrictEqual([main]);
    expect(refresh(2, 1)).toStrictEqual({ baseRevision: 1, revision: 2, upserts: [], removals: [] });
    expect(kiroRuntime.mock.calls).toEqual([['k', 1], ['k', 1]]);
    expect(index.subagentAccounts(true)).toStrictEqual([main, cli]);
    expect(index.subagentAccounts(false)).toStrictEqual([main]);
    const next = state([{ ...k, generation: 2 }], 3);
    expect(index.apply(event(next), next).upserts).toEqual([]);
    expect(index.subagentAccounts(true)).toStrictEqual([main]);
    expect(index.subagentModelSource(key)?.generation).toBe(2);
    cached.set('k:2', true);
    kiroRuntime.mockClear();
    expect(index.projectionChanges([], [k, { id: 'k', generation: 3 }])).toEqual([]);
    expect(kiroRuntime).not.toHaveBeenCalled();
    expect(refresh(4, 2).upserts).toMatchObject([{ id: 'k', kiro: { kirocli: false, kirocliReason: '旧版独立端口账号：重新登录后才能用于 Kiro CLI' } }]);
    expect(index.subagentAccounts(true)).toStrictEqual([main]);
    cached.set('k:2', false);
    expect(refresh(5, 2).upserts).toHaveLength(1);
    expect(index.subagentAccounts(true)).toStrictEqual([main, cli]);
    cached.delete('k:2');
    expect(refresh(6, 2).upserts).toEqual([]);
    expect(index.subagentAccounts(true)).toStrictEqual([main]);
    expect(index.projectionChanges([], 'all')).toEqual([]);
  });

  it('内存数据库提交纯投影键，五种原因之外不透传任何运行态文本，旧字段能清除', () => {
    const db = new AccountDatabase({ file: ':memory:' });
    const key = { family: 'claude', id: 'kiro' } as const;
    try {
      db.write([{ op: 'add', family: key.family, account: {
        id: key.id, dir: path.join(os.tmpdir(), 'fake-kiro'), label: '', createdAt: 1,
      }, place: 'host', directoryPlace: 'host', api: { kind: 'kiro', models: { fallback: 'fixed' } } },
      { op: 'observe', key, generation: 1, value: { at: 10, login: { status: 'loggedIn' } } }]);
      const before = db.snapshot();
      const runtime: subagents.KiroRuntime = { proxy: 'ready', credential: 'ok', legacy: false, kirocliInstalled: true };
      const options = { now: () => 100, kiroRuntime: () => ({ ...runtime, ...extra, credentialReason: secret, kirocliReason: secret }) };
      const index = new AccountSnapshotIndex(before, options);
      const target = { id: key.id, generation: 1 };
      const check = (patch: Partial<subagents.KiroRuntime>, expected: {
        kirocli?: boolean; kirocliReason?: string; lastCredential?: subagents.KiroRuntime['lastCredential'];
      }) => {
        Object.assign(runtime, patch);
        const changes = index.projectionChanges([], [target]);
        expect(changes).toStrictEqual([{ op: 'invalidateProjection', key, generation: 1 }]);
        const commit = db.write(changes)!;
        expect(commit).toMatchObject({ keys: [], projectionKeys: [key] });
        const changed = db.readCommit(commit);
        expect(changed.accounts).toEqual([]);
        const delta = index.apply(commit, changed);
        expect(delta.upserts).toHaveLength(1);
        const row = delta.upserts[0];
        expect(row.family === 'claude' && row.kiro).toStrictEqual({
          method: 'builderId', email: null, models: { fallback: 'fixed' }, kirocliDelegateDefault: true,
          proxy: runtime.proxy, credential: runtime.proxy === 'ready' ? runtime.credential : 'unknown', ...expected,
        });
        expect(JSON.stringify(delta)).not.toContain(secret);
        expect(index.subagentAccounts(true).some(o => o.group === 'kirocli')).toBe(expected.kirocli ?? runtime.legacy === false);
        expect(index.projectionChanges([], 'all')).toEqual([]);
        expect(index.snapshot()).toStrictEqual(new AccountSnapshotIndex({ ...before, revision: commit.revision }, options).snapshot());
      };
      check({ kirocliInstalled: false, legacy: true }, { kirocli: false, kirocliReason: '未安装 Kiro CLI' });
      check({ kirocliInstalled: true }, { kirocli: false, kirocliReason: '旧版独立端口账号：重新登录后才能用于 Kiro CLI' });
      check({ legacy: false, credential: 'missing' }, { kirocli: false, kirocliReason: 'Kiro 账号凭据缺失' });
      check({ credential: 'disabled' }, { kirocli: false, kirocliReason: 'Kiro 账号凭据已停用' });
      check({ credential: 'quota' }, { kirocli: true, kirocliReason: '本月额度已用完' });
      check({ credential: 'ok' }, { kirocli: true });
      const lastCredential = { state: 'ok', at: 80, ...extra, dir: secret, reason: secret, id: secret } as const;
      check({ credential: 'unknown', lastCredential }, { lastCredential: { state: 'ok', at: 80 } });
      check({ lastCredential: { state: 'ok', at: 81 } }, { lastCredential: { state: 'ok', at: 81 } });
      check({ lastCredential: undefined }, {});
      check({ lastCredential }, { lastCredential: { state: 'ok', at: 80 } });
      check({ credential: 'quota' }, { kirocli: true, kirocliReason: '本月额度已用完' });
      check({ credential: 'unknown', lastCredential: { state: 'quota', at: 90 } }, { lastCredential: { state: 'quota', at: 90 } });
      check({ legacy: undefined }, {});
      check({ legacy: false }, { lastCredential: { state: 'quota', at: 90 } });
      check({ proxy: 'stopped' }, {});
      check({ proxy: 'ready', lastCredential: undefined }, {});
      check({ credential: 'ok' }, { kirocli: true });
      check({ proxy: 'failed' }, {});
      check({ proxy: 'ready', legacy: undefined }, {});
      expect(db.snapshot().accounts).toStrictEqual(before.accounts);
    } finally { db.close(); }
  });

  it('注入时钟过滤未来历史，单目标历史变化只替换该行，不重投候选或触发 I/O', () => {
    const a = account('claude', 'first', 1, { api: { kind: 'kiro' } });
    const b = account('claude', 'second', 2, { api: { kind: 'kiro' } });
    const key = { family: a.family, id: a.id };
    let now = 100;
    const last: NonNullable<subagents.KiroRuntime['lastCredential']> = { state: 'disabled', at: 101 };
    const kiroRuntime = vi.fn((id: string, generation: number): subagents.KiroRuntime => ({
      proxy: 'ready', credential: 'unknown', kirocliInstalled: true, legacy: false,
      ...(id === a.id && generation === 1 && { lastCredential: last }),
    }));
    const running = vi.fn(() => 0);
    const options = { now: () => now, kiroRuntime, running };
    const index = new AccountSnapshotIndex(state([a, b]), options);
    expect(index.view(key)?.family).toBe('claude');
    expect(index.view(key)).not.toHaveProperty('kiro.lastCredential');
    expect(index.projectionChanges([], [a])).toEqual([]);
    const candidates = index.subagentAccounts(true);
    const untouched = index['rows'].get('claude:second');
    const { DatabaseSync }: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
    now = 101;
    kiroRuntime.mockClear();
    running.mockClear();
    try {
      const reads = [vi.spyOn(index, 'snapshot'), vi.spyOn(index, 'view'), vi.spyOn(subagents, 'subagentOption'),
        vi.spyOn(AccountDatabase.prototype, 'snapshot'), vi.spyOn(DatabaseSync.prototype, 'prepare'), vi.spyOn(DatabaseSync.prototype, 'exec'),
        vi.spyOn(fs, 'readFileSync'), vi.spyOn(fs, 'readdirSync'), vi.spyOn(fs, 'statSync')];
      const changes = index.projectionChanges([], [a, a, { id: 'none', generation: 1 }, { id: a.id, generation: 2 }]);
      const s = state([], 2);
      const delta = index.apply(event(s, { projectionKeys: [key, key] }), s);
      const published = index['rows'].get('claude:first');
      now = 120;
      const unchanged = index.projectionChanges([], [a]);
      const same = state([], 3);
      const noChange = index.apply(event(same, { projectionKeys: [key] }), same);
      const after = index.subagentAccounts(true);
      const counts = reads.map(spy => spy.mock.calls.length);
      expect(changes).toStrictEqual([{ op: 'invalidateProjection', key, generation: 1 }]);
      expect(delta.upserts).toMatchObject([{ id: a.id, kiro: { credential: 'unknown', lastCredential: { state: 'disabled', at: 101 } } }]);
      expect(unchanged).toEqual([]);
      expect(noChange.upserts).toEqual([]);
      expect(index['rows'].get('claude:first')).toBe(published);
      expect(index['rows'].get('claude:second')).toBe(untouched);
      expect(after).toStrictEqual(candidates);
      expect(kiroRuntime.mock.calls).toEqual(Array(4).fill([a.id, 1]));
      expect(running).not.toHaveBeenCalled();
      expect(counts).toEqual(reads.map(() => 0));
    } finally { vi.restoreAllMocks(); }
    expect(index.snapshot()).toStrictEqual(new AccountSnapshotIndex(state([a, b], 3), options).snapshot());
    last.at = 121;
    expect(index.view(a)).toHaveProperty('kiro.lastCredential.at', 101);
    expect(index.projectionChanges([], [a])).toStrictEqual([{ op: 'invalidateProjection', key, generation: 1 }]);
    const invalid = state([], 4);
    expect(index.apply(event(invalid, { projectionKeys: [key] }), invalid).upserts[0]).not.toHaveProperty('kiro.lastCredential');
    expect(index.snapshot()).toStrictEqual(new AccountSnapshotIndex(state([a, b], 4), options).snapshot());
  });

  it('原址或代理周期失效、换代、登录失效及移除后不从旧行找回历史', () => {
    const a = account('claude', 'first', 1, { api: { kind: 'kiro' } });
    const key = { family: a.family, id: a.id };
    // 模拟上游仅在同一目标、代次、代理周期和已验证原址返回上次确认值。
    let epoch = 1, origin = 1;
    let confirmed = { generation: 1, epoch, origin, at: 45 };
    const kiroRuntime = vi.fn((id: string, generation: number): subagents.KiroRuntime => ({
      proxy: 'ready', credential: 'unknown', legacy: false, kirocliInstalled: true,
      ...(id === key.id && generation === confirmed.generation && epoch === confirmed.epoch && origin === confirmed.origin && {
        lastCredential: { state: 'missing', at: confirmed.at },
      }),
    }));
    const options = { now: () => 50, kiroRuntime };
    const index = new AccountSnapshotIndex(state([a]), options);
    expect(index.view(a)).toHaveProperty('kiro.lastCredential', { state: 'missing', at: 45 });
    const refresh = (revision: number, at?: number) => {
      expect(index.projectionChanges([], 'all')).toStrictEqual([{ op: 'invalidateProjection', key, generation: 1 }]);
      const next = state([], revision);
      const delta = index.apply(event(next, { projectionKeys: [key] }), next);
      expect(delta.upserts).toHaveLength(1);
      if (at) expect(delta.upserts[0]).toHaveProperty('kiro.lastCredential', { state: 'missing', at });
      else expect(delta.upserts[0]).not.toHaveProperty('kiro.lastCredential');
      expect(index.snapshot()).toStrictEqual(new AccountSnapshotIndex(state([a], revision), options).snapshot());
    };
    origin++;
    refresh(2);
    confirmed = { generation: 1, epoch, origin, at: 46 };
    refresh(3, 46);
    epoch++;
    refresh(4);
    confirmed = { generation: 1, epoch, origin, at: 47 };
    refresh(5, 47);
    const next = { ...a, generation: 2 };
    const changed = state([next], 6);
    const switched = index.apply(event(changed, { projectionKeys: [key] }), changed);
    expect(switched.upserts).toHaveLength(1);
    expect(switched.upserts[0]).not.toHaveProperty('kiro.lastCredential');
    expect(index.view(key)).not.toHaveProperty('kiro.lastCredential');
    expect(index.snapshot()).toStrictEqual(new AccountSnapshotIndex(changed, options).snapshot());
    confirmed = { generation: 2, epoch, origin, at: 48 };
    expect(index.projectionChanges([], [a])).toEqual([]);
    expect(index.projectionChanges([], [next])).toStrictEqual([{ op: 'invalidateProjection', key, generation: 2 }]);
    const restored = state([], 7);
    expect(index.apply(event(restored, { projectionKeys: [key] }), restored).upserts[0])
      .toHaveProperty('kiro.lastCredential', { state: 'missing', at: 48 });
    const invalid = structuredClone(next);
    invalid.observation!.login.status = 'invalid';
    const invalidated = state([invalid], 8);
    expect(index.apply(event(invalidated), invalidated).upserts[0]).not.toHaveProperty('kiro.lastCredential');
    expect(index.projectionChanges([], 'all')).toEqual([]);
    expect(index.snapshot()).toStrictEqual(new AccountSnapshotIndex(invalidated, options).snapshot());
    confirmed = { generation: 2, epoch, origin, at: 49 };
    const valid = state([next], 9);
    expect(index.apply(event(valid), valid).upserts[0]).toHaveProperty('kiro.lastCredential', { state: 'missing', at: 49 });
    const removed = state([{ ...next, removedAt: 50 }], 10);
    kiroRuntime.mockClear();
    expect(index.apply(event(removed, { projectionKeys: [key] }), removed).removals).toStrictEqual([key]);
    expect(index.view(key)).toBeUndefined();
    expect(index.projectionChanges([], [next])).toEqual([]);
    expect(index.projectionChanges([], 'all')).toEqual([]);
    expect(index.snapshot()).toStrictEqual(new AccountSnapshotIndex(removed, options).snapshot());
    expect(kiroRuntime).not.toHaveBeenCalled();
  });

  it('共享代理仅更新可见 Kiro，停用仍显示真值，混合帧与无变化通知不重复投影', () => {
    const a = account('claude', 'a', 1, { api: { kind: 'kiro', kiroEmail: 'a@example.test' } });
    const b = account('claude', 'b', 2, { api: { kind: 'kiro' }, disabled: true });
    const duplicate = { ...a, id: 'dup', position: 3, createdAt: 3 };
    const other = account('claude', 'other', 4, { api: { kind: 'api', tag: 'kiro' } });
    const gone = { ...b, id: 'gone', removedAt: 3 };
    const runtime: subagents.KiroRuntime = { proxy: 'starting', credential: 'ok', kirocliInstalled: true, legacy: false };
    const kiroRuntime = vi.fn((_id: string, _generation: number) => runtime);
    const running = vi.fn(() => 0);
    const index = new AccountSnapshotIndex(state([a, b, duplicate, other, gone]), { kiroRuntime, running });
    const refs = new Map(index['rows']);
    const otherOption = index['subagents'].get('claude:other')!.option;
    kiroRuntime.mockClear();
    running.mockClear();
    runtime.proxy = 'ready';
    expect(index.projectionChanges([])).toEqual([]);
    expect(index.projectionChanges([], [duplicate, gone, other])).toEqual([]);
    expect(kiroRuntime).not.toHaveBeenCalled();
    const keys = [a, b].map(({ family, id }) => ({ family, id }));
    expect(index.projectionChanges([], 'all')).toStrictEqual(keys.map(key => ({ op: 'invalidateProjection', key, generation: 1 })));
    expect(kiroRuntime.mock.calls).toEqual([['a', 1], ['b', 1]]);
    const s = state([a], 2);
    const delta = index.apply(event(s, { projectionKeys: keys }), s);
    expect(delta.upserts).toMatchObject(keys.map((key, i) => ({ ...key, disabled: !!i, kiro: { proxy: 'ready', credential: 'ok', kirocli: true } })));
    expect(index.subagentAccounts(true).filter(o => o.group === 'kirocli').map(o => o.id)).toEqual(['a']);
    expect(index.subagentModelSource(b)).toBeUndefined();
    expect(index.subagentModelSource(duplicate)).toBeUndefined();
    expect(index.subagentModelSource(gone)).toBeUndefined();
    expect(index['rows'].get('claude:other')).toBe(refs.get('claude:other'));
    expect(index['subagents'].get('claude:other')!.option).toBe(otherOption);
    expect(running).not.toHaveBeenCalled();
    expect(index.projectionChanges([], 'all')).toEqual([]);
    const same = state([], 3);
    const row = index['rows'].get('claude:a');
    expect(index.apply(event(same, { projectionKeys: keys }), same).upserts).toEqual([]);
    expect(index['rows'].get('claude:a')).toBe(row);
    runtime.credential = 'missing';
    kiroRuntime.mockClear();
    const mixed = state([{ ...a, label: 'new' }, { ...b, removedAt: 20 }], 4);
    const frame = index.apply(event(mixed, { projectionKeys: keys }), mixed);
    expect(kiroRuntime.mock.calls).toEqual([['a', 1]]);
    expect(frame.upserts).toMatchObject([{ id: 'a', label: 'new', kiro: { credential: 'missing' } }]);
    expect(frame.removals).toStrictEqual([keys[1]]);
    kiroRuntime.mockClear();
    expect(index.projectionChanges([], 'all')).toEqual([]);
    expect(kiroRuntime.mock.calls).toEqual([['a', 1]]);
  });

  it('空族安装和卸载仅提交变化族；对比清洗后的族信息并保留去重计数', () => {
    const families: Partial<AccountFamilyStates> = { pi: { installed: false, duplicates: 99 } };
    const a = account('claude', 'a', 1, { identityHash: 'same' });
    const index = new AccountSnapshotIndex(state([a, { ...a, id: 'dup' }]), { families: () => families });
    const before = index['rows'].get('claude:a');
    families.claude = { installed: false, duplicates: 99 };
    expect(index.projectionChanges(['claude', 'pi'])).toEqual([]);
    const pi = { installed: true, duplicates: 100, ...extra };
    families.pi = pi;
    expect(index.projectionChanges(['claude'])).toEqual([]);
    expect(index.projectionChanges(['pi', 'pi', 'claude'])).toStrictEqual([{ op: 'invalidateProjection', families: ['pi'] }]);
    const installed = state([], 2);
    expect(index.apply(event(installed, { projectionFamilies: ['pi'] }), installed)).toStrictEqual({
      baseRevision: 1, revision: 2, upserts: [], removals: [], families: { pi: { installed: true, duplicates: 0 } },
    });
    expect(index.projectionChanges(['claude', 'pi'])).toEqual([]);
    pi.installed = false;
    families.claude.installed = true;
    expect(index.projectionChanges(['pi', 'claude'])).toStrictEqual([{ op: 'invalidateProjection', families: ['claude', 'pi'] }]);
    const removed = state([], 3);
    const delta = index.apply(event(removed, { projectionFamilies: ['pi', 'claude'] }), removed);
    expect(delta.families).toStrictEqual({
      pi: { installed: false, duplicates: 0 },
      claude: { installed: true, duplicates: 1, duplicateKinds: { claude: 1 } },
    });
    expect(index['rows'].get('claude:a')).toBe(before);
    expect(index.projectionChanges(['claude', 'pi'])).toEqual([]);
  });

  it('模型来源只返回同族有效候选的安全行和当前代次，不读取实时状态', () => {
    const api = account('claude', 'same', 1, { generation: 3, api: { kind: 'api', models: { fallback: 'safe' } } });
    const codex = account('codex', 'same', 1, { observation: undefined });
    const hidden = account('claude', 'default', 0, { hiddenIdentity: 'uuid:hidden' });
    const out = account('claude', 'out', 2, { observation: undefined });
    const invalid = account('agy', 'invalid');
    invalid.observation!.login.status = 'invalid';
    const running = vi.fn(() => 0);
    const index = new AccountSnapshotIndex(state([api, codex, hidden, out, invalid]), { running });
    running.mockClear();
    const source = index.subagentModelSource(api)!;
    expect(Object.keys(source).sort()).toEqual(['generation', 'row']);
    expect(source).toMatchObject({ generation: 3, row: { family: 'claude', api: { models: { fallback: 'safe' } } } });
    expect(JSON.stringify(source)).not.toContain(secret);
    source.row.login.status = 'invalid';
    expect(index.subagentModelSource(api)?.row.login.status).toBe('loggedIn');
    expect(index.subagentModelSource(codex)).toMatchObject({ generation: 1, row: { family: 'codex' } });
    for (const key of [hidden, out, invalid]) expect(index.subagentModelSource(key)).toBeUndefined();
    expect(running).not.toHaveBeenCalled();
  });

  it('个人目录只弱关联清洁行，等值更新和重建同步目录，不重投或序列化路径', () => {
    const first = path.join(os.tmpdir(), secret, 'first');
    const second = path.join(os.tmpdir(), secret, 'second');
    const api = account('claude', 'same', 1, { dir: first, api: { kind: 'api' } });
    const other = account('codex', 'same', 1, { dir: second });
    const running = vi.fn(() => 0);
    const index = new AccountSnapshotIndex(state([api, other]), { running });
    expect(index.activeClaudeDir()).toBe(first);
    running.mockClear();
    let revision = 1;
    for (const dir of [second, '', first, null, second, 'relative', first, second + '\0', second]) {
      const next = state([{ ...api, dir }], ++revision);
      const delta = index.apply(event(next), next);
      const expected = dir === first || dir === second ? dir : null;
      expect(index.activeClaudeDir()).toBe(expected);
      expect(new AccountSnapshotIndex(next).activeClaudeDir()).toBe(expected);
      expect(delta).toEqual({ baseRevision: revision - 1, revision, upserts: [], removals: [] });
      expect(running).not.toHaveBeenCalled();
      expect(JSON.stringify([delta, index, index.snapshot(), index.view(api), index.subagentAccounts(true),
        index.subagentModelSource(api), index.accountUsage(api)])).not.toContain(secret);
      running.mockClear();
    }
    const kiro = account('claude', 'kiro', 2, { api: { kind: 'kiro' }, dir: first });
    const apply = (rows: AccountRecord[], active: string | null, expected: string | null) => {
      const next = state(rows, ++revision);
      next.active.claude = active;
      const delta = index.apply(event(next, { active: ['claude'] }), next);
      expect(index.activeClaudeDir()).toBe(expected);
      expect(JSON.stringify([delta, index.snapshot(), index.subagentAccounts(true)])).not.toContain(secret);
    };
    apply([kiro], kiro.id, first);
    apply([], api.id, second);
    apply([{ ...api, hiddenIdentity: 'hidden' }], api.id, null);
    apply([{ ...api, disabled: true }], null, first);
    apply([{ ...kiro, removedAt: 30 }], null, null);
    apply([account('claude', 'default', 0, { dir: first })], null, null);
    apply([{ ...api, generation: 2 }], api.id, first);
    apply([{ ...api, generation: 3, dir: null }], api.id, null);
  });

  it('activeId 只读已有当前项；本机默认隐藏、停用、移除后依次回落，不补虚构默认', () => {
    const local = account('claude', 'default', 0);
    const a = account('claude', 'a', 1);
    const b = account('claude', 'b', 2);
    const index = new AccountSnapshotIndex(state([b, a, local, account('agy', 'default'),
      account('codex', 'default', 0, { observation: undefined })]));
    expect(index.activeId('claude')).toBe('default');
    expect(index.activeId('codex')).toBeNull();
    expect(index.activeId('agy')).toBeNull();
    expect(index.subagentAccounts(false).map(o => o.label)).toEqual(['默认账号', 'a', 'b']);
    const hidden = state([{ ...local, hiddenIdentity: secret }], 2);
    hidden.active.claude = 'default';
    index.apply(event(hidden), hidden);
    expect(index.activeId('claude')).toBe('a');
    expect(index.subagentAccounts(false).map(o => o.id)).toEqual(['a', 'b']);
    const disabled = state([{ ...a, disabled: true }], 3);
    disabled.active.claude = 'a';
    index.apply(event(disabled), disabled);
    expect(index.activeId('claude')).toBe('b');
    expect(index.subagentAccounts(false).map(o => o.id)).toEqual(['b']);
    const removed = state([{ ...b, removedAt: 20 }], 4);
    index.apply(event(removed), removed);
    expect(index.activeId('claude')).toBeNull();
    expect(index.subagentAccounts(false)).toEqual([]);
  });

  it('九组独立选择，显式委派切换和清除只联动新旧行', () => {
    const rows = (['claude', 'agy', 'codex', 'pi', 'dsh', 'codebuddy'] as const).map(family =>
      account(family, 'same', 1, family === 'pi' ? { provider: 'test', authType: 'oauth' } : {}));
    const api = account('claude', 'api', 2, { api: { kind: 'api' } });
    const k1 = account('claude', 'k1', 3, { api: { kind: 'kiro', kiroMethod: 'idc' } });
    const k2 = account('claude', 'k2', 4, { api: { kind: 'kiro', kiroMethod: 'apiKey' } });
    const s = state([...rows, api, k2, k1]);
    s.delegateDefaults.kirocli = 'k2';
    const index = new AccountSnapshotIndex(s);
    const before = index.subagentAccounts(true);
    expect(before.some(o => o.group === 'kirocli' || 'delegateDefault' in o)).toBe(false);
    expect(index.snapshot().rows.filter(r => r.delegateDefault)).toHaveLength(8);
    for (const row of rows) {
      expect(index.accountUsage(row)).toEqual({ running: 0, isDefault: true,
        nextDefault: row.family === 'claude' ? 'api' : null, delegateDefault: [row.family] });
    }
    expect(index.accountUsage(api)?.delegateDefault).toEqual(['api']);
    expect(index.accountUsage(k1)?.delegateDefault).toEqual(['kiro']);
    expect(index.accountUsage(k2)?.delegateDefault).toEqual(['kirocli']);
    expect(index.snapshot().rows.find(r => r.id === 'k2')).toMatchObject({ delegateDefault: false, kiro: { kirocliDelegateDefault: true } });
    const next = state([], 2);
    next.delegateDefaults.kiro = 'k2';
    const delta = index.apply(event(next, { delegates: ['kiro', 'kirocli'] }), next);
    expect(delta.delegateDefaults).toEqual({ kirocli: null, kiro: 'k2' });
    expect(index.subagentAccounts(true)).toStrictEqual(before);
    expect(index.accountUsage(k1)?.delegateDefault).toEqual(['kirocli']);
    expect(index.accountUsage(k2)?.delegateDefault).toEqual(['kiro']);
    expect(delta.upserts.map(r => r.id).sort()).toEqual(['k1', 'k2']);
    expect(delta.upserts.find(r => r.id === 'k1')).toMatchObject({ delegateDefault: false, kiro: { kirocliDelegateDefault: true } });
  });

  it('重复胜者随当前账号切换，软移除恢复次选，清理只移除墓碑', () => {
    const a = account('claude', 'a', 2, { identityHash: secret, createdAt: 1 });
    const b = account('claude', 'b', 1, { identityHash: secret, createdAt: 2 });
    const s = state([a, b]);
    s.active.claude = 'a';
    const index = new AccountSnapshotIndex(s);
    expect(index.snapshot().families.claude).toMatchObject({ duplicates: 1, duplicateKinds: { claude: 1 } });
    expect(index.accountUsage(a)?.nextDefault).toBe('b');
    expect(index.accountUsage(b)).toBeUndefined();
    const next = state([], 2);
    const switched = index.apply(event(next, { active: ['claude'] }), next);
    expect(switched.removals).toEqual([{ family: 'claude', id: 'a' }]);
    expect(index.accountUsage(a)).toBeUndefined();
    expect(index.accountUsage(b)?.nextDefault).toBe('a');
    expect(switched.upserts).toMatchObject([{ id: 'b', active: true, delegateDefault: true }]);
    const removed = state([{ ...b, removedAt: 45 }], 3);
    const delta = index.apply(event(removed), removed);
    expect(delta.upserts).toMatchObject([{ id: 'a', active: true, delegateDefault: true }]);
    expect(delta.families?.claude?.duplicates).toBe(0);
    expect(index.accountUsage(b)).toBeUndefined();
    expect(index.accountUsage(a)?.nextDefault).toBeNull();
    expect(delta.removals).toEqual([{ family: 'claude', id: 'b' }]);
    expect(delta.removedUpserts).toEqual([{ family: 'claude', kind: 'claude', id: 'b', label: '', removedAt: 45 }]);
    expect(index.snapshot()).toEqual(new AccountSnapshotIndex(state([...removed.accounts, a], 3)).snapshot());
    const purge = state([], 4);
    expect(index.apply(event(purge, { keys: delta.removals }), purge)).toEqual({
      baseRevision: 3, revision: 4, upserts: [], removals: [], removedRemovals: delta.removals,
    });
  });

  it('类型组只影响跟随者，显式清空不推断，展示组按族删除', () => {
    const a = account('claude', 'k', 1, { api: { kind: 'kiro', models: { fallback: 'own' } }, displayGroup: 'g' });
    const b = account('claude', 'b', 2, { api: { kind: 'kiro', tag: '' } });
    const c = account('claude', 'c', 3, { api: { kind: 'api', tag: 'kiro', modelsCustom: true, models: { fallback: 'custom' } } });
    const d = account('pi', 'p', 1, { provider: 'test', authType: 'oauth', displayGroup: 'g' });
    const s = state([d, c, b, a]);
    s.displayGroups = [a, d].map(({ family }) => ({ family, id: 'g', position: 1, name: 'G' }));
    const running = vi.fn(() => 0);
    const index = new AccountSnapshotIndex(s, { running });
    expect(index.snapshot().rows[1]).not.toHaveProperty('apiTag');
    running.mockClear();
    const next = state([], 2);
    next.groups.kiro = { models: { fallback: 'team' } };
    const delta = index.apply(event(next, { tags: ['kiro'] }), next);
    expect(delta.apiGroups).toEqual(next.groups);
    expect(delta.upserts).toMatchObject([{ id: 'k', apiTag: 'kiro', kiro: { models: { fallback: 'team' } } }]);
    expect(running).toHaveBeenCalledTimes(1);
    expect(index.snapshot().rows[2]).toMatchObject({ api: { models: { fallback: 'custom' } } });
    const deleted = state([], 3);
    const back = index.apply(event(deleted, { tags: ['kiro'], displayGroups: [{ family: 'claude', id: 'g' }] }), deleted);
    expect(back.apiGroups).toEqual({ kiro: null });
    expect(back.displayGroupRemovals).toEqual([{ family: 'claude', groupId: 'g' }]);
    expect(back.upserts).toMatchObject([{ id: 'k', displayGroupId: null, delegateDefault: true, kiro: { models: { fallback: 'own' } } }]);
    expect(index.snapshot().rows[3].displayGroupId).toBe('g');
    const rename = state([d], 4);
    rename.displayGroups = [{ ...s.displayGroups[1], name: 'new' }];
    const frame = index.apply(event(rename, { displayGroups: [{ family: 'pi', id: 'g' }] }), rename);
    expect(frame.displayGroupUpserts).toEqual([{ family: 'pi', groupId: 'g', name: 'new' }]);
    expect(frame.upserts).toEqual([]);
  });

  it('CodeBuddy 主账号只关联登录和昵称，不复制积分，退出时回落 API', () => {
    const cb = account('codebuddy', 'cb');
    const main = account('claude', 'main', 1, { api: { kind: 'codebuddy', codebuddyAccountId: 'cb' } });
    const other = account('claude', 'other', 2, { api: { kind: 'api' } });
    const index = new AccountSnapshotIndex(state([cb, main, other]), { now: () => 20 });
    expect(index.snapshot().rows[0]).toMatchObject({ apiTag: 'wb', codebuddy: { accountId: 'cb', loggedIn: true } });
    cb.observation = mergeObservation('codebuddy', cb.observation, { at: 11, credits: { credits: 5, groups: [], at: 11 } });
    const credits = state([cb], 2);
    expect(index.apply(event(credits), credits).upserts).toMatchObject([{ family: 'codebuddy', credits: { status: 'ok' } }]);
    cb.observation = mergeObservation('codebuddy', cb.observation, { at: 12, login: { status: 'invalid' } });
    const next = state([cb], 3);
    const delta = index.apply(event(next), next);
    expect(delta.upserts.map(r => r.id).sort()).toEqual(['cb', 'main', 'other']);
    const row = delta.upserts.find(r => r.id === 'main');
    expect(row).toMatchObject({ active: false, delegateDefault: false, codebuddy: { loggedIn: false } });
    expect(row).not.toHaveProperty('credits');
    expect(delta.upserts.find(r => r.id === 'other')).toMatchObject({ active: true, delegateDefault: true });
  });

  it('版本必须连续且与读取一致，首次显式面板同步其余行', () => {
    const index = new AccountSnapshotIndex(state([account('agy', 'a'), account('agy', 'b', 2)]));
    const s = state([], 2);
    for (const revision of [1, 3]) expect(() => index.apply(event(s, { revision }), s)).toThrow();
    expect(() => index.apply(event(s), state([], 3))).toThrow();
    s.quotaPanelAccounts = ['agy:a'];
    expect(index.apply(event(s, { panelInitialized: true }), s).upserts).toMatchObject([{ id: 'b', showInQuota: false }]);
    expect(() => index.apply(event(s), s)).toThrow();
  });

  it('连续局部写入与按持久顺序重建一致，每帧恰好替换变化行', () => {
    const rows = Array.from({ length: 15 }, (_, i) => account('codex', 'a' + i, i + 1));
    const index = new AccountSnapshotIndex(state(rows));
    let prev = index.snapshot();
    for (let i = 1; i <= 60; i++) {
      const j = (i * 7) % rows.length;
      const old = rows[j];
      rows[j] = {
        ...old, identityHash: 'id' + (i % 8), disabled: i % 3 === 1, position: (i * 5) % 17,
        observation: i % 4 === 1 ? undefined : account('codex', old.id).observation,
      };
      const changed = state([rows[j]], i + 1);
      changed.active.codex = i % 2 ? null : rows[(j + 1) % rows.length].id;
      if (i % 4) changed.delegateDefaults.codex = rows[(j + 3) % rows.length].id;
      const delta = index.apply(event(changed, { active: ['codex'], delegates: ['codex'] }), changed);
      const rebuilt = new AccountSnapshotIndex({ ...changed, accounts: [...rows].reverse() });
      const expected = rebuilt.snapshot();
      expect(index.subagentAccounts(false)).toStrictEqual(expected.rows.filter(r => !r.disabled).map(r => ({
        backend: 'codex', id: r.id, label: r.id, group: 'codex',
      })));
      expect(index.activeId('codex')).toBe(expected.rows.find(r => r.active)?.id ?? null);
      expect(index.snapshot()).toEqual(expected);
      const before = new Map(prev.rows.map(r => [r.id, r]));
      const upserts = expected.rows.filter(r => !isDeepStrictEqual(before.get(r.id), r));
      const removals = prev.rows.filter(r => !expected.rows.some(n => n.id === r.id)).map(({ family, id }) => ({ family, id }));
      expect(new Set(delta.upserts)).toEqual(new Set(upserts));
      expect(new Set(delta.removals)).toEqual(new Set(removals));
      expect(index.view(old)).toEqual(expected.rows.find(r => r.id === old.id));
      prev = expected;
    }
  });

  it.each([4, 100])('%i 行改名只换一份候选，按位置移动复用投影，重复读取不走快照、文件、SQL 或运行状态', count => {
    const rows = Array.from({ length: count }, (_, i) => account('agy', 'a' + i, i + 1));
    const running = vi.fn(() => 0);
    const index = new AccountSnapshotIndex(state(rows), { running });
    const refs = () => rows.map(r => index['subagents'].get('agy:' + r.id)!.option);
    const before = refs();
    const last = count - 1;
    const renamed = state([{ ...rows[last], label: 'new' }], 2);
    const { DatabaseSync }: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
    const project = vi.spyOn(subagents, 'subagentOption');
    try {
      index.apply(event(renamed), renamed);
      const after = refs();
      expect(after.filter((option, i) => option === before[i])).toHaveLength(count - 1);
      expect(after[last]).not.toBe(before[last]);
      expect(after[last].label).toBe('new');
      const move = state([{ ...renamed.accounts[0], position: 2 }], 3);
      expect(index.apply(event(move), move).upserts).toEqual([]);
      expect(refs()[last]).toBe(after[last]);
      running.mockClear();
      const reads = [vi.spyOn(index, 'snapshot'), vi.spyOn(AccountDatabase.prototype, 'snapshot'),
        vi.spyOn(DatabaseSync.prototype, 'prepare'), vi.spyOn(DatabaseSync.prototype, 'exec'),
        vi.spyOn(fs, 'readFileSync'), vi.spyOn(fs, 'readdirSync'), vi.spyOn(fs, 'statSync')];
      const first = index.subagentAccounts(false);
      const second = index.subagentAccounts(true);
      const active = index.activeId('agy');
      const source = index.subagentModelSource(rows[last]);
      const projections = index.projectionChanges(['agy'], 'all');
      const counts = reads.map(spy => spy.mock.calls.length);
      expect(source).toMatchObject({ generation: 1, row: { label: 'new' } });
      expect(projections).toEqual([]);
      expect(counts).toEqual(reads.map(() => 0));
      expect(running).not.toHaveBeenCalled();
      expect(project).toHaveBeenCalledTimes(1);
      expect(active).toBe('a0');
      expect(first[2]).toStrictEqual(after[last]);
      expect(first[2]).not.toBe(after[last]);
      expect(second).toStrictEqual(first);
    } finally { vi.restoreAllMocks(); }
  });

  it.each([4, 100])('%i 行改名只访问目标行，改动后按 position 重启一致', count => {
    const rows = Array.from({ length: count }, (_, i) => account('agy', 'a' + i, i + 1));
    const running = vi.fn(() => 1);
    const index = new AccountSnapshotIndex(state([...rows].reverse()), { running });
    running.mockClear();
    const i = count - 1;
    rows[i] = { ...rows[i], label: 'new' };
    const next = state([rows[i]], 2);
    const delta = index.apply(event(next), next);
    expect(running.mock.calls).toEqual([[{ family: 'agy', id: rows[i].id }]]);
    expect(delta.upserts).toMatchObject([{ id: rows[i].id, label: 'new' }]);
    expect(delta.removals).toEqual([]);
    rows[i] = { ...rows[i], position: 0 };
    const moved = state([rows[i]], 3);
    const frame = index.apply(event(moved), moved);
    expect(frame.upserts.map(r => r.id).sort()).toEqual(['a0', rows[i].id]);
    expect(index.snapshot()).toEqual(new AccountSnapshotIndex(state(rows, 3), { running }).snapshot());
  });
});
