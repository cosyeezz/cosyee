// 自我优化面板调试页：http://127.0.0.1:5273/?dev=evolve（走 vite 代理到本机服务，用真实接口数据，不做 mock）
// 参数：tab=issues|proposals|skills|growth|memory|run 直接打开面板并落在该页；theme=dark|light；mock=src|src0|plain 时改用本页内置的假数据（src = 源码模式，带 sourceRepo 与源码层问题；
// src0 = 源码模式但没有源码层问题；plain = 非源码模式）；open=1 时一进页面就打开面板（便于用真实鼠标坐标测悬停），
// 用来截图对比底部「优化 / 解决 bug」与已解决项的修复提交，不依赖本机服务里恰好有什么问题。
// 页面上的「入口图标」用来验证原位放大（FLIP）与关闭路径；「预览轻提示」用真实摘要里的第一个对象弹一次提示。
// 接口还没就绪（404）时面板显示空态，不会崩。
import { useEffect, useState } from 'react';
import type { EvolveChange, EvolveGrowthOverview, EvolveIssue, EvolveMetric, EvolveMetrics, EvolveProposal, EvolveSkillRow, EvolveSkillStructure, EvolveSummary, EvolveTarget } from '@cosyee/shared';
import '../styles/tokens.css';
import '../styles/motion.css';
import '../ui/sidebar/Sidebar.css';
import { socket } from '../core/api';
import { EvolveEntry } from '../ui/evolve/EvolveEntry';
import { EvolvePanel } from '../ui/evolve/EvolvePanel';
import { EvolveToast } from '../ui/evolve/EvolveToast';
import { EVOLVE_COMMAND, STATUS_TAB, targetLabel, type EvolveTab } from '../ui/evolve/model';
import { useEvolveFeed } from '../ui/evolve/useEvolveFeed';

const MOCK = new URLSearchParams(location.search).get('mock');
if (MOCK === 'src' || MOCK === 'src0' || MOCK === 'plain') installMock(MOCK !== 'plain', MOCK !== 'src0');

function mockMetrics(): EvolveMetrics {
  const hw = (events: number, usage: number | null, acc: number | null) => ({
    events, missRate: 0.05, sessions: 12, helloFirstSessions: 7, usageRate: usage, reads: 9, readHits: 7, leafAccuracy: acc,
    searchesBeforeEditHello: 3.2, searchesBeforeEditNoHello: 8.5,
  });
  const aw = (jobs: number, ok: number | null) => ({
    jobs, successRate: ok, avgRetries: 0.2, avgDurationMs: 95_000, avgToolCalls: 14.5, medianPeakContextTokens: 48_000,
    redelegatedRate: 0.05, outOfScopeRate: 0, jobErrorRate: 0.1,
  });
  return {
    at: Date.now(),
    hello: [
      { wsKey: 'F--Repo', name: 'Repo', d7: hw(40, 0.6, 0.8), d30: hw(160, 0.58, 0.77), staleLeaves: 3, kbMiss: 2, helloOnlySample: false },
      { wsKey: 'F--Other', name: 'Other', d7: hw(0, null, null), d30: hw(12, 0.2, 0.4), staleLeaves: 0, kbMiss: 0, helloOnlySample: false },
    ],
    agents: [
      { agent: 'implement', d7: aw(8, 0.88), d30: aw(31, 0.9) },
      { agent: 'research', d7: aw(5, 1), d30: aw(22, 0.95) },
    ],
  };
}

function metric(actual: number, limit?: number): EvolveMetric {
  return { actual, ...(limit !== undefined ? { limit } : {}), over: limit !== undefined && actual > limit };
}

