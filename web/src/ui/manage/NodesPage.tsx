import { useEffect, useMemo, useRef, useState } from 'react';
import type { ManagedAccountView, LineChange, LineNode, LineSubscription, LineUse, LinesView } from '@cosyee/shared';
import { AddNodeBox } from '../evolve/topology/AddNodeDialog';
import { Latency } from '../evolve/topology/NodePicker';
import { Icon } from '../icons/Icon';
import { Button, Dialog, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, IconButton, TextField } from '../kit';
import { linesApi, LinesError } from './linesApi';
import { NodeIcon } from './NodeIcon';
import { PageHead } from './shell';
import type { ManageClient } from './client';
import type { AccountDisplayMeta, ManageEnvironment, PageNotice, RunManageTask, SnapshotState } from './types';
import './nodes.css';

type Removal = { kind: 'node.remove' | 'subscription.remove'; target: LineNode | LineSubscription; users: LineUse[] };
type Editor = Removal | { kind: 'add' } | { kind: 'rename'; target: LineNode };

function Expiry({ at, now }: { at?: number; now: number }) {
  if (at == null) return null;
  const days = Math.ceil((at - now) / 86400000);
  return <time className={days <= 7 ? 'is-soon' : undefined} title={new Date(at).toLocaleString('zh-CN')}>
    {days <= 0 ? '已过期' : `还剩 ${days} 天`}
  </time>;
}

function groupNodes(view?: LinesView) {
  const groups = new Map<string, LineNode[]>();
  for (const sub of view?.subscriptions ?? []) groups.set(sub.id, []);
  const manual: LineNode[] = [];
  for (const node of view?.nodes ?? []) (groups.get(node.subscriptionId ?? '') ?? manual).push(node);
  const result: { sub?: LineSubscription; nodes: LineNode[] }[] = (view?.subscriptions ?? []).map(sub => ({ sub, nodes: groups.get(sub.id)! }));
  if (manual.length) result.push({ nodes: manual });
  return result;
}

