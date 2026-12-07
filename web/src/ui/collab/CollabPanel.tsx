// 「跨机协同」浮层（A2 现代质感）：大数字头 + 在线占比条 → 可协同机器 → 收到的协同会话 → 协同工作空间页脚。
// 机器来自 /api/collab/peers（tailnet 里在线的其他 Cosyee）；收到的会话来自本机会话列表里带 peer 来源的会话，
// 按「来源机器 + 来源会话」归组，点一行跳到该组最新的会话。
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { CollabInfo, CollabPeer, CollabPeersResponse, CollabSettings, SessionSummary } from '@cosyee/shared';
import { api } from '../../core/api';
import { machineLabel, useLocalMachine } from '../../core/localMachine';
import { Icon } from '../icons/Icon';
import { Button, GhostButton, IconButton, StatusDot, TextField } from '../kit';
import { formatRelativeTime } from '../sidebar/formatTime';
import { inertLeaving, useAlwaysPresence } from '../twofa/motion';
import './CollabPanel.css';

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export interface CollabClient {
  peers(refresh?: boolean): Promise<CollabPeersResponse>;
  info(): Promise<CollabInfo>;
  settings(): Promise<CollabSettings>;
  saveSettings(s: CollabSettings): Promise<CollabSettings>;
}

const defaultClient: CollabClient = {
  peers: (refresh) => api.collabPeers(refresh),
  info: () => api.collabInfo(),
  settings: () => api.getCollabSettings(),
  saveSettings: (s) => api.setCollabSettings(s),
};

export interface CollabPanelProps {
  open: boolean;
  onClose: () => void;
  /** 本机会话（只看带 peer 来源的） */
  sessions: readonly SessionSummary[];
  /** 跳到会话；返回 false = 列表里找不到 */
  onJump: (id: string) => boolean | void;
  /** 协同工作空间改了（上层据此重读该目录的会话） */
  onWorkspaceChange?: (dir: string) => void;
  inline?: boolean;
  client?: CollabClient;
  now?: number;
}

export interface CollabReceived {
  key: string;
  machine: string;
  title: string;
  count: number;
  running: boolean;
  latestId: string;
  latestAt: number;
}

/** 带 peer 来源的会话按「来源机器 + 来源会话」归组，组按最近活动倒序 */
export function collabReceived(sessions: readonly SessionSummary[]): CollabReceived[] {
  const map = new Map<string, CollabReceived>();
  for (const s of sessions) {
    if (s.hidden) continue;
    const p = s.peer;
    if (!p) continue;
    const key = `${p.machine}|${p.sessionId}`;
    const hit = map.get(key);
    const running = s.dot === 'running' || s.dot === 'waiting';
    if (!hit) {
      map.set(key, { key, machine: p.machine, title: p.title, count: 1, running, latestId: s.id, latestAt: s.lastActiveAt });
      continue;
    }
    hit.count += 1;
    hit.running ||= running;
    if (s.lastActiveAt > hit.latestAt) {
      hit.latestAt = s.lastActiveAt;
      hit.latestId = s.id;
      if (p.title.trim()) hit.title = p.title;
    }
  }
  return [...map.values()].sort((a, b) => b.latestAt - a.latestAt);
}

export function collabOsKey(os?: string): 'mac' | 'win' | 'linux' | 'other' {
  const o = (os ?? '').toLowerCase();
  if (o.startsWith('mac') || o === 'darwin') return 'mac';
  if (o.startsWith('win')) return 'win';
  if (o === 'linux') return 'linux';
  return 'other';
}