function mockStructure(target: string, over: boolean): EvolveSkillStructure {
  return {
    target,
    hasSpec: !target.endsWith('plain'),
    specType: target.includes('catalog') ? 'catalog' : 'specialist',
    description: metric(over ? 260 : 140, 200),
    skillMd: metric(over ? 5600 : 2100, 4000),
    sections: [
      { name: '（前言）', ...metric(180, 400) },
      { name: '## 何时使用', ...metric(520, 800) },
      { name: '## 流程', ...metric(over ? 1900 : 700, 1200) },
      { name: '## 硬性规则', ...metric(340) },
    ],
    references: [
      { file: 'references/usage.md', ...metric(over ? 4200 : 1600, 3000) },
      { file: 'references/faq.md', ...metric(820) },
    ],
    hardRules: metric(over ? 12 : 5, 8),
    overLimits: over
      ? [
          { item: 'description', actual: 260, limit: 200 },
          { item: 'SKILL.md', actual: 5600, limit: 4000 },
          { item: '## 流程', actual: 1900, limit: 1200 },
          { item: 'references/usage.md', actual: 4200, limit: 3000 },
          { item: '硬性规则', actual: 12, limit: 8 },
        ]
      : [],
  };
}

function mockSkills(): EvolveSkillRow[] {
  const row = (target: string, kind: 'builtin' | 'user', included: boolean, over: boolean, openIssues = 0, nullStructure = false): EvolveSkillRow => ({
    target,
    name: target.split(':').pop()!,
    kind,
    included,
    candidate: !target.endsWith('evolve'),
    structure: nullStructure ? null : mockStructure(target, over),
    openIssues,
  });
  return [
    row('skill:cosyee:browser', 'builtin', true, true, 3),
    row('skill:cosyee:hello', 'builtin', true, false, 1),
    row('skill:cosyee:delegate-catalog', 'builtin', false, false),
    row('skill:cosyee:ui-design', 'builtin', false, false),
    row('skill:cosyee:social', 'builtin', true, false),
    row('skill:cosyee:video', 'builtin', false, false),
    row('skill:cosyee:evolve', 'builtin', false, false),
    row('skill:user:my-notes-plain', 'user', false, false),
    row('skill:user:old-helper', 'user', false, false, 0, true),
  ];
}

function mockGrowth(): EvolveGrowthOverview {
  const pt = (target: string, point: string, trigger: string, hits7: number, uses7: number, hits30: number, uses30: number, usesFrom: 'hello' | 'trace' | 'none') => ({
    target, point, trigger, hits7, uses7, hits30, uses30, rate30: usesFrom === 'none' || uses30 === 0 ? null : hits30 / uses30, usesFrom,
  });
  return {
    sourceMode: true,
    points: [
      pt('skill:cosyee:browser', 'browser.shot_blank', '截图结果是空白页或加载中的占位页时', 4, 12, 11, 40, 'trace'),
      pt('skill:cosyee:browser', 'browser.ref_stale', '点击 ref 报「元素已失效」，需要重新取快照后再操作的情况', 2, 9, 6, 31, 'trace'),
      pt('skill:cosyee:hello', 'hello.leaf_missing', '按索引找不到叶子文件', 1, 20, 3, 78, 'hello'),
      pt('skill:cosyee:hello', 'hello.stale', '叶子内容与代码不符', 0, 20, 2, 78, 'hello'),
      pt('skill:cosyee:social', 'social.cooldown', '站点进入风控冷却期', 0, 0, 0, 0, 'hello'),
      pt('skill:cosyee:social', 'social.login_lost', '登录态检测失败但页面仍可访问', 1, 0, 1, 0, 'none'),
    ],
    notes: [
      { skill: 'browser', object: 'ref 失效', valid: 6, expired: 2, top: [{ text: '点击前先重新 snapshot，不要复用上一轮的 ref', score: 5 }, { text: '页面跳转后 ref 全部作废', score: 3 }] },
      { skill: 'hello', object: '叶子索引', valid: 3, expired: 0, top: [{ text: '先 open 领域再 read 叶子，不要直接猜路径', score: 4 }] },
      { skill: 'social', object: '风控冷却', valid: 1, expired: 4, top: [{ text: '冷却期内不要重试登录', score: 2 }] },
    ],
    knowledge: [
      { target: 'skill:cosyee:browser', dir: 'skill__cosyee__browser', files: [{ name: 'points.json', user: true, differs: true }, { name: 'spec.json', user: false, differs: false }] },
      { target: 'skill:cosyee:hello', dir: 'skill__cosyee__hello', files: [{ name: 'points.json', user: true, differs: false }, { name: 'spec.json', user: true, differs: false }] },
      { target: 'skill:cosyee:social', dir: 'skill__cosyee__social', files: [{ name: 'points.json', user: false, differs: false }] },
    ],
  };
}

