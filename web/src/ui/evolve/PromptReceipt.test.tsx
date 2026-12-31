// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { isRemoteHost, reqRemote } from '../../core/api';
import { PromptReceipt } from './PromptReceipt';

vi.mock('../../core/api', () => ({ isRemoteHost: vi.fn(), reqRemote: vi.fn() }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const request = vi.mocked(reqRemote);
let root: Root;
let host: HTMLElement;
beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.resetAllMocks();
});
const mount = (sessionId = 's_1') => act(() => root.render(<PromptReceipt key={sessionId} sessionId={sessionId} />));
const toggle = () => act(() => host.querySelector('button')!.click());
function input(value: string) {
  const field = host.querySelector('input')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
const submit = async () => act(async () => { host.querySelector<HTMLButtonElement>('button[type=submit]')!.click(); });

it.each([
  ['attempted', 'driver.call', '已尝试，尚未确认受理'],
  ['accepted', 'turn.start', '已受理'],
  ['failed', 'rejected', '失败'],
  ['unknown', 'unconfirmed', '未知，无法确认是否受理'],
])('主动按编号查询，消息 %s 不推断系统段采用', async (status, evidence, label) => {
  request.mockResolvedValue({ receipt: { position: 'prompt', status, evidence, driverGeneration: 0, attempt: 2, system: 'unknown',
    assembly: { delivery: 1, ultra: 2, strategy: 'standard' }, text: '不应显示正文' } });
  mount();
  expect(host.querySelector('input')).toBeNull();
  toggle();
  input(' m-2 ');
  expect(request).not.toHaveBeenCalled();
  await submit();
  expect(request).toHaveBeenCalledWith('GET', '/api/evolve/prompt-receipt?sessionId=s_1&messageId=m-2');
  for (const text of [label, evidence, '系统段是否采用：未知', '驱动代次：0', '尝试序号：2']) expect(host.textContent).toContain(text);
  expect(host.textContent).toContain('主责 v1 已装配；Ultra v2 跳过（Standard）');
  expect(host.textContent).not.toContain('不应显示正文');
  input('m-3');
  expect(host.querySelector('[role=status]')).toBeNull();
});

it('历史回执无代次，空回执为未知，查询错误不等于消息失败', async () => {
  request.mockResolvedValueOnce({ receipt: { position: 'steer', status: 'accepted', evidence: 'history', driverGeneration: null, attempt: null, system: 'unknown' } })
    .mockResolvedValueOnce({ receipt: null }).mockRejectedValueOnce(new Error('不应显示正文')).mockResolvedValueOnce({ receipt: {} });
  mount(); toggle(); input('m');
  await submit();
  expect(host.textContent).toContain('历史记录');
  expect(host.textContent).not.toContain('驱动代次');
  await submit();
  expect(host.textContent).toContain('未知，未查到回执');
  await submit();
  expect(host.textContent).toContain('查询失败');
  expect(host.textContent).not.toContain('不应显示正文');
  await submit();
  expect(host.textContent).toContain('回执格式不对');
});

it('拒绝误贴正文，切换会话后不显示迟到结果', async () => {
  let finish!: (value: unknown) => void;
  request.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  mount(); toggle(); input('正文 test'); await submit();
  expect(request).not.toHaveBeenCalled();
  input('m'); await submit(); await submit();
  expect(request).toHaveBeenCalledTimes(1);
  mount('s2'); toggle();
  await act(async () => { finish({ receipt: null }); });
  expect(host.querySelector('input')?.value).toBe('');
  expect(host.querySelector('[role=status]')).toBeNull();
});

it('远端和无会话不显示也不请求', () => {
  mount('');
  expect(host.childElementCount).toBe(0);
  vi.mocked(isRemoteHost).mockReturnValue(true);
  mount();
  expect(host.childElementCount).toBe(0);
  expect(request).not.toHaveBeenCalled();
});
