// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { SessionSummary } from '@cosyee/shared';
import { PinnedRail } from './PinnedRail';
import { SessionRow, type SessionRowProps } from './SessionRow';
import { SessionAvatar, SessionPortrait } from '../kit/SessionAvatar';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
});

const ENGINES = [
  ['claude', 'Claude'],
  ['agy', 'Agy'],
  ['pi', 'Pi'],
  ['codex', 'Codex'],
] as const;
const ALL_ENGINES = [
  ...ENGINES,
  ['kirocli', 'Kiro'],
  ['codebuddy', 'CodeBuddy'],
  ['dsh', 'DSH'],
] as const;
const STATES = [
  ['idle', '空闲'],
  ['attention', '需要你处理'],
  ['waiting', '等待后台'],
  ['running', '执行中'],
  ['error', '出错停下，待处理'],
  ['retry', '等待自动重试'],
  ['unread', '有新回复'],
] as const;
const RAIL_STATE_TEXT: Record<(typeof STATES)[number][0], string> = {
  idle: '空闲', attention: '需要处理', waiting: '等待后台', running: '执行中',
  error: '出错待处理', retry: '等待自动重试', unread: '有新回复',
};

const mk = (id: string, title: string, over: Partial<SessionSummary> = {}): SessionSummary => ({
  phase: 'idle',
  id, cwd: '/w', title, lastActiveAt: Date.now(), dot: null, pinned: null, ...over,
});

function mount(node: JSX.Element) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(node));
  return host;
}

const rowProps = (session: SessionSummary, over: Partial<SessionRowProps> = {}): SessionRowProps => ({
  session, active: false, now: session.lastActiveAt, onSelect: () => {}, onTogglePin: () => {}, onDelete: () => {}, ...over,
});

describe('SessionPortrait 常态立绘', () => {
  it('七个引擎只取 idle，缺省、未知和原型名回退 Claude，不提供状态或交互语义', () => {
    const el = mount(
      <div>
        {ALL_ENGINES.map(([engine]) => <SessionPortrait key={engine} engine={engine} size={36} />)}
        <SessionPortrait size={36} />
        <SessionPortrait engine={'unknown' as SessionSummary['engine']} size={36} />
        <SessionPortrait engine={'toString' as SessionSummary['engine']} size={36} />
      </div>,
    );
    const images = [...el.querySelectorAll<HTMLImageElement>('img.ui-session-portrait')];
    expect(images).toHaveLength(ALL_ENGINES.length + 3);
    images.forEach((img, i) => {
      const engine = ALL_ENGINES[i]?.[0] ?? 'claude';
      expect(img.dataset.engine).toBe(engine);
      expect(img.getAttribute('src')).toContain(`portraits/${engine}/idle.svg`);
      expect([img.width, img.height]).toEqual([36, 36]);
      expect(img.getAttribute('alt')).toBe('');
      expect(img.getAttribute('aria-hidden')).toBe('true');
      expect(img.draggable).toBe(false);
      expect(img.tabIndex).toBe(-1);
    });
    expect(el.querySelector('.ui-session-avatar, .corner, [data-state], [aria-label], [role], [title], [style]')).toBeNull();
  });
});

