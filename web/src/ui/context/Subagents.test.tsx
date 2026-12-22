// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  DEFAULT_SUBAGENTS,
  type DelegateModelList,
  type SubagentAccountOption,
  type SubagentConfig,
  type SubagentRoute,
  type SubagentState,
  type SubagentTypeInfo,
} from '@cosyee/shared';
import { api } from '../../core/api';
import { mockContextUsage } from '../../mock/shell';
import { ContextPanel } from './ContextPanel';
import { resolveAgentTypes, type Subagents } from './Subagents';
import { buildGroupMenuItems, formatDshUnavailableReason } from './routeControls';
import type { MenuEntry } from '../menus/Menu';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement;
beforeEach(() => {
  vi.spyOn(api, 'subagentAgentPrompt').mockResolvedValue({ name: 'Explore', source: 'builtin', prompt: '' });
});
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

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
  { backend: 'claude', id: 'kiro-1', label: 'Kiro 代理', group: 'kiro', delegateDefault: true },
  { backend: 'agy', id: 'agy-1', label: 'alex@example.com', group: 'agy', delegateDefault: true },
];

const sampleTypes: SubagentTypeInfo[] = [
  { name: 'Explore', description: 'Fast search agent', source: 'builtin', readOnly: true, model: 'haiku' },
  { name: 'Plan', description: 'Architect agent', source: 'builtin', readOnly: true },
  { name: 'code-reviewer', description: '审查 PR 变更', source: 'projectSettings', model: 'opus', effort: 'high' },
  { name: 'sec-scan', description: '安全扫描插件', source: 'plugin' },
];

const withCfg = (patch: Partial<SubagentConfig>): SubagentConfig => ({ ...DEFAULT_SUBAGENTS, ...patch });

const mkState = (over: Partial<SubagentState> = {}): SubagentState => {
  const config = over.config ?? DEFAULT_SUBAGENTS;
  return {
    config,
    accounts: over.accounts ?? sampleAccounts,
    routeFallbacks: over.routeFallbacks ?? {},
    ...over,
  };
};

type Props = ComponentProps<typeof Subagents>;
const fold = () => host.querySelector<HTMLElement>('.cz-ctx__agents .cz-ctx__fold')!;
function mount(p: Partial<Props> = {}, expand = true) {
  const props: Props = {
    state: mkState(),
    onChange: vi.fn(),
    delegateModels: { 'agy:agy-1': { list: agyList, error: null, loading: false } },
    onLoadDelegateModels: vi.fn(),
    onLoadClaudeModels: vi.fn(),
    ...p,
  };
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(
    <ContextPanel usage={mockContextUsage} loading={false} onRefresh={() => undefined} onCompact={() => undefined} subagents={props} />,
  ));
  if (expand) act(() => fold().click());
  return props;
}

const open = (name: string) => act(() => document.querySelector<HTMLElement>(`[aria-label^="${name}："]`)!.click());
const expandCard = (index = 0, scope: ParentNode = host) => {
  const btn = scope.querySelectorAll<HTMLButtonElement>('.ui-sortable__summary')[index]!;
  if (btn.getAttribute('aria-expanded') !== 'true') act(() => btn.click());
};
const rows = () => [...document.querySelectorAll<HTMLElement>('.cz-menu__row')];
const menuTexts = () => [...document.querySelectorAll<HTMLElement>('.cz-menu__text')].map((el) => el.textContent);
const labels = () => rows().map((r) => r.querySelector('.cz-menu__label')!.textContent);
const pick = (label: string) => act(() => rows().find((r) => r.querySelector('.cz-menu__label')!.textContent === label)!.click());
const chip = (name: string) => host.querySelector<HTMLButtonElement>(`.cz-sub__chip[data-agent="${name}"]`)!;
const chipNames = (selector = '.cz-sub__chips:not(.is-hidden) .cz-sub__chip-name') =>
  [...host.querySelectorAll(selector)].map((el) => el.textContent);
const dialog = () => document.querySelector<HTMLElement>('section.cz-subd[role="dialog"]');
const openAgent = async (name: string) => {
  await act(async () => {
    chip(name).click();
    await Promise.resolve();
  });
};

describe('子代理 · 折叠入口', () => {
  it('在「全局设置」托盘内、MCP 下方，默认折叠；只保留图标、标题和展开箭头，无模式切换', () => {
    mount({}, false);
    // 「全局设置」组：组标签 → 托盘 → 子代理 → 辅助模型 → 语音 → 自我优化；上一组「本会话」以 MCP 结尾
    const group = host.querySelector('.cz-ctx__body')!.lastElementChild!;
    expect(group.getAttribute('aria-label')).toBe('全局设置');
    expect(group.classList.contains('cz-ctx__fgroup--global')).toBe(true);
    const kids = [...group.children];
    expect(kids[0].textContent).toBe('全局设置');
    expect(kids[0].getAttribute('title')).toBe('对所有会话生效；派发子代理时点名的模型优先');
    const prefs = kids[1]!;
    expect(prefs.classList.contains('cz-ctx__prefs')).toBe(true);
    expect([...prefs.children].map((k) => k.querySelector('.cz-ctx__fold-title')?.textContent)).toEqual(['子代理', '辅助模型', '语音', '自我优化']);
    expect(group.previousElementSibling!.lastElementChild!.textContent).toContain('MCP');
    expect(fold().getAttribute('aria-expanded')).toBe('false');
    expect(fold().textContent).toBe('子代理');
    expect(fold().querySelector('.cz-ctx__fold-extra')).toBeNull();
    expect(host.querySelector('[role="radiogroup"][aria-label="子代理模式"]')).toBeNull();
    expect(host.querySelector('.ui-seg.cz-sub__mode')).toBeNull();
    expect(fold().querySelector('.cz-ctx__chev')).not.toBeNull();

    act(() => fold().click());
    expect(fold().getAttribute('aria-expanded')).toBe('true');
    expect(host.querySelector('.cz-sub__banner')).toBeNull();
    expect(host.textContent).toContain('默认路线');
    expect(host.querySelector('[aria-label^="默认路线账号类型："]')).not.toBeNull();
  });

  it('默认路线为 null 时，展开面板并选择账号类型即可提交默认路线', () => {
    const p = mount();
    open('默认路线账号类型');
    pick('Claude 订阅');
    expect(p.onChange).toHaveBeenLastCalledWith({
      ...DEFAULT_SUBAGENTS,
      delegate: {
        ...DEFAULT_SUBAGENTS.delegate,
        default: { backend: 'claude', group: 'claude', model: null, effort: null },
      },
    });
  });

  it('没有可用委派账号且未选路线时说明原因，不回退原生、不显示模式切换', () => {
    const p = mount({
      state: mkState({
        accounts: [],
      }),
    });
    expect(host.textContent).toContain('当前没有可用的子代理账号');
    expect(host.textContent).toContain('无法派发子代理');
    expect(host.textContent).not.toContain('原生模式');
    expect(host.querySelector('.cz-sub__banner')).toBeNull();
    expect(p.onChange).not.toHaveBeenCalled();
  });

  it('默认路线不可用时显示原因与警示，但不出现「原生」回退入口或文案', () => {
    const p = mount({
      state: mkState({
        config: withCfg({
          delegate: { default: { backend: 'agy', group: 'agy', model: 'neon', effort: 'high' } },
        }),
        routeStatus: { default: { ok: false, reason: 'Antigravity 账号未登录' } },
      }),
    }, false);
    expect(fold().textContent).toBe('子代理');
    act(() => fold().click());
    expect(host.querySelector('.cz-sub__banner')?.textContent).toContain('Antigravity 账号未登录');
    expect(host.textContent).not.toContain('已退回原生');
    expect(host.querySelector('[role="radiogroup"][aria-label="子代理模式"]')).toBeNull();
    expect(p.onChange).not.toHaveBeenCalled();
  });

  it('老服务端没有 routeStatus 时，默认路线的账号类型没有可用账号也给出原因', () => {
    mount({
      state: mkState({
        config: withCfg({
          delegate: { default: { backend: 'agy', group: 'agy', model: null, effort: null } },
        }),
        accounts: [],
      }),
    });
    const banner = host.querySelector('.cz-sub__banner[role="alert"]')!;
    expect(banner.textContent).toContain('默认路线不可用');
    expect(banner.textContent).toContain('默认路线没有可用的账号');
    expect(host.querySelector('.cz-sub__route-head .cz-sub__tag.is-down')?.getAttribute('title')).toBe('默认路线没有可用的账号');
  });
});

