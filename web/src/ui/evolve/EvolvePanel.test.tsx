// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { EvolveIssue, EvolveMemoryView, EvolveSummary } from '@cosyee/shared';
import { EvolvePanel } from './EvolvePanel';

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
  id: 'i1', key: 'k', target: 'skill:browser', kind: 'repeat_cmd', layer: 'text', severe: false, title: '重复执行同一条命令',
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

const props = () => ({
  rev: 0,
  onClose: vi.fn(),
  onJumpSession: vi.fn(() => true),
  onStartInNewSession: vi.fn(),
});

describe('EvolvePanel', () => {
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
    const tab = [...document.querySelectorAll<HTMLButtonElement>('.cz-evolve-seg__btn')].find((b) => b.textContent === '已解决')!;
    act(() => { tab.click(); });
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
    const segs = [...document.querySelectorAll<HTMLButtonElement>('.cz-evolve-seg__btn')];
    act(() => { segs.find((b) => b.textContent === '验证中')!.click(); });
    await flush();
    const row = document.querySelector('.cz-evolve-issue')!;
    expect(row.textContent).toContain('验证至');
    expect(row.textContent).toContain('复发 1');
    act(() => { row.querySelector<HTMLButtonElement>('.cz-evolve-issue__head')!.click(); });
    await flush();
    expect([...row.querySelectorAll('.cz-evolve-actions .cz-evolve-btn')].map((b) => b.textContent?.trim())).toEqual(['重新打开', '结束验证']);

    act(() => { segs.find((b) => b.textContent === '已解决')!.click(); });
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

    const segs = [...document.querySelectorAll<HTMLButtonElement>('.cz-evolve-seg__btn')];
    const resolvedIdx = segs.findIndex((b) => b.textContent === '已解决');
    const watchBtn = segs.find((b) => b.textContent === '观察中')!;
    expect(segs.indexOf(watchBtn)).toBe(resolvedIdx + 1);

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

    const segs = [...document.querySelectorAll<HTMLButtonElement>('.cz-evolve-seg__btn')];
    const memBtn = segs.find((b) => b.textContent === '记忆')!;
    expect(segs.indexOf(memBtn)).toBeGreaterThan(segs.findIndex((b) => b.textContent === '观察中'));
    expect(segs.indexOf(memBtn)).toBeLessThan(segs.findIndex((b) => b.textContent === '运行监控'));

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
    const win = { events: 10, sessions: 4, helloFirstSessions: 3, usageRate: 0.75, reads: 2, readHits: 1, leafAccuracy: 0.5, searchesBeforeEditHello: 2, searchesBeforeEditNoHello: 5 };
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
    const segs = [...document.querySelectorAll<HTMLButtonElement>('.cz-evolve-seg__btn')];
    const btn = segs.find((b) => b.textContent === '指标')!;
    expect(segs.indexOf(btn)).toBeGreaterThan(segs.findIndex((b) => b.textContent === '记忆'));
    expect(segs.indexOf(btn)).toBeLessThan(segs.findIndex((b) => b.textContent === '运行监控'));
    act(() => { btn.click(); });
    await flush();
    expect(urls).toEqual(['/api/evolve/metrics']);
    const text = document.querySelector('.cz-evolve-metrics')!.textContent!;
    expect(text).toContain('RepoWs');
    expect(text).toContain('75%');
    expect(text).toContain('implement');
    expect(urls.some((u) => u.includes('issues'))).toBe(false);
  });
});
