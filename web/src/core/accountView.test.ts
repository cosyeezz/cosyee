import { describe, expect, it } from 'vitest';
import { ACCOUNT_FAMILIES, DEFAULT_DELEGATE_MAX_RUNS, type AccountSnapshot } from '@cosyee/shared';
import { createAccountSnapshotMock } from '../dev/accountSnapshotMock';
import { accountLists } from './accountView';

describe('accountLists 并发上限', () => {
  it.each([false, true])('六族快照保留生效值，旧列表只映射非默认覆盖（forDisplay=%s）', async (forDisplay) => {
    const mock = createAccountSnapshotMock(new URLSearchParams());
    const snapshot: AccountSnapshot = await (await mock.fetch('/api/accounts/snapshot')).json();
    expect(DEFAULT_DELEGATE_MAX_RUNS).toBe(12);
    for (const family of ACCOUNT_FAMILIES) {
      const row = snapshot.rows.find(r => r.family === family)!;
      expect(row.maxRuns).toBe(12);
      expect(accountLists(snapshot, { forDisplay })[family].list[0].maxRuns).toBeUndefined();
      for (const maxRuns of [4, 13, 12]) {
        const next = { ...snapshot, rows: [{ ...row, maxRuns }] };
        const lists = accountLists(next, { forDisplay });
        expect(lists[family].list[0].maxRuns).toBe(maxRuns === 12 ? undefined : maxRuns);
        expect(accountLists(next, { forDisplay })).toBe(lists);
        expect(next.rows[0].maxRuns).toBe(maxRuns);
      }
      expect(row.maxRuns).toBe(12);
    }
  });
});
