// 「跨机协同」正式面板验收页（内联渲染 + 假数据）：
// http://127.0.0.1:5273/?dev=collab-panel&theme=dark|light&state=ok|empty|loading|error
import { useLayoutEffect, useMemo } from 'react';
import type { CollabInfo, CollabPeersResponse, CollabSettings, SessionSummary } from '@cosyee/shared';
import CollabPanel, { type CollabClient } from '../ui/collab/CollabPanel';

const NOW = Date.UTC(2026, 11, 3, 8, 0, 0);
const PEERS: CollabPeersResponse = {
  self: 'desktop-3q5541l',
  peers: [
    { name: 'mac-mini', agent: 'mac-mini', url: 'http://100.64.0.2:7878', os: 'macOS', version: '0.9.3', online: true },
    { name: 'build-box', agent: 'remote-build-box', url: 'http://100.64.0.3:7878', os: 'linux', version: '0.9.3', online: true },
    { name: 'nas', agent: 'nas', url: 'http://100.64.0.4:7878', os: 'linux', online: false },
  ],
};
const INFO: CollabInfo = { version: '0.9.3', machine: 'desktop-3q5541l', workspace: 'C:\\Users\\dane', defaults: { model: 'sonnet', effort: 'medium' }, os: 'windows' };

function session(id: string, machine: string, src: string, title: string, minsAgo: number, running = false): SessionSummary {
  return {
    id,
    cwd: INFO.workspace,
    title,
    lastActiveAt: NOW - minsAgo * 60_000,
    phase: running ? 'running' : 'idle',
    dot: running ? 'running' : null,
    peer: { machine, sessionId: src, title },
  } as unknown as SessionSummary;
}
const SESSIONS: SessionSummary[] = [
  session('a1', 'mac-mini', 'src-1', '修复 iOS 构建签名', 1, true),
  session('a2', 'mac-mini', 'src-1', '修复 iOS 构建签名', 12),
  session('b1', 'build-box', 'src-2', '查一下 nightly 失败的日志', 3),
  session('c1', 'mac-mini', 'src-3', '对齐两边的 tailscale 版本', 60 * 26),
];

type State = 'ok' | 'empty' | 'loading' | 'error';

function makeClient(state: State): CollabClient {
  const never = new Promise<never>(() => {});
  return {
    peers: () => (state === 'loading' ? never : state === 'error' ? Promise.reject(new Error('连接被拒绝')) : Promise.resolve(state === 'empty' ? { ...PEERS, peers: [] } : PEERS)),
    info: () => (state === 'loading' ? never : Promise.resolve(INFO)),
    settings: () => Promise.resolve<CollabSettings>({}),
    saveSettings: (s) => Promise.resolve(s),
  };
}

export default function CollabPanelDev() {
  const params = new URLSearchParams(location.search);
  const state = (['ok', 'empty', 'loading', 'error'] as State[]).find((s) => s === params.get('state')) ?? 'ok';
  useLayoutEffect(() => {
    const t = params.get('theme');
    if (t === 'dark' || t === 'light') document.documentElement.dataset.theme = t;
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const client = useMemo(() => makeClient(state), [state]);
  return (
    <div style={{ minHeight: '100vh', padding: 'var(--sp-5)', background: 'var(--bg)' }}>
      <CollabPanel
        open
        inline
        onClose={() => {}}
        sessions={state === 'ok' ? SESSIONS : []}
        onJump={() => true}
        client={client}
        now={NOW}
      />
    </div>
  );
}
