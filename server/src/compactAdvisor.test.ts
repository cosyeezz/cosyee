import { describe, expect, it } from 'vitest';
import { CompactAdvisor, type CompactLimits } from './claude/compactAdvisor.js';

describe('CompactAdvisor', () => {
  it('observeAssistant 汇总四项 token 并忽略全空/全零', () => {
    let t = 1000;
    const adv = new CompactAdvisor({
      limits: () => ({ autoAt: 167_000, window: 200_000 }),
      now: () => t,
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
    t = 5000;
    adv.observeAssistant({});
    expect(adv.used).toBe(100_000);
  });

  it('根据 cache_creation 切换 5m / 1h TTL，未命中时保持上次值', () => {
    const adv = new CompactAdvisor({ limits: () => ({ autoAt: 100_000, window: 200_000 }) });
    expect(adv.ttlMs).toBe(5 * 60 * 1000);

    adv.observeAssistant({
      input_tokens: 10_000,
      cache_creation: { ephemeral_1h_input_tokens: 5000 },
    });
    expect(adv.ttlMs).toBe(60 * 60 * 1000);

    // 无 cache_creation 字段时保持 1h
    adv.observeAssistant({ input_tokens: 20_000 });
    expect(adv.ttlMs).toBe(60 * 60 * 1000);

    // cache_creation 存在但两项均为 0 时保持 1h
    adv.observeAssistant({
      input_tokens: 25_000,
      cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
    });
    expect(adv.ttlMs).toBe(60 * 60 * 1000);

    // 切回 5m
    adv.observeAssistant({
      input_tokens: 30_000,
      cache_creation: { ephemeral_5m_input_tokens: 3000 },
    });
    expect(adv.ttlMs).toBe(5 * 60 * 1000);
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

  it('request / takeRequest / cancelRequest 与 observeCompact 联动', () => {
    const adv = new CompactAdvisor({ limits: () => ({ autoAt: 100_000, window: 200_000 }) });

    adv.observeAssistant({ input_tokens: 70_000 });
    expect(adv.requested).toBe(false);

    adv.request('keep plan and edited files');
    expect(adv.requested).toBe(true);
    // 有待执行请求时不发提醒
    expect(adv.reminder()).toBeNull();

    expect(adv.takeRequest()).toBe('keep plan and edited files');
    expect(adv.requested).toBe(false);
    expect(adv.takeRequest()).toBeNull();

    // 取消后又能正常提醒
    adv.request('temp');
    adv.cancelRequest();
    expect(adv.requested).toBe(false);
    expect(adv.reminder()).toContain('You can compact now with request_compaction.');

    // observeCompact 清零用量、已提醒档位和请求
    adv.request('before compact');
    adv.observeCompact();
    expect(adv.used).toBe(0);
    expect(adv.requested).toBe(false);

    // 压缩后再过首档会再次给完整的首次提醒
    adv.observeAssistant({ input_tokens: 66_000 });
    expect(adv.reminder()).toContain('Good time:');
  });

  it('shouldPreCompact 按阈值、TTL 与 resetPending 综合判断', () => {
    let now = 10_000;
    const adv = new CompactAdvisor({
      limits: () => ({ autoAt: 100_000, window: 200_000 }),
      now: () => now,
    });

    // 未观测到任何 usage
    expect(adv.shouldPreCompact(true)).toBe(false);

    // 低于首档（65_000）即使过期或 resetPending 也不预压缩
    adv.observeAssistant({ input_tokens: 60_000 });
    now += 10 * 60 * 1000;
    expect(adv.shouldPreCompact(false)).toBe(false);
    expect(adv.shouldPreCompact(true)).toBe(false);

    // 达到首档（5m TTL）
    adv.observeAssistant({ input_tokens: 65_000 });
    expect(adv.shouldPreCompact(false)).toBe(false);
    // 未过期但有 resetPending → true
    expect(adv.shouldPreCompact(true)).toBe(true);

    // 恰好等于 TTL 仍算未过期
    now += 5 * 60 * 1000;
    expect(adv.shouldPreCompact(false)).toBe(false);
    // 超过 TTL 1ms → true
    now += 1;
    expect(adv.shouldPreCompact(false)).toBe(true);

    // 切到 1h TTL 后 10 分钟不算过期，超过 1h 才算过期
    adv.observeAssistant({
      input_tokens: 70_000,
      cache_creation: { ephemeral_1h_input_tokens: 1000 },
    });
    now += 10 * 60 * 1000;
    expect(adv.shouldPreCompact(false)).toBe(false);
    now += 50 * 60 * 1000 + 1;
    expect(adv.shouldPreCompact(false)).toBe(true);
  });
  it('大窗口首档封顶 15 万，后续仍按基准的 13% 递增；预压缩同样以 15 万为首档', () => {
    const adv = new CompactAdvisor({ limits: () => ({ autoAt: 967_000, window: 1_000_000 }) });
    adv.observeAssistant({ input_tokens: 149_999 });
    expect(adv.reminder()).toBeNull();
    expect(adv.shouldPreCompact(true)).toBe(false);

    adv.observeAssistant({ input_tokens: 150_000 });
    expect(adv.reminder()).toContain('Context: 150k of 1000k tokens used.');
    expect(adv.shouldPreCompact(true)).toBe(true);

    // 下一档 = 150_000 + 0.13 * 967_000 = 275_710
    adv.observeAssistant({ input_tokens: 275_700 });
    expect(adv.reminder()).toBeNull();
    adv.observeAssistant({ input_tokens: 275_710 });
    expect(adv.reminder()).toBe('Context: 276k of 1000k tokens used. request_compaction remains available.');
  });
});
