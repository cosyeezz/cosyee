// @vitest-environment jsdom
import { StrictMode, act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  DEFAULT_SUBAGENTS, applySubagentAccountPatch,
  type AccountRow, type DelegateModelList, type ScheduleTaskPayload, type ScheduleTaskSpec, type SubagentState,
} from '@cosyee/shared';
import { useDelegateModels } from '../../app/MainApp';
import { api } from '../../core/api';
import TasksPanelDevPage from '../../dev/tasks-panel';
import type { ModelSources } from '../context/ModelRoutePicker';
import { openSelect, pickSelect, selectValue, stubSelectDom } from '../kit/selectTestUtils';
import { TaskForm } from './TaskForm';
import { defaultSpec } from './taskFormat';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Agent = Extract<ScheduleTaskPayload, { kind: 'agent' }>;
const payload: Agent = {
  kind: 'agent', backend: 'codex', account: 'c1', model: 'configured', effort: 'high',
  cwd: '/mock', prompt: '模拟任务', session: 'new', readOnly: true,
};
const spec: ScheduleTaskSpec = { ...defaultSpec(), name: '模拟', judge: { type: 'report' }, payload };
const options: SubagentState = {
  config: DEFAULT_SUBAGENTS, routeFallbacks: {}, accountOptionsRevision: 1,
  accounts: [
    { backend: 'claude', group: 'claude', id: 'c1', label: '同名 Claude' },
    { backend: 'claude', group: 'claude', id: 'cl', label: '订阅' },
    { backend: 'claude', group: 'api', id: 'api', label: '接口' },
    { backend: 'codex', group: 'codex', id: 'c1', label: '甲' },
    { backend: 'codex', group: 'codex', id: 'c2', label: '乙' },
  ],
  defaultAccounts: { claude: 'cl', api: 'api', codex: 'c1' },
};
const models: DelegateModelList = {
  models: [{ value: 'configured', displayName: '已配置模型', efforts: ['low', 'high'] }], current: null, at: 1,
};
const loadClaude = vi.fn<ModelSources['onLoadClaude']>();
const loadDelegate = vi.fn<ModelSources['onLoadDelegate']>();
const submit = vi.fn(async (_spec: ScheduleTaskSpec) => {});
const sources = (state = options): ModelSources => ({
  accounts: state.accounts, defaultAccounts: state.defaultAccounts,
  claudeModels: {}, delegateModels: {}, onLoadClaude: loadClaude, onLoadDelegate: loadDelegate,
});
const form = (modelSources: ModelSources | null, initial = spec, editing = true) => (
  <TaskForm initial={initial} editing={editing} modelSources={modelSources} sessions={[]}
    previewCron={async () => []} onSubmit={submit} onClose={() => {}} />
);
let host: HTMLDivElement;
let root: Root;
const render = async (node: ReactNode) => act(async () => root.render(<StrictMode>{node}</StrictMode>));
const click = async (el: HTMLElement) => act(async () => el.click());
const button = (text: string) => [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === text)!;
const account = () => document.querySelector<HTMLButtonElement>('.cz-tasks-route [aria-label="账号"]')!;
const pick = (name: string) => document.querySelector<HTMLButtonElement>(`.cz-tasks-route [aria-label^="${name}："]`)!;
const choose = (text: string) => click([...document.querySelectorAll<HTMLElement>('.cz-menu__row')]
  .find(row => row.querySelector('.cz-menu__label')?.textContent === text)!);
