// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { PendingPrompt, SessionMeta, StopInfo, Turn } from '@cosyee/shared';
import { ConversationView, type ConversationViewProps } from './ConversationView';
import { fromHistory, prependHistory } from '../../core/reducer';
import { openSelect } from '../kit/selectTestUtils';
import { defaultSkillLoader, FlowMetaContext, type FlowMeta } from './flowContext';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

function makeTurn(id: string, overrides: Partial<Turn> = {}): Turn {
  const start = Date.now();
  return {
    id,
    userText: `问题 ${id}`,
    attachments: [],
    status: 'done',
    statusText: '',
    steps: [],
    answer: '',
    subagents: [],
    startedAt: start,
    endedAt: start + 1000,
    ...overrides,
  };
}

let root: Root | null = null;
let host: HTMLElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
});

async function mount(props: ConversationViewProps, flowMeta?: Partial<FlowMeta>) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  const el = flowMeta
    ? (
        <FlowMetaContext.Provider value={{ mcpServers: [], loadSkill: defaultSkillLoader, ...flowMeta }}>
          <ConversationView {...props} />
        </FlowMetaContext.Provider>
      )
    : <ConversationView {...props} />;
  await act(async () => root!.render(el));
}

describe('分段历史占位', () => {
  const gap = (seq: number) => ({ type: 'system', subtype: 'segment_unavailable', seq, reason: 'missing' });
  const question = (uuid: string) => ({ type: 'user', uuid, message: { content: uuid } });
  it('前插重叠提示仅显示一次，保持两侧消息与尾部提示的顺序', async () => {
    const latest = fromHistory([gap(1), question('后段'), gap(3)], { turnOffset: 5 });
    const state = prependHistory(latest, [question('前段'), gap(1)], 4);
    await mount({ turns: state.turns, meta: state.meta, turnOffset: state.turnOffset });
    expect(host!.querySelectorAll('.cz-flow__item')).toHaveLength(2);
    expect(host!.querySelectorAll('[role="note"][data-kind="segment-unavailable"]')).toHaveLength(2);
    expect(host!.textContent).toMatch(/前段[\s\S]*第 2 段历史不可用[\s\S]*后段[\s\S]*第 4 段历史不可用/);
  });
  it('只有占位时不需要虚构用户轮', async () => {
    const state = fromHistory([gap(0), gap(0), gap(1)]);
    await mount({ turns: state.turns, meta: state.meta });
    expect(host!.querySelector('.cz-flow__item')).toBeNull();
    expect(Array.from(host!.querySelectorAll('.cz-flow__divider--note'), n => n.textContent))
      .toEqual(['第 1 段历史不可用', '第 2 段历史不可用']);
  });
});

const interruptedStop: StopInfo = {
  kind: 'interrupted',
  state: 'stopped',
  attempts: 0,
  reason: '服务重启，这一轮没有执行完',
  at: Date.now(),
};