describe('子代理 · 委派默认路线与账号类型选择', () => {
  const delegateCfg = (over?: Partial<SubagentConfig['delegate']>): SubagentConfig => ({
    ...DEFAULT_SUBAGENTS,
    delegate: {
      default: { backend: 'claude', group: 'claude', model: 'opus', effort: 'high' },
      ...over,
    },
  });

  it('账号类型菜单展示全部类型（带账号数与默认账号名，无账号类型置灰提示）；换到不同后端类型时 model / effort 置为 null；显示故障自动切换提示', () => {
    const p = mount({
      state: mkState({
        config: delegateCfg(),
        accounts: [
          { backend: 'claude', id: 'default', label: 'cosyeey', group: 'claude' },
          { backend: 'claude', id: 'c2', label: '备用号', group: 'claude', delegateDefault: true },
          { backend: 'claude', id: 'api-1', label: '官方 API', group: 'api' },
          { backend: 'agy', id: 'agy-1', label: 'alex@example.com', group: 'agy' },
        ],
        defaultAccounts: { claude: 'c2', api: 'api-1', agy: 'agy-1' },
      }),
    });
    expect(host.textContent).not.toContain('账号失败或同时运行已满时换同类型的其它账号');
    expect(host.querySelector('.cz-sub__tools')).toBeNull();

    expandCard(0);
    open('默认路线账号类型');
    expect(labels()).toEqual(['Claude 订阅', 'API', 'Kiro', 'Antigravity', 'Codex', 'CodeBuddy', 'DeepSeek', 'Pi', 'Kiro CLI']);
    const claudeRow = rows().find((r) => r.querySelector('.cz-menu__label')!.textContent === 'Claude 订阅')!;
    expect(claudeRow.textContent).toContain('2 个账号 · 默认 备用号');
    expect(claudeRow.getAttribute('aria-disabled')).toBeNull();
    const kiroRow = rows().find((r) => r.querySelector('.cz-menu__label')!.textContent === 'Kiro')!;
    expect(kiroRow.textContent).toContain('暂无可用账号');
    expect(kiroRow.getAttribute('aria-disabled')).toBe('true');

    // 换到 Antigravity 类型：后端不同，model / effort 置 null，提交不含 accountId
    pick('Antigravity');
    const emitted = (p.onChange as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0] as SubagentConfig;
    expect(emitted).toEqual(
      delegateCfg({
        default: { backend: 'agy', group: 'agy', model: null, effort: null },
      }),
    );
    expect('accountId' in emitted.delegate.default!).toBe(false);
  });

  it('展开卡片和切同后端分组不取目录，未知模型与强度保留，备选不受影响', async () => {
    const main: SubagentRoute = {
      backend: 'claude', group: 'claude', model: 'custom', effort: 'high',
      fallbacks: [{ group: 'agy', model: 'neon', effort: 'low' }],
    };
    const p = mount({ state: mkState({ config: delegateCfg({ default: main }) }), claudeModels: {}, delegateModels: {} });
    await act(async () => {});
    expandCard(0);
    expandCard(1);
    open('默认路线账号类型');
    pick('API');
    expect(p.onChange).toHaveBeenLastCalledWith(delegateCfg({ default: { ...main, group: 'api' } }));
    expect(p.onLoadClaudeModels).not.toHaveBeenCalled();
    expect(p.onLoadDelegateModels).not.toHaveBeenCalled();
    open('默认路线 备选 1 思考强度');
    expect(p.onLoadDelegateModels).toHaveBeenCalledTimes(1);
    expect(p.onLoadDelegateModels).toHaveBeenCalledWith('agy', 'agy-1', false);
    expect(p.onLoadClaudeModels).not.toHaveBeenCalled();
  });

  it('Claude 委派默认行：选模型与强度（含「跟随主会话」），打开菜单按该类型默认账号拉取模型', () => {
    const p = mount({
      state: mkState({
        config: delegateCfg({ default: { backend: 'claude', group: 'api', model: null, effort: null } }),
        defaultAccounts: { api: 'api-1' },
      }),
    });
    expandCard(0);
    open('默认路线模型');
    expect(p.onLoadClaudeModels).toHaveBeenCalledWith('api-1', false);
    expect(labels()).toContain('跟随主会话');
    expect(labels()).toContain('Opus 5.5');
    pick('Opus 5.5');
    expect(p.onChange).toHaveBeenLastCalledWith(
      delegateCfg({ default: { backend: 'claude', group: 'api', model: 'opus', effort: null } }),
    );

    open('默认路线思考强度');
    expect(labels()[0]).toBe('跟随主会话');
    pick('高');
    expect(p.onChange).toHaveBeenLastCalledWith(
      delegateCfg({ default: { backend: 'claude', group: 'api', model: null, effort: 'high' } }),
    );
  });

  it('Antigravity 委派默认行：选模型；模型无 efforts 时隐藏思考强度菜单；打开未缓存菜单时按默认账号拉取并可刷新', () => {
    const p = mount({
      state: mkState({
        config: delegateCfg({ default: { backend: 'agy', group: 'agy', model: 'neon', effort: 'high' } }),
        defaultAccounts: { agy: 'agy-1' },
      }),
    });
    expandCard(0);
    expect(host.querySelector('[aria-label^="默认路线思考强度："]')).not.toBeNull();
    open('默认路线模型');
    expect(labels()).toEqual(['默认', 'Gemini Neon', 'Orchestrator', '刷新模型列表']);
    expect(rows()[0]!.textContent).toContain('跟随后端默认：Gemini Neon');
    pick('Orchestrator');
    expect(p.onChange).toHaveBeenLastCalledWith(
      delegateCfg({ default: { backend: 'agy', group: 'agy', model: 'orch', effort: null } }),
    );

    // 切到无 efforts 的 Orchestrator 后，强度下拉隐藏
    act(() => root!.render(
      <ContextPanel
        usage={mockContextUsage}
        loading={false}
        onRefresh={() => undefined}
        onCompact={() => undefined}
        subagents={{
          ...p,
          state: mkState({
            config: delegateCfg({ default: { backend: 'agy', group: 'agy', model: 'orch', effort: null } }),
            defaultAccounts: { agy: 'agy-1' },
          }),
        }}
      />,
    ));
    expect(host.querySelector('[aria-label^="默认路线思考强度："]')).toBeNull();

    // 未缓存时打开菜单才拉取，失败显示原因，点击刷新不关菜单
    act(() => root!.unmount());
    host.remove();
    const p2 = mount({
      state: mkState({
        config: delegateCfg({ default: { backend: 'agy', group: 'agy', model: 'old-model', effort: null } }),
        defaultAccounts: { agy: 'agy-1' },
      }),
      delegateModels: { 'agy:agy-1': { list: null, error: '未安装 agy', loading: false } },
    });
    expect(p2.onLoadDelegateModels).not.toHaveBeenCalled();
    expandCard(0);
    open('默认路线模型');
    expect(p2.onLoadDelegateModels).toHaveBeenLastCalledWith('agy', 'agy-1', false);
    expect(menuTexts().join(' ')).toContain('未安装 agy');
    pick('刷新模型列表');
    expect(p2.onLoadDelegateModels).toHaveBeenLastCalledWith('agy', 'agy-1', true);
    expect(rows().length).toBeGreaterThan(0);
  });
});

