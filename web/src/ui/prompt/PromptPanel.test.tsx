// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { PendingPrompt } from '@cosyee/shared';
import { PromptPanel, type PlanAccountMenu } from './PromptPanel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;

interface MountExtra {
  onHandoff?: (id: string, account?: string) => Promise<void>;
  accountMenu?: PlanAccountMenu;
  onSwitchApprove?: (id: string, account: string) => Promise<void>;
}

function mount(items: PendingPrompt[], extra: MountExtra = {}) {
  const onReply = vi.fn();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(<PromptPanel items={items} onReply={onReply} onHandoff={extra.onHandoff} accountMenu={extra.accountMenu} onSwitchApprove={extra.onSwitchApprove} />));
  const btn = (text: string) => [...host!.querySelectorAll('button')].find((b) => b.textContent?.includes(text))!;
  const click = (el: Element) => act(() => { (el as HTMLElement).click(); });
  const type = (el: HTMLInputElement | HTMLTextAreaElement, v: string) =>
    act(() => {
      const proto = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, v);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
  return { onReply, btn, click, type, host: host! };
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
});

const single: PendingPrompt = {
  kind: 'question', id: 'p1', at: 1,
  questions: [{ question: '选哪个？', options: [{ label: '甲', description: 'a' }, { label: '乙' }] }],
};

describe('PromptPanel 提问', () => {
  it('单问单选：点选项直接提交', () => {
    const m = mount([single]);
    m.click(m.btn('乙'));
    expect(m.onReply).toHaveBeenCalledWith('p1', { kind: 'answer', answers: { '选哪个？': '乙' } });
  });

  it('多选 + 其他：用 ", " 连接', () => {
    const m = mount([{ kind: 'question', id: 'p2', at: 1, questions: [{ question: '要啥？', multiSelect: true, options: [{ label: 'A' }, { label: 'B' }] }] }]);
    const submit = m.btn('提交') as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    m.click(m.btn('A'));
    m.click(m.btn('B'));
    m.type(m.host.querySelector('input')!, '自定义');
    expect(submit.disabled).toBe(false);
    m.click(submit);
    expect(m.onReply).toHaveBeenCalledWith('p2', { kind: 'answer', answers: { '要啥？': 'A, B, 自定义' } });
  });

  it('单选里输入其他会替换选项；多个问题需全部作答', () => {
    const m = mount([{ kind: 'question', id: 'p3', at: 1, questions: [
      { question: 'Q1', options: [{ label: 'x' }] }, { question: 'Q2', options: [{ label: 'y' }] }] }]);
    m.click(m.btn('x'));
    const submit = m.btn('提交') as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    m.type(m.host.querySelectorAll('input')[1]!, '我的');
    m.click(submit);
    expect(m.onReply).toHaveBeenCalledWith('p3', { kind: 'answer', answers: { Q1: 'x', Q2: '我的' } });
  });

  it('数字键选择第一个问题的选项', () => {
    const m = mount([single]);
    act(() => { document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true })); });
    expect(m.onReply).toHaveBeenCalledWith('p1', { kind: 'answer', answers: { '选哪个？': '甲' } });
  });

  it('跳过 + 还有 n 个待处理', () => {
    const m = mount([single, { ...single, id: 'p9' }]);
    expect(m.host.textContent).toContain('还有 1 个待处理');
    m.click(m.btn('跳过'));
    expect(m.onReply).toHaveBeenCalledWith('p1', { kind: 'skip' });
  });

  it('stale 问答卡显示「重启前未确认」标签且仍可正常作答', () => {
    const m = mount([{ ...single, stale: true }]);
    expect(m.host.querySelector('.cz-prompt__stale')?.textContent).toBe('重启前未确认');
    m.click(m.btn('甲'));
    expect(m.onReply).toHaveBeenCalledWith('p1', { kind: 'answer', answers: { '选哪个？': '甲' } });
  });
});

