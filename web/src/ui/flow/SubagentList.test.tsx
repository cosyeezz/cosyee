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
      'agy',
      'claude',
      'codex',
    ]);

    // 标题 textContent 不含模型名和类型
    expect(list.map((r) => r.querySelector('.cz-flow__agent-title')?.textContent)).toEqual([
      '分析性能',
      '调研 reducer',
      '跑单测',
    ]);

    // 模型名
    expect(list.map((r) => r.querySelector('.cz-flow__agent-model')?.textContent)).toEqual([
      'gemini-3-pro',
      'Sonnet 4.6',
      'gpt-5.3-codex',
    ]);

    // 类型胶囊
    expect(list.map((r) => r.querySelector('.cz-flow__agent-type')?.textContent)).toEqual([
      'research',
      'Explore',
      'verify',
    ]);

    // 悬停提示包含 后端 · 模型 · 类型
    expect(list[1].title).toBe('调研 reducer｜Claude · Sonnet 4.6 · Explore（点击查看子代理会话）');
    // 运行中的行带用时
    expect(list[0].title).toMatch(/^分析性能｜Antigravity · gemini-3-pro · research · .+（点击查看子代理会话）$/);
    expect(list[2].title).toBe('跑单测｜Codex · gpt-5.3-codex · verify（点击查看子代理会话）');

    // 后台标签仍在运行中项上
    expect(list[0].querySelector('.cz-flow__agent-bg')?.textContent).toBe('后台');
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
    // 7 条已结束会折叠，先展开
    act(() => host!.querySelector<HTMLButtonElement>('.cz-flow__agents-fold')!.click());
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

    // 未结束的 run 置顶，已结束的保持原顺序
    const [rRun, rDone, rErr, rStop] = rows();
    expect(host!.querySelector('.cz-flow__agents-fold')).toBeNull();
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

