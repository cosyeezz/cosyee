// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { TOPOLOGY_ROUTES } from '@cosyee/shared';
import type { EvolveIssue, EvolveMemoryView, EvolveSummary } from '@cosyee/shared';
import { EvolvePanel } from './EvolvePanel';
import type { EvolveTab } from './model';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;
function mount(el: React.ReactElement) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(el));
}
const flush = async () => { await act(async () => { await Promise.resolve(); await Promise.resolve(); }); };

const summary: EvolveSummary = {
  enabled: true,
  threshold: 3,
  due: ['skill:browser'],
  sourceMode: false,
  targets: [
    { target: 'skill:browser', label: '浏览器', count: 4, severe: false, due: true, chars: { current: 900, factory: 800, limit: 920 } },
    { target: 'agent:research', label: '研究代理', count: 0, severe: false, due: false },
  ],
};
const issue: EvolveIssue = {
  id: 'i1', key: 'k', target: 'skill:browser', point: 'sys.repeat_cmd', kind: 'repeat_cmd', layer: 'text', severe: false, title: '重复执行同一条命令',
  count: 4, firstAt: Date.now() - 1000, lastAt: Date.now() - 500, status: 'open', evidence: [],
};

function stubFetch(handler: (url: string, init?: RequestInit) => { ok: boolean; status: number; body: unknown }) {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const r = handler(String(url), init);
    return { ok: r.ok, status: r.status, json: async () => r.body };
  }));
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const q = (sel: string) => [...document.querySelectorAll<HTMLButtonElement>(sel)];
/** 一级 tab（按文字开头匹配，数量胶囊会接在文字后面） */
const topTab = (label: string) => q('.cz-evolve-seg__btn').find((b) => b.textContent?.startsWith(label))!;
/** 「问题」页的状态筛选芯片 */
const statusChip = (label: string) => q('.cz-evolve-subbar [role="radio"]').find((b) => b.textContent === label)!;
/** 「运行」页的子页切换 */
const runSeg = (label: string) => q('.cz-evolve-subbar .ui-seg__item').find((b) => b.textContent === label)!;

const props = () => ({
  rev: 0,
  onClose: vi.fn(),
  onJumpSession: vi.fn(() => true),
  onStartInNewSession: vi.fn(),
  /** 旧用例都从「问题」页起步；测默认落点的用例显式传 undefined */
  initialTab: 'issues' as EvolveTab | undefined,
});

