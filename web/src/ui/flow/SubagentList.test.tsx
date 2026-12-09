// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { BUILTIN_PRICES, type DelegateBackendId, type SubagentConfig, type SubagentRun, type Turn } from '@cosyee/shared';
import { defaultSkillLoader, FlowMetaContext } from './flowContext';
import type { ActivityRun } from './sessionActivity';
import { SubagentList } from './SubagentList';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mkTurn = (id = 'sub'): Turn => ({
  id,
  userText: 'hi',
  attachments: [],
  status: 'done',
  statusText: '',
  steps: [],
  answer: '',
  subagents: [],
  startedAt: 1,
});

const mkItem = (toolUseId: string, over: Partial<SubagentRun> = {}): ActivityRun => ({
  turnId: 't1',
  run: {
    toolUseId,
    title: `任务 ${toolUseId}`,
    status: 'done',
    turn: mkTurn(`sub-${toolUseId}`),
    ...over,
  },
});

let root: Root | null = null;
let host: HTMLElement | null = null;
function render(node: ReactNode) {
  if (!host) {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  }
  act(() => root!.render(node));
}
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
});

const rows = () => [...host!.querySelectorAll<HTMLButtonElement>('.cz-flow__agent-row')];

describe('SubagentList', () => {
  it('展示后端品牌图标、格式化模型名、类型胶囊，且不污染标题 textContent', () => {
    render(
      <SubagentList
        runs={[
          mkItem('a', { title: '调研 reducer', subagentType: 'Explore', model: 'claude-sonnet-4-6' }),
          mkItem('b', {
            title: '分析性能',
            delegate: true,
            subagentType: 'research',
            model: 'gemini-3-pro',
            route: { backend: 'agy', accountId: 'agy-1', model: 'gemini-3-pro' },
            status: 'running',
            background: true,
          }),
          mkItem('c', {
            title: '跑单测',
            delegate: true,
            subagentType: 'verify',
            model: 'gpt-5.3-codex',
            route: { backend: 'codex', accountId: 'codex-1', model: 'gpt-5.3-codex' },
            status: 'error',
          }),
        ]}
      />,
    );

    const list = rows();
    expect(list).toHaveLength(3);

    // 品牌图标 data-brand
    expect(list.map((r) => r.querySelector('[data-brand]')?.getAttribute('data-brand'))).toEqual([
      'claude',
      'agy',
      'codex',
    ]);

    // 标题 textContent 不含模型名和类型
    expect(list.map((r) => r.querySelector('.cz-flow__agent-title')?.textContent)).toEqual([
      '调研 reducer',
      '分析性能',
      '跑单测',
    ]);

    // 模型名
    expect(list.map((r) => r.querySelector('.cz-flow__agent-model')?.textContent)).toEqual([
      'Sonnet 4.6',
      'gemini-3-pro',
      'gpt-5.3-codex',
    ]);

    // 类型胶囊
    expect(list.map((r) => r.querySelector('.cz-flow__agent-type')?.textContent)).toEqual([
      'Explore',
      'research',
      'verify',
    ]);

    // 悬停提示包含 后端 · 模型 · 类型
    expect(list[0].title).toBe('调研 reducer｜Claude · Sonnet 4.6 · Explore（点击查看子代理会话）');
    // 运行中的行带用时
    expect(list[1].title).toMatch(/^分析性能｜Antigravity · gemini-3-pro · research · .+（点击查看子代理会话）$/);
    expect(list[2].title).toBe('跑单测｜Codex · gpt-5.3-codex · verify（点击查看子代理会话）');

    // 后台标签仍在运行中项上
    expect(list[1].querySelector('.cz-flow__agent-bg')?.textContent).toBe('后台');
  });

  it('跨机协同（route.backend = remote）用跨机交互图标，不用后端品牌图标', () => {
    render(
      <SubagentList
        runs={[
          mkItem('r', {
            title: '另一台机器跑测试',
            delegate: true,
            subagentType: 'home-server',
            route: { backend: 'remote', accountId: 'home-server' },
          }),
        ]}
      />,
    );
    const [row] = rows();
    expect(row.querySelector('[data-brand]')).toBeNull();
    expect(row.querySelector('.icon-collab-pc')).not.toBeNull();
    expect(row.title).toBe('另一台机器跑测试｜远端 · home-server（点击查看子代理会话）');
  });

  it('原生缺类型时兜底显示 general-purpose；委派缺类型时不渲染类型胶囊；模型为空时不渲染模型', () => {
    render(
      <SubagentList
        runs={[
          mkItem('native-no-type', { title: '原生任务' }),
          mkItem('delegate-no-type', {
            title: '委派任务',
            delegate: true,
            route: { backend: 'kirocli', accountId: 'k1' },
          }),
        ]}
      />,
    );

    const [nativeRow, delegateRow] = rows();
    expect(nativeRow.querySelector('[data-brand]')?.getAttribute('data-brand')).toBe('claude');
    expect(nativeRow.querySelector('.cz-flow__agent-model')).toBeNull();
    expect(nativeRow.querySelector('.cz-flow__agent-type')?.textContent).toBe('general-purpose');
    expect(nativeRow.title).toBe('原生任务｜Claude · general-purpose（点击查看子代理会话）');

    // kirocli 映射到 kiro 图标
    expect(delegateRow.querySelector('[data-brand]')?.getAttribute('data-brand')).toBe('kiro');
    expect(delegateRow.querySelector('.cz-flow__agent-model')).toBeNull();
    expect(delegateRow.querySelector('.cz-flow__agent-type')).toBeNull();
    expect(delegateRow.title).toBe('委派任务｜Kiro CLI（点击查看子代理会话）');
  });

  it('各委派后端的品牌图标映射正确', () => {
    const cases: Array<[DelegateBackendId, string]> = [
      ['claude', 'claude'],
      ['kirocli', 'kiro'],
      ['agy', 'agy'],
      ['codex', 'codex'],
      ['codebuddy', 'codebuddy'],
      ['dsh', 'dsh'],
      ['pi', 'pi'],
    ];
    render(
      <SubagentList
        runs={cases.map(([backend], i) =>
          mkItem(`b-${i}`, { delegate: true, route: { backend, accountId: 'acc' } }),
        )}
      />,
    );
    expect(rows().map((r) => r.querySelector('[data-brand]')?.getAttribute('data-brand'))).toEqual(
      cases.map(([, brand]) => brand),
    );
  });

  it('原生缺 model 时仍读取 FlowMetaContext.subagentConfig；委派无 route/model/用量时不读设置，改显示中性占位图标且不显示后端名', () => {
    const cfg: SubagentConfig = {
      mode: 'delegate',
      native: { model: 'haiku', effort: 'low' },
      delegate: {
        default: { backend: 'dsh', group: 'dsh', model: 'deepseek-reasoner', effort: null },
        agents: {
          research: { backend: 'pi', group: 'pi', model: 'claude-opus-4-6', effort: 'high' },
        },
      },
    };
    render(
      <FlowMetaContext.Provider value={{ mcpServers: [], loadSkill: defaultSkillLoader, subagentConfig: cfg }}>
        <SubagentList
          runs={[
            mkItem('old-native', { title: '旧原生' }),
            mkItem('old-delegate-default', { title: '旧委派默认', delegate: true }),
            mkItem('old-delegate-typed', { title: '旧委派调研', delegate: true, subagentType: 'research' }),
          ]}
        />
      </FlowMetaContext.Provider>,
    );

    const [rNative, rDef, rTyped] = rows();
    expect(rNative.querySelector('[data-brand]')?.getAttribute('data-brand')).toBe('claude');
    expect(rNative.querySelector('.cz-flow__agent-model')?.textContent).toBe('Haiku 5.5');
    expect(rNative.querySelector('.cz-flow__agent-type')?.textContent).toBe('general-purpose');

    expect(rDef.querySelector('[data-brand]')).toBeNull();
    expect(rDef.firstElementChild?.querySelector('svg.ci-tool-agent')).not.toBeNull();
    expect(rDef.querySelector('.cz-flow__agent-model')).toBeNull();
    expect(rDef.querySelector('.cz-flow__agent-type')).toBeNull();
    expect(rDef.title).toBe('旧委派默认（点击查看子代理会话）');

    expect(rTyped.querySelector('[data-brand]')).toBeNull();
    expect(rTyped.firstElementChild?.querySelector('svg.ci-tool-agent')).not.toBeNull();
    expect(rTyped.querySelector('.cz-flow__agent-model')).toBeNull();
    expect(rTyped.querySelector('.cz-flow__agent-type')?.textContent).toBe('research');
    expect(rTyped.title).toBe('旧委派调研｜research（点击查看子代理会话）');
  });

  it('状态图标位于按钮内最后一个元素，且使用新的 agent-* 图标类', () => {
    render(
      <SubagentList
        runs={[
          mkItem('done', { title: '已完成任务', status: 'done', model: 'claude-sonnet-4-6', subagentType: 'Explore' }),
          mkItem('err', { title: '出错任务', status: 'error', delegate: true, subagentType: 'verify' }),
          mkItem('stop', { title: '已停止任务', status: 'done', delegate: true, delegateState: 'stopped' }),
          mkItem('run', { title: '运行中任务', status: 'running', delegate: true, background: true }),
        ]}
      />,
    );

    const [rDone, rErr, rStop, rRun] = rows();
    expect(rDone.lastElementChild?.querySelector('svg.ci-agent-done')).not.toBeNull();
    expect(rErr.lastElementChild?.querySelector('svg.ci-agent-error')).not.toBeNull();
    expect(rStop.lastElementChild?.querySelector('svg.ci-agent-stopped')).not.toBeNull();
    expect(rRun.lastElementChild?.querySelector('svg.ci-agent-running')).not.toBeNull();
    // 品牌图标在行首，不在行尾
    expect(rDone.firstElementChild?.getAttribute('data-brand')).toBe('claude');
  });

  it('行内显示用时 · 总 token · 花费；没有用量时只显示用时', () => {
    const t0 = 1_700_000_000_000;
    const turn = { ...mkTurn('sub-u'), startedAt: t0, endedAt: t0 + 192_000 };
    const point = (id: string, over: Partial<NonNullable<SubagentRun['cache']>[number]> = {}) => ({
      id, turn: 0, input: 1000, create: 2000, read: 40_000, rate: 93, output: 3000, model: 'claude-sonnet-4-6', ...over,
    });
    render(
      <FlowMetaContext.Provider value={{ mcpServers: [], loadSkill: defaultSkillLoader, pricing: BUILTIN_PRICES }}>
        <SubagentList
          runs={[
            mkItem('u', { title: '有用量', model: 'claude-sonnet-4-6', turn, cache: [point('p1'), point('p2')] }),
            mkItem('n', { title: '无用量', turn: { ...mkTurn('sub-n'), startedAt: t0, endedAt: t0 + 5_000 } }),
          ]}
        />
      </FlowMetaContext.Provider>,
    );
    const [rU, rN] = rows();
    expect(rU.querySelector('.cz-flow__agent-time')?.textContent).toBe('3 分 12 秒');
    expect(rU.querySelector('.cz-flow__agent-tokens')?.textContent).toBe('92k tokens');
    expect(rU.querySelector('.cz-flow__agent-cost')?.textContent).toMatch(/^\$\d/);
    expect(rU.title).toContain('3 分 12 秒 · 92k tokens · $');
    expect(rN.querySelector('.cz-flow__agent-time')?.textContent).toBe('5 秒');
    expect(rN.querySelector('.cz-flow__agent-tokens')).toBeNull();
    expect(rN.querySelector('.cz-flow__agent-cost')).toBeNull();
  });
});
