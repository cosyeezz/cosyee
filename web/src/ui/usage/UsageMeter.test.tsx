// @vitest-environment jsdom
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UsageInfo } from '@cosyee/shared';
import * as motion from '../motion/reduced';
import { hasOpenLayer } from '../sidebar/useDismiss';
import { UsageMeter, usageForMeter, type UsageMeterProps } from './UsageMeter';

const now = new Date(2026, 10, 16, 10).getTime();
const at = now - 120_000;
const resetsAt = now + 25 * 60_000;
const valid: UsageInfo = { at, limits: [
  { kind: 'session', percent: 72, severity: 'warning', resetsAt },
  { kind: 'weekly', percent: 0, severity: 'normal', resetsAt: null },
] };
const missing: UsageInfo = { at, limits: [] };
Reflect.deleteProperty(missing, 'limits');
const malformed: UsageInfo = { at, limits: [] };
Reflect.set(malformed, 'limits', { length: 1 });
const broken: UsageInfo = { at, limits: [] };
Reflect.set(broken, 'limits', [null, {}, { percent: '42', resetsAt: null }]);

describe('usageForMeter', () => {
  it('保留采集时间、有效比例和原重置时间，只排除到期或异常窗口，不改写快照', () => {
    const sample = { at, limits: [...broken.limits, ...valid.limits, { ...valid.limits[0], resetsAt: now }] };
    expect(usageForMeter(sample, now)).toEqual(valid);
    expect(usageForMeter(sample, resetsAt)).toEqual({ at, limits: [valid.limits[1]] });
    expect(sample.limits).toHaveLength(6);
    expect(sample.limits[3].resetsAt).toBe(resetsAt);
  });

  it('缺失或异常 limits 不拿 at 推算额度或重置时间', () => {
    for (const sample of [missing, malformed, broken]) {
      expect(usageForMeter(sample, now)).toEqual({ at, limits: [] });
    }
    expect(missing).not.toHaveProperty('limits');
  });
});

