import { describe, expect, it, vi } from 'vitest';
import type { AccountRef } from '@cosyee/shared';
import { resolveLocalKiroEndpoint, type LocalKiroPoolDeps } from '../../server.js';

const validRef: AccountRef = { machine: 'local', type: 'kirocli', accountId: 'kiro-acc-1' };

function makeDeps(overrides: Partial<LocalKiroPoolDeps> = {}): LocalKiroPoolDeps {
  return {
    namespaceOf: vi.fn(() => null),
    kiroTarget: vi.fn(() => ({ dir: '/tmp/cosyee-kiro-acc-1' })),
    resolveApi: vi.fn(() => ({
      baseUrl: 'http://127.0.0.1:41234',
      kiro: { method: 'builderId' as const, credentialId: 42, keyId: 1 },
    })),
    ...overrides,
  };
}

describe('resolveLocalKiroEndpoint (server.ts Kiro pool.resolve)', () => {
  it('本机未绑定隔离环境的新版 Kiro 账号解析成功', () => {
    const deps = makeDeps();
    expect(resolveLocalKiroEndpoint(validRef, deps)).toEqual({
      namespaceId: null,
      group: 'kiro-acc-1',
      credentialId: 42,
      baseUrl: 'http://127.0.0.1:41234',
    });
    expect(deps.kiroTarget).toHaveBeenCalledWith('kiro-acc-1');
    expect(deps.resolveApi).toHaveBeenCalledWith('kiro-acc-1', '/tmp/cosyee-kiro-acc-1');
  });

  it('未传 namespaceOf 或返回 undefined 时按本机放行', () => {
    const deps = makeDeps({ namespaceOf: undefined });
    expect(resolveLocalKiroEndpoint(validRef, deps).credentialId).toBe(42);
  });

  it('拒绝非本机账号（machine !== local）且不查询账号配置', () => {
    const deps = makeDeps();
    expect(() => resolveLocalKiroEndpoint({ ...validRef, machine: 'peer-1' }, deps))
      .toThrow('没有对应位置的 Kiro 实例');
    expect(deps.kiroTarget).not.toHaveBeenCalled();
    expect(deps.resolveApi).not.toHaveBeenCalled();
  });

  it('拒绝非 kirocli 类型（type !== kirocli）', () => {
    const deps = makeDeps();
    expect(() => resolveLocalKiroEndpoint({ ...validRef, type: 'claude' }, deps))
      .toThrow('没有对应位置的 Kiro 实例');
    expect(deps.kiroTarget).not.toHaveBeenCalled();
  });

  it('拒绝已绑定隔离环境的账号（namespaceOf 返回非 null/undefined）', () => {
    for (const ns of ['ns-proxy-1', '']) {
      const deps = makeDeps({ namespaceOf: vi.fn(() => ns) });
      expect(() => resolveLocalKiroEndpoint(validRef, deps))
        .toThrow('没有对应位置的 Kiro 实例');
      expect(deps.kiroTarget).not.toHaveBeenCalled();
    }
  });

  it('拒绝 kiroTarget 不存在的账号且不调用 resolveApi', () => {
    const deps = makeDeps({ kiroTarget: vi.fn(() => null) });
    expect(() => resolveLocalKiroEndpoint(validRef, deps))
      .toThrow('Kiro 账号配置不可用');
    expect(deps.resolveApi).not.toHaveBeenCalled();
  });

  it('拒绝 resolveApi 返回空或缺少 kiro 元数据的账号', () => {
    const emptyApi = makeDeps({ resolveApi: vi.fn(() => null) });
    expect(() => resolveLocalKiroEndpoint(validRef, emptyApi))
      .toThrow('Kiro 账号配置不可用');

    const noKiro = makeDeps({ resolveApi: vi.fn(() => ({ baseUrl: 'http://127.0.0.1:41234' })) });
    expect(() => resolveLocalKiroEndpoint(validRef, noKiro))
      .toThrow('Kiro 账号配置不可用');
  });

  it('拒绝旧版独立端口 Kiro 账号（isLegacyKiro）', () => {
    const deps = makeDeps({
      resolveApi: vi.fn(() => ({
        baseUrl: 'http://127.0.0.1:41234',
        kiro: { method: 'builderId' as const, legacyPort: 41234 },
      })),
    });
    expect(() => resolveLocalKiroEndpoint(validRef, deps))
      .toThrow('Kiro 账号配置不可用');
  });
});
