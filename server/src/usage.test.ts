import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QuotaInfo } from '@cosyee/shared';
import { isolatedAccountsRoot } from './accounts/isolated.js';
import { fetchIsolatedClaudeQuota, fetchUsage, parseUsage, quotaInfoToUsage, type VmQuotaBridge } from './usage.js';

const cpSpies = vi.hoisted(() => ({
  spawn: vi.fn(() => { throw new Error('单测禁止启动真实命令'); }),
}));

vi.mock('node:child_process', async importOriginal => {
  const original = await importOriginal<typeof import('node:child_process')>();
  const reject = () => { throw new Error('单测禁止启动真实命令'); };
  const methods = { spawn: cpSpies.spawn, exec: reject, execFile: reject, spawnSync: reject, execSync: reject, execFileSync: reject, fork: reject };
  return { ...original, ...methods, default: { ...original, ...methods } };
});

beforeEach(() => {
  vi.stubGlobal('fetch', async () => { throw new Error('单测禁止外网'); });
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('parseUsage', () => {
  it('解析 limits', () => {
    const u = parseUsage({
      rate_limits: {
        limits: [
          { kind: 'session', percent: 12.4, resets_at: 1800000000 },
          { kind: 'weekly_all', percent: 100, resets_at: 1800000000 },
          { kind: 'weekly_scoped', percent: 30, scope: { model: { display_name: 'Fable' } } },
        ],
        weekly_scoped_shares: [{ limit_index: 2, used_percent_of_weekly: 15, allowance_percent_of_weekly: 50 }],
      },
    }, 1);
    expect(u?.limits.map((l) => [l.kind, l.percent, l.severity])).toEqual([['session', 12, 'normal'], ['weekly', 100, 'critical'], ['scoped', 30, 'normal']]);
    expect(u?.limits[1].shares).toEqual([{ model: 'Fable', percent: 15 }]);
    expect(u?.limits[2].allowance).toBe(50);
    expect(u?.limits[0].resetsAt).toBe(1800000000000);
  });
  it('无额度信息 → null', () => {
    expect(parseUsage({})).toBeNull();
    expect(parseUsage({ rate_limits: {}, rate_limits_available: false })).toBeNull();
  });
});

describe('独立 Claude 账号额度（隔离守卫与虚拟机桥接）', () => {
  let prevHome: string | undefined;
  let tmp: string | undefined;

  afterEach(() => {
    if (prevHome === undefined) delete process.env.COSYEE_HOME;
    else process.env.COSYEE_HOME = prevHome;
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
    tmp = undefined;
  });

  it('fetchUsage 对独立目录直接返回 null（不启动本机 claude）', async () => {
    prevHome = process.env.COSYEE_HOME;
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-usage-iso-'));
    process.env.COSYEE_HOME = tmp;
    const isoDir = path.join(isolatedAccountsRoot('claude'), 'iso1');
    fs.mkdirSync(isoDir, { recursive: true });
    cpSpies.spawn.mockClear();
    expect(await fetchUsage(isoDir)).toBeNull();
    expect(cpSpies.spawn).not.toHaveBeenCalled();
  });

  it('quotaInfoToUsage 将引擎层 QuotaInfo 转为 UsageInfo', () => {
    const account = { machine: 'local', type: 'claude', accountId: 'iso1' };
    const quota: QuotaInfo = {
      account,
      asOf: 123456,
      windows: [
        { id: 'session', label: '5h', usedPercent: 42, resetsAt: 200000 },
        { id: 'weekly_all', label: '7d', usedPercent: 85, resetsAt: 300000 },
        { id: 'weekly_scoped:sonnet', label: 'Sonnet', usedPercent: 100 },
      ],
    };
    const info = quotaInfoToUsage(quota);
    expect(info).toEqual({
      at: 123456,
      limits: [
        { kind: 'session', percent: 42, severity: 'normal', resetsAt: 200000 },
        { kind: 'weekly', percent: 85, severity: 'warning', resetsAt: 300000 },
        { kind: 'scoped', percent: 100, severity: 'critical', resetsAt: null, model: 'Sonnet', allowance: null },
      ],
    });
    expect(quotaInfoToUsage({ account, asOf: 1, windows: [] })).toBeNull();
    expect(quotaInfoToUsage(null)).toBeNull();
  });

  it('fetchIsolatedClaudeQuota：未绑节点返回 null；定时采集只在 egress=ok 时执行；主动刷新可拉起 idle 但虚拟机未运行返回 null', async () => {
    const sampleQuota: QuotaInfo = {
      account: { machine: 'local', type: 'claude', accountId: 'iso1' },
      asOf: 5000,
      windows: [{ id: 'five_hour', label: '5h', usedPercent: 30, resetsAt: 9000 }],
    };
    const makeBridge = (overrides: Partial<VmQuotaBridge> = {}) => {
      const vmRunning = vi.fn(async () => true);
      const quota = vi.fn(async () => sampleQuota);
      const bridge: VmQuotaBridge = {
        namespaceOf: () => 'ns-1',
        egressInfo: () => ({ mode: 'proxy', state: 'ok' }),
        vmRunning,
        quota,
        ...overrides,
      };
      return { bridge, vmRunning, quota };
    };

    expect(await fetchIsolatedClaudeQuota(undefined, 'iso1', true)).toBeNull();

    const unbound = makeBridge({ namespaceOf: () => null });
    expect(await fetchIsolatedClaudeQuota(unbound.bridge, 'iso1', true)).toBeNull();
    expect(unbound.vmRunning).not.toHaveBeenCalled();
    expect(unbound.quota).not.toHaveBeenCalled();

    const schedIdle = makeBridge({ egressInfo: () => ({ mode: 'proxy', state: 'idle' }) });
    expect(await fetchIsolatedClaudeQuota(schedIdle.bridge, 'iso1', false)).toBeNull();
    expect(schedIdle.vmRunning).not.toHaveBeenCalled();
    expect(schedIdle.quota).not.toHaveBeenCalled();

    const schedOk = makeBridge();
    const okRes = await fetchIsolatedClaudeQuota(schedOk.bridge, 'iso1', false);
    expect(okRes?.limits).toHaveLength(1);
    expect(okRes?.limits[0]).toMatchObject({ kind: 'session', percent: 30, resetsAt: 9000 });
    expect(schedOk.vmRunning).toHaveBeenCalledWith({ machine: 'local', type: 'claude', accountId: 'iso1' });
    expect(schedOk.quota).toHaveBeenCalledTimes(1);

    const manualStopped = makeBridge({
      egressInfo: () => ({ mode: 'proxy', state: 'idle' }),
      vmRunning: vi.fn(async () => false),
    });
    expect(await fetchIsolatedClaudeQuota(manualStopped.bridge, 'iso1', true)).toBeNull();
    expect(manualStopped.quota).not.toHaveBeenCalled();

    const manualIdleOk = makeBridge({ egressInfo: () => ({ mode: 'proxy', state: 'idle' }) });
    const manualRes = await fetchIsolatedClaudeQuota(manualIdleOk.bridge, 'iso1', true);
    expect(manualRes?.limits[0]).toMatchObject({ kind: 'session', percent: 30 });
    expect(manualIdleOk.quota).toHaveBeenCalledTimes(1);
  });

  it('隔离额度默认等待二十秒，到期取消客体读取', async () => {
    vi.useFakeTimers();
    try {
      const done = vi.fn();
      const quota = vi.fn<VmQuotaBridge['quota']>(() => new Promise(() => {}));
      const bridge = { namespaceOf: () => 'ns-1', vmRunning: async () => true, quota,
        egressInfo: () => ({ mode: 'proxy', state: 'ok' } as const) };
      void fetchIsolatedClaudeQuota(bridge, 'iso1', true).then(done);
      await vi.advanceTimersByTimeAsync(19_999);
      expect(quota.mock.calls[0][1]?.aborted).toBe(false);
      expect(done).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(quota.mock.calls[0][1]?.aborted).toBe(true);
      expect(done.mock.calls).toEqual([[null]]);
    } finally { vi.useRealTimers(); }
  });
});