describe('SubagentList 折叠', () => {
  const foldButton = () => host!.querySelector<HTMLButtonElement>('.cz-flow__agents-fold');
  const titleTexts = () => rows().map((r) => r.querySelector('.cz-flow__agent-title')?.textContent);
  const countPairs = (fold: HTMLButtonElement) =>
    [...fold.querySelectorAll<HTMLElement>('.cz-flow__agents-fold-count')].map((c) => [
      c.dataset.delegateState,
      c.textContent,
    ]);

  it('已结束超过 3 条时折叠：各状态计数正确、⚠ 有错误样式类、0 计数不显示，未结束行全部置顶', () => {
    render(
      <SubagentList
        runs={[
          mkItem('d1'),
          mkItem('run', { status: 'running', delegate: true }),
          mkItem('resuming', { status: 'running', delegate: true, delegateState: 'resuming' }),
          mkItem('e1', { status: 'error' }),
          mkItem('s1', { status: 'done', delegate: true, delegateState: 'stopped' }),
          mkItem('d2'),
          mkItem('paused', { status: 'running', delegate: true, delegateState: 'paused' }),
          mkItem('d3'),
        ]}
      />,
    );
    // running / resuming / paused 三种未结束状态都在汇总上方逐行显示
    expect(titleTexts()).toEqual(['任务 run', '任务 resuming', '任务 paused']);

    const fold = foldButton()!;
    expect(fold).not.toBeNull();
    expect(fold.getAttribute('aria-expanded')).toBe('false');
    expect(fold.querySelector('.cz-flow__agents-fold-label')?.textContent).toBe('已结束 5');
    expect(countPairs(fold)).toEqual([
      ['done', '3'],
      ['error', '1'],
      ['stopped', '1'],
    ]);

    const errorCount = fold.querySelector<HTMLElement>('.cz-flow__agents-fold-count--error')!;
    expect(errorCount.classList.contains('cz-st-error')).toBe(true);
    expect(fold.querySelector('svg.ci-agent-done')).not.toBeNull();
    expect(fold.querySelector('svg.ci-agent-error')).not.toBeNull();
    expect(fold.querySelector('svg.ci-agent-stopped')).not.toBeNull();
    // 默认收起：chevron 未展开
    expect(fold.querySelector('svg.ci-chevron')?.classList.contains('is-open')).toBe(false);
    // data-delegate-state 仍用于行样式 / 定位
    expect(host!.querySelectorAll('[data-delegate-state="resuming"]')).toHaveLength(1);
  });

  it('点击展开后已结束行按原顺序逐行显示，再点收起；chevron 同步开合', () => {
    render(
      <SubagentList
        runs={[
          mkItem('d1'),
          mkItem('d2'),
          mkItem('run', { status: 'running' }),
          mkItem('e1', { status: 'error' }),
          mkItem('s1', { status: 'done', delegate: true, delegateState: 'stopped' }),
          mkItem('d3'),
        ]}
      />,
    );
    expect(titleTexts()).toEqual(['任务 run']);
    const fold = foldButton()!;
    act(() => fold.click());
    expect(fold.getAttribute('aria-expanded')).toBe('true');
    expect(fold.querySelector('svg.ci-chevron')?.classList.contains('is-open')).toBe(true);
    expect(titleTexts()).toEqual(['任务 run', '任务 d1', '任务 d2', '任务 e1', '任务 s1', '任务 d3']);

    act(() => fold.click());
    expect(fold.getAttribute('aria-expanded')).toBe('false');
    expect(fold.querySelector('svg.ci-chevron')?.classList.contains('is-open')).toBe(false);
    expect(titleTexts()).toEqual(['任务 run']);
  });

  it('已结束 ≤ 3 条时不出汇总行，按原顺序平铺在未结束行之后', () => {
    render(
      <SubagentList
        runs={[
          mkItem('d1'),
          mkItem('d2'),
          mkItem('run', { status: 'running' }),
          mkItem('e1', { status: 'error' }),
        ]}
      />,
    );
    expect(foldButton()).toBeNull();
    expect(titleTexts()).toEqual(['任务 run', '任务 d1', '任务 d2', '任务 e1']);
  });

  it('计数为 0 的状态不显示', () => {
    render(<SubagentList runs={[1, 2, 3, 4].map((i) => mkItem(`d${i}`))} />);
    const fold = foldButton()!;
    expect(fold.querySelector('.cz-flow__agents-fold-label')?.textContent).toBe('已结束 4');
    expect(countPairs(fold)).toEqual([['done', '4']]);
    expect(fold.querySelector('.cz-flow__agents-fold-count--error')).toBeNull();
  });

  it('运行中变为完成后自动并入汇总，汇总行的展开状态保持不变', () => {
    const finished = [mkItem('d1'), mkItem('d2'), mkItem('d3'), mkItem('d4')];
    render(<SubagentList runs={[...finished, mkItem('run', { status: 'running' })]} />);
    const fold = foldButton()!;
    expect(fold.getAttribute('aria-expanded')).toBe('false');
    expect(fold.querySelector('.cz-flow__agents-fold-label')?.textContent).toBe('已结束 4');
    expect(titleTexts()).toEqual(['任务 run']);

    // 收起状态下跑完：自动并入汇总，仍保持收起
    render(<SubagentList runs={[...finished, mkItem('run', { status: 'done' })]} />);
    const foldDone = foldButton()!;
    expect(foldDone.getAttribute('aria-expanded')).toBe('false');
    expect(foldDone.querySelector('.cz-flow__agents-fold-label')?.textContent).toBe('已结束 5');
    expect(titleTexts()).toEqual([]);

    // 展开后再有一个运行中任务跑完：保持展开并显示全部已结束行
    act(() => foldDone.click());
    expect(titleTexts()).toEqual(['任务 d1', '任务 d2', '任务 d3', '任务 d4', '任务 run']);
    render(<SubagentList runs={[...finished, mkItem('run', { status: 'done' }), mkItem('run2', { status: 'running' })]} />);
    const foldOpen = foldButton()!;
    expect(foldOpen.getAttribute('aria-expanded')).toBe('true');
    expect(titleTexts()).toEqual(['任务 run2', '任务 d1', '任务 d2', '任务 d3', '任务 d4', '任务 run']);
    render(<SubagentList runs={[...finished, mkItem('run', { status: 'done' }), mkItem('run2', { status: 'done' })]} />);
    expect(foldButton()!.getAttribute('aria-expanded')).toBe('true');
    expect(foldButton()!.querySelector('.cz-flow__agents-fold-label')?.textContent).toBe('已结束 6');
    expect(titleTexts()).toEqual(['任务 d1', '任务 d2', '任务 d3', '任务 d4', '任务 run', '任务 run2']);
  });

  it('展开时汇总行带吸顶类，收起后去掉', () => {
    render(<SubagentList runs={[1, 2, 3, 4].map((i) => mkItem(`d${i}`))} />);
    const foldItem = () => host!.querySelector<HTMLLIElement>('.cz-flow__agents-fold-item')!;
    expect(foldItem().classList.contains('is-sticky')).toBe(false);
    act(() => foldButton()!.click());
    expect(foldItem().classList.contains('is-sticky')).toBe(true);
    act(() => foldButton()!.click());
    expect(foldItem().classList.contains('is-sticky')).toBe(false);
  });

  it('吸顶状态下收起汇总行会修正滚动位置，留在标题行下方', () => {
    render(
      <div data-testid="scroller" style={{ overflowY: 'auto' }}>
        <SubagentList runs={[1, 2, 3, 4].map((i) => mkItem(`d${i}`))} />
      </div>,
    );
    const scroller = host!.querySelector<HTMLDivElement>('[data-testid="scroller"]')!;
    scroller.getBoundingClientRect = () => domRect(100, 400);
    act(() => foldButton()!.click());
    const li = host!.querySelector<HTMLLIElement>('.cz-flow__agents-fold-item')!;
    li.style.position = 'sticky';
    li.style.top = '24px';
    scroller.scrollTop = 900;
    const naturalTop = 40;
    li.getBoundingClientRect = () => domRect(li.classList.contains('is-sticky') ? 124 : 100 + naturalTop - scroller.scrollTop);

    act(() => foldButton()!.click());
    expect(scroller.scrollTop).toBe(16);
  });

  it('没有吸顶（原位可见）时收起汇总行不改滚动位置', () => {
    render(
      <div data-testid="scroller" style={{ overflowY: 'auto' }}>
        <SubagentList runs={[1, 2, 3, 4].map((i) => mkItem(`d${i}`))} />
      </div>,
    );
    const scroller = host!.querySelector<HTMLDivElement>('[data-testid="scroller"]')!;
    scroller.getBoundingClientRect = () => domRect(100, 400);
    act(() => foldButton()!.click());
    const li = host!.querySelector<HTMLLIElement>('.cz-flow__agents-fold-item')!;
    li.style.position = 'sticky';
    li.style.top = '24px';
    scroller.scrollTop = 900;
    li.getBoundingClientRect = () => domRect(li.classList.contains('is-sticky') ? 400 : 700);

    act(() => foldButton()!.click());
    expect(scroller.scrollTop).toBe(900);
  });
});

