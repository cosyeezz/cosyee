// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { SetupNeed, StopInfo } from '@cosyee/shared';
import { MANAGE_OPEN_EVENT } from '../manage/open';
import { PLACEMENT_OPEN_EVENT } from '../setup/open';
import { StopNotice, type StopNoticeProps } from './StopNotice';
import { openSelect, pickSelect, selectValue } from '../kit/selectTestUtils';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;
afterEach(() => {
  vi.useRealTimers();
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
});

async function mount(props: StopNoticeProps) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root!.render(<StopNotice {...props} />));
}

const click = async (el: Element) => act(async () => void el.dispatchEvent(new MouseEvent('click', { bubbles: true })));
const buttons = () => [...host!.querySelectorAll<HTMLButtonElement>('button')];

describe('StopNotice', () => {
  it('交接设置加载中禁立即执行，失败后按钮只重读', async () => {
    const props: StopNoticeProps = {
      stop: { kind: 'rate_limit', state: 'waiting', attempts: 0, at: 1, reason: 'limit', retryAt: Date.now() + 60000, onReset: 'handoff' },
      onHandoff: vi.fn(), onHandoffNow: vi.fn(), onResetAction: vi.fn(),
    };
    await mount({ ...props, handoffLoading: true });
    expect(buttons().find(b => b.textContent === '立即执行')?.disabled).toBe(true);
    const retry = vi.fn();
    await act(async () => root!.render(<StopNotice {...props} onRetryPrefs={retry} />));
    await click(buttons().find(b => b.textContent === '重试读取')!);
    expect(retry).toHaveBeenCalledOnce();
    expect(props.onHandoffNow).not.toHaveBeenCalled();
  });

  it('账号没选网络时主按钮是去选择网络，其他原因不出现', async () => {
    const onChooseNetwork = vi.fn();
    const stop: StopInfo = { kind: 'fatal', state: 'stopped', attempts: 0, at: 1, reason: '沙箱或网络出口不可用：请先为账号选择网络' };
    await mount({ stop, onRetryNow: () => {}, onChooseNetwork });
    const buttons = [...document.querySelectorAll<HTMLButtonElement>('.cz-flow__stop-btn')];
    expect(buttons.map((b) => b.textContent)).toEqual(['去选择网络', '重试']);
    expect(document.querySelectorAll('.cz-flow__stop-btn--primary')).toHaveLength(1);
    await act(async () => buttons[0]!.click());
    expect(onChooseNetwork).toHaveBeenCalledOnce();
    await act(async () => root!.render(<StopNotice stop={{ ...stop, reason: '节点断开' }} onRetryNow={() => {}} onChooseNetwork={onChooseNetwork} />));
    expect(document.body.textContent).not.toContain('去选择网络');
  });

  it('带 setup 时按缺的那一项给唯一主按钮，点击跳到对应位置；不看原因文字', async () => {
    const seen: [string, unknown][] = [];
    const on = (e: Event) => void seen.push([e.type, (e as CustomEvent).detail]);
    const events = [MANAGE_OPEN_EVENT, PLACEMENT_OPEN_EVENT];
    for (const type of events) window.addEventListener(type, on);
    const target = { initialTab: 'accounts', initialKind: 'codex', initialAccount: 'x1' };
    const cases: [SetupNeed, string, string, unknown][] = [
      ['engine', '查看运行位置', PLACEMENT_OPEN_EVENT, null],
      ['account', '管理账号', MANAGE_OPEN_EVENT, target],
      ['login', '去登录', MANAGE_OPEN_EVENT, target],
      ['network', '去选择网络', MANAGE_OPEN_EVENT, target],
      ['vm', '查看虚拟机', MANAGE_OPEN_EVENT, { initialTab: 'vm' }],
      ['install', '去安装', MANAGE_OPEN_EVENT, { ...target, install: true }],
    ];
    const onChooseNetwork = vi.fn();
    try {
      for (const [need, label, type, detail] of cases) {
        const stop: StopInfo = { kind: 'fatal', state: 'stopped', attempts: 0, at: 1, reason: '请先选择网络', setup: { need, type: 'codex', accountId: 'x1' } };
        await mount({ stop, onRetryNow: () => {}, onChooseNetwork });
        expect(buttons().map((b) => b.textContent)).toEqual([label, '重试']);
        expect(host!.querySelectorAll('.cz-flow__stop-btn--primary')).toHaveLength(1);
        await click(buttons()[0]!);
        expect(seen.splice(0)).toEqual([[type, detail]]);
        act(() => root!.unmount());
        host!.remove();
      }
      expect(onChooseNetwork).not.toHaveBeenCalled();
      // 查不清是否送达时先处置消息，不给跳转
      await mount({ stop: { kind: 'fatal', state: 'stopped', attempts: 0, at: 1, reason: '没登录', undelivered: 'm1', setup: { need: 'login', type: 'codex' } }, onResolveDelivery: vi.fn() });
      expect(buttons().map((b) => b.textContent)).toEqual(['重新发送', '放弃']);
    } finally {
      for (const type of events) window.removeEventListener(type, on);
    }
  });

  it('waiting（rate_limit）：显示倒计时与两个按钮，点击触发对应回调', async () => {
    const now = new Date(2026, 10, 24, 14, 0, 0).getTime();
    const retryAt = now + 2 * 60_000 + 30_000;
    const onRetryNow = vi.fn();
    const onRetryCancel = vi.fn();
    const stop: StopInfo = {
      kind: 'rate_limit',
      reason: "You've hit your 5-hour limit · resets 9pm",
      retryAt,
      attempts: 0,
      state: 'waiting',
      at: now,
    };

    await mount({ stop, onRetryNow, onRetryCancel, now });
    expect(host!.textContent).toContain('已达额度上限 · 2 分 30 秒后自动重试');
    expect(host!.querySelector('.cz-flow__stop-text')?.getAttribute('title')).toBe(stop.reason);

    const btns = buttons();
    expect(btns.map((b) => b.textContent)).toEqual(['立即重试', '取消']);
    await click(btns[0]);
    await click(btns[1]);
    expect(onRetryNow).toHaveBeenCalledTimes(1);
    expect(onRetryCancel).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['waiting', 6000, '5 秒后自动重试（第 3 次）', ['立即重试', '取消']],
    ['waiting', undefined, '等待自动重试（第 3 次）', ['立即重试', '取消']],
    ['retrying', undefined, '正在自动重试（第 2 次）', []],
    ['gave_up', undefined, '自动重试次数已用完', ['重试']],
    ['stopped', undefined, '已取消自动重试', ['重试']],
  ] as const)('concurrency：%s（retryAt=%s）显示并发限制及对应操作', async (state, retryAt, status, actions) => {
    const stop: StopInfo = { kind: 'concurrency', state, retryAt, attempts: 2, at: 1000, reason: 'Too many concurrent requests' };
    const onRetryNow = vi.fn();
    const onRetryCancel = vi.fn();
    await mount({ stop, now: 1000, onRetryNow, onRetryCancel });
    expect(host!.querySelector('.cz-flow__stop-text')?.textContent).toBe(`当前账号并发已达上限 · ${status}`);
    expect(buttons().map(b => b.textContent)).toEqual(actions);
    if (actions.length) {
      await click(buttons()[0]);
      expect(onRetryNow).toHaveBeenCalledOnce();
    }
    if (state === 'waiting') {
      await click(buttons()[1]);
      expect(onRetryCancel).toHaveBeenCalledOnce();
    }
  });

  it('waiting（transient）：秒级与分秒倒计时，每秒自动刷新直至即将自动重试', async () => {
    vi.useFakeTimers();
    const base = new Date(2026, 10, 24, 14, 0, 0).getTime();
    vi.setSystemTime(base);
    const stop: StopInfo = {
      kind: 'transient',
      reason: 'API Error: 529 overloaded',
      retryAt: base + 61_000,
      attempts: 1,
      state: 'waiting',
      at: base,
    };

    await mount({ stop, onRetryNow: vi.fn(), onRetryCancel: vi.fn() });
    expect(host!.textContent).toContain('请求异常中断 · 1 分 1 秒后自动重试（第 2 次）');

    await act(async () => { vi.advanceTimersByTime(2_000); });
    expect(host!.textContent).toContain('请求异常中断 · 59 秒后自动重试（第 2 次）');

    await act(async () => { vi.advanceTimersByTime(59_000); });
    expect(host!.textContent).toContain('请求异常中断 · 即将自动重试（第 2 次）');
  });

  it('stopped：显示原因（title 为全文）与「重试」按钮', async () => {
    const onRetryNow = vi.fn();
    const stop: StopInfo = {
      kind: 'fatal',
      reason: 'Prompt is too long\n请压缩上下文后重试',
      attempts: 0,
      state: 'stopped',
      at: Date.now(),
    };

    await mount({ stop, onRetryNow, onRetryCancel: vi.fn() });
    const textEl = host!.querySelector('.cz-flow__stop-text')!;
    expect(textEl.textContent).toBe('Prompt is too long 请压缩上下文后重试');
    expect(textEl.getAttribute('title')).toBe(stop.reason);
    const btns = buttons();
    expect(btns.map((b) => b.textContent)).toEqual(['重试']);
    await click(btns[0]);
    expect(onRetryNow).toHaveBeenCalledTimes(1);
  });

  it('gave_up：显示多次自动重试失败 + 原因 + 重试按钮', async () => {
    const stop: StopInfo = {
      kind: 'transient',
      reason: '503 Service Unavailable',
      attempts: 3,
      state: 'gave_up',
      at: Date.now(),
    };

    await mount({ stop, onRetryNow: vi.fn() });
    expect(host!.textContent).toContain('多次自动重试失败 · 503 Service Unavailable');
    expect(buttons().map((b) => b.textContent)).toEqual(['重试']);
  });

  it('retrying：显示「正在自动重试」进行态，不渲染操作按钮', async () => {
    const stop: StopInfo = {
      kind: 'rate_limit',
      reason: 'limit',
      attempts: 1,
      state: 'retrying',
      at: Date.now(),
    };

    await mount({ stop, onRetryNow: vi.fn(), onRetryCancel: vi.fn() });
    const el = host!.querySelector('.cz-flow__stop.is-retrying');
    expect(el).not.toBeNull();
    expect(el?.getAttribute('aria-busy')).toBe('true');
    expect(host!.textContent).toContain('正在自动重试');
    expect(buttons()).toHaveLength(0);
  });

  it('retrying（transient）：显示「正在自动重试」与重试次数', async () => {
    const stop: StopInfo = {
      kind: 'transient',
      reason: '529',
      attempts: 2,
      state: 'retrying',
      at: Date.now(),
    };

    await mount({ stop, onRetryNow: vi.fn(), onRetryCancel: vi.fn() });
    expect(host!.textContent).toContain('正在自动重试（第 2 次）');
    expect(buttons()).toHaveLength(0);
  });

  it('stopped（interrupted）：显示重启中断文案与「重试」按钮，点击触发 onRetryNow', async () => {
    const onRetryNow = vi.fn();
    const stop: StopInfo = {
      kind: 'interrupted',
      reason: '服务重启，这一轮没有执行完',
      attempts: 0,
      state: 'stopped',
      at: Date.now(),
    };

    await mount({ stop, onRetryNow, onRetryCancel: vi.fn() });
    expect(host!.querySelector('.cz-flow__stop.is-stopped.is-interrupted')).not.toBeNull();
    expect(host!.querySelector('.cz-flow__stop-text')?.textContent).toBe('服务重启，这一轮没有执行完');
    const btns = buttons();
    expect(btns.map((b) => b.textContent)).toEqual(['重试']);
    await click(btns[0]);
    expect(onRetryNow).toHaveBeenCalledTimes(1);
  });

  it('stopped（interrupted 无 reason）：兜底显示默认重启中断文案', async () => {
    const stop: StopInfo = {
      kind: 'interrupted',
      reason: '   ',
      attempts: 0,
      state: 'stopped',
      at: Date.now(),
    };

    await mount({ stop, onRetryNow: vi.fn() });
    expect(host!.querySelector('.cz-flow__stop-text')?.textContent).toBe('服务重启，这一轮没有执行完');
  });

  it('waiting（interrupted）：沿用 transient 的异常中断倒计时文案', async () => {
    const now = new Date(2026, 10, 24, 14, 0, 0).getTime();
    const retryAt = now + 5 * 60_000;
    const stop: StopInfo = {
      kind: 'interrupted',
      reason: '服务重启',
      retryAt,
      attempts: 0,
      state: 'waiting',
      at: now,
    };

    await mount({ stop, onRetryNow: vi.fn(), onRetryCancel: vi.fn(), now });
    expect(host!.textContent).toContain('请求异常中断 · 5 分 0 秒后自动重试（第 1 次）');
  });
});

