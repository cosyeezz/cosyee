// 网络拓扑「配置」页样稿：只有假数据，不连服务，不接正式组件。
// /?dev=topocfg-draft&theme=dark|light&scene=main（默认）| empty | loading | many（200 个节点、超长名称）
// 可直接点：选节点 → 登录 → 试运行；有会话在用的账号换节点会先确认。
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Dialog as RadixDialog } from 'radix-ui';
import {
  Button, Dialog, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
  IconButton, MeterBar, Popover, PopoverContent, PopoverTrigger, SegmentedControl, StatusDot, TextField,
  type StatusDotTone,
} from '../ui/kit';
import { Icon } from '../ui/icons/Icon';
import { BrandIcon, type BrandKind } from '../ui/icons/BrandIcon';
import './topocfg-draft.css';

type Setup = 'none' | 'lost' | 'login' | 'logging' | 'untested' | 'testing' | 'ready' | 'failed' | 'unsupported';

interface Node { id: string; name: string; region: string; city: string; ms: number | null; error?: string; sub: string | null }
interface Sub { id: string; name: string; used: number; total: number; updated: string }
interface Account {
  id: string; name: string; kind: BrandKind | 'browser'; type: string; nodeId: string | null; setup: Setup;
  note?: string; active: number; linked?: string;
}

const params = new URLSearchParams(location.search);
const scene = params.get('scene') ?? 'main';

const BASE_NODES: Node[] = [
  { id: 'sf1', name: '旧金山 01', region: 'US', city: '旧金山', ms: 182, sub: 's1' },
  { id: 'tk2', name: '东京 02', region: 'JP', city: '东京', ms: 96, sub: 's1' },
  { id: 'sg1', name: '新加坡 01 · 专线', region: 'SG', city: '新加坡', ms: 74, sub: 's1' },
  { id: 'la3', name: '洛杉矶 03 · 家庭宽带', region: 'US', city: '洛杉矶', ms: 241, sub: 's1' },
  { id: 'de1', name: '法兰克福 01', region: 'DE', city: '法兰克福', ms: 268, sub: 's1' },
  { id: 'kr1', name: '首尔 01', region: 'KR', city: '首尔', ms: null, error: '连接超时', sub: 's1' },
  { id: 'gb1', name: '伦敦 01', region: 'GB', city: '伦敦', ms: 254, sub: 's1' },
  { id: 'own', name: '自建 · 圣何塞', region: 'US', city: '圣何塞', ms: 165, sub: null },
];
const REGIONS = ['US', 'JP', 'SG', 'DE', 'GB', 'KR', 'FR'];
const NODES: Node[] = scene === 'empty' ? [] : scene === 'many'
  ? [...BASE_NODES, ...Array.from({ length: 192 }, (_, i): Node => ({
    id: `m${i}`, name: i % 9 === 0 ? `美国洛杉矶高速家庭宽带中转线路 ${i + 1} · 倍率 1.5 · 解锁流媒体` : `线路 ${String(i + 1).padStart(3, '0')}`,
    region: REGIONS[i % REGIONS.length]!, city: '', ms: i % 11 === 0 ? null : 60 + ((i * 37) % 420), ...(i % 11 === 0 ? { error: '连接超时' } : {}), sub: 's1',
  }))]
  : BASE_NODES;
const SUBS: Sub[] = scene === 'empty' ? [] : [{ id: 's1', name: '示例机场', used: 42, total: 200, updated: '2 小时前' }];

const ACCOUNTS: Account[] = [
  { id: 'a1', name: '工作号', kind: 'codex', type: 'Codex', nodeId: 'sf1', setup: 'ready', active: 2 },
  { id: 'a2', name: '备用号', kind: 'codex', type: 'Codex', nodeId: 'tk2', setup: 'login', active: 0 },
  { id: 'a3', name: '个人号', kind: 'codex', type: 'Codex', nodeId: null, setup: 'none', active: 0 },
  { id: 'a4', name: '研究', kind: 'pi', type: 'Pi', nodeId: 'sf1', setup: 'failed', note: '额度已用完', active: 0, linked: 'studio' },
  { id: 'a5', name: 'studio', kind: 'pi', type: 'Pi', nodeId: 'sf1', setup: 'untested', active: 0, linked: '研究' },
  { id: 'a6', name: '主账号', kind: 'claude', type: 'Claude', nodeId: null, setup: 'unsupported', note: '虚拟机里还不能运行', active: 0 },
  { id: 'b1', name: '默认身份', kind: 'browser', type: 'AI 浏览器', nodeId: 'sg1', setup: 'ready', active: 0 },
];
const START: Account[] = scene === 'empty' ? ACCOUNTS.map((a) => ({ ...a, nodeId: null, setup: a.setup === 'unsupported' ? 'unsupported' : 'none', note: a.setup === 'unsupported' ? a.note : undefined, active: 0 })) : ACCOUNTS;