function Workspace({
  info,
  settings,
  client,
  onSaved,
}: {
  info: CollabInfo | null;
  settings: CollabSettings | null;
  client: CollabClient;
  onSaved: (dir: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const path = info?.workspace ?? '';
  const isDefault = !settings?.workspace;

  const save = async () => {
    setSaving(true);
    setErr(null);
    try {
      await client.saveSettings({ workspace: draft.trim() || undefined });
      const next = await client.info();
      onSaved(next.workspace);
      setEditing(false);
    } catch (e) {
      setErr(errText(e));
    } finally {
      setSaving(false);
    }
  };

  if (editing) {
    return (
      <div className="cz-collab-ws cz-collab-ws--edit">
        <div className="cz-collab-ws__row">
          <TextField
            size="sm"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') { e.preventDefault(); void save(); }
              if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setEditing(false); }
            }}
            placeholder="留空 = ~/.cosyee/collab-workspace"
            aria-label="协同工作空间"
            autoFocus
          />
          <GhostButton onClick={() => setEditing(false)} disabled={saving}>取消</GhostButton>
          <Button size="sm" variant="primary" onClick={() => void save()} disabled={saving}>保存</Button>
        </div>
        {err && <p className="cz-collab-ws__err" role="alert">{err}</p>}
      </div>
    );
  }
  return (
    <div className="cz-collab-ws">
      <Icon name="folder" size={14} className="cz-collab-ws__ic" />
      <div className="cz-collab-ws__text">
        <span className="cz-collab-ws__label" title="别的机器委派过来的任务在这个目录里执行">协同工作空间</span>
        {path ? (
          <span className="cz-collab-ws__path" title={path}>{path}{isDefault ? '（默认）' : ''}</span>
        ) : (
          <span className="cz-collab-ws__path is-pending">读取中…</span>
        )}
      </div>
      <GhostButton
        onClick={() => { setDraft(settings?.workspace ?? ''); setErr(null); setEditing(true); }}
        disabled={!info}
      >
        更改
      </GhostButton>
    </div>
  );
}

