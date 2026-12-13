// 开发预览：在普通网页里模拟扩展后台，用来截图验收弹窗与配对页。不进入扩展产物。
import type { Operations } from '../lib/messages';
import type { TabsItem } from '@cosyee/shared';

const now = Date.now(), h = 3600_000, d = 24 * h;
const sites = [
  ['React 19 发布说明：Actions、use() 与服务器组件', 'https://react.dev/blog/2024/12/05/react-19', ['前端', 'React'], 2 * h],
  ['Rust 异步编程指南 - 第 4 章 Pin 与 Unpin', 'https://rust-lang.github.io/async-book/04_pinning/01_chapter.html', ['Rust', '异步'], 9 * h],
  ['东京七日行程规划（含交通卡与住宿对比）', 'https://www.mafengwo.cn/gonglve/ziyouxing/12345.html', ['旅行'], 1.5 * d],
  ['PostgreSQL 16 逻辑复制性能调优实践与踩坑记录汇总', 'https://www.postgresql.org/docs/16/logical-replication.html', ['数据库', '运维', '性能'], 3 * d],
  ['How to design a good API and why it matters', 'https://research.google/pubs/how-to-design-a-good-api/', ['API 设计'], 6 * d],
  ['Figma Config 2026 Keynote recap', 'https://www.figma.com/blog/config-2026-recap/', ['设计'], 12 * d],
  ['小米 SU7 Ultra 赛道实测', 'https://www.bilibili.com/video/BV1xx411c7mD', ['视频', '汽车'], 40 * d],
] as const;
const items: TabsItem[] = sites.map(([title, url, labels, age], i) => ({
  id: 'tab_' + i, title, url, labels: [...labels], summary: '', archivedAt: now - age, lastActiveAt: now - age - 8 * d,
  profileId: i === 3 ? 'p2' : 'p1',
}));
const moves = [
  { id: 'b1', title: 'Linear', url: 'https://linear.app', fromParentId: '2', to: 'bar' as const },
  { id: 'b2', title: 'Vercel 控制台', url: 'https://vercel.com', fromParentId: '2', to: 'bar' as const },
  { id: 'b3', title: '掘金', url: 'https://juejin.cn', fromParentId: '1', to: 'category' as const, category: '技术社区' },
  { id: 'b4', title: 'V2EX', url: 'https://v2ex.com', fromParentId: '1', to: 'category' as const, category: '技术社区' },
  { id: 'b5', title: '招商银行网上银行', url: 'https://www.cmbchina.com', fromParentId: '1', to: 'category' as const, category: '金融' },
  { id: 'b6', title: '一个没分出来的书签', url: 'https://example.com', fromParentId: '1', to: 'category' as const },
];

type Scene = { state: Operations['connection'][1]['state']; email?: string | null; pages?: boolean; minutes?: number | null;
  empty?: boolean; bm?: 'fresh' | 'preview' | 'pause' | 'done'; error?: string };
const SCENES: Record<string, Scene> = {
  ready: { state: 'connected', bm: 'done', email: 'someone@example.com', pages: true },
  empty: { state: 'connected', empty: true, bm: 'fresh', email: 'someone@example.com' },
  preview: { state: 'connected', bm: 'preview' },
  pause: { state: 'connected', bm: 'pause' },
  offline: { state: 'offline', bm: 'done', email: 'someone@example.com' },
  vault: { state: 'vaultDisabled', bm: 'fresh' },
  unpaired: { state: 'unpaired', email: null, bm: 'fresh' },
  'unpaired-email': { state: 'unpaired', email: 'someone@example.com', bm: 'fresh' },
  debug: { state: 'connected', email: 'someone@example.com', minutes: 1, pages: false },
  'bad-code': { state: 'unpaired', email: null, error: 'INVALID_PAIR_CODE' },
};