/* ---------- 小件 ---------- */

const STAR = Array.from({ length: 12 }, (_, i) => `<circle cx="${1.6 + (i % 4) * 3.2}" cy="${1.9 + Math.floor(i / 4) * 3.4}" r=".7" fill="#fff"/>`).join('');
const FLAGS: Record<string, string> = {
  US: `<rect width="30" height="20" fill="#fff"/>${[0, 1, 2, 3, 4, 5, 6].map((i) => `<rect y="${i * 3.077}" width="30" height="1.54" fill="#d8434f"/>`).join('')}<rect width="13" height="10.8" fill="#335499"/>${STAR}`,
  JP: '<rect width="30" height="20" fill="#fff"/><circle cx="15" cy="10" r="6" fill="#d8344a"/>',
  SG: '<rect width="30" height="20" fill="#fff"/><path fill="#d8344a" d="M0 0h30v10H0z"/><circle cx="7" cy="5" r="3.6" fill="#fff"/><circle cx="8.6" cy="5" r="3.3" fill="#d8344a"/>',
  DE: '<path fill="#222" d="M0 0h30v6.7H0z"/><path fill="#d03433" d="M0 6.7h30v6.6H0z"/><path fill="#f0c33c" d="M0 13.3h30V20H0z"/>',
  FR: '<path fill="#2f4d9c" d="M0 0h10v20H0z"/><path fill="#fff" d="M10 0h10v20H10z"/><path fill="#d8434f" d="M20 0h10v20H20z"/>',
  GB: '<rect width="30" height="20" fill="#2f4d9c"/><path d="m0 0 30 20M30 0 0 20" stroke="#fff" stroke-width="4"/><path d="m0 0 30 20M30 0 0 20" stroke="#d8434f" stroke-width="1.5"/><path d="M15 0v20M0 10h30" stroke="#fff" stroke-width="6.5"/><path d="M15 0v20M0 10h30" stroke="#d8434f" stroke-width="3.6"/>',
};
function Flag({ region }: { region: string }) {
  const art = FLAGS[region];
  return art
    ? <svg className="tcd-flag" viewBox="0 0 30 20" preserveAspectRatio="xMidYMid slice" aria-hidden="true" dangerouslySetInnerHTML={{ __html: art }} />
    : <span className="tcd-flag tcd-flag--code" aria-hidden="true">{region}</span>;
}

function Latency({ node }: { node: Node }) {
  if (node.error) return <span className="tcd-ms is-bad">超时</span>;
  if (node.ms === null) return <span className="tcd-ms">未测</span>;
  return <span className="tcd-ms">{node.ms}<i>ms</i></span>;
}

function Mark({ kind }: { kind: Account['kind'] }) {
  return <span className="tcd-mark">{kind === 'browser' ? <Icon name="globe" size={18} /> : <BrandIcon kind={kind} size={18} />}</span>;
}

function useCompact() {
  const q = '(max-width: 599px)';
  const [compact, set] = useState(() => matchMedia(q).matches);
  useEffect(() => {
    const m = matchMedia(q);
    const on = () => set(m.matches);
    m.addEventListener('change', on);
    return () => m.removeEventListener('change', on);
  }, []);
  return compact;
}

/* ---------- 节点选择框 ---------- */