export default function CollabPanel({
  open,
  onClose,
  sessions,
  onJump,
  onWorkspaceChange,
  inline = false,
  client = defaultClient,
  now,
}: CollabPanelProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const { mounted, leaving } = useAlwaysPresence(inline || open, panelRef, 130);
  const [anchorPos, setAnchorPos] = useState<{ top: number; right: number } | null>(null);
  const [peers, setPeers] = useState<CollabPeersResponse | null>(null);
  const [info, setInfo] = useState<CollabInfo | null>(null);
  const [settings, setSettings] = useState<CollabSettings | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (refresh: boolean) => {
    setLoading(true);
    setError(null);
    // 三个接口各自落地：机器探测失败时工作空间照样能看能改
    const [p, i, s] = await Promise.allSettled([client.peers(refresh), client.info(), client.settings()]);
    if (p.status === 'fulfilled') setPeers(p.value);
    if (i.status === 'fulfilled') setInfo(i.value);
    if (s.status === 'fulfilled') setSettings(s.value);
    const failed = [p, i].find((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failed) setError(errText(failed.reason));
    setLoading(false);
  }, [client]);

  useEffect(() => {
    if (open || inline) void load(false);
  }, [open, inline, load]);

  useLayoutEffect(() => {
    if (inline || !open || window.matchMedia?.('(max-width: 600px)').matches) {
      setAnchorPos(null);
      return;
    }
    const trigger = document.querySelector<HTMLElement>('[data-collab-trigger]') ?? document.querySelector<HTMLElement>('[data-toolbox-trigger]');
    const r = trigger?.getBoundingClientRect();
    if (!r || (r.width === 0 && r.height === 0)) {
      setAnchorPos(null);
      return;
    }
    setAnchorPos({ top: Math.round(r.bottom + 6), right: Math.max(12, Math.round(window.innerWidth - r.right)) });
  }, [inline, open]);

  useEffect(() => {
    if (!open || inline) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null;
      if (!t || panelRef.current?.contains(t)) return;
      if (t.closest('[data-toolbox-trigger]') || t.closest('cosyee-titlebar') || t.closest('.cz-shell__expand')) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      onClose();
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, inline, onClose]);

  const received = useMemo(() => collabReceived(sessions), [sessions]);
  const localMachine = useLocalMachine(received.length > 0);

  if (!mounted) return null;

  const list: CollabPeer[] = peers?.peers ?? [];
  const online = list.filter((p) => p.online).length;
  const first = !peers && (loading || !error);
  const t = now ?? Date.now();

  const content = (
    <div
      ref={panelRef}
      className={`cz-collab${inline ? ' is-inline' : ''}${leaving ? ' is-leaving' : ''}`}
      role={inline ? 'region' : 'dialog'}
      aria-label="跨机协同"
      style={!inline && anchorPos ? { top: anchorPos.top, right: anchorPos.right } : undefined}
      {...inertLeaving(leaving)}
    >
      <header className="cz-collab__head">
        <div className="cz-collab__stat">
          <div className="cz-collab__big"><b>{peers ? online : '–'}</b><span>台可协同</span></div>
          <div className="cz-collab__sub">本机 {peers?.self ?? info?.machine ?? '…'}</div>
        </div>
        <div className="cz-collab__acts">
          <IconButton size="sm" aria-label="重新探测" title="重新探测" onClick={() => void load(true)} disabled={loading}>
            <Icon name="refresh" size={15} className={loading ? 'cz-collab__spin' : undefined} />
          </IconButton>
          {!inline && (
            <IconButton size="sm" aria-label="关闭跨机协同" title="关闭" className="cz-collab__close" onClick={onClose}>
              <Icon name="close" size={16} />
            </IconButton>
          )}
        </div>
      </header>
      {list.length > 0 && (
        <div className="cz-collab__bar" aria-hidden="true">
          {online > 0 && <i className="is-ok" style={{ flexGrow: online }} />}
          {list.length > online && <i className="is-off" style={{ flexGrow: list.length - online }} />}
        </div>
      )}

      <div className="cz-collab__body">
        <div className="cz-collab__label">可协同机器{list.length ? ` · ${list.length}` : ''}</div>
        {first ? (
          <div className="cz-collab__list">
            {[0, 1].map((i) => <div key={i} className="ui-skeleton ui-skeleton--text cz-collab__skel" />)}
          </div>
        ) : error && !peers ? (
          <p className="cz-collab__empty is-error" role="alert">读取失败：{error}</p>
        ) : list.length === 0 ? (
          <p className="cz-collab__empty">tailnet 里还没有其他装了 Cosyee 的机器。对方需以 Tailscale 模式运行新版本。</p>
        ) : (
          <div className="cz-collab__list">
            {list.map((p) => (
              <div
                key={p.name}
                className={`cz-collab__row cz-collab-peer${p.online ? '' : ' is-off'}`}
                title={`委派代理名：${p.agent}${p.url ? `\n${p.url}` : ''}`}
              >
                <span className={`cz-collab__tile is-${collabOsKey(p.os)}`} aria-hidden="true">
                  {(p.name[0] ?? '?').toUpperCase()}
                </span>
                <span className="cz-collab-peer__name">{p.name}</span>
                {p.agent !== p.name && <span className="cz-collab-peer__agent">{p.agent}</span>}
                <span className="cz-collab__grow" />
                <span className="cz-collab-peer__ver">
                  {[p.os, p.online ? (p.version ? `v${p.version}` : '在线') : '离线'].filter(Boolean).join(' · ')}
                </span>
                <StatusDot tone={p.online ? 'ok' : 'muted'} />
              </div>
            ))}
          </div>
        )}
        {error && peers && <p className="cz-collab__empty is-error" role="alert">刷新失败：{error}</p>}

        <div className="cz-collab__label">收到的协同会话{received.length ? ` · ${received.length}` : ''}</div>
        {received.length === 0 ? (
          <p className="cz-collab__empty">别的机器委派过来的会话会出现在这里，左侧列表也会单独归组。</p>
        ) : (
          <div className="cz-collab__list">
            {received.map((r) => (
              <button
                key={r.key}
                type="button"
                className="cz-collab__row cz-collab-recv"
                onClick={() => {
                  if (onJump(r.latestId) !== false && !inline) onClose();
                }}
              >
                <Icon name="collab-pc" size={14} className="cz-collab-recv__ic" />
                <span className="cz-collab-recv__text">
                  <span className="cz-collab-recv__title">{r.title.trim() || '（未命名会话）'}</span>
                  <span className="cz-collab-recv__meta">来自 {machineLabel(r.machine, localMachine)} · {r.count} 个会话</span>
                </span>
                {r.running ? (
                  <span className="cz-collab-recv__state is-run"><StatusDot tone="ok" />运行中</span>
                ) : (
                  <span className="cz-collab-recv__state">{formatRelativeTime(r.latestAt, t)}</span>
                )}
                <Icon name="chevron-right" size={13} className="cz-collab-recv__go" />
              </button>
            ))}
          </div>
        )}
      </div>

      <Workspace
        info={info}
        settings={settings}
        client={client}
        onSaved={(dir) => {
          setInfo((i) => (i ? { ...i, workspace: dir } : i));
          void client.settings().then(setSettings, () => {});
          onWorkspaceChange?.(dir);
        }}
      />
    </div>
  );

  return inline ? content : createPortal(content, document.body);
}