describe('子代理 · 路线可用性标注', () => {
  it('DeepSeek 仅因 Node 版本不可用时，路线下拉显示安全的版本原因；其它组不受影响', () => {
    const textOf = (item: MenuEntry | undefined) => (item && 'note' in item ? item.note : undefined);
    const items = buildGroupMenuItems({
      accounts: [],
      currentRoute: { backend: 'dsh', group: 'dsh', model: null, effort: null },
      unavailableGroupReasons: { dsh: '运行环境不可用：DeepSeek Harness 需要 Node.js 24.22.3 以上，本机是 22.23.2' },
      onSelect: () => undefined,
    });
    const dsh = items.find((item) => item.key === 'grp:dsh');
    expect(textOf(dsh)).toContain('DeepSeek Harness 需要 Node.js 24.22.3 以上');
    expect(textOf(dsh)).not.toContain('/');
    expect(textOf(items.find((item) => item.key === 'grp:codebuddy'))).toContain('暂无可用账号');
    // 组内有可用账号时，哪怕带着组原因也不改写该组提示
    const available = buildGroupMenuItems({
      accounts: [{ backend: 'dsh', id: 'd1', label: 'DeepSeek 主号', group: 'dsh' }],
      currentRoute: null,
      unavailableGroupReasons: { dsh: '运行环境不可用：DeepSeek Harness 需要 Node.js >=24.22.3 以上，本机是 v22.23.2' },
      onSelect: () => undefined,
    });
    expect(textOf(available.find((item) => item.key === 'grp:dsh'))).toBe('1 个账号 · 默认 DeepSeek 主号');
  });

  it('formatDshUnavailableReason 只放行受控的版本提示，不透传任意错误或本地路径', () => {
    expect(formatDshUnavailableReason('DeepSeek Harness 需要 Node.js ^24.22.3 || >=26.13.1 以上，本机是 v22.23.2'))
      .toBe('运行环境不可用：DeepSeek Harness 需要 Node.js ^24.22.3 || >=26.13.1 以上，本机是 v22.23.2');
    expect(formatDshUnavailableReason('DeepSeek Harness 需要 Node.js >=24.9 以上，没有找到可用的 node'))
      .toBe('运行环境不可用：DeepSeek Harness 需要 Node.js >=24.9 以上，没有找到可用的 node');
    // 路径、任意错误、其它原因都丢弃
    expect(formatDshUnavailableReason('DeepSeek Harness 需要 Node.js >=24.9 以上，本机是 /Users/dane/.nvm/node')).toBeUndefined();
    expect(formatDshUnavailableReason('DeepSeek Harness 需要 Node.js >=24.9 以上，本机是 C:\\node\\node.exe')).toBeUndefined();
    expect(formatDshUnavailableReason('DeepSeek 账号未登录')).toBeUndefined();
    expect(formatDshUnavailableReason('DeepSeek Harness 需要 Node.js ')).toBeUndefined();
    expect(formatDshUnavailableReason(undefined)).toBeUndefined();
  });
  const cfg: SubagentConfig = {
    ...DEFAULT_SUBAGENTS,
    delegate: {
      default: { backend: 'claude', group: 'claude', model: null, effort: null },
      agents: {
        Explore: { backend: 'agy', group: 'agy', model: 'neon', effort: 'low' },
        Plan: { backend: 'claude', group: 'api', model: null, effort: null },
      },
    },
  };
  const rerender = (p: Props, state: SubagentState) => act(() => root!.render(
    <ContextPanel usage={mockContextUsage} loading={false} onRefresh={() => undefined} onCompact={() => undefined} subagents={{ ...p, state }} />,
  ));

  it('verify 主备组合：Codex 主、CodeBuddy deepseek-v4.1-flash 备选 1、API 备选 2，DeepSeek 仅因 Node 版本不可用时下拉显示版本原因', () => {
    const route: SubagentRoute = {
      backend: 'codex',
      group: 'codex',
      model: null,
      effort: null,
      fallbacks: [
        { group: 'codebuddy', model: 'deepseek-v4.1-flash', effort: null },
        { group: 'api', model: null, effort: null },
      ],
    };
    const verifyCfg: SubagentConfig = {
      ...DEFAULT_SUBAGENTS,
      delegate: {
        default: { backend: 'claude', group: 'claude', model: null, effort: null },
        agents: { verify: route },
      },
    };
    const verifyAccounts: SubagentAccountOption[] = [
      { backend: 'claude', id: 'default', label: 'cosyeey', group: 'claude' },
      { backend: 'claude', id: 'api-1', label: '官方 API', group: 'api' },
      { backend: 'codex', id: 'codex-1', label: 'codex@example.com', group: 'codex' },
      { backend: 'codebuddy', id: 'cb-1', label: 'CodeBuddy 主号', group: 'codebuddy' },
    ];
    mount({
      state: mkState({
        config: verifyCfg,
        accounts: verifyAccounts,
        agents: [...sampleTypes, { name: 'verify', description: '运行检查并汇报结果', source: 'builtin', readOnly: true }],
        disabledAgents: [],
        routeStatus: {
          default: { ok: true },
          'agent:verify': {
            ok: false,
            reason: 'DeepSeek Harness 需要 Node.js ^24.22.3 || >=26.13.1 以上，本机是 v22.23.2',
          },
          'group:dsh': { ok: false, reason: 'DeepSeek Harness 需要 Node.js ^24.22.3 || >=26.13.1 以上，本机是 v22.23.2' },
        },
      }),
    });
    expect(chip('verify').getAttribute('aria-description')).toContain('单独配置：Codex → CodeBuddy · deepseek-v4.1-flash → API');
    return openAgent('verify').then(() => {
      // 主卡片展开后：主类型下拉里的 DeepSeek 置灰并显示版本原因，CodeBuddy 仍归 CodeBuddy 且有可用账号
      open('verify 账号类型');
      const dshRow = rows().find((r) => r.querySelector('.cz-menu__label')!.textContent === 'DeepSeek')!;
      expect(dshRow.getAttribute('aria-disabled')).toBe('true');
      expect(dshRow.textContent).toContain('运行环境不可用：DeepSeek Harness 需要 Node.js ^24.22.3 || >=26.13.1 以上，本机是 v22.23.2');
      expect(dshRow.textContent).not.toContain('暂无可用账号');
      expect(dshRow.textContent).not.toContain('/');
      const cbRow = rows().find((r) => r.querySelector('.cz-menu__label')!.textContent === 'CodeBuddy')!;
      expect(cbRow.getAttribute('aria-disabled')).toBe('true');
      expect(cbRow.textContent).toContain('本路线里已经用了这个类型');
      // 备选 1 是 CodeBuddy 的 deepseek-v4.1-flash：CodeBuddy 仍可选且保留在备选里，不与 DeepSeek 混淆
      const apiRow = rows().find((r) => r.querySelector('.cz-menu__label')!.textContent === 'API')!;
      expect(apiRow.getAttribute('aria-disabled')).toBe('true');
      expect(apiRow.textContent).toContain('本路线里已经用了这个类型');
      pick('Codex');
      expandCard(1, dialog()!);
      open('verify 备选 1 账号类型');
      const cbPick = rows().find((r) => r.querySelector('.cz-menu__label')!.textContent === 'CodeBuddy')!;
      expect(cbPick.getAttribute('aria-disabled')).toBeNull();
      const dshPick = rows().find((r) => r.querySelector('.cz-menu__label')!.textContent === 'DeepSeek')!;
      expect(dshPick.getAttribute('aria-disabled')).toBe('true');
      expect(dshPick.textContent).toContain('DeepSeek Harness 需要 Node.js');
    });
  });

  it('默认路线不可用时顶部醒目警示、默认路线旁标原因；恢复后撤掉', () => {
    const p = mount({
      state: mkState({
        config: cfg,
        agents: sampleTypes,
        routeStatus: { default: { ok: false, reason: 'Opus 每周额度已用完，约 4h 后重置' } },
      }),
    });
    const alert = host.querySelector('.cz-sub__banner[role="alert"]')!;
    expect(alert.textContent).toContain('默认路线不可用 · Opus 每周额度已用完');
    expect(alert.textContent).toContain('跟随默认路线的子代理可能派发失败');
    // 原因只在顶部提示卡里说一次；默认路线卡上只标「不可用」状态（悬停可看原因）
    expect(alert.textContent).toContain('Opus 每周额度已用完，约 4h 后重置');
    const downTag = host.querySelector('.cz-sub__route-head .cz-sub__tag.is-down')!;
    expect(downTag.textContent).toBe('不可用');
    expect(downTag.getAttribute('title')).toBe('Opus 每周额度已用完，约 4h 后重置');
    expect(host.querySelector('.cz-sub__route-down')).toBeNull();
    expect(fold().textContent).toBe('子代理');

    rerender(p, mkState({ config: cfg, agents: sampleTypes, routeStatus: { default: { ok: true } } }));
    expect(host.querySelector('.cz-sub__banner')).toBeNull();
    expect(host.querySelector('.cz-sub__route-head .cz-sub__tag.is-down')).toBeNull();
    expect(host.querySelector('.cz-sub__route-head')!.textContent).toBe('默认路线');
  });

  it('CLI 自上次探测后升级：提示重新探测', () => {
    const probeStale = [{ backend: 'codex' as const, from: '0.172.0', to: '0.173.0' }, { backend: 'agy' as const, from: '1.2', to: '1.3' }];
    const p = mount({ state: mkState({ config: cfg, agents: sampleTypes, probeStale }) });
    const notice = host.querySelector('.cz-sub__notice[role="status"]')!;
    expect(notice.textContent).toContain('CLI 已更新 · Codex 0.172.0 → 0.173.0、Antigravity 1.2 → 1.3');
    expect(notice.getAttribute('title')).toContain('/cosyee:delegate-probe');
    expect(notice.querySelector('.cz-sub__notice-act.is-probe')).toBeNull(); // 没给回调不显示按钮
  });

  it('CLI 已更新提示的按钮：把探测命令连同升级的后端交给新会话', () => {
    const probeStale = [{ backend: 'codex' as const, from: '0.172.0', to: '0.173.0' }, { backend: 'agy' as const, from: '1.2', to: '1.3' }];
    const onStartInNewSession = vi.fn();
    mount({ state: mkState({ config: cfg, agents: sampleTypes, probeStale }), onStartInNewSession });
    const btn = host.querySelector<HTMLButtonElement>('.cz-sub__notice-act.is-probe')!;
    expect(btn.textContent).toBe('探测');
    act(() => btn.click());
    expect(onStartInNewSession).toHaveBeenCalledWith('/cosyee:delegate-probe codex agy');
  });

  it('CLI 已更新提示的「忽略」按钮：对每个后端去重调用接口、处理中禁用、成功后提示消失，后续升新版本仍提示', async () => {
    const probeStale = [
      { backend: 'codex' as const, from: '0.172.0', to: '0.173.0' },
      { backend: 'agy' as const, from: '1.2', to: '1.3' },
      { backend: 'codex' as const, from: '0.172.0', to: '0.173.0' },
    ];
    const pending: Array<() => void> = [];
    const probeSpy = vi.spyOn(api, 'recordDelegateProbe').mockImplementation(
      (backend) => new Promise((resolve) => {
        pending.push(() => resolve({ ok: true, data: { backend, version: '1.0', at: 1 } }));
      }),
    );
    const p = mount({ state: mkState({ config: cfg, agents: sampleTypes, probeStale }), onStartInNewSession: vi.fn() });
    const dismissBtn = host.querySelector<HTMLButtonElement>('.cz-sub__notice-act.is-dismiss')!;
    expect(dismissBtn.textContent).toBe('忽略');

    // 请求挂起时按钮禁用且显示「处理中…」，再次点击不重复发请求
    act(() => dismissBtn.click());
    expect(dismissBtn.disabled).toBe(true);
    expect(dismissBtn.textContent).toBe('处理中…');
    act(() => dismissBtn.click());
    expect(probeSpy).toHaveBeenCalledTimes(2);
    expect(probeSpy.mock.calls.map((c) => c[0])).toEqual(['codex', 'agy']);

    await act(async () => {
      pending.forEach((fn) => fn());
      await Promise.resolve();
    });
    expect(host.querySelector('.cz-sub__notice')).toBeNull();

    // 之后 CLI 再升到更新版本，提示应重新出现
    rerender(p, mkState({
      config: cfg,
      agents: sampleTypes,
      probeStale: [{ backend: 'codex' as const, from: '0.173.0', to: '0.174.0' }],
    }));
    expect(host.querySelector('.cz-sub__notice')?.textContent).toContain('Codex 0.173.0 → 0.174.0');
  });

  it('CLI 已更新提示「忽略」请求失败时保留提示并显示错误提示', async () => {
    const probeStale = [{ backend: 'codex' as const, from: '0.172.0', to: '0.173.0' }];
    vi.spyOn(api, 'recordDelegateProbe').mockRejectedValueOnce(new Error('读不到该后端的 CLI 版本'));
    mount({ state: mkState({ config: cfg, agents: sampleTypes, probeStale }) });
    const dismissBtn = host.querySelector<HTMLButtonElement>('.cz-sub__notice-act.is-dismiss')!;
    await act(async () => {
      dismissBtn.click();
      await Promise.resolve();
    });
    const notice = host.querySelector('.cz-sub__notice[role="status"]')!;
    expect(notice).not.toBeNull();
    expect(host.querySelector('.cz-sub__notice-err')?.textContent).toContain('读不到该后端的 CLI 版本');
    expect(dismissBtn.disabled).toBe(false);
  });

  it('单独路线标出不可用原因与「不支持 MCP」；默认路线也不可用时不说已用默认路线', async () => {
    const routeStatus = {
      default: { ok: true },
      'agent:Explore': { ok: true, mcp: false },
      'agent:Plan': { ok: false, reason: 'Claude 账号未登录' },
    };
    const p = mount({ state: mkState({ config: cfg, agents: sampleTypes, routeStatus }) });
    expect(chip('Explore').classList.contains('is-down')).toBe(false);
    expect(chip('Explore').classList.contains('is-custom')).toBe(true);
    expect(chip('Plan').classList.contains('is-down')).toBe(true);

    await openAgent('Explore');
    expect(dialog()!.querySelector('.is-nomcp')?.textContent).toBe('不支持 MCP');
    expect(dialog()!.querySelector('.cz-subd__warn')).toBeNull();

    await openAgent('Plan');
    expect(dialog()!.querySelector('.is-nomcp')).toBeNull();
    expect(dialog()!.querySelector('.cz-subd__warn')!.textContent).toBe('已用默认路线：Claude 账号未登录');

    rerender(p, mkState({
      config: cfg,
      agents: sampleTypes,
      routeStatus: { ...routeStatus, default: { ok: false, reason: '还没有选择委派账号' } },
    }));
    expect(dialog()!.querySelector('.cz-subd__warn')!.textContent)
      .toBe('单独路线不可用：Claude 账号未登录（默认路线也不可用）');
  });

  it('支持 Web Animations 时：退场播完才卸载（期间 inert、保留原文字），中途恢复不卸载', () => {
    const anims: { cancel: () => void; onfinish: (() => void) | null }[] = [];
    const proto = HTMLElement.prototype as unknown as { animate?: unknown };
    proto.animate = () => {
      const a = { cancel: vi.fn(), onfinish: null };
      anims.push(a);
      return a;
    };
    try {
      const down = mkState({ config: cfg, routeStatus: { default: { ok: false, reason: 'Claude 账号未登录' } } });
      const up = mkState({ config: cfg, routeStatus: { default: { ok: true } } });
      const p = mount({ state: down });
      rerender(p, up);
      const banner = () => host.querySelector('.cz-sub__banner');
      expect(banner()!.textContent).toContain('Claude 账号未登录');
      expect(banner()!.parentElement!.hasAttribute('inert')).toBe(true);
      const leaving = anims.slice();

      rerender(p, down);
      expect(banner()!.parentElement!.hasAttribute('inert')).toBe(false);
      act(() => leaving.forEach((a) => a.onfinish?.()));
      expect(banner()).not.toBeNull();

      rerender(p, up);
      act(() => anims.forEach((a) => a.onfinish?.()));
      expect(banner()).toBeNull();
    } finally {
      delete proto.animate;
    }
  });
});

