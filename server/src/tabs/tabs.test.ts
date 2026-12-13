import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import { createHandler, type HttpDeps } from '../http.js';
import { MemoryVaultKeystore } from '../vault/keystore.js';
import { VaultService } from '../vault/service.js';
import { FakeVaultGitHub } from '../vault/testHelpers.js';
import { parseCategories, TabsAi } from './ai.js';
import { learn, checkSites, defaults } from './domain.js';
import { Pairings } from './pairing.js';
import { TabsService } from './service.js';

const dirs: string[] = [];
function temp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-tabs-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

it('配对码一次性、第五次错误作废、十分钟到期', () => {
  let now = 0;
  const p = new Pairings(temp(), () => now);
  const first = p.issue();
  expect(first.code).toMatch(/^\d{6}$/);
  expect(p.consume(first.code)).toBe(true);
  expect(p.consume(first.code)).toBe(false);
  const second = p.issue();
  for (let i = 0; i < 5; i++) expect(p.consume('wrong')).toBe(false);
  expect(p.consume(second.code)).toBe(false);
  const third = p.issue();
  now = 600000;
  expect(p.consume(third.code)).toBe(false);
});

it('按注册域排除登录站点、邮箱、内网，读取异常全部拒绝', () => {
  const urls = ['https://a.example.co.uk', 'https://example.org', 'https://mail.qq.com', 'http://10.1.2.3',
    'https://x.corp', 'http://localhost', 'http://[::1]', 'https://x.lan'];
  expect(Object.values(checkSites(urls, () => [...defaults, 'https://b.example.co.uk/login'])))
    .toEqual([false, true, false, false, false, false, false, false]);
  expect(Object.values(checkSites(urls, () => { throw new Error(); }))).not.toContain(true);
});

it('两次快速恢复放宽一档，长期未恢复收紧且同一批只算一次', () => {
  let r = learn(undefined, undefined, 0, 1, true);
  for (const days of [14, 14, null]) {
    r = learn(r.days, r.state, 0, 2, true);
    expect(r.days).toBe(days);
  }
  const month = 30 * 86400000;
  r = learn(14, undefined, 0, month, false);
  expect(r.days).toBe(7);
  expect(learn(7, r.state, 0, month * 2, false).days).toBe(7);
  expect(learn(7, r.state, month, month * 2, false).days).toBe(3);
  expect(learn(3, undefined, 0, month, false).days).toBe(3);
});

it('分类只接受请求中的 id，达到 12 后只能使用已有分类', () => {
  const input = { items: ['a', 'b', 'c'].map(id => ({ id, title: '', url: '' })),
    categories: Array.from({ length: 11 }, (_, i) => String(i)) };
  expect(parseCategories('bad', input)).toEqual({});
  expect(parseCategories('{"a":"新","b":"超限","c":"1","d":"2"}', input)).toEqual({ a: '新', c: '1' });
});

function createFixture() {
  const dir = temp();
  const vault = new VaultService({
    dir: () => path.join(dir, 'vault'), keystore: new MemoryVaultKeystore(),
    fetch: new FakeVaultGitHub().fetch, getToken: async () => 'fake', autoDiscover: false, debounceMs: 60000,
  });
  const runModel = vi.fn(async () => '[{"id":0,"labels":["知识"],"summary":"简述"}]');
  const tabs = new TabsService(dir, vault, new TabsAi({
    getConfig: kind => vault.getSettings().ai[kind], runModel,
  }), async () => 'session');
  const pair = (name: string, email: string | null) => tabs.pair('a'.repeat(32), tabs.pairings.issue().code, name, email);
  return { dir, vault, runModel, tabs, pair };
}

it('同邮箱忽略大小写复用资料并保留原名和有效配对，不同邮箱即使同名也新建', async () => {
  const { vault, tabs, pair } = createFixture();
  try {
    await vault.setupBegin();
    await vault.setupConfirm(true);
    const first = pair('原名', 'User@example.org');
    const second = pair('新名', 'user@EXAMPLE.org');
    expect(second.profileId).toBe(first.profileId);
    expect(second.token).not.toBe(first.token);
    expect(tabs.pairings.authenticate('a'.repeat(32), first.token)).toBe(first.profileId);
    expect(tabs.pairings.list(first.profileId)).toHaveLength(2);
    expect(tabs.profiles()[0].name).toBe('原名');
    for (const binding of tabs.pairings.list(first.profileId)) tabs.pairings.revoke(binding.id);
    expect(pair('原名', 'another@example.org').profileId).not.toBe(first.profileId);
    vault.putItem(first.profileId, { f: { title: '' } });
    expect(pair('补全', 'user@example.org').profileId).toBe(first.profileId);
    expect(vault.getItem(first.profileId)?.title).toBe('补全');
  } finally {
    vault.dispose();
  }
});

it('无邮箱同名且旧配对仍有效时新建，吊销后仅完全同名才复用', async () => {
  const { vault, tabs, pair } = createFixture();
  try {
    await vault.setupBegin();
    await vault.setupConfirm(true);
    const { profileId } = pair('Work', null);
    expect(pair('Work', null).profileId).not.toBe(profileId);
    tabs.pairings.revoke(tabs.pairings.list(profileId)[0].id);
    expect(pair('work', null).profileId).not.toBe(profileId);
    expect(pair('Work', null).profileId).toBe(profileId);
  } finally {
    vault.dispose();
  }
});