describe('UsageMeter', () => {
  let root: Root;
  let host: HTMLElement;
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.useFakeTimers();
    vi.setSystemTime(now);
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const render = (load: UsageMeterProps['load'], running = false) =>
    act(async () => root.render(<UsageMeter load={load} running={running} />));
  const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const ring = () => host.querySelector('button');

  it('首屏空闲取一次；打开时按原百分比与重置时间显示，未知重置时间留空', async () => {
    const load = vi.fn(async () => valid);
    await render(load);
    expect(load).not.toHaveBeenCalled();
    await tick(1500);
    expect(ring()?.title).toBe('订阅额度：当前会话已使用 72%');
    await act(async () => ring()!.click());
    expect(load.mock.calls).toEqual([[false], [true]]);
    expect([...host.querySelectorAll('[role="progressbar"]')].map(el => el.getAttribute('aria-valuenow'))).toEqual(['72', '0']);
    expect([...host.querySelectorAll('.cz-usage__sub')].map(el => el.textContent)).toEqual(['25 分钟后重置', '']);
    expect(valid.at).toBe(at);
    expect(valid.limits[0].resetsAt).toBe(resetsAt);
  });

  it.each([['critical', 42], ['warning', 42], ['critical', 80]] as const)('上游给出 %s 时，已用 %i%% 的圆环和明细都按它显示', async (severity, percent) => {
    await render(async () => ({ at, limits: [{ kind: 'session', percent, severity, resetsAt: null }] }));
    await tick(1500);
    expect(ring()?.className).toContain(`is-${severity}`);
    await act(async () => ring()!.click());
    expect(host.querySelector('.cz-usage__row')?.className).toContain(`is-${severity}`);
  });

  it.each<[string, UsageInfo | null]>([
    ['旧响应缺 limits', missing], ['非数组', malformed], ['数组元素异常', broken],
    ['空数组', { at, limits: [] }], ['取空', null],
  ])('轮末%s不留原圆环和弹层', async (_, result) => {
    const load = vi.fn<UsageMeterProps['load']>(async refresh => refresh === 'turn' ? result : valid);
    await render(load, true);
    await tick(1500);
    await act(async () => ring()!.click());
    expect(host.querySelector('[role="dialog"]')).not.toBeNull();
    await render(load);
    expect(load.mock.calls).toEqual([[false], [true], ['turn']]);
    expect(host.childElementCount).toBe(0);
    expect(hasOpenLayer()).toBe(false);
  });

  it('换账号立即清除旧圆环，旧请求迟到不覆盖新账号，读取失败不显示旧值', async () => {
    let finish!: (value: UsageInfo) => void;
    const late = new Promise<UsageInfo>(resolve => { finish = resolve; });
    const first = vi.fn<UsageMeterProps['load']>(async refresh => refresh === 'turn' ? late : valid);
    const second = vi.fn(async () => ({ at, limits: [valid.limits[1]] }));
    await render(first, true);
    await tick(1500);
    expect(ring()?.title).toContain('72%');
    await render(first);
    await render(second);
    expect(ring()).toBeNull();
    expect(second).not.toHaveBeenCalled();
    await tick(500);
    expect(ring()?.title).toContain('本周已使用 0%');
    await act(async () => finish(valid));
    expect(ring()?.title).toContain('本周已使用 0%');
    await render(async () => { throw new Error('mock'); });
    expect(ring()).toBeNull();
    await tick(500);
    expect(ring()).toBeNull();
    expect(first.mock.calls).toEqual([[false], ['turn']]);
    expect(second.mock.calls).toEqual([[false]]);
  });

  it('严格模式下只有同一目标结束才通知；快照换 load 不打断本轮，换身份即使复用 load 也不串轮', async () => {
    const first = vi.fn<UsageMeterProps['load']>(async () => valid);
    const second = vi.fn<UsageMeterProps['load']>(async () => ({ at, limits: [valid.limits[1]] }));
    const show = (usageTarget: object, running: boolean, load = first) => act(async () => root.render(
      <StrictMode><UsageMeter {...{ usageTarget, running, load }} /></StrictMode>,
    ));
    const a = {}, b = {}, c = {};
    await show(a, true);
    await tick(1500);
    expect(ring()?.title).toContain('72%');
    await show(b, false);
    expect(ring()).toBeNull();
    await show(b, true);
    await show(c, false, second);
    expect(first.mock.calls).toEqual([[false]]);
    expect(second).not.toHaveBeenCalled();
    await show(c, true);
    await show(c, false, second);
    await show(c, false, second);
    expect(second.mock.calls).toEqual([['turn']]);
    expect(ring()?.title).toContain('本周已使用 0%');
  });

  it('严格模式下挂载时已在运行也通知一次；运行中 A→B→A 永久作废本轮，下一轮恢复', async () => {
    const load = vi.fn<UsageMeterProps['load']>(async () => valid);
    const a = {}, b = {};
    const show = (usageTarget: object, running: boolean) => act(async () => root.render(
      <StrictMode><UsageMeter {...{ usageTarget, running, load }} /></StrictMode>,
    ));
    await show(a, true);
    await show(a, false);
    await show(a, false);
    expect(load.mock.calls).toEqual([['turn']]);
    await show(a, true);
    await show(b, true);
    await show(a, true);
    await show(a, false);
    expect(load.mock.calls).toEqual([['turn']]);
    await show(a, true);
    await show(a, false);
    expect(load.mock.calls).toEqual([['turn'], ['turn']]);
  });

  it('同目标换 load 等待期间保留按钮、焦点、弹层和 Esc 层，旧回执不能替换新值', async () => {
    const usageTarget = {};
    const show = (load: UsageMeterProps['load']) => act(async () => root.render(
      <UsageMeter load={load} usageTarget={usageTarget} running={false} />,
    ));
    const sample = (percent: number) => ({ at, limits: [{ ...valid.limits[0], percent }] });
    let old!: (v: UsageInfo) => void;
    let finish!: (v: UsageInfo) => void;
    const first = vi.fn<UsageMeterProps['load']>(async refresh => refresh ? new Promise(done => { old = done; }) : sample(32));
    const second = vi.fn<UsageMeterProps['load']>(() => new Promise(done => { finish = done; }));
    await show(first);
    await tick(1500);
    const button = ring()!;
    button.focus();
    await act(async () => button.click());
    const dialog = host.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    const check = (percent: number) => {
      expect(ring()).toBe(button);
      expect(document.activeElement).toBe(button);
      expect(button.title).toContain(`${percent}%`);
      expect(button.getAttribute('aria-expanded')).toBe('true');
      expect(host.querySelector('[role="dialog"]')).toBe(dialog);
      expect(hasOpenLayer()).toBe(true);
    };
    await show(second);
    check(32);
    await tick(1500);
    check(32);
    expect(second.mock.calls).toEqual([[false]]);
    await act(async () => finish(sample(57)));
    check(57);
    await act(async () => old(sample(99)));
    check(57);
    act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
    expect(hasOpenLayer()).toBe(false);
    expect(button.getAttribute('aria-expanded')).toBe('false');
  });

  it.each([true, false])('打开的 A 换到有效 B，立即清环并释放弹层，B 不自动展开（传目标：%s）', async explicit => {
    const show = (load: UsageMeterProps['load'], target: object) => act(async () => root.render(
      <UsageMeter load={load} usageTarget={explicit ? target : undefined} running={false} />,
    ));
    let finish!: (v: UsageInfo) => void;
    const next = vi.fn<UsageMeterProps['load']>(() => new Promise(done => { finish = done; }));
    await show(async () => ({ at, limits: [{ ...valid.limits[0], percent: 32 }] }), {});
    await tick(1500);
    await act(async () => ring()!.click());
    expect(hasOpenLayer()).toBe(true);
    await show(next, {});
    expect(ring()).toBeNull();
    expect(hasOpenLayer()).toBe(false);
    expect(next.mock.calls).toEqual([[false]]);
    await act(async () => finish({ at, limits: [{ ...valid.limits[0], percent: 49 }] }));
    expect(ring()?.title).toContain('49%');
    expect(ring()?.getAttribute('aria-expanded')).toBe('false');
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(hasOpenLayer()).toBe(false);
  });

  it('启用退场动画时换目标，旧弹层不能短暂展示新目标额度', async () => {
    const animate = vi.spyOn(motion, 'motionOK').mockReturnValue(true);
    try {
      const load = vi.fn<UsageMeterProps['load']>(async () => valid);
      const show = (usageTarget: object, percent: number) => act(async () => root.render(
        <UsageMeter load={load} usageTarget={usageTarget} running={false}
          usageSnapshot={{ at, limits: [{ ...valid.limits[0], percent }] }} />,
      ));
      await show({}, 32);
      await act(async () => ring()!.click());
      expect(host.querySelector('[role="dialog"]')?.textContent).toContain('32%');
      await show({}, 49);
      expect(ring()?.title).toContain('49%');
      expect(host.querySelector('[role="dialog"]')).toBeNull();
      expect(hasOpenLayer()).toBe(false);
    } finally {
      animate.mockRestore();
    }
  });

  it('同目标只换 load 时也不能保留已到重置点的窗口', async () => {
    const usageTarget = {};
    const show = (load: UsageMeterProps['load']) => act(async () => root.render(
      <UsageMeter load={load} usageTarget={usageTarget} running={false} />,
    ));
    await show(async () => ({ at, limits: [valid.limits[0]] }));
    await tick(1500);
    await act(async () => ring()!.click());
    expect(hasOpenLayer()).toBe(true);
    vi.setSystemTime(resetsAt);
    let finish!: (v: UsageInfo) => void;
    await show(() => new Promise(done => { finish = done; }));
    expect(ring()).toBeNull();
    expect(hasOpenLayer()).toBe(false);
    await act(async () => finish(valid));
    expect(ring()?.title).toContain('本周已使用 0%');
    expect(ring()?.getAttribute('aria-expanded')).toBe('false');
  });

  it('异步结果到达时已到重置点，不显示该窗口，不推算新时间', async () => {
    let resolve!: (info: UsageInfo) => void;
    const load = vi.fn(() => new Promise<UsageInfo>(done => { resolve = done; }));
    await render(load);
    await tick(1500);
    vi.setSystemTime(resetsAt);
    await act(async () => resolve(valid));
    expect(ring()?.title).toContain('本周已使用 0%');
    expect(valid.limits[0].resetsAt).toBe(resetsAt);
    expect(valid.at).toBe(at);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it.each(['旧成功', '旧失败', '新结果为空'])('同 load 逆序：%s 不覆盖最后一次结果或改变弹层', async scenario => {
    let resolve!: (info: UsageInfo) => void;
    let reject!: (error: Error) => void;
    const late = new Promise<UsageInfo>((done, fail) => { resolve = done; reject = fail; });
    const load = vi.fn<UsageMeterProps['load']>(async refresh => {
      if (refresh === true) return late;
      if (refresh === 'turn') return scenario === '新结果为空' ? null : { at, limits: [valid.limits[1]] };
      return valid;
    });
    await render(load, true);
    await tick(1500);
    await act(async () => ring()!.click());
    await render(load);
    const open = scenario !== '新结果为空';
    expect(hasOpenLayer()).toBe(open);
    await act(async () => scenario === '旧失败' ? reject(new Error('mock')) : resolve(valid));
    expect(ring()?.title).toBe(open ? '订阅额度：本周已使用 0%' : undefined);
    expect(hasOpenLayer()).toBe(open);
    expect(load.mock.calls).toEqual([[false], [true], ['turn']]);
  });

  it('严格模式下弹层已打开时换号立即取一次，旧快照无窗口则关闭', async () => {
    const first = vi.fn(async () => valid);
    const second = vi.fn(async () => missing);
    const show = (load: UsageMeterProps['load']) => act(async () => root.render(
      <StrictMode><UsageMeter load={load} running={false} /></StrictMode>,
    ));
    await show(first);
    await tick(1500);
    await act(async () => ring()!.click());
    expect(hasOpenLayer()).toBe(true);
    await show(second);
    expect(host.childElementCount).toBe(0);
    expect(hasOpenLayer()).toBe(false);
    await tick(1500);
    expect(first.mock.calls).toEqual([[false], [true]]);
    expect(second.mock.calls).toEqual([[false]]);
  });
});
