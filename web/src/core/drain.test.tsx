// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DrainStateView } from '@cosyee/shared';
import { IDLE_DRAIN_STATE, normalizeDrainState, remainingDrainSeconds } from './drain';
import { DrainBanner } from '../ui/app/DrainBanner';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement | null = null;
let root: Root | null = null;

function mount(node: JSX.Element) {
  if (!host) {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  }
  act(() => root!.render(node));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
});

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  host?.remove();
  host = null;
  vi.useRealTimers();
});

describe('drain 状态工具函数', () => {
  it('normalizeDrainState：非激活或 idle 归为 IDLE_DRAIN_STATE', () => {
    expect(normalizeDrainState(null)).toBe(IDLE_DRAIN_STATE);
    expect(normalizeDrainState(undefined)).toBe(IDLE_DRAIN_STATE);
    expect(normalizeDrainState({ active: false, phase: 'draining' })).toBe(IDLE_DRAIN_STATE);
    expect(normalizeDrainState({ active: true, phase: 'idle' })).toBe(IDLE_DRAIN_STATE);

    const draining: DrainStateView = { active: true, phase: 'draining', reason: 'rebuild', deadlineAt: 130_000 };
    expect(normalizeDrainState(draining)).toBe(draining);
  });

  it('remainingDrainSeconds：仅 draining 且有 deadlineAt 时返回向上取整秒数，不小于 0', () => {
    expect(remainingDrainSeconds(IDLE_DRAIN_STATE, 100_000)).toBeNull();
    expect(remainingDrainSeconds({ active: true, phase: 'drained', deadlineAt: 130_000 }, 100_000)).toBeNull();
    expect(remainingDrainSeconds({ active: true, phase: 'draining' }, 100_000)).toBeNull();
    expect(remainingDrainSeconds({ active: true, phase: 'draining', deadlineAt: 109_200 }, 100_000)).toBe(10);
    expect(remainingDrainSeconds({ active: true, phase: 'draining', deadlineAt: 95_000 }, 100_000)).toBe(0);
  });
});

describe('DrainBanner', () => {
  it('idle 或 hidden=true 时不渲染', () => {
    mount(<DrainBanner state={IDLE_DRAIN_STATE} />);
    expect(document.querySelector('.cz-drain')).toBeNull();

    mount(<DrainBanner state={{ active: true, phase: 'draining', deadlineAt: 120_000 }} hidden />);
    expect(document.querySelector('.cz-drain')).toBeNull();
  });

  it('draining 展示文案与每秒刷新的倒计时，无 deadlineAt 时不显示倒计时', () => {
    mount(<DrainBanner state={{ active: true, phase: 'draining', reason: 'rebuild', deadlineAt: 112_000 }} />);
    const el = document.querySelector('.cz-drain')!;
    expect(el.textContent).toContain('正在准备重启：等待进行中的任务停到安全点…');
    expect(document.querySelector('.cz-drain__countdown')!.textContent).toContain('12s');

    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(document.querySelector('.cz-drain__countdown')!.textContent).toContain('9s');

    mount(<DrainBanner state={{ active: true, phase: 'draining', reason: 'rebuild' }} />);
    expect(document.querySelector('.cz-drain__countdown')).toBeNull();
  });

  it('drained 展示即将重启文案，不显示倒计时', () => {
    mount(<DrainBanner state={{ active: true, phase: 'drained', reason: 'rebuild', deadlineAt: 120_000 }} />);
    const el = document.querySelector('.cz-drain')!;
    expect(el.getAttribute('data-drain-phase')).toBe('drained');
    expect(el.textContent).toContain('即将重启，稍后自动恢复');
    expect(document.querySelector('.cz-drain__countdown')).toBeNull();
  });
});