describe('ConversationView：StopNotice 与重启中断展示', () => {
  it('最后一轮的额度卡显示已保存的压缩模型并透传立即执行目标', async () => {
    const target = { account: 'backup', model: 'sonnet' };
    const onCompactNow = vi.fn();
    const onNeedCompactModels = vi.fn();
    const stop: StopInfo = {
      kind: 'rate_limit', state: 'waiting', attempts: 0, reason: 'limit', at: Date.now(),
      retryAt: Date.now() + 60_000, onReset: 'compact', onResetCompact: target,
    };
    await mount({
      turns: [makeTurn('t1'), makeTurn('t2', { status: 'error' })], stop, onCompactNow,
      stopHandoff: {
        onOpen: vi.fn(), onRunNow: vi.fn(), onResetAction: vi.fn(),
        compactAccounts: [{ account: 'backup', label: '备用' }], onNeedCompactModels,
        compactModelState: { account: 'backup', status: 'ready' },
        compactChoices: [{ target, label: '备用 · Sonnet' }],
      },
    });
    expect(host!.querySelectorAll('.cz-flow__stop')).toHaveLength(1);
    const item = host!.querySelector('[data-turn-id="t2"]')!;
    expect(item.querySelector('[aria-label="压缩模型"]')?.textContent).toBe('备用 · Sonnet');
    await act(async () => item.querySelector<HTMLButtonElement>('.cz-flow__stop-btn--primary')!.click());
    expect(onCompactNow).toHaveBeenCalledWith(target);
    expect(onNeedCompactModels).not.toHaveBeenCalled();
    expect(item.querySelector('[aria-label="压缩账号"]')?.textContent).toBe('备用');
    await openSelect(item.querySelector<HTMLElement>('[aria-label="压缩模型"]')!);
    expect(onNeedCompactModels.mock.calls).toEqual([['backup']]);
  });

  it('查不清是否送达：没有回合、最后一轮仍显示执行中都能处置，且只出现一条', async () => {
    const stop: StopInfo = { kind: 'fatal', reason: '上一条消息可能没有送达', attempts: 0, state: 'stopped', at: 1, undelivered: 'm1' };
    for (const turns of [[], [makeTurn('t1')], [makeTurn('t1', { status: 'running' })]]) {
      const onResolveDelivery = vi.fn();
      await mount({ turns, stop, onResolveDelivery });
      const notice = host!.querySelectorAll('.cz-flow__stop');
      expect(notice).toHaveLength(1);
      expect(notice[0]!.closest('.cz-flow__item')).toBeNull();
      await act(async () => notice[0]!.querySelector('button')!.click());
      expect(onResolveDelivery.mock.calls).toEqual([['m1', 'resend']]);
      act(() => root?.unmount());
      host?.remove();
    }
  });

  it('第一条消息缺配置没发出去：没有回合也显示原因和去处，不给重试；有回合时只在最后一轮下面显示一条', async () => {
    const stop: StopInfo = { kind: 'fatal', reason: 'Codex 账号还没有登录', attempts: 0, state: 'stopped', at: 1, setup: { need: 'login', type: 'codex', accountId: 'x1' } };
    await mount({ turns: [], stop, onRetryNow: vi.fn() });
    expect(host!.querySelector('.cz-flow__stop')?.textContent).toContain('Codex 账号还没有登录');
    expect([...host!.querySelectorAll('.cz-flow__stop button')].map((b) => b.textContent)).toEqual(['去登录']);
    act(() => root?.unmount());
    host?.remove();
    await mount({ turns: [makeTurn('t1')], stop, onRetryNow: vi.fn() });
    expect(host!.querySelectorAll('.cz-flow__stop')).toHaveLength(1);
    expect([...host!.querySelectorAll('.cz-flow__stop button')].map((b) => b.textContent)).toEqual(['去登录', '重试']);
  });

  it('最后一轮 done + interrupted stop：显示提示条与重试按钮，且该轮按「已中断」展示（不改原对象）', async () => {
    const prevTurn = makeTurn('t1', { status: 'done', answer: '上一轮回答' });
    const lastTurn = makeTurn('t2', { status: 'done', answer: '' });
    const onRetryNow = vi.fn();

    await mount({ turns: [prevTurn, lastTurn], stop: interruptedStop, onRetryNow });

    const items = host!.querySelectorAll<HTMLElement>('.cz-flow__item');
    expect(items.length).toBe(2);

    // 上一轮保持已完成，无停止提示条
    expect(items[0].querySelector('.cz-flow__turn.is-done')).not.toBeNull();
    expect(items[0].querySelector('.cz-flow__stop')).toBeNull();

    // 最后一轮展示为已中断（含「服务重启中断」），且不篡改 reducer 的 turn 对象
    expect(items[1].querySelector('.cz-flow__turn.is-interrupted')).not.toBeNull();
    expect(items[1].querySelector('.cz-flow__status-main')?.textContent).toBe('已中断');
    expect(items[1].querySelector('.cz-st-meta')?.textContent).toContain('服务重启中断');
    expect(lastTurn.status).toBe('done');
    expect(lastTurn.reason).toBeUndefined();

    // 显示停止提示条与重试按钮
    const stopEl = items[1].querySelector('.cz-flow__stop');
    expect(stopEl).not.toBeNull();
    expect(stopEl?.textContent).toContain('服务重启，这一轮没有执行完');
    const retryBtn = stopEl!.querySelector<HTMLButtonElement>('button');
    expect(retryBtn?.textContent).toBe('重试');
    await act(async () => void retryBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(onRetryNow).toHaveBeenCalledTimes(1);
  });

  it('最后一轮为 interrupted / error + interrupted stop：同样显示提示条', async () => {
    for (const status of ['interrupted', 'error'] as const) {
      const turn = makeTurn(`t-${status}`, { status, reason: '原原因' });
      await mount({ turns: [turn], stop: interruptedStop, onRetryNow: vi.fn() });
      expect(host!.querySelector('.cz-flow__stop')).not.toBeNull();
      expect(host!.querySelector(`.cz-flow__turn.is-${status}`)).not.toBeNull();
      act(() => root?.unmount());
      host?.remove();
      root = host = null;
    }
  });

  it('最后一轮仍在执行（understanding / running）+ interrupted stop：不显示提示条', async () => {
    for (const status of ['understanding', 'running'] as const) {
      const turn = makeTurn(`t-${status}`, { status, endedAt: undefined });
      await mount({ turns: [turn], stop: interruptedStop, onRetryNow: vi.fn() });
      expect(host!.querySelector('.cz-flow__stop')).toBeNull();
      expect(host!.querySelector(`.cz-flow__turn.is-${status}`)).not.toBeNull();
      act(() => root?.unmount());
      host?.remove();
      root = host = null;
    }
  });

  it('最后一轮 done + 非 interrupted stop（重连后恢复）：同样显示提示条', async () => {
    const turn = makeTurn('t-fatal', { status: 'done' });
    const fatalStop: StopInfo = {
      kind: 'fatal',
      state: 'stopped',
      attempts: 0,
      reason: 'Prompt is too long',
      at: Date.now(),
    };
    await mount({ turns: [turn], stop: fatalStop, onRetryNow: vi.fn() });
    const stopEl = host!.querySelector('.cz-flow__stop');
    expect(stopEl).not.toBeNull();
    expect(stopEl?.textContent).toContain('Prompt is too long');
    expect(host!.querySelector('.cz-flow__turn.is-done')).not.toBeNull();
  });

  it('retrying 时在上一轮结束态显示「正在自动重试」，新一轮开始后隐藏', async () => {
    const retryingStop: StopInfo = {
      kind: 'transient',
      state: 'retrying',
      attempts: 1,
      reason: '529 overloaded',
      at: Date.now(),
    };
    const t1 = makeTurn('t1', { status: 'done' });
    await mount({ turns: [t1], stop: retryingStop, onRetryNow: vi.fn() });
    expect(host!.querySelector('.cz-flow__stop.is-retrying')?.textContent).toContain('正在自动重试');

    const t2 = makeTurn('t2', { status: 'understanding', endedAt: undefined });
    await act(async () => root!.render(<ConversationView turns={[t1, t2]} stop={retryingStop} onRetryNow={vi.fn()} />));
    expect(host!.querySelector('.cz-flow__stop')).toBeNull();
  });
});

describe('ConversationView：模型切换与上下文压缩分隔提示', () => {
  it('未传 meta 时不渲染任何分隔提示', async () => {
    await mount({ turns: [makeTurn('t0'), makeTurn('t1')] });
    expect(host!.querySelectorAll('[role="separator"]')).toHaveLength(0);
  });

  it('在正确位置渲染模型切换、手动 /compact（隐藏轮）与末尾压缩（位于 footer 之前）', async () => {
    const turns = [
      makeTurn('t0', { answer: '第一轮答复' }),
      makeTurn('t1', { local: true, userText: '/compact', answer: '' }), // 隐藏轮
      makeTurn('t2', { answer: '第二轮答复' }),
      makeTurn('t3', { local: true, userText: '/compact', answer: '' }), // 末尾隐藏轮
    ];
    const meta: SessionMeta = {
      cache: [
        { id: 'm0', turn: 0, input: 100, create: 0, read: 0, rate: 0, model: 'claude-opus-4-6' },
        { id: 'm1', turn: 2, input: 100, create: 0, read: 0, rate: 0, model: 'claude-sonnet-4-6' },
      ],
      compactions: [
        {
          id: 'c1',
          turn: 1,
          trigger: 'manual',
          pre: 120_400,
          post: 18_200,
          durationMs: 9_000,
          after: 'm0',
          at: Date.now() - 60_000,
        },
        {
          id: 'c2',
          turn: 3,
          trigger: 'manual',
          pre: 80_000,
          post: null,
          durationMs: null,
          after: 'm1',
          at: Date.now(),
        },
      ],
    };

    await mount({
      turns,
      meta,
      footer: <div className="test-footer">footer</div>,
    });

    const col = host!.querySelector('.cz-flow__column')!;
    const seq = Array.from(col.children).map((el) => {
      if (el.classList.contains('cz-flow__item')) return `turn:${el.getAttribute('data-turn-id')}`;
      if (el.getAttribute('role') === 'separator') return `sep:${el.textContent}`;
      if (el.classList.contains('test-footer')) return 'footer';
      return el.className;
    });

    expect(seq).toEqual([
      'turn:t0',
      'sep:已压缩上下文 · 120k → 18k · 9 秒',
      'sep:已切换到 Sonnet 4.6',
      'turn:t2',
      'sep:已压缩上下文 · 80k',
      'footer',
    ]);
  });

  it('轮中途自动压缩只在展开的过程里显示（对应步骤之后），收起时状态行显示压缩次数', async () => {
    const tool = (id: string) => ({ kind: 'tool' as const, id, name: 'Bash', input: {}, summary: `Bash: ${id}` });
    const turns = [
      makeTurn('t0', { answer: '第一轮', steps: [tool('a'), tool('b')] }),
      makeTurn('t1', { answer: '第二轮' }),
    ];
    const meta: SessionMeta = {
      cache: [
        { id: 'm0', turn: 0, input: 100, create: 0, read: 0, rate: 0, model: 'claude-sonnet-4-6', tools: ['a'] },
        { id: 'm1', turn: 0, input: 100, create: 0, read: 0, rate: 0, model: 'claude-sonnet-4-6', tools: ['b'] },
      ],
      compactions: [
        {
          id: 'c-auto',
          turn: 0,
          trigger: 'auto',
          pre: 182_000,
          post: 24_000,
          durationMs: 12_000,
          after: 'm0',
          at: Date.now(),
        },
      ],
    };

    await mount({ turns, meta });

    const col = host!.querySelector('.cz-flow__column')!;
    // 轮间不再有分隔提示
    expect(col.querySelectorAll(':scope > [role="separator"]')).toHaveLength(0);
    const turnEl = col.querySelector('[data-turn-id="t0"] .cz-flow__turn')!;
    // 收起：不渲染压缩分隔线，状态行带上次数
    expect(turnEl.querySelectorAll('[role="separator"]')).toHaveLength(0);
    expect(turnEl.querySelector('.cz-flow__status .cz-st-meta')!.textContent).toContain('压缩 1 次');

    // 展开：分隔提示位于两个工具步骤之间
    await act(async () => {
      (turnEl.querySelector('.cz-flow__status') as HTMLButtonElement).click();
    });
    const stepsEl = turnEl.querySelector('.cz-flow__steps')!;
    const seq = Array.from(stepsEl.children).map((el) => (el.getAttribute('role') === 'separator' ? 'sep' : el.textContent?.includes('Bash: a') ? 'a' : el.textContent?.includes('Bash: b') ? 'b' : '?'));
    expect(seq).toEqual(['a', 'sep', 'b']);
    expect(stepsEl.querySelector('[role="separator"]')!.textContent).toBe('已自动压缩上下文 · 182k → 24k · 12 秒');
  });

  it('进行中的压缩轮显示「正在压缩上下文…」/「压缩 2/2：生成摘要」；compact-check 与 continue 轮渲染系统提示而非用户气泡', async () => {
    const turns = [
      makeTurn('t0', { local: true, userText: '/compact focus', status: 'understanding', statusText: '正在压缩上下文…', answer: '' }),
      makeTurn('t1', { note: 'compact-check', userText: '【压缩前清单】压缩前先做两件事', status: 'done', answer: '已整理纪要' }),
      makeTurn('t2', { local: true, userText: '/compact', status: 'running', statusText: '压缩 2/2：生成摘要', answer: '' }),
      makeTurn('t3', { note: 'continue', userText: 'The conversation was compacted at your request. Continue the task from the summary.', answer: '继续处理' }),
    ];
    await mount({ turns });

    const compacting = Array.from(host!.querySelectorAll('[data-kind="compacting"]')).map((el) => el.textContent);
    expect(compacting).toEqual(['正在压缩上下文…', '压缩 2/2：生成摘要']);

    const check = host!.querySelector('[data-kind="compact-check"]');
    expect(check?.textContent).toBe('压缩前整理纪要');
    const cont = host!.querySelector('[data-kind="continue"]');
    expect(cont?.textContent).toBe('已按模型请求压缩上下文，继续任务');
    // 不会渲染任何用户气泡
    expect(host!.querySelectorAll('.cz-flow__bubble')).toHaveLength(0);
    expect(host!.textContent).toContain('继续处理');
  });

  it('进行中的压缩轮已 compacted 或已有 steps 时不再显示「正在压缩上下文…」，未完成的仍显示', async () => {
    const turns = [
      makeTurn('t0', { local: true, userText: '/compact', status: 'running', statusText: '正在压缩上下文…', compacted: true, answer: '' }),
      makeTurn('t1', {
        local: true,
        userText: '/compact focus',
        status: 'running',
        statusText: '正在压缩上下文…',
        steps: [{ kind: 'text', text: '后台任务完成后继续输出' }],
        answer: '',
      }),
      makeTurn('t2', { local: true, userText: '/compact', status: 'understanding', statusText: '正在压缩上下文…', answer: '' }),
    ];
    await mount({ turns });

    const compacting = Array.from(host!.querySelectorAll('[data-kind="compacting"]')).map((el) => el.textContent);
    expect(compacting).toEqual(['正在压缩上下文…']);
    // t0 已 compacted 且无内容 → 被隐藏
    expect(host!.querySelector('[data-turn-id="t0"]')).toBeNull();
    // t1 已有 steps → 按普通轮渲染且无用户气泡
    expect(host!.querySelector('[data-turn-id="t1"] .cz-flow__turn')).not.toBeNull();
    expect(host!.querySelectorAll('.cz-flow__bubble')).toHaveLength(0);
    // t2 未完成且无内容 → 仍显示压缩占位
    expect(host!.querySelector('[data-turn-id="t2"] [data-kind="compacting"]')?.textContent).toBe('正在压缩上下文…');
  });

  it.each([false, true])('边界收尾：清单轮 compacted=%s 决定是否展示后续步骤', async compacted => {
    const turns = [makeTurn('check', { note: 'compact-check', status: 'running', compacted: compacted || undefined,
      steps: [{ kind: 'text', text: '执行后续步骤' }], answer: '继续工作' })];
    await mount({ turns, compression: { origin: 'manual', phase: compacted ? 'done' : 'check', startedAt: 1 } });
    expect(!!host!.querySelector('[data-turn-id="check"] .cz-flow__turn')).toBe(compacted);
    expect(host!.textContent?.includes('继续工作')).toBe(compacted);
  });

  it('idle-check 轮渲染成分隔线而非用户气泡，模型的回答照常显示', async () => {
    const turns = [
      makeTurn('t0', { userText: '正常问题', answer: '正常回答' }),
      makeTurn('t1', { note: 'idle-check', userText: '【缓存即将过期】会话已空闲约 50 分钟', answer: '无需压缩' }),
    ];
    await mount({ turns });
    expect(host!.querySelector('[data-kind="idle-check"]')?.textContent).toBe('缓存即将过期，已请模型判断是否预先压缩');
    expect(host!.textContent).not.toContain('【缓存即将过期】');
    expect(host!.textContent).toContain('无需压缩');
    expect(host!.querySelectorAll('.cz-flow__bubble')).toHaveLength(1);
  });

  it('压缩轮结束后带出了内容（CLI 自动续轮）：显示内容但不把 /compact <focus> 渲染成用户气泡', async () => {
    const turns = [
      makeTurn('t0', { userText: '正常问题', answer: '正常回答' }),
      makeTurn('t1', { local: true, userText: '/compact 目标：保留计划', answer: '续轮产出的回答' }),
    ];
    await mount({ turns });

    expect(host!.querySelectorAll('.cz-flow__bubble')).toHaveLength(1);
    expect(host!.textContent).not.toContain('/compact');
    expect(host!.textContent).toContain('续轮产出的回答');
  });
});

describe('ConversationView：助手回复下方分支（onForkAfter）', () => {
  const click = (el: Element) => act(() => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  const forkBtnOf = (turnId: string) =>
    host!.querySelector<HTMLButtonElement>(`[data-turn-id~="${turnId}"] .cz-flow__actions button[aria-label="从这条回复分支"]`);

  it('插话不提供气泡分支，也不作上一条回复的分支目标', async () => {
    const turns = [
      makeTurn('t1', { userId: 'u1', answer: '答复一' }),
      makeTurn('t2', { userId: 'u2', steer: true, answer: '答复二' }),
    ];
    await mount({ turns, onFork: vi.fn(), onForkAfter: vi.fn() });
    expect(host!.querySelectorAll('[aria-label="从这条消息之前分支"]')).toHaveLength(1);
    expect(forkBtnOf('t1')).toBeNull();
  });

  it.each([false, true])('没有用户编号的未交付轮与插话合并时，不借用后续起点（后有普通轮：%s）', async later => {
    await mount({ onForkAfter: vi.fn(), turns: [
      makeTurn('ta', { userId: 'a', answer: 'A' }),
      makeTurn('empty'),
      makeTurn('ts', { userId: 's', steer: true, answer: 'B' }),
      ...(later ? [makeTurn('tc', { userId: 'c', answer: 'C' })] : []),
    ] });
    expect(forkBtnOf('ta')).toBeNull();
    expect(forkBtnOf('empty')).not.toBeNull();
  });

  it.each([false, true])('已有回答的组经空续轮接入插话时不借用 C（插话：%s）', async steer => {
    await mount({ onForkAfter: vi.fn(), turns: [
      makeTurn('ta', { userId: 'a', answer: 'A' }),
      makeTurn('resume', { note: 'continue', answer: '' }),
      ...(steer ? [makeTurn('ts', { userId: 's', steer: true, answer: 'B' })] : []),
      makeTurn('tc', { userId: 'c', answer: 'C' }),
    ] });
    expect(!!forkBtnOf('ta')).toBe(!steer);
  });

  it('A 后还有插话及回复 B 时只允许从 B 后分支到下一轮', async () => {
    const onForkAfter = vi.fn();
    await mount({ onForkAfter, turns: [
      makeTurn('ta', { userId: 'a', answer: 'A' }),
      makeTurn('ts', { userId: 's', steer: true, answer: 'B' }),
      makeTurn('tc', { userId: 'c', answer: 'C' }),
    ] });
    expect(forkBtnOf('ta')).toBeNull();
    click(forkBtnOf('ts')!);
    click(document.querySelectorAll('.cz-menu__row')[0]!);
    expect(onForkAfter).toHaveBeenCalledWith('c', false);
  });

  it('首组取下一组首个有 userId 的 part，最后一组传 undefined', async () => {
    const onForkAfter = vi.fn();
    const turns = [
      makeTurn('t1', { userId: 'u1', answer: '答复一' }),
      makeTurn('t2', { userId: 'u2', answer: '答复二' }),
    ];
    await mount({ turns, onForkAfter });

    const b1 = forkBtnOf('t1');
    const b2 = forkBtnOf('t2');
    expect(b1).not.toBeNull();
    expect(b2).not.toBeNull();

    click(b1!);
    click(document.querySelectorAll('.cz-menu__row')[0]!);
    expect(onForkAfter).toHaveBeenLastCalledWith('u2', false);

    click(b2!);
    click(document.querySelectorAll('.cz-menu__row')[1]!);
    expect(onForkAfter).toHaveBeenLastCalledWith(undefined, true);
  });

  it('后续组都没有 userId 时不显示分支按钮，最后一组仍可分支', async () => {
    const onForkAfter = vi.fn();
    const turns = [
      makeTurn('t1', { userId: 'u1', answer: '答复一' }),
      makeTurn('t2', { answer: '答复二（无 userId）' }),
    ];
    await mount({ turns, onForkAfter });

    expect(forkBtnOf('t1')).toBeNull();
    expect(forkBtnOf('t2')).not.toBeNull();
  });
});

describe('ConversationView：分页哨兵、自动补满一屏与 prepend 滚动位置保持', () => {
  it('不渲染「加载更早消息」按钮；加载中仅在顶部显示无文字进度线，不加载时哨兵为空', async () => {
    const t1 = makeTurn('turn-1', { userId: 'u1', answer: '第二轮' });
    await mount({ turns: [t1], hasMore: true, loadingMore: false, onLoadMore: vi.fn(), turnOffset: 1 });

    expect(host!.querySelector('.cz-flow__more-btn')).toBeNull();
    expect(host!.textContent).not.toContain('加载更早消息');
    const sentinel = host!.querySelector('.cz-flow__more')!;
    expect(sentinel).not.toBeNull();
    expect(sentinel.querySelector('.cz-flow__more-bar')).toBeNull();
    expect(sentinel.getAttribute('role')).toBeNull();

    await act(async () => {
      root!.render(
        <ConversationView
          turns={[t1]}
          hasMore={true}
          loadingMore={true}
          onLoadMore={vi.fn()}
          turnOffset={1}
        />,
      );
    });
    const loadingSentinel = host!.querySelector('.cz-flow__more')!;
    expect(loadingSentinel.classList.contains('is-loading')).toBe(true);
    expect(loadingSentinel.getAttribute('role')).toBe('progressbar');
    expect(loadingSentinel.querySelector('.cz-flow__more-bar')).not.toBeNull();
    expect(loadingSentinel.textContent).toBe('');
  });

  it('首屏内容不足以产生滚动且 hasMore 时自动加载上一轮；满屏时不自动多加载', async () => {
    const origScrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
    const origClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
    let sh = 300;
    let ch = 800;
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, get: () => sh });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => ch });
    try {
      const onLoadMore = vi.fn(async () => true);
      const t2 = makeTurn('turn-2', { userId: 'u2', answer: '最新一轮' });
      await mount({ turns: [t2], hasMore: true, loadingMore: false, onLoadMore, turnOffset: 2 });
      expect(onLoadMore).toHaveBeenCalledTimes(1);

      // 补进一轮后高度仍满屏（1100 > 800 + 48）：停止继续自动加载
      sh = 1100;
      const t1 = makeTurn('turn-1', { userId: 'u1', answer: '上一轮' });
      await act(async () => {
        root!.render(
          <ConversationView
            turns={[t1, t2]}
            hasMore={true}
            loadingMore={false}
            onLoadMore={onLoadMore}
            turnOffset={1}
          />,
        );
      });
      expect(onLoadMore).toHaveBeenCalledTimes(1);
    } finally {
      if (origScrollHeight) Object.defineProperty(HTMLElement.prototype, 'scrollHeight', origScrollHeight);
      else delete (HTMLElement.prototype as { scrollHeight?: unknown }).scrollHeight;
      if (origClientHeight) Object.defineProperty(HTMLElement.prototype, 'clientHeight', origClientHeight);
      else delete (HTMLElement.prototype as { clientHeight?: unknown }).clientHeight;
    }
  });

  it('顶部哨兵初始即命中（无需等待下一帧）并触发加载，prepend 后按 scrollHeight 增量补偿 scrollTop 不跳动', async () => {
    let ioCb: IntersectionObserverCallback | null = null;
    const origIO = globalThis.IntersectionObserver;
    class FakeIO {
      constructor(cb: IntersectionObserverCallback) { ioCb = cb; }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    globalThis.IntersectionObserver = FakeIO as unknown as typeof IntersectionObserver;
    try {
      const onLoadMore = vi.fn(async () => true);
      const t1 = makeTurn('turn-1', { userId: 'u1', answer: '第二轮' });
      await mount({ turns: [t1], hasMore: true, loadingMore: false, onLoadMore, turnOffset: 1 });

      const sc = host!.querySelector<HTMLDivElement>('.cz-flow__scroll')!;
      let sh = 1000;
      Object.defineProperty(sc, 'scrollHeight', { configurable: true, get: () => sh });
      Object.defineProperty(sc, 'clientHeight', { configurable: true, get: () => 500 });
      sc.scrollTop = 120;

      // 直接触发初始 IntersectionObserver 回调（不延后一帧），应立即调用 onLoadMore
      expect(ioCb).not.toBeNull();
      await act(async () => {
        ioCb!([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
      });
      expect(onLoadMore).toHaveBeenCalledTimes(1);

      // 模拟更早一页回来：总高度增加 600px，同时 prepend turn-0
      sh = 1600;
      const t0 = makeTurn('turn-0', { userId: 'u0', answer: '第一轮' });
      await act(async () => {
        root!.render(
          <ConversationView
            turns={[t0, t1]}
            hasMore={false}
            loadingMore={false}
            onLoadMore={onLoadMore}
            turnOffset={0}
          />,
        );
      });

      expect(sc.scrollTop).toBe(720);
    } finally {
      globalThis.IntersectionObserver = origIO;
    }
  });
});

describe('ConversationView：流内 PromptBlock（意图确认与计划审批）', () => {
  const intentStep = (id: string, understanding: string, result?: string) => ({
    kind: 'tool' as const,
    id,
    name: 'mcp__cosyee__confirm_intent',
    input: { understanding },
    summary: 'confirm_intent',
    ...(result !== undefined ? { result: { content: result, isError: false } } : {}),
  });

  const planStep = (id: string, plan: string, result?: string) => ({
    kind: 'tool' as const,
    id,
    name: 'ExitPlanMode',
    input: { plan },
    summary: 'ExitPlanMode',
    ...(result !== undefined ? { result: { content: result, isError: false } } : {}),
  });

  it.each(['intent', 'plan'])('%s 正文划词携带工具 ID，打开及取消回复通知上层', async (kind) => {
    const onTranslate = vi.fn();
    const onReply = vi.fn();
    const onReplyOpenChange = vi.fn();
    const step = kind === 'intent' ? intentStep('tu', '正文') : planStep('tu', '正文');
    await mount({ turns: [makeTurn('t1', { steps: [step] })], onReply, onTranslate, onReplyOpenChange });
    await act(async () => host!.querySelector<HTMLButtonElement>('.cz-flow__status')!.click());
    const select = () => {
      const range = document.createRange();
      range.selectNodeContents(host!.querySelector('.cz-prompt-block__md p')!);
      range.getClientRects = () => [] as unknown as DOMRectList;
      range.getBoundingClientRect = () => new DOMRect();
      window.getSelection()!.removeAllRanges();
      window.getSelection()!.addRange(range);
      act(() => { document.dispatchEvent(new KeyboardEvent('keyup', { key: 'Shift' })); });
      return Array.from(document.querySelectorAll<HTMLButtonElement>('.cz-sel__btn'));
    };
    const buttons = select();
    expect(buttons.map((b) => b.textContent)).toEqual(['复制', '翻译', '回复']);
    act(() => buttons[1].click());
    expect(onTranslate).toHaveBeenCalledWith(expect.objectContaining({ turnId: 't1', toolUseId: 'tu', exact: '正文' }));
    const reply = select()[2];
    act(() => reply.click());
    expect(onReplyOpenChange).toHaveBeenLastCalledWith(true);
    act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
    expect(onReplyOpenChange).toHaveBeenLastCalledWith(false);
    const reopen = select()[2];
    act(() => reopen.click());
    const input = document.querySelector<HTMLTextAreaElement>('.cz-sel__input')!;
    input.value = kind === 'intent' ? '我的意见' : '';
    act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    expect(onReply).toHaveBeenCalledWith('正文', input.value, expect.objectContaining({ toolUseId: 'tu' }));
    expect(onReplyOpenChange).toHaveBeenLastCalledWith(false);
  });

  it('点击引用展开旧轮及卡片，卡片与答复同文时译文分别挂载', async () => {
    const source = { msgId: 't1', toolUseId: 'tu', exact: '同文' };
    const scroll = vi.fn();
    const original = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scroll;
    try {
      await mount({
        turns: [
          makeTurn('t1', { answer: '同文', steps: [intentStep('tu', '同文', 'confirmed：ok')] }),
          makeTurn('t2', { userText: '> 同文\n\n意见' }),
        ],
        replies: { t2: [source] },
        translations: [source, { msgId: 't1', exact: '同文' }].map((s, i) => ({
          source: s, key: String(i), entry: { ...s, id: String(i), lang: 'en', at: i, text: '译文' + i },
        })),
        translationActions: { retry: vi.fn(), remove: vi.fn() },
      });
      expect(host!.querySelector('.cz-prompt-block__md')).toBeNull();
      expect(host!.querySelector('.cz-flow__answer')?.textContent).not.toContain('译文0');
      await act(async () => host!.querySelector<HTMLElement>('.cz-flow__quote')!.click());
      await act(async () => { await new Promise(requestAnimationFrame); });
      const card = host!.querySelector('.cz-flow__steps .cz-prompt-block__md');
      expect(card?.querySelector('[data-cz-translation]')?.textContent).toContain('译文0');
      expect(host!.querySelector('.cz-flow__answer [data-cz-translation]')?.textContent).toContain('译文1');
      expect(scroll.mock.instances.some((el) => card?.contains(el))).toBe(true);
    } finally {
      HTMLElement.prototype.scrollIntoView = original;
    }
  });

  it('待处理意图确认：按 toolUseId 挂载 PromptBlock 取代工具行、带流光、强制展开轮次', async () => {
    const prompt: PendingPrompt = {
      kind: 'intent',
      id: 'p_intent',
      toolUseId: 'tu_i1',
      at: 1,
      understanding: '先把审批搬进会话流',
      seconds: 60,
      deadline: Date.now() + 60_000,
      held: false,
    };
    const turn = makeTurn('t1', {
      status: 'running',
      endedAt: undefined,
      steps: [intentStep('tu_i1', '先把审批搬进会话流')],
    });
    await mount(
      { turns: [turn] },
      { pendingPrompts: new Map([['tu_i1', prompt]]) },
    );

    const block = host!.querySelector<HTMLElement>('.cz-prompt-block[data-tool-use-id="tu_i1"]');
    expect(block).not.toBeNull();
    expect(block!.querySelector('.cz-beam.is-on')).not.toBeNull();
    expect(block!.textContent).toContain('意图识别');
    expect(block!.textContent).toContain('先把审批搬进会话流');
    // 不再渲染通用工具行
    expect(host!.querySelector('.cz-tool')).toBeNull();
  });

  it('重启前未确认的计划（stale）显示「重启前未确认」且无流光', async () => {
    const prompt: PendingPrompt = {
      kind: 'plan',
      id: 'p_stale',
      toolUseId: 'tu_p_stale',
      at: 1,
      plan: '# 重启前计划',
      stale: true,
    };
    const turn = makeTurn('t1', {
      steps: [planStep('tu_p_stale', '# 重启前计划')],
    });
    await mount(
      { turns: [turn] },
      { pendingPrompts: new Map([['tu_p_stale', prompt]]) },
    );

    const block = host!.querySelector<HTMLElement>('.cz-prompt-block[data-tool-use-id="tu_p_stale"]');
    expect(block).not.toBeNull();
    expect(block!.classList.contains('is-on')).toBe(false);
    expect(block!.textContent).toContain('重启前未确认');
    expect(block!.querySelector('.cz-prompt-block__title')?.textContent).toBe('执行计划');
    expect(block!.textContent).toContain('重启前计划');
  });

  it('意图确认各结果状态：已确认 / 超时自动确认 / 已纠正（纠正意见只在块底出现一次）', async () => {
    const turn = makeTurn('t1', {
      steps: [
        intentStep('tu_c1', '理解一', 'confirmed：用户已确认你的理解，开始执行。'),
        intentStep('tu_c2', '理解二', 'timeout：用户未在限定时间内提出异议，视为确认，开始执行。'),
        intentStep('tu_c3', '理解三', 'corrected：改用方案 B 而不是 A'),
      ],
    });
    await mount({ turns: [turn] });

    // 点击展开轮次查看全部三个块（最后一轮已处理块默认展开）
    await act(async () => {
      host!.querySelector<HTMLButtonElement>('.cz-flow__status')!.click();
    });

    const b1 = host!.querySelector('[data-tool-use-id="tu_c1"]')!;
    const b2 = host!.querySelector('[data-tool-use-id="tu_c2"]')!;
    const b3 = host!.querySelector('[data-tool-use-id="tu_c3"]')!;
    expect(b1.textContent).toContain('已确认');
    expect(b2.textContent).toContain('超时自动确认');
    expect(b3.textContent).toContain('已纠正');
    expect(b3.querySelector('.cz-prompt-block__note')?.textContent).toContain('改用方案 B 而不是 A');
    // 纠正意见只出现一次
    expect(b3.textContent!.split('改用方案 B 而不是 A').length - 1).toBe(1);
  });

  it('计划结果状态：超时自动批准（planBrief.auto 匹配 toolUseId）、不匹配退化为已批准、打回修改、已转新会话执行', async () => {
    const tAuto = makeTurn('t1', {
      steps: [
        planStep('tu_auto', '# 计划 A', 'User has approved your plan. You can now start coding.'),
        planStep('tu_other', '# 计划 B', 'User has approved your plan. You can now start coding.'),
        planStep('tu_rev', '# 计划 C', 'User rejected the plan: 补上单元测试'),
        planStep('tu_ho', '# 计划 D', 'Interrupted by user'),
      ],
    });
    await mount(
      { turns: [tAuto] },
      {
        planBrief: { status: 'approved', toolUseId: 'tu_auto', at: 100, auto: true },
        planHandoffs: [{ toolUseId: 'tu_ho', to: '22222222-2222-4222-8222-222222222222' }],
      },
    );

    await act(async () => {
      host!.querySelector<HTMLButtonElement>('.cz-flow__status')!.click();
    });

    expect(host!.querySelector('[data-tool-use-id="tu_auto"]')?.textContent).toContain('超时自动批准');
    expect(host!.querySelector('[data-tool-use-id="tu_other"]')?.textContent).toContain('已批准');
    expect(host!.querySelector('[data-tool-use-id="tu_other"]')?.textContent).not.toContain('超时自动批准');
    const rev = host!.querySelector('[data-tool-use-id="tu_rev"]')!;
    expect(rev.textContent).toContain('已打回修改');
    expect(rev.querySelector('.cz-prompt-block__note')?.textContent).toContain('补上单元测试');
    expect(host!.querySelector('[data-tool-use-id="tu_ho"]')?.textContent).toContain('已转新会话执行');
  });

  it('非最后一轮默认折叠成一行头部；轮次收起时下方显示块头，点击后原地展开块、不展开轮次', async () => {
    const t1 = makeTurn('t1', {
      answer: '第一轮答复',
      steps: [intentStep('tu_old', '旧轮次的理解内容', 'confirmed：ok')],
    });
    const t2 = makeTurn('t2', {
      answer: '第二轮答复',
      steps: [intentStep('tu_new', '最后一轮的理解内容', 'confirmed：ok')],
    });
    await mount({ turns: [t1, t2] });

    // t1 收起时仍能看到一行折叠块头
    const t1Wrap = host!.querySelector('[data-turn-id="t1"]')!;
    const collapsedHead = t1Wrap.querySelector<HTMLButtonElement>('.cz-prompt-block.is-folded .cz-prompt-block__head');
    expect(collapsedHead).not.toBeNull();
    expect(collapsedHead!.textContent).toContain('意图识别');
    expect(collapsedHead!.textContent).toContain('已确认');
    expect(t1Wrap.textContent).not.toContain('旧轮次的理解内容');

    // 点击收起态的块头 → 块原地展开，轮次保持收起（不插入全部步骤、视口不被贴底带走）
    await act(async () => {
      collapsedHead!.click();
    });
    expect(t1Wrap.textContent).toContain('旧轮次的理解内容');
    expect(t1Wrap.querySelector('.cz-flow__steps')).toBeNull();
    expect(t1Wrap.querySelector('.cz-flow__status')!.getAttribute('aria-expanded')).toBe('false');

    // 再点一次收起
    await act(async () => {
      t1Wrap.querySelector<HTMLButtonElement>('.cz-prompt-block__head')!.click();
    });
    expect(t1Wrap.textContent).not.toContain('旧轮次的理解内容');

    // 原地展开后再展开整轮，展开区里的块也保持展开
    await act(async () => {
      t1Wrap.querySelector<HTMLButtonElement>('.cz-prompt-block__head')!.click();
    });
    await act(async () => {
      t1Wrap.querySelector<HTMLButtonElement>('.cz-flow__status')!.click();
    });
    expect(t1Wrap.querySelector('.cz-flow__steps')).not.toBeNull();
    expect(t1Wrap.textContent).toContain('旧轮次的理解内容');

    // t2（最后一轮）展开轮次后，已处理块默认保持展开
    const t2Wrap = host!.querySelector('[data-turn-id="t2"]')!;
    await act(async () => {
      t2Wrap.querySelector<HTMLButtonElement>('.cz-flow__status')!.click();
    });
    expect(t2Wrap.textContent).toContain('最后一轮的理解内容');
  });
});
