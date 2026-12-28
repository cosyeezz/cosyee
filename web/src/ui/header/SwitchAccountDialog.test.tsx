// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { QuotaWindow } from '../sidebar/AccountQuota';
import { SwitchAccountDialog, defaultModelConfig, lowText, lowestWindow, remainPct, type SwitchAccountDialogProps } from './SwitchAccountDialog';
import { openSelect, pickSelect, selectValue, stubSelectDom } from '../kit/selectTestUtils';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
});

const q = (...pcts: number[]): QuotaWindow[] => pcts.map((percent, i) => ({
  key: String(i), label: i ? '本周' : '5h', percent, severity: 'normal', resetsAt: null,
}));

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

const MODELS = {
  list: [
    { value: 'm1', displayName: 'M1', efforts: ['low', 'medium', 'high'] },
    { value: 'm2', displayName: 'M2', efforts: ['low', 'medium', 'high'] },
    { value: 'm3', displayName: 'M3', efforts: ['low', 'medium', 'high'] },
  ] as never,
  map: null,
};

const PI_MODELS = {
  list: [
    {
      value: 'p/a', displayName: 'A', description: '模型 A',
      efforts: ['high', 'none'], defaultEffort: 'none',
      effortDescriptions: {
        none: '关闭', high: '高强度',
        ultra: 'Maximum reasoning with automatic task delegation',
        persistent: 'Keep working on long-running tasks',
      },
      unsupportedEfforts: ['ultra', 'persistent'],
    },
    { value: 'p/b', displayName: 'B', efforts: ['low'] },
  ] as never,
  map: null,
};

