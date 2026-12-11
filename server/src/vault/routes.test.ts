import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHandler, type HttpDeps } from '../http.js';
import { StateStore, Workspaces } from '../workspaces.js';
import { MemoryVaultKeystore } from './keystore.js';
import { VaultService } from './service.js';
import { FakeVaultGitHub } from './testHelpers.js';

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-vault-routes-'));
  tmpDirs.push(d);
  return d;
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    try {
      await cleanups.pop()!();
    } catch {
      // ignore
    }
  }
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

async function startServer() {
  const dir = makeTmpDir();
  const gh = new FakeVaultGitHub();
  const keystore = new MemoryVaultKeystore();
  const vault = new VaultService({
    dir: () => path.join(dir, 'vault'),
    keystore,
    fetch: gh.fetch,
    getToken: async () => 'fake-token',
    autoDiscover: false,
    debounceMs: 60_000,
    intervalMs: 60 * 60 * 1000,
    snapshotIntervalMs: 60 * 60 * 1000,
  });
  cleanups.push(() => vault.dispose());

  await vault.setupBegin();
  await vault.setupConfirm(true);

  const sessionToken = 'session-tok-vault-test';
  const agentToken = 'agent-tok-vault-test';
  const store = new StateStore(path.join(dir, 'state.json'));
  let port = 0;

  const handler = createHandler({
    port: () => port,
    version: '0.0.0',
    webDist: null,
    workspaces: new Workspaces(store),
    store,
    sessions: {} as HttpDeps['sessions'],
    manager: { runningCount: () => 0 } as unknown as HttpDeps['manager'],
    account: { get: async () => null },
    usage: { get: async () => null },
    previews: {} as HttpDeps['previews'],
    pins: {} as HttpDeps['pins'],
    trash: {} as HttpDeps['trash'],
    pricing: { table: () => ({ source: 'builtin', updatedAt: '', fetchedAt: 0, models: [] }) },
    authToken: sessionToken,
    agentToken,
    vault,
  } as HttpDeps);

  const srv = http.createServer((req, res) => void handler(req, res));
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  port = (srv.address() as AddressInfo).port;
  cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));

  const call = async (
    method: string,
    urlPath: string,
    opts: { body?: unknown; headers?: Record<string, string>; useAgent?: boolean; noAuth?: boolean } = {},
  ) => {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (!opts.noAuth) {
      if (opts.useAgent) {
        headers['x-cosyee-agent-token'] = agentToken;
      } else {
        headers['x-cosyee-token'] = sessionToken;
      }
    }
    if (opts.body !== undefined) {
      headers['content-type'] = 'application/json';
    }
    const r = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
      method,
      headers,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
    const text = await r.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      json = { raw: text };
    }
    return { status: r.status, json, raw: text };
  };

  return { call, vault, sessionToken, agentToken };
}

