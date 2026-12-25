import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DSH_COMPACT_MIN_TOKENS,
  DSH_COMPACT_RETAIN_RATIO,
  DSH_COMPACT_THRESHOLD_RATIO,
  DSH_CONTEXT_WINDOW,
  DSH_DEFAULT_CONTEXT_WINDOW,
  DSH_RESERVED_OUTPUT,
  patchArgs,
} from '../engine/adapters/dsh/profile.js';

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-dsh-compact-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function extractPatches(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--patch') out.push(args[i + 1]!);
  }
  return out;
}

describe('dsh 临时压缩覆盖层与比例计算（新引擎 patchArgs）', () => {
  it('临时 patch 同时含 thresholdRatio 与 retainRatio，文件名独立不覆盖 cosyee.patch.yml，argv 顺序正常在前临时在后', async () => {
    const dir = path.join(tmp, 'acct');
    const sessionDir = path.join(tmp, 'sess');
    fs.mkdirSync(dir);
    fs.mkdirSync(sessionDir);

    const usage = { usedTokens: 20_000, windowTokens: DSH_CONTEXT_WINDOW, percent: 2, estimated: false, asOf: Date.now() };
    const args1 = await patchArgs(dir, sessionDir, {}, '', usage);
    const args2 = await patchArgs(dir, sessionDir, {}, '', usage);

    const patches1 = extractPatches(args1);
    const patches2 = extractPatches(args2);
    expect(patches1).toHaveLength(2);
    expect(path.basename(patches1[0]!)).toBe('cosyee.patch.yml');
    expect(path.basename(patches1[1]!)).toMatch(/^cosyee\.compact\..+\.patch\.yml$/);
    // 多次生成使用独立文件名，互不覆盖
    expect(patches1[1]).not.toBe(patches2[1]);
    expect(patches1[1]).not.toBe(patches1[0]);

    const compactEntries = JSON.parse(fs.readFileSync(patches1[1]!, 'utf8')) as Array<{
      id: string;
      name: string;
      config: { thresholdRatio: number; retainRatio: number };
    }>;
    expect(compactEntries).toHaveLength(1);
    expect(compactEntries[0]!.id).toBe('compaction-basic');
    expect(compactEntries[0]!.name).toBe('@deepseek-ai/dsh-compaction-basic');
    expect(compactEntries[0]!.config.thresholdRatio).toBe(Math.floor((20_000 * 0.85 / DSH_CONTEXT_WINDOW) * 1e6) / 1e6);
    expect(compactEntries[0]!.config.retainRatio).toBe(Math.floor((20_000 * 0.15 / DSH_CONTEXT_WINDOW) * 1e6) / 1e6);
  });

  it('比例计算边界：未知/极小会话抛 INVALID_ARGUMENT；正常与大会话保证 retain < threshold、触发点低于当前用量、超大用量封顶在兜底比例内', async () => {
    const dir = path.join(tmp, 'acct-bounds');
    const sessionDir = path.join(tmp, 'sess-bounds');
    fs.mkdirSync(dir);
    fs.mkdirSync(sessionDir);

    for (const badUsed of [null, 0, -100, Number.NaN, DSH_COMPACT_MIN_TOKENS - 1]) {
      await expect(
        patchArgs(dir, sessionDir, {}, '', {
          usedTokens: badUsed,
          windowTokens: DSH_CONTEXT_WINDOW,
          percent: null,
          estimated: false,
          asOf: Date.now(),
        }),
      ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }

    for (const used of [DSH_COMPACT_MIN_TOKENS, 12_710, 190_000]) {
      const args = await patchArgs(dir, sessionDir, {}, '', {
        usedTokens: used,
        windowTokens: DSH_CONTEXT_WINDOW,
        percent: null,
        estimated: false,
        asOf: Date.now(),
      });
      const patches = extractPatches(args);
      const [{ config: r }] = JSON.parse(fs.readFileSync(patches[1]!, 'utf8')) as Array<{
        config: { thresholdRatio: number; retainRatio: number };
      }>;
      expect(r.retainRatio).toBeGreaterThan(0);
      expect(r.retainRatio).toBeLessThan(r.thresholdRatio);
      expect(r.thresholdRatio).toBeLessThan(1);
      // 无论官方 1_048_576 还是目录外 1_000_000 窗口，触发点都低于当前用量
      expect(Math.floor(DSH_CONTEXT_WINDOW * r.thresholdRatio)).toBeLessThan(used);
      expect(Math.floor(DSH_DEFAULT_CONTEXT_WINDOW * r.thresholdRatio)).toBeLessThan(used);
      // 保留尾部约当前用量的 10-20%
      const retained = Math.floor((DSH_CONTEXT_WINDOW - DSH_RESERVED_OUTPUT) * r.retainRatio);
      expect(retained / used).toBeGreaterThan(0.1);
      expect(retained / used).toBeLessThan(0.2);
    }

    // 超大用量封顶在兜底比例内，仍保持 retainRatio < thresholdRatio
    const hugeArgs = await patchArgs(dir, sessionDir, {}, '', {
      usedTokens: 1_500_000,
      windowTokens: DSH_CONTEXT_WINDOW,
      percent: 100,
      estimated: false,
      asOf: Date.now(),
    });
    const hugePatches = extractPatches(hugeArgs);
    const [{ config: huge }] = JSON.parse(fs.readFileSync(hugePatches[1]!, 'utf8')) as Array<{
      config: { thresholdRatio: number; retainRatio: number };
    }>;
    expect(huge).toEqual({ thresholdRatio: DSH_COMPACT_THRESHOLD_RATIO, retainRatio: DSH_COMPACT_RETAIN_RATIO });
    expect(huge.retainRatio).toBeLessThan(huge.thresholdRatio);

    // 指向本机 CodeBuddy 网关且未传 windowTokens 时按网关 1_000_000 窗口计算
    fs.writeFileSync(path.join(dir, 'cosyee-account.json'), JSON.stringify({ method: 'apiKey', baseUrl: 'http://127.0.0.1:8787/codebuddy/v1' }));
    const gwArgs = await patchArgs(dir, sessionDir, {}, '', {
      usedTokens: 100_000,
      windowTokens: null,
      percent: null,
      estimated: false,
      asOf: Date.now(),
    });
    const gwPatches = extractPatches(gwArgs);
    const [{ config: gw }] = JSON.parse(fs.readFileSync(gwPatches[1]!, 'utf8')) as Array<{
      config: { thresholdRatio: number; retainRatio: number };
    }>;
    expect(gw).toEqual({ thresholdRatio: 0.085, retainRatio: 0.015 });
  });
});
