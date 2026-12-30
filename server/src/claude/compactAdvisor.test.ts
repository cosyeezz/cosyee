import { expect, it } from 'vitest';
import { CompactAdvisor } from './compactAdvisor.js';

it('大窗口从首档起每 25000 提醒一次，小窗口沿用 13%，跳档只提醒一次', () => {
  for (const [window, autoAt, first, step] of [
    [1_000_000, null, 150_000, 25_000],
    [1_000_000, 967_000, 150_000, 25_000],
    [200_000, null, 130_000, 25_000],
    [200_000, 100_000, 65_000, 13_000],
    [128_000, null, 83_200, 16_640],
  ] as const) {
    const advisor = new CompactAdvisor({ limits: () => ({ window, autoAt }) });
    const check = (input_tokens: number) => {
      advisor.observeAssistant({ input_tokens });
      return advisor.reminder();
    };
    expect(check(first - 1)).toBeNull();
    expect(check(first)).toContain('Good time:');
    expect(check(first + step - 1)).toBeNull();
    expect(check(first + step)).toContain('remains available');
    expect(check(first + 3 * step)).toContain('remains available');
    expect(advisor.reminder()).toBeNull();
  }
});

it('handoff 不提醒，回放不改变用量，真实达线后锁存到显式清除或压缩完成', () => {
  const advisor = new CompactAdvisor({
    limits: () => ({ window: 1_000_000, autoAt: 100_000 }),
    mode: () => 'handoff',
  });
  advisor.observeAssistant({ input_tokens: 149_999 });
  advisor.observeAssistant({ input_tokens: 200_000 }, { isReplay: true });
  advisor.observeAssistant({ input_tokens: 200_000, isReplay: true });
  advisor.observeAssistant({ input_tokens: 200_000, replay: true });
  expect(advisor.used).toBe(149_999);
  expect(advisor.isHandoffDue()).toBe(false);
  expect(advisor.reminder()).toBeNull();
  advisor.observeAssistant({ input_tokens: 149_999, output_tokens: 1 });
  expect(advisor.isHandoffDue()).toBe(true);
  expect(advisor.reminder()).toBeNull();
  advisor.observeAssistant({ input_tokens: 1 });
  expect(advisor.isHandoffDue()).toBe(true);
  advisor.resetHandoffDue();
  expect(advisor.isHandoffDue()).toBe(false);
  expect(advisor.used).toBe(1);
  advisor.observeAssistant({ input_tokens: 150_000 });
  expect(advisor.isHandoffDue()).toBe(true);
  advisor.observeCompact();
  expect(advisor.used).toBe(0);
  expect(advisor.isHandoffDue()).toBe(false);
});

it('通用引擎实测窗口也能触发交接，非交接模式保留提醒', () => {
  let mode: 'auto' | 'handoff' = 'auto';
  const advisor = new CompactAdvisor({ limits: () => null, mode: () => mode });
  advisor.observeContext(103_424, 128_000);
  expect(advisor.isHandoffDue()).toBe(false);
  expect(advisor.reminder()).toContain('Good time:');
  mode = 'handoff';
  advisor.observeContext(103_423, 128_000);
  expect(advisor.isHandoffDue()).toBe(false);
  advisor.observeContext(103_424, 128_000);
  expect(advisor.isHandoffDue()).toBe(true);
  expect(advisor.reminder()).toBeNull();
});

it('压缩后丢弃旧段窗口，重新观测前按配置窗口判定交接', () => {
  const limits = { window: 1_000_000, autoAt: null };
  const advisor = new CompactAdvisor({ limits: () => limits, mode: () => 'handoff' });
  advisor.observeContext(110_000, 128_000);
  expect(advisor.isHandoffDue()).toBe(true);
  advisor.observeCompact();
  expect(advisor.used).toBe(0);
  expect(advisor.currentLimits()).toBe(limits);
  expect(advisor.isHandoffDue()).toBe(false);
  advisor.observeAssistant({ input_tokens: 110_000 });
  expect(advisor.isHandoffDue()).toBe(false);
  advisor.observeAssistant({ input_tokens: 150_000 });
  expect(advisor.isHandoffDue()).toBe(true);
  advisor.observeCompact();
  advisor.observeContext(103_424, 128_000);
  expect(advisor.isHandoffDue()).toBe(true);
});