export function installMock(name: string) {
  const s = SCENES[name] ?? SCENES.ready;
  const wait = <T>(v: T, ms = 120) => new Promise<T>(r => setTimeout(() => r(v), ms));
  const offline = () => Promise.reject(Object.assign(new Error('Cosyee 未运行'), { code: 'OFFLINE' }));
  const list = s.empty ? [] : items;
  const handlers: { [K in keyof Operations]: (m: any) => Promise<Operations[K][1]> } = {
    connection: () => wait({ state: s.state, port: 7878, pages: !!s.pages, minutes: s.minutes ?? null }),
    pair: () => s.error ? Promise.reject(Object.assign(new Error('x'), { code: s.error })) : wait('p1', 600),
    requestPages: () => wait(true),
    profile: () => wait({ email: s.email ?? null, profileId: 'p1', settings: s.state === 'unpaired' ? undefined : {
      profileId: 'p1', siteThresholds: {}, defaultThresholdDays: 7, excludedSites: [],
      visibleProfiles: [{ id: 'p1', name: '工作' }, { id: 'p2', name: '个人' }] } }),
    search: (m: { q?: string }) => s.state !== 'connected' ? offline() : wait({
      items: list.filter(i => !m.q || (i.title + i.url + i.labels.join()).toLowerCase().includes(m.q.toLowerCase())),
      stats: { archived: list.length, addedThisWeek: 5 } }),
    stats: () => wait({ open: s.empty ? 4 : 23, remote: s.state === 'connected' ? { archived: s.empty ? 0 : 342, addedThisWeek: s.empty ? 0 : 18 } : null }),
    idle: () => s.state === 'unpaired' || s.empty ? wait([]) : wait([
      { id: 11, url: 'https://github.com/vercel/next.js/issues/58214', title: 'App Router: revalidatePath does not clear client cache · Issue #58214', lastActiveAt: now - 6.6 * d, dueAt: now + 9 * h },
      { id: 12, url: 'https://www.zhihu.com/question/123', title: '如何评价 2026 年的前端框架格局？', lastActiveAt: now - 6.9 * d, dueAt: now + 2 * h },
      { id: 13, url: 'https://docs.python.org/3/library/asyncio.html', title: 'asyncio — Asynchronous I/O', lastActiveAt: now - 6.98 * d, dueAt: now + 20 * 60_000 },
      { id: 14, url: 'https://news.ycombinator.com/item?id=1', title: 'Show HN: A tiny database', lastActiveAt: now - 3 * d, dueAt: now + 4 * d },
    ].sort((a, b) => a.dueAt - b.dueAt)),
    archiveNow: (m: { ids: number[] }) => wait(m.ids.length, 400),
    restore: () => wait({ ok: true as const }),
    aiSearch: () => wait({ sessionId: 's1' }, 800),
    bookmarks: () => wait({
      started: s.bm === 'done',
      preview: s.bm === 'preview' || s.bm === 'pause' ? { moves, pause: s.bm === 'pause', demotions: s.bm === 'pause' ? 9 : 4 } : undefined,
      last: s.bm === 'done' ? { moves: moves.slice(0, 5), pause: false, demotions: 3 } : undefined,
      canUndo: s.bm === 'done',
      duplicates: s.bm === 'done' ? [{ url: 'https://github.com/', ids: ['a', 'b'] }, { url: 'https://mail.google.com/mail/u/0/#inbox', ids: ['c', 'd', 'e'] }] : [],
    } as Operations['bookmarks'][1]),
    preview: () => wait({ moves, pause: false, demotions: 4 }, 600),
    confirm: () => wait({ moves, pause: false, demotions: 4 }, 600),
    undoBookmarks: () => wait(true as const, 400),
    backup: () => wait([]),
    debug: () => wait(true as const),
  };
  const g = globalThis as any;
  g.chrome = {
    runtime: {
      id: 'preview',
      sendMessage: async (m: { type: keyof Operations }) => {
        try { return { ok: true, data: await handlers[m.type](m) }; }
        catch (e: any) { return { ok: false, code: e.code ?? 'ERROR', error: e.message }; }
      },
      openOptionsPage: () => {},
    },
    permissions: { request: async () => true },
    action: { setBadgeText: async () => {} },
  };
}