describe('StopNotice 重试 / 整理到新会话执行', () => {
  const now = new Date(2026, 10, 24, 14, 0, 0).getTime();
  const waiting: StopInfo = { kind: 'rate_limit', reason: 'limit', retryAt: now + 90_000, attempts: 0, state: 'waiting', at: now };
  const stopped: StopInfo = { ...waiting, state: 'stopped', retryAt: undefined };
  const resetTrig = () => host!.querySelector<HTMLElement>('[aria-label="额度重置到点后"]');
  const nextTrig = () => host!.querySelector<HTMLElement>('[aria-label="接下来怎么做"]');
  const modelTrig = () => host!.querySelector<HTMLElement>('[aria-label="压缩模型"]');
  const accountTrig = () => host!.querySelector<HTMLElement>('[aria-label="压缩账号"]');
  const btn = (text: string) => [...host!.querySelectorAll<HTMLButtonElement>('.cz-flow__stop-btn')].find((b) => b.textContent === text)!;
  const texts = () => [...host!.querySelectorAll<HTMLButtonElement>('.cz-flow__stop-btn')].map((b) => b.textContent);

  const first = { account: 'a:b', model: 'c' };
  const second = { account: 'a', model: 'b:c' };
  const other = { account: first.account, model: 'opus' };
  const compactAccounts = [{ account: first.account, label: '工作' }, { account: second.account, label: '个人' }];
  const compactChoices = [
    { target: first, label: '工作 · Sonnet' },
    { target: other, label: '工作 · Opus' },
    { target: second, label: '个人 · Opus' },
  ];
  const compactProps = () => ({
    stop: waiting, now, compactAccounts, compactChoices, onNeedCompactModels: vi.fn(), onCompactNow: vi.fn(), onResetAction: vi.fn(),
    onHandoff: vi.fn(), onHandoffNow: vi.fn(), onRetryNow: vi.fn(), onRetryCancel: vi.fn(),
  });

  it('额度等待时选择压缩默认回写首项，切换模型按完整账号和模型分派立即执行，改选重试清除目标', async () => {
    const props = compactProps();
    await mount(props);
    expect(await openSelect(resetTrig()!)).toEqual(['自动重试', '交给新会话', '压缩后继续执行']);
    expect(props.onNeedCompactModels).not.toHaveBeenCalled();
    await pickSelect(resetTrig()!, 'compact');
    expect(props.onNeedCompactModels.mock.calls).toEqual([[first.account]]);
    expect(props.onResetAction).toHaveBeenCalledWith('compact', first);
    expect(modelTrig()!.textContent).toBe('工作 · Sonnet');
    const firstValue = selectValue(modelTrig()!);
    expect(await openSelect(modelTrig()!)).toEqual(['工作 · Sonnet', '工作 · Opus']);
    expect(props.onNeedCompactModels).toHaveBeenCalledTimes(2);
    const values = [...document.querySelectorAll<HTMLElement>('[role="option"]')].map(selectValue);
    expect(values[0]).not.toBe(values[1]);
    await pickSelect(modelTrig()!, values[1]!);
    expect(props.onResetAction).toHaveBeenLastCalledWith('compact', other);
    await pickSelect(accountTrig()!, second.account);
    expect(props.onNeedCompactModels.mock.calls).toEqual([[first.account], [first.account], [second.account]]);
    expect(selectValue(modelTrig()!)).not.toBe(firstValue);
    expect(props.onResetAction).toHaveBeenLastCalledWith('compact', second);
    expect(texts()).toEqual(['立即执行', '取消']);
    await click(btn('立即执行'));
    expect(props.onCompactNow).toHaveBeenCalledWith(second);
    expect(props.onRetryNow).not.toHaveBeenCalled();
    expect(props.onHandoffNow).not.toHaveBeenCalled();
    await pickSelect(resetTrig()!, 'retry');
    expect(props.onResetAction).toHaveBeenLastCalledWith('retry');
    expect(modelTrig()).toBeNull();
    await pickSelect(resetTrig()!, 'compact');
    expect(props.onResetAction).toHaveBeenLastCalledWith('compact', first);
  });

  it('模型或动作回写失败都退回已保存的压缩目标，服务端只改目标也同步', async () => {
    const props = compactProps();
    const stop: StopInfo = { ...waiting, onReset: 'compact', onResetCompact: second };
    props.onResetAction.mockRejectedValue(new Error('400'));
    await mount({ ...props, stop });
    expect(modelTrig()!.textContent).toBe('个人 · Opus');
    expect(props.onNeedCompactModels).not.toHaveBeenCalled();
    await pickSelect(accountTrig()!, first.account);
    expect(props.onResetAction).toHaveBeenCalledWith('compact', first);
    expect(modelTrig()!.textContent).toBe('个人 · Opus');
    await pickSelect(resetTrig()!, 'handoff');
    expect(selectValue(resetTrig()!)).toBe('compact');
    expect(modelTrig()!.textContent).toBe('个人 · Opus');
    await act(async () => root!.render(<StopNotice {...props} stop={{ ...stop, onResetCompact: first }} />));
    expect(modelTrig()!.textContent).toBe('工作 · Sonnet');
    await openSelect(modelTrig()!);
    await pickSelect(modelTrig()!, selectValue(document.querySelectorAll<HTMLElement>('[role="option"]')[1]!));
    expect(props.onResetAction).toHaveBeenLastCalledWith('compact', other);
    expect(modelTrig()!.textContent).toBe('工作 · Sonnet');
  });

  it('初始没有模型也可选压缩，换号清目标，旧结果不回写，当前列表到达只保存一次', async () => {
    const props = compactProps();
    await mount({ ...props, compactChoices: [] });
    expect(props.onNeedCompactModels).not.toHaveBeenCalled();
    await pickSelect(resetTrig()!, 'compact');
    expect(props.onNeedCompactModels.mock.calls).toEqual([[first.account]]);
    expect(props.onResetAction).not.toHaveBeenCalled();
    await pickSelect(accountTrig()!, second.account);
    expect(props.onNeedCompactModels.mock.calls).toEqual([[first.account], [second.account]]);
    await act(async () => root!.render(<StopNotice {...props} compactChoices={[compactChoices[0]!]} compactModelState={{ account: second.account, status: 'loading' }} />));
    expect(modelTrig()!.textContent).toBe('正在加载模型…');
    await click(btn('立即执行'));
    expect(props.onCompactNow).not.toHaveBeenCalled();
    expect(props.onResetAction).not.toHaveBeenCalled();
    await act(async () => root!.render(<StopNotice {...props} compactModelState={{ account: second.account, status: 'ready' }} />));
    expect(modelTrig()!.textContent).toBe('个人 · Opus');
    expect(props.onResetAction.mock.calls).toEqual([['compact', second]]);
    await act(async () => root!.render(<StopNotice {...props} compactChoices={[...compactChoices]} />));
    expect(props.onResetAction).toHaveBeenCalledTimes(1);
    await act(async () => root!.render(<StopNotice {...props} compactChoices={[compactChoices[2]!]} />));
    await pickSelect(accountTrig()!, first.account);
    expect(selectValue(modelTrig()!)).toBe('');
    await click(btn('立即执行'));
    expect(props.onCompactNow).not.toHaveBeenCalled();
    await pickSelect(resetTrig()!, 'retry');
    await act(async () => root!.render(<StopNotice {...props} />));
    expect(props.onResetAction.mock.calls).toEqual([['compact', second], ['retry']]);
  });

  it('已保存 A 后选 B 尚未取得合法模型时不发送空目标也不改成 retry，取得合法模型才保存；旧选项存在时失败可见且可重试', async () => {
    const props = compactProps();
    const saved = { ...waiting, onReset: 'compact' as const, onResetCompact: first };
    await mount({ ...props, stop: saved, compactChoices: [compactChoices[0]!] });
    await pickSelect(accountTrig()!, second.account);
    expect(props.onResetAction).not.toHaveBeenCalled();
    expect(host!.textContent).toContain('选择模型后生效，当前仍按原设置执行');
    await click(btn('立即执行'));
    expect(props.onCompactNow).not.toHaveBeenCalled();
    expect(props.onResetAction).not.toHaveBeenCalled();

    const secondChoice = compactChoices[2]!;
    await act(async () => root!.render(
      <StopNotice {...props} stop={saved} compactChoices={[compactChoices[0]!, secondChoice]}
        compactModelState={{ account: second.account, status: 'failed' }} />,
    ));
    expect(host!.textContent).toContain('读取失败，展开重试');
    const beforeRetry = props.onNeedCompactModels.mock.calls.length;
    await openSelect(modelTrig()!);
    expect(props.onNeedCompactModels.mock.calls.length).toBe(beforeRetry + 1);
    expect(props.onNeedCompactModels).toHaveBeenLastCalledWith(second.account);
    expect(props.onResetAction).not.toHaveBeenCalled();

    await act(async () => root!.render(
      <StopNotice {...props} stop={saved} compactChoices={[compactChoices[0]!, secondChoice]}
        compactModelState={{ account: second.account, status: 'ready' }} />,
    ));
    expect(props.onResetAction).toHaveBeenCalledTimes(1);
    expect(props.onResetAction).toHaveBeenCalledWith('compact', second);
  });

  it('失败可展开重试，成功空表不保存、不执行', async () => {
    const props = compactProps();
    await mount({ ...props, compactChoices: [] });
    await pickSelect(resetTrig()!, 'compact');
    const account = first.account;
    await act(async () => root!.render(<StopNotice {...props} compactChoices={[]} compactModelState={{ account, status: 'failed' }} />));
    expect(modelTrig()!.textContent).toContain('读取失败');
    await openSelect(modelTrig()!);
    expect(props.onNeedCompactModels.mock.calls).toEqual([[account], [account]]);
    await act(async () => root!.render(<StopNotice {...props} compactChoices={[]} compactModelState={{ account, status: 'ready' }} />));
    expect(modelTrig()!.textContent).toBe('该账号暂无可用模型');
    expect(props.onResetAction).not.toHaveBeenCalled();
    expect(props.onCompactNow).not.toHaveBeenCalled();
  });

  it('已保存的压缩目标失效时不自动换号，立即执行只在卡片内提示', async () => {
    const props = compactProps();
    await mount({ ...props, compactAccounts: [compactAccounts[0]!], compactChoices: [compactChoices[0]!], stop: { ...waiting, onReset: 'compact', onResetCompact: second } });
    expect(selectValue(modelTrig()!)).toBe('');
    await click(btn('立即执行'));
    expect(host!.querySelector('[role="alert"]')?.textContent).toContain('请选择可用的压缩模型');
    expect(props.onCompactNow).not.toHaveBeenCalled();
    expect(props.onResetAction).not.toHaveBeenCalled();
  });

  it('无目标或已取消等待时不提供压缩动作', async () => {
    const props = compactProps();
    await mount({ ...props, compactAccounts: [], compactChoices: [] });
    expect(await openSelect(resetTrig()!)).not.toContain('压缩后继续执行');
    await pickSelect(resetTrig()!, 'handoff');
    await act(async () => root!.render(<StopNotice {...props} stop={stopped} />));
    expect(await openSelect(nextTrig()!)).not.toContain('压缩后继续执行');
  });

  it('压缩中隐藏倒计时和操作区，失败后显示服务端错误，再次执行或改动作清除', async () => {
    const props = compactProps();
    const stop: StopInfo = { ...waiting, onReset: 'compact', onResetCompact: second };
    await mount({ ...props, stop: { ...stop, state: 'compacting' } });
    expect(host!.querySelector('.is-compacting')?.getAttribute('aria-busy')).toBe('true');
    expect(host!.textContent).toBe('正在压缩并切回原账号…');
    expect(buttons()).toHaveLength(0);
    const failed = { ...stop, error: '压缩失败，已切回原账号' };
    await act(async () => root!.render(<StopNotice {...props} stop={failed} />));
    expect(host!.querySelector('[role="alert"]')?.textContent).toBe(failed.error);
    await click(btn('立即执行'));
    expect(props.onCompactNow).toHaveBeenCalledWith(second);
    expect(host!.querySelector('[role="alert"]')).toBeNull();
    await act(async () => root!.render(<StopNotice {...props} stop={{ ...failed, at: now + 1 }} />));
    expect(host!.querySelector('[role="alert"]')?.textContent).toBe(failed.error);
    await pickSelect(resetTrig()!, 'retry');
    expect(host!.querySelector('[role="alert"]')).toBeNull();
  });

  it('额度倒计时：「到点后」下拉默认自动重试，按钮为立即执行与取消（没有设置）', async () => {
    await mount({ stop: waiting, onRetryNow: vi.fn(), onRetryCancel: vi.fn(), onHandoff: vi.fn(), onHandoffNow: vi.fn(), onResetAction: vi.fn(), now });
    expect(host!.querySelector('.cz-flow__stop-text')?.textContent).toBe('已达额度上限 · 1 分 30 秒后重置');
    expect(host!.querySelector('.cz-flow__stop-reset-label')?.textContent).toBe('到点后');
    expect(selectValue(resetTrig()!)).toBe('retry');
    expect(texts()).toEqual(['立即执行', '取消']);
    expect(await openSelect(resetTrig()!)).toEqual(['自动重试', '交给新会话']);
    expect(host!.querySelector('.cz-flow__stop-sub')).toBeNull();
  });

  it('切到「整理到新会话执行」：调用 onResetAction，出现设置按钮与说明小字；切回去设置消失', async () => {
    const onResetAction = vi.fn();
    const onHandoff = vi.fn();
    await mount({ stop: waiting, onRetryNow: vi.fn(), onRetryCancel: vi.fn(), onHandoff, onHandoffNow: vi.fn(), onResetAction, handoffSummary: '整理 工作·Opus → 新会话 工作·Sonnet', now });
    await pickSelect(resetTrig()!, 'handoff');
    expect(onResetAction).toHaveBeenCalledWith('handoff');
    expect(texts()).toEqual(['立即执行', '设置', '取消']);
    expect(host!.querySelector('.cz-flow__stop-sub')?.textContent).toBe('整理 工作·Opus → 新会话 工作·Sonnet');
    await click(btn('设置'));
    expect(onHandoff).toHaveBeenCalledTimes(1);
    await pickSelect(resetTrig()!, 'retry');
    expect(onResetAction).toHaveBeenLastCalledWith('retry');
    expect(texts()).toEqual(['立即执行', '取消']);
    expect(host!.querySelector('.cz-flow__stop-sub')).toBeNull();
  });

  it('当前值取 stop.onReset；设置失败时下拉退回原值', async () => {
    const onResetAction = vi.fn(() => Promise.reject(new Error('400')));
    await mount({ stop: { ...waiting, onReset: 'handoff' }, onHandoff: vi.fn(), onHandoffNow: vi.fn(), onResetAction, handoffSummary: '整理 A·X → 新会话 A·Y', now });
    expect(selectValue(resetTrig()!)).toBe('handoff');
    expect(host!.querySelector('.cz-flow__stop-sub')).not.toBeNull();
    await pickSelect(resetTrig()!, 'retry');
    expect(selectValue(resetTrig()!)).toBe('handoff');
  });

  it('立即执行：选重试调 onRetryNow，选整理调 onHandoffNow', async () => {
    const onRetryNow = vi.fn();
    const onHandoffNow = vi.fn(() => Promise.resolve());
    await mount({ stop: waiting, onRetryNow, onRetryCancel: vi.fn(), onHandoff: vi.fn(), onHandoffNow, onResetAction: vi.fn(), now });
    await click(btn('立即执行'));
    expect(onRetryNow).toHaveBeenCalledTimes(1);
    expect(onHandoffNow).not.toHaveBeenCalled();
    await pickSelect(resetTrig()!, 'handoff');
    await click(btn('立即执行'));
    expect(onHandoffNow).toHaveBeenCalledTimes(1);
    expect(onRetryNow).toHaveBeenCalledTimes(1);
  });

  it('立即整理失败：错误显示在提示条里', async () => {
    const onHandoffNow = vi.fn(() => Promise.reject(new Error('整理账号不可用')));
    await mount({ stop: { ...waiting, onReset: 'handoff' }, onRetryNow: vi.fn(), onHandoff: vi.fn(), onHandoffNow, onResetAction: vi.fn(), now });
    await click(btn('立即执行'));
    expect(host!.querySelector('[role="alert"]')?.textContent).toBe('整理账号不可用');
  });

  it('已停止 / 多次失败：同一套下拉（重试 / 整理到新会话执行），没有「到点后」和取消', async () => {
    const onRetryNow = vi.fn();
    const onHandoffNow = vi.fn();
    const onResetAction = vi.fn();
    await mount({ stop: stopped, onRetryNow, onRetryCancel: vi.fn(), onHandoff: vi.fn(), onHandoffNow, onResetAction, now });
    expect(resetTrig()).toBeNull();
    expect(host!.querySelector('.cz-flow__stop-reset-label')).toBeNull();
    expect(selectValue(nextTrig()!)).toBe('retry');
    expect(texts()).toEqual(['立即执行']);
    expect(await openSelect(nextTrig()!)).toEqual(['重试', '交给新会话']);
    await pickSelect(nextTrig()!, 'handoff');
    expect(onResetAction).not.toHaveBeenCalled();
    expect(texts()).toEqual(['立即执行', '设置']);
    await click(btn('立即执行'));
    expect(onHandoffNow).toHaveBeenCalledTimes(1);
    act(() => root?.unmount());
    host?.remove();
    await mount({ stop: { kind: 'transient', reason: '503', attempts: 3, state: 'gave_up', at: now }, onRetryNow, onHandoff: vi.fn(), onHandoffNow });
    expect(selectValue(nextTrig()!)).toBe('retry');
    expect(texts()).toEqual(['立即执行']);
  });

  it.each([
    ['transient', '请求异常中断'],
    ['concurrency', '当前账号并发已达上限'],
  ] as const)('非额度的等待（%s）：下拉不写「到点后」，保留取消', async (kind, label) => {
    const stop: StopInfo = { kind, reason: '529', retryAt: now + 5_000, attempts: 0, state: 'waiting', at: now };
    await mount({ stop, onRetryNow: vi.fn(), onRetryCancel: vi.fn(), onHandoff: vi.fn(), onHandoffNow: vi.fn(), onResetAction: vi.fn(), now });
    expect(host!.textContent).toContain(`${label} · 5 秒后自动重试（第 1 次）`);
    expect(resetTrig()).toBeNull();
    expect(nextTrig()).not.toBeNull();
    expect(texts()).toEqual(['立即执行', '取消']);
  });

  it('不能交接（没有 onHandoffNow）：额度倒计时沿用「后自动重试」文案与旧按钮，不显示下拉', async () => {
    await mount({ stop: waiting, onRetryNow: vi.fn(), onRetryCancel: vi.fn(), onHandoff: vi.fn(), onResetAction: vi.fn(), now });
    expect(host!.textContent).toContain('已达额度上限 · 1 分 30 秒后自动重试');
    expect(resetTrig()).toBeNull();
    expect(nextTrig()).toBeNull();
    expect(texts()).toEqual(['立即重试', '取消']);
  });

  it('传了 onSwitchNow：下拉三项，到点后选「切换账号执行」只记动作，不弹框', async () => {
    const onRetryNow = vi.fn();
    const onHandoffNow = vi.fn();
    const onSwitchNow = vi.fn();
    const onResetAction = vi.fn();
    await mount({
      stop: waiting,
      onRetryNow,
      onRetryCancel: vi.fn(),
      onHandoff: vi.fn(),
      onHandoffNow,
      onSwitchNow,
      onResetAction,
      handoffSummary: '整理 A·Opus → 新会话 A·Sonnet',
      switchSummary: '切换 个人 Pro·Sonnet 4.6',
      now,
    });
    expect(await openSelect(resetTrig()!)).toEqual(['自动重试', '切换账号执行', '交给新会话']);
    await pickSelect(resetTrig()!, 'switch');
    expect(onResetAction).toHaveBeenCalledWith('switch');
    expect(onSwitchNow).not.toHaveBeenCalled();
    expect(texts()).toEqual(['立即执行', '取消']);
    expect(host!.querySelector('.cz-flow__stop-sub')?.textContent).toBe('切换 个人 Pro·Sonnet 4.6');
    await click(btn('立即执行'));
    expect(onSwitchNow).toHaveBeenCalledTimes(1);
    expect(onRetryNow).not.toHaveBeenCalled();
    expect(onHandoffNow).not.toHaveBeenCalled();

    // 已停止场景：选中即打开切换账号框，按钮改为「切换账号…」，不用再点一次立即执行
    act(() => root?.unmount());
    host?.remove();
    await mount({
      stop: stopped,
      onRetryNow,
      onHandoff: vi.fn(),
      onHandoffNow,
      onSwitchNow,
      switchSummary: '换到剩余额度最多的账号',
      now,
    });
    onSwitchNow.mockClear();
    expect(await openSelect(nextTrig()!)).toEqual(['重试', '切换账号执行', '交给新会话']);
    expect(onSwitchNow).not.toHaveBeenCalled();
    await pickSelect(nextTrig()!, 'switch');
    // 选中「切换账号执行」直接打开切换账号框，按钮随之改成「切换账号…」
    expect(onSwitchNow).toHaveBeenCalledTimes(1);
    expect(texts()).toEqual(['切换账号…']);
    expect(host!.querySelector('.cz-flow__stop-sub')?.textContent).toBe('换到剩余额度最多的账号');
    await click(btn('切换账号…'));
    expect(onSwitchNow).toHaveBeenCalledTimes(2);
    expect(onRetryNow).not.toHaveBeenCalled();
    // 切回重试：按钮回到「立即执行」，再点走立即重试
    await pickSelect(nextTrig()!, 'retry');
    expect(texts()).toEqual(['立即执行']);
    await click(btn('立即执行'));
    expect(onRetryNow).toHaveBeenCalledTimes(1);
  });

  describe('查不清是否送达', () => {
    const stop: StopInfo = { kind: 'fatal', reason: '上一条消息可能没有送达，请选择重新发送或放弃', attempts: 0, state: 'stopped', at: 1, undelivered: 'm1' };
    const actions = { onHandoff: vi.fn(), onHandoffNow: vi.fn(), onSwitchNow: vi.fn(), onRetryNow: vi.fn() };

    it('只给重新发送和放弃，不混入重试与交接', async () => {
      const onResolveDelivery = vi.fn();
      await mount({ stop, onResolveDelivery, ...actions });
      expect(host!.textContent).toContain(stop.reason);
      expect(host!.querySelectorAll('.cz-flow__stop-select')).toHaveLength(0);
      expect(buttons().map(b => b.textContent)).toEqual(['重新发送', '放弃']);
      await click(buttons()[1]!);
      expect(onResolveDelivery.mock.calls).toEqual([['m1', 'discard']]);
    });

    it('点过先锁住防连点；没处理成，到时可再点；换成下一条未决消息立即可点', async () => {
      vi.useFakeTimers();
      const onResolveDelivery = vi.fn();
      await mount({ stop, onResolveDelivery });
      await click(buttons()[0]!);
      expect(buttons().every(b => b.disabled)).toBe(true);
      await click(buttons()[1]!);
      expect(onResolveDelivery.mock.calls).toEqual([['m1', 'resend']]);
      await act(async () => void vi.advanceTimersByTime(3000));
      expect(buttons().some(b => b.disabled)).toBe(false);
      await click(buttons()[0]!);
      await act(async () => root!.render(<StopNotice stop={{ ...stop, undelivered: 'm2' }} onResolveDelivery={onResolveDelivery} />));
      expect(buttons().some(b => b.disabled)).toBe(false);
      await click(buttons()[1]!);
      expect(onResolveDelivery.mock.calls.at(-1)).toEqual(['m2', 'discard']);
    });

    it('没传处置回调时只显示原因', async () => {
      await mount({ stop, ...actions });
      expect(buttons()).toHaveLength(0);
    });
  });
});