it('跨模式压缩后无配置时等待新窗口，旧交接及提醒档位不跨段', () => {
  let mode: 'auto' | 'handoff' | 'legacy' = 'auto';
  const advisor = new CompactAdvisor({ limits: () => null, mode: () => mode });
  advisor.observeContext(110_000, 128_000);
  expect(advisor.reminder()).toContain('Good time:');
  mode = 'handoff';
  advisor.observeAssistant({ input_tokens: 110_000 });
  expect(advisor.isHandoffDue()).toBe(true);
  mode = 'legacy';
  advisor.observeCompact();
  expect(advisor.currentLimits()).toBeNull();
  advisor.observeAssistant({ input_tokens: 110_000 });
  expect(advisor.reminder()).toBeNull();
  mode = 'handoff';
  advisor.observeAssistant({ input_tokens: 110_000 });
  expect(advisor.isHandoffDue()).toBe(false);
  mode = 'auto';
  advisor.observeContext(110_000, 128_000);
  expect(advisor.reminder()).toContain('Good time:');
});

it('无效的动态水位、窗口和配置不能覆盖有效观测或锁存交接', () => {
  const advisor = new CompactAdvisor({ limits: () => null, mode: () => 'handoff' });
  advisor.observeContext(10_000, 128_000);
  for (const bad of [2 ** 53, Number.MAX_SAFE_INTEGER + 1, Infinity, NaN, -1, 1.5]) {
    advisor.observeContext(bad, 200_000);
    advisor.observeContext(198_000, bad);
    expect(advisor.used).toBe(10_000);
    expect(advisor.currentLimits()).toEqual({ window: 128_000, autoAt: null });
    expect(advisor.isHandoffDue()).toBe(false);
    const invalid = new CompactAdvisor({ limits: () => ({ window: bad, autoAt: null }), mode: () => 'handoff' });
    invalid.observeAssistant({ input_tokens: 198_000 });
    expect(invalid.isHandoffDue()).toBe(false);
    const auto = new CompactAdvisor({ limits: () => ({ window: 200_000, autoAt: bad }) });
    auto.observeAssistant({ input_tokens: 198_000 });
    expect(auto.reminder()).toBeNull();
  }
  advisor.observeContext(150_000, Number.MAX_SAFE_INTEGER);
  expect(advisor.isHandoffDue()).toBe(true);
});

it('四项用量任一非法或合计越界均忽略整帧，最大安全合计仍可用', () => {
  const advisor = new CompactAdvisor({ limits: () => ({ window: 200_000, autoAt: null }), mode: () => 'handoff' });
  advisor.observeAssistant({ input_tokens: 1 });
  for (const bad of [2 ** 53, Number.MAX_SAFE_INTEGER + 1, Infinity, NaN, -1, 1.5]) {
    for (const key of ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']) {
      advisor.observeAssistant({ input_tokens: 150_000, output_tokens: 150_000, [key]: bad });
      expect(advisor.used).toBe(1);
      expect(advisor.isHandoffDue()).toBe(false);
    }
  }
  advisor.observeAssistant({ input_tokens: Number.MAX_SAFE_INTEGER, output_tokens: 1 });
  expect(advisor.used).toBe(1);
  expect(advisor.isHandoffDue()).toBe(false);
  advisor.observeAssistant({ input_tokens: Number.MAX_SAFE_INTEGER - 1, output_tokens: 1 });
  expect(advisor.used).toBe(Number.MAX_SAFE_INTEGER);
  expect(advisor.isHandoffDue()).toBe(true);
});

it('无效窗口不触发交接或提醒', () => {
  const limits = () => ({ window: NaN, autoAt: null });
  const handoff = new CompactAdvisor({ limits, mode: () => 'handoff' });
  handoff.observeAssistant({ input_tokens: 200_000 });
  expect(handoff.isHandoffDue()).toBe(false);
  const advisor = new CompactAdvisor({ limits });
  advisor.observeAssistant({ input_tokens: 200_000 });
  expect(advisor.reminder()).toBeNull();
});
