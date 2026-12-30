import { describe, expect, it } from 'vitest';
import { CompactAdvisor, type CompactLimits } from './claude/compactAdvisor.js';

describe('CompactAdvisor', () => {
  it('observeAssistant 汇总四项 token 并忽略全空/全零', () => {
    const adv = new CompactAdvisor({
      limits: () => ({ autoAt: 167_000, window: 200_000 }),
    });

    adv.observeAssistant({});
    adv.observeAssistant({ input_tokens: 0, output_tokens: 0 });
    expect(adv.used).toBe(0);

    adv.observeAssistant({
      input_tokens: 1000,
      cache_read_input_tokens: 90_000,
      cache_creation_input_tokens: 8000,
      output_tokens: 1000,
    });
    expect(adv.used).toBe(100_000);

    // 后续全零 usage 不覆盖已有用量
    adv.observeAssistant({});
    expect(adv.used).toBe(100_000);
  });

  it('跨过自动压缩线仍保留实际用量，压缩后只清零用量不清配置', () => {
    const limits = { autoAt: 100_000, window: 200_000 };
    const adv = new CompactAdvisor({ limits: () => limits });
    adv.observeAssistant({ input_tokens: 104_000 });
    expect(adv.used).toBe(104_000);
    expect(adv.currentLimits()).toBe(limits);
    expect(adv.isHandoffDue()).toBe(false);

    adv.observeCompact();
    expect(adv.used).toBe(0);
    expect(adv.currentLimits()).toBe(limits);
  });

  it('引擎报告的窗口只在没有自动压缩线时采用，无效值忽略', () => {
    let lim: CompactLimits | null = null;
    const adv = new CompactAdvisor({ limits: () => lim });
    adv.observeContext(0, 200_000);
    adv.observeContext(10_000, Number.NaN);
    expect(adv.used).toBe(0);
    expect(adv.currentLimits()).toBeNull();

    adv.observeContext(150_000, 200_000);
    expect(adv.used).toBe(150_000);
    expect(adv.currentLimits()).toEqual({ window: 200_000, autoAt: null });

    lim = { autoAt: 100_000, window: 120_000 };
    expect(adv.currentLimits()).toBe(lim);
  });
});
