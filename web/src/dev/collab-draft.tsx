// 「跨机协同」面板方向稿（布局 A：机器 → 收到的会话 → 工作空间页脚），只做稿，不接正式组件：
// http://127.0.0.1:5273/?dev=collab-draft&theme=dark|light&state=ok|empty|loading
// 两种质感：A1 稳重收束；A2 现代质感（大数字头 + 在线占比条 + 磨砂行 + 呼吸点）。
import { useLayoutEffect, useState } from 'react';
import { Icon } from '../ui/icons/Icon';
import { Badge, Button, GhostButton, IconButton, StatusDot, TextField } from '../ui/kit';
import './collab-draft.css';

interface Peer { name: string; agent: string; os: string; version: string; online: boolean }
interface Recv { machine: string; title: string; count: number; running: boolean; ago: string }

const PEERS: Peer[] = [
  { name: 'mac-mini', agent: 'mac-mini', os: 'macOS', version: '0.9.3', online: true },
  { name: 'build-box', agent: 'remote-build-box', os: 'linux', version: '0.9.3', online: true },
  { name: 'nas', agent: 'nas', os: 'linux', version: '0.9.1', online: false },
];
const RECV: Recv[] = [
  { machine: 'mac-mini', title: '修复 iOS 构建签名', count: 2, running: true, ago: '运行中' },
  { machine: 'build-box', title: '查一下 nightly 失败的日志', count: 1, running: false, ago: '3 分钟前' },
  { machine: 'mac-mini', title: '对齐两边的 tailscale 版本', count: 1, running: false, ago: '昨天' },
];
const SELF = 'desktop-3q5541l';
const HOME = 'C:\\Users\\dane';

type State = 'ok' | 'empty' | 'loading';

function useTheme() {
  useLayoutEffect(() => {
    const t = new URLSearchParams(location.search).get('theme');
    if (t === 'dark' || t === 'light') document.documentElement.dataset.theme = t;
  }, []);
}

const osKey = (os: string) => (os === 'macOS' ? 'mac' : os === 'windows' ? 'win' : 'linux');

function Workspace({ v }: { v: 'a1' | 'a2' }) {
  const [editing, setEditing] = useState(false);
  const [path, setPath] = useState(HOME);
  const [draft, setDraft] = useState(path);
  if (editing) {
    return (
      <div className={`cd-ws cd-ws--edit cd-${v}__ws`}>
        <TextField size="sm" value={draft} onChange={(e) => setDraft(e.target.value)} aria-label="协同工作空间" autoFocus />
        <GhostButton onClick={() => setEditing(false)}>取消</GhostButton>
        <Button size="sm" variant="primary" onClick={() => { setPath(draft || HOME); setEditing(false); }}>保存</Button>
      </div>
    );
  }
  return (
    <div className={`cd-ws cd-${v}__ws`}>
      <Icon name="folder" size={14} className="cd-ws__ic" />
      <div className="cd-ws__text">
        <span className="cd-ws__label">协同工作空间</span>
        <span className="cd-ws__path" title={path}>{path}{path === HOME ? '（默认）' : ''}</span>
      </div>
      <GhostButton onClick={() => { setDraft(path); setEditing(true); }}>更改</GhostButton>
    </div>
  );
}

