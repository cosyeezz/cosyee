// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StrictMode, act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  DEFAULT_AUXILIARY_MODELS_CONFIG,
  DEFAULT_SUBAGENTS,
  copyAuxiliaryModelsConfig,
  type AccountRow,
  type AuxiliaryModelsConfig,
  type AuxiliaryModelsState,
  type DelegateModelList,
  type SubagentAccountOption,
  type TranslateState,
} from '@cosyee/shared';
import { useDelegateModels } from '../../app/MainApp';
import { accountStore } from '../../core/accounts';
import { api } from '../../core/api';
import { auxiliaryApi } from '../../core/translateApi';
import { useRouteModelSources } from './useRouteModelSources';
import { ModelRoutePicker } from './ModelRoutePicker';
import { TRANSLATE_STATE_EVENT, TranslateSection } from './TranslateSection';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement;

const agyList: DelegateModelList = {
  models: [
    { value: 'neon', displayName: 'Gemini Neon', efforts: ['low', 'high'] },
    { value: 'orch', displayName: 'Orchestrator', efforts: [] },
  ],
  current: { model: 'neon', effort: 'high' },
  at: 0,
};

const sampleAccounts: SubagentAccountOption[] = [
  { backend: 'claude', id: 'default', label: 'cosyeey', group: 'claude', delegateDefault: true },
  { backend: 'claude', id: 'api-1', label: '官方 API', group: 'api', delegateDefault: true },
  { backend: 'agy', id: 'agy-1', label: 'alex@example.com', group: 'agy', delegateDefault: true },
];

type SubSource = ComponentProps<typeof TranslateSection>['sub'];

function mkAuxState(over?: Partial<AuxiliaryModelsConfig>, status: AuxiliaryModelsState['translate']['status'] = 'off'): AuxiliaryModelsState {
  const base = copyAuxiliaryModelsConfig(DEFAULT_AUXILIARY_MODELS_CONFIG);
  return {
    config: {
      translate: { ...base.translate, ...over?.translate },
      title: { ...base.title, ...over?.title },
    },
    translate: { status },
  };
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  vi.restoreAllMocks();
});

async function mount(initial: AuxiliaryModelsState = mkAuxState(), accounts = sampleAccounts, overrides: Partial<SubSource> = {}) {
  let current = initial;
  const configSpy = vi.spyOn(auxiliaryApi, 'config').mockImplementation(async () => current);
  const saveSpy = vi.spyOn(auxiliaryApi, 'saveConfig').mockImplementation(async (next) => {
    current = {
      config: copyAuxiliaryModelsConfig(next),
      translate: { status: next.translate.route ? 'ready' : 'off' },
    };
    return current;
  });

  const sub: SubSource = {
    state: {
      config: DEFAULT_SUBAGENTS,
      accounts,
      routeFallbacks: {},
    },
    claudeModels: {
      default: {
        list: [{ value: 'claude-haiku-4-5', displayName: 'Haiku 4.5', description: 'fast' }],
        map: null,
      },
      'api-1': {
        list: [{ value: 'claude-sonnet-4-5', displayName: 'Sonnet 4.5', description: 'balanced' }],
        map: null,
      },
    },
    delegateModels: { 'agy:agy-1': { list: agyList, error: null, loading: false } },
    onLoadClaudeModels: vi.fn(),
    onLoadDelegateModels: vi.fn(),
    ...overrides,
  };

  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<TranslateSection sub={sub} />);
  });
  const foldBtn = host.querySelector<HTMLButtonElement>('.cz-ctx__section--translate .cz-ctx__fold')!;
  if (foldBtn.getAttribute('aria-expanded') !== 'true') {
    await act(async () => { foldBtn.click(); });
  }
  return { configSpy, saveSpy, sub, foldBtn };
}

const openPick = async (name: string) => {
  const btn = document.querySelector<HTMLElement>(`[aria-label^="${name}："]`);
  expect(btn).not.toBeNull();
  await act(async () => { btn!.click(); });
};

