// @vitest-environment jsdom
// 委派子代理：浮层里的停止 / 追加消息，以及会话流子代理行上的停止按钮。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DelegateJobInfo, SubagentRun, Turn } from '@cosyee/shared';
import { withRecord } from '../../core/reducer';
import { SessionDock } from './SessionDock';
import { SubagentOverlay } from './SubagentOverlay';
import { DelegateContext } from './delegateContext';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// jsdom 没有 ResizeObserver（贴底逻辑用到）
(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };

const turn = (over: Partial<Turn> = {}): Turn => ({
  id: 'sub-D', userText: '拆组件', attachments: [], status: 'running', statusText: '', steps: [], answer: '', subagents: [], startedAt: 1, ...over,
});
const run = (over: Partial<SubagentRun> = {}): SubagentRun => ({
  toolUseId: 'D', taskId: 'current', title: '重构登录页', status: 'running', afterStep: 0, delegate: true, subagentType: 'general-purpose', background: true, turn: turn(), ...over,
});
const job = (over: Partial<DelegateJobInfo> = {}): DelegateJobInfo => ({
  toolUseId: 'D', taskId: 'current', conversationId: 'c1', description: '重构登录页', background: true, state: 'running', startedAt: 1, pending: 0, tail: '', ...over,
});

let root: Root | null = null;
let host: HTMLElement | null = null;
function mount(node: ReactNode) {
  if (root) {
    act(() => root!.unmount());
    host!.remove();
  }
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(node));
}
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
  document.body.innerHTML = '';
});

const q = <T extends HTMLElement>(sel: string) => document.querySelector<T>(sel);

describe('SubagentOverlay：委派的执行过程', () => {
  const done = run({ status: 'done', turn: turn({ status: 'done', answer: '最终结果', endedAt: 2 }) });

  it('未确认只在当前轮提示一次，保留已有正文，不沿用旧轮状态或计时', () => {
    const missing = run({ status: 'unconfirmed', turn: turn({ status: 'error', endedAt: 5001, answer: '已有正文' }) });
    mount(<SubagentOverlay run={missing} onClose={() => {}} delegates={[job()]} onDelegateStop={vi.fn()} />);
    expect(q('.cz-flow__status-main')?.textContent).toBe('状态未确认');
    expect(q('.cz-flow__status .icon-question')).not.toBeNull();
    expect(document.body.textContent?.match(/状态未确认/g)).toHaveLength(1);
    expect(document.body.textContent).toContain('已有正文');
    expect(document.body.textContent).not.toMatch(/已完成|出错了|执行中|5 秒/);
    expect(q('.cz-flow__head-btn, .cz-st-tool, .cz-st-error, .cz-flow__no-record')).toBeNull();
  });

  it('历史里只有结果：提示没有记录；补上过程记录后点「完成」能展开步骤', () => {
    mount(<SubagentOverlay run={done} onClose={() => {}} />);
    expect(q('.cz-flow__no-record')?.textContent).toBe('没有其它执行过程');
    const rec = turn({ status: 'done', steps: [{ kind: 'text', text: '先看看目录' }], answer: '记录里的' });
    mount(<SubagentOverlay run={withRecord(done, rec)} onClose={() => {}} />);
    expect(q('.cz-flow__no-record')).toBeNull();
    expect(document.body.textContent).not.toContain('先看看目录');
    const row = [...document.querySelectorAll<HTMLElement>('button, [role="button"]')].find((b) => b.textContent?.includes('完成'))!;
    act(() => row.click());
    expect(document.body.textContent).toContain('先看看目录');
    expect(document.body.textContent).toContain('最终结果');
  });

  it('整轮被 isHiddenTurn 隐藏时，仍保留无执行过程记录提示', () => {
    const hidden = run({
      status: 'done',
      turn: turn({ userText: '/compact', local: true, status: 'done', steps: [], answer: '', endedAt: 2 }),
    });
    mount(<SubagentOverlay run={hidden} onClose={() => {}} />);
    expect(q('.cz-flow__item')).toBeNull();
    expect(q('.cz-flow__no-record')?.textContent).toBe('没有执行过程记录');
  });
});

