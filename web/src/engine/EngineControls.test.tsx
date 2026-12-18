// @vitest-environment jsdom
import { act, useState, useSyncExternalStore, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createEngineSessionState, OPTIONAL_CAPS, REQUIRED_CAPS,
  type CapabilityDecl, type EgressInfo, type EngineAccountInfo, type EngineDescriptor, type EngineEvent,
  type EngineModel, type EngineSessionView,
} from '@cosyee/shared';
import { openSelect, pickSelect, selectValue } from '../ui/kit/selectTestUtils';
import { canUse, EgressStatus, EngineCapabilities, EngineIdentity } from './EngineDisplay';
import {
  accountKey, EngineAccountPicker, EngineModelPicker, EnginePicker, EngineSetup,
  type EngineSelection, type ModelSelection,
} from './EnginePickers';
import { EngineSessionControls } from './EngineSessionControls';
import { createEngineMirror } from './mirror';
import { useEngineCatalog, useEngineSession } from './queries';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const capabilities: CapabilityDecl[] = [...REQUIRED_CAPS, 'effort', 'images'].map((id) => ({ id, version: 1 }));
const engine: EngineDescriptor = {
  type: 'test-echo', label: '回声', icon: 'unregistered', contractVersion: 1, machine: 'east',
  available: true, capabilities,
};
const account = { machine: 'east', type: engine.type, accountId: 'a' };
const models: EngineModel[] = [
  { id: 'x', label: '模型一', efforts: ['短', 'extra-long'], defaultEffort: '短', isDefault: true, images: true },
  { id: 'y', label: '模型二', efforts: [], contextWindow: null, images: false },
  { id: 'z', label: '模型三', efforts: ['短', 'extra-long'], defaultEffort: '短', contextWindow: null, images: false },
];
const view: EngineSessionView = {
  info: {
    sessionId: 's', account, cwd: '/p', kind: 'chat', status: 'idle', model: 'x', effort: '短',
    createdAt: 1, lastActiveAt: 1, resumable: true, epoch: 'a', lastSeq: 10,
    egress: { mode: 'proxy', state: 'idle', label: '工作区' },
  },
  capabilities,
};

let root: Root;
let host: HTMLDivElement;
const http = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
beforeEach(() => {
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  http.mockReset().mockImplementation(async (url) => {
    const path = url.split('?')[0];
    if (path === '/api/engines') return Response.json([engine, { ...engine, type: 'alt', icon: 'pi', label: '备选' }]);
    if (path.endsWith('/accounts')) return Response.json([
      { ref: account, label: '主账号', state: 'ready', isDefault: true },
      { ref: { ...account, accountId: 'b' }, label: '备用', state: 'ready', isDefault: false },
      { ref: { ...account, accountId: 'c' }, label: '离线', state: 'disabled', isDefault: false },
    ]);
    if (path.endsWith('/models')) return Response.json(models);
    if (path.endsWith('/sessions/s')) return Response.json(view);
    throw new Error('意外请求');
  });
  vi.stubGlobal('fetch', http);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  document.body.style.pointerEvents = '';
});
const render = (node: ReactNode) => act(async () => root.render(node));
const control = (name: string) => host.querySelector<HTMLElement>(`[aria-label="${name}"]`)!;

function Setup() {
  const catalog = useEngineCatalog('east');
  const [value, setValue] = useState<EngineSelection>({ type: 'test-echo' });
  return <EngineSetup engines={catalog.data ?? []} value={value} onChange={setValue} />;
}

function ModelPickerHarness() {
  const [value, setValue] = useState<ModelSelection>({ model: 'x', effort: 'extra-long' });
  return (
    <>
      <EngineModelPicker capabilities={capabilities} models={models} value={value} onChange={setValue} />
      <output>{JSON.stringify(value)}</output>
    </>
  );
}

