import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { patchArgs } from '../engine/adapters/dsh/profile.js';
import {
  DSH_COMPACT_MIN_TOKENS,
  DSH_COMPACT_PATCH_FILE,
  DSH_COMPACT_RETAIN_RATIO,
  DSH_COMPACT_THRESHOLD_RATIO,
  DSH_CONTEXT_WINDOW,
  DSH_DEFAULT_CONTEXT_WINDOW,
  DSH_RESERVED_OUTPUT,
  computeDshCompactRatios,
  renderDshCompactPatch,
  writeDshCompactPatch,
} from './dshPatch.js';

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-dsh-compact-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('dsh 临时压缩覆盖层与比例计算', () => {
  it('临时 patch 同时含 thresholdRatio 与 retainRatio，文件名独立不覆盖 cosyee.patch.yml，argv 顺序正常在前临时在后', async () => {
    const dir = path.join(tmp, 'acct');
    const sessionDir = path.join(tmp, 'sess');
    fs.mkdirSync(dir);
    fs.mkdirSync(sessionDir);

    const ratios = { thresholdRatio: 0.010303, retainRatio: 0.001818 };
    const yaml = renderDshCompactPatch(ratios);
    expect(yaml).toContain('- id: compaction-basic');
    expect(yaml).toContain('thresholdRatio: 0.010303');
    expect(yaml).toContain('retainRatio: 0.001818');

    const compactPath = writeDshCompactPatch(dir, ratios);
    expect(path.basename(compactPath)).toBe(DSH_COMPACT_PATCH_FILE);
    expect(fs.readFileSync(compactPath, 'utf8')).toBe(yaml);

    const taggedPath = writeDshCompactPatch(dir, ratios, { tag: 'sess/1:2' });
    expect(path.basename(taggedPath)).toBe('cosyee.compact.sess12.patch.yml');

    // 新引擎 patchArgs 同时写出基础 cosyee.patch.yml 与独立临时压缩 patch，正常在前临时在后
    const args = await patchArgs(dir, sessionDir, {}, '', { usedTokens: 20_000, windowTokens: 1_048_576, percent: 2, estimated: false, asOf: Date.now() });
    const patchFlags: string[] = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--patch') patchFlags.push(args[i + 1]!);
    }
    expect(patchFlags).toHaveLength(2);
    expect(path.basename(patchFlags[0]!)).toBe('cosyee.patch.yml');
    expect(path.basename(patchFlags[1]!)).toMatch(/^cosyee\.compact\..+\.patch\.yml$/);
  });

  it('比例计算边界：未知/极小会话返回 null；正常与大会话保证 retain < threshold 且触发点低于当前用量', () => {
    expect(computeDshCompactRatios(undefined)).toBeNull();
    expect(computeDshCompactRatios(0)).toBeNull();
    expect(computeDshCompactRatios(-100)).toBeNull();
    expect(computeDshCompactRatios(Number.NaN)).toBeNull();
    expect(computeDshCompactRatios(DSH_COMPACT_MIN_TOKENS - 1)).toBeNull();
    expect(computeDshCompactRatios(50_000, 0)).toBeNull();

    for (const used of [DSH_COMPACT_MIN_TOKENS, 12_710, 190_000]) {
      const r = computeDshCompactRatios(used)!;
      expect(r).not.toBeNull();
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
    const huge = computeDshCompactRatios(1_500_000)!;
    expect(huge).toEqual({ thresholdRatio: DSH_COMPACT_THRESHOLD_RATIO, retainRatio: DSH_COMPACT_RETAIN_RATIO });
    expect(huge.retainRatio).toBeLessThan(huge.thresholdRatio);
  });
});