function NodeList({ nodes, accounts, account, onPick, onAdd }: {
  nodes: Node[]; accounts: Account[]; account: Account; onPick: (id: string | null) => void; onAdd: () => void;
}) {
  const uid = useId();
  const [q, setQ] = useState('');
  const listRef = useRef<HTMLDivElement>(null);
  const count = (id: string) => accounts.filter((a) => a.nodeId === id).length;
  const groups = useMemo(() => {
    const key = q.trim().toLowerCase();
    const hit = nodes.filter((n) => !key || `${n.name} ${n.region} ${n.city}`.toLowerCase().includes(key));
    const used = hit.filter((n) => count(n.id) > 0);
    const rest = hit.filter((n) => count(n.id) === 0);
    return [
      { label: '正在使用', items: used },
      { label: '手动添加', items: rest.filter((n) => !n.sub) },
      ...SUBS.map((s) => ({ label: s.name, items: rest.filter((n) => n.sub === s.id) })),
    ].filter((g) => g.items.length);
  }, [q, nodes, accounts]);
  const flat = groups.flatMap((g) => g.items);
  const [at, setAt] = useState(() => Math.max(0, flat.findIndex((n) => n.id === account.nodeId)));
  const cur = flat[Math.min(at, flat.length - 1)];
  useEffect(() => { listRef.current?.querySelector('[data-at="true"]')?.scrollIntoView({ block: 'nearest' }); }, [at, q]);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (flat.length) setAt((Math.min(at, flat.length - 1) + (e.key === 'ArrowDown' ? 1 : -1) + flat.length) % flat.length);
    } else if (e.key === 'Enter' && cur && !e.nativeEvent.isComposing) {
      e.preventDefault();
      onPick(cur.id);
    }
  };

  return (
    <div className="tcd-pick" onKeyDown={onKeyDown}>
      <TextField
        className="tcd-pick__search" autoFocus value={q} onChange={(e) => { setQ(e.target.value); setAt(0); }}
        prefix={<Icon name="search" size={14} />} placeholder="搜索节点或地区" aria-label="搜索节点"
        role="combobox" aria-expanded="true" aria-controls={`${uid}-list`} aria-activedescendant={cur ? `${uid}-${cur.id}` : undefined}
      />
      <div className="tcd-pick__list" id={`${uid}-list`} ref={listRef} role="listbox" aria-label="节点">
        {groups.map((g) => (
          <div key={g.label} role="group" aria-label={g.label}>
            <div className="tcd-pick__label" aria-hidden="true">{g.label}</div>
            {g.items.map((n) => (
              <div
                key={n.id} id={`${uid}-${n.id}`} role="option" aria-selected={n.id === account.nodeId} data-at={n === cur}
                className="tcd-opt" title={n.name} onClick={() => onPick(n.id)} onPointerMove={() => setAt(flat.indexOf(n))}
              >
                <Flag region={n.region} />
                <span className="tcd-opt__name">{n.name}</span>
                {count(n.id) > 0 && <span className="tcd-opt__use">{count(n.id)} 个在用</span>}
                <Latency node={n} />
                <span className="tcd-opt__check">{n.id === account.nodeId && <Icon name="check" size={14} />}</span>
              </div>
            ))}
          </div>
        ))}
        {!flat.length && <p className="tcd-pick__none">没有匹配的节点</p>}
      </div>
      {account.linked && <p className="tcd-pick__hint"><Icon name="link" size={13} />与“{account.linked}”共用登录，会一起切换</p>}
      <div className="tcd-pick__foot">
        <Button variant="ghost" onClick={onAdd}><Icon name="plus" size={14} />添加节点</Button>
        {account.nodeId && <Button variant="ghost" onClick={() => onPick(null)}>不使用节点</Button>}
      </div>
    </div>
  );
}

