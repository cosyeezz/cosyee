// 清理只使用合成的无分页 Admin 响应，不实例化引擎或访问网络。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API_FILE, writeApiConfig } from '../accounts/api-config.js';
import type { AdminResponse, KiroProxyManager } from './proxy.js';
import { KiroAccountAdmin } from './service-admin.js';

const id = 'mock0123';
const marker = `cosyee ${id}`;
let tmp: string;
let dir: string;

function privateFile(keyId = 7) {
  writeApiConfig(dir, { baseUrl: 'http://127.0.0.1:1', apiKey: 'mock-private-value', authType: 'apiKey',
    kiro: { method: 'apiKey', credentialId: 5, keyId } });
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kiro-clean-'));
  dir = path.join(tmp, id);
  privateFile();
});

afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

type Row = Record<string, unknown>;
function fixture() {
  const replies = {
    '/groups': { total: 1, groups: [{ name: id, description: marker, credentialCount: 1, clientKeyCount: 1 }] as Row[] },
    '/client-keys': { total: 3, keys: [{ id: 7, name: marker, group: id }, { id: 0, isSystem: true }, { id: 12, name: 'cosyee tailnet' }] as Row[] },
    '/credentials': {
      total: 1, available: 1, currentId: 5,
      stateCounts: { healthy: 1, throttled: 0, quota: 0, dead: 0, suspended: 0, total: 1 },
      metadataSchema: { type: 'object', additionalProperties: true, properties: { note: { type: 'string', description: 'mock' } } },
      credentials: [{ id: 5, groups: [id] }] as Row[],
    },
  };
  const groups = replies['/groups'];
  const keys = replies['/client-keys'];
  const creds = replies['/credentials'];
  const deletes: string[] = [];
  const hooks = {
    ready: true,
    before: (_method: string, _url: string): number | undefined => undefined,
    afterDelete: (_url: string): number => 200,
  };
  const log = vi.fn();
  const recheck = vi.fn(() => {});
  const request = vi.fn(async (method: string, url: string): Promise<AdminResponse> => {
    // 每一次请求必须有一次新的、紧邻请求的复核。
    const n = request.mock.invocationCallOrder.length;
    if ((recheck.mock.invocationCallOrder.at(-1) ?? 0) <= (request.mock.invocationCallOrder[n - 2] ?? 0)) {
      throw new Error('缺少复核');
    }
    const fail = hooks.before(method, url);
    if (fail) return { ok: false, status: fail, json: { error: 'mock-private-value' } };
    if (method === 'GET') return { ok: true, status: 200, json: structuredClone(replies[url as keyof typeof replies]) };
    if (method !== 'DELETE') throw new Error('非预期调用');
    deletes.push(url);
    if (url === '/credentials/5') {
      creds.credentials = [];
      creds.total = creds.available = creds.currentId = 0;
      if (creds.stateCounts) creds.stateCounts.healthy = creds.stateCounts.total = 0;
      groups.groups[0]!.credentialCount = 0;
    } else if (url === '/client-keys/7') {
      keys.keys.shift();
      keys.total--;
      groups.groups[0]!.clientKeyCount = 0;
    } else if (url === `/groups/${id}`) {
      groups.groups = [];
      groups.total = 0;
    } else throw new Error('不允许操作其他资源或强删');
    const status = hooks.afterDelete(url);
    return { status, ok: status === 200, json: { success: status === 200 } };
  });
  const proxy = { request, isRunning: () => hooks.ready, serviceState: () => ({ proxy: hooks.ready ? 'ready' : 'stopped' }) };
  const admin = new KiroAccountAdmin(proxy as unknown as KiroProxyManager, { log });
  const run = () => admin.cleanupRemoved(id, dir, recheck);
  return { replies, hooks, run, request, deletes, log, recheck, groups, keys, creds };
}