describe('会话选择', () => {
  it('未注册的引擎直接可选，名称和图标按描述符独立解析，未知资源不发外部请求', async () => {
    const change = vi.fn();
    const other = { ...engine, type: 'future', label: '新引擎', icon: 'pi' };
    await render(<EnginePicker engines={[engine, other]} value="future" onChange={change} />);
    expect(host.textContent).toBe('回声新引擎');
    expect(host.querySelectorAll('img')).toHaveLength(1);
    expect(host.querySelector('[data-brand="pi"]')).toBeTruthy();
    act(() => host.querySelector('button')!.click());
    expect(change).toHaveBeenCalledWith('test-echo');
    await render(<EngineIdentity engine={{ ...engine, icon: 'https://invalid.example/image' }} />);
    expect(host.querySelector('img')).toBeNull();
    expect(host.querySelector('svg')).toBeTruthy();
    expect(http).not.toHaveBeenCalled();
  });

  it('不可用项显示原因且不可选，不自动替换旧选择', async () => {
    const change = vi.fn();
    await render(<EnginePicker engines={[{ ...engine, available: false, reason: '未安装' }]} value="old" onChange={change} />);
    expect(host.textContent).toContain('old');
    expect(await openSelect(control('会话引擎'))).toEqual(['回声未安装']);
    expect(document.querySelector('[role=option]')?.getAttribute('aria-disabled')).toBe('true');
    expect(change).not.toHaveBeenCalled();
  });

  it('按机器加载，默认不指定账号，选择后只加载该账号的模型，换模型清掉不支持的强度', async () => {
    await render(<Setup />);
    expect(http.mock.calls.map(([url]) => url)).toEqual([
      '/api/engines?machine=east', '/api/engines/test-echo/accounts?machine=east',
      '/api/engines/test-echo/models?machine=east',
    ]);
    await pickSelect(control('执行账号'), accountKey(account));
    expect(http.mock.calls.at(-1)?.[0]).toBe('/api/engines/test-echo/models?machine=east&accountId=a');
    await pickSelect(control('思考强度'), 'level:extra-long');
    expect(control('思考强度').textContent).toBe('extra-long');
    expect(host.textContent).toContain('支持图片');
    await pickSelect(control('模型'), 'y');
    expect(control('思考强度')).toBeNull();
    expect(host.textContent).not.toContain('支持图片');
    await pickSelect(control('模型'), 'x');
    expect(selectValue(control('思考强度'))).toBe('default');
    await pickSelect(control('会话引擎'), 'alt');
    expect(selectValue(control('执行账号'))).toBe('default');
    expect(http.mock.calls.at(-1)?.[0]).toBe('/api/engines/alt/models?machine=east');
  });

  it('受控模型选择切模型时保留支持的强度，不支持时同步清除本地强度', async () => {
    await render(<ModelPickerHarness />);
    expect(selectValue(control('模型'))).toBe('x');
    expect(selectValue(control('思考强度'))).toBe('level:extra-long');
    await pickSelect(control('模型'), 'z');
    expect(host.querySelector('output')?.textContent).toBe('{"model":"z","effort":"extra-long"}');
    expect(selectValue(control('思考强度'))).toBe('level:extra-long');
    await pickSelect(control('模型'), 'y');
    expect(host.querySelector('output')?.textContent).toBe('{"model":"y","effort":null}');
    expect(control('思考强度')).toBeNull();
    await pickSelect(control('模型'), 'x');
    expect(host.querySelector('output')?.textContent).toBe('{"model":"x","effort":null}');
    expect(selectValue(control('思考强度'))).toBe('default');
  });

  it('账号按 machine、type、accountId 三元匹配，失效值显示原因，停用项附状态且不可选', async () => {
    const east = { machine: 'east', type: 'test-echo', accountId: 'a' };
    const west = { machine: 'west', type: 'test-echo', accountId: 'a' };
    const alt = { machine: 'east', type: 'alt', accountId: 'a' };
    const disabled = { machine: 'east', type: 'test-echo', accountId: 'b' };
    const accounts: EngineAccountInfo[] = [
      { ref: east, label: '东区账号', state: 'ready', isDefault: true },
      { ref: west, label: '西区账号', state: 'ready', isDefault: false },
      { ref: alt, label: '备选账号', state: 'ready', isDefault: false },
      { ref: disabled, label: '停用账号', state: 'disabled', isDefault: false },
    ];
    const onChange = vi.fn();
    await render(<EngineAccountPicker accounts={accounts} value={west} onChange={onChange} />);
    expect(selectValue(control('执行账号'))).toBe(accountKey(west));
    expect(control('执行账号').textContent).toContain('西区账号');
    await pickSelect(control('执行账号'), accountKey(alt));
    expect(onChange).toHaveBeenLastCalledWith(alt);
    await pickSelect(control('执行账号'), 'default');
    expect(onChange).toHaveBeenLastCalledWith(undefined);
    await render(<EngineAccountPicker accounts={accounts} value={{ ...east, machine: 'south' }} onChange={onChange} />);
    expect(selectValue(control('执行账号'))).toBe('');
    expect(control('执行账号').textContent).toContain('原账号不可用');
    await render(<EngineAccountPicker accounts={accounts} value={disabled} onChange={onChange} />);
    expect(selectValue(control('执行账号'))).toBe(accountKey(disabled));
    expect(control('执行账号').textContent).toContain('停用账号 · 已停用');
    expect(await openSelect(control('执行账号'))).toContain('停用账号 · 已停用');
    const disabledOption = [...document.querySelectorAll<HTMLElement>('[role="option"]')]
      .find((option) => option.dataset.value === accountKey(disabled));
    expect(disabledOption?.getAttribute('aria-disabled')).toBe('true');
  });

  it('需登录的账号显示「需登录」且不可选', async () => {
    const auth = { machine: 'east', type: 'test-echo', accountId: 'd' };
    const accounts: EngineAccountInfo[] = [
      { ref: account, label: '主账号', state: 'ready', isDefault: true },
      { ref: auth, label: '待登录账号', state: 'auth-required', isDefault: false },
    ];
    const onChange = vi.fn();
    await render(<EngineAccountPicker accounts={accounts} value={auth} onChange={onChange} />);
    expect(control('执行账号').textContent).toContain('待登录账号 · 需登录');
    expect(selectValue(control('执行账号'))).toBe(accountKey(auth));
    await render(<EngineAccountPicker accounts={accounts} value={account} onChange={onChange} />);
    expect(await openSelect(control('执行账号'))).toContain('待登录账号 · 需登录');
    const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')]
      .find((el) => el.dataset.value === accountKey(auth));
    expect(option?.getAttribute('aria-disabled')).toBe('true');
    await act(async () => {
      option!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onChange).not.toHaveBeenCalled();
  });

  it('EngineSetup 的就绪判断按 machine、type、accountId 三元组匹配账号', async () => {
    const matching = { machine: 'east', type: 'test-echo', accountId: 'a' };
    const otherType = { machine: 'east', type: 'alt', accountId: 'a' };
    const otherMachine = { machine: 'west', type: 'test-echo', accountId: 'a' };
    const accounts = (matchedState: EngineAccountInfo['state']): EngineAccountInfo[] => [
      { ref: matching, label: '本机本类', state: matchedState, isDefault: false },
      { ref: otherType, label: '别类同号', state: matchedState === 'ready' ? 'disabled' : 'ready', isDefault: false },
      { ref: otherMachine, label: '别机同号', state: matchedState === 'ready' ? 'disabled' : 'ready', isDefault: false },
    ];
    const response = { current: accounts('disabled') };
    http.mockImplementation(async (url) => {
      const path = url.split('?')[0];
      if (path.endsWith('/accounts')) return Response.json(response.current);
      if (path.endsWith('/models')) return Response.json(models);
      throw new Error(`意外请求 ${url}`);
    });
    const onChange = vi.fn();
    const setup = (key: string) => (
      <EngineSetup key={key} engines={[engine]} value={{ type: 'test-echo', account: matching }} onChange={onChange} />
    );
    await render(setup('disabled'));
    expect(http.mock.calls.some(([url]) => url === '/api/engines/test-echo/accounts?machine=east')).toBe(true);
    expect(http.mock.calls.some(([url]) => url.includes('/models'))).toBe(false);
    expect(control('模型')).toBeNull();
    expect(control('执行账号').textContent).toContain('本机本类 · 已停用');

    response.current = accounts('ready');
    await render(setup('ready'));
    expect(http.mock.calls.at(-1)?.[0]).toBe('/api/engines/test-echo/models?machine=east&accountId=a');
    expect(control('模型')).toBeTruthy();
  });

  it('切换账号中止上一次模型请求，迟到的返回不能覆盖新选择', async () => {
    await render(<Setup />);
    let release!: (r: Response) => void;
    http.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    await pickSelect(control('执行账号'), accountKey(account));
    const signal = http.mock.calls.at(-1)![1].signal!;
    expect(control('模型')).toBeNull();
    await pickSelect(control('执行账号'), accountKey({ ...account, accountId: 'b' }));
    await act(async () => release(Response.json([{ ...models[0], label: '迟到的旧模型' }])));
    expect(signal.aborted).toBe(true);
    expect(control('模型').textContent).toBe('模型一');
  });
});

describe('能力、配置与出口', () => {
  it('所有未声明的可选能力、未知 ID 均无入口，停用只显示原因，按会话而非目录声明', async () => {
    for (const id of OPTIONAL_CAPS) expect(canUse([], id)).toBe(false);
    const caps = [{ id: 'future', version: 2 }, { id: 'effort', version: 1, disabledReason: '请升级' }];
    await render(<EngineCapabilities capabilities={caps} />);
    expect(host.textContent).toBe('思考强度暂不可用，请升级');
    await render(<EngineSessionControls engines={[engine]} view={{ ...view, capabilities: [] }} />);
    expect(control('思考强度')).toBeNull();
    expect(control('刷新模型')).toBeNull();
    expect(http).not.toHaveBeenCalled();
    await render(<EngineSessionControls engines={[engine]} view={{ ...view, capabilities: [...caps, { id: 'models', version: 1 }] }} />);
    expect(control('模型')).toBeTruthy();
    expect(control('思考强度')).toBeNull();
    expect(host.textContent).not.toContain('图片');
    expect(host.textContent).toContain('请升级');
  });

  it('会话配置走 PATCH，恢复默认与换模型清除强度传 null，按字段展示实际值、生效时机和失败原因', async () => {
    await render(<EngineSessionControls engines={[engine]} view={view} />);
    http.mockResolvedValueOnce(Response.json({ revision: 2, fields: { effort: { actual: '短', effective: 'next-turn' } } }));
    await pickSelect(control('思考强度'), 'default');
    expect(http.mock.calls.at(-1)).toEqual(['/api/engine/sessions/s?machine=east',
      expect.objectContaining({ method: 'PATCH', body: '{"effort":null}' })]);
    expect(host.textContent).toContain('实际采用 短 · 下一轮生效');
    http.mockResolvedValueOnce(Response.json({ revision: 2, fields: { model: { error: { message: '模型已下线' } } } }));
    await pickSelect(control('模型'), 'y');
    expect(http.mock.calls.at(-1)?.[1].body).toBe('{"model":"y","effort":null}');
    expect(host.querySelector('[role=alert]')?.textContent).toBe('模型已下线');
    expect(selectValue(control('模型'))).toBe('x');
    await act(async () => control('刷新模型').click());
    expect(http.mock.calls.at(-1)?.[0]).toContain('fresh=true');
  });

  it('会话头部切模型保留新模型支持的强度，不支持时在同一次 PATCH 清除', async () => {
    await render(<EngineSessionControls engines={[engine]} view={view} />);
    http.mockResolvedValueOnce(Response.json({
      revision: 3,
      fields: {
        model: { effective: 'next-turn', actual: 'z' },
        effort: { effective: 'next-turn', actual: '短' },
      },
    }));
    await pickSelect(control('模型'), 'z');
    expect(http.mock.calls.at(-1)).toEqual(['/api/engine/sessions/s?machine=east',
      expect.objectContaining({ method: 'PATCH', body: '{"model":"z","effort":"短"}' })]);
    expect(host.textContent).toContain('实际采用 z · 下一轮生效');
    http.mockResolvedValueOnce(Response.json({
      revision: 4,
      fields: {
        model: { effective: 'next-turn', actual: 'y' },
        effort: { effective: 'next-turn', actual: '' },
      },
    }));
    await pickSelect(control('模型'), 'y');
    expect(http.mock.calls.at(-1)?.[1].body).toBe('{"model":"y","effort":null}');
    expect(host.textContent).toContain('实际采用 y · 下一轮生效');
  });

  it('首次使用 HTTP 视图，随后跟随镜像更新，不随事件重拉模型', async () => {
    const mirror = createEngineMirror('s');
    let send!: (event: EngineEvent) => void;
    const stop = mirror.connect((_id, _after, callback) => { send = callback; return () => {}; });
    function Live() {
      const session = useEngineSession('s', 'east');
      const state = useSyncExternalStore(mirror.subscribe, mirror.getSnapshot);
      return session.data &&
        <EngineSessionControls engines={[engine]} view={session.data} state={mirror.getCursor() && state} />;
    }
    await render(<Live />);
    expect(host.textContent).toContain('代理 · 工作区 · 待启动');
    const base = { sessionId: 's', v: 1, epoch: 'a', ts: 1 } as const;
    act(() => send({ ...base, seq: 10, kind: 'snapshot', data: {
      state: createEngineSessionState({ settings: { model: 'y' }, egress: view.info.egress }), turnMessages: [],
    } }));
    act(() => send({ ...base, seq: 11, kind: 'egress', data: { mode: 'proxy', state: 'blocked', reason: '没有节点' } }));
    expect(host.textContent).toContain('代理 · 已阻断');
    expect(host.textContent).toContain('没有节点');
    expect(host.textContent).not.toContain('直连');
    expect(selectValue(control('模型'))).toBe('y');
    expect(control('思考强度')).toBeNull();
    expect(http).toHaveBeenCalledTimes(2);
    stop();
  });

  it.each<[EgressInfo['state'], string]>([
    ['idle', '待启动'], ['applying', '应用中'], ['ok', '正常'], ['blocked', '已阻断'], ['fault', '故障'],
  ])('出口 %s 只读', async (state, label) => {
    await render(<EgressStatus egress={{ mode: 'direct', state }} />);
    expect(host.textContent).toContain('直连 · ' + label);
    expect(host.querySelector('button')).toBeNull();
  });
});