describe('PromptPanel 计划', () => {
  const plan: PendingPrompt = { kind: 'plan', id: 'pl', at: 1, plan: '# 计划\n\n- 步骤一', planFilePath: 'C:/x/plan.md' };

  it('批准并执行', () => {
    const m = mount([plan]);
    expect(m.host.textContent).toContain('计划已就绪，等你批准');
    expect(m.host.textContent).toContain('C:/x/plan.md');
    m.click(m.btn('批准并执行'));
    expect(m.onReply).toHaveBeenCalledWith('pl', { kind: 'approve' });
  });

  it('新会话执行：不传 onHandoff 时不显示', () => {
    const m = mount([plan]);
    expect([...m.host.querySelectorAll('button')].some((b) => b.textContent?.includes('新会话执行'))).toBe(false);
  });

  it('新会话执行：进行中禁用两个按钮，失败后恢复并显示原因', async () => {
    let fail!: (e: Error) => void;
    const onHandoff = vi.fn(() => new Promise<void>((_ok, f) => { fail = f; }));
    const m = mount([plan], { onHandoff });
    const btn = m.btn('新会话执行') as HTMLButtonElement;
    expect(btn.title).toBe('在新会话里按计划执行，当前会话保留');
    m.click(btn);
    expect(onHandoff).toHaveBeenCalledWith('pl');
    for (const name of ['新会话执行', '批准并执行']) expect((m.btn(name) as HTMLButtonElement).disabled).toBe(true);
    m.click(m.btn('新会话执行'));
    expect(onHandoff).toHaveBeenCalledTimes(1);
    await act(async () => { fail(new Error('计划请求已失效')); });
    expect((m.btn('新会话执行') as HTMLButtonElement).disabled).toBe(false);
    expect(m.host.querySelector('[role="alert"]')?.textContent).toContain('计划请求已失效');
    expect(m.onReply).not.toHaveBeenCalled();
  });

  const accountMenu = (): PlanAccountMenu => ({
    from: { id: 'acc1', label: '账号一' },
    targets: [
      { id: 'acc2', label: '账号二', quota: null, disabled: false },
      { id: 'acc3', label: '账号三', quota: undefined, disabled: true, note: '登录已过期' },
    ],
    onOpen: vi.fn(),
  });
  // 账号切换框渲染在 body 里（portal），不在卡片 host 内
  const dialogBtn = (text: string) =>
    [...document.querySelectorAll('.cz-acct-dlg button')].find((b) => b.textContent?.trim() === text) as HTMLButtonElement | undefined;
  const dialogRadio = (text: string) =>
    [...document.querySelectorAll('.cz-swacct [role="radio"]')].find((r) => r.textContent?.includes(text)) as HTMLButtonElement | undefined;
  /** 点「选择账号」→ 在弹窗里点选 → 点「选择」，返回卡片上的按钮 */
  const pick = (m: ReturnType<typeof mount>, text: string) => {
    m.click(m.btn('选择账号'));
    m.click(dialogRadio(text)!);
    m.click(dialogBtn('选择')!);
  };

  it('选择账号：没有可选账号或缺回调时不显示', () => {
    const has = (m: ReturnType<typeof mount>) => [...m.host.querySelectorAll('button')].some((b) => b.textContent?.includes('选择账号'));
    expect(has(mount([plan], { onHandoff: vi.fn(async () => {}), onSwitchApprove: vi.fn(async () => {}) }))).toBe(false);
    act(() => root?.unmount()); host?.remove();
    expect(has(mount([plan], { onHandoff: vi.fn(async () => {}), accountMenu: accountMenu() }))).toBe(false);
    act(() => root?.unmount()); host?.remove();
    expect(has(mount([plan], { onHandoff: vi.fn(async () => {}), onSwitchApprove: vi.fn(async () => {}), accountMenu: { from: null, targets: [], onOpen: vi.fn() } }))).toBe(false);
  });

  it('选择账号：打开复用的账号切换框（只选择，不显示风险信息与单次/固定），不含当前账号', () => {
    const menu = accountMenu();
    const m = mount([plan], { onHandoff: vi.fn(async () => {}), onSwitchApprove: vi.fn(async () => {}), accountMenu: menu });
    m.click(m.btn('选择账号'));
    expect(menu.onOpen).toHaveBeenCalledTimes(1);
    expect(document.querySelector('.cz-swacct__head')?.textContent).toContain('选择执行账号');
    expect(dialogRadio('账号一')).toBeUndefined();
    expect(dialogRadio('账号二')).toBeDefined();
    expect(document.querySelector('.cz-swacct__facts')).toBeNull();
    expect(document.querySelector('.cz-swacct__mode')).toBeNull();
    expect(dialogBtn('选择')).toBeDefined();
  });

  it('选择账号：只决定账号，不切换；按钮显示所选账号', () => {
    const onSwitchApprove = vi.fn(async () => {});
    const onHandoff = vi.fn(async () => {});
    const m = mount([plan], { onHandoff, onSwitchApprove, accountMenu: accountMenu() });
    pick(m, '账号二');
    expect(onSwitchApprove).not.toHaveBeenCalled();
    expect(onHandoff).not.toHaveBeenCalled();
    expect(m.onReply).not.toHaveBeenCalled();
    expect(m.btn('账号：账号二')).toBeDefined();
  });

  it('选择账号：登录失效的账号置灰，选不了', () => {
    const m = mount([plan], { onHandoff: vi.fn(async () => {}), onSwitchApprove: vi.fn(async () => {}), accountMenu: accountMenu() });
    m.click(m.btn('选择账号'));
    const row = dialogRadio('账号三')!;
    expect(row.disabled).toBe(true);
    expect(row.textContent).toContain('登录已过期');
  });

  it('所选账号 → 批准并执行：先切到该账号并固定，进行中禁用所有按钮，成功后恢复', async () => {
    let ok!: () => void;
    const onSwitchApprove = vi.fn(() => new Promise<void>((r) => { ok = r; }));
    const onHandoff = vi.fn(async () => {});
    const m = mount([plan], { onHandoff, onSwitchApprove, accountMenu: accountMenu() });
    pick(m, '账号二');
    m.click(m.btn('批准并执行'));
    expect(onSwitchApprove).toHaveBeenCalledWith('pl', 'acc2');
    expect(m.onReply).not.toHaveBeenCalled();
    expect(onHandoff).not.toHaveBeenCalled();
    for (const name of ['账号：账号二', '新会话执行', '批准并执行']) expect((m.btn(name) as HTMLButtonElement).disabled).toBe(true);
    expect(m.btn('批准并执行').querySelector('.cz-prompt__spin')).not.toBeNull();
    await act(async () => { ok(); });
    expect((m.btn('批准并执行') as HTMLButtonElement).disabled).toBe(false);
  });

  it('所选账号 → 新会话执行：调 onHandoff(id, account)；失败显示原因并恢复按钮', async () => {
    let fail!: (e: Error) => void;
    const onHandoff = vi.fn((_id: string, _acc?: string) => new Promise<void>((_ok, f) => { fail = f; }));
    const m = mount([plan], { onHandoff, onSwitchApprove: vi.fn(async () => {}), accountMenu: accountMenu() });
    pick(m, '账号二');
    m.click(m.btn('新会话执行'));
    expect(onHandoff).toHaveBeenCalledWith('pl', 'acc2');
    await act(async () => { fail(new Error('账号登录已失效')); });
    expect(m.host.querySelector('[role="alert"]')?.textContent).toBe('新会话执行失败：账号登录已失效');
    for (const name of ['账号：账号二', '新会话执行', '批准并执行']) expect((m.btn(name) as HTMLButtonElement).disabled).toBe(false);
  });

  it('未选账号：批准并执行仍在当前账号下批准；新会话执行不带账号', () => {
    const onSwitchApprove = vi.fn(async () => {});
    const onHandoff = vi.fn(async () => {});
    const m = mount([plan], { onHandoff, onSwitchApprove, accountMenu: accountMenu() });
    expect(m.btn('选择账号')).toBeDefined();
    m.click(m.btn('批准并执行'));
    expect(m.onReply).toHaveBeenCalledWith('pl', { kind: 'approve' });
    expect(onSwitchApprove).not.toHaveBeenCalled();
    m.click(m.btn('新会话执行'));
    expect(onHandoff).toHaveBeenCalledWith('pl');
  });

  it('继续完善：卡片里没有意见框，提示到下方主输入框里说', () => {
    const m = mount([plan]);
    expect(m.host.querySelector('.cz-composer__editor')).toBeNull();
    expect([...m.host.querySelectorAll('button')].some((b) => b.textContent?.includes('继续完善'))).toBe(false);
    expect(m.host.querySelector('.cz-prompt__tip')?.textContent).toContain('下方输入框');
  });

  it('stale 计划卡显示「重启前未确认」标签且仍可正常批准', () => {
    const m = mount([{ ...plan, stale: true }]);
    expect(m.host.querySelector('.cz-prompt__stale')?.textContent).toBe('重启前未确认');
    m.click(m.btn('批准并执行'));
    expect(m.onReply).toHaveBeenCalledWith('pl', { kind: 'approve' });
  });
});