describe('SubagentOverlay：Esc 分层关闭', () => {
  it('浮层内打开附件预览后，第一次 Esc 只关预览，第二次 Esc 才关浮层；输入法组合中不关', () => {
    const onClose = vi.fn();
    const withAtt = run({
      status: 'done',
      turn: turn({
        userText: '看 file1',
        attachments: [{ kind: 'file', label: 'file1', path: '/a/b.ts' }],
        status: 'done',
        endedAt: 2,
      }),
    });
    mount(<SubagentOverlay run={withAtt} onClose={onClose} />);
    const tag = q<HTMLElement>('.cz-flow__tag')!;
    act(() => tag.click());
    expect(q('.cz-preview')).not.toBeNull();

    // 输入法组合态的 Esc 不应关闭任何层
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }));
    });
    expect(q('.cz-preview')).not.toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // 第一次 Esc：只关最内层 ChipPreview，浮层保持打开
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(q('.cz-preview')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // 第二次 Esc：关闭浮层
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('SubagentOverlay：委派停止与底部统计区', () => {
  const props = () => ({ onClose: () => {}, delegates: [job()], onDelegateStop: vi.fn() });

  it('双方都缺任务号时不能凭工具号停止', () => {
    mount(<SubagentOverlay {...props()} run={run({ taskId: undefined })} delegates={[job({ taskId: undefined })]} />);
    expect(q('.cz-flow__head-btn')).toBeNull();
  });

  it('停止时携带匹配快照的任务编号', () => {
    const p = props();
    mount(<SubagentOverlay {...p} run={run({ taskId: 'same' })} delegates={[job({ taskId: 'same' })]} />);
    act(() => q<HTMLButtonElement>('.cz-flow__head-btn')!.click());
    expect(p.onDelegateStop).toHaveBeenCalledWith('D', 'same');
  });

  it('运行中且有任务快照：头部保留「停止」，不再渲染追加输入框，统计区标题行含后台 / 排队信息', () => {
    const p = props();
    mount(<SubagentOverlay run={run({ model: 'gpt-5.3-codex', effort: 'high' })} {...p} delegates={[job({ pending: 2 })]} />);
    const stop = [...document.querySelectorAll<HTMLElement>('.cz-flow__head-btn')].find((b) => b.textContent?.includes('停止'))!;
    act(() => stop.click());
    expect(p.onDelegateStop).toHaveBeenCalledWith('D', 'current');
    expect(q('.cz-flow__append')).toBeNull();
    expect(q('.cz-flow__append-input')).toBeNull();
    // 顶栏不再有 meta 行
    expect(q('.cz-flow__panel-meta')).toBeNull();
    const meta = q('.cz-subdock__meta')!.textContent!;
    expect(meta).toContain('后台');
    expect(meta).toContain('排队 2 条');
    expect(meta).toContain('0 次请求');
    expect(meta).toContain('执行中');
  });

  it('底部统计区默认展开，点击标题行可收起再展开，有数据时展示两块卡片（ContextTrend + 花费）', () => {
    const withStats = run({
      status: 'done',
      model: 'claude-sonnet-4-5-20250929',
      effort: 'medium',
      contextWindow: 200_000,
      cache: [
        { id: 'p1', turn: 0, input: 1000, create: 4000, read: 15_000, rate: 75, output: 300, model: 'claude-sonnet-4-5-20250929' },
      ],
      turn: turn({ status: 'done', startedAt: 1000, endedAt: 13_000 }),
    });
    mount(<SubagentOverlay run={withStats} onClose={() => {}} sessionBilling="subscription" />);

    const head = q<HTMLButtonElement>('.cz-subdock__head')!;
    expect(head.getAttribute('aria-expanded')).toBe('true');
    expect(q('.cz-subdock__wrap')!.classList.contains('is-open')).toBe(true);
    expect(q('.cz-subdock__meta')!.textContent).toContain('1 次请求');
    expect(q('.cz-subdock__meta')!.textContent).toContain('12 秒');
    expect(q('.cz-subdock__meta')!.textContent).toContain('已完成');
    expect(document.querySelectorAll('.cz-ub-dock__card')).toHaveLength(2);
    expect(q('[data-testid="ctx-now"]')!.textContent).toBe('20k');
    expect(q('[data-testid="dock-percent"]')!.textContent).toBe('10%');
    expect(q('[data-testid="cache-now"]')!.textContent).toBe('75%');
    expect(q('[data-testid="dock-cost"]')).not.toBeNull();
    expect(document.body.textContent).toContain('花费');
    expect(document.body.textContent).not.toContain('等价 API 价格');

    // 点击标题行收起
    act(() => head.click());
    expect(head.getAttribute('aria-expanded')).toBe('false');
    expect(q('.cz-subdock__wrap')!.classList.contains('is-open')).toBe(false);

    // 再次点击展开
    act(() => head.click());
    expect(head.getAttribute('aria-expanded')).toBe('true');
    expect(q('.cz-subdock__wrap')!.classList.contains('is-open')).toBe(true);
  });

  it('已结束 / 没有任务快照 / 普通子代理：不显示停止按钮，不渲染追加输入框', () => {
    mount(<SubagentOverlay run={run({ status: 'done' })} {...props()} />);
    expect(q('.cz-flow__head-btn')).toBeNull();
    expect(q('.cz-flow__append')).toBeNull();
    mount(<SubagentOverlay run={run()} {...props()} delegates={[]} />);
    expect(q('.cz-flow__head-btn')).toBeNull();
    expect(q('.cz-flow__append')).toBeNull();
    mount(<SubagentOverlay run={run({ delegate: undefined, subagentType: 'general-purpose' })} {...props()} />);
    expect(q('.cz-flow__append')).toBeNull();
    expect(q('.cz-subdock__meta')!.textContent).toContain('主会话账号');
  });
});

describe('SessionDock 子代理行：委派的停止按钮', () => {
  const t = (runs: SubagentRun[]): Turn => turn({ id: 't1', status: 'done', subagents: runs });

  it('执行中的委派行有停止按钮，点击只停止、不打开浮层；带「后台」标', () => {
    const stop = vi.fn();
    const open = vi.fn();
    mount(
      <DelegateContext.Provider value={{ stop }}>
        <SessionDock turns={[t([run({ taskId: 'same' })])]} delegates={[job({ taskId: 'same' })]} sessionKey="s1" onOpenSubagent={open} />
      </DelegateContext.Provider>,
    );
    expect(q('.cz-flow__agent-bg')!.textContent).toBe('后台');
    act(() => q<HTMLButtonElement>('.cz-flow__agent-stop')!.click());
    expect(stop).toHaveBeenCalledWith('D', 'same');
    expect(open).not.toHaveBeenCalled();
    act(() => q<HTMLButtonElement>('.cz-flow__agent-row')!.click());
    expect(open).toHaveBeenCalledWith('t1', 'D');
  });

  it.each([[], [job()], [job({ taskId: 'other' })], [job({ taskId: 'same', state: 'done' })]].map(delegates => ({ delegates })))('缺少同一次未结束快照时两处都不能停止：$delegates', ({ delegates }) => {
    const current = run({ taskId: 'same' });
    const stop = vi.fn();
    mount(<DelegateContext.Provider value={{ stop }}>
      <SessionDock sessionKey="no-stop" turns={[t([current])]} delegates={delegates} />
      <SubagentOverlay run={current} onClose={() => {}} delegates={delegates} onDelegateStop={stop} />
    </DelegateContext.Provider>);
    expect(q('.cz-flow__agent-row')).not.toBeNull();
    expect(q('.cz-flow__agent-stop, .cz-flow__head-btn')).toBeNull();
  });

  it('未确认不进已结束折叠，无活动时汇总静止，有活动时单独计数', () => {
    const missing = run({ status: 'unconfirmed', turn: turn({ endedAt: 5001 }) });
    const ended = Array.from({ length: 4 }, (_, i) => run({ toolUseId: `e${i}`, status: 'done' }));
    mount(<SessionDock sessionKey="unknown" turns={[t([missing, ...ended])]} />);
    const head = q<HTMLButtonElement>('.cz-flow__agents-head')!;
    expect(head.textContent).toBe('子代理 · 1 个状态未确认 · 4 个已结束');
    expect(head.querySelector('.cz-ss-agent.is-still')).not.toBeNull();
    expect(head.querySelector('.cz-st-compacting')).toBeNull();
    if (head.getAttribute('aria-expanded') === 'false') act(() => head.click());
    expect(q('.cz-flow__agents-fold-label')?.textContent).toBe('已结束 4');
    const row = q('[data-delegate-state="unconfirmed"]')!;
    expect(row.textContent).toContain('状态未确认');
    expect(row.querySelector('.icon-question')).not.toBeNull();
    expect(row.querySelector('.cz-flow__agent-time, .cz-st-tool, .cz-flow__agent-bg')).toBeNull();
    mount(<SessionDock sessionKey="mixed" turns={[t([missing, run({ toolUseId: 'live' })])]} />);
    expect(q('.cz-flow__agents-head')?.textContent).toBe('子代理 · 1 个状态未确认 · 1 个执行中');
  });

  it('已结束的委派、普通子代理、没有 Provider：不显示停止按钮', () => {
    const stop = vi.fn();
    mount(
      <DelegateContext.Provider value={{ stop }}>
        <SessionDock turns={[t([run({ status: 'done' }), run({ toolUseId: 'E', delegate: undefined, subagentType: 'Explore' })])]} sessionKey="s1" />
      </DelegateContext.Provider>,
    );
    expect(q('.cz-flow__agent-stop')).toBeNull();
    mount(<SessionDock turns={[t([run()])]} sessionKey="s2" />);
    expect(q('.cz-flow__agent-stop')).toBeNull();
  });

  it('resuming 与 paused 独立展示状态文案与动效差异，且仍计为未结束、保留停止按钮', () => {
    const stop = vi.fn();
    mount(
      <DelegateContext.Provider value={{ stop }}>
        <SessionDock
          turns={[
            t([
              run({ toolUseId: 'R', delegateState: 'resuming', title: '续跑任务' }),
              run({ toolUseId: 'P', delegateState: 'paused', title: '暂停任务' }),
              run({ toolUseId: 'D1', status: 'done', title: '已完成任务' }),
            ]),
          ]}
          delegates={[job({ toolUseId: 'R', state: 'resuming' }), job({ toolUseId: 'P', state: 'paused' })]}
          sessionKey="s-rp"
        />
      </DelegateContext.Provider>,
    );
    // 1/3 已完成，resuming 和 paused 都计为未结束
    expect(q('.cz-flow__agents-head')!.textContent).toContain('3 个子代理执行中 1/3');
    const resumingRow = document.querySelector('[data-delegate-state="resuming"]')!;
    const pausedRow = document.querySelector('[data-delegate-state="paused"]')!;
    expect(resumingRow.textContent).toContain('重启后续跑中');
    expect(resumingRow.querySelector('.cz-agent-icon--resuming')).not.toBeNull();
    expect(resumingRow.querySelector('.cz-flow__agent-stop')).not.toBeNull();

    expect(pausedRow.textContent).toContain('已暂停，重启后续跑');
    expect(pausedRow.querySelector('.cz-agent-icon--paused')).not.toBeNull();
    expect(pausedRow.querySelector('.cz-st-paused')).not.toBeNull();
    expect(pausedRow.querySelector('.cz-flow__agent-stop')).not.toBeNull();

    // 全部未结束均为 paused 时，面板标题显示已暂停且图标静止
    mount(
      <DelegateContext.Provider value={{ stop }}>
        <SessionDock
          turns={[t([run({ toolUseId: 'P', delegateState: 'paused', title: '暂停任务' })])]}
          sessionKey="s-p-only"
        />
      </DelegateContext.Provider>,
    );
    expect(q('.cz-flow__agents-head')!.textContent).toContain('1 个子代理已暂停 0/1');
    expect(q('.cz-ss-agent.is-still')).not.toBeNull();
  });

  it('SubagentOverlay 对 resuming / paused 展示对应状态文案并保留停止按钮', () => {
    const onStop = vi.fn();
    mount(
      <SubagentOverlay
        run={run({ toolUseId: 'P', delegateState: 'paused' })}
        onClose={() => {}}
        delegates={[job({ toolUseId: 'P', state: 'paused' })]}
        onDelegateStop={onStop}
      />,
    );
    expect(q('.cz-flow__panel-head')!.textContent).toContain('已暂停，重启后续跑');
    expect(q('.cz-subdock__meta')!.textContent).toContain('已暂停，重启后续跑');
    const stopBtn = [...document.querySelectorAll<HTMLElement>('.cz-flow__head-btn')].find((b) => b.textContent?.includes('停止'))!;
    act(() => stopBtn.click());
    expect(onStop).toHaveBeenCalledWith('P', 'current');
  });
});

describe('SubagentOverlay：追加消息的多轮', () => {
  it('prevTurns + 末轮：每一轮的用户气泡都显示，末轮没有步骤时无记录提示只看末轮', () => {
    const r = run({
      status: 'done',
      prevTurns: [
        turn({ id: 'sub-D', userText: '拆组件', status: 'done', answer: '拆好了', endedAt: 2 }),
        turn({ id: 'sub-D-1', userText: '再加个测试', steer: true, status: 'done', answer: '测试加好了', endedAt: 3 }),
      ],
      turn: turn({ id: 'sub-D-2', userText: '最后改下文案', status: 'done', answer: '文案改完了', endedAt: 4 }),
    });
    mount(<SubagentOverlay run={r} onClose={() => {}} />);
    const text = document.body.textContent ?? '';
    for (const t of ['拆组件', '再加个测试', '最后改下文案', '文案改完了']) expect(text).toContain(t);
    expect(text.indexOf('拆组件')).toBeLessThan(text.indexOf('再加个测试'));
    expect(text.indexOf('再加个测试')).toBeLessThan(text.indexOf('最后改下文案'));
    expect(q('.cz-flow__no-record')?.textContent).toBe('没有其它执行过程');
    // 末轮有步骤时不再提示
    mount(<SubagentOverlay run={{ ...r, turn: { ...r.turn, steps: [{ kind: 'text', text: '过程' }] } }} onClose={() => {}} />);
    expect(q('.cz-flow__no-record')).toBeNull();
  });
});