function mockProposals(): { pending: EvolveProposal[]; resolved: EvolveProposal[] } {
  const now = Date.now();
  const base = { issueIds: [] as string[], decisions: [] as EvolveProposal['decisions'] };
  const pending: EvolveProposal[] = [
    {
      ...base,
      id: 'p-1',
      createdAt: now - 25 * 60_000,
      sessionId: 's-evolve-1',
      target: 'skill:cosyee:browser',
      summary: ['收紧 browser 的截图说明，并统一参数名', '把 --wait-ms 改为 --wait，与脚本保持一致', '删除已过时的「连拍」提示'],
      status: 'pending',
      items: [
        {
          id: 'i1',
          title: '统一等待参数名',
          evidence: {
            diff: [
              '--- a/skills/browser/SKILL.md',
              '+++ b/skills/browser/SKILL.md',
              '@@ -12,4 +12,4 @@',
              ' ## 截图',
              '-截图前先等待页面稳定，参数 --wait-ms 默认 500 毫秒。',
              '+截图前先等待页面稳定，参数 --wait 默认 500 ms。',
              ' 连拍会让页面反复重绘。',
              '@@ -40,3 +40,3 @@',
              '-Use the shot command to take a screenshot, then verify the result.',
              '+Use the shot command to capture a screenshot, then check the result.',
            ].join('\n'),
          },
        },
        { id: 'i2', title: '删除「连拍」提示', evidence: { diff: ['@@ -20,3 +20,2 @@', ' 保持页面稳定', '-不要连续截图', ' 其他不变'].join('\n') } },
      ],
    },
    {
      ...base,
      id: 'p-2',
      createdAt: now - 3 * 3_600_000,
      sessionId: 's-evolve-2',
      target: 'skill:user:my-notes-plain',
      summary: ['为 my-notes 增加上报点规则并迁移旧经验', '新增 2 条规则：先读后写、写后复读', '旧经验文件迁移到 notes/ 目录'],
      status: 'pending',
      items: [
        {
          id: 'j1',
          title: '新增写入规则',
          evidence: {
            rules: '1. 写入前先读取目标文件的当前内容\n2. 写入后复读一次，确认没有被其他会话覆盖',
            rendered: '## 上报\n\n遇到「写入被覆盖」时执行 cosyee-evolve note add ...',
          },
        },
        { id: 'j2', title: '迁移旧经验', evidence: { migration: 'mv memory/*.md notes/\n更新索引中的链接路径' } },
        { id: 'j3', title: '补充说明文字', evidence: {} },
      ],
    },
  ];
  const resolved: EvolveProposal[] = [
    {
      ...base,
      id: 'p-0',
      createdAt: now - 2 * 86_400_000,
      resolvedAt: now - 86_400_000,
      sessionId: 's-evolve-0',
      target: 'skill:cosyee:hello',
      summary: ['精简 hello 的读取流程说明', '合并两段重复的步骤', '保留原有的硬性规则'],
      status: 'resolved',
      items: [
        { id: 'k1', title: '合并重复步骤', evidence: {} },
        { id: 'k2', title: '改写开头说明', evidence: {} },
        { id: 'k3', title: '删除示例', evidence: {} },
      ],
      decisions: [
        { itemId: 'k1', verdict: 'adopt' },
        { itemId: 'k2', verdict: 'adopt_modified', note: '保留第一句，其余合并' },
        { itemId: 'k3', verdict: 'reject', note: '示例对新手有用' },
      ],
    },
  ];
  return { pending, resolved };
}