describe('PromptPanel 进入计划模式确认', () => {
  const enter: PendingPrompt = { kind: 'enterPlan', id: 'ep1', at: 1, reason: '需求已明确，准备写实施计划' };

  it('显示标题、副文字与两个按钮；点击「进入计划模式」和「继续讨论」分别回传 enterPlan / declinePlan', () => {
    const m = mount([enter]);
    expect(m.host.textContent).toContain('进入计划模式？');
    expect(m.host.textContent).toContain('需求已明确，准备写实施计划');
    expect(m.btn('进入计划模式').className).toContain('cz-prompt__btn--primary');
    expect(m.btn('进入计划模式').closest('.cz-prompt__btns')).not.toBeNull();
    expect(m.btn('继续讨论').closest('.cz-prompt__btns')).not.toBeNull();

    m.click(m.btn('进入计划模式'));
    expect(m.onReply).toHaveBeenCalledWith('ep1', { kind: 'enterPlan' });

    m.click(m.btn('继续讨论'));
    expect(m.onReply).toHaveBeenCalledWith('ep1', { kind: 'declinePlan' });
  });

  it('无 reason 时省略副文字；stale 时显示「重启前未确认」标签', () => {
    const m = mount([{ kind: 'enterPlan', id: 'ep2', at: 1, stale: true }]);
    expect(m.host.textContent).toContain('进入计划模式？');
    expect(m.host.querySelector('.cz-prompt__qtext')).toBeNull();
    expect(m.host.querySelector('.cz-prompt__stale')?.textContent).toBe('重启前未确认');
  });
});