const pickMenuItem = async (text: string) => {
  const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], .cz-menu__item')];
  const hit = items.find((el) => el.textContent?.includes(text));
  expect(hit).toBeDefined();
  await act(async () => { hit!.click(); });
};

describe('TranslateSection（辅助模型统一配置）', () => {
  it('展示辅助模型入口及翻译、标题生成两项能力，初始均为未开启', async () => {
    await mount();
    expect(host.textContent).toContain('辅助模型');
    expect(host.textContent).toContain('翻译');
    expect(host.textContent).toContain('标题生成');
    expect(document.querySelector('[aria-label="翻译账号类型：未开启"]')).not.toBeNull();
    expect(document.querySelector('[aria-label="标题生成账号类型：未开启"]')).not.toBeNull();
  });

  it('使用 ModelRoutePicker 为翻译和标题生成配置主候选与备选链，并保留翻译语言与热进程参数', async () => {
    const { saveSpy, sub } = await mount();

    // 1. 开启翻译并选 Claude 订阅，添加备选账号类型（按顺序加入 api）
    await openPick('翻译账号类型');
    await pickMenuItem('Claude 订阅');
    expect(saveSpy).toHaveBeenLastCalledWith(expect.objectContaining({
      translate: expect.objectContaining({
        route: { backend: 'claude', group: 'claude', model: null, effort: null },
        warm: true,
        target: 'zh',
        alt: 'en',
      }),
      title: { route: null },
    }));

    const addBtns = [...host.querySelectorAll<HTMLButtonElement>('.cz-sub__chain-add')];
    expect(addBtns).toHaveLength(1);
    await act(async () => { addBtns[0]!.click(); });
    expect(saveSpy).toHaveBeenLastCalledWith(expect.objectContaining({
      translate: expect.objectContaining({
        route: {
          backend: 'claude',
          group: 'claude',
          model: null,
          effort: null,
          fallbacks: [{ group: 'api', model: null, effort: null }],
        },
      }),
    }));

    // 2. 修改翻译目标语言为 English 时，自动把 alt 从 en 互换为 zh
    await openPick('翻译目标语言');
    await pickMenuItem('English');
    expect(saveSpy).toHaveBeenLastCalledWith(expect.objectContaining({
      translate: expect.objectContaining({
        target: 'en',
        alt: 'zh',
      }),
    }));

    // 3. 开启标题生成并选 Antigravity，添加备选链，再切回「未开启」关闭标题生成
    await openPick('标题生成账号类型');
    await pickMenuItem('Antigravity');
    expect(saveSpy).toHaveBeenLastCalledWith(expect.objectContaining({
      title: {
        route: { backend: 'agy', group: 'agy', model: null, effort: null },
      },
    }));

    // 折叠摘要应同时展示已启用的两项能力
    const foldBtn = host.querySelector<HTMLElement>('.cz-ctx__section--translate .cz-ctx__fold')!;
    expect(foldBtn.textContent).toContain('翻译 · 标题生成');

    // 从主候选菜单切回「未开启」
    await openPick('标题生成账号类型');
    await pickMenuItem('未开启');
    expect(saveSpy).toHaveBeenLastCalledWith(expect.objectContaining({
      title: { route: null },
    }));
    expect(sub.onLoadClaudeModels).not.toHaveBeenCalled();
    expect(sub.onLoadDelegateModels).not.toHaveBeenCalled();
  });

  it('双选择器和备选：展开小节、改名、停用、换默认不预取；只在目标模型或强度菜单请求', async () => {
    const route = { backend: 'agy', group: 'agy', model: 'neon', effort: 'high' } as const;
    const fallback = { group: 'api', model: 'custom', effort: 'low' } as const;
    const initial = mkAuxState({
      translate: { route: { ...route, fallbacks: [fallback] }, target: 'zh', alt: 'en', warm: true },
      title: { route },
    });
    const { sub, saveSpy, foldBtn } = await mount(initial, sampleAccounts, { claudeModels: {}, delegateModels: {} });
    expect(host.querySelector('[aria-label="翻译模型：neon"]')).not.toBeNull();
    expect(host.querySelector('[aria-label="标题生成思考等级：高"]')).not.toBeNull();
    const newAccount: SubagentAccountOption = { backend: 'agy', group: 'agy', id: 'new', label: '新默认' };
    const render = async (accounts: SubagentAccountOption[], agy: string) => {
      const state = { ...sub.state, accounts, defaultAccounts: { agy } };
      await act(async () => root!.render(<TranslateSection sub={{ ...sub, state }} />));
    };
    const renamed = [...sampleAccounts.map(a => ({ ...a, label: '改名' })), newAccount];
    const trigger = host.querySelector<HTMLButtonElement>('[aria-label="翻译模型：neon"]')!;
    trigger.focus();
    await render(renamed, 'agy-1');
    await render(renamed, 'new');
    expect(document.activeElement).toBe(trigger);
    await render(renamed.filter(a => a.id !== 'agy-1'), 'new');
    await act(async () => foldBtn.click());
    await act(async () => foldBtn.click());
    const backup = host.querySelectorAll<HTMLButtonElement>('.ui-sortable__summary')[1]!;
    await act(async () => backup.click());
    expect(host.querySelector('[aria-label="翻译 备选 1 模型：custom"]')).not.toBeNull();
    expect(sub.onLoadClaudeModels).not.toHaveBeenCalled();
    expect(sub.onLoadDelegateModels).not.toHaveBeenCalled();
    await openPick('翻译思考等级');
    const effort = host.querySelector('[aria-label="翻译思考等级：高"]')!;
    await render(renamed, 'new');
    expect(effort.isConnected).toBe(true);
    expect(effort.getAttribute('aria-expanded')).toBe('true');
    await openPick('翻译思考等级');
    expect(sub.onLoadDelegateModels).toHaveBeenCalledTimes(1);
    expect(sub.onLoadDelegateModels).toHaveBeenCalledWith('agy', 'new', false);
    await openPick('翻译 备选 1 模型');
    expect(sub.onLoadClaudeModels).toHaveBeenCalledTimes(1);
    expect(sub.onLoadClaudeModels).toHaveBeenCalledWith('api-1', false);
    await pickMenuItem('刷新模型列表');
    expect(sub.onLoadClaudeModels).toHaveBeenCalledTimes(2);
    expect(sub.onLoadClaudeModels).toHaveBeenLastCalledWith('api-1', true);
    expect(saveSpy).not.toHaveBeenCalled();
    await pickMenuItem('Opus 5.5');
    expect(saveSpy).toHaveBeenLastCalledWith(expect.objectContaining({
      translate: expect.objectContaining({ route: { ...route, fallbacks: [{ ...fallback, model: 'opus' }] } }), title: { route },
    }));
  });

  it('MainApp 委派缓存：双选择器同键合并、刷新失败保留、换源和换用户隔离迟到结果', async () => {
    const route = { backend: 'agy', group: 'agy', model: 'neon', effort: 'high' } as const;
    const initial = mkAuxState({ translate: { route, target: 'zh', alt: 'en', warm: false }, title: { route } });
    vi.spyOn(auxiliaryApi, 'config').mockResolvedValue(initial);
    const save = vi.spyOn(auxiliaryApi, 'saveConfig').mockResolvedValue(initial);
    const auth = { current: false };
    const row = {
      id: 'agy-1', label: 'A', active: true, plan: null, disabled: false, isDefault: false, delegateDefault: true,
      place: 'host' as const, unifiedQuota: { family: 'agy' as const, windows: Array.of<never>(), sampledAt: null, unavailableReason: 'no_data' as const },
      showInQuota: true, maxRuns: 12, displayGroupId: null,
      login: { status: 'loggedIn', lastLoginAt: 1, checkedAt: null, expiresAt: null },
      quota: { status: 'unavailable', value: null, fetchedAt: null, checkedAt: null },
    } as const;
    const agy: AccountRow = { ...row, family: 'agy', email: null };
    const codex: AccountRow = { ...row, family: 'codex' };
    let resolve!: (value: DelegateModelList) => void;
    const load = vi.spyOn(api, 'delegateModels').mockResolvedValue(agyList)
      .mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    const claude = vi.spyOn(api, 'cliModels').mockResolvedValue({ models: [], at: 1 });
    let current!: ReturnType<typeof useDelegateModels>;
    function Harness({ identity, rows }: { identity?: string; rows: AccountRow[] }) {
      current = useDelegateModels(identity, rows, auth);
      return <TranslateSection sub={{
        state: { config: DEFAULT_SUBAGENTS, accounts: sampleAccounts, routeFallbacks: {} },
        delegateModels: current.delegateModels, onLoadDelegateModels: current.loadDelegateModels,
      }} />;
    }
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    const render = async (identity?: string, rows: AccountRow[] = [agy, codex]) => {
      await act(async () => root!.render(<StrictMode><Harness identity={identity} rows={rows} /></StrictMode>));
    };
    await render();
    act(() => current.loadDelegateModels('agy', 'agy-1', false));
    await render('user-1');
    await act(async () => host.querySelector<HTMLButtonElement>('.cz-ctx__fold')!.click());
    expect(load).not.toHaveBeenCalled();
    await openPick('翻译模型');
    act(() => current.loadDelegateModels('agy', 'agy-1', false));
    await openPick('翻译模型');
    await openPick('标题生成思考等级');
    expect(load.mock.calls).toEqual([[{ backend: 'agy', account: 'agy-1', refresh: false }]]);
    await act(async () => resolve(agyList));
    await openPick('标题生成思考等级');
    expect(host.querySelector('[aria-label="翻译模型：Gemini Neon"]')).not.toBeNull();
    await render('user-1', [{ ...agy, label: '改名', delegateDefault: false, quota: { ...agy.quota, checkedAt: 2 } }, codex]);
    await openPick('标题生成模型');
    act(() => current.loadDelegateModels('agy', 'agy-1', false));
    expect(load).toHaveBeenCalledTimes(1);
    load.mockRejectedValueOnce(new Error('模拟失败'));
    await pickMenuItem('刷新模型列表');
    expect(load).toHaveBeenCalledTimes(2);
    expect(load).toHaveBeenLastCalledWith({ backend: 'agy', account: 'agy-1', refresh: true });
    expect(current.delegateModels['agy:agy-1']?.list).toBe(agyList);
    expect(document.querySelector('.cz-menu')?.textContent).toContain('模拟失败');
    await pickMenuItem('Orchestrator');
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ title: { route: { ...route, model: 'orch', effort: null } } }));
    load.mockResolvedValueOnce({ ...agyList, models: [] });
    await act(async () => current.loadDelegateModels('codex', 'agy-1', false));
    act(() => current.loadDelegateModels('codex', 'agy-1', false));
    expect(current.delegateModels['codex:agy-1']?.list?.models).toEqual([]);
    expect(current.delegateModels['agy:agy-1']?.list).toBe(agyList);
    load.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    act(() => { current.loadDelegateModels('agy', 'agy-1', true); current.loadDelegateModels('agy', 'agy-1', true); });
    await render('user-1', [{ ...agy, login: { ...agy.login, lastLoginAt: 2 } }, codex]);
    expect(current.delegateModels['agy:agy-1']).toBeUndefined();
    await act(async () => current.loadDelegateModels('agy', 'agy-1', false));
    await act(async () => resolve({ ...agyList, models: [] }));
    expect(current.delegateModels['agy:agy-1']?.list).toBe(agyList);
    expect(load).toHaveBeenCalledTimes(5);
    load.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    const old = current;
    act(() => current.loadDelegateModels('codex', 'agy-1', true));
    await render('user-2');
    expect(current.delegateModels).toEqual({});
    await act(async () => resolve(agyList));
    act(() => old.loadDelegateModels('agy', 'agy-1', true));
    auth.current = true;
    act(() => current.loadDelegateModels('agy', 'agy-1', true));
    expect(current.delegateModels).toEqual({});
    expect(load).toHaveBeenCalledTimes(6);
    auth.current = false;
    load.mockRejectedValueOnce(new Error('模拟冷读失败'));
    await act(async () => current.loadDelegateModels('agy', 'agy-1', false));
    expect(current.delegateModels['agy:agy-1']?.error).toBe('模拟冷读失败');
    load.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    act(() => current.loadDelegateModels('agy', 'agy-1', false));
    await act(async () => current.loadDelegateModels('agy', 'agy-1', true));
    await act(async () => resolve({ ...agyList, models: [] }));
    expect(current.delegateModels['agy:agy-1']?.list).toBe(agyList);
    await render('user-2', [{ ...agy, disabled: true }]);
    act(() => current.loadDelegateModels('agy', 'agy-1', true));
    await render('user-2');
    expect(current.delegateModels).toEqual({});
    expect(load).toHaveBeenCalledTimes(9);
    expect(claude).not.toHaveBeenCalled();
  });

  it('独立单路线：挂载和切换不读，展开同键合并，刷新失败保留，卸载后旧回调失效', async () => {
    const snapshot = vi.spyOn(api, 'accountSnapshot').mockRejectedValue(new Error('不应额外取账号'));
    vi.spyOn(api, 'subagents').mockResolvedValue({ config: DEFAULT_SUBAGENTS, accounts: sampleAccounts, routeFallbacks: {} });
    const load = vi.spyOn(api, 'delegateModels').mockResolvedValue(agyList);
    const cli = vi.spyOn(api, 'cliModels').mockResolvedValue({ models: [{ value: 'custom', displayName: 'Custom' }], at: 1 });
    let current!: ReturnType<typeof useRouteModelSources>;
    function Harness({ useClaude }: { useClaude: boolean }) {
      current = useRouteModelSources();
      return <ModelRoutePicker prefix="测试" disabled={false} {...current} onChange={vi.fn()} route={useClaude
        ? { backend: 'claude', group: 'api', model: 'custom', effort: 'high' }
        : { backend: 'agy', group: 'agy', model: 'neon', effort: 'low' }} />;
    }
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => root!.render(<Harness useClaude={false} />));
    await act(async () => root!.render(<Harness useClaude />));
    expect(load).not.toHaveBeenCalled();
    expect(cli).not.toHaveBeenCalled();
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[aria-label^="测试模型："]')!.click();
      current.onLoadClaude('api-1', false);
    });
    expect(cli).toHaveBeenCalledTimes(1);
    expect(current.claudeModels['api-1']?.list?.[0]?.value).toBe('custom');
    cli.mockRejectedValueOnce(new Error('模拟失败'));
    await pickMenuItem('刷新模型列表');
    expect(cli).toHaveBeenCalledTimes(2);
    expect(current.claudeModels['api-1']?.list?.[0]?.value).toBe('custom');
    await openPick('测试模型');
    await act(async () => root!.render(<Harness useClaude={false} />));
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[aria-label^="测试思考等级："]')!.click();
      current.onLoadDelegate('agy', 'agy-1', false);
    });
    expect(load).toHaveBeenCalledTimes(1);
    expect(current.delegateModels['agy:agy-1']?.list).toBe(agyList);
    act(() => root!.unmount());
    root = null;
    current.onLoadClaude('api-1', true);
    current.onLoadDelegate('agy', 'agy-1', true);
    expect(load).toHaveBeenCalledTimes(1);
    expect(cli).toHaveBeenCalledTimes(2);
    expect(snapshot).not.toHaveBeenCalled();
  });

  it('独立选择器只观察已有快照，改名复用、换源拒绝旧响应、清空授权后不退回旧选项', async () => {
    const row: AccountRow = {
      family: 'agy', id: 'agy-1', email: null, label: 'A', active: true, plan: null, disabled: false,
      place: 'host', unifiedQuota: { family: 'agy', windows: [], sampledAt: null, unavailableReason: 'no_data' },
      isDefault: false, delegateDefault: true, showInQuota: true, maxRuns: 12, displayGroupId: null,
      login: { status: 'loggedIn', lastLoginAt: 1, checkedAt: null, expiresAt: null },
      quota: { status: 'unavailable', value: null, fetchedAt: null, checkedAt: null },
    };
    const family = { installed: true, duplicates: 0, login: null };
    const snapshot = vi.spyOn(api, 'accountSnapshot').mockResolvedValue({
      revision: 1, rows: [row], removed: [], apiGroups: {}, displayGroups: [], delegateDefaults: {},
      families: { claude: family, agy: family, codex: family, dsh: family, pi: family,
        codebuddy: { ...family, localImport: { available: false, nickname: null, added: false } } },
    });
    vi.spyOn(api, 'subagents').mockResolvedValue({ config: DEFAULT_SUBAGENTS, accounts: sampleAccounts, routeFallbacks: {} });
    const load = vi.spyOn(api, 'delegateModels').mockResolvedValue(agyList);
    let current!: ReturnType<typeof useRouteModelSources>;
    function Harness() { current = useRouteModelSources(); return null; }
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    try {
      await accountStore.ensure();
      await act(async () => root!.render(<StrictMode><Harness /></StrictMode>));
      expect(load).not.toHaveBeenCalled();
      await act(async () => current.onLoadDelegate('agy', 'agy-1', false));
      act(() => accountStore.apply({ baseRevision: 1, revision: 2, upserts: [{ ...row, label: '新名字' }], removals: [] }));
      expect(current.delegateModels['agy:agy-1']?.list).toBe(agyList);
      let resolve!: (value: DelegateModelList) => void;
      load.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
      act(() => current.onLoadDelegate('agy', 'agy-1', true));
      act(() => accountStore.apply({ baseRevision: 2, revision: 3, upserts: [{ ...row, login: { ...row.login, lastLoginAt: 2 } }], removals: [] }));
      await act(async () => resolve(agyList));
      expect(current.delegateModels).toEqual({});
      await act(async () => current.onLoadDelegate('agy', 'agy-1', false));
      act(() => accountStore.clear());
      act(() => current.onLoadDelegate('agy', 'agy-1', true));
      expect(current.delegateModels).toEqual({});
      expect(load).toHaveBeenCalledTimes(3);
      expect(snapshot).toHaveBeenCalledTimes(1);
    } finally {
      act(() => accountStore.clear());
    }
  });

  it('收到 translate.state 事件时更新翻译运行状态而不丢失标题生成配置', async () => {
    const initial = mkAuxState({
      translate: {
        route: { backend: 'claude', group: 'claude', model: 'claude-haiku-4-5', effort: null },
        warm: true,
        target: 'zh',
        alt: 'en',
      },
      title: {
        route: { backend: 'agy', group: 'agy', model: 'neon', effort: 'low' },
      },
    }, 'starting');
    await mount(initial);
    expect(host.textContent).toContain('正在预热…');
    expect(host.textContent).toContain('按需调用');

    const detail: TranslateState = {
      config: initial.config.translate,
      status: 'ready',
      modelLabel: 'Haiku 4.5',
    };
    await act(async () => {
      window.dispatchEvent(new CustomEvent(TRANSLATE_STATE_EVENT, { detail }));
    });

    expect(host.textContent).toContain('热进程就绪');
    // 标题生成路线仍保持启用
    expect(document.querySelector('[aria-label="标题生成账号类型：Antigravity"]')).not.toBeNull();
  });
});