describe('Kiro 墓碑外部资源清理', () => {
  it('完整三表互证，系统 Key 和无组 Key 不受影响；对象 404 再查确认，重试幂等', async () => {
    const h = fixture();
    h.hooks.afterDelete = () => 404;
    expect(await h.run()).toBe('clean');
    expect(h.request).toHaveBeenCalledTimes(15);
    expect(await h.run()).toBe('clean');
    expect(h.deletes).toEqual(['/credentials/5', '/client-keys/7', `/groups/${id}`]);
    expect(h.keys.keys.map(k => k.id)).toEqual([0, 12]);
    expect(fs.existsSync(path.join(dir, API_FILE))).toBe(true);
    fs.rmSync(dir, { recursive: true });
    expect(await h.run()).toBe('clean');
  });

  it.each(['/credentials', '/client-keys', '/groups'] as const)('拒绝 %s 上未知游标、分页、附加总数、截断及列表 404', async url => {
    for (const extra of [{ nextCursor: 'tail' }, { page: 1 }, { totalCount: 20 }, { hasMore: false }, { total: 99 }, { unknown: null }]) {
      const h = fixture();
      Object.assign(h.replies[url], extra);
      expect(await h.run()).toBe('retry');
      expect(h.deletes).toEqual([]);
    }
    const h = fixture();
    h.hooks.before = (_, endpoint) => endpoint === url ? 404 : undefined;
    expect(await h.run()).toBe('retry');
    expect(h.deletes).toEqual([]);
    expect(h.log).not.toHaveBeenCalled();
  });

  it('旧版可省略可选字段，完整列表 currentId=0 也合法', async () => {
    for (const old of [true, false]) {
      const h = fixture();
      h.hooks.before = (_, url) => {
        if (url === '/credentials') {
          if (old) {
            for (const key of ['available', 'currentId', 'stateCounts', 'metadataSchema']) Reflect.deleteProperty(h.creds, key);
          } else h.creds.currentId = 0;
        }
        return undefined;
      };
      expect(await h.run()).toBe('clean');
      expect(h.deletes).toHaveLength(3);
    }
  });

  it.each([
    { currentId: {} }, { currentId: -1 }, { currentId: 6 }, { currentId: null },
    { available: 2 }, { available: -1 }, { available: 0.5 }, { available: null },
    { stateCounts: 'bad' }, { stateCounts: {} }, { stateCounts: [] },
    { metadataSchema: 123 }, { metadataSchema: [] }, { metadataSchema: {} },
  ])('异常凭据摘要 %j：第一轮拒绝所有删除', async invalid => {
    const h = fixture();
    Object.assign(h.creds, invalid);
    expect(await h.run()).toBe('retry');
    expect(h.deletes).toEqual([]);
  });

  it.each([{ total: 2 }, { healthy: 0 }, { suspended: 1 }, { dead: -1, quota: 1 },
    { healthy: 0.5, throttled: 0.5 }, { quota: '0' }, { extra: 0 }])('状态统计不一致 %j：不删除', async invalid => {
    const h = fixture();
    Object.assign(h.creds.stateCounts, invalid);
    expect(await h.run()).toBe('retry');
    expect(h.deletes).toEqual([]);
  });

  it.each([{ type: 'array' }, { additionalProperties: false }, { properties: [] }, { properties: null },
    { properties: { note: [] } }, { properties: { note: { type: 1 } } }, { properties: { note: { type: 'invalid' } } },
    { properties: { note: { type: 'string', description: [] } } }])('元数据定义错误 %j：不删除', async invalid => {
    const h = fixture();
    Object.assign(h.creds.metadataSchema, invalid);
    expect(await h.run()).toBe('retry');
    expect(h.deletes).toEqual([]);
  });

  it('删除凭据后统计未更新，不能继续删除 Key 或分组', async () => {
    const h = fixture();
    h.hooks.afterDelete = () => {
      h.creds.stateCounts.total = h.creds.stateCounts.healthy = 1;
      return 200;
    };
    expect(await h.run()).toBe('retry');
    expect(h.deletes).toEqual(['/credentials/5']);
  });

  const conflicts: Array<[string, (h: ReturnType<typeof fixture>) => void]> = [
    ['分组描述不符', h => { h.groups.groups[0]!.description = 'other'; }],
    ['组计数不符', h => { h.groups.groups[0]!.clientKeyCount = 0; }],
    ['凭据计数缺失', h => { delete h.groups.groups[0]!.credentialCount; }],
    ['凭据 ID 复用', h => { h.creds.credentials[0]!.groups = ['other']; }],
    ['Key ID 复用', h => { h.keys.keys[0]!.group = 'other'; }],
    ['Key 改名', h => { h.keys.keys[0]!.name = 'other'; }],
    ['目标 Key 无组', h => { delete h.keys.keys[0]!.group; }],
    ['凭据多组', h => { h.creds.credentials[0]!.groups = [id, 'other']; }],
    ['凭据 groups 形状未知', h => { h.creds.credentials[0]!.groups = id; }],
    ['系统 Key 归组', h => { h.keys.keys[1]!.group = id; }],
    ['重复 Key ID', h => { h.keys.keys[2]!.id = 7; }],
    ['重复分组', h => { h.groups.groups.push(h.groups.groups[0]!); h.groups.total++; }],
    ['同组多凭据', h => {
      h.creds.credentials.push({ id: 8, groups: [id] }); h.creds.total++; h.groups.groups[0]!.credentialCount = 2;
      h.creds.stateCounts.total = h.creds.stateCounts.healthy = 2;
    }],
    ['重复凭据 ID', h => {
      h.creds.credentials.push({ id: 5, groups: [] }); h.creds.total++;
      h.creds.stateCounts.total = h.creds.stateCounts.healthy = 2;
    }],
    ['私有配置缺失', () => fs.unlinkSync(path.join(dir, API_FILE))],
    ['私有配置硬链接', () => fs.linkSync(path.join(dir, API_FILE), path.join(tmp, 'other'))],
    ['目录已无但仍有外部记录', () => fs.rmSync(dir, { recursive: true })],
    ['私有 Key 是系统 Key', () => privateFile(0)],
    ['服务停止', h => { h.hooks.ready = false; }],
  ];
  it.each(conflicts)('%s：不执行任何删除', async (_name, mutate) => {
    const h = fixture();
    mutate(h);
    expect(await h.run()).toBe('retry');
    expect(h.deletes).toEqual([]);
    expect(h.request.mock.calls.every(([method]) => method === 'GET')).toBe(true);
    if (!h.hooks.ready) expect(h.request).not.toHaveBeenCalled();
  });

  it('中途断链保留墓碑，再试不重复删除已无项', async () => {
    const h = fixture();
    h.hooks.before = (_, url) => url === '/client-keys/7' ? 503 : undefined;
    expect(await h.run()).toBe('retry');
    expect(h.deletes).toEqual(['/credentials/5']);
    h.hooks.before = () => undefined;
    expect(await h.run()).toBe('clean');
    expect(h.deletes).toEqual(['/credentials/5', '/client-keys/7', `/groups/${id}`]);
    expect(h.log).not.toHaveBeenCalled();
  });

  it.each([0, 1, 2, 3])('第 %i 项删除后失去独占权时立即中断，最后一项也不能误报', async n => {
    const h = fixture();
    h.recheck.mockImplementation(() => { if (h.deletes.length === n) throw new Error('保护已改变'); });
    expect(await h.run()).toBe('retry');
    expect(h.deletes).toHaveLength(n);
  });

  it.each([1, 2])('第 %i 项删除后新增同组 Key，拒绝进一步操作', async n => {
    const h = fixture();
    h.hooks.afterDelete = () => {
      if (h.deletes.length === n) {
        h.keys.keys.push({ id: 14, group: id, name: 'other' });
        h.keys.total++;
        h.groups.groups[0]!.clientKeyCount = n === 1 ? 2 : 1;
      }
      return 200;
    };
    expect(await h.run()).toBe('retry');
    expect(h.deletes).toHaveLength(n);
  });

  it('已缺失的原 Key 在删除凭据后同 ID 再现，不能当作原 Key 回收', async () => {
    const h = fixture();
    const key = h.keys.keys.shift()!;
    h.keys.total--;
    h.groups.groups[0]!.clientKeyCount = 0;
    h.hooks.afterDelete = () => {
      h.keys.keys.unshift(key);
      h.keys.total++;
      h.groups.groups[0]!.clientKeyCount = 1;
      return 200;
    };
    expect(await h.run()).toBe('retry');
    expect(h.deletes).toEqual(['/credentials/5']);
  });

  it('私有元数据在核验期间替换，不得删除', async () => {
    const h = fixture();
    h.hooks.before = (_, url) => { if (url === '/credentials') privateFile(8); return undefined; };
    expect(await h.run()).toBe('retry');
    expect(h.deletes).toEqual([]);
  });

  it('DELETE 404 但复读发现凭据仍在，不能继续删 Key', async () => {
    const h = fixture();
    h.hooks.before = method => method === 'DELETE' ? 404 : undefined;
    expect(await h.run()).toBe('retry');
    expect(h.request.mock.calls.filter(([m]) => m === 'DELETE')).toEqual([['DELETE', '/credentials/5']]);
  });
});
