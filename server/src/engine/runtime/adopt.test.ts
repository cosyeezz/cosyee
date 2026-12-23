import { afterEach, describe, expect, it } from 'vitest';
import type { EngineAccountInfo } from '@cosyee/shared';
import { resumeSession } from '../consumers/session.js';
import type { AdoptedSession } from '../contract.js';
import { fixture } from './fake-adapter.js';

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

describe('RuntimeRegistry 旧会话认领前账号校验', () => {
  it('账号不存在时认领失败且不残留认领记录，之后用正确账号接管仍能成功', async () => {
    const f = fixture(true);
    cleanups.push(() => f.dispose());

    let legacyAccountId = 'missing-account';
    f.adapter.adopt = async (id): Promise<AdoptedSession | null> => {
      if (id !== 'legacy-sess-1') return null;
      return {
        accountId: legacyAccountId,
        cwd: f.cwd,
        kind: 'delegate',
        model: 'm1',
        native: { kind: 'fake', id: 'native-1' },
      };
    };

    await expect(
      resumeSession(f.registry, 'legacy-sess-1', { type: f.type, accountId: 'missing-account' }, 'delegate'),
    ).rejects.toMatchObject({ code: 'ACCOUNT_NOT_FOUND' });

    // 校验失败后 store 与 handles 都不应残留认领记录
    expect(f.registry.store.get('legacy-sess-1')).toBeUndefined();
    expect(f.registry.peekLocal('legacy-sess-1')).toBeUndefined();

    // 之后改用正确账号再次接管应能成功
    legacyAccountId = 'a';
    const binding = await resumeSession(f.registry, 'legacy-sess-1', { type: f.type, accountId: 'a' }, 'delegate');
    expect(binding.info.sessionId).toBe('legacy-sess-1');
    expect(binding.info.account.accountId).toBe('a');
    expect(f.registry.store.get('legacy-sess-1')?.account.accountId).toBe('a');
  });

  it('账号不可用（disabled / auth-required）时认领失败且不残留认领记录，恢复 ready 后接管成功', async () => {
    const f = fixture(true);
    cleanups.push(() => f.dispose());

    let state: EngineAccountInfo['state'] = 'auth-required';
    const baseAccounts = f.adapter.accounts.bind(f.adapter);
    f.adapter.accounts = async () =>
      (await baseAccounts()).map(a => (a.ref.accountId === 'a' ? { ...a, state } : a));
    f.adapter.adopt = async (id): Promise<AdoptedSession | null> => {
      if (id !== 'legacy-sess-2') return null;
      return {
        accountId: 'a',
        cwd: f.cwd,
        kind: 'chat',
        model: 'm1',
        native: { kind: 'fake', id: 'native-2' },
      };
    };

    await expect(f.registry.session('legacy-sess-2')).rejects.toMatchObject({ code: 'ACCOUNT_UNAVAILABLE' });
    expect(f.registry.store.get('legacy-sess-2')).toBeUndefined();
    expect(f.registry.peekLocal('legacy-sess-2')).toBeUndefined();

    state = 'disabled';
    await expect(f.registry.session('legacy-sess-2')).rejects.toMatchObject({ code: 'ACCOUNT_UNAVAILABLE' });
    expect(f.registry.store.get('legacy-sess-2')).toBeUndefined();

    state = 'ready';
    const session = await f.registry.session('legacy-sess-2');
    expect((await session.info()).account.accountId).toBe('a');
    expect(f.registry.store.get('legacy-sess-2')?.account.accountId).toBe('a');
  });
});