function installMock(src: boolean, withBugs: boolean) {
  const now = Date.now();
  const ev = (sessionId: string, tool: string, summary: string, durationMs: number) =>
    ({ at: now - 3_600_000, sessionId, calls: [{ tool, summary, durationMs, status: 'ok' as const }] });
  const mk = (o: Partial<EvolveIssue> & Pick<EvolveIssue, 'id' | 'target' | 'title'>): EvolveIssue => ({
    key: o.id, point: 'exec_issue', kind: 'other', layer: 'text', severe: false, count: 1, firstAt: now - 86_400_000, lastAt: now - 600_000,
    status: 'open', evidence: [], ...o,
  });
  const open: EvolveIssue[] = [
    mk({ id: 'o1', target: 'skill:cosyee:browser', kind: 'repeat_cmd', title: '重复执行同一条截图命令', count: 4, suggestion: '截图前先等待页面稳定，避免连拍。', evidence: [ev('s-1', 'Bash', 'cosyee-browser shot', 2100)] }),
    mk({ id: 'o2', target: 'tool:bash', kind: 'slow_call', layer: 'code', severe: true, title: '构建命令超过 90 秒仍在前台阻塞', count: 3, suggestion: '给 bash 工具加后台模式，超时后转后台。', evidence: [ev('s-2', 'Bash', 'npm run build', 92_000)] }),
    mk({ id: 'o3', target: 'skill:cosyee:browser', kind: 'stuck', layer: 'code', title: '页面加载卡住后没有超时退出', count: 2 }),
    mk({ id: 'o4', target: 'agent:research', kind: 'retry_loop', title: '同一个文件反复读取', count: 1 }),
  ];
  const resolved: EvolveIssue[] = [
    mk({ id: 'r1', target: 'tool:bash', kind: 'slow_call', layer: 'code', status: 'resolved', title: '长时间命令阻塞前台', count: 5, lastAt: now - 7_200_000, fixCommit: 'a3f9c21e8b04d7f6c51e2a9b3d0f4e7c18a6b2d5' }),
    mk({ id: 'r2', target: 'skill:cosyee:browser', kind: 'doc_mismatch', layer: 'text', status: 'resolved', title: '说明里的参数名与脚本不一致', count: 2, lastAt: now - 9_000_000, changeId: 'c1' }),
  ];
  const summary: EvolveSummary = {
    enabled: true,
    threshold: 3,
    due: ['skill:cosyee:browser'],
    sourceMode: src,
    ...(src ? { sourceRepo: 'F:\\Cosyee' } : {}),
    targets: [
      { target: 'skill:cosyee:browser', label: '技能: browser', count: 6, severe: false, due: true, chars: { current: 900, factory: 800, limit: 920 } },
      { target: 'tool:bash', label: '工具: bash', count: 3, severe: true, due: true },
      { target: 'agent:research', label: '子代理: research', count: 1, severe: false, due: false },
      { target: 'global:injection', label: '全局注入', count: 0, severe: false, due: false, chars: { current: 210, factory: 210, limit: 300 } },
    ],
  };
  const changes: EvolveChange[] = [
    { id: 'c1', at: now - 9_000_000, files: [{ file: 'browser/SKILL.md', before: '参数 --wait-ms\n其余不变', after: '参数 --wait\n其余不变' }], reasons: ['说明里的参数名与脚本对齐'], issueIds: ['r2'] },
  ];
  const lists: Record<string, EvolveIssue[]> = { open: withBugs ? open : open.filter((i) => i.layer !== 'code'), resolved, ignored: [] };
  const skills = mockSkills();
  const proposals = mockProposals();
  const real = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    if (url.includes('/api/evolve/issues?')) return json({ issues: lists[new URL(url, location.href).searchParams.get('status') ?? 'open'] ?? [], summary });
    if (url.includes('/api/evolve/changes')) return json({ changes });
    if (url.includes('/api/evolve/list')) return json({ files: [] });
    if (url.includes('/api/evolve/metrics')) return json(mockMetrics());
    if (url.includes('/api/evolve/skills')) return json({ skills });
    if (url.includes('/api/evolve/growth/overview')) return json(mockGrowth());
    if (url.includes('/api/evolve/growth')) return json({ ok: true, included: [] });
    if (url.includes('/api/evolve/promote')) return json({ ok: true });
    if (/\/api\/evolve\/proposals\/[^/?]+\/decide/.test(url)) {
      const id = decodeURIComponent(url.split('/proposals/')[1]!.split('/')[0]!);
      const hit = proposals.pending.find((p) => p.id === id);
      if (hit) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { decisions: EvolveProposal['decisions'] };
        const done: EvolveProposal = { ...hit, status: 'resolved', decisions: body.decisions, resolvedAt: Date.now() };
        proposals.pending = proposals.pending.filter((p) => p.id !== id);
        proposals.resolved = [done, ...proposals.resolved];
        return json({ ok: true, proposal: done, delivered: 'ok' });
      }
      return json({ ok: true, proposal: hit, delivered: 'not_found' });
    }
    if (url.includes('/api/evolve/proposals')) {
      const status = new URL(url, location.href).searchParams.get('status');
      return json({ proposals: status === 'resolved' ? proposals.resolved : status === 'pending' ? proposals.pending : [...proposals.pending, ...proposals.resolved] });
    }
    if (url.includes('/api/evolve/')) return json({ ok: true });
    return real(input, init);
  };
}

