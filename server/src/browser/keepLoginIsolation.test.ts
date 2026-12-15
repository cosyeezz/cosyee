import { afterEach, describe, expect, it, vi } from 'vitest';
import { KeepLoginService, type LoginRow, type LoginStoreLike, type PageSnapshot } from './keepLogin.js';

afterEach(() => { vi.useRealTimers(); });

function page(finalUrl: string, signals: Partial<PageSnapshot>): PageSnapshot {
  return { finalUrl, title: 'Home', text: '', status: 200, complete: true, ...signals };
}

function fixture(siteId = 'example.org') {
  const url = 'https://' + siteId;
  const rows: LoginRow[] = [];
  const profiles = ['default', 'work'];
  const vault = { locked: false };
  let revision = 0;
  const store: LoginStoreLike = {
    list: () => structuredClone(rows),
    save({ id = 'r' + rows.length, profile = '', localOnly, account = '', verifiedId }) {
      let row = rows.find(r => r.id === id);
      if (!row) {
        row = {
          id, rowId: id, vaultItemId: 'group', siteId, url, account, verifiedId,
          profile, logicalId: '', revision: '', conflict: false, paused: false,
        };
        rows.push(row);
      }
      row.profile = profile;
      if (!localOnly) {
        row.logicalId = profile && 'lg_' + profile;
        row.revision = String(++revision);
      }
      return { ...row };
    },
    writeLocal: vi.fn((id, rev, local) => {
      const row = rows.find(r => r.id === id && r.revision === rev);
      if (row) row.local = structuredClone(local);
    }),
    removeProfile(profile) {
      for (const row of rows) if (row.profile === profile) row.profile = '';
    },
    groups: () => [], saveGroups: groups => groups, migrate: async () => ({}),
    rules: () => [], appendRule() {},
  };
  const visitTab = vi.fn(async (_profile: string) => page(url, { title: 'Log in', signedIn: false }));
  const suggestRule = vi.fn(async () => null);
  const svc = new KeepLoginService({
    store, visitTab, suggestRule,
    isVaultLocked: () => vault.locked,
    listProfiles: () => profiles,
    getSession: profile => ({
      isUserControl: () => false, displayState: () => 'hidden', cdpUrl: async () => profile,
    }),
    scheduler: {
      upsertKeyed: (job, key) => job.id + ':' + key,
      unregister: () => true, pause() {}, resume() {}, reschedule() {},
    },
  });
  function add(profile: string, account: string, verifiedId?: string) {
    return svc.upsert({ url, account, profile, verifiedId }).id;
  }
  return { svc, add, url, rows, profiles, visitTab, suggestRule, vault, store };
}

function pendingVisit() {
  let started!: () => void;
  let finish!: (page: PageSnapshot) => void;
  const sent = new Promise<void>(resolve => { started = resolve; });
  const result = new Promise<PageSnapshot>(resolve => { finish = resolve; });
  return { sent, finish, visit: () => { started(); return result; } };
}

