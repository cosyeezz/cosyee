import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  isAccountDeltaChain, isAccountDeltaEnvelope, KIROCLI_NOT_INSTALLED,
  type AccountDelta, type AccountKiroInfo, type AccountMutationResult, type AccountRow, type ServerMsg,
} from '@cosyee/shared';

function frame(baseRevision: number, revision = baseRevision + 1): AccountDelta {
  return { baseRevision, revision, upserts: [], removals: [] };
}

describe('账号协议兼容性', () => {
  it('Kiro CLI 原因可省略且仅允许六种固定提示，不公开内部状态', () => {
    type Kiro = NonNullable<Extract<AccountRow, { family: 'claude' }>['kiro']>;
    const reasons = [
      KIROCLI_NOT_INSTALLED, '旧版独立端口账号：重新登录后才能用于 Kiro CLI',
      'Kiro 账号凭据缺失', 'Kiro 账号凭据已停用', '本月额度已用完', '还没有登录',
    ] as const;
    expectTypeOf<Kiro['kirocliReason']>().toEqualTypeOf<typeof reasons[number] | undefined>();
    expectTypeOf<string>().not.toMatchTypeOf<Kiro['kirocliReason']>();
    expectTypeOf<Extract<keyof Kiro, 'credentialReason' | 'loginId' | 'legacy' | 'error'>>().toBeNever();
    const old: Kiro = { method: 'idc', proxy: 'starting', credential: 'unknown' };
    expect(old).not.toHaveProperty('kirocliReason');
    expect(KIROCLI_NOT_INSTALLED).toBe('未安装 Kiro CLI');
  });

  it('Kiro 未确认时可省略历史，历史仅含已确认状态和原时间', () => {
    type Kiro = NonNullable<Extract<AccountRow, { family: 'claude' }>['kiro']>;
    type Last = { state: 'ok' | 'quota' | 'disabled' | 'missing'; at: number };
    expectTypeOf<AccountKiroInfo['lastCredential']>().toEqualTypeOf<Last | undefined>();
    expectTypeOf<Kiro['lastCredential']>().toEqualTypeOf<Last | undefined>();
    expectTypeOf<keyof NonNullable<Kiro['lastCredential']>>().toEqualTypeOf<'state' | 'at'>();
    const old: AccountKiroInfo = { method: 'idc', proxy: 'ready', credential: 'unknown', error: null };
    expect(old).not.toHaveProperty('lastCredential');
    const row: Kiro = { method: 'idc', proxy: 'ready', credential: 'unknown', lastCredential: { state: 'quota', at: 123 } };
    expect(row.credential).toBe('unknown');
    expect(row.lastCredential).toStrictEqual({ state: 'quota', at: 123 });
  });

  it('代理初连可提示版本，旧帧和普通广播可省略', () => {
    const legacy: ServerMsg = { t: 'proxy.state', readiness: { state: 'off', since: 1 } };
    const initial: ServerMsg = { ...legacy, accountRevision: 0 };
    expect(legacy.accountRevision).toBeUndefined();
    expect(initial.accountRevision).toBe(0);
  });

  it('单帧允许跨版，但不能冒充逐版历史；无帧回退仍合法', () => {
    const delta = frame(2, 4);
    const ws: ServerMsg = { t: 'accounts.delta', delta };
    const old: AccountMutationResult = { revision: 4, delta };
    const fallback: AccountMutationResult = { revision: 4, delta: null };
    expect(isAccountDeltaEnvelope(ws.delta)).toBe(true);
    expect(isAccountDeltaEnvelope(old.delta)).toBe(true);
    expect(isAccountDeltaEnvelope(fallback.delta)).toBe(false);
    expect(isAccountDeltaChain([delta], 4, 2)).toBe(false);
    expect(isAccountDeltaChain([delta, frame(4)], 5, 2)).toBe(false);
  });
});