const editPrompt = async () => {
  const input = document.querySelector<HTMLTextAreaElement>('#cz-task-prompt')!;
  await act(async () => {
    input.focus();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, '修改后的模拟任务');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  return input;
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('禁止外发')));
  vi.stubGlobal('WebSocket', vi.fn(() => { throw new Error('禁止连接'); }));
  // 表单中的 Radix Switch 会观察按钮大小，jsdom 不实现布局。
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  stubSelectDom();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  try {
    expect(fetch).not.toHaveBeenCalled();
    expect(WebSocket).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it('新建切到智能体仅补一次默认账号，默认变化、显式换类型和换账号均不预取', async () => {
  const initial = defaultSpec();
  await render(form(null, initial, false));
  await click(button('智能体'));
  expect(selectValue(account())).toBe('');
  await render(form(sources(), initial, false));
  expect(selectValue(account())).toBe('cl');
  await render(form({ ...sources(), defaultAccounts: { claude: 'c1', codex: 'c2' } }, initial, false));
  expect(selectValue(account())).toBe('cl');
  await click(pick('账号类型'));
  await choose('Codex');
  expect(selectValue(account())).toBe('c2');
  await pickSelect(account(), 'c1');
  expect(account().textContent).toBe('甲');
  expect(loadClaude).not.toHaveBeenCalled();
  expect(loadDelegate).not.toHaveBeenCalled();
  await click(pick('思考等级'));
  expect(loadDelegate.mock.calls).toEqual([['codex', 'c1', false]]);
});

it('已绑定账号按后端匹配；候选待定、补丁改名、换默认、移除和清空不改原值或编辑状态', async () => {
  await render(form(null));
  const trigger = account();
  expect(selectValue(trigger)).toBe('c1');
  expect(trigger.textContent).toContain('待确认');
  expect(pick('模型').disabled).toBe(true);
  await render(form(sources()));
  expect(trigger.textContent).toBe('甲（默认）');
  const input = await editPrompt();
  const changed = applySubagentAccountPatch(options, {
    baseRevision: 1, revision: 2, removals: [], upserts: [{ index: 3, account: { ...options.accounts[3], label: '甲改名' } }],
    routes: { routeFallbacks: {}, defaultAccounts: { codex: 'c2' } },
  })!;
  await render(form(sources(changed)));
  expect(account()).toBe(trigger);
  expect(trigger.textContent).toBe('甲改名');
  expect(document.activeElement).toBe(input);
  const removed = applySubagentAccountPatch(changed, {
    baseRevision: 2, revision: 3, upserts: [], removals: [{ group: 'codex', id: 'c1' }],
  })!;
  await render(form(sources(removed)));
  expect(trigger.textContent).toBe('c1（不可用）');
  expect(pick('账号类型').textContent).toBe('Codex');
  await click(pick('模型'));
  await click(pick('思考等级'));
  await render(form({ ...sources(), accounts: [] }));
  expect(account()).toBe(trigger);
  expect(selectValue(trigger)).toBe('c1');
  expect(pick('模型').textContent).toBe('configured');
  expect(pick('思考等级').textContent).toBe('高');
  expect(document.activeElement).toBe(input);
  await click(button('保存'));
  expect(submit.mock.calls[0][0].payload).toEqual({ ...payload, prompt: '修改后的模拟任务' });
  expect(loadClaude).not.toHaveBeenCalled();
  expect(loadDelegate).not.toHaveBeenCalled();
});

it('账号下拉展开时改名、换默认、停用不重建触发器或选项，不请求目录', async () => {
  await render(form(sources()));
  const trigger = account();
  await openSelect(trigger);
  const current = () => document.querySelector<HTMLElement>('[role="option"][data-value="c1"]')!;
  const row = current();
  const renamed = options.accounts.map(a => a.label === '甲' ? { ...a, label: '新名称' } : a);
  await render(form({ ...sources(), accounts: renamed, defaultAccounts: { codex: 'c2' } }));
  expect(current()).toBe(row);
  expect(row.textContent).toBe('新名称');
  expect(document.activeElement).toBe(row);
  await render(form({ ...sources(), accounts: renamed.filter(a => a.label !== '新名称') }));
  expect(account()).toBe(trigger);
  expect(trigger.getAttribute('aria-expanded')).toBe('true');
  expect(current()).toBe(row);
  expect(row.getAttribute('aria-disabled')).toBe('true');
  expect(selectValue(trigger)).toBe('c1');
  expect(loadClaude).not.toHaveBeenCalled();
  expect(loadDelegate).not.toHaveBeenCalled();
});

it('已打开的目录在目标失效后关闭，恢复候选不重开，重新展开才加载', async () => {
  const initial = { ...spec, payload: { ...payload, backend: 'claude', account: 'api' } };
  await render(form(sources(), initial));
  await click(pick('模型'));
  expect(loadClaude.mock.calls).toEqual([['api', false]]);
  await render(form({ ...sources(), accounts: options.accounts.filter(a => a.id !== 'api') }, initial));
  expect(document.querySelector('.cz-menu')).toBeNull();
  expect(account().textContent).toBe('api（不可用）');
  expect(pick('账号类型').textContent).toBe('Claude（类型待确认）');
  await render(form(sources(), initial));
  expect(pick('模型').getAttribute('aria-expanded')).toBe('false');
  expect(pick('模型').textContent).toBe('configured');
  expect(loadClaude).toHaveBeenCalledTimes(1);
  await click(pick('模型'));
  expect(loadClaude.mock.calls).toEqual([['api', false], ['api', false]]);
  expect(loadDelegate).not.toHaveBeenCalled();
});

it('失效后可显式重选有效账号，只有改选才清空模型和强度', async () => {
  await render(form({ ...sources(), accounts: options.accounts.filter(a => a.label !== '甲') }));
  expect(account().textContent).toContain('不可用');
  await pickSelect(account(), 'c2');
  expect(selectValue(account())).toBe('c2');
  expect(pick('模型').textContent).toBe('账号默认');
  expect(pick('思考等级').textContent).toBe('默认');
  expect(loadDelegate).not.toHaveBeenCalled();
  await click(pick('模型'));
  expect(loadDelegate.mock.calls).toEqual([['codex', 'c2', false]]);
  await click(pick('模型'));
  await click(button('保存'));
  expect(submit.mock.calls[0][0].payload).toEqual({ ...payload, account: 'c2', model: undefined, effort: undefined });
});

it('Codex 只按绑定账号校正强度，模型能力改变后不支持的强度回到默认', async () => {
  const limited: DelegateModelList = { ...models, models: [{ ...models.models[0]!, efforts: ['low'] }] };
  const entry = (list: DelegateModelList) => ({ list, loading: false, error: null });
  const source = { ...sources(), defaultAccounts: { codex: 'c2' } };
  await render(form({ ...source, delegateModels: { 'codex:c1': entry(models), 'codex:c2': entry(limited) } }));
  expect(pick('思考等级').textContent).toBe('高');
  await render(form({ ...source, delegateModels: { 'codex:c1': entry(limited), 'codex:c2': entry(models) } }));
  expect(pick('思考等级').textContent).toBe('默认');
  await click(button('保存'));
  expect(submit.mock.calls[0][0].payload).toEqual({ ...payload, effort: undefined });
  expect(loadDelegate).not.toHaveBeenCalled();
});

it('旧任务跟随默认：切换默认后只预览新目标，单改提示词保存仍未绑定', async () => {
  const unbound = { ...payload };
  delete unbound.account;
  const initial = { ...spec, payload: unbound };
  await render(form(sources(), initial));
  expect(selectValue(account())).toBe('');
  expect(account().textContent).toContain('跟随默认');
  await editPrompt();
  await render(form({ ...sources(), defaultAccounts: { codex: 'c2' } }, initial));
  expect(loadDelegate).not.toHaveBeenCalled();
  await click(pick('模型'));
  expect(loadDelegate.mock.calls).toEqual([['codex', 'c2', false]]);
  await click(pick('模型'));
  await click(button('保存'));
  expect(submit.mock.calls[0][0].payload).toStrictEqual({ ...unbound, prompt: '修改后的模拟任务' });
});

it('显式切到 Claude API 清只读及模型强度，展开才加载；命中共享目录只显式刷新', async () => {
  await render(form(sources()));
  await click(pick('账号类型'));
  await choose('API');
  expect(selectValue(account())).toBe('api');
  expect(pick('模型').textContent).toBe('账号默认');
  expect(pick('思考等级').textContent).toBe('不思考');
  expect(loadClaude).not.toHaveBeenCalled();
  expect(loadDelegate).not.toHaveBeenCalled();
  await click(pick('思考等级'));
  expect(loadClaude.mock.calls).toEqual([['api', false]]);
  await click(pick('思考等级'));
  await render(form({ ...sources(), claudeModels: { api: { list: [{ value: 'demo', displayName: '演示模型' }], map: null } } }));
  await click(pick('模型'));
  expect(loadClaude).toHaveBeenCalledTimes(1);
  await choose('刷新模型列表');
  expect(loadClaude.mock.calls).toEqual([['api', false], ['api', true]]);
  await choose('更多模型');
  await choose('演示模型');
  await click(button('保存'));
  expect(submit.mock.calls[0][0].payload).toEqual({ ...payload, account: 'api', backend: 'claude', model: 'demo', effort: undefined, readOnly: undefined });
});

it('未知后端不能借用同名账号或把后端显示成 Claude', async () => {
  const legacy = { ...payload, backend: 'legacy' };
  await render(form(sources(), { ...spec, payload: legacy }));
  expect(pick('账号类型').textContent).toBe('legacy（不可用）');
  expect(account().textContent).toBe('c1（不可用）');
  expect(pick('模型').disabled).toBe(true);
  await click(button('保存'));
  expect(submit.mock.calls[0][0].payload).toStrictEqual(legacy);
  expect(loadClaude).not.toHaveBeenCalled();
  expect(loadDelegate).not.toHaveBeenCalled();
});

const rows: AccountRow[] = ['c1', 'c2'].map(id => ({
  family: 'codex', id, label: id, active: true, plan: null, disabled: false, isDefault: false, delegateDefault: id === 'c1',
  place: 'host', unifiedQuota: { family: 'codex', windows: [], sampledAt: null, unavailableReason: 'no_data' },
  showInQuota: true, maxRuns: 12, displayGroupId: null,
  login: { status: 'loggedIn', lastLoginAt: 1, checkedAt: null, expiresAt: null },
  quota: { status: 'unavailable', value: null, fetchedAt: null, checkedAt: null },
}));
const auth = { current: false };
function Harness({ identity = 'one', closed = false }) {
  const shared = useDelegateModels(identity, rows, auth);
  return closed ? null : form({ ...sources(), delegateModels: shared.delegateModels, onLoadDelegate: shared.loadDelegateModels });
}

it('切换后迟到的目录不进入新账号；冷读失败可重试，空目录也复用', async () => {
  let resolve!: (result: DelegateModelList) => void;
  const load = vi.spyOn(api, 'delegateModels').mockImplementationOnce(() => new Promise(done => { resolve = done; }))
    .mockRejectedValueOnce(new Error('模拟冷读失败')).mockResolvedValue({ ...models, models: [] });
  await render(<Harness />);
  await click(pick('模型'));
  await click(pick('模型'));
  await pickSelect(account(), 'c2');
  expect(load.mock.calls).toEqual([[{ backend: 'codex', account: 'c1', refresh: false }]]);
  await click(pick('模型'));
  await act(async () => resolve(models));
  expect(document.querySelector('.cz-menu')?.textContent).toContain('模拟冷读失败');
  expect(document.querySelector('.cz-menu')?.textContent).not.toContain('已配置模型');
  await click(pick('模型'));
  await click(pick('思考等级'));
  await click(pick('思考等级'));
  await click(pick('模型'));
  expect(load.mock.calls.slice(1)).toEqual([
    [{ backend: 'codex', account: 'c2', refresh: false }],
    [{ backend: 'codex', account: 'c2', refresh: false }],
  ]);
  expect(document.querySelector('.cz-menu')?.textContent).not.toContain('模拟冷读失败');
});

it('反复编辑共用 MainApp 在途与成功目录；刷新失败保留焦点和表单，旧身份回执无效', async () => {
  let resolve!: (result: DelegateModelList) => void;
  const pending = () => new Promise<DelegateModelList>(done => { resolve = done; });
  const load = vi.spyOn(api, 'delegateModels').mockImplementationOnce(pending).mockRejectedValueOnce(new Error('模拟错误'))
    .mockImplementationOnce(pending).mockResolvedValue({ ...models, models: [] });
  await render(<Harness />);
  await render(<Harness closed />);
  await render(<Harness />);
  expect(load).not.toHaveBeenCalled();
  await click(pick('模型'));
  await render(<Harness closed />);
  await render(<Harness />);
  await click(pick('思考等级'));
  expect(load.mock.calls).toEqual([[{ backend: 'codex', account: 'c1', refresh: false }]]);
  await act(async () => resolve(models));
  await render(<Harness closed />);
  await render(<Harness />);
  const input = await editPrompt();
  const trigger = pick('模型');
  expect(trigger.textContent).toBe('已配置模型');
  trigger.focus();
  await click(trigger);
  expect(load).toHaveBeenCalledTimes(1);
  await choose('刷新模型列表');
  expect(load).toHaveBeenLastCalledWith({ backend: 'codex', account: 'c1', refresh: true });
  expect(document.querySelector('.cz-menu')?.textContent).toContain('模拟错误');
  expect(trigger.textContent).toBe('已配置模型');
  expect(document.activeElement).toBe(trigger);
  expect(trigger.getAttribute('aria-expanded')).toBe('true');
  expect(input.value).toBe('修改后的模拟任务');
  await choose('刷新模型列表');
  await render(<Harness identity="two" />);
  expect(load).toHaveBeenCalledTimes(3);
  expect(trigger.textContent).toBe('configured');
  await click(trigger);
  await click(trigger);
  expect(load).toHaveBeenCalledTimes(4);
  await act(async () => resolve(models));
  expect(trigger.textContent).toBe('configured');
  expect(document.querySelector('.cz-menu')?.textContent).not.toContain('已配置模型');
});

it('dev 真面板编辑、关闭再打开和新建切类型只用合成源，包括两类目录的显式刷新', async () => {
  await render(<TasksPanelDevPage />);
  await click(document.querySelector<HTMLElement>('.cz-tasks-list__items > li:nth-child(2) button')!);
  const edit = () => click(document.querySelector<HTMLElement>('.cz-tasks-detail [aria-label="编辑"]')!);
  await edit();
  expect(account().textContent).toContain('预览 Codex');
  await click(button('取消'));
  expect(document.querySelector('.cz-tasks-route')).toBeNull();
  await edit();
  expect(pick('模型').textContent).toBe('GPT-5.5');
  await click(pick('模型'));
  await choose('刷新模型列表');
  await click(pick('模型'));
  await click(button('取消'));
  await click(button('新建任务'));
  await click(button('智能体'));
  expect(account().textContent).toContain('预览 Claude');
  await click(pick('模型'));
  await choose('刷新模型列表');
});