describe('子代理 · 代理类型列表与单独路线', () => {
  it('state.agents 优先、不合并会话额外类型、排除 fork；老服务端无 state.agents 时用会话类型兜底；详情开关回调单参数', async () => {
    const onToggleAgent = vi.fn();
    const p = mount({
      state: mkState({ agents: sampleTypes, disabledAgents: ['Plan'] }),
      sessionAgents: ['Explore', 'statusline-setup', 'fork'],
      onToggleAgent,
    });
    // state.agents 优先：不合并 statusline-setup，排除 fork；按 disabledAgents 显示状态并排序
    expect(chipNames()).toEqual(['Explore', 'code-reviewer', 'sec-scan', 'Plan']);
    expect(chip('Plan').classList.contains('is-off')).toBe(true);
    expect(chip('sec-scan').classList.contains('is-off')).toBe(false);

    // 点 chip 打开详情浮窗，显示只读标签并可切换开关
    await openAgent('Explore');
    expect(dialog()!.getAttribute('aria-label')).toBe('代理类型：Explore');
    expect(dialog()!.textContent).toContain('只读');
    const sw = dialog()!.querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(sw.getAttribute('aria-label')).toBe('关闭代理类型 Explore');
    act(() => sw.click());
    expect(onToggleAgent).toHaveBeenCalledWith('Explore', false);

    // code-reviewer 显示「项目」来源标签
    await openAgent('code-reviewer');
    expect(dialog()!.textContent).toContain('项目');

    // 老服务端没给 state.agents：用会话类型兜底，排除 fork
    act(() => root!.render(
      <ContextPanel
        usage={mockContextUsage}
        loading={false}
        onRefresh={() => undefined}
        onCompact={() => undefined}
        subagents={{
          ...p,
          state: mkState({
            accounts: [],
            disabledAgents: [],
          }),
        }}
      />,
    ));
    expect(chipNames()).toEqual(['Explore', 'statusline-setup']);
  });

  it('代理类型按已启用在前、已关闭在后稳定排序；展开期间拨动开关不重排，下次重新展开后再重排', async () => {
    const types: SubagentTypeInfo[] = [
      ...sampleTypes,
      { name: 'perf-check', description: '性能检查', source: 'userSettings' },
    ];
    let disabled = ['Explore', 'code-reviewer'];
    const renderWith = (onToggleAgent: (name: string, enabled: boolean) => void) =>
      act(() => root!.render(
        <ContextPanel
          usage={mockContextUsage}
          loading={false}
          onRefresh={() => undefined}
          onCompact={() => undefined}
          subagents={{
            state: mkState({ agents: types, disabledAgents: disabled }),
            onChange: vi.fn(),
            onToggleAgent,
          }}
        />,
      ));
    const onToggleAgent = vi.fn((name: string, enabled: boolean) => {
      disabled = enabled ? disabled.filter((n) => n !== name) : [...disabled, name];
      renderWith(onToggleAgent);
    });
    mount({
      state: mkState({ agents: types, disabledAgents: disabled }),
      onToggleAgent,
    });

    // 已启用（Plan, sec-scan, perf-check）在前，已关闭（Explore, code-reviewer）在后，组内保序
    expect(chipNames()).toEqual(['Plan', 'sec-scan', 'perf-check', 'Explore', 'code-reviewer']);

    // 关闭已启用的 Plan：状态切换为关闭，但顺序保持不变
    await openAgent('Plan');
    act(() => dialog()!.querySelector<HTMLButtonElement>('[role="switch"]')!.click());
    expect(chip('Plan').classList.contains('is-off')).toBe(true);
    expect(chipNames()).toEqual(['Plan', 'sec-scan', 'perf-check', 'Explore', 'code-reviewer']);

    // 开启已关闭的 Explore：状态切换为启用，顺序仍保持不变
    await openAgent('Explore');
    act(() => dialog()!.querySelector<HTMLButtonElement>('[role="switch"]')!.click());
    expect(chip('Explore').classList.contains('is-off')).toBe(false);
    expect(chipNames()).toEqual(['Plan', 'sec-scan', 'perf-check', 'Explore', 'code-reviewer']);

    // 收起再重新展开：按最新状态重排（Explore, sec-scan, perf-check 在前；Plan, code-reviewer 在后）
    act(() => fold().click());
    act(() => fold().click());
    expect(chipNames()).toEqual(['Explore', 'sec-scan', 'perf-check', 'Plan', 'code-reviewer']);
  });

  it('委派类型详情：选择独立账号类型与模型；选「跟随默认」删掉该类型覆盖；显示 routeFallbacks 回落标注', async () => {
    const cfg: SubagentConfig = {
      ...DEFAULT_SUBAGENTS,
      delegate: {
        default: { backend: 'claude', group: 'claude', model: null, effort: null },
        agents: {
          Explore: { backend: 'agy', group: 'agy', model: 'neon', effort: 'low' },
          Plan: { backend: 'codex', group: 'codex', model: null, effort: null },
        },
      },
    };
    const p = mount({
      state: mkState({
        config: cfg,
        agents: sampleTypes,
        disabledAgents: [],
        routeFallbacks: { Plan: 'Codex 账号未登录' },
      }),
    });

    // Plan chip 标 is-down，详情显示回落提示
    expect(chip('Plan').classList.contains('is-down')).toBe(true);
    await openAgent('Plan');
    expect(dialog()!.querySelector('.cz-subd__warn')?.textContent).toContain('已用默认路线：Codex 账号未登录');

    // Explore chip 标 is-custom，aria-description 带独立路线摘要
    expect(chip('Explore').classList.contains('is-custom')).toBe(true);
    expect(chip('Explore').getAttribute('aria-description')).toContain('单独配置：Antigravity · Gemini Neon · 低');

    // 打开 Explore 详情，展开路线卡，在账号类型菜单里选「跟随默认」→ 删掉 delegate.agents.Explore
    await openAgent('Explore');
    expandCard(0, dialog()!);
    open('Explore 账号类型');
    expect(labels()[0]).toBe('跟随默认');
    pick('跟随默认');
    const afterFollow = (p.onChange as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0] as SubagentConfig;
    expect(afterFollow.delegate.agents).toEqual({ Plan: { backend: 'codex', group: 'codex', model: null, effort: null } });

    // 打开 code-reviewer（当前跟随默认），选一个账号类型 → 新增独立路线
    await openAgent('code-reviewer');
    expect(dialog()!.querySelector('[aria-label="code-reviewer 账号类型：跟随默认"]')).not.toBeNull();
    open('code-reviewer 账号类型');
    pick('API');
    const afterAssign = (p.onChange as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0] as SubagentConfig;
    expect(afterAssign.delegate.agents?.['code-reviewer']).toEqual({
      backend: 'claude',
      group: 'api',
      model: null,
      effort: null,
    });
  });

  it('点击 chip 打开详情浮窗并按 cwd 拉取与渲染提示词（含加载中、正文、空正文、错误态及关闭交互）', async () => {
    let resolvePrompt!: (v: { name: string; source: 'projectSettings'; path: string; prompt: string }) => void;
    const promptSpy = vi.spyOn(api, 'subagentAgentPrompt').mockImplementationOnce(
      () => new Promise((r) => { resolvePrompt = r; }),
    );
    mount({ state: mkState({ agents: sampleTypes }), cwd: '/workspace/demo' });

    act(() => chip('code-reviewer').click());
    expect(promptSpy).toHaveBeenCalledWith('code-reviewer', '/workspace/demo');
    expect(dialog()!.getAttribute('aria-label')).toBe('代理类型：code-reviewer');
    expect(dialog()!.querySelector('.cz-subd__state')?.textContent).toBe('加载中…');

    await act(async () => {
      resolvePrompt({
        name: 'code-reviewer',
        source: 'projectSettings',
        path: '.claude/agents/code-reviewer.md',
        prompt: '审查 **PR 变更** 并指出风险。',
      });
      await Promise.resolve();
    });
    expect(dialog()!.querySelector('.cz-subd__path')?.textContent).toBe('.claude/agents/code-reviewer.md');
    expect(dialog()!.querySelector('.cz-subd__prompt')?.textContent).toContain('审查 PR 变更 并指出风险。');

    // 点关闭按钮关闭浮窗
    act(() => dialog()!.querySelector<HTMLButtonElement>('[aria-label="关闭"]')!.click());
    expect(dialog()).toBeNull();

    // 空正文显示「定义里没有正文」，Esc 关闭
    promptSpy.mockResolvedValueOnce({ name: 'Plan', source: 'builtin', prompt: '   ' });
    await openAgent('Plan');
    expect(dialog()!.querySelector('.cz-subd__state')?.textContent).toBe('定义里没有正文');
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(dialog()).toBeNull();

    // 请求失败显示错误文案，点击浮窗外关闭
    promptSpy.mockRejectedValueOnce(new Error('找不到代理定义文件'));
    await openAgent('Explore');
    expect(dialog()!.querySelector('.cz-subd__state')?.textContent).toBe('找不到代理定义文件');
    act(() => {
      document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    });
    expect(dialog()).toBeNull();
  });

  it('通过眼睛按钮隐藏/取消隐藏代理类型；隐藏后的 chip 归入「其他」分组', async () => {
    const p = mount({ state: mkState({ agents: sampleTypes }) });
    await openAgent('Explore');
    const hideBtn = dialog()!.querySelector<HTMLButtonElement>('[aria-label="隐藏"]')!;
    expect(hideBtn.getAttribute('aria-pressed')).toBe('false');
    act(() => hideBtn.click());
    expect(p.onChange).toHaveBeenLastCalledWith({
      ...DEFAULT_SUBAGENTS,
      hiddenAgents: ['Explore'],
    });

    // 带 hiddenAgents 重新渲染：Explore 移入「其他」分组
    act(() => root!.render(
      <ContextPanel
        usage={mockContextUsage}
        loading={false}
        onRefresh={() => undefined}
        onCompact={() => undefined}
        subagents={{
          ...p,
          state: mkState({ config: withCfg({ hiddenAgents: ['Explore'] }), agents: sampleTypes }),
        }}
      />,
    ));
    expect(chipNames()).toEqual(['Plan', 'code-reviewer', 'sec-scan']);
    const otherHead = host.querySelector<HTMLButtonElement>('.cz-sub__other-head')!;
    expect(otherHead.getAttribute('aria-expanded')).toBe('false');
    expect(otherHead.textContent).toContain('其他');
    expect(otherHead.textContent).toContain('1 个已隐藏');
    expect(host.querySelector('.cz-sub__chips.is-hidden')).toBeNull();

    // 展开「其他」分组，看到被隐藏的 Explore，点击取消隐藏后移除 hiddenAgents 字段
    act(() => otherHead.click());
    expect(otherHead.getAttribute('aria-expanded')).toBe('true');
    expect(chipNames('.cz-sub__chips.is-hidden .cz-sub__chip-name')).toEqual(['Explore']);

    await openAgent('Explore');
    const unhideBtn = dialog()!.querySelector<HTMLButtonElement>('[aria-label="取消隐藏"]')!;
    expect(unhideBtn.getAttribute('aria-pressed')).toBe('true');
    act(() => unhideBtn.click());
    const emitted = (p.onChange as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0] as SubagentConfig;
    expect(emitted).toEqual(DEFAULT_SUBAGENTS);
    expect('hiddenAgents' in emitted).toBe(false);
  });

  it('chip 的 aria-description 与悬浮提示包含描述、关闭态及单独配置摘要', () => {
    vi.useFakeTimers();
    mount({
      state: mkState({
        config: withCfg({
          delegate: {
            default: { backend: 'claude', group: 'claude', model: null, effort: null },
            agents: { 'code-reviewer': { backend: 'claude', group: 'claude', model: 'opus', effort: null } },
          },
        }),
        agents: sampleTypes,
        disabledAgents: ['sec-scan'],
      }),
    });
    expect(chip('code-reviewer').getAttribute('aria-description')).toBe('审查 PR 变更；单独配置：Claude 订阅 · Opus 5.5');
    expect(chip('sec-scan').getAttribute('aria-description')).toBe('安全扫描插件；已关闭');

    act(() => {
      chip('code-reviewer').dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    act(() => {
      vi.advanceTimersByTime(300);
    });
    const tip = document.querySelector<HTMLElement>('[role="tooltip"].cz-ctx__tip')!;
    expect(tip).not.toBeNull();
    expect(tip.textContent).toContain('审查 PR 变更');
    expect(tip.textContent).toContain('Opus 5.5');
    expect(tip.textContent).toContain('路线');
    expect(tip.textContent).toContain('点击查看配置与提示词');

    act(() => {
      chip('code-reviewer').dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
    });
    expect(document.querySelector('[role="tooltip"].cz-ctx__tip')).toBeNull();
  });

  it('委派路线支持 Codex 后端：使用 codex 品牌图标、按 backend=codex 拉取模型并支持 DelegateEffort', () => {
    const codexList: DelegateModelList = {
      models: [
        { value: 'gpt-5.3-codex', displayName: 'GPT-5.3 Codex', efforts: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'], defaultEffort: 'low' },
      ],
      current: { model: 'gpt-5.3-codex', effort: 'medium' },
      at: 0,
    };
    const accounts: SubagentAccountOption[] = [
      ...sampleAccounts,
      { backend: 'codex', id: 'default', label: 'dev@openai.com', group: 'codex' },
    ];
    const p = mount({
      state: mkState({
        accounts,
        defaultAccounts: { codex: 'default' },
        config: withCfg({
          delegate: { default: { backend: 'codex', group: 'codex', model: 'gpt-5.3-codex', effort: 'medium' } },
        }),
      }),
      delegateModels: { 'codex:default': { list: codexList, error: null, loading: false } },
    });

    expect(host.querySelector('[data-brand="codex"]')).toBeTruthy();
    expandCard(0);
    open('默认路线思考强度');
    expect(labels()).toEqual(['默认', '关闭', '极低', '低', '中等', '高', '超高', '最高', '极高', '持续']);
    const defaultRow = rows().find((r) => r.querySelector('.cz-menu__label')!.textContent === '默认')!;
    expect(defaultRow.querySelector('.cz-menu__note')?.textContent).toBe('模型默认：低');
    const persistentRow = rows().find((r) => r.querySelector('.cz-menu__label')!.textContent === '持续')!;
    expect(persistentRow.querySelector('.cz-menu__note')?.textContent).toBe('适合长时间任务');
    expect(rows().some((r) => r.querySelector('.cz-menu__badge'))).toBe(false);
    pick('极低');
    expect(p.onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        delegate: { default: { backend: 'codex', group: 'codex', model: 'gpt-5.3-codex', effort: 'minimal' } },
      }),
    );

    open('默认路线模型');
    pick('刷新模型列表');
    expect(p.onLoadDelegateModels).toHaveBeenCalledWith('codex', 'default', true);
  });

  it('subagents.state.sessionStale=true 时即使 usage 未标 profileStale 也显示旧设置横幅', () => {
    const onApplySession = vi.fn();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root!.render(
      <ContextPanel
        usage={mockContextUsage}
        loading={false}
        onRefresh={() => undefined}
        onCompact={() => undefined}
        subagents={{
          state: mkState({ sessionStale: true }),
          onChange: vi.fn(),
        }}
        toolDraft={{ dirty: false, onCommit: vi.fn(), onCancel: vi.fn(), onApplySession }}
      />,
    ));
    const banner = host.querySelector('.cz-ctx__stale-banner')!;
    expect(banner).not.toBeNull();
    expect(banner.textContent).toContain('本会话仍使用修改前的设置');
    act(() => banner.querySelector<HTMLButtonElement>('button')!.click());
    expect(onApplySession).toHaveBeenCalledTimes(1);
  });
});