describe('vault/routes (真实 HTTP 鉴权与接口)', () => {
  it('reveal 与写入 🔒 敏感值拒绝 agent 令牌及非 same-origin 请求，仅 session + same-origin 放行', async () => {
    const { call, sessionToken, agentToken } = await startServer();

    // 1. 写入 🔒 值不带 Sec-Fetch-Site → 403
    const noOrigin = await call('POST', '/api/vault/items', {
      body: {
        id: 'sec-1',
        f: { title: 'GitHub' },
        t: { login: true, otp: true },
        p: { 'login.username': 'alice' },
        secrets: { 'login.password': 'P@ss123', 'otp.secret': 'JBSWY3DPEHPK3PXP' },
      },
    });
    expect(noOrigin.status).toBe(403);

    // 2. 写入 🔒 值带 cross-site → 403
    const crossSite = await call('POST', '/api/vault/items', {
      headers: { 'sec-fetch-site': 'cross-site' },
      body: {
        id: 'sec-1',
        f: { title: 'GitHub' },
        t: { login: true },
        secrets: { 'login.password': 'P@ss123' },
      },
    });
    expect(crossSite.status).toBe(403);

    // 3. 写入 🔒 值带 session + same-origin → 200
    const created = await call('POST', '/api/vault/items', {
      headers: { 'sec-fetch-site': 'same-origin' },
      body: {
        id: 'sec-1',
        f: { title: 'GitHub' },
        t: { login: true, otp: true },
        p: { 'login.username': 'alice' },
        secrets: { 'login.password': 'P@ss123', 'otp.secret': 'JBSWY3DPEHPK3PXP' },
      },
    });
    expect(created.status).toBe(201);
    expect(created.raw).not.toContain('P@ss123');
    expect(created.raw).not.toContain('JBSWY3DPEHPK3PXP');
    expect(created.raw).not.toContain('vf1:');

    // 4. 列表与详情接口绝不返回 🔒 明文，仅返回 { has: true }
    const listRes = await call('GET', '/api/vault/items?q=2FA');
    expect(listRes.status).toBe(200);
    expect(listRes.raw).not.toContain('P@ss123');
    expect(listRes.raw).not.toContain('JBSWY3DPEHPK3PXP');
    const items = listRes.json.items as Array<{ id: string; params: Record<string, unknown> }>;
    expect(items.map((i) => i.id)).toEqual(['sec-1']);
    expect(items[0]?.params['otp.secret']).toEqual({ has: true });

    // 5. reveal 带单独 agent token → 被 HTTP 闸门拒绝（/api/vault 不在 AGENT_ROUTE_PREFIXES，401 或 403）
    const revAgentOnly = await call('POST', '/api/vault/items/sec-1/reveal', {
      useAgent: true,
      headers: { 'sec-fetch-site': 'same-origin' },
      body: { key: 'otp.secret' },
    });
    expect([401, 403]).toContain(revAgentOnly.status);

    // 6. reveal 同时带 session token 与合法 agent token → authKind 被标为 'agent'，必须 403
    const revBoth = await call('POST', '/api/vault/items/sec-1/reveal', {
      headers: {
        'x-cosyee-token': sessionToken,
        'x-cosyee-agent-token': agentToken,
        'sec-fetch-site': 'same-origin',
      },
      body: { key: 'otp.secret' },
    });
    expect(revBoth.status).toBe(403);

    // 7. reveal 带 session token 但无 Sec-Fetch-Site → 403
    const revNoFetchSite = await call('POST', '/api/vault/items/sec-1/reveal', {
      body: { key: 'otp.secret' },
    });
    expect(revNoFetchSite.status).toBe(403);

    // 8. reveal 带 session token + Sec-Fetch-Site: same-origin → 200 返回明文
    const revOk = await call('POST', '/api/vault/items/sec-1/reveal', {
      headers: { 'sec-fetch-site': 'same-origin' },
      body: { key: 'otp.secret' },
    });
    expect(revOk.status).toBe(200);
    expect(revOk.json.value).toBe('JBSWY3DPEHPK3PXP');
  });

  it('items 乐观锁 409、types 增改、tags 增删、trash 恢复、history 与 /api/collab/info vault:2', async () => {
    const { call } = await startServer();

    // /api/collab/info 返回 vault: 2
    const info = await call('GET', '/api/collab/info');
    expect(info.status).toBe(200);
    expect(info.json.vault).toBe(2);

    // types 列表与自定义类型增改
    const typesRes = await call('GET', '/api/vault/types');
    expect(typesRes.status).toBe(200);
    expect((typesRes.json.types as Array<{ key: string }>).length).toBe(4);

    const newType = await call('POST', '/api/vault/types', {
      body: {
        key: 'license',
        label: '软件许可',
        params: [{ key: 'product', label: '产品', kind: 'text' }],
      },
    });
    expect(newType.status).toBe(201);

    const patchType = await call('PATCH', '/api/vault/types/license', {
      body: { addParams: [{ key: 'serial', label: '序列号', kind: 'secret' }] },
    });
    expect(patchType.status).toBe(200);

    // tags 增删
    const putTag = await call('PUT', `/api/vault/tags/${encodeURIComponent('工作')}`, {
      body: { kind: 'group', label: '工作', sort: 1 },
    });
    expect(putTag.status).toBe(200);
    const listTags = await call('GET', '/api/vault/tags');
    expect((listTags.json.tags as Array<{ name: string }>).map((t) => t.name)).toContain('工作');

    // 创建条目并测试乐观锁 409
    const createItem = await call('POST', '/api/vault/items', {
      body: { id: 'it-1', f: { title: 'V1' }, t: { note: true } },
    });
    expect(createItem.status).toBe(201);

    const conflictPatch = await call('PATCH', '/api/vault/items/it-1', {
      body: { f: { title: 'V2' }, rev: 99 },
    });
    expect(conflictPatch.status).toBe(409);

    const okPatch = await call('PATCH', '/api/vault/items/it-1', {
      body: { f: { title: 'V2' }, rev: 1 },
    });
    expect(okPatch.status).toBe(200);

    // history
    const histRes = await call('GET', '/api/vault/history/it-1');
    expect(histRes.status).toBe(200);
    expect((histRes.json.items as unknown[]).length).toBeGreaterThanOrEqual(1);

    // 删除 → 回收站 → 恢复
    const delConflict = await call('DELETE', '/api/vault/items/it-1?rev=1');
    expect(delConflict.status).toBe(409);

    const delOk = await call('DELETE', '/api/vault/items/it-1?rev=2');
    expect(delOk.status).toBe(200);

    const trashRes = await call('GET', '/api/vault/trash');
    expect((trashRes.json.items as Array<{ id: string }>).map((x) => x.id)).toEqual(['it-1']);

    const restoreRes = await call('POST', '/api/vault/trash/it-1/restore');
    expect(restoreRes.status).toBe(200);

    const getAgain = await call('GET', '/api/vault/items/it-1');
    expect(getAgain.status).toBe(200);
    expect((getAgain.json.item as { title: string }).title).toBe('V2');

    // 删除 tag
    const delTag = await call('DELETE', `/api/vault/tags/${encodeURIComponent('工作')}`);
    expect(delTag.status).toBe(200);
  });
});