it('真实 HTTP 鉴权、锁定后归档、共享与吊销', async () => {
  const { dir, vault, runModel, tabs } = createFixture();
  let port = 0;
  const handler = createHandler({ tabs, authToken: 'session', port: () => port } as HttpDeps);
  const server = http.createServer(handler);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  const origin = 'chrome-extension://' + 'a'.repeat(32);
  const web = { 'x-cosyee-token': 'session' };
  const call = (route: string, headers: Record<string, string>, body?: unknown, method = body ? 'POST' : 'GET') =>
    fetch('http://127.0.0.1:' + port + '/api/' + route, { method, headers, body: JSON.stringify(body) });
  try {
    expect((await call('tabs/pair-code', web, {})).status).toBe(409);
    await vault.setupBegin();
    await vault.setupConfirm(true);
    await vault.setMaster('password', { current: undefined });
    vault.lock();
    expect(vault.unlockStatus(null)).toMatchObject({ masterSet: true, unlocked: false });
    const code = await (await call('tabs/pair-code', web, {})).json();
    const pair = { name: '用户', code: code.code };
    expect((await call('tabs/ext/pair', { origin: 'https://example.org' }, pair)).status).toBe(403);
    const { token, profileId } = await (await call('tabs/ext/pair', { origin }, pair)).json();
    expect(token).toBeTruthy();
    const auth = { origin, 'x-cosyee-ext-token': token };
    expect(new Pairings(dir).authenticate('a'.repeat(32), token)).toBe(profileId);
    expect(fs.readFileSync(path.join(dir, 'tabs', 'pairings.json'), 'utf8')).not.toContain(token);
    for (const headers of [{ ...auth, origin: 'invalid' }, { ...auth, origin: origin.replace(/a+$/, 'b'.repeat(32)) },
      { ...auth, 'x-cosyee-ext-token': 'wrong' }, { origin }]) {
      expect((await call('tabs/ext/settings', headers)).status).toBe(403);
    }
    for (const route of ['vault/items', 'bootstrap', 'tabs/profiles']) {
      expect((await call(route, { ...web, 'x-cosyee-ext-token': token })).status).toBe(403);
    }
    expect((await call('tabs/ext/settings', { ...auth, 'x-forwarded-for': '192.168.1.1' })).status).toBe(403);
    expect((await call('tabs/ext/settings', { origin }, undefined, 'OPTIONS')).status).toBe(403);
    expect((await call('tabs/ext/settings', auth, undefined, 'OPTIONS')).status).toBe(204);
    expect((await call('tabs/ext/settings', auth)).status).toBe(200);
    // Chrome 扩展后台的 GET 不带 Origin：凭令牌放行；配对必须带扩展 Origin。
    expect((await call('tabs/ext/settings', { 'x-cosyee-ext-token': token })).status).toBe(200);
    expect((await call('tabs/ext/settings', { 'x-cosyee-ext-token': 'wrong' })).status).toBe(403);
    expect((await call('tabs/ext/pair', {}, pair)).status).toBe(403);
    vault.putItem('login_test', { t: { login: true }, p: { 'login.url': ['https://login.example.co.uk'] } });
    expect(tabs.check(profileId, ['https://news.example.co.uk']).allowed['https://news.example.co.uk']).toBe(false);
    const item = { title: '标题', url: 'https://example.org', archivedAt: Date.now() + 0.25, lastActiveAt: 1.933, content: '临时正文' };
    const archive = await call('tabs/ext/archive', auth, { items: [item, { ...item, url: 'https://example.net' }] });
    expect(archive.status).toBe(200);
    const { ids } = await archive.json();
    expect(runModel).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(vault.getItem(ids[0]))).not.toContain(item.content);
    expect(vault.unlockStatus(null).unlocked).toBe(false);
    expect(tabs.items(profileId, 'self', '知识').items).toHaveLength(1);
    const read = vi.spyOn(vault, 'listItems').mockImplementationOnce(() => { throw new Error('读取失败'); });
    expect(tabs.check(profileId, [item.url]).allowed[item.url]).toBe(false);
    read.mockRestore();
    const other = tabs.pair('a'.repeat(32), tabs.pairings.issue().code, '乙', null).profileId;
    expect(tabs.items(other, 'all').items).toHaveLength(0);
    tabs.update(profileId, { shareTo: [other] });
    expect(tabs.items(other).items).toHaveLength(0);
    expect(tabs.items(other, 'all').items).toHaveLength(2);
    expect(() => tabs.remove(other, ids, false)).toThrow();
    tabs.remove(profileId, ids, false);
    expect(tabs.items(profileId).items).toHaveLength(0);
    runModel.mockRejectedValueOnce(new Error('离线'));
    await tabs.archive(profileId, [item]);
    expect(tabs.items(profileId).items[0].summary).toBe('');
    expect(tabs.items(profileId).items).toHaveLength(1);
    const binding = tabs.pairings.list(profileId)[0];
    await call('tabs/pairings/' + binding.id, web, undefined, 'DELETE');
    expect((await call('tabs/ext/settings', auth)).status).toBe(403);
    const next = await (await call('tabs/pair-code', web, {})).json();
    const renewed = await (await call('tabs/ext/pair', { origin }, { ...pair, code: next.code })).json();
    expect(renewed.profileId).toBe(profileId);
    expect(tabs.items(renewed.profileId).items).toHaveLength(1);
    expect(tabs.items(other, 'all').items).toHaveLength(1);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    vault.dispose();
  }
});