describe('resolveAgentTypes', () => {
  const allBuiltins: SubagentTypeInfo[] = [
    { name: 'Explore', description: 'e', source: 'builtin', readOnly: true },
    { name: 'Plan', description: 'p', source: 'builtin', readOnly: true },
    { name: 'general-purpose', description: 'g', source: 'builtin' },
    { name: 'research', description: 'r', source: 'builtin', readOnly: true },
    { name: 'verify', description: 'v', source: 'builtin' },
    { name: 'implement', description: 'i', source: 'builtin' },
    { name: 'ui-review', description: 'ur', source: 'builtin', readOnly: true },
    { name: 'custom-agent', description: 'c', source: 'projectSettings' },
  ];

  it('state.agents 优先（含内置 research/verify/implement/ui-review，排除 fork）；缺失时用会话类型兜底', () => {
    const stateNames = resolveAgentTypes(allBuiltins, ['Explore', 'Plan', 'general-purpose']).map((a) => a.name);
    expect(stateNames).toEqual([
      'Explore',
      'Plan',
      'general-purpose',
      'research',
      'verify',
      'implement',
      'ui-review',
      'custom-agent',
    ]);

    const fallback = resolveAgentTypes(undefined, ['Explore', 'fork', 'statusline-setup']);
    expect(fallback.map((a) => a.name)).toEqual(['Explore', 'statusline-setup']);
    expect(fallback[1]!.description).toContain('状态栏');
  });
});

