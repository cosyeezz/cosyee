import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHandler } from '../http.js';
import type { TsStatus } from './cli.js';
import { TailnetApi, TailnetApiError, maskClientId } from './api.js';
import { TailnetNodes } from './nodes.js';

function fakeFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => handler(String(input), init)) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
}

const localStatus: TsStatus = {
  Version: '1.106.1',
  BackendState: 'Running',
  MagicDNSSuffix: 'tail1234.ts.net.',
  Self: {
    ID: 'nSelf',
    HostName: 'mac',
    DNSName: 'mac.tail1234.ts.net.',
    OS: 'macOS',
    TailscaleIPs: ['100.64.0.1'],
    Online: true,
  },
  Peer: {
    a: {
      ID: 'nWin',
      HostName: 'win',
      DNSName: 'win.tail1234.ts.net.',
      OS: 'windows',
      TailscaleIPs: ['100.64.0.2'],
      Online: true,
    },
    b: {
      ID: 'nOld',
      HostName: 'old',
      DNSName: 'old.tail1234.ts.net.',
      OS: 'linux',
      TailscaleIPs: ['100.64.0.4'],
      Online: false,
      LastSeen: '2026-09-01T00:00:00Z',
    },
  },
};

const apiDevicesPayload = {
  devices: [
    {
      id: '1001',
      nodeId: 'nSelf',
      name: 'mac.tail1234.ts.net',
      hostname: 'mac',
      addresses: ['100.64.0.1', 'fd7a::1'],
      os: 'macOS',
      clientVersion: '1.106.1',
      updateAvailable: false,
      connectedToControl: true,
      lastSeen: '2026-12-02T00:00:00Z',
      keyExpiryDisabled: true,
      expires: '0001-01-01T00:00:00Z',
      tags: ['tag:cosyee'],
    },
    {
      id: '1002',
      nodeId: 'nWin',
      name: 'win.tail1234.ts.net',
      hostname: 'win',
      addresses: ['100.64.0.2'],
      os: 'windows',
      clientVersion: '1.104.0',
      updateAvailable: true,
      connectedToControl: true,
      lastSeen: '2026-12-02T00:00:00Z',
      keyExpiryDisabled: false,
      expires: '2027-02-01T00:00:00Z',
      tags: [],
    },
    {
      id: '1003',
      nodeId: 'nOld',
      name: 'old.tail1234.ts.net',
      hostname: 'old',
      addresses: ['100.64.0.4'],
      os: 'linux',
      clientVersion: '1.90.0',
      updateAvailable: true,
      connectedToControl: false,
      lastSeen: '2026-09-01T00:00:00Z',
      keyExpiryDisabled: false,
      expires: '2026-10-01T00:00:00Z',
      tags: [],
    },
    {
      id: '1004',
      nodeId: 'nRecent',
      name: 'recent.tail1234.ts.net',
      hostname: 'recent',
      addresses: ['100.64.0.5'],
      os: 'linux',
      clientVersion: '1.106.0',
      updateAvailable: false,
      connectedToControl: false,
      lastSeen: '2026-11-25T00:00:00Z',
      keyExpiryDisabled: false,
      expires: '2027-01-01T00:00:00Z',
      tags: [],
    },
  ],
};

