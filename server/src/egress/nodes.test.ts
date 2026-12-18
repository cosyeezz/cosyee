import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EngineFault } from '../engine/contract.js';
import {
  downloadSubscription, legacySource, manualNode, parseNodes, proxySpec, publicNode, publicSubscription,
  subscriptionUrl,
} from './nodes.js';

const SECRET_PW = 'SECRET_PW_123';
const SECRET_UUID = 'UUID_SECRET_456';
const SUB_URL = 'https://sub.example/api?token=secret-tok-123456';
const SUB_TOKEN = 'secret-tok-123456';

function yamlWith(nodes: string) {
  return 'proxies:\n' + nodes;
}

async function faultOf(fn: () => Promise<unknown>) {
  try {
    await fn();
  } catch (e) {
    expect(e).toBeInstanceOf(EngineFault);
    return e as EngineFault;
  }
  throw new Error('预期失败但没有抛出');
}

describe('nodes 解析与公开投影', () => {
  let home = '';

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), 'ce-egress-nodes-'));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it('proxySpec 只保留支持的协议和白名单字段，限制大小', () => {
    const proxy = proxySpec({
      type: 'vless', server: 'example.com', port: 443, name: '上游名', 'dialer-proxy': 'other',
      rules: ['MATCH,DIRECT'], listeners: [], uuid: SECRET_UUID, 'reality-opts': { 'public-key': 'pk' }, bogus: 'x',
    });
    expect(proxy).toEqual({
      type: 'vless', server: 'example.com', port: 443, uuid: SECRET_UUID, 'reality-opts': { 'public-key': 'pk' },
    });
    expect(() => proxySpec({ type: 'openvpn', server: 'a.com', port: 1 })).toThrow(EngineFault);
    expect(() => proxySpec({ type: 'socks5', server: 'bad host', port: 1 })).toThrow(EngineFault);
    expect(() => proxySpec({ type: 'socks5', server: 'a.com', port: 70000 })).toThrow(EngineFault);
    expect(() => proxySpec({ type: 'socks5', server: 'a.com', port: 1, password: 'x'.repeat(33_000) })).toThrow(EngineFault);
    expect(proxySpec({ type: 'socks5', server: '2001:db8::1', port: 1080 })).toMatchObject({ server: '2001:db8::1' });
  });

  it('解析 Clash YAML、socks 链接和 base64 分享链接，重复节点去重', () => {
    const rows = parseNodes('sub1', yamlWith(
      `  - name: 节点A\n    type: socks5\n    server: 198.51.100.1\n    port: 1080\n    username: u\n    password: ${SECRET_PW}\n` +
      `  - name: 节点A\n    type: socks5\n    server: 198.51.100.1\n    port: 1080\n    username: u\n    password: ${SECRET_PW}\n` +
      `  - name: 节点B\n    type: ss\n    server: 198.51.100.2\n    port: 8388\n    cipher: aes-128-gcm\n    password: p\n`,
    ), 'subscription', SUB_URL);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ name: '节点A', source: 'subscription', subscriptionId: 'sub1', proxy: { type: 'socks5', server: '198.51.100.1' } });
    expect(rows[0].id).toMatch(/^[0-9a-f]{24}$/);

    const socks = parseNodes('sub2', 'socks5://user:p%40ss@198.51.100.3:1080#%E8%8A%82%E7%82%B9', 'manual');
    expect(socks).toHaveLength(1);
    expect(socks[0].proxy).toMatchObject({ type: 'socks5', server: '198.51.100.3', port: 1080, username: 'user', password: 'p@ss', udp: true });
    expect(socks[0].name).toBe('节点');

    const link = 'trojan://password@example.com:443?sni=example.com#link-node';
    const base64 = Buffer.from(link).toString('base64');
    const fromLinks = parseNodes('sub3', base64, 'subscription');
    expect(fromLinks).toHaveLength(1);
    expect(fromLinks[0]).toMatchObject({ name: 'link-node', proxy: { type: 'trojan', server: 'example.com', port: 443 } });

    expect(() => parseNodes('sub4', 'not a node', 'subscription')).toThrow(EngineFault);
    expect(() => parseNodes('sub4', '', 'subscription')).toThrow(EngineFault);
    expect(() => parseNodes('sub4', yamlWith('  - name: x\n    type: openvpn\n    server: a.com\n    port: 1'), 'subscription')).toThrow(EngineFault);
  });

  it('解析失败不回显带凭据的原文', () => {
    let error: unknown;
    try {
      parseNodes('sub', `proxies:\n  - name: x\n    type: ss\n    server: bad host\n    password: ${SECRET_PW}\n`, 'subscription');
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(EngineFault);
    expect(JSON.stringify((error as EngineFault).error)).not.toContain(SECRET_PW);
  });

  it('manualNode 只接受恰好一条并获得可读名称', () => {
    const entry = manualNode('n1', `socks5://user:${SECRET_PW}@198.51.100.1:1080#origin`, '手动');
    expect(entry).toMatchObject({ id: 'n1', name: '手动', source: 'manual' });
    expect(entry.proxy).toMatchObject({ server: '198.51.100.1', port: 1080 });
    expect(manualNode('n2', `socks5://user:${SECRET_PW}@198.51.100.1:1080#origin`).name).toBe('origin');
    expect(() => manualNode('n3', yamlWith('  - {name: a, type: ss, server: a.com, port: 1}\n  - {name: b, type: ss, server: b.com, port: 2}'))).toThrow(EngineFault);
  });

  it('节点和订阅的公开投影不含密钥、UUID 或订阅地址', () => {
    const rows = parseNodes('sub1', yamlWith(
      `  - name: "node ${SECRET_PW}"\n    type: vless\n    server: 198.51.100.1\n    port: 443\n    uuid: ${SECRET_UUID}\n` +
      `  - name: "嵌套 ${'plugin-secret-789'}"\n    type: ss\n    server: 198.51.100.2\n    port: 8388\n    plugin-opts: { password: plugin-secret-789 }\n` +
      `  - name: "normal"\n    type: socks5\n    server: 2001:db8::1\n    port: 1080\n    username: user\n    password: ${SECRET_PW}\n`,
    ), 'subscription', SUB_URL);
    const json = JSON.stringify(rows.map(publicNode));
    expect(rows).toHaveLength(3);
    expect(json).not.toContain(SECRET_PW);
    expect(json).not.toContain(SECRET_UUID);
    expect(json).not.toContain('plugin-secret-789');
    expect(json).not.toContain('username');
    expect(json).not.toContain('password');
    expect(json).not.toContain('sub.example');
    expect(JSON.parse(json)[0].name).toBe('node ***');
    expect(JSON.parse(json)[1].name).toBe('嵌套 ***');
    expect(JSON.parse(json)[2].address).toBe('[2001:db8::1]:1080');
    expect(JSON.parse(json)[2].name).toBe('normal');
    expect(publicNode(rows[0])).not.toHaveProperty('proxy');

    const sub = publicSubscription({
      id: 's1', name: `订阅 ${SUB_TOKEN} 提供商`, nodeCount: 3, url: SUB_URL, legacyId: 'legacy-s1',
      updatedAt: 10, expiresAt: 20, usedBytes: 30, totalBytes: 40,
    });
    expect(JSON.stringify(sub)).not.toContain(SUB_TOKEN);
    expect(JSON.stringify(sub)).not.toContain(SUB_URL);
    expect(sub).not.toHaveProperty('url');
    expect(sub).not.toHaveProperty('legacyId');
    expect(sub.name).toBe('订阅 *** 提供商');
    expect(publicSubscription({ id: 's2', name: '订阅', nodeCount: 0 }).name).toBe('订阅');
  });

  it('27 个常见节点名 × 4 个订阅 URL 的脱敏矩阵误伤为 0', () => {
    const names = [
      '香港 01', '香港 02', '台湾 03', '日本 04', '新加坡 05', '韩国 06', '美国 07', '英国 08',
      '德国 09', '法国 10', '加拿大 11', '澳大利亚 12', '印度 13', '俄罗斯 14', '泰国 15',
      '流量 0.5x', '剩余 100G', '到期 2025-01-01', '官网 example.com', 'IPLC 专线',
      'Clash 节点', 'Client 节点', 'Subscribe 节点', 'ChatGPT', 'OpenAI', 'Netflix', 'YouTube',
    ];
    const urls = [
      'https://sub.example.com/link/abcdef012345?clash=1',
      'https://sub.example.com/sub?token=abc&flag=1&type=meta',
      'https://u:p@sub.example.com/s/abcdef012345',
      'https://sub.example.com/api/v1/client/subscribe?token=long-token-0123456789abcdef',
    ];
    for (const url of urls) {
      const rows = parseNodes('sub-matrix', yamlWith(names.map((name, index) =>
        `  - name: ${JSON.stringify(name)}\n    type: socks5\n    server: 198.51.100.${index + 1}\n    port: 1080\n`,
      ).join('')), 'subscription', url);
      expect(rows.map(row => row.name), url).toEqual(names);
      expect(rows.map(row => publicNode(row).name), url).toEqual(names);
      expect(publicSubscription({ id: 's1', name: '订阅 1', nodeCount: names.length, url }).name, url).toBe('订阅 1');
    }
  });

  it('名称命中长令牌、密码或 UUID 时只把命中片段替换为 ***', () => {
    const longToken = 'tok_ABCDEF0123456789';
    const uuid = '123e4567-e89b-12d3-a456-426614174000';
    const url = `https://user:${SECRET_PW}@sub.example.com/api/v1/client/subscribe?token=${longToken}`;
    const rows = parseNodes('sub-secret', yamlWith(
      `  - name: "节点 ${longToken}"\n    type: socks5\n    server: 198.51.100.1\n    port: 1080\n` +
        `  - name: "节点 ${SECRET_PW}"\n    type: socks5\n    server: 198.51.100.2\n    port: 1080\n` +
        `  - name: "节点 ${uuid}"\n    type: socks5\n    server: 198.51.100.3\n    port: 1080\n` +
        `  - name: "普通节点"\n    type: socks5\n    server: 198.51.100.4\n    port: 1080\n` +
        `  - name: "node ${SECRET_PW}"\n    type: vless\n    server: 198.51.100.5\n    port: 443\n    uuid: ${uuid}\n`,
    ), 'subscription', url);
    expect(rows.map(row => row.name)).toEqual(['节点 ***', '节点 ***', '节点 ***', '普通节点', 'node ***']);
    const json = JSON.stringify(rows.map(publicNode));
    expect(json).not.toContain(longToken);
    expect(json).not.toContain(SECRET_PW);
    expect(json).not.toContain(uuid);
    expect(publicSubscription({ id: 's1', name: `订阅 ${longToken} 提供商`, nodeCount: rows.length, url }).name)
      .toBe('订阅 *** 提供商');
    expect(publicSubscription({ id: 's2', name: '订阅 1', nodeCount: rows.length, url }).name).toBe('订阅 1');
  });

  it('URL 凭据的原始编码与解码两种形式都被脱敏', () => {
    const raw = 'FAKE%5FTOKEN_123456';
    const decoded = 'FAKE_TOKEN_123456';
    const url = `https://sub.example.com/api?%74oken=${raw}`;
    const rows = parseNodes('sub-enc', yamlWith(
      `  - name: "节点 ${raw}"\n    type: socks5\n    server: 198.51.100.1\n    port: 1080\n` +
        `  - name: "节点 ${decoded}"\n    type: socks5\n    server: 198.51.100.2\n    port: 1080\n` +
        `  - name: "普通节点"\n    type: socks5\n    server: 198.51.100.3\n    port: 1080\n`,
    ), 'subscription', url);
    expect(rows.map(row => row.name)).toEqual(['节点 ***', '节点 ***', '普通节点']);
    const json = JSON.stringify(rows.map(publicNode));
    expect(json).not.toContain(raw);
    expect(json).not.toContain(decoded);
    expect(publicSubscription({ id: 's1', name: `订阅 ${raw} 提供商`, nodeCount: rows.length, url }).name)
      .toBe('订阅 *** 提供商');

    const pathRows = parseNodes('sub-enc-path', yamlWith(
      `  - name: "路径 ${raw}"\n    type: socks5\n    server: 198.51.100.4\n    port: 1080\n`,
    ), 'subscription', `https://sub.example.com/s/${raw}`);
    expect(pathRows[0].name).toBe('路径 ***');
  });

  it('敏感查询键短值脱敏，普通键、结构词与短于阈值不误伤', () => {
    const url = 'https://sub.example.com/sub?token=abc&flag=1&type=meta';
    const names = ['节点 abc', 'flag=1 节点', 'type=meta 节点', '普通节点'];
    const rows = parseNodes('sub-short', yamlWith(names.map((name, i) =>
      `  - name: ${JSON.stringify(name)}\n    type: socks5\n    server: 198.51.100.${i + 1}\n    port: 1080\n`,
    ).join('')), 'subscription', url);
    expect(rows.map(row => row.name)).toEqual(['节点 ***', 'flag=1 节点', 'type=meta 节点', '普通节点']);
    expect(JSON.stringify(rows.map(publicNode))).not.toContain('abc');
    expect(publicSubscription({ id: 's1', name: '订阅 abc 提供商', nodeCount: rows.length, url }).name)
      .toBe('订阅 *** 提供商');

    const thresholdUrl = 'https://user:short@sub.example.com/api?token=ab&password=xy&flag=abc';
    const thresholdNames = ['short 节点', 'user 节点', 'ab 节点', 'xy 节点', 'abc 节点'];
    const thresholdRows = parseNodes('sub-threshold', yamlWith(thresholdNames.map((name, i) =>
      `  - name: ${JSON.stringify(name)}\n    type: socks5\n    server: 198.51.100.${i + 1}\n    port: 1080\n`,
    ).join('')), 'subscription', thresholdUrl);
    expect(thresholdRows.map(row => row.name)).toEqual(thresholdNames);
  });

  it('手动节点的显式名称夹带密钥时经 publicNode 二次脱敏', () => {
    const entry = manualNode('n1', `socks5://user:${SECRET_PW}@198.51.100.1:1080#origin`, `我的 ${SECRET_PW}`);
    expect(entry.name).toContain(SECRET_PW);
    const projected = publicNode(entry);
    expect(projected.name).toBe('我的 ***');
    expect(JSON.stringify(projected)).not.toContain(SECRET_PW);
  });

  it('subscriptionUrl 只接受长度受限的 http(s) 地址，错误不回显地址', () => {
    expect(subscriptionUrl(SUB_URL)).toBe(SUB_URL);
    for (const raw of ['file:///secret', 'ftp://x/y', 'javascript:alert(1)', 'https://' + 'a'.repeat(8200), 'not a url']) {
      let error: unknown;
      try { subscriptionUrl(raw); } catch (e) { error = e; }
      expect(error).toBeInstanceOf(EngineFault);
      expect((error as EngineFault).code).toBe('INVALID_ARGUMENT');
      expect(JSON.stringify((error as EngineFault).error)).not.toContain(SUB_TOKEN);
    }
  });

  it('下载订阅不跟随跳转，限制正文大小并解析用量头', async () => {
    const fetcher = vi.fn(async (_url: string, _init?: RequestInit) => new Response(yamlWith('  - {name: n, type: socks5, server: 198.51.100.1, port: 1080}\n'), {
      headers: {
        'subscription-userinfo': 'upload=100; download=250; total=1000; expire=1900000000',
        'content-type': 'text/yaml',
      },
    }));
    const result = await downloadSubscription(fetcher as unknown as typeof fetch, SUB_URL);
    expect(result).toMatchObject({ totalBytes: 1000, usedBytes: 350, expiresAt: 1900000000000 });
    expect(result.body).toContain('socks5');
    expect(fetcher).toHaveBeenCalledTimes(1);
    const init = fetcher.mock.calls[0][1] as RequestInit;
    expect(init.redirect).toBe('error');
    expect(init.signal).toBeInstanceOf(AbortSignal);

    const large = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 5; i++) controller.enqueue(new Uint8Array(1024 * 1024));
        controller.close();
      },
    });
    const bigFetch = vi.fn(async () => new Response(large));
    const big = await faultOf(() => downloadSubscription(bigFetch as unknown as typeof fetch, SUB_URL));
    expect(big.code).toBe('ENGINE_UNAVAILABLE');

    const badFetch = vi.fn(async () => new Response('denied', { status: 502 }));
    const bad = await faultOf(() => downloadSubscription(badFetch as unknown as typeof fetch, SUB_URL));
    expect(bad.code).toBe('ENGINE_UNAVAILABLE');
  });

  it('只读导入旧代理的节点和订阅，不改原文件，也不依赖旧服务迁移逻辑', async () => {
    const proxyDir = path.join(home, 'proxy');
    await mkdir(proxyDir, { recursive: true });
    const settings = path.join(proxyDir, 'settings.json');
    const localSubs = path.join(proxyDir, 'subscriptions.json');
    const settingsText = JSON.stringify({
      kernel: { subscriptions: [
        { id: 'old-1', name: `旧订阅 ${SUB_TOKEN}`, updatedAt: 123 },
        { id: 'old-2', name: '仅地址订阅' },
        { id: 'old-3', name: '空订阅' },
        { id: 'old-4', name: `节点订阅 ${SECRET_UUID}`, updatedAt: 124 },
      ] },
    });
    const subsText = JSON.stringify({
      'old-1': { url: SUB_URL, body: yamlWith(`  - name: "旧节点 ${SECRET_PW}"\n    type: socks5\n    server: 198.51.100.9\n    port: 1080\n    username: u\n    password: ${SECRET_PW}\n`) },
      'old-2': { url: 'https://sub.example/plain' },
      'old-3': {},
      'old-4': { body: yamlWith(`  - name: "另一个 ${SECRET_UUID}"\n    type: vless\n    server: 198.51.100.10\n    port: 443\n    uuid: ${SECRET_UUID}\n`) },
    });
    await writeFile(settings, settingsText);
    await writeFile(localSubs, subsText);
    const before = {
      files: (await readdir(proxyDir)).sort(),
      settings: await readFile(settings, 'utf8'),
      subs: await readFile(localSubs, 'utf8'),
    };

    const rows = await legacySource(home).list();
    expect(rows).toHaveLength(3);
    const first = rows.find(r => r.subscription.name === '旧订阅 ***')!;
    expect(first.subscription).toMatchObject({
      id: expect.stringMatching(/^legacy-[0-9a-f]{24}$/), legacyId: expect.stringMatching(/^legacy-/),
      url: SUB_URL, nodeCount: 1, updatedAt: 123,
    });
    expect(first.nodes).toHaveLength(1);
    expect(first.nodes[0]).toMatchObject({ source: 'imported', name: '旧节点 ***', proxy: { server: '198.51.100.9' } });
    expect(JSON.stringify(first.nodes.map(publicNode))).not.toContain(SECRET_PW);
    expect(JSON.stringify(first.subscription ? publicSubscription(first.subscription) : {})).not.toContain(SUB_URL);

    const onlyUrl = rows.find(r => r.subscription.name === '仅地址订阅')!;
    expect(onlyUrl.nodes).toEqual([]);
    expect(onlyUrl.subscription.nodeCount).toBe(0);
    expect(rows.some(r => r.subscription.name.includes('空订阅'))).toBe(false);
    const fourth = rows.find(r => r.nodes.some(n => n.proxy.server === '198.51.100.10'))!;
    expect(fourth.subscription.name).toBe('节点订阅 ***');
    const publicSubs = JSON.stringify(rows.map(r => publicSubscription(r.subscription)));
    expect(publicSubs).not.toContain(SECRET_PW);
    expect(publicSubs).not.toContain(SECRET_UUID);
    expect(fourth.nodes[0].name).toBe('另一个 ***');
    expect(fourth.subscription.nodeCount).toBe(1);

    expect((await readdir(proxyDir)).sort()).toEqual(before.files);
    expect(await readFile(settings, 'utf8')).toBe(before.settings);
    expect(await readFile(localSubs, 'utf8')).toBe(before.subs);
  });

  it('Vault 模式只调用注入的 get，不读本地订阅密钥文件', async () => {
    const proxyDir = path.join(home, 'proxy');
    await mkdir(proxyDir, { recursive: true });
    await writeFile(path.join(proxyDir, 'settings.json'), JSON.stringify({
      kernel: { subscriptions: [{ id: 'v1', name: 'Vault 订阅' }, { id: 'v2', name: '缺失' }] },
    }));
    await writeFile(path.join(proxyDir, 'subscriptions.json'), '{ 损坏，不应读取');
    const get = vi.fn((id: string) => id === 'v1' ? {
      url: SUB_URL,
      body: yamlWith('  - name: v\n    type: socks5\n    server: 198.51.100.11\n    port: 1080\n'),
    } : null);
    const rows = await legacySource(home, { get }).list();
    expect(get).toHaveBeenCalledWith('v1');
    expect(get).toHaveBeenCalledWith('v2');
    expect(rows).toHaveLength(1);
    expect(rows[0].subscription.url).toBe(SUB_URL);

    let error: unknown;
    try { await legacySource(home).list(); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(EngineFault);
    expect((error as EngineFault).code).toBe('INTERNAL');
  });
});