describe('KeepLoginService 逐账号隔离', () => {
  it('Google 六行分别核验，重排不改变绑定和结论，短用户名缺少证据时说明原因', async () => {
    const { svc, add, rows, profiles, visitTab, url } = fixture('google.com');
    const cases = [
      ['alice@gmail.com', 'alice@gmail.com', 'in'],
      ['bob@gmail.com', 'bob@gmail.com', 'in'],
      ['carol@gmail.com', 'other@gmail.com', 'mismatch'],
      ['dave@gmail.com', '', 'out'],
      ['ed', '', 'unknown'],
      ['frank@gmail.com', 'frank@gmail.com', 'in'],
    ];
    const pages = new Map<string, PageSnapshot>();
    const expected = cases.map(([account, actual, status], i) => {
      const profile = 'p' + i;
      profiles.push(profile);
      const id = add(profile, account);
      pages.set(profile, status === 'out'
        ? page('https://accounts.google.com/signin', { title: 'Log in', signedIn: false })
        : page(url, { signedIn: true, account: actual }));
      return { id, account, profile, logicalId: 'lg_' + profile, status, ...(actual && { actual }) };
    });
    visitTab.mockImplementation(async profile => pages.get(profile)!);
    await Promise.all(expected.map(row => svc.checkNow(row.id)));
    expect(visitTab.mock.calls.map(([profile]) => profile).sort()).toEqual([...pages.keys()]);
    rows.reverse();
    for (const row of expected) expect(svc.get(row.id)).toMatchObject(row);
    expect(svc.get(expected[4].id).reason).toContain('未找到当前账号可见标识');
  });

  it('B站只列已登记账号，其他身份退出和新增空身份不影响默认身份', async () => {
    const { svc, add, profiles, visitTab, url } = fixture('bilibili.com');
    const main = add('default', 'main', '1001');
    const alt = add('work', 'alt');
    visitTab.mockImplementation(async profile => page(url,
      profile === 'default' ? { signedIn: true, userId: '1001' } : { title: '登录', text: '请先登录', signedIn: false }));
    await svc.checkNow(main);
    await svc.checkNow(alt);
    const before = svc.list();
    expect(before).toHaveLength(2);
    expect(svc.get(main)).toMatchObject({ profile: 'default', status: 'in' });
    expect(svc.get(alt)).toMatchObject({ profile: 'work', status: 'out' });
    profiles.push('empty');
    expect(svc.list('empty')).toEqual([]);
    expect(svc.list()).toEqual(before);
  });

  it('ChatGPT 工作账号掉线后不显示另一行的身份或倒计时', async () => {
    const { svc, add, visitTab, url } = fixture('chatgpt.com');
    const work = add('work', 'work@example.org');
    const personal = add('default', 'personal@example.org');
    visitTab.mockImplementation(async profile => page(url, {
      signedIn: true, account: profile === 'work' ? 'work@example.org' : 'personal@example.org',
    }));
    expect((await svc.checkNow(work)).status).toBe('in');
    await svc.checkNow(personal);
    visitTab.mockResolvedValueOnce(page(url + '/auth/login', { title: 'Log in', signedIn: false }));
    await svc.checkNow(work);
    const out = svc.get(work);
    expect(out).toMatchObject({ profile: 'work', status: 'out' });
    expect(out.actual).toBeUndefined();
    expect(out.nextAt).toBeUndefined();
    expect(out.nextReason).toContain('手动登录');
    expect(JSON.stringify(out)).not.toMatch(/personal@example\.org|"default"|cookieDays|expiresAt/);
    expect(svc.get(personal)).toMatchObject({ status: 'in', actual: 'personal@example.org' });
  });

  it('仅网址和邮箱可保存，未绑定禁开，人工打开和关闭都不能代替核验', async () => {
    vi.useFakeTimers();
    const { svc, visitTab, url } = fixture();
    const account = 'mail@example.org';
    svc.start();
    try {
      const { id } = svc.upsert({ url, account });
      await expect(svc.action(id, 'open')).rejects.toMatchObject({ code: 'unbound' });
      svc.upsert({ id, profile: 'work' });
      expect(await svc.action(id, 'open')).toEqual({ url, profile: 'work' });
      expect(svc.get(id).status).toBe('unknown');
      expect(visitTab).not.toHaveBeenCalled();
      svc.observeTabs('work', [{ targetId: 'tab', url }]);
      svc.observeTabs('work', []);
      await vi.advanceTimersByTimeAsync(2000);
      expect(svc.get(id).status).not.toBe('in');
      expect(svc.get(id).confirmedAt).toBeUndefined();
      visitTab.mockResolvedValueOnce(page(url, { signedIn: true, account }));
      expect(await svc.checkNow(id)).toMatchObject({ status: 'in', actual: account });
    } finally {
      svc.stop();
    }
  });

  it('同账号并发只访问一次，结束后可重新检查', async () => {
    const { svc, add, visitTab, url } = fixture();
    const account = 'a@example.org';
    const id = add('work', account);
    const gate = pendingVisit();
    visitTab.mockImplementationOnce(gate.visit);
    const first = svc.checkNow(id);
    await gate.sent;
    const second = svc.checkNow(id);
    gate.finish(page(url, { signedIn: true, account }));
    expect((await Promise.all([first, second])).map(r => r.status)).toEqual(['in', 'in']);
    expect(visitTab).toHaveBeenCalledTimes(1);
    await svc.checkNow(id);
    expect(visitTab).toHaveBeenCalledTimes(2);
  });

  it('列表和筛选不访问站点，日常检查即使无法确认也不调用模型', async () => {
    const { svc, add, visitTab, suggestRule, url } = fixture();
    const id = add('work', 'a@example.org');
    expect(svc.list()).toHaveLength(1);
    expect(await svc.listView('work')).toHaveLength(1);
    expect(svc.get(id).status).toBe('unknown');
    expect(visitTab).not.toHaveBeenCalled();
    visitTab.mockResolvedValueOnce(page(url, { signedIn: true }));
    expect((await svc.checkNow(id)).status).toBe('unknown');
    expect((await svc.checkNow(id)).status).toBe('out');
    expect(visitTab).toHaveBeenCalledTimes(2);
    expect(suggestRule).not.toHaveBeenCalled();
  });

  it.each(['换绑', '删除身份后同名重建', '锁定后解锁'])('检查发出后%s，迟到结果不可写入', async change => {
    const { svc, add, visitTab, vault, store, url, profiles } = fixture();
    const account = 'a@example.org';
    const id = add('work', account);
    const gate = pendingVisit();
    visitTab.mockImplementationOnce(gate.visit);
    const checking = svc.checkNow(id);
    await gate.sent;
    if (change === '换绑') {
      svc.upsert({ id, profile: 'default' });
    } else if (change === '删除身份后同名重建') {
      profiles.splice(profiles.indexOf('work'), 1);
      svc.removeProfile('work');
      profiles.push('work');
      await svc.action(id, 'map', { profile: 'work' });
    } else {
      vault.locked = true;
      svc.onVaultLocked();
      expect(svc.list()).toEqual([]);
      await expect(svc.checkNow(id)).rejects.toMatchObject({ code: 'vault_locked' });
      vault.locked = false;
      svc.onVaultUnlocked();
    }
    gate.finish(page(url, { signedIn: true, account }));
    await checking;
    expect(store.writeLocal).not.toHaveBeenCalled();
    expect(svc.get(id)).toMatchObject({
      profile: change === '换绑' ? 'default' : 'work', status: 'unknown', reason: '尚未检查',
    });
  });
});
