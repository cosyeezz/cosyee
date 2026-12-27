// @vitest-environment jsdom
import { afterEach, expect, expectTypeOf, it, vi } from 'vitest';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MAIN_ENGINE_IDS, supportsVm } from '@cosyee/shared';
import { openSelect, pickSelect, selectValue } from '../kit/selectTestUtils';
import { SwitchEngineDialog, type SwitchEngineDialogProps, type SwitchEngineState } from './SwitchEngineDialog';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let host: HTMLElement;
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const engine = MAIN_ENGINE_IDS.find(supportsVm)!;
const from = { engine, id: 'a', place: 'host' as const };
const account = { id: 'b', place: 'vm' as const };
const target = { engine, account, model: 'a1', effort: 'high', organize: { id: 'a', place: 'host' as const } };
const models = { map: null, list: [
  { value: 'a1', displayName: '甲', efforts: ['high', 'medium'], unsupportedEfforts: ['medium'] },
  { value: 'b1', displayName: '乙', efforts: ['low'] },
] };
function Controlled(props: SwitchEngineDialogProps) {
  const [value, setValue] = useState(props.value);
  return <SwitchEngineDialog {...props} value={value} onChange={setValue} />;
}
function mount(patch: Partial<SwitchEngineDialogProps> = {}) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  const props: SwitchEngineDialogProps = {
    from, now: 0, accounts: { [engine]: [{ ...from, label: '个人', models }, { ...account, label: '团队', models }] },
    state: { phase: 'ready' }, value: { engine, account }, preflight: { target, ok: true, losses: [{ capability: 'rewind' }, { capability: 'fork' }] },
    onConfirm: vi.fn(), onChange: vi.fn(), onCancel: vi.fn(), onClose: vi.fn(), ...patch,
  };
  const render = (state: SwitchEngineState | null, preflight = props.preflight) => act(() => root.render(state && <Controlled {...props} state={state} preflight={preflight} />));
  render(props.state);
  return { ...props, render };
}
const dlg = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
const field = (name: string) => dlg().querySelector<HTMLElement>(`[aria-label="${name}"]`)!;
const button = (text: string) => [...dlg().querySelectorAll('button')].find(b => b.textContent === text)!;
const esc = () => act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });

it('没有可选档位仍显示失效强度', () => {
  mount({ value: { engine, account, model: 'gone', effort: 'high' } });
  expect(field('思考程度').textContent).toContain('high（已不可用）');
  expect(button('确认更换').disabled).toBe(true);
});

it('任何目标字段变化都忽略迟到的成功和失败', () => {
  const { render, onConfirm } = mount();
  for (const patch of [{ engine: MAIN_ENGINE_IDS.find(e => e !== engine)! }, { account: { ...account, id: 'x' } },
    { account: { ...account, place: 'host' as const } }, { model: 'b1' }, { effort: 'low' }, { organize: account }]) {
    const old = { ...target, ...patch };
    render({ phase: 'ready' }, { ok: true, target: old, losses: [{ capability: 'fork' }] });
    expect(dlg().textContent).not.toContain('目标引擎不支持');
    expect(button('确认更换').disabled).toBe(true);
    act(() => button('确认更换').click());
    render({ phase: 'ready' }, { ok: false, target: old, reason: 'vm-stopped' });
    expect(dlg().textContent).toContain('正在检查目标账号');
  }
  expect(onConfirm).not.toHaveBeenCalled();
});

it('取消只交一次直到进度变化', () => {
  const { render, onCancel } = mount();
  render({ phase: 'waiting' });
  act(() => { button('取消切换').click(); button('取消切换').click(); });
  render({ phase: 'waiting' });
  expect(button('取消切换').disabled).toBe(true);
  expect(onCancel).toHaveBeenCalledOnce();
  render({ phase: 'organizing' });
  act(() => button('取消切换').click());
  expect(onCancel).toHaveBeenCalledTimes(2);
});

it('失效强度保留可见，重新选择前不允许提交', async () => {
  mount({ value: { engine, account, model: 'a1', effort: 'medium' } });
  expect(field('思考程度').textContent).toContain('medium（已不可用）');
  expect(button('确认更换').disabled).toBe(true);
  await pickSelect(field('思考程度'), 'high');
  expect(button('确认更换').disabled).toBe(false);
});

it('已消失的账号和模型仍显示原选项', () => {
  mount({ value: { engine, account: { ...account, id: 'lost' }, model: 'gone' } });
  expect(field('目标账号').textContent).toContain('lost（已不可用）');
  expect(field('模型').textContent).toContain('gone（已不可用）');
  expect(button('确认更换').disabled).toBe(true);
});