function domRect(top: number, height = 0): DOMRect {
  return {
    x: 0,
    y: top,
    top,
    left: 0,
    right: 300,
    bottom: top + height,
    width: 300,
    height,
    toJSON: () => ({}),
  } as DOMRect;
}

it('按工具编号更新停止证据，不把宿主停止当作引擎中断', () => {
  const runs = [mkItem('one', { delegate: true }), mkItem('two', { delegate: true })];
  const job = { conversationId: 'c', description: 'test', background: false,
    state: 'stopped' as const, startedAt: 1, pending: 0, tail: '' };
  for (const [stopEvidence, label] of [
    ['pending', '已请求停止'], ['completed', '停止时引擎已完成'], ['interrupted', '引擎已中断'],
    ['withdrawn', '已撤回'], ['failed', '引擎执行失败'], ['unknown', '停止结果未确认'],
  ] as const) {
    render(
      <FlowMetaContext.Provider value={{ mcpServers: [], loadSkill: defaultSkillLoader, delegates: [
        { ...job, toolUseId: 'two', conversationId: 'd' }, { ...job, toolUseId: 'one', stopEvidence },
      ] }}>
        <SubagentList runs={runs} />
      </FlowMetaContext.Provider>,
    );
    const [one, two] = rows();
    expect(one.textContent).toContain(label);
    expect(two.textContent).not.toContain(label);
    expect(two.textContent).toContain('宿主已停止等待');
  }
});
