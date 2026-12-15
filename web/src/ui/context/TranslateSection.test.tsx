// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  DEFAULT_AUXILIARY_MODELS_CONFIG,
  DEFAULT_SUBAGENTS,
  copyAuxiliaryModelsConfig,
  type AuxiliaryModelsConfig,
  type AuxiliaryModelsState,
  type DelegateModelList,
  type SubagentAccountOption,
  type TranslateState,
} from '@cosyee/shared';
import { auxiliaryApi } from '../../core/translateApi';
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

async function mount(initial: AuxiliaryModelsState = mkAuxState(), accounts = sampleAccounts) {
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
      effective: 'delegate',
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
  return { configSpy, saveSpy, sub };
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
    const { saveSpy } = await mount();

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