describe('PromptPanel 意图确认与倒计时', () => {
  const intent = (over: Partial<Extract<PendingPrompt, { kind: 'intent' }>> = {}): PendingPrompt => ({
    kind: 'intent', id: 'i1', understanding: '要做的是：**把列表改成卡片**', at: 1, seconds: 60, deadline: Date.now() + 42_000, held: false, ...over,
  });

  it('显示理解与倒计时；点「对，继续」回传 intentConfirm；纠正提示指向主输入框', () => {
    const { onReply, btn, click, host } = mount([intent()]);
    expect(host.querySelector('[aria-label="意图确认"]')).toBeTruthy();
    expect(host.textContent).toContain('把列表改成卡片');
    expect(host.querySelector('.cz-prompt__count')?.textContent).toMatch(/4[12] 秒后自动确认/);
    expect(host.textContent).toContain('直接在下方输入框纠正');
    click(btn('对，继续'));
    expect(onReply).toHaveBeenCalledWith('i1', { kind: 'intentConfirm' });
  });

  it('暂停时显示「输入中，已暂停」；seconds 为 0 时不显示倒计时', () => {
    const a = mount([intent({ held: true, deadline: null })]);
    expect(a.host.querySelector('.cz-prompt__count.is-held')?.textContent).toBe('输入中，已暂停');
    act(() => root?.unmount());
    host?.remove();
    const b = mount([intent({ seconds: 0, deadline: null })]);
    expect(b.host.querySelector('.cz-prompt__count')).toBeNull();
  });

  it('计划卡带倒计时：超过一分钟按 分:秒 显示「后自动批准」', () => {
    const { host } = mount([{ kind: 'plan', id: 'p1', plan: '# 计划', at: 1, seconds: 180, deadline: Date.now() + 125_000, held: false }]);
    expect(host.querySelector('.cz-prompt__count')?.textContent).toMatch(/2:0[45]后自动批准/);
  });
});
