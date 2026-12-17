import { afterEach, describe, expect, it, vi } from 'vitest';
import { KeepLoginService, type KeepLoginSessionLike, type LoginRow, type LoginStoreLike, type PageSnapshot } from './keepLogin.js';

afterEach(() => { vi.useRealTimers(); });

function page(finalUrl: string, signals: Partial<PageSnapshot>): PageSnapshot {
  return { finalUrl, title: 'Home', text: '', status: 200, complete: true, ...signals };
}

function fixture(siteId = 'example.org', session: Partial<KeepLoginSessionLike> = {}, headless = false) {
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
  const visitTab = vi.fn(async (_profile: string, _url: string, _opts: { signal: AbortSignal }) => page(url, { title: 'Log in', signedIn: false }));
  const suggestRule = vi.fn(async () => null);
  const svc = new KeepLoginService({
    store, visitTab, suggestRule, isHeadlessHost: () => headless,
    isVaultLocked: () => vault.locked,
    listProfiles: () => profiles,
    getSession: profile => ({
      isUserControl: () => false, displayState: () => 'hidden', cdpUrl: async () => profile, ...session,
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

  it('34 次重复通知、无关标签和在途事件不重开，原网址 SPA 登录成功后再查一次', async () => {
    vi.useFakeTimers();
    const account = 'a@example.org';
    let signedIn = false;
    const { svc, add, url, visitTab } = fixture('example.org', {
      runningCdpUrl: () => 'work',
      loadedLoginPage: async () => ({
        finalUrl: url, title: '', status: 200, text: '', startedAt: 1, complete: true, signedIn,
        account: signedIn ? account : '',
      }),
    });
    svc.start();
    const id = add('work', account);
    await svc.action(id, 'open');
    const tab = { targetId: 'login', url };
    const gate = pendingVisit();
    visitTab.mockImplementationOnce(gate.visit);
    svc.observeTabs('work', [tab]);
    await vi.advanceTimersByTimeAsync(1600);
    svc.observeTabs('work', [tab]);
    gate.finish(page(url, { signedIn: false, title: 'Log in' }));
    for (let i = 0; i < 34; i++) {
      svc.observeTabs('work', [tab, { targetId: String(i), url: 'https://unrelated.invalid' }]);
      await vi.advanceTimersByTimeAsync(5410);
    }
    expect(visitTab).toHaveBeenCalledTimes(1);
    signedIn = true;
    visitTab.mockResolvedValueOnce(page(url, { signedIn, account }));
    svc.observeTabs('work', [tab]);
    await vi.advanceTimersByTimeAsync(1600);
    expect(svc.get(id).status).toBe('in');
    svc.observeTabs('work', [{ ...tab, url: url + '/next' }]);
    await vi.advanceTimersByTimeAsync(60000);
    expect(visitTab).toHaveBeenCalledTimes(2);
    svc.stop();
  });

  it('标签元数据不再通知时仍轮询页头身份，页面加载完成后同网址登录可完成', async () => {
    vi.useFakeTimers();
    const account = 'a@example.org';
    let signedIn = false;
    let complete = false;
    const { svc, add, url, visitTab } = fixture('example.org', {
      runningCdpUrl: () => 'work',
      loadedLoginPage: async () => ({
        finalUrl: url, title: '', status: 200, text: '', startedAt: 1, complete, signedIn,
        account: signedIn ? account : '',
      }),
    });
    svc.start();
    const id = add('work', account);
    await svc.action(id, 'open');
    svc.observeTabs('work', [{ targetId: 'login', url }]);
    await vi.advanceTimersByTimeAsync(1700);
    expect(visitTab).not.toHaveBeenCalled();
    complete = true;
    signedIn = true;
    visitTab.mockResolvedValueOnce(page(url, { signedIn, account }));
    await vi.advanceTimersByTimeAsync(2000);
    expect(visitTab).toHaveBeenCalledTimes(1);
    expect(svc.get(id).status).toBe('in');
    svc.stop();
  });

  it('失败后按导航退避，手动再查和新登录尝试均可重试', async () => {
    vi.useFakeTimers();
    const { svc, add, url, visitTab } = fixture();
    svc.start();
    const id = add('work', 'a@example.org');
    await svc.action(id, 'open');
    visitTab.mockRejectedValueOnce(new Error('offline'));
    const tab = { targetId: 'login', url };
    svc.observeTabs('work', [tab]);
    await vi.advanceTimersByTimeAsync(1600);
    svc.observeTabs('work', [{ ...tab, url: url + '/home' }]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(visitTab).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3000);
    expect(visitTab).toHaveBeenCalledTimes(2);
    await svc.checkNow(id);
    await svc.action(id, 'open');
    svc.observeTabs('work', [tab]);
    await vi.advanceTimersByTimeAsync(1600);
    expect(visitTab).toHaveBeenCalledTimes(4);
    svc.stop();
  });

  it.each(['确认', '暂停', '关闭', '过期', '停服'])('%s后放弃在途核验和迟到结果', async mode => {
    vi.useFakeTimers();
    const { svc, add, url, visitTab, rows, store } = fixture();
    svc.start();
    const id = add('work', 'a@example.org');
    await svc.action(id, 'open');
    const gate = pendingVisit();
    visitTab.mockImplementationOnce(gate.visit);
    svc.observeTabs('work', [{ targetId: 'login', url }]);
    await vi.advanceTimersByTimeAsync(1600);
    const options = visitTab.mock.calls[0][2];
    if (mode === '确认') await svc.action(id, 'confirm');
    if (mode === '暂停') {
      rows[0].paused = true;
      svc.onStoreChanged();
    }
    if (mode === '关闭') svc.observeTabs('work', []);
    if (mode === '过期') await vi.advanceTimersByTimeAsync(15 * 60000);
    if (mode === '停服') svc.stop();
    expect(options.signal.aborted).toBe(true);
    gate.finish(page(url, { signedIn: false, title: 'Log in' }));
    await vi.advanceTimersByTimeAsync(10000);
    expect(store.writeLocal).toHaveBeenCalledTimes(mode === '确认' ? 1 : 0);
    svc.stop();
  });

  it.each([false, true])('已关闭实例不因观察启动，仅无界面可按需启动 headless=%s', async headless => {
    vi.useFakeTimers();
    const cdpUrl = vi.fn(async () => 'work');
    const { svc, add, url, visitTab } = fixture('example.org', { runningCdpUrl: () => undefined, cdpUrl }, headless);
    svc.start();
    const id = add('work', 'a@example.org');
    await svc.action(id, 'confirm');
    await svc.action(id, 'open');
    svc.observeTabs('work', [{ targetId: 'login', url }]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(cdpUrl).not.toHaveBeenCalled();
    if (headless) await svc.checkNow(id);
    else {
      await expect(svc.checkNow(id)).rejects.toMatchObject({ code: 'silent_unavailable' });
      expect(svc.get(id).status).toBe('in');
    }
    expect(visitTab).toHaveBeenCalledTimes(headless ? 1 : 0);
    svc.stop();
  });

  it('同站其他标签不会切走观察目标，连续导航最多自动检查五次', async () => {
    vi.useFakeTimers();
    const { svc, add, url, visitTab } = fixture();
    svc.start();
    const id = add('work', 'a@example.org');
    await svc.action(id, 'open');
    const tab = { targetId: 'login', url };
    svc.observeTabs('work', [tab]);
    await vi.advanceTimersByTimeAsync(2000);
    svc.observeTabs('work', [tab, { targetId: 'helper', url }]);
    await vi.advanceTimersByTimeAsync(6000);
    expect(visitTab).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 8; i++) {
      svc.observeTabs('work', [{ ...tab, url: url + '/' + i }]);
      await vi.advanceTimersByTimeAsync(60000);
    }
    expect(visitTab).toHaveBeenCalledTimes(5);
    svc.stop();
  });

  it('接管期间不检查，实例切换后不写旧结果', async () => {
    vi.useFakeTimers();
    let busy = true;
    let endpoint = 'old';
    const { svc, add, url, visitTab, store } = fixture('example.org', {
      isUserControl: () => busy, runningCdpUrl: () => endpoint,
    });
    svc.start();
    const id = add('work', 'a@example.org');
    await svc.action(id, 'open');
    const tab = { targetId: 'login', url };
    svc.observeTabs('work', [tab]);
    await vi.advanceTimersByTimeAsync(2000);
    await expect(svc.checkNow(id)).rejects.toMatchObject({ code: 'browser_busy' });
    expect(visitTab).not.toHaveBeenCalled();
    busy = false;
    const gate = pendingVisit();
    visitTab.mockImplementationOnce(gate.visit);
    svc.observeTabs('work', [tab]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(visitTab).toHaveBeenCalledTimes(1);
    endpoint = 'new';
    gate.finish(page(url, { signedIn: false, title: 'Log in' }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(store.writeLocal).not.toHaveBeenCalled();
    svc.stop();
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