describe('子代理 · 路线备选账号类型', () => {
  const accts: SubagentAccountOption[] = [
    { backend: 'claude', id: 'default', label: 'cosyeey', group: 'claude', delegateDefault: true },
    { backend: 'claude', id: 'api-1', label: '官方 API', group: 'api', delegateDefault: true },
    { backend: 'agy', id: 'agy-1', label: 'alex@example.com', group: 'agy', delegateDefault: true },
  ];
  const cfgWith = (def: NonNullable<SubagentConfig['delegate']['default']>, agents?: NonNullable<SubagentConfig['delegate']['agents']>): SubagentConfig => ({
    ...DEFAULT_SUBAGENTS,
    delegate: { default: def, ...(agents ? { agents } : {}) },
  });
  const base = { backend: 'claude', group: 'claude', model: null, effort: null } as const;
  const addBtn = () => [...host.querySelectorAll<HTMLButtonElement>('.cz-sub__chain-add')];
  const lastCfg = (p: Props) => (p.onChange as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0] as SubagentConfig;

  it('默认路线：点「+ 添加备选账号类型」加入第一个未用且有账号的类型；备选里已用的类型在各下拉里置灰；删除备选后不带 fallbacks 字段', () => {
    const p = mount({ state: mkState({ config: cfgWith(base), accounts: accts }) });
    expect(addBtn()[0]!.textContent).toBe('+ 添加备选账号类型');
    act(() => addBtn()[0]!.click());
    expect(lastCfg(p).delegate.default).toEqual({ ...base, fallbacks: [{ group: 'api', model: null, effort: null }] });

    // 带着备选重新渲染
    act(() => root!.unmount());
    host.remove();
    const withChain = cfgWith({ ...base, fallbacks: [{ group: 'api', model: null, effort: null }] });
    const p2 = mount({ state: mkState({ config: withChain, accounts: accts }) });
    expect(host.textContent).toContain('备选 1');

    // 主类型下拉里 API（已在备选里）置灰
    expandCard(0);
    open('默认路线账号类型');
    const apiRow = rows().find((r) => r.querySelector('.cz-menu__label')!.textContent === 'API')!;
    expect(apiRow.getAttribute('aria-disabled')).toBe('true');
    pick('Claude 订阅');

    // 备选下拉里主类型 Claude 置灰、自己 API 仍是当前项；换成 Antigravity
    expandCard(1);
    open('默认路线 备选 1 账号类型');
    const claudeRow = rows().find((r) => r.querySelector('.cz-menu__label')!.textContent === 'Claude 订阅')!;
    expect(claudeRow.getAttribute('aria-disabled')).toBe('true');
    pick('Antigravity');
    expect(lastCfg(p2).delegate.default?.fallbacks).toEqual([{ group: 'agy', model: null, effort: null }]);

    // 删除
    act(() => host.querySelector<HTMLButtonElement>('[aria-label="删除默认路线的备选 1"]')!.click());
    const emitted = lastCfg(p2).delegate.default!;
    expect(emitted).toEqual(base);
    expect('fallbacks' in emitted).toBe(false);
  });

  it('备选项各自选模型与思考强度；改主类型模型时备选保留', () => {
    const cfg = cfgWith({ ...base, fallbacks: [{ group: 'agy', model: null, effort: null }] });
    const p = mount({ state: mkState({ config: cfg, accounts: accts }) });
    expandCard(1);
    open('默认路线 备选 1 模型');
    pick('Gemini Neon');
    expect(lastCfg(p).delegate.default?.fallbacks).toEqual([{ group: 'agy', model: 'neon', effort: null }]);

    expandCard(0);
    open('默认路线模型');
    pick('Opus 5.5');
    expect(lastCfg(p).delegate.default).toMatchObject({ model: 'opus', fallbacks: [{ group: 'agy', model: null, effort: null }] });
  });

  it('没有可添加的类型时隐藏「+ 添加备选账号类型」', () => {
    mount({ state: mkState({ config: cfgWith(base), accounts: [accts[0]!] }) });
    expect(addBtn()).toHaveLength(0);
  });

  it('代理类型详情：跟随默认不显示备选区；独立路线显示并摘要带「→」备选', async () => {
    const cfg = cfgWith(base, {
      Explore: { backend: 'agy', group: 'agy', model: 'neon', effort: 'low', fallbacks: [{ group: 'claude', model: 'opus', effort: null }] },
    });
    const p = mount({ state: mkState({ config: cfg, accounts: accts, agents: sampleTypes, disabledAgents: [] }) });
    expect(chip('Explore').getAttribute('aria-description')).toContain('Antigravity · Gemini Neon · 低 → Claude 订阅 · Opus 5.5');

    // 跟随默认的 Plan 打开详情后没有备选区
    await openAgent('Plan');
    expect(dialog()!.querySelector('.cz-sub__cards')).toBeNull();

    // Explore 打开详情：删除备选后保留独立路线
    await openAgent('Explore');
    expect(dialog()!.textContent).toContain('备选 1');
    act(() => dialog()!.querySelector<HTMLButtonElement>('[aria-label="删除Explore的备选 1"]')!.click());
    expect(lastCfg(p).delegate.agents?.Explore).toEqual({ backend: 'agy', group: 'agy', model: 'neon', effort: 'low' });
  });


  it('键盘把手重排把备选换成主类型后，onChange 写出正确的 route 结构且不保留原主路线专属字段', () => {
    const cfg = cfgWith({
      backend: 'claude',
      group: 'claude',
      accountId: 'default',
      pinAccount: 'default',
      model: 'opus',
      effort: 'high',
      fallbacks: [{ group: 'agy', model: 'neon', effort: 'low' }],
    });
    const p = mount({ state: mkState({ config: cfg, accounts: accts }) });
    const agyHandle = host.querySelector<HTMLButtonElement>('[data-sortable-handle="agy"]')!;
    act(() => {
      agyHandle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    });
    const emitted = lastCfg(p).delegate.default!;
    expect(emitted).toEqual({
      backend: 'agy',
      group: 'agy',
      model: 'neon',
      effort: 'low',
      fallbacks: [{ group: 'claude', model: 'opus', effort: 'high' }],
    });
    expect('accountId' in emitted).toBe(false);
    expect('pinAccount' in emitted).toBe(false);
  });

  it('删除主类型卡片后备选升为主类型且去掉 fallbacks；只有一张卡片时不可删', () => {
    const cfg = cfgWith({
      backend: 'claude',
      group: 'claude',
      model: 'opus',
      effort: 'high',
      fallbacks: [{ group: 'agy', model: 'neon', effort: 'low' }],
    });
    const p = mount({ state: mkState({ config: cfg, accounts: accts }) });
    act(() => host.querySelector<HTMLButtonElement>('[aria-label="删除默认路线的主类型"]')!.click());
    const emitted = lastCfg(p).delegate.default!;
    expect(emitted).toEqual({
      backend: 'agy',
      group: 'agy',
      model: 'neon',
      effort: 'low',
    });
    expect('fallbacks' in emitted).toBe(false);

    // 只有 1 张卡片时不渲染删除按钮
    act(() => root!.unmount());
    host.remove();
    mount({ state: mkState({ config: cfgWith(base), accounts: accts }) });
    expect(host.querySelector('.ui-sortable__remove')).toBeNull();
  });
});
