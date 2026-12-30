import { expect, it } from 'vitest';
import {
  advisorStepTokens,
  firstAdvisorThreshold,
  handoffThreshold,
  legacyAutoThreshold,
  PostCompactRearmTracker,
  resolveHostCompactView,
} from './mainCompactPolicy.js';

it('主会话按窗口预留，极小窗口回退首档；提醒的首档与步长分别封顶', () => {
  for (const [window, threshold, first, step] of [
    [1_000_000, 150_000, 150_000, 25_000],
    [200_000, 150_000, 130_000, 25_000],
    [128_000, 103_424, 83_200, 16_640],
    [32_768, 8_192, 0.65 * 32_768, 0.13 * 32_768],
    [16_000, 10_400, 10_400, 2_080],
    [4_096, 0.65 * 4_096, 0.65 * 4_096, 0.13 * 4_096],
  ]) {
    expect(handoffThreshold(window)).toBe(threshold);
    expect(firstAdvisorThreshold(window)).toBe(first);
    expect(advisorStepTokens(window)).toBe(step);
  }
  expect(advisorStepTokens(192_307)).toBe(0.13 * 192_307);
  expect(advisorStepTokens(192_308)).toBe(25_000);
});

it('未知或无效窗口不产生有效触发线', () => {
  for (const window of [0, -1, NaN, Infinity]) {
    expect(firstAdvisorThreshold(window)).toBe(0);
    expect(advisorStepTokens(window)).toBe(0);
    expect(handoffThreshold(window, { hostManaged: false })).toBe(0);
    expect(handoffThreshold(window)).toBe(0);
  }
});

it('进度线与触发线一致，非纳管按窗口九成与原生线九五折取小', () => {
  const input = { windowTokens: 200_000, autoAt: 100_000 };
  expect(legacyAutoThreshold(200_000, null)).toBe(180_000);
  expect(legacyAutoThreshold(200_000, 300_000)).toBe(180_000);
  expect(resolveHostCompactView(input)).toEqual({ compressionMode: 'auto', hostCompactThreshold: 150_000 });
  expect(resolveHostCompactView({ ...input, compressionMode: 'handoff' })).toEqual({
    compressionMode: 'handoff', hostCompactThreshold: 150_000,
  });
  const legacy = { compressionMode: 'legacy', hostCompactThreshold: 95_000 };
  expect(resolveHostCompactView({ ...input, hostManaged: false })).toEqual(legacy);
  expect(resolveHostCompactView({ ...input, compressionMode: 'legacy' })).toEqual(legacy);
});

function session() {
  const tracker = new PostCompactRearmTracker();
  const observe = (usedTokens: number, flags?: { isReplay?: boolean; isCumulative?: boolean }) =>
    tracker.observe({ usedTokens, windowTokens: 200_000, threshold: 150_000, ...flags });
  return { tracker, observe };
}

it('Pi 压后首个真实水位仍在线上，不连压，涨满 8192 再触发', () => {
  const { tracker, observe } = session();
  expect(observe(149_999)).toBe(false);
  expect(observe(150_000)).toBe(true);
  tracker.markCompacted();
  expect(observe(0)).toBe(false);
  expect(observe(NaN)).toBe(false);
  expect(observe(10, { isReplay: true })).toBe(false);
  expect(observe(500_000, { isCumulative: true })).toBe(false);
  expect(observe(160_000)).toBe(false);
  expect(observe(168_191)).toBe(false);
  expect(observe(168_192)).toBe(true);
});

it('压后首帧或中途跌回线下均解除保护，回放不能解除', () => {
  const { tracker, observe } = session();
  tracker.markCompacted();
  expect(observe(149_999)).toBe(false);
  expect(observe(150_000)).toBe(true);
  tracker.markCompacted();
  expect(observe(150_000)).toBe(false);
  expect(observe(10, { isReplay: true })).toBe(false);
  expect(observe(150_001)).toBe(false);
  expect(observe(149_999)).toBe(false);
  expect(observe(150_000)).toBe(true);
});

it('非安全窗口或基准不产生触发线，按比例算出的合法小数线仍可用', () => {
  const { tracker } = session();
  for (const bad of [2 ** 53, Number.MAX_SAFE_INTEGER + 1, Infinity, NaN, -1, 1.5]) {
    expect(firstAdvisorThreshold(bad)).toBe(0);
    expect(advisorStepTokens(bad)).toBe(0);
    expect(handoffThreshold(bad)).toBe(0);
    expect(legacyAutoThreshold(bad)).toBe(0);
    expect(legacyAutoThreshold(200_000, bad)).toBe(180_000);
    expect(tracker.observe({ usedTokens: 198_000, windowTokens: bad, threshold: 150_000 })).toBe(false);
  }
  expect(handoffThreshold(Number.MAX_SAFE_INTEGER)).toBe(150_000);
  const windowTokens = 4_096;
  const threshold = handoffThreshold(windowTokens);
  expect(tracker.observe({ usedTokens: 2_662, windowTokens, threshold })).toBe(false);
  expect(tracker.observe({ usedTokens: 2_663, windowTokens, threshold })).toBe(true);
});

it('非安全水位不触发，也不消耗压后首帧或污染已建立的再触发线', () => {
  const { tracker, observe } = session();
  const invalid = [2 ** 53, Number.MAX_SAFE_INTEGER + 1, Infinity, NaN, -1, 1.5];
  for (const bad of invalid) expect(observe(bad)).toBe(false);
  tracker.markCompacted();
  for (const bad of invalid) {
    expect(observe(bad)).toBe(false);
    expect(tracker.observe({ usedTokens: 1, windowTokens: bad, threshold: 150_000 })).toBe(false);
  }
  expect(observe(Number.MAX_SAFE_INTEGER)).toBe(false);
  expect(observe(Number.MAX_SAFE_INTEGER - 8_191)).toBe(false);
  expect(observe(198_000)).toBe(false);
  for (const bad of invalid) expect(observe(bad)).toBe(false);
  expect(observe(206_191)).toBe(false);
  expect(observe(206_192)).toBe(true);
});

it('再触发线恰好为最大安全整数时仍可触发', () => {
  const { tracker, observe } = session();
  tracker.markCompacted();
  expect(observe(Number.MAX_SAFE_INTEGER - 8_192)).toBe(false);
  expect(observe(Number.MAX_SAFE_INTEGER - 1)).toBe(false);
  expect(observe(Number.MAX_SAFE_INTEGER)).toBe(true);
});

it('压后贴近窗口也必须涨满 8192，跌回线下才恢复原触发线', () => {
  const { tracker, observe } = session();
  tracker.markCompacted();
  expect(observe(193_000)).toBe(false);
  expect(observe(195_904)).toBe(false);
  expect(observe(149_999)).toBe(false);
  expect(observe(150_000)).toBe(true);
  tracker.markCompacted();
  expect(observe(0.5)).toBe(false);
  expect(observe(198_000)).toBe(false);
  expect(observe(198_001)).toBe(false);
  expect(observe(200_000)).toBe(false);
  expect(observe(206_191)).toBe(false);
  expect(observe(206_192)).toBe(true);
});