function Panel({ v, state }: { v: 'a1' | 'a2'; state: State }) {
  const [spin, setSpin] = useState(false);
  const [jumped, setJumped] = useState<string | null>(null);
  const peers = state === 'empty' ? [] : PEERS;
  const recv = state === 'empty' ? [] : RECV;
  const online = peers.filter((p) => p.online).length;
  const loading = state === 'loading' || spin;
  const refresh = () => { setSpin(true); setTimeout(() => setSpin(false), 900); };

  return (
    <div className={`cd-pop cd-${v}`}>
      <header className={`cd-${v}__head`}>
        {v === 'a2' ? (
          <div className="cd-a2__stat">
            <div className="cd-a2__big"><b>{state === 'loading' ? '–' : online}</b><span>台可协同</span></div>
            <div className="cd-a2__sub">本机 {SELF}</div>
          </div>
        ) : (
          <div className="cd-a1__titles">
            <span className="cd-a1__title">跨机协同</span>
            <span className="cd-a1__sub">本机 {SELF}</span>
          </div>
        )}
        <IconButton size="sm" aria-label="重新探测" onClick={refresh}>
          <Icon name="refresh" size={15} className={loading ? 'cd-spin' : undefined} />
        </IconButton>
      </header>
      {v === 'a2' && peers.length > 0 && (
        <div className="cd-a2__bar" aria-hidden="true">
          <i className="is-ok" style={{ flexGrow: online }} />
          <i className="is-off" style={{ flexGrow: peers.length - online }} />
        </div>
      )}

      <div className="cd-body">
        <div className="cd-label">可协同机器{peers.length ? ` · ${peers.length}` : ''}</div>
        {state === 'loading' ? (
          <div className="cd-list">
            {[0, 1].map((i) => <div key={i} className="ui-skeleton ui-skeleton--text cd-skel" />)}
          </div>
        ) : peers.length === 0 ? (
          <p className="cd-empty">tailnet 里还没有其他装了 Cosyee 的机器。对方需以 Tailscale 模式运行新版本。</p>
        ) : (
          <div className="cd-list">
            {peers.map((p) => (
              <div key={p.name} className={`cd-peer cd-${v}__row${p.online ? '' : ' is-off'}`} title={`委派代理名：${p.agent}`}>
                {v === 'a2' ? (
                  <span className={`cd-a2__tile is-${osKey(p.os)}`} aria-hidden="true">{p.name[0].toUpperCase()}</span>
                ) : (
                  <StatusDot tone={p.online ? 'ok' : 'muted'} />
                )}
                <span className="cd-peer__name">{p.name}</span>
                {p.agent !== p.name && <span className="cd-peer__agent">{p.agent}</span>}
                <span className="cd-grow" />
                {v === 'a1' ? (
                  <>
                    <Badge>{p.os}</Badge>
                    <span className="cd-peer__ver">{p.online ? `v${p.version}` : '离线'}</span>
                  </>
                ) : (
                  <>
                    <span className="cd-peer__ver">{p.os} · {p.online ? `v${p.version}` : '离线'}</span>
                    <StatusDot tone={p.online ? 'ok' : 'muted'} />
                  </>
                )}
              </div>
            ))}
          </div>
        )}

        <div className="cd-label">收到的协同会话{recv.length ? ` · ${recv.length}` : ''}</div>
        {state === 'loading' ? (
          <div className="ui-skeleton ui-skeleton--text cd-skel" />
        ) : recv.length === 0 ? (
          <p className="cd-empty">别的机器委派过来的会话会出现在这里，左侧列表也会单独归组。</p>
        ) : (
          <div className="cd-list">
            {recv.map((r) => {
              const key = `${r.machine}|${r.title}`;
              return (
                <button
                  key={key}
                  type="button"
                  className={`cd-recv cd-${v}__row${jumped === key ? ' is-jumped' : ''}`}
                  onClick={() => setJumped(key)}
                >
                  <Icon name="collab-pc" size={14} className="cd-recv__ic" />
                  <span className="cd-recv__text">
                    <span className="cd-recv__title">{r.title}</span>
                    <span className="cd-recv__meta">来自 {r.machine} · {r.count} 个会话</span>
                  </span>
                  {r.running ? (
                    <span className={`cd-recv__state is-run${v === 'a2' ? ' is-breathe' : ''}`}><StatusDot tone="ok" />运行中</span>
                  ) : (
                    <span className="cd-recv__state">{r.ago}</span>
                  )}
                  <Icon name="chevron-right" size={13} className="cd-recv__go" />
                </button>
              );
            })}
          </div>
        )}
      </div>

      <Workspace v={v} />
    </div>
  );
}

export default function CollabDraft() {
  useTheme();
  const [state, setState] = useState<State>(() => {
    const s = new URLSearchParams(location.search).get('state');
    return s === 'empty' || s === 'loading' ? s : 'ok';
  });
  return (
    <div className="cd-dev">
      <header className="cd-dev__head">
        <div>
          <h1 className="cd-dev__title">跨机协同面板 · 方向稿</h1>
          <p className="cd-dev__sub">布局 A：机器 → 收到的会话 → 工作空间页脚。点行、点「更改」、点刷新都可以试。</p>
        </div>
        <div className="cd-dev__seg">
          {(['ok', 'empty', 'loading'] as State[]).map((s) => (
            <button key={s} type="button" className={state === s ? 'is-on' : ''} onClick={() => setState(s)}>
              {s === 'ok' ? '有数据' : s === 'empty' ? '空' : '加载中'}
            </button>
          ))}
        </div>
      </header>
      <main className="cd-dev__grid">
        <section>
          <div className="cd-dev__cap">A1 · 稳重收束</div>
          <Panel v="a1" state={state} />
        </section>
        <section>
          <div className="cd-dev__cap">A2 · 现代质感</div>
          <Panel v="a2" state={state} />
        </section>
      </main>
    </div>
  );
}
