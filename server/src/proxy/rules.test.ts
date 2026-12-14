import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createRouteMatcher, ProxyGateway } from './gateway.js';
import { parseRules, RulesManager } from './rules.js';
import { defaultProxySettings, mergeSettings, normalizeSettings } from './settings.js';
import { connectDirect } from './upstream.js';

const base = Array.from({ length: 10000 }, (_, i) => i + '.test').join('\n');
const cidrs = Array.from({ length: 1000 }, (_, i) => '2001:db8:' + i.toString(16) + '::/48').join('\n');

it('域名后缀、精确、属性和跳过计数', () => {
  const index = parseRules('cnDomains', base + '\nplain.cn # note\ndomain:a.cn:@cn\nfull:b.cn @cn\nregexp:x\nkeyword:x\ninclude:x\n# skip');
  expect(index).toMatchObject({ count: 10003, skipped: 3 });
  for (const host of ['plain.cn', 'x.PLAIN.cn.', 'a.cn', 'www.a.cn', 'b.cn']) expect(index.match(host)).toBe(true);
  for (const host of ['xa.cn', 'sub.b.cn', 'x']) expect(index.match(host)).toBe(false);
  for (const id of ['ads', 'cnDomains', 'cnIp'] as const) expect(() => parseRules(id, '')).toThrow('条数不足');
});

it('IPv4、IPv6、嵌套区间与非法行', () => {
  const index = parseRules('cnIp', cidrs + '\n114.0.0.0/8\n114.0.0.1/32');
  for (const host of ['114.0.0.0', '114.255.255.255', '[2001:db8:2::1]']) expect(index.match(host)).toBe(true);
  for (const host of ['115.0.0.0', '2001:db9::', 'www.test']) expect(index.match(host)).toBe(false);
  for (const bad of ['8.8.8.8', '::/129', '1.2.3.4/8/8']) expect(() => parseRules('cnIp', cidrs + '\n' + bad)).toThrow('CIDR');
});

it('设置校验和分流优先级', () => {
  const d = defaultProxySettings();
  expect(normalizeSettings({ rules: { ads: 'true' } }).rules).toEqual(d.rules);
  for (const patch of [{ rules: { ads: 1 } }, { rules: null }, { proxyDomains: [1] }, { blockDomains: ['a/b'] }]) {
    expect(() => mergeSettings(d, patch)).toThrow();
  }
  const settings = mergeSettings(d, {
    mode: 'system', proxyDomains: ['localhost', 'P.cn.'], blockDomains: ['p.cn', 'block.cn'],
    directDomains: ['block.cn', 'ad.cn', 'custom.org'], rules: { ads: true },
  });
  const rules = { match: (id: string, host: string) => id === 'ads' ? host === 'ad.cn' : host.endsWith('.cn') };
  const matcher = createRouteMatcher(settings, rules);
  expect(['localhost', 'x.p.cn', 'block.cn', 'ad.cn', 'custom.org', 'a.cn', 'other.org'].map(matcher.decide))
    .toEqual(['direct', 'proxy', 'block', 'block', 'direct', 'direct', 'proxy']);
  expect(createRouteMatcher(d, rules).decide('ad.cn')).toBe('direct');
});

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'proxy-rules-'));
  dirs.push(dir);
  const settings = { ...defaultProxySettings(), mode: 'system' as const };
  settings.rules.cnIp = false;
  let data = base + '\nexample.test';
  let corrupt = false;
  const fetch = vi.fn(async (url: string | URL | Request) => {
    if (String(url).endsWith('direct-list.txt')) return new Response(data);
    const digest = 'sha256:' + createHash('sha256').update(corrupt ? '' : data).digest('hex');
    return Response.json({ tag_name: '20261213', assets: [{ name: 'direct-list.txt', digest }] });
  });
  const deps = { dir, fetch, settings: () => settings.rules, gatewayPort: () => null, onChange: () => {} };
  return { deps, settings, change: (text: string, bad = false) => { data = text; corrupt = bad; } };
}

it('合并更新，坏摘要与过短文件均保留内存和磁盘规则', async () => {
  const { deps, change } = fixture();
  const rules = new RulesManager(deps);
  const update = () => rules.update({ manual: true });
  await Promise.all([update(), update()]);
  expect(deps.fetch).toHaveBeenCalledTimes(2);
  rules.refreshDue();
  expect(rules.view().updating).toBe(false);
  change(base, true);
  await expect(update()).rejects.toThrow('SHA256');
  change('short.cn');
  await expect(update()).rejects.toThrow('条数不足');
  expect(rules.match('cnDomains', 'example.test')).toBe(true);
  const loaded = new RulesManager(deps);
  loaded.load();
  expect(loaded.match('cnDomains', 'example.test')).toBe(true);
  expect(loaded.view().lastError).toContain('条数不足');
});

it('自动更新不回退系统代理，手动无代理时失败', async () => {
  const { deps } = fixture();
  const readSystemProxy = vi.fn(async () => null);
  const rules = new RulesManager({ ...deps, fetch: undefined, readSystemProxy });
  await expect(rules.update({ manual: false })).rejects.toThrow('没有可用的出网路径');
  expect(readSystemProxy).not.toHaveBeenCalled();
  await expect(rules.update({ manual: true })).rejects.toThrow('没有可用的出网路径');
  expect(readSystemProxy).toHaveBeenCalledOnce();
});

it('关闭自动更新后，开启新集仍立即拉取，满 24 小时才自动刷新', async () => {
  const { deps, settings } = fixture();
  const rules = new RulesManager(deps);
  settings.rules.autoUpdate = false;
  rules.refreshDue();
  expect(deps.fetch).not.toHaveBeenCalled();
  rules.refreshDue({ ...settings.rules, cnDomains: false });
  expect(rules.view().updating).toBe(true);
  await rules.update({ manual: false });
  settings.rules.autoUpdate = true;
  const now = rules.view().sets[0]!.updatedAt!;
  const clock = vi.spyOn(Date, 'now');
  try {
    clock.mockReturnValue(now + 86_399_999);
    rules.refreshDue();
    expect(rules.view().updating).toBe(false);
    clock.mockReturnValue(now + 86_400_000);
    rules.refreshDue();
    expect(rules.view().updating).toBe(true);
    await rules.update({ manual: false });
    expect(deps.fetch).toHaveBeenCalledTimes(4);
  } finally { clock.mockRestore(); }
});

it('规则更新后回收失去授权的直连隧道', async () => {
  const { deps, settings, change } = fixture();
  const rules = new RulesManager({ ...deps, onChange: () => gw.revokeDisallowedDirect() });
  const gw: ProxyGateway = new ProxyGateway({
    route: () => ({ mode: settings.mode, matcher: createRouteMatcher(settings, rules), upstream: null }),
    connectDirect: (_, port) => connectDirect('127.0.0.1', port),
  });
  const origin = net.createServer().listen(0, '127.0.0.1');
  await once(origin, 'listening');
  await gw.listen(0);
  const client = net.connect(gw.port!, '127.0.0.1');
  try {
    await rules.update({ manual: true });
    const port = (origin.address() as net.AddressInfo).port;
    client.write('CONNECT example.test:' + port + ' HTTP/1.1\r\nHost: example.test\r\n\r\n');
    await once(client, 'data');
    expect(gw.directSockets()[0]?.reason).toBe('ruleset');
    change(base);
    const closed = once(client, 'close');
    await rules.update({ manual: true });
    await closed;
    expect(gw.directSockets()).toEqual([]);
  } finally {
    client.destroy();
    await gw.close();
    origin.close();
  }
});