export default function EvolveDev() {
  const feed = useEvolveFeed();
  const params = new URLSearchParams(location.search);
  const [theme, setTheme] = useState<'dark' | 'light'>(() => (params.get('theme') === 'light' ? 'light' : 'dark'));
  // tab=issues|proposals|skills|growth|memory|run 时一进页面就打开面板并落在该页
  const tabParam = params.get('tab');
  const initialTab = (STATUS_TAB as readonly string[]).includes(tabParam ?? '') ? (tabParam as EvolveTab) : undefined;
  const [open, setOpen] = useState<{ target: EvolveTarget | null } | null>(() => (params.get('open') === '1' || initialTab ? { target: null } : null));
  const [preview, setPreview] = useState<{ target: EvolveTarget; seq: number } | null>(null);
  const [log, setLog] = useState<string[]>([]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  useEffect(() => {
    socket.connect();
  }, []);

  const note = (s: string) => setLog((l) => [s, ...l].slice(0, 6));
  const first = feed.summary?.targets[0]?.target ?? null;

  return (
    <div style={{ minHeight: '100vh', padding: 24, background: 'var(--bg)', color: 'var(--text)', fontSize: 13 }}>
      <h1 style={{ fontSize: 16, margin: '0 0 12px' }}>自我优化面板（真实接口）</h1>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <span style={{ padding: 6, border: '1px solid var(--border)', borderRadius: 8, background: 'var(--bg-sidebar)' }}>
          <EvolveEntry due={feed.summary?.due.length ?? 0} onOpen={() => setOpen({ target: null })} />
        </span>
        <button type="button" onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}>
          {theme === 'dark' ? '切换浅色' : '切换深色'}
        </button>
        <button type="button" disabled={!first} onClick={() => first && setPreview({ target: first, seq: Date.now() })}>
          预览轻提示
        </button>
        <span style={{ color: 'var(--text-3)' }}>
          {feed.summary ? `${feed.summary.targets.length} 个对象，${feed.summary.due.length} 个达到阈值，阈值 ${feed.summary.threshold}` : '摘要尚未读取到（接口未就绪时为空）'}
        </span>
      </div>
      <pre style={{ marginTop: 16, color: 'var(--text-3)', fontSize: 12 }}>{log.join('\n')}</pre>

      {open && (
        <EvolvePanel
          summary={feed.summary}
          rev={feed.rev}
          focusTarget={open.target}
          initialTab={initialTab}
          onClose={() => setOpen(null)}
          onJumpSession={(id) => { note(`跳转会话 ${id}`); return false; }}
          onStartInNewSession={(text, cwd) => note(`预填并新建会话${cwd ? `（${cwd}）` : ''}：${text}`)}
        />
      )}
      <EvolveToast
        toast={preview ?? feed.toast}
        label={(preview ?? feed.toast) ? targetLabel(feed.summary, (preview ?? feed.toast)!.target) : ''}
        suppressed={!!open}
        onOpen={(t) => { setPreview(null); feed.dismissToast(); setOpen({ target: t }); }}
        onLaunch={() => note(`预填并新建会话：${EVOLVE_COMMAND}`)}
        onDismiss={() => { setPreview(null); feed.dismissToast(); }}
      />
    </div>
  );
}