describe('isAccountDeltaEnvelope', () => {
  it('软移除和关联元信息可同帧提交', () => {
    const key = { family: 'claude', id: 'mock' } as const;
    const delta: AccountDelta = {
      ...frame(0), removals: [key], removedUpserts: [{ ...key, kind: 'api', label: 'mock', removedAt: 1 }],
      removedRemovals: [], families: {}, displayGroupUpserts: [], displayGroupRemovals: [],
      apiGroups: { mock: null }, delegateDefaults: { claude: null },
    };
    expect(isAccountDeltaEnvelope(delta)).toBe(true);
    expect(isAccountDeltaEnvelope({ ...delta, removedUpserts: [key] })).toBe(false);
    expect(isAccountDeltaEnvelope({ ...delta, removedUpserts: [{ ...key, kind: 'pi' }] })).toBe(false);
    expect(isAccountDeltaEnvelope(Object.assign(Object.create(null), delta))).toBe(true);
    expect(isAccountDeltaChain([delta, frame(1)], 2, 0)).toBe(true);
  });

  it('拒绝额外字段、非普通对象、缺少必填字段和非法容器', () => {
    const valid = frame(0);
    for (const raw of [null, [], new Date(), Object.create(valid), { ...valid, internal: true },
      { ...valid, [Symbol()]: true }, { baseRevision: 0, revision: 1, upserts: [] },
      { revision: 1, upserts: [], removals: [] }, { ...valid, upserts: Array(1) }]) {
      expect(isAccountDeltaEnvelope(raw)).toBe(false);
    }
    for (const name of ['upserts', 'removals', 'removedUpserts', 'removedRemovals', 'displayGroupUpserts', 'displayGroupRemovals']) {
      for (const bad of [null, undefined, {}, '']) expect(isAccountDeltaEnvelope({ ...valid, [name]: bad })).toBe(false);
    }
    for (const name of ['families', 'apiGroups', 'delegateDefaults']) {
      for (const bad of [null, undefined, [], 0, new Date()]) expect(isAccountDeltaEnvelope({ ...valid, [name]: bad })).toBe(false);
    }
  });

  it('版本必须是严格递增的非负安全整数', () => {
    for (const bad of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '1', null]) {
      expect(isAccountDeltaEnvelope({ ...frame(0), baseRevision: bad })).toBe(false);
      expect(isAccountDeltaEnvelope({ ...frame(0), revision: bad })).toBe(false);
    }
    expect(isAccountDeltaEnvelope(frame(1, 1))).toBe(false);
    expect(isAccountDeltaEnvelope(frame(2, 1))).toBe(false);
    expect(isAccountDeltaEnvelope(frame(Number.MAX_SAFE_INTEGER - 1))).toBe(true);
  });
});

describe('isAccountDeltaChain', () => {
  it('接受完整的 2 到 128 帧，拒绝空链、单帧和 129 帧', () => {
    for (const n of [0, 1, 2, 128, 129]) {
      const deltas = Array.from({ length: n }, (_, i) => frame(7 + i));
      const result: AccountMutationResult = { revision: 7 + n, delta: null, deltas, refreshed: false };
      expect(isAccountDeltaChain(result.deltas, result.revision, 7)).toBe(n === 2 || n === 128);
    }
  });

  it('按需匹配首版本，始终精确匹配末版本', () => {
    const frames = [frame(2), frame(3)];
    expect(isAccountDeltaChain(frames, 4)).toBe(true);
    expect(isAccountDeltaChain(frames, 4, 2)).toBe(true);
    for (const bad of [0, 1, 3, 5, -1, 2.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(isAccountDeltaChain(frames, 4, bad)).toBe(false);
      expect(isAccountDeltaChain(frames, bad, 2)).toBe(false);
    }
  });

  it('拒绝跳号、乱序、重复、空洞和夹带内部字段的帧', () => {
    const sparse = [frame(2), , frame(3)];
    for (const raw of [null, {}, sparse, [frame(2), frame(3, 5)], [frame(1), frame(3)],
      [frame(4), frame(3)], [frame(3), frame(3)], [frame(2), { ...frame(3), internal: true }]]) {
      expect(isAccountDeltaChain(raw, 4)).toBe(false);
    }
    expect(isAccountDeltaChain([frame(2), frame(3, 5)], 5)).toBe(false);
  });
});