describe('EvolvePanel', () => {
  it.each([404, 200, 503, 0])('进入网络页探测拓扑，只有 404 隐藏，离开中止：%i', async status => {
    const probes: RequestInit[] = [];
    stubFetch((url, init) => {
      if (url === TOPOLOGY_ROUTES.view) {
        probes.push(init!);
        if (!status) throw Error('offline');
        return { ok: status === 200, status, body: {} };
      }
      return { ok: false, status: 404, body: {} };
    });
    mount(<EvolvePanel summary={summary} {...props()} initialTab="network" />);
    expect(runSeg('网络拓扑')).toBeUndefined();
    await flush();
    expect(probes).toHaveLength(1);
    expect(probes[0].method).toBe('GET');
    expect(!!runSeg('网络拓扑')).toBe(status !== 404);
    act(() => topTab('问题').click());
    await flush();
    expect(probes[0].signal?.aborted).toBe(true);
  });
  it('接口 404 时显示空态而不是崩溃', async () => {
    stubFetch(() => ({ ok: false, status: 404, body: {} }));
    mount(<EvolvePanel summary={null} {...props()} />);
    await flush();
    expect(document.querySelector('.cz-evolve')).not.toBeNull();
    expect(document.body.textContent).toContain('暂时读不到问题清单');
  });

  it('接口返回 200 但内容不对时也不崩溃', async () => {
    stubFetch(() => ({ ok: true, status: 200, body: {} }));
    mount(<EvolvePanel summary={null} {...props()} />);
    await flush();
    expect(document.body.textContent).toContain('暂时读不到问题清单');
  });

  it('列出对象与问题，「优化」直接发送不带对象的命令并关闭面板', async () => {
    stubFetch((url) => url.includes('/api/evolve/issues')
      ? { ok: true, status: 200, body: { issues: [issue], summary } }
      : { ok: true, status: 200, body: { changes: [] } });
    const p = props();
    mount(<EvolvePanel summary={summary} focusTarget="skill:browser" {...p} />);
    await flush();
    expect(document.body.textContent).toContain('重复执行同一条命令');
    expect(document.body.textContent).toContain('研究代理');
    const foot = document.querySelector('.cz-evolve__foot')!;
    expect(foot.textContent).toContain('直接发送');
    expect(foot.textContent).not.toContain('预填');
    const go = document.querySelector<HTMLButtonElement>('.cz-evolve__foot .is-primary')!;
    expect(go.textContent).toContain('优化');
    expect(go.title).toContain('直接发送');
    act(() => { go.click(); });
    expect(p.onStartInNewSession).toHaveBeenCalledWith('/cosyee:evolve');
    // 测试环境没有 element.animate：关闭立即生效
    expect(p.onClose).toHaveBeenCalled();
  });

  it('对象列表不再有逐个发起的按钮，问题行也没有「复制为任务」', async () => {
    const codeIssue = { ...issue, id: 'i2', layer: 'code' as const, title: '需要改源码' };
    stubFetch(() => ({ ok: true, status: 200, body: { issues: [issue, codeIssue], summary } }));
    mount(<EvolvePanel summary={summary} focusTarget="skill:browser" {...props()} />);
    await flush();
    expect(document.querySelector('.cz-evolve-obj__go, [aria-label^="发起优化"]')).toBeNull();
    expect([...document.querySelectorAll('button')].some((b) => b.textContent?.includes('复制为任务'))).toBe(false);
  });

  it('「解决 bug」仅源码模式（有 sourceRepo）显示', async () => {
    const codeIssue = { ...issue, id: 'i2', layer: 'code' as const, title: '需要改源码' };
    stubFetch(() => ({ ok: true, status: 200, body: { issues: [issue, codeIssue], summary } }));
    mount(<EvolvePanel summary={summary} {...props()} />);
    await flush();
    expect(document.querySelector('.cz-evolve__foot .is-bug')).toBeNull();
    expect(document.querySelector('.cz-evolve__foot .is-primary')).not.toBeNull();
  });

  it('源码模式下没有源码层问题时「解决 bug」禁用并说明原因', async () => {
    const src = { ...summary, sourceMode: true, sourceRepo: 'F:\\repo' };
    stubFetch(() => ({ ok: true, status: 200, body: { issues: [issue], summary: src } }));
    const p = props();
    mount(<EvolvePanel summary={src} {...p} />);
    await flush();
    const bug = document.querySelector<HTMLButtonElement>('.cz-evolve__foot .is-bug')!;
    expect(bug.disabled).toBe(true);
    // 数量为 0 时不显示数量胶囊；窄宽度下说明文字隐藏，title 里仍写明会在哪个目录开会话
    expect(bug.querySelector('.cz-evolve-btn__n')).toBeNull();
    expect(bug.title).toContain('F:\\repo');
    expect(document.querySelector('.cz-evolve__foot')!.textContent).toContain('没有待处理的源码层问题');
    act(() => { bug.click(); });
    expect(p.onStartInNewSession).not.toHaveBeenCalled();
  });

  it('「解决 bug」把所有未处理的源码层问题直接发为 /cosyee:evolve bug，会话开在源码仓库', async () => {
    const src = { ...summary, sourceMode: true, sourceRepo: 'F:\\repo' };
    const codeA = { ...issue, id: 'iss_a', layer: 'code' as const, title: '浏览器卡住不退出', lastAt: Date.now() - 100 };
    const codeB = { ...issue, id: 'iss_b', target: 'agent:research' as const, layer: 'code' as const, severe: true, title: '研究代理崩溃', lastAt: Date.now() - 9000 };
    stubFetch(() => ({ ok: true, status: 200, body: { issues: [issue, codeA, codeB], summary: src } }));
    const p = props();
    mount(<EvolvePanel summary={src} focusTarget="skill:browser" {...p} />);
    await flush();
    const bug = document.querySelector<HTMLButtonElement>('.cz-evolve__foot .is-bug')!;
    expect(bug.disabled).toBe(false);
    expect(bug.querySelector('.cz-evolve-btn__n')!.textContent).toBe('2');
    expect(bug.title).toContain('F:\\repo');
    expect(bug.title).toContain('直接发送');
    expect(document.querySelector('.cz-evolve__foot')!.textContent).toContain('直接发送');
    act(() => { bug.click(); });
    expect(p.onStartInNewSession).toHaveBeenCalledTimes(1);
    const [text, cwd] = p.onStartInNewSession.mock.calls[0]! as unknown as [string, string];
    expect(cwd).toBe('F:\\repo');
    expect(text.split('\n')[0]).toBe('/cosyee:evolve bug');
    // 选中的是浏览器，但另一个对象的源码层问题也要带上；严重的在前；文本层问题不带
    expect(text).toContain('研究代理崩溃');
    expect(text).toContain('浏览器卡住不退出');
    expect(text.indexOf('研究代理崩溃')).toBeLessThan(text.indexOf('浏览器卡住不退出'));
    expect(text).toContain('iss_a');
    expect(text).toContain('iss_b');
    expect(text).not.toContain('重复执行同一条命令');
    expect(text).toContain('\n\n需要修改源码的问题：浏览器卡住不退出');
    expect(p.onClose).toHaveBeenCalled();
  });

  it('已解决的问题显示修复提交短哈希，悬停看全哈希', async () => {
    const hash = 'a3f9c21e8b04d7f6c51e2a9b3d0f4e7c18a6b2d5';
    const fixed = { ...issue, id: 'r1', status: 'resolved' as const, layer: 'code' as const, title: '已修好的问题', fixCommit: hash };
    const plain = { ...issue, id: 'r2', status: 'resolved' as const, title: '文本改好的问题' };
    stubFetch((url) => url.includes('status=resolved')
      ? { ok: true, status: 200, body: { issues: [fixed, plain], summary } }
      : url.includes('/api/evolve/issues')
      ? { ok: true, status: 200, body: { issues: [issue], summary } }
      : { ok: true, status: 200, body: { changes: [] } });
    mount(<EvolvePanel summary={summary} {...props()} />);
    await flush();
    act(() => { statusChip('已解决').click(); });
    await flush();
    const chips = document.querySelectorAll<HTMLButtonElement>('.cz-evolve-commit');
    expect(chips).toHaveLength(1);
    expect(chips[0]!.textContent).toBe('a3f9c21');
    expect(chips[0]!.title).toContain(hash);
    // 每个已解决行都留提交位（没有提交的留空），计数列才对齐
    expect(document.querySelectorAll('.cz-evolve-issue__commit')).toHaveLength(2);
    // 展开行只展开，不会顺带复制
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    const head = document.querySelector<HTMLButtonElement>('.cz-evolve-issue__head')!;
    act(() => { head.click(); });
    await flush();
    expect(head.getAttribute('aria-expanded')).toBe('true');
    expect(writeText).not.toHaveBeenCalled();
    expect(document.querySelector('.cz-evolve__notice')).toBeNull();
  });

  it('「验证中」页签显示验证截止与复发次数，可重新打开或结束验证；已解决页的变更显示效果结论与出现率', async () => {
    const until = Date.now() + 3 * 86_400_000;
    const v1: EvolveIssue = {
      ...issue, id: 'v1', status: 'verifying', title: '改过的问题', verifyUntil: until,
      history: [{ at: Date.now() - 86_400_000, changeId: 'chg_x', outcome: 'regressed' }],
    };
    const change = {
      id: 'chg_1', at: Date.now() - 86_400_000, files: [], reasons: ['收紧措辞'], issueIds: ['v1'],
      verdict: 'regressed', regressions: [{ issueId: 'v1', at: Date.now() }],
      rates: { before: { hits: 4, activity: 20 }, after: { hits: 1, activity: 10 } },
      replay: {
        at: Date.now(), questions: 20, note: '带知识更快',
        withHello: { recall: 0.8, avgToolCalls: 9.5, avgTokens: 41_000 },
        withoutHello: { recall: 0.6, avgToolCalls: 17.2, avgTokens: 73_000 },
      },
    };
    stubFetch((url) => url.includes('status=verifying')
      ? { ok: true, status: 200, body: { issues: [v1], summary } }
      : url.includes('/api/evolve/issues')
      ? { ok: true, status: 200, body: { issues: [], summary } }
      : { ok: true, status: 200, body: { changes: [change] } });
    mount(<EvolvePanel summary={summary} {...props()} />);
    await flush();
    act(() => { statusChip('验证中').click(); });
    await flush();
    const row = document.querySelector('.cz-evolve-issue')!;
    expect(row.textContent).toContain('验证至');
    expect(row.textContent).toContain('复发 1');
    act(() => { row.querySelector<HTMLButtonElement>('.cz-evolve-issue__head')!.click(); });
    await flush();
    expect([...row.querySelectorAll('.cz-evolve-actions .cz-evolve-btn')].map((b) => b.textContent?.trim())).toEqual(['重新打开', '结束验证']);

    act(() => { statusChip('已解决').click(); });
    await flush();
    const card = document.querySelector('.cz-evolve-change')!;
    expect(card.querySelector('.cz-evolve-tag.is-regressed')?.textContent).toBe('复发');
    expect(card.textContent).toContain('改动前 7 天：每 10 次 2 次（4/20）');
    expect(card.textContent).toContain('改动后 7 天：每 10 次 1 次（1/10）');
    expect(card.textContent).toContain('回放 20 题');
    expect(card.textContent).toContain('召回 80% / 60%');
    expect(card.textContent).toContain('工具调用 9.5 / 17.2');
    expect(card.textContent).toContain('token 41k / 73k');
    expect(card.textContent).toContain('带知识更快');
  });

  it('「观察中」页签列出观察中问题、显示观察后出现次数，展开提供重新打开和忽略操作', async () => {
    const now = Date.now();
    const w1: EvolveIssue = {
      ...issue,
      id: 'w1',
      status: 'watching',
      title: '观察中的慢调用',
      count: 5,
      watchBase: 3,
      watchedAt: now - 3600_000,
    };
    const w2: EvolveIssue = {
      ...issue,
      id: 'w2',
      status: 'watching',
      title: '无基准的观察问题',
      count: 2,
      lastAt: now - 2000,
    };
    const posts: { url: string; body: unknown }[] = [];
    let watchingList: EvolveIssue[] = [w1, w2];
    stubFetch((url, init) => {
      if (init?.method === 'POST' && url.includes('/api/evolve/issues/')) {
        const body = JSON.parse(String(init.body));
        posts.push({ url, body });
        const id = url.split('/').pop();
        watchingList = watchingList.filter((i) => i.id !== id);
        return { ok: true, status: 200, body: { ...w1, id, ...body } };
      }
      if (url.includes('status=watching')) return { ok: true, status: 200, body: { issues: watchingList, summary } };
      if (url.includes('/api/evolve/issues')) return { ok: true, status: 200, body: { issues: [issue], summary } };
      return { ok: true, status: 200, body: { changes: [] } };
    });
    mount(<EvolvePanel summary={summary} {...props()} />);
    await flush();

    const chips = q('.cz-evolve-subbar [role="radio"]');
    const resolvedIdx = chips.findIndex((b) => b.textContent === '已解决');
    const watchBtn = statusChip('观察中');
    expect(chips.indexOf(watchBtn)).toBe(resolvedIdx + 1);

    act(() => { watchBtn.click(); });
    await flush();

    expect(document.body.textContent).toContain('观察中的慢调用');
    expect(document.body.textContent).toContain('观察后再出现 2 次');
    // w2 没有 watchBase，不显示观察后出现次数
    const rows = document.querySelectorAll('.cz-evolve-issue');
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain('观察后再出现 2 次');
    expect(rows[1]!.textContent).not.toContain('观察后再出现');

    // 展开第一条：显示「重新打开」和「忽略」，不显示「标为已解决」
    const head = rows[0]!.querySelector<HTMLButtonElement>('.cz-evolve-issue__head')!;
    act(() => { head.click(); });
    await flush();
    const actionBtns = [...rows[0]!.querySelectorAll<HTMLButtonElement>('.cz-evolve-actions .cz-evolve-btn')];
    expect(actionBtns.map((b) => b.textContent?.trim())).toEqual(['重新打开', '忽略']);

    act(() => { actionBtns[0]!.click(); });
    await flush();
    expect(posts).toEqual([{ url: '/api/evolve/issues/w1', body: { status: 'open' } }]);

    // 展开第二条（w2）并点击「忽略」
    const w2Row = [...document.querySelectorAll('.cz-evolve-issue')].find((el) => el.textContent?.includes('无基准的观察问题'))!;
    const head2 = w2Row.querySelector<HTMLButtonElement>('.cz-evolve-issue__head')!;
    act(() => { head2.click(); });
    await flush();
    const ignoreBtn = [...w2Row.querySelectorAll<HTMLButtonElement>('.cz-evolve-actions .cz-evolve-btn')].find((b) => b.textContent?.trim() === '忽略')!;
    act(() => { ignoreBtn.click(); });
    await flush();
    expect(posts[1]).toEqual({ url: '/api/evolve/issues/w2', body: { status: 'ignored' } });
  });

  it('「记忆」页签按类型分组展示、显示标签与失效链接警告、刷新重载、整理记忆带路径发起、不列出无记忆的工作区', async () => {
    const now = Date.now();
    const memoryView: EvolveMemoryView = {
      thresholds: { count: 5, days: 7 },
      workspaces: [
        {
          wsKey: 'F--Cosyee',
          name: 'Cosyee',
          path: 'F:\\Cosyee',
          lastCuratedAt: now - 2 * 3600_000,
          unorganized: 2,
          dirs: [
            { account: 'main', path: 'C:\\mem\\main', index: '# MEMORY', danglingLinks: ['gone.md'] },
          ],
          entries: [
            {
              account: 'main',
              file: 'other_note.md',
              name: '',
              description: '其他备注',
              type: '',
              body: '正文内容\n第二行',
              chars: 20,
              mtime: now - 60_000,
              unorganized: false,
              indexed: true,
            },
            {
              account: 'sub1',
              file: 'user_pref.md',
              name: '用户偏好',
              description: '用 npm 不用 pnpm',
              type: 'user',
              body: '始终使用 npm',
              chars: 12,
              mtime: now - 120_000,
              unorganized: true,
              indexed: false,
            },
            {
              account: 'main',
              file: 'fb.md',
              name: '不要自动提交',
              description: '改完不 commit',
              type: 'feedback',
              body: '由用户手动提交',
              chars: 14,
              mtime: now - 180_000,
              unorganized: true,
              indexed: true,
            },
          ],
        },
        {
          wsKey: 'F--Empty',
          name: 'EmptyProj',
          path: 'F:\\Empty',
          lastCuratedAt: null,
          unorganized: 0,
          dirs: [],
          entries: [],
        },
      ],
    };

    let memCalls = 0;
    stubFetch((url) => {
      if (url === '/api/evolve/memory') {
        memCalls++;
        return { ok: true, status: 200, body: memoryView };
      }
      if (url.includes('/api/evolve/issues')) return { ok: true, status: 200, body: { issues: [issue], summary } };
      return { ok: true, status: 200, body: { changes: [] } };
    });

    const src = { ...summary, sourceMode: true, sourceRepo: 'F:\\repo' };
    const p = props();
    mount(<EvolvePanel summary={src} {...p} />);
    await flush();

    const memBtn = topTab('记忆');
    expect(q('.cz-evolve-seg__btn').indexOf(memBtn)).toBe(3);

    act(() => { memBtn.click(); });
    await flush();
    expect(memCalls).toBe(1);

    // 左侧卡片：工作空间名、未整理红点、上次整理 / 从未整理
    const wsCards = document.querySelectorAll<HTMLButtonElement>('.cz-evolve-obj');
    expect(wsCards).toHaveLength(1);
    expect(wsCards[0]!.textContent).toContain('Cosyee');
    expect(wsCards[0]!.querySelector('.cz-evolve-dot.is-severe')).not.toBeNull();
    expect(wsCards[0]!.textContent).toContain('上次整理');

    // 右侧头与失效链接警告
    const main = document.querySelector('.cz-evolve__main')!;
    expect(main.textContent).toContain('未整理 2 条');
    expect(main.textContent).toContain('自动提醒：≥5 条，或 ≥1 条且满 7 天');
    expect(main.textContent).toContain('索引指向不存在的文件：gone.md');

    // 分组顺序：用户 -> 反馈 -> 其他
    const groupTitles = [...main.querySelectorAll('.cz-evolve-sec__title')].map((el) => el.textContent);
    expect(groupTitles).toEqual(['用户1', '反馈1', '其他1']);

    // 条目展示：名称/回退文件名、描述、账号标签、未整理/未写入索引标签
    expect(main.textContent).toContain('用户偏好');
    expect(main.textContent).toContain('用 npm 不用 pnpm');
    expect(main.textContent).toContain('sub1');
    expect(main.textContent).toContain('未整理');
    expect(main.textContent).toContain('未写入索引');
    expect(main.textContent).toContain('other_note.md');

    // 展开第一行显示正文
    const firstHead = main.querySelector<HTMLButtonElement>('.cz-evolve-issue__head')!;
    act(() => { firstHead.click(); });
    await flush();
    expect(firstHead.getAttribute('aria-expanded')).toBe('true');
    expect(main.textContent).toContain('始终使用 npm');

    // 问题页签底栏按钮（「解决 bug」「优化」）不出现，只显示「整理记忆」
    const foot = document.querySelector('.cz-evolve__foot')!;
    expect(foot.querySelector('.is-bug')).toBeNull();
    expect(foot.textContent).not.toContain('解决 bug');
    const curateBtn = foot.querySelector<HTMLButtonElement>('.is-primary')!;
    expect(curateBtn.textContent).toContain('整理记忆');
    expect(curateBtn.disabled).toBe(false);

    // 顶部刷新按钮会重新请求 /api/evolve/memory
    const refreshBtn = document.querySelector<HTMLButtonElement>('button[aria-label="刷新"]')!;
    act(() => { refreshBtn.click(); });
    await flush();
    expect(memCalls).toBe(2);

    // 没有任何记忆的工作空间不列出
    expect(document.body.textContent).not.toContain('EmptyProj');

    // 点击「整理记忆」：带路径发送 /cosyee:evolve memory:F--Cosyee 并关闭面板
    act(() => { document.querySelector<HTMLButtonElement>('.cz-evolve__foot .is-primary')!.click(); });
    expect(p.onStartInNewSession).toHaveBeenCalledWith('/cosyee:evolve memory:F--Cosyee', 'F:\\Cosyee');
    expect(p.onClose).toHaveBeenCalled();
  });

  it('指标页签拉 /api/evolve/metrics 并渲染工作区与子代理两张表；刷新按钮强制重算', async () => {
    const win = { events: 10, missRate: 0.1, sessions: 4, helloFirstSessions: 3, usageRate: 0.75, reads: 2, readHits: 1, leafAccuracy: 0.5, searchesBeforeEditHello: 2, searchesBeforeEditNoHello: 5 };
    const aw = { jobs: 3, successRate: 1, avgRetries: 0, avgDurationMs: 2000, avgToolCalls: 4, medianPeakContextTokens: 20000, redelegatedRate: 0, outOfScopeRate: 0, jobErrorRate: 0 };
    const metrics = {
      at: Date.now(),
      hello: [{ wsKey: 'F--Repo', name: 'RepoWs', d7: win, d30: win, staleLeaves: 1, kbMiss: 2, helloOnlySample: false }],
      agents: [{ agent: 'implement', d7: aw, d30: aw }],
    };
    const urls: string[] = [];
    stubFetch((url) => {
      if (url.startsWith('/api/evolve/metrics')) {
        urls.push(url);
        return { ok: true, status: 200, body: metrics };
      }
      if (url.includes('/api/evolve/issues')) return { ok: true, status: 200, body: { issues: [issue], summary } };
      return { ok: true, status: 200, body: { changes: [] } };
    });
    mount(<EvolvePanel summary={summary} {...props()} />);
    await flush();
    // 「运行」页默认落在「指标」子页，顶部是 指标 / 监控 分段（网络已提为一级页签）
    act(() => { topTab('运行').click(); });
    expect(q('.cz-evolve-subbar .ui-seg__item').map((b) => b.textContent)).toEqual(['指标', '监控']);
    await flush();
    expect(urls).toEqual(['/api/evolve/metrics']);
    const text = document.querySelector('.cz-evolve-metrics')!.textContent!;
    expect(text).toContain('RepoWs');
    expect(text).toContain('75%');
    expect(text).toContain('implement');
    expect(urls.some((u) => u.includes('issues'))).toBe(false);
  });

  it('一级 tab 为 7 个，顺序 Skill / Prompt / 自成长 / 记忆 / 运行 / 网络 / 问题，「问题」带数量；不带对象时落在 Skill', async () => {
    stubFetch((url) => {
      if (url.includes('/api/evolve/issues')) return { ok: true, status: 200, body: { issues: [issue], summary } };
      return { ok: true, status: 200, body: { changes: [] } };
    });
    mount(<EvolvePanel summary={summary} {...props()} initialTab={undefined} />);
    await flush();
    const tabs = q('.cz-evolve-seg__btn');
    expect(tabs.map((b) => b.textContent!.replace(/\d+$/, ''))).toEqual(['Skill', 'Prompt', '自成长', '记忆', '运行', '网络', '问题']);
    expect(tabs[6]!.querySelector('.ui-count-badge')!.textContent).toBe('4');
    expect(topTab('Skill').getAttribute('aria-selected')).toBe('true');
    // 键盘：向右切到「Prompt」
    act(() => {
      tabs[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(topTab('Prompt').getAttribute('aria-selected')).toBe('true');
    // 切页签不改面板尺寸类
    expect(document.querySelector('.cz-evolve')!.className).toBe('cz-evolve cz-modal');
  });

  const seg = (id: string, title: string, text: string, extra: Record<string, unknown> = {}) => ({
    id, title, text, source: { kind: 'factory' as const, ref: `${id}.md` }, editable: 'evolve' as const, ...extra,
  });
  const mainView = {
    view: 'main', backendNote: '后端自带的系统提示',
    segments: [
      seg('mode', '回复模式', '直接给结论', { editable: 'code', source: { kind: 'code', ref: 'texts.ts' } }),
      seg('guidance', '委派指引', '调研交给 research', { target: 'delegate:guidance' }),
    ],
    tools: [{ name: 'delegate', description: '派发子代理', target: 'tool:delegate' }],
  };
  const subView = {
    view: 'sub', backend: 'claude', agent: 'research', channel: { text: '经 --append-system-prompt 传入', message: false },
    segments: [seg('agent', '代理正文', '只读调研', { target: 'agent:research' })],
    firstMessage: [{ id: 'task', title: '任务描述' }],
    backends: ['claude', 'codex'], agents: [{ name: 'research', description: '调研' }, { name: 'verify', description: '验证' }],
  };
  const promptFetch = (issues: EvolveIssue[]) => (url: string) => {
    if (url.includes('/api/evolve/issues')) return { ok: true, status: 200, body: { issues, summary } };
    if (url.includes('/api/evolve/prompt-preview')) {
      const v = new URL(url, 'http://x').searchParams.get('view');
      return { ok: true, status: 200, body: v === 'sub' ? subView : mainView };
    }
    if (url.includes('/api/evolve/list')) return { ok: true, status: 200, body: { issues: [], files: [] } };
    return { ok: true, status: 200, body: { changes: [] } };
  };
  const segHead = (title: string) => q('.cz-pp-seg__head').find((b) => b.querySelector('.cz-pp-seg__title')?.textContent === title)!;

  it('「Prompt」页：子页 主会话 / 子代理 / 用户偏好，按注入顺序列段，「优化」新建会话发 /cosyee:evolve <对象>', async () => {
    const pIssue: EvolveIssue = { ...issue, id: 'p1', target: 'delegate:guidance', title: '委派指引没写清何时用 verify' };
    stubFetch(promptFetch([issue, pIssue]));
    const p = props();
    mount(<EvolvePanel summary={summary} {...p} initialTab="prompt" />);
    await flush();
    expect(q('.cz-evolve-subbar .ui-seg__item').map((b) => b.textContent)).toEqual(['主会话', '子代理', '用户偏好']);
    // 主会话：段按注入顺序编号，工具与其他对象另起一组
    const titles = q('.cz-pp-seg__title').map((t) => t.textContent);
    expect(titles.slice(0, 3)).toEqual(['回复模式', '委派指引', 'delegate']);
    expect(segHead('回复模式').textContent).toContain('代码常量');
    // 选中可优化的段才能发起优化
    act(() => { segHead('回复模式').click(); });
    const btn = () => q('.cz-evolve__foot .cz-evolve-btn').find((b) => b.textContent?.startsWith('优化'))!;
    expect(btn().disabled).toBe(true);
    act(() => { segHead('委派指引').click(); });
    await flush();
    expect(document.querySelector('[data-key="guidance"].is-open .cz-pp-seg__text')!.textContent).toBe('调研交给 research');
    expect(btn().disabled).toBe(false);
    act(() => { btn().click(); });
    expect(p.onStartInNewSession).toHaveBeenCalledWith('/cosyee:evolve delegate:guidance');
    // 子代理：按所选后端与代理拼
    act(() => { q('.cz-evolve-subbar .ui-seg__item').find((b) => b.textContent === '子代理')!.click(); });
    await flush();
    expect(q('.cz-pp-seg__title').map((t) => t.textContent)).toEqual(['代理正文', '任务描述']);
    expect(document.querySelector('.cz-evolve__main')!.textContent).toContain('经 --append-system-prompt 传入');
  });

  it('按对象打开：提示词类对象落到 Prompt 对应子页，其他对象落到「问题」', async () => {
    stubFetch(promptFetch([]));
    mount(<EvolvePanel summary={summary} {...props()} initialTab={undefined} focusTarget="agent:verify" />);
    await flush();
    expect(topTab('Prompt').getAttribute('aria-selected')).toBe('true');
    expect(q('.cz-evolve-subbar .ui-seg__item').find((b) => b.getAttribute('data-state') === 'on')!.textContent).toBe('子代理');
    act(() => root!.unmount());
    host!.remove();
    mount(<EvolvePanel summary={summary} {...props()} initialTab={undefined} focusTarget="hello:abc" />);
    await flush();
    expect(topTab('问题').getAttribute('aria-selected')).toBe('true');
  });

  const metric = (actual: number, limit?: number) => ({ actual, ...(limit !== undefined ? { limit } : {}), over: limit !== undefined && actual > limit });
  const structure = (target: string, over = false) => ({
    target, hasSpec: true, specType: 'guide' as const,
    description: metric(120, 200), skillMd: metric(over ? 5200 : 1800, 4000),
    sections: [{ name: '## 用法', ...metric(600, 800) }, { name: '## 规则', ...metric(over ? 1500 : 300, 900) }],
    references: [{ file: 'references/a.md', ...metric(900) }],
    hardRules: metric(4, 8),
    overLimits: over ? [{ item: 'SKILL.md', actual: 5200, limit: 4000 }, { item: '## 规则', actual: 1500, limit: 900 }] : [],
  });
  const overview = {
    points: [
      { target: 'skill:user:foo', point: 'foo.miss', trigger: '遇到 foo 失败时', hits7: 1, uses7: 2, hits30: 3, uses30: 6, rate30: 0.5, usesFrom: 'hello' as const },
      { target: 'skill:user:foo', point: 'foo.none', trigger: '无来源', hits7: 0, uses7: 0, hits30: 0, uses30: 0, rate30: null, usesFrom: 'none' as const },
    ],
    notes: [{ skill: 'foo', object: 'bar', valid: 3, expired: 1, top: [{ text: '先读后改', score: 4 }] }],
    knowledge: [{ target: 'skill:user:foo', dir: 'skill__user__foo', files: [{ name: 'points.json', user: true, differs: true }, { name: 'spec.json', user: false, differs: false }] }],
    sourceMode: true,
  };
  const optViews: Record<string, unknown> = {
    'skill:cosyee:hello': {
      target: 'skill:cosyee:hello',
      hash: 'h1',
      pattern: 'conditional',
      view: { struct: 'pass', cases: 'todo', effect: 'todo', improve: 'todo', trigger: 'todo' },
      locks: { effect: '需先准备用例' },
      stages: {
        struct: {
          status: 'pass',
          summary: '官方清单 2 项',
          checks: [
            { id: 'body_chars', rule: 'single 档正文超 5000 字警示、超 8000 字拒绝', by: 'program', ok: true, value: '2120 字' },
            { id: 'c2', rule: 'description 第三人称', by: 'model', ok: true, value: '—' },
          ],
        },
        cases: { status: 'todo' },
        effect: { status: 'todo' },
        improve: { status: 'todo' },
        trigger: { status: 'todo' },
      },
      history: [],
    },
    'skill:user:foo': {
      target: 'skill:user:foo',
      hash: 'h2',
      pattern: 'guide',
      view: { struct: 'pass', cases: 'pass', effect: 'issue', improve: 'pass', trigger: 'todo' },
      locks: {},
      stages: {
        struct: { status: 'pass', checks: [] },
        cases: {
          status: 'pass',
          cases: [
            { id: 1, prompt: '测一下', expectations: ['通过'], source: 'report', split: 'dev' },
            { id: 2, prompt: '留出验收', expectations: ['不退化'], source: 'official', split: 'holdout' },
          ],
        },
        effect: { status: 'issue', sessionId: 'sess-foo-effect', sessionCwd: '/work/foo', effect: { runsPerCase: 3, runs: [{ caseId: 1, withPass: 1, basePass: 1, total: 2 }] } },
        improve: {
          status: 'pass',
          improve: {
            iteration: 1,
            keep: true,
            changeId: 'chg-foo-1',
            holdout: { pass: 2, total: 2, baselinePass: 1, passed: true },
            decision: 'applied',
            files: [{ path: 'SKILL.md', before: 'old line', after: 'new line' }],
          },
        },
        trigger: { status: 'todo' },
      },
      history: [{ at: Date.now() - 60_000, stage: 'effect', text: '通过率 50%' }],
    },
  };
  const skillsFetch = (extra?: (url: string, init?: RequestInit) => { ok: boolean; status: number; body: unknown } | undefined) => stubFetch((url, init) => {
    const x = extra?.(url, init);
    if (x) return x;
    if (url.includes('/api/evolve/skill-opt')) {
      const target = new URL(url, 'http://localhost').searchParams.get('target') ?? '';
      return { ok: true, status: 200, body: optViews[target] ?? optViews['skill:cosyee:hello'] };
    }
    if (url.includes('/api/evolve/upstream')) {
      return { ok: true, status: 200, body: { commit: 'abc1234', source: 'bundled', checkedAt: Date.now() } };
    }
    if (url.includes('/api/evolve/skills')) {
      return { ok: true, status: 200, body: { skills: [
        { target: 'skill:cosyee:hello', name: 'hello', kind: 'builtin', included: false, candidate: true, structure: structure('skill:cosyee:hello'), openIssues: 0, tokens: 2100, stages: ['pass', 'todo', 'todo', 'todo', 'todo'], stageAt: [Date.now(), null, null, null, null], pattern: 'conditional' },
        { target: 'skill:user:foo', name: 'foo', kind: 'user', included: true, candidate: true, structure: structure('skill:user:foo', true), openIssues: 2, tokens: 1200, stages: ['pass', 'pass', 'issue', 'run', 'todo'], stageAt: [Date.now(), Date.now(), Date.now(), null, null], pattern: 'guide' },
      ] } };
    }
    if (url.includes('/api/evolve/growth/overview')) return { ok: true, status: 200, body: overview };
    if (url.includes('/api/evolve/issues')) return { ok: true, status: 200, body: { issues: [issue], summary } };
    return { ok: true, status: 200, body: { changes: [] } };
  });

  const ctxSkills = [
    { name: 'cosyee:hello', source: 'builtin', mode: 'on' as const, tokens: 2100, onDisk: true, removable: false },
    { name: 'skill-creator:skill-creator', source: 'plugin', mode: 'off' as const, tokens: 7900, onDisk: false, removable: false },
    { name: 'foo', source: 'userSettings', mode: 'user-invocable-only' as const, tokens: 1200, onDisk: true, removable: true },
  ];

  it('「Skill」页：本范围因冲突禁用时，批量关和撤销仍使用全局值', async () => {
    skillsFetch();
    const onSkillModes = vi.fn();
    const scoped = {
      ...ctxSkills[2]!, mode: 'off' as const,
      skillPolicy: { global: 'on', mode: 'disabled', override: 'deferred', block: 'collision', manualDefault: true } as const,
    };
    mount(<EvolvePanel summary={summary} {...props()} initialTab="skills" contextSkills={[scoped]} onSkillModes={onSkillModes} />);
    await flush();
    const foo = [...document.querySelectorAll<HTMLButtonElement>('.so-row')].find((b) => b.textContent!.includes('foo'))!;
    act(() => { foo.click(); });
    expect(document.querySelector('.so-main')!.textContent).toContain('全局：开');
    expect(document.querySelector('.so-main')!.textContent).toContain('本范围：禁用 · 同名冲突 · 覆盖设置：按需');
    expect(document.querySelector('.so-main')!.textContent).not.toContain('共享技能默认仅手动');
    const select = [...document.querySelectorAll<HTMLButtonElement>('.so-list__head .so-textbtn')].find((b) => b.textContent === '选择')!;
    act(() => { select.click(); });
    act(() => { foo.click(); });
    const off = [...document.querySelectorAll<HTMLButtonElement>('.so-batch__btn')].find((b) => b.textContent?.includes('关'))!;
    act(() => { off.click(); });
    expect(onSkillModes).toHaveBeenCalledWith({ foo: 'off' });
    act(() => { select.click(); });
    act(() => { document.querySelector<HTMLButtonElement>('.so-undo-bar button')!.click(); });
    expect(onSkillModes).toHaveBeenLastCalledWith({ foo: 'on' });
  });

  it('「Skill」页：来源分组、批量模式与撤销、插件 skill 不显示阶段条', async () => {
    skillsFetch();
    const onSkillModes = vi.fn();
    mount(<EvolvePanel summary={summary} {...props()} initialTab="skills" contextSkills={ctxSkills} onSkillModes={onSkillModes} />);
    await flush();

    // 分组顺序：内置 / skill-creator / 自装
    const groups = [...document.querySelectorAll('.so-list__grp')].map((g) => g.getAttribute('data-skill-group'));
    expect(groups).toEqual(['builtin', 'plugin:skill-creator', 'own']);

    // 选择模式批量设置模式并撤销
    const selectBtn = [...document.querySelectorAll<HTMLButtonElement>('.so-list__head .so-textbtn')].find((b) => b.textContent === '选择')!;
    act(() => { selectBtn.click(); });
    const fooRow = [...document.querySelectorAll<HTMLButtonElement>('.so-row')].find((b) => b.textContent!.includes('foo'))!;
    act(() => { fooRow.click(); });
    const offBtn = [...document.querySelectorAll<HTMLButtonElement>('.so-batch__btn')].find((b) => b.textContent?.includes('关'))!;
    act(() => { offBtn.click(); });
    expect(onSkillModes).toHaveBeenCalledWith({ foo: 'off' });

    // 退出选择模式后点插件 skill：显示不支持优化，无阶段条
    act(() => { selectBtn.click(); });
    const pluginRow = [...document.querySelectorAll<HTMLButtonElement>('.so-row')].find((b) => b.textContent!.includes('skill-creator'))!;
    act(() => { pluginRow.click(); });
    await flush();
    expect(document.querySelector('.so-rail')).toBeNull();
    expect(document.querySelector('.so-main')!.textContent).toContain('插件 skill 不支持优化');
  });

  it('「Skill」页：锁定页跳前置阶段、开始阶段调用 start、自动采用支持撤销并留在当前页、focusTarget 选中', async () => {
    const started: unknown[] = [];
    const actions: unknown[] = [];
    skillsFetch((url, init) => {
      if (url.includes('/api/evolve/skill-opt/start')) {
        const body = JSON.parse(String(init?.body ?? '{}'));
        started.push(body);
        return { ok: true, status: 200, body: { ok: true, sessionId: 's-new', view: optViews[body.target] } };
      }
      if (url.includes('/api/evolve/skill-opt/stage')) {
        const body = JSON.parse(String(init?.body ?? '{}'));
        actions.push(body);
        const cur = optViews[body.target] as import('@cosyee/shared').SkillOptView;
        const nextView = body.action === 'revert' && body.stage === 'improve' && cur.stages.improve.improve
          ? {
              ...cur,
              stages: {
                ...cur.stages,
                improve: { ...cur.stages.improve, improve: { ...cur.stages.improve.improve, decision: 'reverted' as const } },
              },
            }
          : cur;
        return { ok: true, status: 200, body: { ok: true, view: nextView } };
      }
      return undefined;
    });

    mount(<EvolvePanel summary={summary} {...props()} initialTab="skills" focusTarget="skill:cosyee:hello" contextSkills={ctxSkills} />);
    await flush();

    // 切到锁定的「效果评估」阶段 → 看到锁定页，点「去准备用例」切到 cases
    const steps = [...document.querySelectorAll<HTMLButtonElement>('.so-step')];
    act(() => { steps[2]!.click(); });
    expect(document.querySelector('.so-locked')!.textContent).toContain('完成「准备用例」后自动解锁');
    const goCases = document.querySelector<HTMLButtonElement>('.so-locked .ui-btn--primary')!;
    act(() => { goCases.click(); });
    expect(document.querySelectorAll('.so-step')[1]!.getAttribute('aria-selected')).toBe('true');

    // 点「开始准备用例」调用 POST /api/evolve/skill-opt/start
    const startBtn = [...document.querySelectorAll<HTMLButtonElement>('.so-res__acts .ui-btn--primary')].find((b) => b.textContent?.includes('开始准备用例'))!;
    await act(async () => { startBtn.click(); await Promise.resolve(); });
    expect(started).toEqual([{ target: 'skill:cosyee:hello', stage: 'cases' }]);

    // 选中 foo，切到「改进正文」：显示「已自动采用」与留出集验收，点「撤销」调用 stage revert 并留在改进正文页
    const fooRow = [...document.querySelectorAll<HTMLButtonElement>('.so-row')].find((b) => b.textContent!.includes('foo'))!;
    act(() => { fooRow.click(); });
    await flush();
    const fooSteps = [...document.querySelectorAll<HTMLButtonElement>('.so-step')];
    act(() => { fooSteps[3]!.click(); });
    expect(document.querySelector('.so-holdout')!.textContent).toContain('留出集 2/2 通过（原版 1/2）');
    expect(document.querySelector('.so-decision')!.textContent).toBe('已自动采用');
    const revertBtn = [...document.querySelectorAll<HTMLButtonElement>('.so-res__acts .ui-btn')].find((b) => b.textContent === '撤销')!;
    await act(async () => { revertBtn.click(); await Promise.resolve(); });
    await flush();
    expect(actions).toEqual([{ target: 'skill:user:foo', stage: 'improve', action: 'revert' }]);
    expect(document.querySelector('.cz-evolve__notice')!.textContent).toContain('已撤销');
    expect(document.querySelector('.so-decision')!.textContent).toBe('已撤销');
    expect(document.querySelectorAll('.so-step')[3]!.getAttribute('aria-selected')).toBe('true');
  });

  it('「Skill」页：切换纳入成长调用接口，失败时回滚并提示', async () => {
    const calls: unknown[] = [];
    skillsFetch((url, init) => {
      if (url.includes('/api/evolve/growth') && !url.includes('overview') && init?.method === 'POST') {
        calls.push(JSON.parse(String(init.body)));
        return { ok: false, status: 500, body: { error: 'boom' } };
      }
      return undefined;
    });
    mount(<EvolvePanel summary={summary} {...props()} initialTab="skills" />);
    await flush();
    const sw = document.querySelector<HTMLButtonElement>('.cz-evolve-skill__switch .ui-switch')!;
    expect(sw.getAttribute('aria-checked')).toBe('false');
    await act(async () => { sw.click(); await Promise.resolve(); await Promise.resolve(); });
    await flush();
    expect(calls).toEqual([{ target: 'skill:cosyee:hello', included: true }]);
    expect(document.querySelector('.cz-evolve__notice')!.textContent).toContain('切换失败');
    expect(document.querySelector('.cz-evolve-skill__switch .ui-switch')!.getAttribute('aria-checked')).toBe('false');
  });

  it('「自成长」页：KPI、上报点、经验库、知识库；源码模式且与出厂不同时可写入出厂', async () => {
    const promoted: unknown[] = [];
    skillsFetch((url, init) => {
      if (url.includes('/api/evolve/promote')) { promoted.push(JSON.parse(String(init?.body))); return { ok: true, status: 200, body: { ok: true } }; }
      return undefined;
    });
    mount(<EvolvePanel summary={summary} {...props()} />);
    await flush();
    act(() => { topTab('自成长').click(); });
    await flush();
    const page = document.querySelector('.cz-evolve-growth')!;
    const kpis = [...page.querySelectorAll('.cz-evolve-kpis .cz-evolve-kpi__n')].map((n) => n.textContent);
    // 声明点位 2、30 天命中 3、平均命中率 3/6 = 50%
    expect(kpis).toEqual(['2', '3', '50%']);
    expect(page.querySelectorAll('.cz-evolve-point')).toHaveLength(2);
    expect(page.textContent).toContain('7 天 1 / 2');
    expect(page.textContent).toContain('foo / bar');
    expect(page.textContent).toContain('条有效');
    expect(page.textContent).toContain('1 条过期');
    expect(page.textContent).toContain('先读后改');
    expect(page.textContent).toContain('points.json');
    expect(page.textContent).toContain('与出厂不同');
    const write = [...page.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === '写入出厂')!;
    expect(write).toBeTruthy();
    // 确认气泡后才真正写入
    act(() => { write.click(); });
    act(() => { vi.advanceTimersByTime(1000); });
    await flush();
    const confirm = [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === '写入' );
    expect(confirm).toBeTruthy();
    await act(async () => { confirm!.click(); await Promise.resolve(); await Promise.resolve(); });
    await flush();
    expect(promoted).toEqual([{ growth: 'skill__user__foo/points.json' }]);
  });

  it('「自成长」页空状态', async () => {
    stubFetch((url) => url.includes('/growth/overview')
      ? { ok: true, status: 200, body: { points: [], notes: [], knowledge: [], sourceMode: false } }
      : url.includes('/api/evolve/issues') ? { ok: true, status: 200, body: { issues: [], summary } } : { ok: true, status: 200, body: { changes: [] } });
    mount(<EvolvePanel summary={summary} {...props()} />);
    await flush();
    act(() => { topTab('自成长').click(); });
    await flush();
    const t = document.querySelector('.cz-evolve-growth')!.textContent!;
    expect(t).toContain('经验库还是空的：CLI 执行 note add 记下的经验会出现在这里。');
    expect(t).toContain('还没有成长知识：纳入成长的对象，其上报点与规范配置会列在这里。');
  });

  it('上下文 skill 列表短暂变空再回来，选中的 skill 不跳回第一个（避免右栏接上 / 退回来回闪烁）', async () => {
    skillsFetch();
    const ctx = [{ name: 'foo', source: 'userSettings', mode: 'on' as const, tokens: 1200, onDisk: true, removable: true }];
    const el = (c: typeof ctx | undefined) => <EvolvePanel summary={summary} {...props()} initialTab="skills" focusTarget="skill:user:foo" contextSkills={c} />;
    mount(el(ctx));
    await flush();
    expect(document.querySelector('.so-head__name')!.textContent).toBe('foo');
    act(() => root!.render(el(undefined)));
    await flush();
    expect(document.querySelector('.so-head__name')!.textContent).toBe('foo');
    act(() => root!.render(el(ctx)));
    await flush();
    expect(document.querySelector('.so-head__name')!.textContent).toBe('foo');
  });

  it('Skill 页右栏接上阶段会话，「最大化」在主界面打开它', async () => {
    skillsFetch();
    const onOpenStageSession = vi.fn();
    const onStageDock = vi.fn();
    mount(
      <EvolvePanel
        summary={summary}
        {...props()}
        initialTab="skills"
        focusTarget="skill:user:foo"
        onOpenStageSession={onOpenStageSession}
        onStageDock={onStageDock}
        stageDock={{ sessionId: 'sess-foo-effect', node: <div className="mock-stage-col">会话列</div> }}
      />,
    );
    await flush();

    expect(document.querySelector('.cz-evolve')!.className).toBe('cz-evolve cz-modal');
    // foo 的「效果评估」阶段有会话记录：选中后上报给主界面接到右栏
    const steps = [...document.querySelectorAll<HTMLButtonElement>('.so-step')];
    act(() => { steps[2]!.click(); });
    expect(onStageDock).toHaveBeenLastCalledWith({ sessionId: 'sess-foo-effect', cwd: '/work/foo' });
    expect(document.querySelector('.so-chat__body .mock-stage-col')).not.toBeNull();
    const max = [...document.querySelectorAll<HTMLButtonElement>('.so-chat__head button')].find((b) => b.textContent?.includes('最大化'))!;
    expect(max).toBeTruthy();
    act(() => { max.click(); });
    expect(onOpenStageSession).toHaveBeenCalledWith('sess-foo-effect', '/work/foo', 'skill:user:foo');
    // 不再有独立的运行配置入口
    expect(document.querySelector('.so-runcfg')).toBeNull();
  });
});