it('显示位置、损失和说明；切模型收敛强度，双击只交一次', async () => {
  const { render, onConfirm } = mount();
  expect(dlg().textContent).toContain('会先整理一份说明，之前的细节会变少；会话编号和历史保留');
  expect(dlg().textContent).toContain('目标引擎不支持：回退、分叉');
  expect(field('目标账号').textContent).toContain('团队 · 虚拟机');
  expect(field('整理说明的账号').textContent).toContain('个人 · 本机');
  expect(selectValue(field('思考程度'))).toBe('high');
  await pickSelect(field('模型'), 'b1');
  expect(selectValue(field('思考程度'))).toBe('low');
  expect(button('确认更换').disabled).toBe(true);
  render({ phase: 'ready' }, { target: { ...target, model: 'b1', effort: 'low' }, ok: true, losses: [] });
  const confirm = button('确认更换');
  act(() => { confirm.click(); confirm.click(); });
  expect(onConfirm).toHaveBeenCalledTimes(1);
  expect(onConfirm).toHaveBeenCalledWith({ engine, account, model: 'b1', effort: 'low', organize: { id: 'a', place: 'host' } });
});

it('无账号引擎显示原因且禁用；焦点进入弹窗，Esc 先关下拉再关弹窗', async () => {
  const { onClose } = mount();
  expect(dlg().contains(document.activeElement)).toBe(true);
  await openSelect(field('目标引擎'));
  const other = MAIN_ENGINE_IDS.find(id => id !== engine)!;
  const option = document.querySelector(`[role="option"][data-value="${other}"]`)!;
  expect(option.textContent).toContain('没有可用账号');
  expect(option.getAttribute('aria-disabled')).toBe('true');
  esc();
  expect(onClose).not.toHaveBeenCalled();
  expect(document.querySelector('[role="option"]')).toBeNull();
  esc();
  expect(onClose).toHaveBeenCalledOnce();
});

it.each([
  [null, '正在检查目标账号'],
  [{ ok: false, reason: 'vm-stopped' }, '虚拟机未启动'],
  [{ ok: false, reason: 'effort-invalid' }, '模型不支持所选思考程度'],
  [{ ok: false, reason: 'target-changed' }, '目标已变更，请重新确认'],
] as const)('预检未通过时不提交：%j', (preflight, message) => {
  const { onConfirm } = mount({ preflight: preflight && { ...preflight, target } });
  expect(dlg().textContent).toContain(message);
  expect(button('确认更换').disabled).toBe(true);
  act(() => button('确认更换').click());
  expect(onConfirm).not.toHaveBeenCalled();
});

it('目标完全相同不能提交', () => {
  mount({ value: { engine, account: from } });
  expect(button('确认更换').disabled).toBe(true);
});

it.each([
  ['waiting', '等待当前回合结束', true], ['organizing', '正在整理说明', true],
  ['checking', '正在检查目标引擎能否启动', true], ['switching', '正在切换引擎', false],
] as const)('%s 重新打开恢复阶段和取消权限，关闭不等于取消', (phase, text, canCancel) => {
  const { render, onCancel, onClose } = mount();
  render({ phase });
  esc();
  expect(onClose).toHaveBeenCalledOnce();
  expect(onCancel).not.toHaveBeenCalled();
  render(null);
  render({ phase });
  expect(dlg().querySelector('[role="status"]')?.textContent).toContain(text);
  expect(button('取消切换').disabled).toBe(!canCancel);
  act(() => button('取消切换').click());
  expect(onCancel).toHaveBeenCalledTimes(canCancel ? 1 : 0);
});

it('失败后解锁重试，可换整理账号', async () => {
  const { render, onConfirm } = mount();
  act(() => button('确认更换').click());
  expectTypeOf<Extract<SwitchEngineState, { phase: 'failed' }>['attempt']>().toEqualTypeOf<number>();
  const failed = { phase: 'failed', attempt: 1, reason: '额度不足' } as const;
  render(failed);
  expect(dlg().textContent).toContain('仍在原引擎。额度不足');
  await pickSelect(field('整理说明的账号'), 'vm:b');
  const checked = { ok: true, target: { ...target, organize: account }, losses: [] } as const;
  render(failed, checked);
  act(() => button('重试').click());
  expect(onConfirm).toHaveBeenCalledTimes(2);
  expect(onConfirm).toHaveBeenLastCalledWith(expect.objectContaining({ organize: account }));
  render({ phase: 'failed', attempt: 2, reason: 'vm-stopped' }, checked);
  expect(dlg().textContent).toContain('虚拟机未启动');
  expect(button('重试').disabled).toBe(false);
  act(() => button('重试').click());
  expect(onConfirm).toHaveBeenCalledTimes(3);
});

it('空说明不算完成，收到有效说明后关闭', () => {
  const { render, onClose } = mount();
  render({ phase: 'done', summary: '  \n' });
  expect(onClose).not.toHaveBeenCalled();
  expect(dlg().textContent).toContain('缺少整理说明');
  render({ phase: 'done', summary: '已整理' });
  expect(onClose).toHaveBeenCalledOnce();
});
