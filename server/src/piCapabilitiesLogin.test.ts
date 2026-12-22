import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PI_CUSTOM_PROVIDER, type AccountLogin } from '@cosyee/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PiAccounts } from './accounts/pi.js';
import { PI_CAPABILITIES_FILE, PI_MODELS_BACKUP_FILE, readPiCapabilities, readPiCustomRange } from './accounts/pi-status.js';
import type { PiInfo } from './delegate/pi.js';
import { StateStore } from './workspaces.js';

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
async function until(fn: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('timeout');
    await tick(5);
  }
}

function jsonResponse(body: unknown, o: { status?: number; redirected?: boolean; url?: string } = {}) {
  const status = o.status ?? 200;
  return {
    ok: status >= 200 && status < 300,
    status,
    redirected: o.redirected ?? false,
    url: o.url ?? '',
    headers: { get: () => null },
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

let tmp: string;
const stores: StateStore[] = [];
const accounts: PiAccounts[] = [];
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-pi-caps-login-'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const acc of accounts.splice(0)) {
    try { acc.dispose(); } catch { /* ignore */ }
  }
  for (const store of stores.splice(0)) {
    await store.idle();
    store.closeAccounts();
  }
  for (let i = 0; i < 5; i++) {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
      return;
    } catch {
      await tick(50);
    }
  }
});

function setup(o: { fetchModels?: (baseUrl: string, apiKey: string) => Promise<unknown> } = {}) {
  const store = new StateStore(path.join(tmp, 'state.json'));
  stores.push(store);
  const root = path.join(tmp, 'pi-accounts');
  fs.mkdirSync(root, { recursive: true });
  const info: PiInfo = {
    rawPath: '/g/pi',
    cliJs: path.join(tmp, 'g', 'dist', 'cli.js'),
    pkgRoot: path.join(tmp, 'g'),
    installKind: 'npm',
  };
  const acc = new PiAccounts({
    store,
    accountsRoot: () => root,
    resolvePi: () => info,
    fetchModels: o.fetchModels,
    baseEnv: { PATH: process.env.PATH ?? '' },
  });
  acc.init();
  accounts.push(acc);
  return { acc, store };
}

async function waitLogin(acc: PiAccounts): Promise<AccountLogin> {
  await until(() => {
    const st = acc.list().login?.status;
    return st === 'done' || st === 'failed';
  });
  const st = acc.list().login!;
  return acc.getLogin(st.loginId);
}