export function NodesPage(_props: {
  accounts: readonly ManagedAccountView[];
  env: ManageEnvironment;
  client: ManageClient;
  getMeta?: (a: ManagedAccountView) => AccountDisplayMeta | undefined;
  back: null;
  notice?: PageNotice | null;
  busyKeys: ReadonlySet<string>;
  runTask: RunManageTask;
  snapshotState?: SnapshotState;
  snapshotError?: string | null;
  onRetrySnapshot?: () => void;
  onShowAccount: (a: ManagedAccountView) => void;
}) {
  const [view, setView] = useState<LinesView>();
  const [editor, setEditor] = useState<Editor>();
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState<string>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const [now, setNow] = useState(Date.now);
  const addButton = useRef<HTMLButtonElement>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const [watchNew, setWatchNew] = useState(false);
  const groups = useMemo(() => groupNodes(view), [view]);
  const locked = !!(view?.blocked || view?.readOnly);
  const disabled = busy || locked || !!testing;
  const open = (next?: Editor) => { setEditor(next); setError(''); };

  useEffect(() => {
    let live = true;
    linesApi.view().then(data => {
      if (live) { setNow(Date.now()); setView(data); }
    }, e => { if (live) setError(e.message); });
    const timer = window.setInterval(() => setNow(Date.now()), 60000);
    return () => { live = false; window.clearInterval(timer); };
  }, [revision]);

  useEffect(() => {
    if (editor || !trigger.current) return;
    const el = trigger.current;
    trigger.current = null;
    (el.isConnected ? el : addButton.current)?.focus({ preventScroll: true });
  }, [editor]);

  // 实测由服务端在已有虚拟机上调度。只在测量期间短暂跟进，不为每条订阅节点发请求。
  const measuring = view?.nodes.some(n => n.state === 'testing');
  useEffect(() => {
    if ((!measuring && !watchNew) || busy || testing) return;
    let live = true;
    let timer: number;
    async function follow(attempt: number) {
      const next = await linesApi.view().catch(() => undefined);
      if (!live) return;
      if (next) setView(next);
      if (attempt < 6 && (!next || next.nodes.some(n => n.state === 'testing') || (watchNew && attempt < 2))) {
        timer = window.setTimeout(() => void follow(attempt + 1), 2500);
      } else setWatchNew(false);
    }
    timer = window.setTimeout(() => void follow(1), 1200);
    return () => { live = false; window.clearTimeout(timer); };
  }, [measuring, busy, testing, watchNew]);

  async function run(changes: LineChange[], removal?: Removal) {
    if (!view || disabled) return;
    setBusy(true);
    setError('');
    try {
      const request = { version: view.version, changes };
      const impact = await linesApi.preview(request);
      if (impact.blocked) throw new Error(impact.blocked);
      const next = await linesApi.apply({ ...request, token: impact.token });
      setNow(Date.now());
      setView(next);
      setWatchNew(changes.some(c => c.op === 'node.add' || c.op === 'subscription.add' || c.op === 'subscription.refresh') && next.nodes.some(n => n.state === 'unknown')); 
      setEditor(undefined);
    } catch (e) {
      const conflict = e instanceof LinesError ? e.detail : undefined;
      if (conflict?.view) setView(conflict.view);
      if (removal && conflict?.usedBy?.length) {
        setEditor({ ...removal, users: conflict.usedBy });
      } else {
        if (conflict?.view && editor?.kind !== 'add') setEditor(undefined);
        setError(conflict?.view ? '线路已变更，已刷新，请重新操作' : e instanceof Error ? e.message : '线路操作失败');
      }
    } finally { setBusy(false); }
  }

  async function test(nodeId: string) {
    setTesting(nodeId);
    setError('');
    try {
      const result = await linesApi.test({ nodeId });
      setView(old => old && ({ ...old, nodes: old.nodes.map(n => n.id === nodeId ? { ...n, ...result } : n) }));
    } catch (e) { setError(e instanceof Error ? e.message : '测速失败'); }
    finally { setTesting(undefined); }
  }

  const message = error && <p role="alert" className="cz-lines-error">{error}</p>;
  const removing = editor && 'users' in editor ? editor : undefined;
  return <section className="cz-lines" aria-label="代理节点">
    <PageHead title="代理节点" meta={view && `${view.nodes.length} 个节点`}>
      <Button ref={addButton} variant="primary" size="sm" disabled={disabled || !view} onClick={() => { trigger.current = addButton.current; open({ kind: 'add' }); }}><Icon name="plus" size={14} />添加节点</Button>
    </PageHead>
    <div className="cz-mc-body">
      {!editor && message}
      {error && !view && <Button size="sm" onClick={() => { setError(''); setRevision(v => v + 1); }}>重试</Button>}
      {locked && <p>{view?.blocked || '线路配置只读'}</p>}
      {!view && !error && <p role="status">正在读取线路…</p>}
      {view && !groups.length && <p>还没有节点，可添加分享链接、Clash 节点或订阅地址。</p>}
      {groups.map(({ sub, nodes }) => <section key={sub ? `sub:${sub.id}` : 'manual'}>
        <header className="cz-lines-group">
          <strong>{sub?.name ?? '单独添加'}</strong><span>{nodes.length} 个</span>
          <Expiry at={sub?.expiresAt} now={now} />
          {sub && <div>
            <IconButton size="sm" aria-label="更新订阅" title="更新订阅" disabled={disabled} onClick={() => void run([{ op: 'subscription.refresh', id: sub.id }])}><Icon name="refresh" size={14} /></IconButton>
            <IconButton size="sm" aria-label="删除订阅" title="删除订阅" disabled={disabled} onClick={e => { trigger.current = e.currentTarget; open({ kind: 'subscription.remove', target: sub, users: sub.usedBy }); }}><Icon name="trash" size={14} /></IconButton>
          </div>}
        </header>
        {sub?.error && <p className="cz-lines-error">{sub.error}</p>}
        {nodes.map(n => <div key={n.id} className="cz-lines-row">
          <NodeIcon node={n} />
          <div className="cz-lines-name">{n.name}{n.stale && <small>订阅里已没有</small>}</div>
          <span>{n.protocol}</span><span><Expiry at={n.expiresAt} now={now} /></span>
          <Latency node={n} testing={testing === n.id} />
          <span>{n.usedBy.filter(u => u.member.kind === 'account').length} 个账号</span>
          <DropdownMenu>
            <DropdownMenuTrigger asChild><IconButton size="sm" onPointerDown={e => { trigger.current = e.currentTarget; }} onKeyDown={e => { trigger.current = e.currentTarget; }} aria-label={`${n.name} 更多操作`} disabled={disabled}><Icon name="more" size={16} /></IconButton></DropdownMenuTrigger>
            <DropdownMenuContent align="end" onEscapeKeyDown={e => e.stopImmediatePropagation()}>
              <DropdownMenuItem disabled={n.state === 'testing'} onSelect={() => void test(n.id)}><Icon name="refresh" size={14} />测速</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => { setName(n.name); open({ kind: 'rename', target: n }); }}><Icon name="pencil" size={14} />改名</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => open({ kind: 'node.remove', target: n, users: n.usedBy })}><Icon name="trash" size={14} />删除</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>)}
      </section>)}
    </div>
    {editor?.kind === 'add' && <Dialog title="添加节点" dismiss="outside" size="lg" busy={busy} onClose={() => open()}>
      <AddNodeBox busy={busy} onSubmit={changes => void run(changes)} />{message}
    </Dialog>}
    {editor?.kind === 'rename' && <Dialog title="节点改名" dismiss="outside" busy={busy} onClose={() => open()}
      footer={<Button size="sm" variant="primary" loading={busy} disabled={!name.trim()} onClick={() => void run([{ op: 'node.rename', id: editor.target.id, name: name.trim() }])}>保存</Button>}>
      <TextField data-autofocus aria-label="节点名称" value={name} onChange={e => setName(e.target.value)} />{message}
    </Dialog>}
    {removing && <Dialog title={removing.kind === 'node.remove' ? '删除节点' : '删除订阅及其节点'} dismiss="outside" busy={busy} onClose={() => open()}
      footer={<><Button size="sm" disabled={busy} onClick={() => open()}>取消</Button><Button size="sm" variant="danger" loading={busy} onClick={() => void run([{
        op: removing.kind, id: removing.target.id, force: removing.users.length ? true : undefined,
      }], removing)}>确认删除</Button></>}>
      <strong>{removing.target.name}</strong>
      {!!removing.users.length && <><p>删除后以下账号会停用，需要重新登录才能选择新线路。</p>
        <ul>{removing.users.map((u, i) => <li key={i}>{u.label} · {u.vmName}</li>)}</ul></>}{message}
    </Dialog>}
  </section>;
}
