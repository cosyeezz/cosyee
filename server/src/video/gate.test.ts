import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { VideoFailure } from './api.js';
import { PlatformGate } from './gate.js';

const tmpDirs: string[] = [];

function makeGateFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-gate-test-'));
  tmpDirs.push(dir);
  return path.join(dir, 'gate.json');
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('PlatformGate', () => {
  it('全局单下载 + 同平台串行 + 释放后遵守 20-40 秒间隔', async () => {
    let clock = new Date(2026, 4, 1, 10, 0, 0).getTime();
    const sleeps: number[] = [];
    const waits: number[] = [];
    const gate = new PlatformGate({
      file: makeGateFile(),
      now: () => clock,
      random: () => 0.5, // 20s + 0.5 * 20s = 30s
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    });

    const rel1 = await gate.acquire('bilibili', undefined, (ms) => waits.push(ms));
    let secondAcquired = false;
    const p2 = gate.acquire('youtube', undefined, (ms) => waits.push(ms)).then((rel) => {
      secondAcquired = true;
      return rel;
    });

    // 任务 1 未释放前，任务 2 即使不同平台也必须等待（全局最多 1 个下载）
    await Promise.resolve();
    expect(secondAcquired).toBe(false);

    rel1();
    const rel2 = await p2;
    expect(secondAcquired).toBe(true);
    // 不同平台无同平台间隔等待
    expect(sleeps).toEqual([]);
    rel2();

    // 再次请求 bilibili：距上次 release 经过 0ms，需要等 30s
    const rel3 = await gate.acquire('bilibili', undefined, (ms) => waits.push(ms));
    expect(sleeps).toEqual([30_000]);
    expect(waits).toContain(30_000);
    rel3();
  });

  it('排队期间取消 signal 立即退出并抛 CANCELLED', async () => {
    const clock = new Date(2026, 4, 1, 10, 0, 0).getTime();
    const gate = new PlatformGate({
      file: makeGateFile(),
      now: () => clock,
      sleep: async () => {},
    });

    const rel1 = await gate.acquire('bilibili');
    const ac = new AbortController();
    const pending = gate.acquire('bilibili', ac.signal);
    ac.abort();
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    rel1();
  });

  it('pace 遵守 2-5 秒任务内请求间隔', async () => {
    let clock = new Date(2026, 4, 1, 10, 0, 0).getTime();
    const sleeps: number[] = [];
    const gate = new PlatformGate({
      file: makeGateFile(),
      now: () => clock,
      random: () => 0.5, // 2000 + 1500 = 3500
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    });

    await gate.pace('bilibili');
    await gate.pace('bilibili');
    expect(sleeps).toEqual([3500]);
  });

  it('风控冷却 60 分钟、落盘重启不丢、支持手动解除', async () => {
    let clock = new Date(2026, 4, 1, 10, 0, 0).getTime();
    const file = makeGateFile();
    const gate1 = new PlatformGate({ file, now: () => clock, sleep: async () => {} });

    gate1.markBlocked('xiaohongshu', '触发安全限制');
    expect(gate1.status().xiaohongshu.cooldownUntil).toBe(clock + 60 * 60 * 1000);

    // 模拟进程重启后新建实例
    const gate2 = new PlatformGate({ file, now: () => clock, sleep: async () => {} });
    await expect(gate2.acquire('xiaohongshu')).rejects.toMatchObject({
      code: 'COOLDOWN',
      hint: '在内置浏览器手动打开该站确认正常后再试',
    });

    // 61 分钟后自动恢复
    clock += 61 * 60 * 1000;
    const rel = await gate2.acquire('xiaohongshu');
    rel();

    // 手动解除冷却
    gate2.markBlocked('douyin', '验证码');
    gate2.clearCooldown('douyin');
    expect(gate2.status().douyin.cooldownUntil).toBeNull();
  });

  it('非视频站点（X、linux.do、公众号）可冷却并持久化，不计用量，旧 gate.json 缺键按空状态', () => {
    const clock = new Date(2026, 4, 1, 10, 0, 0).getTime();
    const file = makeGateFile();
    // 旧版文件只有视频平台
    fs.writeFileSync(file, JSON.stringify({ version: 1, platforms: { youtube: { cooldownUntil: null, today: 3, date: '2026-05-01' } } }));
    const g1 = new PlatformGate({ file, now: () => clock, sleep: async () => {} });
    const st0 = g1.status();
    expect(st0.youtube.today).toBe(3);
    for (const p of ['x', 'linuxdo', 'wechat-mp'] as const) {
      expect(st0[p]).toEqual({ cooldownUntil: null, today: 0, limit: 0 });
    }
    g1.markBlocked('linuxdo', '测试');
    g1.markBlocked('wechat-mp', '验证码');
    const g2 = new PlatformGate({ file, now: () => clock, sleep: async () => {} });
    expect(g2.status().linuxdo).toMatchObject({ cooldownUntil: clock + 60 * 60 * 1000, cooldownReason: '测试', today: 0, limit: 0 });
    expect(g2.status()['wechat-mp'].cooldownUntil).not.toBeNull();
    expect(g2.status().x.cooldownUntil).toBeNull();
    expect(g2.status().youtube.today).toBe(3);
    g2.clearCooldown('linuxdo');
    expect(g2.status().linuxdo.cooldownUntil).toBeNull();
  });

  it('每日上限拦截且跨日自动归零，并持久化到磁盘', async () => {
    let clock = new Date(2026, 4, 1, 23, 50, 0).getTime();
    const file = makeGateFile();
    const gate = new PlatformGate({
      file,
      now: () => clock,
      limit: () => 2,
      sleep: async (ms) => { clock += ms; },
    });

    const r1 = await gate.acquire('youtube');
    r1();
    const r2 = await gate.acquire('youtube');
    r2();

    expect(gate.status().youtube.today).toBe(2);
    await expect(gate.acquire('youtube')).rejects.toMatchObject({ code: 'DAILY_LIMIT' });

    // 重启后当日计数仍在
    const reloaded = new PlatformGate({
      file,
      now: () => clock,
      limit: () => 2,
      sleep: async (ms) => { clock += ms; },
    });
    expect(reloaded.status().youtube.today).toBe(2);
    await expect(reloaded.acquire('youtube')).rejects.toMatchObject({ code: 'DAILY_LIMIT' });

    // 跨日后自动归零
    clock = new Date(2026, 4, 2, 0, 5, 0).getTime();
    expect(reloaded.status().youtube.today).toBe(0);
    const r3 = await reloaded.acquire('youtube');
    r3();
    expect(reloaded.status().youtube.today).toBe(1);
  });

  it('withNetworkRetry 仅对纯网络错误等待 30 秒重试一次，风控和 4xx 不重试', async () => {
    let clock = new Date(2026, 4, 1, 10, 0, 0).getTime();
    const sleeps: number[] = [];
    const gate = new PlatformGate({
      file: makeGateFile(),
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    });

    // 1. ECONNRESET 重试一次后成功
    let calls = 0;
    const ok = await gate.withNetworkRetry(async () => {
      calls++;
      if (calls === 1) {
        const err = new Error('socket hang up') as Error & { code?: string };
        err.code = 'ECONNRESET';
        throw err;
      }
      return 'recovered';
    });
    expect(ok).toBe('recovered');
    expect(calls).toBe(2);
    expect(sleeps).toEqual([30_000]);

    // 2. 持续 502 最多只重试一次（共调用 2 次）
    let calls502 = 0;
    await expect(
      gate.withNetworkRetry(async () => {
        calls502++;
        const err = new Error('Bad Gateway') as Error & { status?: number };
        err.status = 502;
        throw err;
      }),
    ).rejects.toThrow('Bad Gateway');
    expect(calls502).toBe(2);

    // 3. 风控 SECURITY_BLOCK 绝不重试
    let riskCalls = 0;
    await expect(
      gate.withNetworkRetry(async () => {
        riskCalls++;
        throw new VideoFailure('SECURITY_BLOCK', '风控拦截');
      }),
    ).rejects.toMatchObject({ code: 'SECURITY_BLOCK' });
    expect(riskCalls).toBe(1);

    // 4. HTTP 403 / 404 不重试
    let calls404 = 0;
    await expect(
      gate.withNetworkRetry(async () => {
        calls404++;
        const err = new Error('Not Found') as Error & { status?: number };
        err.status = 404;
        throw err;
      }),
    ).rejects.toThrow('Not Found');
    expect(calls404).toBe(1);
  });
});