describe('PiAccounts：自定义接口能力与模型范围', () => {
  it('重登数据库提交失败时同时恢复凭据、模型和能力目录，不改变账号代次', async () => {
    const { acc, store } = setup({ fetchModels: async () => [{ id: 'm1', levels: ['low', 'high'], defaultEffort: 'high' }] });
    acc.startLogin({ method: 'custom', baseUrl: 'https://gw.example.com/v1', apiKey: 'mock-old' });
    expect((await waitLogin(acc)).status).toBe('done');
    const { id, dir } = store.state.piAccounts.list[0]!;
    const files = () => ['auth.json', 'models.json', PI_CAPABILITIES_FILE].map(name => fs.readFileSync(path.join(dir, name)));
    const before = files();
    const write = vi.spyOn(store.accountDb, 'write').mockImplementationOnce(() => { throw new Error('mock commit'); });
    acc.startLogin({ method: 'custom', accountId: id, apiKey: 'mock-new', models: 'changed' });
    expect(await waitLogin(acc)).toMatchObject({ status: 'failed', error: '更新登录凭据失败' });
    expect(write).toHaveBeenCalledOnce();
    expect(files()).toEqual(before);
    expect(acc.accountFor(id)).toMatchObject({ id, dir, generation: 1 });
    expect(readPiCapabilities(dir).m1?.defaultEffort).toBe('high');
  });

  it('新账号：默认走同源 /models?client_version=1，写入能力且不把 ultra 冒充原生', async () => {
    const capabilityBody = {
      models: [
        {
          slug: 'm1',
          supported_reasoning_levels: [
            { effort: 'none', description: '关' },
            { effort: 'low', description: '低' },
            { effort: 'high', description: '高' },
            { effort: 'ultra', description: '更高' },
          ],
          default_reasoning_level: 'high',
        },
        { slug: 'm2', supported_reasoning_levels: ['medium'] },
      ],
    };
    const fetchMock = vi.fn(async (url: string | URL, _init?: RequestInit) => {
      if (String(url).includes('client_version=1')) return jsonResponse(capabilityBody);
      return jsonResponse({ object: 'list', data: [{ id: 'm1' }, { id: 'm2' }] });
    });
    vi.stubGlobal('fetch', fetchMock);
    const { acc, store } = setup();
    acc.startLogin({ method: 'custom', baseUrl: 'https://gw.example.com/v1/', apiKey: 'sk-new', label: '自定义' });
    const login = await waitLogin(acc);
    expect(login.status).toBe('done');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const calls = fetchMock.mock.calls.map(([url, init]) => ({ url: String(url), init: init as RequestInit }));
    expect(calls.map((c) => c.url).sort()).toEqual([
      'https://gw.example.com/v1/models',
      'https://gw.example.com/v1/models?client_version=1',
    ]);
    for (const c of calls) {
      expect((c.init.headers as Record<string, string>).authorization).toBe('Bearer sk-new');
      expect(c.init.redirect).toBe('error');
    }

    const stored = store.state.piAccounts.list[0]!;
    expect(stored).toMatchObject({ provider: PI_CUSTOM_PROVIDER, baseUrl: 'https://gw.example.com', authType: 'custom' });
    const raw = JSON.parse(fs.readFileSync(path.join(stored.dir, 'models.json'), 'utf8'));
    expect(raw.providers[PI_CUSTOM_PROVIDER].baseUrl).toBe('https://gw.example.com/v1');
    const models = raw.providers[PI_CUSTOM_PROVIDER].models;
    expect(models.map((m: any) => m.id)).toEqual(['m1', 'm2']);
    expect(models[0]).toMatchObject({ id: 'm1', reasoning: true });
    expect(models[0].thinkingLevelMap).toEqual({ off: 'none', minimal: null, low: 'low', medium: null, high: 'high' });
    expect(models[0].thinkingLevelMap).not.toHaveProperty('ultra');
    expect(models[1]).toMatchObject({ id: 'm2', reasoning: true });
    expect(readPiCapabilities(stored.dir)).toEqual({
      m1: {
        levels: ['none', 'low', 'high', 'ultra'],
        defaultEffort: 'high',
        effortDescriptions: { none: '关', low: '低', high: '高', ultra: '更高' },
      },
      m2: { levels: ['medium'] },
    });
    expect(fs.existsSync(path.join(stored.dir, PI_CAPABILITIES_FILE))).toBe(true);
    expect(fs.readFileSync(path.join(stored.dir, 'models.json'), 'utf8')).not.toContain('sk-new');
    expect(readPiCustomRange(stored.dir)).toBe('auto');
    // 新账号首次登录没有旧 models.json，不产生旧账号备份
    expect(fs.existsSync(path.join(stored.dir, PI_MODELS_BACKUP_FILE))).toBe(false);
  });

  it('指定模型范围：只保存指定模型并合并对应能力；能力拉取失败不挡登录', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({
      models: [
        { slug: 'x1', supported_reasoning_levels: ['high'], default_reasoning_level: 'high' },
        { slug: 'x2', supported_reasoning_levels: [{ effort: 'low', description: '低' }] },
        { slug: 'x3', supported_reasoning_levels: ['medium'] },
      ],
    }));
    vi.stubGlobal('fetch', fetchMock);
    const { acc, store } = setup();
    acc.startLogin({ method: 'custom', baseUrl: 'https://gw.example.com/v1', apiKey: 'sk-1', models: 'x2, x1' });
    expect((await waitLogin(acc)).status).toBe('done');
    let stored = store.state.piAccounts.list[0]!;
    let models = JSON.parse(fs.readFileSync(path.join(stored.dir, 'models.json'), 'utf8')).providers[PI_CUSTOM_PROVIDER].models;
    expect(models.map((m: any) => m.id)).toEqual(['x2', 'x1']);
    expect(models[0].thinkingLevelMap).toMatchObject({ low: 'low' });
    expect(models[1].thinkingLevelMap).toMatchObject({ high: 'high' });
    expect(readPiCapabilities(stored.dir)).toEqual({
      x2: { levels: ['low'], effortDescriptions: { low: '低' } },
      x1: { levels: ['high'], defaultEffort: 'high' },
    });

    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network down'); }));
    acc.startLogin({ method: 'custom', baseUrl: 'https://gw.example.com/v1', apiKey: 'sk-2', models: 'only1' });
    expect((await waitLogin(acc)).status).toBe('done');
    stored = store.state.piAccounts.list[1]!;
    models = JSON.parse(fs.readFileSync(path.join(stored.dir, 'models.json'), 'utf8')).providers[PI_CUSTOM_PROVIDER].models;
    expect(models.map((m: any) => m.id)).toEqual(['only1']);
    expect(models[0].reasoning).toBe(false);
    expect(readPiCapabilities(stored.dir)).toEqual({ only1: { levels: [] } });
  });

  it('重登保留普通/指定范围与旧字段；强刷能力；可省略地址沿用原地址', async () => {
    let body = {
      models: [
        { slug: 'm1', supported_reasoning_levels: ['low'], default_reasoning_level: 'low' },
        { slug: 'm2', supported_reasoning_levels: ['high'], default_reasoning_level: 'high' },
      ],
    };
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(body)));
    const { acc, store } = setup();
    acc.startLogin({ method: 'custom', baseUrl: 'https://gw.example.com/v1', apiKey: 'sk-old' });
    await waitLogin(acc);
    const first = store.state.piAccounts.list[0]!;
    // 手工加的字段要保留
    const modelsPath = path.join(first.dir, 'models.json');
    const raw = JSON.parse(fs.readFileSync(modelsPath, 'utf8'));
    raw.providers[PI_CUSTOM_PROVIDER].models[0].customKeep = 'k1';
    fs.writeFileSync(modelsPath, JSON.stringify(raw, null, 2));

    body = {
      models: [
        { slug: 'm1', supported_reasoning_levels: ['high'], default_reasoning_level: 'high' },
        { slug: 'm2', supported_reasoning_levels: ['low'], default_reasoning_level: 'low' },
        { slug: 'm3', supported_reasoning_levels: ['medium'], default_reasoning_level: 'medium' },
      ],
    };
    // 不传 baseUrl，沿用原地址；普通自动范围重登从普通 /models 取全量（m1,m2,m3），能力目录按 id 合并
    acc.startLogin({ method: 'custom', accountId: first.id, apiKey: 'sk-new' });
    expect((await waitLogin(acc)).status).toBe('done');
    expect(store.state.piAccounts.list).toHaveLength(1);
    expect(store.state.piAccounts.list[0]!.baseUrl).toBe('https://gw.example.com');
    expect(JSON.parse(fs.readFileSync(path.join(first.dir, 'models.json'), 'utf8')).providers[PI_CUSTOM_PROVIDER].baseUrl).toBe('https://gw.example.com/v1');
    let models = JSON.parse(fs.readFileSync(modelsPath, 'utf8')).providers[PI_CUSTOM_PROVIDER].models;
    expect(models.map((m: any) => m.id)).toEqual(['m1', 'm2', 'm3']);
    expect(models[0]).toMatchObject({ id: 'm1', customKeep: 'k1', reasoning: true });
    expect(models[0].thinkingLevelMap).toMatchObject({ high: 'high', low: null });
    expect(models[1].thinkingLevelMap).toMatchObject({ low: 'low', high: null });
    expect(readPiCapabilities(first.dir)).toEqual({
      m1: { levels: ['high'], defaultEffort: 'high' },
      m2: { levels: ['low'], defaultEffort: 'low' },
      m3: { levels: ['medium'], defaultEffort: 'medium' },
    });
    const auth = JSON.parse(fs.readFileSync(path.join(first.dir, 'auth.json'), 'utf8'));
    expect(auth[PI_CUSTOM_PROVIDER].key).toBe('sk-new');

    // 指定新范围：顺序按输入，旧模型字段保留，删掉的模型移除
    acc.startLogin({ method: 'custom', accountId: first.id, baseUrl: 'https://gw.example.com/v1', apiKey: 'sk-newer', models: 'm3, m2' });
    expect((await waitLogin(acc)).status).toBe('done');
    models = JSON.parse(fs.readFileSync(modelsPath, 'utf8')).providers[PI_CUSTOM_PROVIDER].models;
    expect(models.map((m: any) => m.id)).toEqual(['m3', 'm2']);
    expect(models[1]).toMatchObject({ id: 'm2', reasoning: true });
    expect(models[1].thinkingLevelMap).toMatchObject({ low: 'low' });
    expect(models[0]).toMatchObject({ id: 'm3', reasoning: true });
    expect(readPiCapabilities(first.dir)).toEqual({
      m3: { levels: ['medium'], defaultEffort: 'medium' },
      m2: { levels: ['low'], defaultEffort: 'low' },
    });
    expect(readPiCustomRange(first.dir)).toBe('specified');

    // 指定范围重登未填模型：保留 m3,m2，不因普通列表出现 m4 而扩增
    body = {
      models: [
        { slug: 'm2', supported_reasoning_levels: ['high'], default_reasoning_level: 'high' },
        { slug: 'm3', supported_reasoning_levels: ['medium'], default_reasoning_level: 'medium' },
        { slug: 'm4', supported_reasoning_levels: ['low'], default_reasoning_level: 'low' },
      ],
    };
    const scopedFetch = vi.fn(async (_url: string | URL, _init?: RequestInit) => jsonResponse(body));
    vi.stubGlobal('fetch', scopedFetch);
    acc.startLogin({ method: 'custom', accountId: first.id, baseUrl: 'https://gw.example.com/v1', apiKey: 'sk-scoped' });
    expect((await waitLogin(acc)).status).toBe('done');
    expect(scopedFetch.mock.calls.map(([url]) => String(url))).toEqual(['https://gw.example.com/v1/models?client_version=1']);
    models = JSON.parse(fs.readFileSync(modelsPath, 'utf8')).providers[PI_CUSTOM_PROVIDER].models;
    expect(models.map((m: any) => m.id)).toEqual(['m3', 'm2']);
    expect(readPiCapabilities(first.dir)).toEqual({
      m3: { levels: ['medium'], defaultEffort: 'medium' },
      m2: { levels: ['high'], defaultEffort: 'high' },
    });

    // 重登时拉取失败：凭据更新成功，旧范围与旧能力保留
    const capsBefore = fs.readFileSync(path.join(first.dir, PI_CAPABILITIES_FILE), 'utf8');
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('down'); }));
    acc.startLogin({ method: 'custom', accountId: first.id, baseUrl: 'https://gw.example.com/v1', apiKey: 'sk-final' });
    expect((await waitLogin(acc)).status).toBe('done');
    models = JSON.parse(fs.readFileSync(modelsPath, 'utf8')).providers[PI_CUSTOM_PROVIDER].models;
    expect(models.map((m: any) => m.id)).toEqual(['m3', 'm2']);
    expect(fs.readFileSync(path.join(first.dir, PI_CAPABILITIES_FILE), 'utf8')).toBe(capsBefore);
    expect(JSON.parse(fs.readFileSync(path.join(first.dir, 'auth.json'), 'utf8'))[PI_CUSTOM_PROVIDER].key).toBe('sk-final');
  });

  it('注入 fetchModels 返回富结构也能合并能力；注入 string[] 仍兼容', async () => {
    const { acc, store } = setup({
      fetchModels: async () => [{ slug: 'm1', supported_reasoning_levels: ['high'], default_reasoning_level: 'high' }],
    });
    acc.startLogin({ method: 'custom', baseUrl: 'https://gw.example.com/v1', apiKey: 'sk-inject' });
    expect((await waitLogin(acc)).status).toBe('done');
    const stored = store.state.piAccounts.list[0]!;
    const models = JSON.parse(fs.readFileSync(path.join(stored.dir, 'models.json'), 'utf8')).providers[PI_CUSTOM_PROVIDER].models;
    expect(models).toHaveLength(1);
    expect(models[0]).toMatchObject({ id: 'm1', reasoning: true, thinkingLevelMap: { high: 'high' } });
    expect(readPiCapabilities(stored.dir)).toEqual({ m1: { levels: ['high'], defaultEffort: 'high' } });
  });

  it('普通自动列表：普通 /models 全量 28 与能力目录 21 合并，不丢 7 项', async () => {
    const ids = Array.from({ length: 28 }, (_, i) => `full-${String(i + 1).padStart(2, '0')}`);
    const capIds = ids.slice(0, 21);
    const urls: string[] = [];
    const fetchMock = vi.fn(async (url: string | URL) => {
      urls.push(String(url));
      if (String(url).includes('client_version=1')) {
        return jsonResponse({
          models: capIds.map((id, i) => ({
            slug: id,
            supported_reasoning_levels: [{ effort: i % 2 ? 'low' : 'high', description: i % 2 ? '低' : '高' }],
            default_reasoning_level: i % 2 ? 'low' : 'high',
          })),
        });
      }
      return jsonResponse({ object: 'list', data: ids.map((id) => ({ id, object: 'model' })) });
    });
    vi.stubGlobal('fetch', fetchMock);
    const { acc, store } = setup();
    acc.startLogin({ method: 'custom', baseUrl: 'https://gw.example.com/v1', apiKey: 'sk-28' });
    expect((await waitLogin(acc)).status).toBe('done');
    expect(urls.sort()).toEqual([
      'https://gw.example.com/v1/models',
      'https://gw.example.com/v1/models?client_version=1',
    ]);
    const stored = store.state.piAccounts.list[0]!;
    const models = JSON.parse(fs.readFileSync(path.join(stored.dir, 'models.json'), 'utf8')).providers[PI_CUSTOM_PROVIDER].models;
    expect(models.map((m: any) => m.id)).toEqual(ids);
    for (let i = 0; i < 28; i++) {
      expect(models[i].reasoning, `model ${i}`).toBe(i < 21);
      if (i >= 21) expect(models[i]).not.toHaveProperty('thinkingLevelMap');
    }
    const caps = readPiCapabilities(stored.dir);
    expect(Object.keys(caps)).toHaveLength(28);
    expect(caps['full-01']?.levels).toEqual(['high']);
    expect(caps['full-21']?.levels).toEqual(['high']);
    expect(caps['full-02']?.levels).toEqual(['low']);
    expect(caps['full-22']).toEqual({ levels: [] });
    expect(caps['full-28']).toEqual({ levels: [] });
  });

  it('普通兼容接口无能力目录：不同响应也能登录，保留全量且不挡登录', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
      urls.push(String(url));
      if (String(url).includes('client_version=1')) return jsonResponse({ error: 'not found' }, { status: 404 });
      return jsonResponse({ models: [{ id: 'c1' }, { slug: 'c2' }, { id: 'c3' }] });
    }));
    const { acc, store } = setup();
    acc.startLogin({ method: 'custom', baseUrl: 'https://compat.example/v1', apiKey: 'sk-compat' });
    expect((await waitLogin(acc)).status).toBe('done');
    expect(urls.sort()).toEqual([
      'https://compat.example/v1/models',
      'https://compat.example/v1/models?client_version=1',
    ]);
    const stored = store.state.piAccounts.list[0]!;
    const models = JSON.parse(fs.readFileSync(path.join(stored.dir, 'models.json'), 'utf8')).providers[PI_CUSTOM_PROVIDER].models;
    expect(models.map((m: any) => m.id)).toEqual(['c1', 'c2', 'c3']);
    expect(models.every((m: any) => m.reasoning === false)).toBe(true);
    expect(readPiCapabilities(stored.dir)).toEqual({ c1: { levels: [] }, c2: { levels: [] }, c3: { levels: [] } });
    expect(readPiCustomRange(stored.dir)).toBe('auto');
  });

  it('旧账号重登迁移前持久备份原 models.json 单次，不覆盖且不备份密钥文件', async () => {
    const fetchMock = vi.fn(async (url: string | URL) => {
      if (String(url).includes('client_version=1')) {
        return jsonResponse({ models: [{ slug: 'm1', supported_reasoning_levels: ['low'] }] });
      }
      return jsonResponse({ data: [{ id: 'm1' }, { id: 'm2' }] });
    });
    vi.stubGlobal('fetch', fetchMock);
    const { acc, store } = setup();
    acc.startLogin({ method: 'custom', baseUrl: 'https://gw.example.com/v1', apiKey: 'sk-old' });
    await waitLogin(acc);
    const stored = store.state.piAccounts.list[0]!;
    const modelsPath = path.join(stored.dir, 'models.json');
    // 模拟旧账号：没有能力快照，models.json 为旧格式原文
    fs.rmSync(path.join(stored.dir, PI_CAPABILITIES_FILE), { force: true });
    const oldRaw = JSON.parse(fs.readFileSync(modelsPath, 'utf8'));
    oldRaw.providers[PI_CUSTOM_PROVIDER].models[1].legacyField = 'old-keep';
    const oldBytes = JSON.stringify(oldRaw, null, 2);
    fs.writeFileSync(modelsPath, oldBytes);

    acc.startLogin({ method: 'custom', accountId: stored.id, baseUrl: 'https://gw.example.com/v1', apiKey: 'sk-new', models: 'm2,m1' });
    expect((await waitLogin(acc)).status).toBe('done');
    const backupPath = path.join(stored.dir, PI_MODELS_BACKUP_FILE);
    expect(fs.readFileSync(backupPath, 'utf8')).toBe(oldBytes);
    expect(fs.readFileSync(backupPath, 'utf8')).not.toContain('sk-old');
    expect(fs.readFileSync(backupPath, 'utf8')).not.toContain('sk-new');
    expect(fs.existsSync(path.join(stored.dir, 'auth.json.bak'))).toBe(false);
    const migrated = JSON.parse(fs.readFileSync(modelsPath, 'utf8')).providers[PI_CUSTOM_PROVIDER].models;
    expect(migrated.map((m: any) => m.id)).toEqual(['m2', 'm1']);
    expect(migrated[0]).toMatchObject({ id: 'm2', legacyField: 'old-keep' });

    // 再重登不覆盖首次备份
    acc.startLogin({ method: 'custom', accountId: stored.id, baseUrl: 'https://gw.example.com/v1', apiKey: 'sk-newer', models: 'm1' });
    expect((await waitLogin(acc)).status).toBe('done');
    expect(fs.readFileSync(backupPath, 'utf8')).toBe(oldBytes);
    expect(fs.readdirSync(stored.dir).filter((n) => n.endsWith('.bak'))).toEqual([PI_MODELS_BACKUP_FILE]);
  });
});
