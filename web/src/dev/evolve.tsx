// 自我优化面板调试页：http://127.0.0.1:5273/?dev=evolve（走 vite 代理到本机服务，用真实接口数据，不做 mock）
// 参数：theme=dark|light；mock=src|src0|plain 时改用本页内置的假数据（src = 源码模式，带 sourceRepo 与源码层问题；
// src0 = 源码模式但没有源码层问题；plain = 非源码模式）；open=1 时一进页面就打开面板（便于用真实鼠标坐标测悬停），
// 用来截图对比底部「优化 / 解决 bug」与已解决项的修复提交，不依赖本机服务里恰好有什么问题。
// 页面上的「入口图标」用来验证原位放大（FLIP）与关闭路径；「预览轻提示」用真实摘要里的第一个对象弹一次提示。
// 接口还没就绪（404）时面板显示空态，不会崩。
import { useEffect, useState } from 'react';
import type { EvolveChange, EvolveIssue, EvolveMetrics, EvolveSummary, EvolveTarget } from '@cosyee/shared';
import '../styles/tokens.css';
import '../styles/motion.css';
import '../ui/sidebar/Sidebar.css';
import { socket } from '../core/api';
import { EvolveEntry } from '../ui/evolve/EvolveEntry';
import { EvolvePanel } from '../ui/evolve/EvolvePanel';
import { EvolveToast } from '../ui/evolve/EvolveToast';
import { EVOLVE_COMMAND, targetLabel } from '../ui/evolve/model';
import { useEvolveFeed } from '../ui/evolve/useEvolveFeed';

const MOCK = new URLSearchParams(location.search).get('mock');
if (MOCK === 'src' || MOCK === 'src0' || MOCK === 'plain') installMock(MOCK !== 'plain', MOCK !== 'src0');

function mockMetrics(): EvolveMetrics {
  const hw = (events: number, usage: number | null, acc: number | null) => ({
    events, sessions: 12, helloFirstSessions: 7, usageRate: usage, reads: 9, readHits: 7, leafAccuracy: acc,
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

function installMock(src: boolean, withBugs: boolean) {
  const now = Date.now();
  const ev = (sessionId: string, tool: string, summary: string, durationMs: number) =>
    ({ at: now - 3_600_000, sessionId, calls: [{ tool, summary, durationMs, status: 'ok' as const }] });
  const mk = (o: Partial<EvolveIssue> & Pick<EvolveIssue, 'id' | 'target' | 'title'>): EvolveIssue => ({
    key: o.id, kind: 'other', layer: 'text', severe: false, count: 1, firstAt: now - 86_400_000, lastAt: now - 600_000,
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
  const real = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    if (url.includes('/api/evolve/issues?')) return json({ issues: lists[new URL(url, location.href).searchParams.get('status') ?? 'open'] ?? [], summary });
    if (url.includes('/api/evolve/changes')) return json({ changes });
    if (url.includes('/api/evolve/list')) return json({ files: [] });
    if (url.includes('/api/evolve/metrics')) return json(mockMetrics());
    if (url.includes('/api/evolve/')) return json({ ok: true });
    return real(input, init);
  };
}

export default function EvolveDev() {
  const feed = useEvolveFeed();
  const params = new URLSearchParams(location.search);
  const [theme, setTheme] = useState<'dark' | 'light'>(() => (params.get('theme') === 'light' ? 'light' : 'dark'));
  const [open, setOpen] = useState<{ target: EvolveTarget | null } | null>(() => (params.get('open') === '1' ? { target: null } : null));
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
