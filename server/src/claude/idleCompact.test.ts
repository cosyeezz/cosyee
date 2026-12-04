import { describe, expect, it } from 'vitest';
import { IDLE_COMPACT_DEFAULT, type IdleCompactSettings } from '@cosyee/shared';
import { IDLE_LEAD_MS, IDLE_TTL_1H_MS, IdleCompactWatch, idleCheckText, type IdleAdvisorView } from './idleCompact.js';

const MIN = 60_000;

function setup(init: Partial<{ settings: IdleCompactSettings; adv: IdleAdvisorView; quiescent: boolean }> = {}) {
  let now = 1_000_000;
  const timers: { fn: () => void; at: number; id: number; cleared: boolean }[] = [];
  let seq = 0;
  const st = {
    settings: init.settings ?? { ...IDLE_COMPACT_DEFAULT },
    adv: (init.adv ?? { used: 120_000, lastAssistantAt: now, ttlMs: IDLE_TTL_1H_MS }) as IdleAdvisorView | undefined,
    quiescent: init.quiescent ?? true,
  };
  const fired: string[] = [];
  const watch = new IdleCompactWatch({
    now: () => now,
    setTimer: (fn, ms) => {
      const t = { fn, at: now + ms, id: ++seq, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimer: (h) => {
      (h as { cleared: boolean }).cleared = true;
    },
    settings: () => st.settings,
    advisor: () => st.adv,
    quiescent: () => st.quiescent,
    fire: (id) => fired.push(id),
  });
  const advance = (ms: number) => {
    now += ms;
    for (const t of timers) {
      if (!t.cleared && t.at <= now) {
        t.cleared = true;
        t.fn();
      }
    }
  };
  return { watch, st, fired, advance, timers, setNow: (n: number) => (now = n), get now() { return now; } };
}

describe('IdleCompactWatch', () => {
  it('lastAt + ttl - lead 时触发一次', () => {
    const t = setup();
    t.watch.schedule('s');
    t.advance(IDLE_TTL_1H_MS - IDLE_LEAD_MS - 1000);
    expect(t.fired).toEqual([]);
    t.advance(1000);
    expect(t.fired).toEqual(['s']);
  });

  it('5 分钟 TTL 不调度', () => {
    const t = setup({ adv: { used: 200_000, lastAssistantAt: 1_000_000, ttlMs: 5 * MIN } });
    t.watch.schedule('s');
    expect(t.timers.length).toBe(0);
    expect(t.watch.has('s')).toBe(false);
  });

  it('低于阈值不发', () => {
    const t = setup({ adv: { used: 49_999, lastAssistantAt: 1_000_000, ttlMs: IDLE_TTL_1H_MS } });
    t.watch.schedule('s');
    t.advance(50 * MIN);
    expect(t.fired).toEqual([]);
  });

  it('关闭开关不调度也不发', () => {
    const t = setup({ settings: { enabled: false, minTokens: 50_000 } });
    t.watch.schedule('s');
    expect(t.timers.length).toBe(0);
    // 调度后再关闭：到点校验仍不发
    const u = setup();
    u.watch.schedule('s');
    u.st.settings = { enabled: false, minTokens: 50_000 };
    u.advance(50 * MIN);
    expect(u.fired).toEqual([]);
  });

  it('不静止（忙 / 有待回应卡片等）时不发', () => {
    const t = setup({ quiescent: false });
    t.watch.schedule('s');
    t.advance(50 * MIN);
    expect(t.fired).toEqual([]);
  });

  it('每个空闲期最多检查一次，直到有新消息', () => {
    const t = setup();
    t.watch.schedule('s');
    t.advance(50 * MIN);
    expect(t.fired).toEqual(['s']);
    // 看门狗回合结束后再次 schedule：不重排
    t.watch.schedule('s');
    expect(t.watch.has('s')).toBe(false);
    // 新消息后恢复
    t.watch.cancel('s');
    t.st.adv = { used: 120_000, lastAssistantAt: t.now, ttlMs: IDLE_TTL_1H_MS };
    t.watch.schedule('s');
    expect(t.watch.has('s')).toBe(true);
    t.advance(50 * MIN);
    expect(t.fired).toEqual(['s', 's']);
  });

  it('用户发消息取消定时器', () => {
    const t = setup();
    t.watch.schedule('s');
    t.watch.cancel('s');
    t.advance(60 * MIN);
    expect(t.fired).toEqual([]);
  });

  it('缓存已过期（距上次响应 >= TTL）不发', () => {
    const t = setup();
    t.watch.schedule('s');
    t.st.adv = { used: 120_000, lastAssistantAt: t.now - 61 * MIN, ttlMs: IDLE_TTL_1H_MS };
    t.advance(50 * MIN);
    expect(t.fired).toEqual([]);
  });
});

describe('idleCheckText', () => {
  it('按常量填入分钟数，不含品牌名', () => {
    const s = idleCheckText();
    expect(s).toContain('空闲约 50 分钟');
    expect(s).toContain('约 10 分钟后失效');
    expect(s).toContain('request_compaction');
    expect(s).not.toMatch(/cosyee/i);
  });
});
