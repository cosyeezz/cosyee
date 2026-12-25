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

  it('reminder 按 0.65 + 0.13k 阶梯触发，首次与后续文案区分正确，不出现品牌名', () => {
    let lim: CompactLimits | null = null;
    const adv = new CompactAdvisor({ limits: () => lim });

    adv.observeAssistant({ input_tokens: 120_000 });
    expect(adv.reminder()).toBeNull();

    // base = autoAt = 100_000, window = 200_000
    // k=0: 65_000, k=1: 78_000, k=2: 91_000, k=3: 104_000
    lim = { autoAt: 100_000, window: 200_000 };
    adv.observeCompact();

    adv.observeAssistant({ input_tokens: 64_999 });
    expect(adv.reminder()).toBeNull();

    // 首次提醒（k=0）
    adv.observeAssistant({ input_tokens: 65_400 });
    const first = adv.reminder();
    expect(first).toBe(
      'Context: 65k of 200k tokens used. You can compact now with request_compaction. ' +
        'Good time: a phase of the work just finished and substantial work remains. ' +
        'Not a good time: mid-edit, mid-debugging, or the task is nearly done; then just keep working, ' +
        'since automatic compaction happens at 100k.',
    );
    expect(first!.toLowerCase()).not.toContain('cosyee');

    // 同档位不重复提醒
    expect(adv.reminder()).toBeNull();

    // 跨过 k=1 和 k=2 一次只提醒一次，并把 k=2 也标为已提醒
    adv.observeAssistant({ input_tokens: 92_000 });
    expect(adv.reminder()).toBe('Context: 92k of 200k tokens used. request_compaction remains available.');
    expect(adv.reminder()).toBeNull();

    // 再跨过 k=3
    adv.observeAssistant({ input_tokens: 104_000 });
    expect(adv.reminder()).toBe('Context: 104k of 200k tokens used. request_compaction remains available.');
  });

  it('autoAt 为 null 时以 window 为基准，且首次提醒省略 automatic compaction 句', () => {
    const adv = new CompactAdvisor({ limits: () => ({ autoAt: null, window: 200_000 }) });

    // 0.65 * 200_000 = 130_000
    adv.observeAssistant({ input_tokens: 129_999 });
    expect(adv.reminder()).toBeNull();

    adv.observeAssistant({ input_tokens: 130_000 });
    expect(adv.reminder()).toBe(
      'Context: 130k of 200k tokens used. You can compact now with request_compaction. ' +
        'Good time: a phase of the work just finished and substantial work remains. ' +
        'Not a good time: mid-edit, mid-debugging, or the task is nearly done; then just keep working.',
    );
  });

  it('observeCompact 清零用量与已提醒档位，再过首档会给完整的首次提醒', () => {
    const adv = new CompactAdvisor({ limits: () => ({ autoAt: 100_000, window: 200_000 }) });

    adv.observeAssistant({ input_tokens: 70_000 });
    expect(adv.reminder()).toContain('You can compact now with request_compaction.');
    expect(adv.reminder()).toBeNull();

    adv.observeCompact();
    expect(adv.used).toBe(0);

    adv.observeAssistant({ input_tokens: 66_000 });
    expect(adv.reminder()).toContain('Good time:');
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

  it('大窗口首档封顶 15 万，后续仍按基准的 13% 递增', () => {
    const adv = new CompactAdvisor({ limits: () => ({ autoAt: 967_000, window: 1_000_000 }) });
    adv.observeAssistant({ input_tokens: 149_999 });
    expect(adv.reminder()).toBeNull();

    adv.observeAssistant({ input_tokens: 150_000 });
    expect(adv.reminder()).toContain('Context: 150k of 1000k tokens used.');

    // 下一档 = 150_000 + 0.13 * 967_000 = 275_710
    adv.observeAssistant({ input_tokens: 275_700 });
    expect(adv.reminder()).toBeNull();
    adv.observeAssistant({ input_tokens: 275_710 });
    expect(adv.reminder()).toBe('Context: 276k of 1000k tokens used. request_compaction remains available.');
  });
});