let tmpDir: string;
let credFile: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-tailnet-api-'));
  credFile = path.join(tmpDir, 'tailnet-oauth.json');
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('TailnetApi', () => {
  it('中继策略使用 HuJSON 与 If-Match，区分无权限、策略冲突和缺少 ETag', async () => {
    let policy = '{ "grants": [/* keep */] }';
    let etag = '"rev1"';
    let failure = 0;
    let writes = 0;
    const fetch = fakeFetch((url, init) => {
      if (url.endsWith('/oauth/token')) return Response.json({ access_token: 'fake-api-token' });
      expect(url).toBe('https://api.tailscale.com/api/v2/tailnet/-/acl');
      const headers = new Headers(init?.headers);
      expect(headers.get('Accept')).toBe('application/hujson');
      if (init?.method === 'GET') return new Response(policy, { headers: { etag } });
      writes++;
      expect(headers.get('Content-Type')).toBe('application/hujson');
      expect(headers.get('If-Match')).toBe(etag);
      if (failure) return new Response('拒绝更新', { status: failure });
      policy = String(init?.body);
      return new Response(policy);
    });
    const api = new TailnetApi({ credFile, fetch });
    const ip = '100.64.0.2';
    expect(await api.setRelayGrant(ip, true)).toMatchObject({ grant: 'no_credential', grantText: expect.stringContaining(ip) });
    await api.saveCred({ clientId: 'k123456CNTRL', clientSecret: 'sec' });
    expect(await api.setRelayGrant(ip, true)).toMatchObject({ grant: 'added' });
    expect(await api.setRelayGrant(ip, true)).toMatchObject({ grant: 'exists' });
    expect(await api.setRelayGrant(ip, false)).toMatchObject({ grant: 'removed' });
    expect(policy).toBe('{ "grants": [/* keep */] }');
    expect(writes).toBe(2);
    failure = 403;
    expect(await api.setRelayGrant(ip, true)).toMatchObject({ grant: 'no_permission', grantText: expect.stringContaining(ip) });
    failure = 412;
    await expect(api.setRelayGrant(ip, true)).rejects.toMatchObject({ code: 'policy_conflict' });
    etag = '';
    await expect(api.setRelayGrant(ip, true)).rejects.toMatchObject({ code: 'missing_etag' });
    expect(writes).toBe(4);
  });

  it('凭据保存校验 token、权限收紧且永不外泄 secret', async () => {
    const secret = 'tskey-client-SUPER_SECRET_VALUE_999';
    const fetch = fakeFetch((url, init) => {
      expect(url).toBe('https://api.tailscale.com/api/v2/oauth/token');
      expect(init?.method).toBe('POST');
      const body = String(init?.body);
      expect(body).toContain('grant_type=client_credentials');
      expect(body).toContain('client_id=k123456CNTRL');
      expect(body).toContain(`client_secret=${encodeURIComponent(secret)}`);
      return Response.json({ access_token: 'tskey-api-tok-1', token_type: 'Bearer', expires_in: 3600 });
    });

    const api = new TailnetApi({ credFile, fetch });
    expect(api.getCredInfo()).toEqual({ configured: false, clientIdHint: '', tags: ['tag:cosyee'] });

    const saved = await api.saveCred({ clientId: 'k123456CNTRL', clientSecret: secret });
    expect(saved).toEqual({
      configured: true,
      clientIdHint: maskClientId('k123456CNTRL'),
      tags: ['tag:cosyee'],
    });
    expect(JSON.stringify(saved)).not.toContain(secret);
    expect(JSON.stringify(api.getCredInfo())).not.toContain(secret);
    expect(fs.existsSync(credFile)).toBe(true);
    if (process.platform !== 'win32') {
      expect(fs.statSync(credFile).mode & 0o777).toBe(0o600);
    }

    api.clearCred();
    expect(fs.existsSync(credFile)).toBe(false);
    expect(api.getCredInfo().configured).toBe(false);
  });

  it('凭据无效时不落盘并返回清晰中文错误', async () => {
    const fetch = fakeFetch(() => Response.json({ error: 'invalid_client', error_description: 'bad secret' }, { status: 401 }));
    const api = new TailnetApi({ credFile, fetch });
    const err = await api.saveCred({ clientId: 'kBad', clientSecret: 'bad-secret-value' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TailnetApiError);
    expect((err as TailnetApiError).status).toBe(401);
    expect((err as TailnetApiError).message).toContain('凭据无效');
    expect((err as TailnetApiError).message).not.toContain('bad-secret-value');
    expect(fs.existsSync(credFile)).toBe(false);
  });

  it('token 缓存到过期前 1 分钟，过期前 1 分钟内自动刷新，并发只换一次', async () => {
    let clock = 1_000_000;
    let tokenSeq = 0;
    const fetch = fakeFetch((url) => {
      if (url.endsWith('/oauth/token')) {
        tokenSeq += 1;
        return Response.json({ access_token: `tok-${tokenSeq}`, expires_in: 300 });
      }
      return Response.json({ devices: [] });
    });

    const api = new TailnetApi({ credFile, fetch, now: () => clock });
    await api.saveCred({ clientId: 'k123456CNTRL', clientSecret: 'sec-1' });
    expect(tokenSeq).toBe(1);

    // 239 秒后（距过期还有 61 秒）：命中缓存
    clock += 239_000;
    await api.listDevices();
    expect(tokenSeq).toBe(1);
    expect(fetch.mock.calls[1]?.[1]?.headers).toMatchObject({ Authorization: 'Bearer tok-1' });

    // 240 秒后（距过期仅剩 60 秒）：触发刷新，且并发调用复用同一次刷新
    clock += 1_000;
    await Promise.all([api.listDevices(), api.listDevices()]);
    expect(tokenSeq).toBe(2);
  });

  it('权限不足与 tag 未在 ACL 声明映射成清晰中文错误', async () => {
    const fetch = fakeFetch((url) => {
      if (url.endsWith('/oauth/token')) return Response.json({ access_token: 'tok', expires_in: 3600 });
      if (url.includes('/tailnet/-/keys')) {
        return Response.json({ message: 'requested tags [tag:cosyee] are invalid or not permitted' }, { status: 400 });
      }
      if (url.includes('/device/1002')) {
        return Response.json({ message: 'insufficient scope' }, { status: 403 });
      }
      return Response.json({ message: 'not found' }, { status: 404 });
    });

    const api = new TailnetApi({ credFile, fetch });
    await api.saveCred({ clientId: 'k123456CNTRL', clientSecret: 'sec' });

    await expect(api.createAuthKey()).rejects.toMatchObject({ status: 400, code: 'invalid_tag' });
    await expect(api.createAuthKey()).rejects.toThrow('tagOwners');
    await expect(api.deleteDevice('1002')).rejects.toMatchObject({ status: 403, code: 'insufficient_scope' });
    await expect(api.deleteDevice('1002')).rejects.toThrow('devices:core');
    await expect(api.deleteDevice('9999')).rejects.toMatchObject({ status: 404, code: 'not_found' });
  });

  it('创建 auth key 自动附带 tags 并返回 tailscale up 加入命令', async () => {
    let capturedBody: unknown = null;
    const fetch = fakeFetch((url, init) => {
      if (url.endsWith('/oauth/token')) return Response.json({ access_token: 'tok', expires_in: 3600 });
      if (url.endsWith('/tailnet/-/keys')) {
        capturedBody = JSON.parse(String(init?.body));
        return Response.json({
          id: 'kAuth1',
          key: 'tskey-auth-abc123',
          created: '2026-12-02T00:00:00Z',
          expires: '2026-12-03T00:00:00Z',
        });
      }
      return Response.json({});
    });

    const api = new TailnetApi({ credFile, fetch });
    await api.saveCred({ clientId: 'k123456CNTRL', clientSecret: 'sec', tags: ['tag:cosyee', 'tag:server'] });
    const res = await api.createAuthKey({ reusable: true, ephemeral: false, preauthorized: true, expirySeconds: 7200 });

    expect(capturedBody).toEqual({
      capabilities: {
        devices: {
          create: {
            reusable: true,
            ephemeral: false,
            preauthorized: true,
            tags: ['tag:cosyee', 'tag:server'],
          },
        },
      },
      expirySeconds: 7200,
      description: 'Cosyee',
    });
    expect(res).toEqual({
      id: 'kAuth1',
      key: 'tskey-auth-abc123',
      created: '2026-12-02T00:00:00Z',
      expires: '2026-12-03T00:00:00Z',
      tags: ['tag:cosyee', 'tag:server'],
      reusable: true,
      ephemeral: false,
      preauthorized: true,
      command: 'tailscale up --auth-key=tskey-auth-abc123',
    });
  });

  it('pruneOfflineDevices 只删除离线超过 N 天且非本机的设备，并记录部分失败', async () => {
    const deletedUrls: string[] = [];
    const nowMs = Date.parse('2026-12-02T00:00:00Z');
    const fetch = fakeFetch((url, init) => {
      if (url.endsWith('/oauth/token')) return Response.json({ access_token: 'tok', expires_in: 3600 });
      if (url.endsWith('/tailnet/-/devices?fields=all')) {
        return Response.json({
          devices: [
            ...apiDevicesPayload.devices,
            {
              id: '1005',
              nodeId: 'nOldFail',
              name: 'old-fail.tail1234.ts.net',
              hostname: 'old-fail',
              addresses: ['100.64.0.6'],
              os: 'linux',
              connectedToControl: false,
              lastSeen: '2026-08-01T00:00:00Z',
            },
          ],
        });
      }
      if (init?.method === 'DELETE') {
        deletedUrls.push(url);
        if (url.endsWith('/device/1005')) return Response.json({ message: 'forbidden' }, { status: 403 });
        return new Response('', { status: 200 });
      }
      return Response.json({});
    });

    const api = new TailnetApi({ credFile, fetch, now: () => nowMs });
    await api.saveCred({ clientId: 'k123456CNTRL', clientSecret: 'sec' });

    const r = await api.pruneOfflineDevices(30, 'nSelf');
    expect(r.days).toBe(30);
    expect(r.deleted).toEqual([{ id: '1003', name: 'old' }]);
    expect(r.failed).toHaveLength(1);
    expect(r.failed[0]).toMatchObject({ id: '1005', name: 'old-fail' });
    expect(deletedUrls).toEqual([
      'https://api.tailscale.com/api/v2/device/1003',
      'https://api.tailscale.com/api/v2/device/1005',
    ]);
  });

  it('mergedDevices 未配置时退回本地 status (managed: false)，配置后合并官方字段', async () => {
    const remoteProbe = { builtin: '1.106.1', cli: true, daemon: null, relayPort: null, os: 'windows' };
    const nodesFetch = fakeFetch((url) => {
      if (url.includes('100.64.0.2:7879')) return Response.json(remoteProbe);
      throw new TypeError('fetch failed');
    });
    const nodes = new TailnetNodes({ readStatus: async () => localStatus, fetch: nodesFetch, localBase: 'http://127.0.0.1:1' });

    const apiFetch = fakeFetch((url) => {
      if (url.endsWith('/oauth/token')) return Response.json({ access_token: 'tok', expires_in: 3600 });
      if (url.endsWith('/tailnet/-/devices?fields=all')) return Response.json(apiDevicesPayload);
      return Response.json({});
    });
    const api = new TailnetApi({ credFile, fetch: apiFetch });

    // 未配置凭据 → managed: false
    const fallback = await api.mergedDevices(nodes);
    expect(fallback.managed).toBe(false);
    expect(fallback.tailnet).toBe('tail1234.ts.net');
    expect(fallback.devices.find((d) => d.self)?.name).toBe('mac');
    expect(fallback.devices.find((d) => d.name === 'win')?.updateAvailable).toBeNull();

    // 配置凭据后 → managed: true，合并官方字段与本地 cosyee / self
    await api.saveCred({ clientId: 'k123456CNTRL', clientSecret: 'sec' });
    const merged = await api.mergedDevices(nodes);
    expect(merged.managed).toBe(true);
    expect(merged.devices[0]).toMatchObject({ id: '1001', nodeId: 'nSelf', self: true, online: true, keyExpiryDisabled: true, updateAvailable: false });
    const win = merged.devices.find((d) => d.id === '1002');
    expect(win).toMatchObject({
      nodeId: 'nWin',
      clientVersion: '1.104.0',
      updateAvailable: true,
      keyExpiryDisabled: false,
      cosyee: remoteProbe,
    });
  });

  it('saveAndVerifyCred 保存凭据、验证设备与临时 auth key，绝不回传 secret 或 key 本体', async () => {
    const secret = 'tskey-client-VERIFY_SECRET_XYZ';
    const authKeySecret = 'tskey-auth-VERIFY_EPHEMERAL_KEY_123';
    let capturedKeyBody: unknown = null;
    const apiFetch = fakeFetch((url, init) => {
      if (url.endsWith('/oauth/token')) return Response.json({ access_token: 'tok', expires_in: 3600 });
      if (url.endsWith('/tailnet/-/devices?fields=all')) return Response.json(apiDevicesPayload);
      if (url.endsWith('/tailnet/-/keys')) {
        capturedKeyBody = JSON.parse(String(init?.body));
        return Response.json({ id: 'kVerify', key: authKeySecret, created: '2026-12-02T00:00:00Z', expires: '2026-12-02T00:01:00Z' });
      }
      return Response.json({});
    });
    const nodes = new TailnetNodes({ readStatus: async () => localStatus, fetch: fakeFetch(() => { throw new TypeError('offline'); }) });
    const api = new TailnetApi({ credFile, fetch: apiFetch });

    const res = await api.saveAndVerifyCred({ clientId: 'k123456CNTRL', clientSecret: secret }, nodes);
    expect(res).toEqual({
      cred: { configured: true, clientIdHint: 'k12345…', tags: ['tag:cosyee'] },
      verify: {
        devices: { ok: true, count: 4 },
        authKey: { ok: true },
      },
    });
    expect(capturedKeyBody).toEqual({
      capabilities: {
        devices: {
          create: {
            reusable: false,
            ephemeral: true,
            preauthorized: false,
            tags: ['tag:cosyee'],
          },
        },
      },
      expirySeconds: 60,
      description: 'cosyee-verify',
    });
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain(authKeySecret);
  });

  it('saveAndVerifyCred 权限不足或 tag 未声明时给出清晰可行动中文提示', async () => {
    const fetchScopeErr = fakeFetch((url) => {
      if (url.endsWith('/oauth/token')) return Response.json({ access_token: 'tok', expires_in: 3600 });
      if (url.includes('/tailnet/-/devices')) return Response.json({ message: 'insufficient scope' }, { status: 403 });
      if (url.includes('/tailnet/-/keys')) return Response.json({ message: 'insufficient scope' }, { status: 403 });
      return Response.json({});
    });
    const api1 = new TailnetApi({ credFile, fetch: fetchScopeErr });
    const res1 = await api1.saveAndVerifyCred({ clientId: 'k123456CNTRL', clientSecret: 'sec-scope' });
    expect(res1.cred.configured).toBe(true);
    expect(res1.verify.devices.ok).toBe(false);
    expect(res1.verify.devices.error).toContain('devices:core');
    expect(res1.verify.authKey.ok).toBe(false);
    expect(res1.verify.authKey.error).toContain('auth_keys');
    expect(JSON.stringify(res1)).not.toContain('sec-scope');

    const fetchTagErr = fakeFetch((url) => {
      if (url.endsWith('/oauth/token')) return Response.json({ access_token: 'tok', expires_in: 3600 });
      if (url.includes('/tailnet/-/devices')) return Response.json(apiDevicesPayload);
      if (url.includes('/tailnet/-/keys')) {
        return Response.json({ message: 'requested tags [tag:cosyee] are invalid or not permitted' }, { status: 400 });
      }
      return Response.json({});
    });
    const api2 = new TailnetApi({ credFile, fetch: fetchTagErr });
    const res2 = await api2.saveAndVerifyCred({ clientId: 'k123456CNTRL', clientSecret: 'sec-tag' });
    expect(res2.verify.devices).toEqual({ ok: true, count: 4 });
    expect(res2.verify.authKey.ok).toBe(false);
    expect(res2.verify.authKey.error).toContain('tagOwners');
    expect(res2.verify.authKey.error).toContain('tag:cosyee');
  });
});

describe('Tailnet HTTP 路由', () => {
  async function startServer(api: TailnetApi, nodes: TailnetNodes, tokens?: { authToken?: string; agentToken?: string }) {
    let boundPort = 0;
    const handler = createHandler({
      port: () => boundPort,
      version: 'test',
      webDist: null,
      workspaces: {} as never,
      sessions: {} as never,
      manager: {} as never,
      account: { get: async () => null },
      usage: { get: async () => null },
      store: {} as never,
      previews: {} as never,
      pins: {} as never,
      trash: {} as never,
      pricing: { table: () => ({ models: {}, defaultModel: '' }) as never },
      tailnetNodes: nodes,
      tailnetApi: api,
      authToken: tokens?.authToken,
      agentToken: tokens?.agentToken,
    });
    const server = http.createServer((req, res) => void handler(req, res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };
    boundPort = addr.port;
    const base = `http://127.0.0.1:${boundPort}`;
    return {
      base,
      close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
  }

  it('覆盖 /api/tailnet/cred、devices、rename(含本机免凭据)、key-expiry、prune、auth-keys', async () => {
    const nowMs = Date.parse('2026-12-02T00:00:00Z');
    const calls: string[] = [];
    const apiFetch = fakeFetch((url, init) => {
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      if (url.endsWith('/oauth/token')) return Response.json({ access_token: 'tok', expires_in: 3600 });
      if (url.endsWith('/tailnet/-/devices?fields=all')) return Response.json(apiDevicesPayload);
      if (url.endsWith('/tailnet/-/keys')) {
        return Response.json({ id: 'k1', key: 'tskey-auth-xyz', created: '2026-12-02T00:00:00Z', expires: '2026-12-03T00:00:00Z' });
      }
      return new Response('', { status: 200 });
    });

    const localRenamed: string[] = [];
    const nodesFetch = fakeFetch((url, init) => {
      if (url.endsWith('/manage/v1/tailnet/rename')) {
        localRenamed.push(JSON.parse(String(init?.body)).name);
        return Response.json({ ok: true });
      }
      throw new TypeError('fetch failed');
    });
    const nodes = new TailnetNodes({ readStatus: async () => localStatus, fetch: nodesFetch, localBase: 'http://127.0.0.1:7879' });
    const api = new TailnetApi({ credFile, fetch: apiFetch, now: () => nowMs });
    const srv = await startServer(api, nodes);

    try {
      const reqJson = async (method: string, p: string, body?: unknown) => {
        const r = await fetch(`${srv.base}${p}`, {
          method,
          headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
        return { status: r.status, json: await r.json() };
      };

      // 1. 未配置凭据时：本机改名仍走本地方式（不需要凭据）
      const selfRename = await reqJson('POST', '/api/tailnet/devices/nSelf/name', { name: 'new-mac' });
      expect(selfRename).toEqual({ status: 200, json: { ok: true } });
      expect(localRenamed).toEqual(['new-mac']);

      // 2. 未配置凭据时 GET /api/tailnet/devices 退回本地 managed: false
      const devUnconf = await reqJson('GET', '/api/tailnet/devices');
      expect(devUnconf.status).toBe(200);
      expect(devUnconf.json.managed).toBe(false);

      // 3. PUT /api/tailnet/cred 保存并永不回传 secret
      const secret = 'tskey-client-TOP_SECRET';
      const putCred = await reqJson('PUT', '/api/tailnet/cred', { clientId: 'k987654CNTRL', clientSecret: secret });
      expect(putCred.status).toBe(200);
      expect(putCred.json).toEqual({ configured: true, clientIdHint: 'k98765…', tags: ['tag:cosyee'] });
      expect(JSON.stringify(putCred.json)).not.toContain(secret);

      const getCred = await reqJson('GET', '/api/tailnet/cred');
      expect(getCred.json).toEqual({ configured: true, clientIdHint: 'k98765…', tags: ['tag:cosyee'] });
      expect(JSON.stringify(getCred.json)).not.toContain(secret);

      // 4. GET /api/tailnet/devices (managed: true)
      const devConf = await reqJson('GET', '/api/tailnet/devices');
      expect(devConf.status).toBe(200);
      expect(devConf.json.managed).toBe(true);
      expect(devConf.json.devices).toHaveLength(4);

      // 5. 远程改名 / key-expiry / 删除 / prune / auth-keys
      expect((await reqJson('POST', '/api/tailnet/devices/1002/name', { name: 'win-new' })).status).toBe(200);
      expect((await reqJson('POST', '/api/tailnet/devices/1002/key-expiry', { disabled: true })).status).toBe(200);
      expect((await reqJson('DELETE', '/api/tailnet/devices/1004')).status).toBe(200);

      const pruned = await reqJson('POST', '/api/tailnet/devices/prune?days=30');
      expect(pruned.status).toBe(200);
      expect(pruned.json.deleted).toEqual([{ id: '1003', name: 'old' }]);

      const authKey = await reqJson('POST', '/api/tailnet/auth-keys', { reusable: true, expirySeconds: 3600 });
      expect(authKey.status).toBe(200);
      expect(authKey.json.command).toBe('tailscale up --auth-key=tskey-auth-xyz');

      // 6. DELETE /api/tailnet/cred
      expect((await reqJson('DELETE', '/api/tailnet/cred')).status).toBe(200);
      expect((await reqJson('GET', '/api/tailnet/cred')).json.configured).toBe(false);

      expect(calls).toContain('POST https://api.tailscale.com/api/v2/device/1002/name');
      expect(calls).toContain('POST https://api.tailscale.com/api/v2/device/1002/key');
      expect(calls).toContain('DELETE https://api.tailscale.com/api/v2/device/1004');
    } finally {
      await srv.close();
    }
  });

  it('POST/GET /api/toolkit/agent/tailnet-cred 鉴权、验证与 save_cred.py 端到端', async () => {
    const secret = 'tskey-client-AGENT_SECRET_777';
    const verifyKey = 'tskey-auth-EPHEMERAL_VERIFY_999';
    const apiFetch = fakeFetch((url) => {
      if (url.endsWith('/oauth/token')) return Response.json({ access_token: 'tok', expires_in: 3600 });
      if (url.endsWith('/tailnet/-/devices?fields=all')) return Response.json(apiDevicesPayload);
      if (url.endsWith('/tailnet/-/keys')) {
        return Response.json({ id: 'kVerify', key: verifyKey, created: '2026-12-02T00:00:00Z', expires: '2026-12-02T00:01:00Z' });
      }
      return Response.json({});
    });
    const nodes = new TailnetNodes({ readStatus: async () => localStatus, fetch: fakeFetch(() => { throw new TypeError('offline'); }) });
    const api = new TailnetApi({ credFile, fetch: apiFetch });
    const srv = await startServer(api, nodes, { authToken: 'web-auth-tok', agentToken: 'agent-tok-123' });

    try {
      // 无令牌被拒
      const noTok = await fetch(`${srv.base}/api/toolkit/agent/tailnet-cred`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientId: 'k123456CNTRL', clientSecret: secret }),
      });
      expect(noTok.status).toBe(403);

      // 错误 agent token 被拒
      const badTok = await fetch(`${srv.base}/api/toolkit/agent/tailnet-cred`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-cosyee-agent-token': 'wrong-tok' },
        body: JSON.stringify({ clientId: 'k123456CNTRL', clientSecret: secret }),
      });
      expect(badTok.status).toBe(403);

      // agent token 不能访问普通 /api/tailnet/cred
      const nonAgent = await fetch(`${srv.base}/api/tailnet/cred`, {
        method: 'GET',
        headers: { 'x-cosyee-agent-token': 'agent-tok-123' },
      });
      expect(nonAgent.status).toBe(403);

      // 正确 agent token 放行并保存+验证，且绝不泄露 secret 与 auth key
      const okRes = await fetch(`${srv.base}/api/toolkit/agent/tailnet-cred`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-cosyee-agent-token': 'agent-tok-123' },
        body: JSON.stringify({ clientId: 'k123456CNTRL', clientSecret: secret }),
      });
      expect(okRes.status).toBe(200);
      const okJson = await okRes.json();
      expect(okJson).toEqual({
        cred: { configured: true, clientIdHint: 'k12345…', tags: ['tag:cosyee'] },
        verify: { devices: { ok: true, count: 4 }, authKey: { ok: true } },
      });
      expect(JSON.stringify(okJson)).not.toContain(secret);
      expect(JSON.stringify(okJson)).not.toContain(verifyKey);

      // GET /api/toolkit/agent/tailnet-cred 返回脱敏摘要
      const getRes = await fetch(`${srv.base}/api/toolkit/agent/tailnet-cred`, {
        headers: { 'x-cosyee-agent-token': 'agent-tok-123' },
      });
      expect(getRes.status).toBe(200);
      expect(await getRes.json()).toEqual({ configured: true, clientIdHint: 'k12345…', tags: ['tag:cosyee'] });

      // 验证 save_cred.py 兼容 cosyee-browser eval 的双层 JSON 字符串输出（异步 spawn 避免阻塞同进程 HTTP 服务）
      const scriptPath = path.resolve(import.meta.dirname, '..', 'toolkit', 'assets', 'scripts', 'tailnet', 'save_cred.py');
      const pyBin = process.platform === 'win32' ? 'python' : 'python3';
      const runSaveCred = (stdin: string, extraArgs: string[] = []) =>
        new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
          const child = spawn(pyBin, ['-I', scriptPath, ...extraArgs], {
            env: { ...process.env, COSYEE_API_URL: srv.base, COSYEE_AGENT_TOKEN: 'agent-tok-123' },
            stdio: ['pipe', 'pipe', 'pipe'],
          });
          let stdout = '';
          let stderr = '';
          child.stdout.on('data', (c) => { stdout += String(c); });
          child.stderr.on('data', (c) => { stderr += String(c); });
          child.on('error', reject);
          child.on('close', (code) => resolve({ code, stdout, stderr }));
          child.stdin.end(stdin);
        });

      const doubleEncoded = JSON.stringify(JSON.stringify({
        clientId: 'k654321CNTRL',
        clientSecret: secret,
        tags: ['tag:cosyee'],
      }));
      const pyRes = await runSaveCred(doubleEncoded);
      expect(pyRes.code, pyRes.stderr).toBe(0);
      expect(pyRes.stdout).not.toContain(secret);
      expect(pyRes.stdout).not.toContain(verifyKey);
      expect(JSON.parse(pyRes.stdout)).toEqual({
        clientIdHint: 'k65432…',
        tags: ['tag:cosyee'],
        verify: { devices: { ok: true, count: 4 }, authKey: { ok: true } },
      });

      const statusRes = await runSaveCred('', ['--status']);
      expect(statusRes.code, statusRes.stderr).toBe(0);
      expect(JSON.parse(statusRes.stdout)).toEqual({
        configured: true,
        clientIdHint: 'k65432…',
        tags: ['tag:cosyee'],
      });
    } finally {
      await srv.close();
    }
  });
});
