// 跨机协作界面验收页：侧栏「跨机协作」组 + 跨机用户消息气泡（假数据）
// http://127.0.0.1:5173/?dev=collab-mailbox&theme=dark|light
import { useLayoutEffect } from 'react';
import { formatPeerHeader, type SessionSummary, type Workspace } from '@cosyee/shared';
import { Sidebar } from '../ui/sidebar/Sidebar';
import { UserMessage } from '../ui/flow/UserMessage';

const NOW = Date.now();
const COLLAB = 'C:\\Users\\dane\\.cosyee\\collab';
const WORKSPACES: Workspace[] = [
  { path: 'F:\\Cosyee', name: 'Cosyee' },
  { path: 'D:\\axiom', name: 'axiom' },
];

function s(id: string, cwd: string, title: string, minsAgo: number, extra: Partial<SessionSummary> = {}): SessionSummary {
  return { id, cwd, title, lastActiveAt: NOW - minsAgo * 60_000, dot: null, pinned: null, ...extra } as SessionSummary;
}
const peer = (machine: string, title: string) => ({ peer: { machine, sessionId: `src-${machine}`, title } });

const PINNED = [s('pp', COLLAB, '对齐两边的 Tailscale 版本', 30, { pinned: 'manual', ...peer('mac-mini', '升级 tailnet') })];
const SESSIONS: SessionSummary[] = [
  s('l1', 'F:\\Cosyee', '跨机信箱方案评审', 2, { dot: 'running' }),
  s('l2', 'F:\\Cosyee', '修复侧栏分组', 40),
  s('l3', 'D:\\axiom', '整理回测数据', 120),
  s('p1', COLLAB, '修复 iOS 构建签名', 1, { dot: 'running', ...peer('mac-mini', '发版前检查') }),
  s('p2', COLLAB, '查一下 nightly 失败的日志', 15, peer('build-box', 'CI 巡检')),
  s('p3', COLLAB, '统计磁盘占用', 60 * 26, peer('nas', '')),
  ...PINNED,
];

const MSG_A = formatPeerHeader(
  { machine: 'mac-mini', title: '发版前检查' },
  '在本机跑一遍 `npm run build`，把 **签名失败** 的完整报错贴回来，并检查钥匙串里证书是否过期。',
);
const MSG_B = formatPeerHeader({ machine: 'build-box' }, '追加：顺便看下最近 3 次 nightly 的耗时变化。');
const MSG_LONG = formatPeerHeader(
  { machine: 'nas', title: '一个非常非常长的来源会话标题，用来检查顶部来源行在窄宽时的截断表现是否正常' },
  Array.from({ length: 24 }, (_, i) => `第 ${i + 1} 步：检查对应目录并记录结果。`).join('\n'),
);

export default function CollabMailboxDev() {
  useLayoutEffect(() => {
    const t = new URLSearchParams(location.search).get('theme');
    if (t === 'dark' || t === 'light') document.documentElement.dataset.theme = t;
  }, []);
  return (
    <div className="dev-collab" style={{ display: 'flex', height: '100vh', background: 'var(--bg)' }}>
      <div className="dev-collab__side" style={{ flex: '0 0 auto', width: 'var(--sidebar-w, 272px)', background: 'var(--bg-sidebar)', display: 'flex' }}>
        <Sidebar
          workspaces={WORKSPACES}
          sessions={SESSIONS}
          pinned={PINNED}
          deleted={[]}
          currentSessionId="p1"
          account={null}
          collabDir={COLLAB}
          onNewSession={() => {}}
          onCollapse={() => {}}
          onSelectSession={() => {}}
          onTogglePin={() => {}}
          onDeleteSession={() => {}}
          onRestoreSession={() => {}}
          onPurgeSession={() => {}}
          onDeleteSessions={() => {}}
          onRestoreSessions={() => {}}
          onPurgeSessions={() => {}}
        />
      </div>
      <main className="dev-collab__flow" style={{ flex: 1, minWidth: 0, overflow: 'auto', padding: 'var(--sp-5)', display: 'flex', flexDirection: 'column', gap: 'var(--sp-5)' }}>
        <UserMessage text="普通的本机用户消息：帮我看下侧栏分组。" attachments={[]} />
        <UserMessage text={MSG_A} attachments={[]} onFork={() => {}} />
        <UserMessage text={MSG_B} attachments={[]} />
        <UserMessage text={MSG_LONG} attachments={[]} />
      </main>
    </div>
  );
}
