// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { UsageInfo } from '@cosyee/shared';
import { SwitchAccountDialog, lowText, remainPct, type SwitchAccountDialogProps } from './SwitchAccountDialog';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
});

const q = (...pcts: number[]): UsageInfo => ({
  at: 0,
  limits: pcts.map((percent, i) => ({ kind: i === 0 ? 'session' : 'weekly', percent, severity: 'normal', resetsAt: null })),
});

function mount(p: Partial<SwitchAccountDialogProps> = {}) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  const props: SwitchAccountDialogProps = {
    from: { id: 'a', label: '个人 Max' },
    targets: [
      { id: 'b', label: '团队 Pro', quota: q(36, 10) },
      { id: 'c', label: '工作账号', quota: q(97) },
      { id: 'd', label: '备用', disabled: true, note: '未登录' },
    ],
    modeChoice: true,
    running: false,
    onConfirm: vi.fn(),
    onClose: vi.fn(),
    ...p,
  };
  act(() => root!.render(<SwitchAccountDialog {...props} />));
  return props;
}
const dlg = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
const radios = () => [...dlg().querySelectorAll<HTMLButtonElement>('.cz-swacct__opt')];
const btn = (text: string) => [...dlg().querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === text)!;
const click = async (el: Element) => act(async () => void el.dispatchEvent(new MouseEvent('click', { bubbles: true })));

describe('remainPct', () => {
  it('取用量最高的窗口；没有数据为 null', () => {
    expect(remainPct(q(36, 80))).toBe(20);
    expect(remainPct(null)).toBeNull();
    expect(remainPct(q())).toBeNull();
  });
});

describe('SwitchAccountDialog', () => {
  it('默认选第一个可用账号，显示剩余额度；不可用账号禁用并说明原因', () => {
    mount();
    expect(dlg().querySelector('.cz-swacct__route')!.textContent).toContain('个人 Max');
    expect(dlg().querySelector('.cz-swacct__to')!.textContent).toBe('团队 Pro');
    expect(radios().map((r) => r.getAttribute('aria-checked'))).toEqual(['true', 'false', 'false']);
    expect(radios()[0]!.textContent).toContain('余 64%');
    expect(radios()[2]!.disabled).toBe(true);
    expect(radios()[2]!.textContent).toContain('未登录');
  });

  it('列出重新写缓存的花费；选了额度不足 5% 的账号时醒目提示', async () => {
    mount({ contextTokens: 120_000, recacheUsd: 0.45 });
    expect(dlg().textContent).toContain('重新写缓存');
    expect(dlg().textContent).toContain('$0.45');
    expect(dlg().querySelector('[role="alert"]')).toBeNull();
    await click(radios()[1]!);
    expect(dlg().querySelector('[role="alert"]')!.textContent).toContain('工作账号');
    expect(dlg().querySelector('[role="alert"]')!.textContent).toContain('只剩 3%');
  });

  it('低额度文案：没用完说「可能很快用尽」，0% 说「已用尽」并带重置时间', () => {
    const now = Date.UTC(2026, 0, 1, 0, 0);
    const win = { key: 'k', label: '5h', percent: 100, severity: 'critical' as const, resetsAt: now + 134 * 60_000 };
    expect(lowText('cosyeex', { ...win, percent: 97 }, 3, now)).toBe('cosyeex 的「5h」额度只剩 3%，切过去可能很快用尽。');
    expect(lowText('cosyeex', win, 0, now)).toBe('cosyeex 的「5h」额度已用尽，切过去请求会被限制，2小时14分后重置。');
    expect(lowText('cosyeex', { ...win, resetsAt: null }, 0, now)).toBe('cosyeex 的「5h」额度已用尽，切过去请求会被限制，要等额度重置。');
  });

  it('切换模式：选「固定」后确认，回调目标与方式', async () => {
    const p = mount({ initial: 'c' });
    const fixed = [...dlg().querySelectorAll<HTMLElement>('[role="radio"], button')].find((b) => b.textContent === '固定')!;
    await click(fixed);
    await click(btn('切换'));
    expect(p.onConfirm).toHaveBeenCalledWith('c', 'pin');
  });

  it('并行模式没有单次 / 固定，一律固定', async () => {
    const p = mount({ modeChoice: false });
    expect(dlg().textContent).not.toContain('单次');
    await click(btn('切换'));
    expect(p.onConfirm).toHaveBeenCalledWith('b', 'pin');
  });

  it('会话正在执行：说明会在安全点切换，按钮文案随之变化', () => {
    mount({ running: true });
    expect(dlg().textContent).toContain('会在下一个安全点');
    expect(btn('在安全点切换')).toBeTruthy();
  });

  it('确认失败：留在对话框里显示错误', async () => {
    mount({ onConfirm: vi.fn().mockRejectedValue(new Error('目标账号未登录')) });
    await click(btn('切换'));
    expect(dlg().textContent).toContain('目标账号未登录');
  });
});
