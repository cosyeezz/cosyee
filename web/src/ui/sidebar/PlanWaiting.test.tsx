// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { PlanStatus, SessionSummary } from '@cosyee/shared';
import { PinnedRail } from './PinnedRail';
import { SessionRow } from './SessionRow';
import { SessionCardProvider, COLD_DELAY_MS } from './SessionCard';
import { SessionDetailContext, clearSessionDetailCache } from './sessionDetail';
import { SessionHeader, formatWaitingLine } from '../header/SessionHeader';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;

function mount(node: JSX.Element) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(node));
  return host;
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
  clearSessionDetailCache();
  vi.useRealTimers();
});

const mkSession = (id: string, over: Partial<SessionSummary> = {}): SessionSummary => ({
  phase: 'idle',
  id,
  cwd: '/w',
  title: `会话 ${id}`,
  lastActiveAt: Date.now(),
  dot: null,
  pinned: null,
  ...over,
});

describe('计划标记四态与等待后台点', () => {
  it('SessionRow 渲染计划四态标记（含 title、class 与 handoff 小箭头）', () => {
    const cases: { status: PlanStatus; title: string; arrow: boolean }[] = [
      { status: 'pending', title: '计划：待审批', arrow: false },
      { status: 'approved', title: '计划：已执行', arrow: false },
      { status: 'handoff', title: '计划：已转新会话执行', arrow: true },
      { status: 'dropped', title: '计划：未执行', arrow: false },
    ];
    const el = mount(
      <div>
        {cases.map((c) => (
          <SessionRow
            key={c.status}
            session={mkSession(c.status, { plan: { status: c.status, at: 1 } })}
            active={false}
            now={Date.now()}
            onSelect={() => {}}
            onTogglePin={() => {}}
            onDelete={() => {}}
          />
        ))}
      </div>,
    );
    for (const c of cases) {
      const mark = el.querySelector<HTMLElement>(`.cz-plan-mark[data-plan-status="${c.status}"]`);
      expect(mark, c.status).not.toBeNull();
      expect(mark!.className).toContain(`cz-plan-mark--${c.status}`);
      expect(mark!.getAttribute('title')).toBe(c.title);
      expect(mark!.querySelector('.icon-plan')).not.toBeNull();
      expect(mark!.querySelector('.cz-plan-mark__arrow') !== null).toBe(c.arrow);
    }
  });

  it('SessionRow 等待后台状态（data-state=waiting）禁用删除，persistent>0 显示常驻任务图标', () => {
    const el = mount(
      <SessionRow
        session={mkSession('w1', { dot: 'waiting', running: true, persistent: 2 })}
        active={false}
        now={Date.now()}
        onSelect={() => {}}
        onTogglePin={() => {}}
        onDelete={() => {}}
      />,
    );
    const avatar = el.querySelector('.ui-session-avatar')!;
    expect(avatar.getAttribute('role')).toBe('img');
    expect(avatar.getAttribute('data-state')).toBe('waiting');
    expect(el.querySelector('.cz-sidebar__dot')).toBeNull();
    const persistent = el.querySelector('.cz-sidebar__persistent');
    expect(persistent).not.toBeNull();
    expect(persistent!.getAttribute('title')).toContain('2');
    act(() => el.querySelector<HTMLButtonElement>('button[aria-label="更多操作"]')!.click());
    const del = [...document.querySelectorAll<HTMLElement>('.cz-menu__row')].find((r) => r.textContent?.includes('删除会话'));
    expect(del).toBeTruthy();
    expect(del!.getAttribute('aria-disabled')).toBe('true');
  });

  it('PinnedRail 渲染等待后台头像状态、计划标记与悬停提示', () => {
    const el = mount(
      <PinnedRail
        open
        pinned={[
          mkSession('p1', {
            title: '重构任务',
            dot: 'waiting',
            pinned: 'manual',
            plan: { status: 'handoff', handoffTo: 'p2', at: 1 },
          }),
        ]}
        workspaces={[]}
        currentSessionId={null}
        onSelectSession={() => {}}
      />,
    );
    const avatar = el.querySelector('.cz-prail__btn .ui-session-avatar')!;
    expect(avatar.getAttribute('data-state')).toBe('waiting');
    expect(el.querySelector('.cz-prail__dot')).toBeNull();
    const mark = el.querySelector('.cz-prail__plan');
    expect(mark).not.toBeNull();
    expect(mark!.getAttribute('title')).toBe('计划：已转新会话执行');
    const btn = el.querySelector<HTMLButtonElement>('.cz-prail__btn');
    expect(btn!.getAttribute('title')).toContain('等待后台');
    expect(btn!.getAttribute('title')).toContain('计划：已转新会话执行');
    expect(btn!.getAttribute('aria-label')).toContain('重构任务');
    expect(btn!.getAttribute('aria-label')).toContain('等待后台');
  });

  it('SessionCard 状态行显示等待后台状态、引擎信息与计划状态文案', async () => {
    vi.useFakeTimers();
    const loader = vi.fn(async () => ({
      createdAt: null,
      lastMessageAt: null,
      userMessages: 1,
      toolCalls: 0,
      firstPrompt: null,
      lastPrompt: null,
      lastReply: null,
      model: null,
      branch: null,
      contextTokens: null,
    }));
    const el = mount(
      <SessionDetailContext.Provider value={loader}>
        <SessionCardProvider placement="side" workspaces={[]}>
          <SessionRow
            session={mkSession('c1', {
              engine: 'codex',
              dot: 'waiting',
              plan: { status: 'pending', at: 1 },
              persistent: 1,
            })}
            active={false}
            now={Date.now()}
            onSelect={() => {}}
            onTogglePin={() => {}}
            onDelete={() => {}}
          />
        </SessionCardProvider>
      </SessionDetailContext.Provider>,
    );
    const btn = el.querySelector<HTMLButtonElement>('.cz-sidebar__row-main')!;
    act(() => {
      const ev = new MouseEvent('pointerover', { bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'pointerType', { value: 'mouse' });
      btn.dispatchEvent(ev);
    });
    await act(async () => {
      vi.advanceTimersByTime(COLD_DELAY_MS + 20);
      await Promise.resolve();
    });
    const card = document.body.querySelector('.cz-scard');
    expect(card).not.toBeNull();
    expect(card!.querySelector('.cz-scard__dot--waiting')).not.toBeNull();
    expect(card!.textContent).toContain('Codex');
    expect(card!.textContent).toContain('等待后台');
    expect(card!.textContent).toContain('计划：待审批');
    expect(card!.textContent).toContain('1 个任务');
  });

  it('SessionHeader 格式化并显示等待后台明细（0 项省略）', () => {
    expect(formatWaitingLine({ delegates: 2, awaited: 1, queued: 1 })).toBe('等待后台 · 2 个委派 · 1 个子代理 · 排队 1 条');
    expect(formatWaitingLine({ delegates: 0, awaited: 1, queued: 0 })).toBe('等待后台 · 1 个子代理');
    expect(formatWaitingLine({ delegates: 0, awaited: 0, queued: 0 })).toBe('等待后台');

    const el = mount(
      <SessionHeader
        title="主会话"
        cwd="/w"
        branch="main"
        waiting={{ delegates: 2, awaited: 0, queued: 1 }}
        onRename={() => {}}
      />,
    );
    const waitingEl = el.querySelector('.cz-header__waiting');
    expect(waitingEl).not.toBeNull();
    expect(waitingEl!.textContent).toBe('等待后台 · 2 个委派 · 排队 1 条');
  });
});