function NodePicker({ nodes, accounts, account, compact, defaultOpen, onPick, onAdd }: {
  nodes: Node[]; accounts: Account[]; account: Account; compact: boolean; defaultOpen?: boolean; onPick: (id: string | null) => void; onAdd: () => void;
}) {
  const [open, setOpen] = useState(Boolean(defaultOpen));
  const node = nodes.find((n) => n.id === account.nodeId);
  const trigger = (
    <button type="button" className={`tcd-select${node ? '' : ' is-empty'}${account.setup === 'lost' ? ' is-bad' : ''}`} aria-label={`${account.name}的节点：${node?.name ?? '未选'}`} title={node?.name}>
      {node ? <Flag region={node.region} /> : <span className="tcd-flag tcd-flag--none" aria-hidden="true" />}
      <span className="tcd-select__name">{node?.name ?? '选择节点'}</span>
      {node && <Latency node={node} />}
      <Icon name="chevron-down" size={14} />
    </button>
  );
  const list = (
    <NodeList
      nodes={nodes} accounts={accounts} account={account}
      onPick={(id) => { setOpen(false); onPick(id); }} onAdd={() => { setOpen(false); onAdd(); }}
    />
  );
  if (compact) {
    return (
      <RadixDialog.Root open={open} onOpenChange={setOpen}>
        <RadixDialog.Trigger asChild>{trigger}</RadixDialog.Trigger>
        <RadixDialog.Portal>
          <RadixDialog.Overlay className="tcd-sheet__scrim" />
          <RadixDialog.Content className="tcd-sheet" aria-describedby={undefined} onOpenAutoFocus={(e) => e.preventDefault()}>
            <span className="tcd-sheet__grab" aria-hidden="true" />
            <header className="tcd-sheet__head">
              <RadixDialog.Title className="tcd-sheet__title">{account.name}的节点</RadixDialog.Title>
              <RadixDialog.Close asChild><IconButton aria-label="关闭"><Icon name="close" size={14} /></IconButton></RadixDialog.Close>
            </header>
            {list}
          </RadixDialog.Content>
        </RadixDialog.Portal>
      </RadixDialog.Root>
    );
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent className="tcd-pop" align="start">{list}</PopoverContent>
    </Popover>
  );
}

/* ---------- 账号行 ---------- */

function statusOf(a: Account, node?: Node): { tone: StatusDotTone; text: string; sub?: string; busy?: boolean } {
  switch (a.setup) {
    case 'none': return { tone: 'muted', text: '未选节点' };
    case 'lost': return { tone: 'danger', text: '节点已失效', sub: '请重新选择' };
    case 'login': return { tone: 'warn', text: '未登录' };
    case 'logging': return { tone: 'warn', text: '登录中', sub: '等待你在窗口中登录', busy: true };
    case 'untested': return { tone: 'warn', text: '待试运行' };
    case 'testing': return { tone: 'warn', text: '试运行中', sub: '正在检查出口', busy: true };
    case 'ready': return { tone: 'ok', text: '可用', sub: a.kind === 'browser' ? `${node?.city ?? ''}出口` : `${node?.city ?? ''}出口 · 2 分钟前` };
    case 'failed': return { tone: 'danger', text: '不可用', sub: a.note };
    case 'unsupported': return { tone: 'muted', text: '暂不支持', sub: a.note };
  }
}