describe('会话行与置顶栏头像', () => {
  it('SessionRow 覆盖四种引擎 × 七种状态：头像可访问名含引擎与状态，无旧状态点或类型胶囊', () => {
    const rows = ENGINES.flatMap(([engine, engineLabel]) =>
      STATES.map(([state, stateLabel]) => {
        const session = mk(`${engine}-${state}`, `${engineLabel}-${state}`, { engine, dot: state === 'idle' ? null : state });
        return { engine, engineLabel, state, stateLabel, session };
      }),
    );
    const el = mount(
      <div>
        {rows.map(({ session }) => <SessionRow key={session.id} {...rowProps(session)} />)}
      </div>,
    );
    const items = [...el.querySelectorAll('.cz-sidebar__row')];
    expect(items).toHaveLength(ENGINES.length * STATES.length);
    rows.forEach(({ engine, engineLabel, state, stateLabel }, i) => {
      const item = items[i]!;
      const avatar = item.querySelector<HTMLSpanElement>('.ui-session-avatar');
      expect(avatar, `${engine}/${state}`).not.toBeNull();
      expect(item.querySelectorAll('.ui-session-avatar')).toHaveLength(1);
      expect(avatar!.getAttribute('role')).toBe('img');
      expect(avatar!.getAttribute('data-engine')).toBe(engine);
      expect(avatar!.getAttribute('data-state')).toBe(state);
      const portrait = avatar!.firstElementChild as HTMLImageElement | null;
      expect(portrait?.tagName.toLowerCase(), `${engine}/${state}`).toBe('img');
      expect(portrait!.classList.contains('portrait')).toBe(true);
      expect(portrait!.getAttribute('src')).toContain(`portraits/${engine}/${state}`);
      expect(portrait!.getAttribute('width')).toBe('28');
      expect(portrait!.getAttribute('height')).toBe('28');
      if (state === 'idle') {
        expect(avatar!.querySelector('.corner')).toBeNull();
      } else {
        expect(avatar!.querySelectorAll('.corner')).toHaveLength(1);
        const signal = avatar!.querySelectorAll<HTMLImageElement>('.corner .signal');
        expect(signal, `${engine}/${state}`).toHaveLength(1);
        expect(signal[0]!.getAttribute('src')).toContain(`portraits/mark/${state}`);
        expect(avatar!.querySelectorAll('.corner .beat')).toHaveLength(state === 'running' ? 2 : 0);
      }
      const label = avatar!.getAttribute('aria-label') ?? '';
      expect(label).toContain(engineLabel);
      expect(label).toContain(stateLabel);
      // 头像在标题与副标题最左侧
      expect(item.querySelector('.cz-sidebar__row-main')!.firstElementChild).toBe(avatar);
      expect(item.querySelector('.cz-sidebar__dot, .cz-sidebar__dot-slot, .cz-sidebar__engine, .ui-badge')).toBeNull();
    });
  });

  it('SessionRow 按 s.engine ?? s.config?.engine ?? claude 回退，缺失或异常类型回退 Claude', () => {
    const sessions = [
      mk('fallback-claude', '缺省', { dot: 'running' }),
      mk('from-config', '配置引擎', { config: { model: 'x', effort: 'high', engine: 'codex' } }),
      mk('engine-wins', '行引擎优先', { engine: 'agy', config: { model: 'x', effort: 'high', engine: 'pi' } }),
      mk('bad-engine', '异常类型', { engine: 'unknown' as SessionSummary['engine'] }),
      mk('bad-config-engine', '异常配置', { config: { model: 'x', effort: 'high', engine: 'unknown' as SessionSummary['engine'] } }),
    ];
    const el = mount(<div>{sessions.map((session) => <SessionRow key={session.id} {...rowProps(session)} />)}</div>);
    const avatars = [...el.querySelectorAll<HTMLSpanElement>('.cz-sidebar__row .ui-session-avatar')];
    expect(avatars.map((a) => a.getAttribute('data-engine'))).toEqual(['claude', 'codex', 'agy', 'claude', 'claude']);
    expect(avatars.map((a) => a.getAttribute('data-state'))).toEqual(['running', 'idle', 'idle', 'idle', 'idle']);
    expect(avatars[3]!.getAttribute('aria-label')).toContain('Claude');
    expect(avatars[4]!.getAttribute('aria-label')).toContain('Claude');
    expect(el.querySelector('.cz-sidebar__engine')).toBeNull();
  });

  it('SessionRow 保留标记、副标题、常驻任务、时间与菜单，null 状态为空闲', () => {
    const session = mk('keep', '保留标记', {
      engine: 'pi',
      peer: { machine: 'mac-mini', sessionId: 'r1', title: '远端' },
      talk: true,
      plan: { status: 'pending', at: 1 },
      persistent: 2,
      dot: null,
      config: { model: 'x', effort: 'high' },
    });
    const onSelect = vi.fn();
    const el = mount(<SessionRow {...rowProps(session, { onSelect })} now={session.lastActiveAt} />);
    const avatar = el.querySelector<HTMLSpanElement>('.ui-session-avatar')!;
    expect(avatar.getAttribute('data-engine')).toBe('pi');
    expect(avatar.getAttribute('data-state')).toBe('idle');
    expect(avatar.getAttribute('aria-label')).toContain('Pi');
    expect(avatar.getAttribute('aria-label')).toContain('空闲');
    // 保留其它标记：跨机 → 互动 → 计划；标题后没有类型胶囊
    const head = el.querySelector('.cz-sidebar__row-head')!;
    expect([...head.querySelectorAll('.cz-sidebar__mark')].map((m) => m.getAttribute('aria-label'))).toEqual(['跨机会话', '互动会话']);
    expect(head.querySelector('.cz-plan-mark')).not.toBeNull();
    expect(head.querySelector('.ui-badge, .cz-sidebar__engine')).toBeNull();
    expect(head.querySelector('.cz-sidebar__row-title')!.textContent).toBe('保留标记');
    expect(el.querySelector('.cz-sidebar__row-sub')!.textContent).toBe('mac-mini');
    expect(el.querySelector('.cz-sidebar__persistent')).not.toBeNull();
    expect(el.querySelector('.cz-sidebar__row-time')!.textContent).toBeTruthy();
    const main = el.querySelector<HTMLButtonElement>('.cz-sidebar__row-main')!;
    act(() => main.click());
    expect(onSelect).toHaveBeenCalledWith('keep');
    // 操作菜单仍可打开
    act(() => el.querySelector<HTMLButtonElement>('button[aria-label="更多操作"]')!.click());
    expect(document.querySelector('.cz-menu')?.textContent).toContain('置顶');
  });

  it('PinnedRail 收起栏使用小一档头像，保留完整行名称与引擎/状态可访问名，无旧点', () => {
    const pinned = [
      mk('p1', '修登录', { engine: 'pi', dot: 'running', pinned: 'manual' }),
      mk('p2', '等后台', { config: { model: 'x', effort: 'high', engine: 'codex' }, dot: 'waiting', pinned: 'auto' }),
      mk('p3', '', { engine: 'agy', dot: null, pinned: 'auto' }),
    ];
    const el = mount(
      <PinnedRail open pinned={pinned} workspaces={[]} currentSessionId="p1" onSelectSession={() => {}} />,
    );
    const btns = [...el.querySelectorAll<HTMLButtonElement>('.cz-prail__btn')];
    expect(btns).toHaveLength(3);
    const avatars = btns.map((b) => b.querySelector<HTMLSpanElement>('.ui-session-avatar')!);
    expect(avatars.map((a) => a.getAttribute('data-engine'))).toEqual(['pi', 'codex', 'agy']);
    expect(avatars.map((a) => a.getAttribute('data-state'))).toEqual(['running', 'waiting', 'idle']);
    expect(avatars.every((a) => a.classList.contains('is-compact'))).toBe(true);
    avatars.forEach((avatar) => {
      const portrait = avatar.firstElementChild as HTMLImageElement | null;
      const engine = avatar.getAttribute('data-engine');
      const state = avatar.getAttribute('data-state');
      expect(portrait?.tagName.toLowerCase()).toBe('img');
      expect(portrait!.classList.contains('portrait')).toBe(true);
      expect(portrait!.getAttribute('src')).toContain(`portraits/${engine}/${state}`);
      expect(portrait!.getAttribute('width')).toBe('22');
      expect(portrait!.getAttribute('height')).toBe('22');
      if (state === 'idle') {
        expect(avatar.querySelector('.corner')).toBeNull();
      } else {
        expect(avatar.querySelectorAll('.corner')).toHaveLength(1);
        const signal = avatar.querySelectorAll<HTMLImageElement>('.corner .signal');
        expect(signal).toHaveLength(1);
        expect(signal[0]!.getAttribute('src')).toContain(`portraits/mark/${state}`);
        expect(avatar.querySelectorAll('.corner .beat')).toHaveLength(state === 'running' ? 2 : 0);
      }
    });
    expect(btns[0]!.getAttribute('aria-label')).toContain('修登录');
    expect(btns[0]!.getAttribute('aria-label')).toContain('Pi');
    expect(btns[0]!.getAttribute('aria-label')).toContain('执行中');
    expect(btns[1]!.getAttribute('aria-label')).toContain('等后台');
    expect(btns[1]!.getAttribute('aria-label')).toContain('Codex');
    expect(btns[1]!.getAttribute('aria-label')).toContain('等待后台');
    // 行名称始终保留在按钮可访问名与标题节点里（极窄时靠样式隐藏）
    expect(btns.map((b) => b.querySelector('.cz-prail__title')!.textContent)).toEqual(['修登录', '等后台', '新会话']);
    expect(el.querySelector('.cz-prail__dot')).toBeNull();
  });

  it('PinnedRail 覆盖四种引擎 × 七种状态：收起头像与按钮可访问名都含行名、引擎与状态', () => {
    const rows = ENGINES.flatMap(([engine, engineLabel]) =>
      STATES.map(([state, stateLabel]) => ({
        engine, engineLabel, state, stateLabel,
        session: mk(`${engine}-${state}`, `${engineLabel}-${state}`, {
          engine,
          dot: state === 'idle' ? null : state,
          pinned: 'manual',
        }),
      })),
    );
    const el = mount(
      <PinnedRail
        open
        pinned={rows.map(({ session }) => session)}
        workspaces={[]}
        currentSessionId={null}
        onSelectSession={() => {}}
      />,
    );
    const btns = [...el.querySelectorAll<HTMLButtonElement>('.cz-prail__btn')];
    expect(btns).toHaveLength(ENGINES.length * STATES.length);
    rows.forEach(({ engine, engineLabel, state, stateLabel, session }, i) => {
      const btn = btns[i]!;
      const avatar = btn.querySelector<HTMLSpanElement>('.ui-session-avatar');
      expect(avatar, `${engine}/${state}`).not.toBeNull();
      expect(avatar!.getAttribute('role')).toBe('img');
      expect(avatar!.getAttribute('data-engine')).toBe(engine);
      expect(avatar!.getAttribute('data-state')).toBe(state);
      expect(avatar!.classList.contains('is-compact')).toBe(true);
      const avatarLabel = avatar!.getAttribute('aria-label') ?? '';
      expect(avatarLabel).toContain(engineLabel);
      expect(avatarLabel).toContain(stateLabel);
      const railState = RAIL_STATE_TEXT[state];
      const label = btn.getAttribute('aria-label') ?? '';
      expect(label).toContain(session.title);
      expect(label).toContain(engineLabel);
      expect(label).toContain(railState);
      expect(btn.getAttribute('title')).toContain(session.title);
      expect(btn.getAttribute('title')).toContain(engineLabel);
      expect(btn.getAttribute('title')).toContain(railState);
    });
    expect(el.querySelector('.ui-badge, .cz-sidebar__engine, .cz-prail__dot')).toBeNull();
  });

  it('PinnedRail 无效引擎回退 Claude 头像', () => {
    const el = mount(
      <PinnedRail
        open
        pinned={[mk('bad', '异常', { engine: 'unknown' as SessionSummary['engine'], dot: 'error' })]}
        workspaces={[]}
        currentSessionId={null}
        onSelectSession={() => {}}
      />,
    );
    const avatar = el.querySelector<HTMLSpanElement>('.ui-session-avatar')!;
    expect(avatar.getAttribute('data-engine')).toBe('claude');
    expect(avatar.getAttribute('data-state')).toBe('error');
    expect(avatar.getAttribute('aria-label')).toContain('Claude');
    expect(avatar.getAttribute('aria-label')).toContain('出错停下，待处理');
    const btn = el.querySelector<HTMLButtonElement>('.cz-prail__btn')!;
    const btnLabel = btn.getAttribute('aria-label') ?? '';
    const btnTitle = btn.getAttribute('title') ?? '';
    expect(btnLabel).toContain('Claude');
    expect(btnLabel).not.toContain('undefined');
    expect(btnTitle).toContain('Claude');
    expect(btnTitle).not.toContain('undefined');
  });

  it('七个引擎 × 七种状态的立绘与八张角标文件都能取到非空地址，未知引擎回退 Claude', () => {
    const el = mount(
      <div>
        {ALL_ENGINES.flatMap(([engine]) =>
          STATES.map(([state]) => (
            <SessionAvatar key={`${engine}-${state}`} engine={engine} dot={state === 'idle' ? null : state} seed={`${engine}-${state}`} />
          )),
        )}
        <SessionAvatar engine={'unknown' as SessionSummary['engine']} dot={null} />
      </div>,
    );
    const avatars = [...el.querySelectorAll<HTMLSpanElement>('.ui-session-avatar')];
    expect(avatars).toHaveLength(ALL_ENGINES.length * STATES.length + 1);
    const markSrcs = new Set<string>();
    avatars.slice(0, ALL_ENGINES.length * STATES.length).forEach((avatar, i) => {
      const [engine, engineLabel] = ALL_ENGINES[Math.floor(i / STATES.length)]!;
      const [state, stateLabel] = STATES[i % STATES.length]!;
      expect(avatar.getAttribute('data-engine')).toBe(engine);
      expect(avatar.getAttribute('data-state')).toBe(state);
      expect(avatar.getAttribute('aria-label')).toContain(engineLabel);
      expect(avatar.getAttribute('aria-label')).toContain(stateLabel);
      const portrait = avatar.querySelector<HTMLImageElement>('img.portrait')!;
      expect(portrait, `${engine}/${state}`).not.toBeNull();
      const portraitSrc = portrait.getAttribute('src') ?? '';
      expect(portraitSrc, `${engine}/${state}`).not.toBe('');
      expect(portraitSrc).toContain(`portraits/${engine}/${state}.svg`);
      if (state === 'idle') {
        expect(avatar.querySelector('.corner')).toBeNull();
      } else {
        expect(avatar.querySelectorAll('.corner')).toHaveLength(1);
        const signal = avatar.querySelector<HTMLImageElement>('.corner .signal')!;
        const signalSrc = signal?.getAttribute('src') ?? '';
        expect(signalSrc, `mark/${state}`).not.toBe('');
        expect(signalSrc).toContain(`portraits/mark/${state}.svg`);
        markSrcs.add(signalSrc);
        if (state === 'running') {
          const beats = [...avatar.querySelectorAll<HTMLImageElement>('.corner .beat')];
          expect(beats).toHaveLength(2);
          for (const beat of beats) {
            const beatSrc = beat.getAttribute('src') ?? '';
            expect(beatSrc).not.toBe('');
            expect(beatSrc).toMatch(/portraits\/mark\/running-(mid|sides)\.svg/);
            markSrcs.add(beatSrc);
          }
        }
      }
    });
    expect(markSrcs.size).toBe(8);
    const fallback = avatars[avatars.length - 1]!;
    expect(fallback.getAttribute('data-engine')).toBe('claude');
    expect(fallback.getAttribute('aria-label')).toContain('Claude');
    const fallbackPortrait = fallback.querySelector<HTMLImageElement>('img.portrait')!;
    expect(fallbackPortrait.getAttribute('src')).toContain('portraits/claude/idle.svg');
  });
});