describe('remainPct', () => {
  it('窗口数组忽略已重置窗口，按用量最高的窗口计算剩余', () => {
    const win = { key: 'week', label: '本周', percent: 72.4, severity: 'normal' as const, resetsAt: null };
    const expired = { ...win, percent: 100, resetsAt: 10 };
    const windows = [expired, win, { ...win, key: 'day', percent: 30 }];
    expect(remainPct(windows, 10)).toBe(28);
    expect(lowestWindow(windows, 10)).toBe(win);
    expect(remainPct([expired], 10)).toBeNull();
    expect(lowestWindow([], 10)).toBeNull();
  });
  it('忽略已过重置时间的窗口', () => {
    const now = 1_000_000;
    const info: QuotaWindow[] = [
      { key: 'session', label: '5h', percent: 100, severity: 'critical', resetsAt: now - 1 },
      { key: 'weekly', label: '本周', percent: 30, severity: 'normal', resetsAt: now + 1 },
    ];
    expect(remainPct(info, now)).toBe(70);
    expect(remainPct([info[0]!], now)).toBeNull();
  });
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

  it('「仅切换」回调 run:false，stopped 时才多出「立即执行」并回调 run:true', async () => {
    const p = mount({ initial: 'c' });
    expect(btn('立即执行')).toBeUndefined();
    await click(btn('仅切换'));
    expect(p.onConfirm).toHaveBeenCalledWith(expect.objectContaining({ account: 'c', run: false }));
    act(() => root!.unmount());
    host!.remove();
    const p2 = mount({ initial: 'c', stopped: true });
    await click(btn('立即执行'));
    expect(p2.onConfirm).toHaveBeenCalledWith(expect.objectContaining({ account: 'c', run: true }));
  });

  it('pickOnly：只有「选择」，没有模型下拉与「立即执行」', async () => {
    const p = mount({ pickOnly: true, stopped: true, defaults: { model: 'm1', effort: 'high' }, models: { b: MODELS }, onNeedModels: vi.fn() });
    expect(dlg().querySelector('[aria-label="模型"]')).toBeNull();
    expect(btn('立即执行')).toBeUndefined();
    expect(btn('仅切换')).toBeUndefined();
    await click(btn('选择'));
    expect(p.onConfirm).toHaveBeenCalledWith(expect.objectContaining({ account: 'b' }));
    expect(p.onNeedModels).not.toHaveBeenCalled();
  });

  it.each(['agy', 'pi', 'codex'] as const)('%s：初开、切号不读目录；未展开可只换号，不带上个账号模型', async (engine) => {
    const p = mount({ engine, defaults: { model: 'previous', effort: 'high' }, onNeedModels: vi.fn() });
    await click(radios()[1]!);
    expect(dlg().querySelector<HTMLButtonElement>('[aria-label="模型"]')!.disabled).toBe(false);
    expect(btn('仅切换').disabled).toBe(false);
    await click(btn('仅切换'));
    expect(p.onConfirm).toHaveBeenCalledWith({ account: 'c', run: false });
    expect(p.onNeedModels).not.toHaveBeenCalled();
  });

  it.each(['agy', 'pi', 'codex'] as const)('%s：仅展开读取目标；列表抵达后下拉仍开着，记忆与手选有效', async (engine) => {
    const p = mount({
      engine, models: { c: { list: null, map: null } }, onNeedModels: vi.fn(),
      defaults: { model: '', effort: 'medium' }, memory: { c: { model: 'm2', effort: 'high' } },
    });
    await click(radios()[1]!);
    expect(p.onNeedModels).not.toHaveBeenCalled();
    const trigger = dlg().querySelector<HTMLElement>('[aria-label="模型"]')!;
    expect(await openSelect(trigger)).toEqual(['正在加载模型…']);
    expect(p.onNeedModels).toHaveBeenCalledTimes(1);
    expect(p.onNeedModels).toHaveBeenCalledWith('c');
    act(() => root!.render(<SwitchAccountDialog {...p} models={{ c: MODELS }} />));
    expect(dlg().querySelector('[aria-label="模型"]')).toBe(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(selectValue(trigger)).toBe('m2');
    const opt = document.querySelector<HTMLElement>('[role="option"][data-value="m3"]')!;
    await act(async () => { opt.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(p.onNeedModels).toHaveBeenCalledTimes(1);
    await click(btn('仅切换'));
    expect(p.onConfirm).toHaveBeenCalledWith({ account: 'c', model: 'm3', effort: 'high', run: false });
  });

  it('Claude 映射不依赖目录；鼠标和键盘展开才通知，思考程度不读模型', async () => {
    const p = mount({
      models: { b: { list: null, map: { alias: { opus: { id: 'mapped', label: '映射模型' } } } } },
      defaults: { model: 'opus', effort: 'medium' }, onNeedModels: vi.fn(),
    });
    const trigger = dlg().querySelector<HTMLElement>('[aria-label="模型"]')!;
    expect(selectValue(trigger)).toBe('opus');
    await pickSelect(dlg().querySelector<HTMLElement>('[aria-label="思考程度"]')!, 'high');
    expect(p.onNeedModels).not.toHaveBeenCalled();
    expect((await openSelect(trigger)).join(' ')).toContain('映射模型');
    expect(p.onNeedModels).toHaveBeenCalledTimes(1);
    expect(p.onNeedModels).toHaveBeenCalledWith('b');
    act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(p.onNeedModels).toHaveBeenCalledTimes(1);
    stubSelectDom();
    await act(async () => {
      trigger.dispatchEvent(Object.assign(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }), { pointerType: 'mouse' }));
    });
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(p.onNeedModels).toHaveBeenCalledTimes(2);
    expect(p.onNeedModels).toHaveBeenLastCalledWith('b');
  });

  it('Pi 未加载时即使有目标记忆也只改绑；无回调和已加载空表都不可提交', async () => {
    const p = mount({
      engine: 'pi', defaults: { model: '', effort: 'medium' }, stopped: true,
      memory: { b: { model: 'p/b', effort: 'low' } },
    });
    expect(btn('仅切换').disabled).toBe(true);
    expect(btn('立即执行').disabled).toBe(true);
    const load = vi.fn();
    act(() => root!.render(<SwitchAccountDialog {...p} onNeedModels={load} models={{ b: { list: [], map: null } }} />));
    expect(btn('仅切换').disabled).toBe(true);
    expect(btn('立即执行').disabled).toBe(true);
    act(() => root!.render(<SwitchAccountDialog {...p} onNeedModels={load} />));
    await click(btn('仅切换'));
    expect(load).not.toHaveBeenCalled();
    expect(p.onConfirm).toHaveBeenCalledWith({ account: 'b', run: false });
  });

  it('Codex 已加载空表仍禁用仅切换和立即执行', () => {
    mount({ engine: 'codex', stopped: true, defaults: { model: 'm1', effort: 'high' }, models: { b: { list: [], map: null } }, onNeedModels: vi.fn() });
    expect(dlg().textContent).toContain('该账号暂无可用模型');
    expect(btn('仅切换').disabled).toBe(true);
    expect(btn('立即执行').disabled).toBe(true);
  });

  it('已选账号变为不可用时不提交旧选择，显式选择可用账号才能改绑', async () => {
    const p = mount({ stopped: true, defaults: { model: 'opus', effort: 'high' }, onNeedModels: vi.fn() });
    const targets = p.targets.map(t => t.id === 'b' ? { ...t, disabled: true } : t);
    act(() => root!.render(<SwitchAccountDialog {...p} targets={targets} />));
    expect(btn('仅切换').disabled).toBe(true);
    expect(btn('立即执行').disabled).toBe(true);
    await click(radios()[1]!);
    await click(btn('仅切换'));
    expect(p.onConfirm).toHaveBeenCalledWith(expect.objectContaining({ account: 'c', run: false }));
    expect(p.onNeedModels).not.toHaveBeenCalled();
  });

  it('模型默认值：账号记忆 → 全局默认 → 列表第一项，确认时带上所选模型', async () => {
    const sel = () => ({ value: selectValue(dlg().querySelector<HTMLElement>('[aria-label="模型"]')!) });
    mount({ models: { b: MODELS }, memory: { b: { model: 'm2', effort: 'low' } }, defaults: { model: 'm3', effort: 'high' } });
    expect(sel().value).toBe('m2');
    act(() => root!.unmount());
    host!.remove();
    mount({ models: { b: MODELS }, defaults: { model: 'm3', effort: 'high' } });
    expect(sel().value).toBe('m3');
    act(() => root!.unmount());
    host!.remove();
    const p = mount({ models: { b: MODELS }, defaults: { model: 'gone', effort: 'high' } });
    expect(sel().value).toBe('m1');
    await click(btn('仅切换'));
    expect(p.onConfirm).toHaveBeenCalledWith(expect.objectContaining({ account: 'b', model: 'm1', run: false }));
  });

  it('defaultModelConfig：记忆的模型不在该账号列表里时落到全局默认，再落到第一项', () => {
    const src = { list: MODELS.list, map: null };
    expect(defaultModelConfig('b', { b: { model: 'zz', effort: 'low' } }, { model: 'm3', effort: 'high' }, src).model).toBe('m3');
    expect(defaultModelConfig('b', undefined, { model: 'zz', effort: 'high' }, src).model).toBe('m1');
  });

  it('目标含会话当前账号：排第一带「当前」、默认选中；没改模型 / 思考程度时「仅切换」置灰，改了才可点；「立即执行」同账号重试', async () => {
    const targets = [
      { id: 'a', label: '个人 Max', quota: q(40), current: true },
      { id: 'b', label: '团队 Pro', quota: q(36, 10) },
    ];
    const common = { targets, models: { a: MODELS, b: MODELS }, defaults: { model: 'm1', effort: 'high' as const } };
    const p = mount({ ...common });
    expect(radios()[0]!.textContent).toContain('当前');
    expect(radios().map((r) => r.getAttribute('aria-checked'))).toEqual(['true', 'false']);
    expect(btn('仅切换').disabled).toBe(true);
    expect(dlg().textContent).not.toContain('重新写缓存');
    // 改了模型：可点，回调当前账号 + 新模型
    await pickSelect(dlg().querySelector<HTMLElement>('[aria-label="模型"]')!, 'm2');
    expect(btn('仅切换').disabled).toBe(false);
    await click(btn('仅切换'));
    expect(p.onConfirm).toHaveBeenCalledWith(expect.objectContaining({ account: 'a', model: 'm2', run: false }));
    // 选别的账号后「仅切换」可点
    act(() => root!.unmount());
    host!.remove();
    mount({ ...common });
    await click(radios()[1]!);
    expect(btn('仅切换').disabled).toBe(false);
    // stopped：当前账号下「立即执行」可用（同账号重试），仅切换仍置灰
    act(() => root!.unmount());
    host!.remove();
    const p2 = mount({ ...common, stopped: true });
    expect(btn('仅切换').disabled).toBe(true);
    expect(btn('立即执行').disabled).toBe(false);
    await click(btn('立即执行'));
    expect(p2.onConfirm).toHaveBeenCalledWith(expect.objectContaining({ account: 'a', run: true }));
    // 有 suggest（initial）时默认选它
    act(() => root!.unmount());
    host!.remove();
    mount({ ...common, initial: 'b' });
    expect(radios().map((r) => r.getAttribute('aria-checked'))).toEqual(['false', 'true']);
  });

  it.each(['过期', '失证', '停用'])('停止记录建议%s时不初选', reason => {
    mount({ stopped: true, initial: 'b', targets: [
      { id: 'a', label: '当前', current: true, quota: q(40) },
      { id: 'b', label: '历史', disabled: reason === '停用', quota: q(10).map(w => ({ ...w,
        adviceUntil: reason === '过期' ? Date.now() : undefined, unavailableReason: reason === '失证' ? '失证' : undefined })) },
    ] });
    expect(radios()[0]!.getAttribute('aria-checked')).toBe('true');
  });

  it('能不能用：5h 余 100% 但本周用尽显示「已用尽 · …恢复」；推荐剩余最多的可用账号；顶部写当前会话账号', () => {
    const now = Date.now();
    const weekOut: QuotaWindow[] = [
      { key: 'session', label: '5h', percent: 0, severity: 'normal', resetsAt: now + 3_600_000 },
      { key: 'weekly', label: '本周', percent: 100, severity: 'critical', resetsAt: now + 2 * 3_600_000 },
    ];
    mount({ targets: [
      { id: 'a', label: '个人 Max', quota: q(10), current: true },
      { id: 'b', label: '团队 Pro', quota: weekOut },
      { id: 'c', label: '工作账号', quota: q(30) },
      { id: 'e', label: '低额度', quota: q(90) },
    ] });
    expect(dlg().querySelector('.cz-swacct__cap')!.textContent).toContain('当前会话');
    expect(dlg().querySelector('.cz-swacct__from')!.textContent).toBe('个人 Max');
    const [a, b, c, e] = radios();
    expect(a!.textContent).toContain('当前');
    expect(a!.textContent).not.toContain('推荐');
    expect(b!.textContent).toMatch(/已用尽 · .*恢复/);
    expect(b!.textContent).not.toContain('推荐');
    expect(c!.textContent).toContain('推荐');
    expect(c!.textContent).toContain('可用 · 余 70%');
    expect(e!.textContent).toContain('偏低 · 余 10%');
  });

  it('fromCaption 替换顶部说明；onRefreshQuota 打开即调用', () => {
    const onRefreshQuota = vi.fn();
    mount({ fromCaption: '不选时用', onRefreshQuota });
    expect(dlg().querySelector('.cz-swacct__cap')!.textContent).toContain('不选时用');
    expect(onRefreshQuota).toHaveBeenCalledTimes(1);
  });

  it('确认失败：留在对话框里显示错误', async () => {
    mount({ onConfirm: vi.fn().mockRejectedValue(new Error('目标账号未登录')) });
    await click(btn('仅切换'));
    expect(dlg().textContent).toContain('目标账号未登录');
  });

  it('下拉打开时按 Esc 只关下拉，再按 Esc 才关弹窗', async () => {
    const onClose = vi.fn();
    mount({ models: { b: MODELS }, defaults: { model: 'm1', effort: 'high' }, onClose });
    await openSelect(dlg().querySelector<HTMLElement>('[aria-label="模型"]')!);
    expect(document.querySelectorAll('[role="option"]').length).toBeGreaterThan(0);

    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(document.querySelectorAll('[role="option"]').length).toBe(0);

    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('Codex：思考程度只列真实档位 + 默认项（含实际默认档位），不伪造；不支持档位回 default', async () => {
    const CODEX = {
      list: [
        { value: 'astra', displayName: 'Astra', efforts: ['low', 'medium', 'high', 'persistent'], defaultEffort: 'low' },
        { value: 'mini', displayName: 'Mini', efforts: ['low', 'high'], defaultEffort: 'high' },
      ] as never,
      map: null,
    };
    mount({ engine: 'codex', models: { b: CODEX }, defaults: { model: 'astra', effort: 'default' } });
    const effortTrigger = dlg().querySelector<HTMLElement>('[aria-label="思考程度"]')!;
    expect(selectValue(effortTrigger)).toBe('default');
    expect(await openSelect(effortTrigger)).toEqual(['默认（低）', '低', '中等', '高', '持续']);
    act(() => root!.unmount());
    host!.remove();

    const p2 = mount({
      engine: 'codex',
      models: { b: CODEX },
      memory: { b: { model: 'astra', effort: 'persistent' } },
      defaults: { model: 'astra', effort: 'default' },
    });
    await pickSelect(dlg().querySelector<HTMLElement>('[aria-label="模型"]')!, 'mini');
    expect(selectValue(dlg().querySelector<HTMLElement>('[aria-label="思考程度"]')!)).toBe('default');
    expect(await openSelect(dlg().querySelector<HTMLElement>('[aria-label="思考程度"]')!)).toEqual(['默认（高）', '低', '高']);
    await click(btn('仅切换'));
    expect(p2.onConfirm).toHaveBeenCalledWith(expect.objectContaining({ account: 'b', model: 'mini', effort: 'default' }));
    act(() => root!.unmount());
    host!.remove();

    const p3 = mount({
      engine: 'codex',
      models: { b: CODEX },
      memory: { b: { model: 'astra', effort: 'max' } },
      defaults: { model: 'astra', effort: 'max' },
    });
    expect(selectValue(dlg().querySelector<HTMLElement>('[aria-label="思考程度"]')!)).toBe('default');
    await click(btn('仅切换'));
    expect(p3.onConfirm).toHaveBeenCalledWith(expect.objectContaining({ account: 'b', model: 'astra', effort: 'default' }));
  });

  it('Pi 动态模型：默认档、记忆保留、顺序/描述与未支持禁用；空表与缺失区分', async () => {
    const targets = [{ id: 'b', label: '团队 Pro', quota: q(80) }];
    const p = mount({ engine: 'pi', targets, models: { b: PI_MODELS }, defaults: { model: 'gone', effort: 'medium' } });
    expect(selectValue(dlg().querySelector<HTMLElement>('[aria-label="模型"]')!)).toBe('p/a');
    expect(selectValue(dlg().querySelector<HTMLElement>('[aria-label="思考程度"]')!)).toBe('none');
    const modelTrigger = dlg().querySelector<HTMLElement>('[aria-label="模型"]')!;
    const modelTexts = await openSelect(modelTrigger);
    expect(modelTexts).toEqual(['A', 'B']);
    const modelOption = document.querySelector<HTMLElement>('[role="option"][data-value="p/a"]')!;
    expect(modelOption.getAttribute('title')).toBe('模型 A');
    act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
    const effortTrigger = dlg().querySelector<HTMLElement>('[aria-label="思考程度"]')!;
    expect(await openSelect(effortTrigger)).toEqual([
      '高', '关闭', '极致（暂不可用）', '持续（暂不可用）',
    ]);
    const highOption = document.querySelector<HTMLElement>('[role="option"][data-value="high"]')!;
    expect(highOption.getAttribute('title')).toBe('高强度');
    const noneOption = document.querySelector<HTMLElement>('[role="option"][data-value="none"]')!;
    expect(noneOption.getAttribute('title')).toBeNull();
    const disabled = document.querySelector<HTMLElement>('[role="option"][data-value="ultra"]');
    expect(disabled?.getAttribute('aria-disabled')).toBe('true');
    expect(disabled?.textContent).toBe('极致（暂不可用）');
    expect(disabled?.textContent).not.toContain('Maximum');
    expect(disabled?.getAttribute('title')).toBe(
      '当前 pi 不支持该档位\nMaximum reasoning with automatic task delegation',
    );
    expect(disabled?.classList.contains('has-tooltip')).toBe(true);
    const disabledPersistent = document.querySelector<HTMLElement>('[role="option"][data-value="persistent"]');
    expect(disabledPersistent?.getAttribute('aria-disabled')).toBe('true');
    expect(disabledPersistent?.textContent).toBe('持续（暂不可用）');
    expect(disabledPersistent?.textContent).not.toContain('Keep working');
    expect(disabledPersistent?.getAttribute('title')).toBe(
      '当前 pi 不支持该档位\nKeep working on long-running tasks',
    );
    act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
    await click(btn('仅切换'));
    expect(p.onConfirm).toHaveBeenCalledWith(expect.objectContaining({ account: 'b', model: 'p/a', effort: 'none', run: false }));

    act(() => root!.unmount());
    host!.remove();
    root = host = null;
    mount({
      engine: 'pi', targets, models: { b: PI_MODELS },
      memory: { b: { model: 'p/b', effort: 'low' } }, defaults: { model: 'p/a', effort: 'medium' },
    });
    expect(selectValue(dlg().querySelector<HTMLElement>('[aria-label="模型"]')!)).toBe('p/b');
    expect(selectValue(dlg().querySelector<HTMLElement>('[aria-label="思考程度"]')!)).toBe('low');

    act(() => root!.unmount());
    host!.remove();
    root = host = null;
    mount({ engine: 'pi', targets, models: { b: { list: [], map: null } }, defaults: { model: 'x', effort: 'medium' } });
    expect(dlg().textContent).toContain('该账号暂无可用模型');
    expect(dlg().querySelector('[aria-label="模型"]')).toBeNull();
    act(() => root!.unmount());
    host!.remove();
    root = host = null;
    mount({ engine: 'pi', targets, models: { b: { list: undefined, map: null } }, defaults: { model: 'x', effort: 'medium' } });
    expect(dlg().textContent).toContain('正在加载模型…');
    expect(dlg().querySelector('[aria-label="模型"]')).toBeNull();

    const src = { list: PI_MODELS.list, map: null };
    expect(defaultModelConfig('b', undefined, { model: 'gone', effort: 'medium' }, src, 'pi')).toMatchObject({ model: 'p/a', effort: 'none' });
    expect(defaultModelConfig('b', { b: { model: 'p/b', effort: 'low' } }, { model: 'p/a', effort: 'medium' }, src, 'pi'))
      .toMatchObject({ model: 'p/b', effort: 'low' });
  });
});