function AccountRow({ a, nodes, accounts, compact, onPick, onAdd, onAct }: {
  a: Account; nodes: Node[]; accounts: Account[]; compact: boolean; onPick: (id: string | null) => void; onAdd: () => void; onAct: (act: 'login' | 'window' | 'trial' | 'cancel') => void;
}) {
  const node = nodes.find((n) => n.id === a.nodeId);
  const st = statusOf(a, node);
  const action: ReactNode = a.setup === 'login' ? <Button onClick={() => onAct('login')}>登录</Button>
    : a.setup === 'logging' ? <Button onClick={() => onAct('window')}>打开窗口</Button>
      : a.setup === 'untested' ? <Button onClick={() => onAct('trial')}>试运行</Button>
        : a.setup === 'testing' ? <Button onClick={() => onAct('cancel')}>取消</Button>
          : a.setup === 'failed' ? <Button onClick={() => onAct('trial')}>重试</Button> : null;
  return (
    <li className={`tcd-row${a.setup === 'unsupported' ? ' is-off' : ''}`} data-account={a.id}>
      <Mark kind={a.kind} />
      <div className="tcd-row__who">
        <span className="tcd-row__name">{a.name}</span>
        {a.kind !== 'browser' && <span className="tcd-row__type">{a.type}{a.active > 0 && ` · ${a.active} 个会话`}</span>}
      </div>
      {a.setup !== 'unsupported' && <div className="tcd-row__node"><NodePicker nodes={nodes} accounts={accounts} account={a} compact={compact} onPick={onPick} onAdd={onAdd} /></div>}
      <div className="tcd-row__state" role="status">
        <span className="tcd-row__st"><StatusDot tone={st.tone} className={st.busy ? 'is-busy' : ''} />{st.text}</span>
        {st.sub && <span className="tcd-row__sub">{st.sub}</span>}
      </div>
      {action && <div className="tcd-row__act">{action}</div>}
      <div className="tcd-row__more">
        {a.setup !== 'unsupported' && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild><IconButton aria-label={`${a.name}的更多操作`}><Icon name="more" size={16} /></IconButton></DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem disabled={!node || a.kind === 'browser' || a.setup === 'login'} onSelect={() => onAct('trial')}><Icon name="play" size={14} />重新试运行</DropdownMenuItem>
              <DropdownMenuItem disabled={!node || a.kind === 'browser'} onSelect={() => onAct('login')}><Icon name="login" size={14} />重新登录</DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem disabled={!node} onSelect={() => onPick(null)}><Icon name="close" size={14} />不使用节点</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
    </li>
  );
}

/* ---------- 节点行 ---------- */

function NodeRow({ n, accounts, testing }: { n: Node; accounts: Account[]; testing: boolean }) {
  const users = accounts.filter((a) => a.nodeId === n.id);
  return (
    <li className="tcd-node">
      <Flag region={n.region} />
      <span className="tcd-node__name" title={n.name}>{n.name}</span>
      <span className="tcd-node__users">
        {users.length > 0 && <>
          <span className="tcd-stack" aria-hidden="true">{users.slice(0, 3).map((a) => <Mark key={a.id} kind={a.kind} />)}</span>
          <span>{users.length} 个在用</span>
        </>}
      </span>
      {testing ? <span className="tcd-ms is-busy">测速中</span> : <Latency node={n} />}
      <DropdownMenu>
        <DropdownMenuTrigger asChild><IconButton aria-label={`${n.name}的更多操作`}><Icon name="more" size={16} /></IconButton></DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem><Icon name="pulse" size={14} />测速</DropdownMenuItem>
          <DropdownMenuItem><Icon name="pencil" size={14} />改名</DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem className="tcd-danger"><Icon name="trash" size={14} />删除节点</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </li>
  );
}

function NodeSection({ nodes, accounts, onAdd }: { nodes: Node[]; accounts: Account[]; onAdd: () => void }) {
  const [all, setAll] = useState(false);
  const [testing, setTesting] = useState(false);
  useEffect(() => {
    if (!testing) return;
    const t = setTimeout(() => setTesting(false), 1600);
    return () => clearTimeout(t);
  }, [testing]);
  const own = nodes.filter((n) => !n.sub);
  return (
    <section className="tcd-sec" aria-labelledby="tcd-nodes">
      <header className="tcd-sec__head">
        <h2 id="tcd-nodes">节点</h2><span className="tcd-sec__count">{nodes.length}</span>
        <span className="tcd-gap" />
        <Button variant="ghost" loading={testing} onClick={() => setTesting(true)}><Icon name="pulse" size={14} />全部测速</Button>
        <Button onClick={onAdd}><Icon name="plus" size={14} />添加节点</Button>
      </header>
      <div className="tcd-panel">
        {SUBS.map((s) => {
          const items = nodes.filter((n) => n.sub === s.id);
          const used = items.filter((n) => accounts.some((a) => a.nodeId === n.id));
          const shown = all ? items : used;
          return (
            <div className="tcd-sub" key={s.id}>
              <header className="tcd-sub__head">
                <span className="tcd-sub__name">{s.name}</span>
                <span className="tcd-sub__meta">更新于 {s.updated}</span>
                <span className="tcd-gap" />
                <span className="tcd-sub__quota">
                  <MeterBar className="tcd-sub__bar" ariaLabel={`已用 ${s.used} GB，共 ${s.total} GB`} segments={[{ key: 'used', pct: (s.used / s.total) * 100, color: 'var(--text-3)' }]} />
                  {s.used} / {s.total} GB
                </span>
                <IconButton aria-label={`更新${s.name}`}><Icon name="refresh" size={14} /></IconButton>
                <IconButton aria-label={`${s.name}的更多操作`}><Icon name="more" size={16} /></IconButton>
              </header>
              <ul className="tcd-list tcd-list--nodes">{shown.map((n) => <NodeRow key={n.id} n={n} accounts={accounts} testing={testing} />)}</ul>
              {items.length > used.length && (
                <button type="button" className="tcd-fold" aria-expanded={all} onClick={() => setAll(!all)}>
                  <Icon name={all ? 'chevron-up' : 'chevron-down'} size={14} />{all ? '只看在用的' : `显示其余 ${items.length - used.length} 个`}
                </button>
              )}
            </div>
          );
        })}
        {own.length > 0 && (
          <div className="tcd-sub">
            <header className="tcd-sub__head"><span className="tcd-sub__name">手动添加</span></header>
            <ul className="tcd-list tcd-list--nodes">{own.map((n) => <NodeRow key={n.id} n={n} accounts={accounts} testing={testing} />)}</ul>
          </div>
        )}
      </div>
    </section>
  );
}

/* ---------- 弹窗 ---------- */

function AddNodeBox({ onDone, compactFoot }: { onDone: () => void; compactFoot?: boolean }) {
  const [text, setText] = useState('');
  const lines = text.split('\n').filter((l) => l.trim());
  const kind = !lines.length ? null : /^https?:\/\//.test(lines[0]!) ? '识别为订阅地址' : /^proxies:/m.test(text) ? '识别为 Clash 配置' : `识别到 ${lines.length} 个节点`;
  return (
    <div className="tcd-add">
      <textarea className="ui-textarea tcd-add__box" data-autofocus rows={5} value={text} onChange={(e) => setText(e.target.value)} placeholder="粘贴节点链接、订阅地址或 Clash 配置，可一次粘贴多行" aria-label="节点内容" spellCheck={false} />
      <div className="tcd-add__foot">
        <span className="tcd-add__kind" role="status">{kind}</span>
        <Button variant="primary" disabled={!kind} onClick={onDone}>{compactFoot ? '添加节点' : '添加'}</Button>
      </div>
    </div>
  );
}

function LoginDialog({ account, node, onClose, onDone }: { account: Account; node?: Node; onClose: () => void; onDone: () => void }) {
  return (
    <Dialog
      title={`登录 ${account.name}`} size="xl" dismiss="form" onClose={onClose}
      footer={(d) => <>
        <span className="tcd-login__exit">{node && <><Flag region={node.region} />从{node.city}登录</>}</span>
        <Button onClick={() => d.close()}>稍后继续</Button>
        <Button variant="primary" onClick={() => d.leave(onDone)}>演示：登录成功</Button>
      </>}
    >
      <div className="tcd-login">
        <div className="tcd-login__bar"><Icon name="lock" size={13} /><span>auth.example.com/login</span><IconButton aria-label="重新载入" size="sm"><Icon name="refresh" size={13} /></IconButton></div>
        <div className="tcd-login__page" aria-label="虚拟机浏览器画面（示意）">
          <strong>登录网页的画面</strong><span>在这里直接点击和输入，完成后窗口自动关闭</span>
        </div>
      </div>
    </Dialog>
  );
}

/* ---------- 页面 ---------- */

export default function TopologyConfigDraft() {
  const compact = useCompact();
  const [tab, setTab] = useState<'config' | 'graph'>('config');
  const [accounts, setAccounts] = useState(START);
  const [nodes, setNodes] = useState(NODES);
  const [adding, setAdding] = useState(false);
  const [login, setLogin] = useState<string | null>(null);
  const [ask, setAsk] = useState<{ id: string; nodeId: string | null } | null>(null);
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  useEffect(() => () => timers.current.forEach(clearTimeout), []);

  const patch = (id: string, p: Partial<Account>) => setAccounts((s) => s.map((a) => (a.id === id ? { ...a, ...p } : a)));
  const apply = (id: string, nodeId: string | null) => setAccounts((s) => s.map((a) => {
    if (a.id !== id && a.linked !== s.find((x) => x.id === id)?.name) return a;
    const setup: Setup = nodeId === null ? 'none' : a.kind === 'browser' ? 'ready' : a.setup === 'none' || a.setup === 'login' ? 'login' : 'untested';
    return { ...a, nodeId, setup, note: undefined };
  }));
  const pick = (a: Account, nodeId: string | null) => {
    if (nodeId === a.nodeId) return;
    if (a.active > 0) setAsk({ id: a.id, nodeId });
    else apply(a.id, nodeId);
  };
  const trial = (id: string) => {
    patch(id, { setup: 'testing' });
    timers.current.set(id, setTimeout(() => patch(id, { setup: 'ready' }), 2400));
  };
  const act = (a: Account, what: 'login' | 'window' | 'trial' | 'cancel') => {
    if (what === 'trial') return trial(a.id);
    if (what === 'cancel') { clearTimeout(timers.current.get(a.id)); return patch(a.id, { setup: 'untested' }); }
    patch(a.id, { setup: 'logging' });
    setLogin(a.id);
  };

  const real = accounts.filter((a) => a.kind !== 'browser');
  const usable = real.filter((a) => a.setup !== 'unsupported');
  const ready = usable.filter((a) => a.setup === 'ready').length;
  const loginAccount = accounts.find((a) => a.id === login);
  const askAccount = accounts.find((a) => a.id === ask?.id);
  const askNode = nodes.find((n) => n.id === ask?.nodeId);

  const row = (a: Account) => (
    <AccountRow key={a.id} a={a} nodes={nodes} accounts={accounts} compact={compact} onPick={(id) => pick(a, id)} onAdd={() => setAdding(true)} onAct={(w) => act(a, w)} />
  );

  return (
    <div className="tcd">
      <header className="tcd-top">
        <SegmentedControl aria-label="网络拓扑视图" value={tab} onChange={setTab} items={[{ value: 'config', label: '配置' }, { value: 'graph', label: '拓扑图' }]} />
        <span className="tcd-gap" />
        <span className="tcd-vm"><StatusDot tone="ok" />虚拟机运行中</span>
      </header>
      {tab === 'graph' ? <p className="tcd-graph">拓扑图保持现在的样子，样稿里不重画。</p> : scene === 'loading' ? (
        <div className="tcd-body" aria-busy="true" aria-label="正在加载">
          <section className="tcd-sec">
            <header className="tcd-sec__head"><h2>账号</h2></header>
            <div className="tcd-panel tcd-ghost">{[0, 1, 2, 3].map((i) => <div className="tcd-ghost__row" key={i}><span className="ui-skeleton ui-skeleton--circle" /><span className="ui-skeleton" /><span className="ui-skeleton" /></div>)}</div>
          </section>
        </div>
      ) : (
        <div className="tcd-body">
          {nodes.length === 0 && (
            <section className="tcd-first">
              <h2>先添加一个节点</h2>
              <p>有了节点，就能给每个账号单独选出口。</p>
              <AddNodeBox compactFoot onDone={() => setNodes(BASE_NODES)} />
            </section>
          )}
          <section className="tcd-sec" aria-labelledby="tcd-accounts">
            <header className="tcd-sec__head">
              <h2 id="tcd-accounts">账号</h2>
              {nodes.length > 0 && <span className="tcd-sec__count">{ready} / {usable.length} 可用</span>}
              <span className="tcd-gap" />
              {nodes.length > 0 && <Button variant="primary"><Icon name="plus" size={14} />添加账号</Button>}
            </header>
            <ul className="tcd-panel tcd-list">{real.map(row)}</ul>
          </section>
          <section className="tcd-sec" aria-labelledby="tcd-browser">
            <header className="tcd-sec__head"><h2 id="tcd-browser">AI 浏览器</h2></header>
            <ul className="tcd-panel tcd-list">{accounts.filter((a) => a.kind === 'browser').map(row)}</ul>
          </section>
          {nodes.length > 0 && <NodeSection nodes={nodes} accounts={accounts} onAdd={() => setAdding(true)} />}
        </div>
      )}

      {adding && <Dialog title="添加节点" dismiss="form" size="lg" onClose={() => setAdding(false)}><AddNodeBox onDone={() => setAdding(false)} /></Dialog>}
      {loginAccount && (
        <LoginDialog
          account={loginAccount} node={nodes.find((n) => n.id === loginAccount.nodeId)} onClose={() => setLogin(null)}
          onDone={() => { setLogin(null); trial(loginAccount.id); }}
        />
      )}
      {ask && askAccount && (
        <Dialog
          title={askNode ? `把“${askAccount.name}”换到${askNode.name}？` : `停用“${askAccount.name}”的节点？`} size="md" dismiss="outside" alert onClose={() => setAsk(null)}
          footer={(d) => <>
            <Button onClick={() => d.close()}>暂不更换</Button>
            <Button variant="danger" data-autofocus onClick={() => d.leave(() => { apply(ask.id, ask.nodeId); setAsk(null); })}>中断会话并更换</Button>
          </>}
        >
          <p className="tcd-ask">这个账号有 {askAccount.active} 个会话正在运行，更换后会中断，可以在原会话里继续。其他账号不受影响。</p>
        </Dialog>
      )}
    </div>
  );
}
