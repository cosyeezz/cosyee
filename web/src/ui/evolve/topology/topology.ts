import {
  DIRECT_NAMESPACE_ID, TOPOLOGY_ROUTES, topologyMemberKey,
  type EngineVmStatus, type ServerMsg, type TopologyApply, type TopologyChange as SharedChange,
  type TopologyConflict, type TopologyImpact, type TopologyNode, type TopologyRequest, type TopologyView,
} from '@cosyee/shared';
import { socket } from '../../../core/api';

export type VmAction = 'install' | 'start' | 'stop';

export interface Review {
  title: string;
  destructive: boolean;
  impact?: Omit<TopologyImpact, 'token'>;
  conflict?: boolean;
  invalid?: string;
}

interface Snapshot {
  view?: TopologyView;
  review?: Review;
  busy?: 'preview' | 'apply' | 'test' | 'vm';
  error?: string;
  /** 正在测速和排队的节点；不占用 busy，期间仍可改配置 */
  testing?: ReadonlySet<string>;
}

class RequestError extends Error {
  constructor(message: string, readonly conflict?: TopologyConflict) {
    super(message);
  }
}

async function request<T>(path: string, signal: AbortSignal, body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method: body ? 'POST' : 'GET', signal, cache: 'no-store',
    headers: { 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let data;
  try { data = JSON.parse(text); }
  catch { throw new RequestError('虚拟机与网络请求失败'); }
  if (!response.ok) {
    const conflict = (response.status === 409 || data?.error?.code === 'CONFLICT') && data?.view;
    const reason = typeof data?.error === 'string' ? data.error : data?.error?.message;
    throw new RequestError(typeof reason === 'string' && reason ? reason : '虚拟机与网络请求失败', conflict ? data : undefined);
  }
  return data;
}

function message(error: unknown) {
  return error instanceof RequestError ? error.message : '无法连接虚拟机与网络服务，请重试';
}

export function namespaceName(view: TopologyView, id: string | null) {
  if (id === null) return view.readOnly && !view.blocked ? '本机网络' : '没选网络';
  if (id === DIRECT_NAMESPACE_ID) return '直连';
  return view.namespaces.find(n => n.id === id)?.name ?? '未知分组';
}

export const isDirect = (info: { namespaceId: string | null }) => info.namespaceId === DIRECT_NAMESPACE_ID;

/** 界面只说分组和节点，服务端文案里的 Namespace、接线在这里换掉。 */
export function plainText(text: string) {
  return text.replace(/\s*Namespace\s*/g, '分组').replace(/未接线/g, '没有节点').replace(/接线/g, '节点设置')
    .replace(/解除绑定|解除后/g, m => (m === '解除后' ? '不使用节点后' : '不使用节点')).replace(/绑定/g, '节点设置');
}

// 重放时重新解析对象和名称。撤销申请、锁定账号、目标消失时，绝不把旧凭据用于新操作。
// 仅兼容旧编辑器的本地审阅模型，全局线路协议不支持替换。
export type TopologyChange = SharedChange & { replaceWith?: string | null };
function describe(view: TopologyView, change: TopologyChange): Review {
  const node = (id: string | null | undefined) => view.nodes.find(n => n.id === id);
  const ns = (id: string) => view.namespaces.find(n => n.id === id);
  const sub = (id: string) => view.subscriptions.find(s => s.id === id);
  const missing = { title: '无法继续修改', destructive: false, invalid: '目标已变更，请关闭后重新选择。' };
  const review = (title: string, destructive = false) => ({ title, destructive });
  switch (change.op) {
    case 'namespace.create':
      if (change.nodeId && !node(change.nodeId)) return missing;
      return review('新建分组 ' + change.name + '，' + (node(change.nodeId)?.name ?? '还没有节点，暂时不能联网'));
    case 'namespace.rename':
      return ns(change.id) ? review('将 ' + ns(change.id)!.name + ' 改名为 ' + change.name) : missing;
    case 'namespace.remove':
      return ns(change.id) ? review('删除分组 ' + ns(change.id)!.name + (view.readOnly ? '' : '，里面的账号会断网，要重新选网络'), true) : missing;
    case 'namespace.node':
      if (!ns(change.id) || (change.nodeId && !node(change.nodeId))) return missing;
      return review(ns(change.id)!.name + (change.nodeId ? ' 换到 ' + node(change.nodeId)!.name : ' 不再使用节点，会断网'), !change.nodeId);
    case 'bind': {
      const key = topologyMemberKey(change.member);
      const item = view.members.find(m => topologyMemberKey(m.member) === key);
      const { namespaceId } = change;
      if (!item || (namespaceId !== null && namespaceId !== DIRECT_NAMESPACE_ID && !ns(namespaceId))) return missing;
      const title = item.label + ' → ' + namespaceName(view, change.namespaceId);
      const allowUnbind = change.namespaceId === null && !!item.unbindOnly && item.namespaceId !== null;
      return {
        ...review(title),
        invalid: (!allowUnbind && item.locked) || (namespaceId !== null && namespaceId !== DIRECT_NAMESPACE_ID && item.directOnly) ||
          (item.namespaceId === namespaceId ? '已在此位置' : undefined),
      };
    }
    case 'assign': {
      const key = topologyMemberKey(change.member);
      const item = view.members.find(m => topologyMemberKey(m.member) === key);
      if (!item) return missing;
      if (change.direct) {
        return { ...review(`把“${item.label}”改为直连`), invalid: item.locked || (isDirect(item) ? '已经是这个设置' : undefined) };
      }
      if (change.nodeId !== null && !node(change.nodeId)) return missing;
      const clear = change.nodeId === null;
      const same = clear ? item.namespaceId === null
        : item.namespaceId !== null && ns(item.namespaceId)?.nodeId === change.nodeId;
      const allowed = clear && item.namespaceId !== null && (item.unbindOnly || item.missing);
      return {
        ...review(clear ? `清除“${item.label}”的网络设置` : `把“${item.label}”换到 ${node(change.nodeId)!.name}`),
        invalid: (!allowed && item.locked) || (clear ? undefined : item.directOnly) || (same ? '已经是这个设置' : undefined),
      };
    }
    case 'node.add': return review('添加节点 ' + (change.name ?? ''));
    case 'node.rename':
      return node(change.id) ? review('将 ' + node(change.id)!.name + ' 改名为 ' + change.name) : missing;
    case 'node.remove':
    case 'subscription.remove': {
      const target = change.op === 'node.remove' ? node(change.id) : sub(change.id);
      const replacementNode = change.replaceWith ? node(change.replaceWith) : undefined;
      if (!target || (change.replaceWith && (!replacementNode ||
          (change.op === 'node.remove' && change.replaceWith === change.id) ||
          (change.op === 'subscription.remove' && replacementNode.subscriptionId === change.id)))) return missing;
      const owners = view.namespaces.filter(n => n.nodeId &&
        (change.op === 'node.remove' ? n.nodeId === change.id : node(n.nodeId)?.subscriptionId === change.id));
      if (owners.length && change.replaceWith === undefined) {
        const label = change.op === 'node.remove' ? '删除节点 ' : '删除订阅及其节点 ';
        return { ...review(label + target.name, true), invalid: '还有分组在使用，请选择替换节点，或选“不换，直接断网”。' };
      }
      const replacement = change.replaceWith === undefined ? '' : change.replaceWith === null
        ? '，在用的分组会断网' : '，改用 ' + node(change.replaceWith)!.name;
      return review((change.op === 'node.remove' ? '删除节点 ' : '删除订阅及其节点 ') + target.name + replacement, true);
    }
    case 'subscription.add': return review('添加订阅 ' + (change.name ?? ''));
    case 'subscription.refresh': return sub(change.id) ? review('更新订阅 ' + sub(change.id)!.name) : missing;
    case 'legacy.import': return review('导入旧内置代理的节点和订阅，保留原文件');
  }
}

function describeChanges(view: TopologyView, changes: TopologyChange[]): Review {
  if (changes.length === 1) return describe(view, changes[0]);
  const reviews = changes.map(change => describe(view, change));
  const invalid = reviews.find(review => review.invalid);
  return {
    title: reviews.map(review => review.title).join('；'),
    destructive: reviews.some(review => review.destructive),
    ...(invalid ? { invalid: invalid.invalid } : {}),
  };
}

/**
 * 有影响才弹确认框；其余直接应用并提示。
 * 删除类即使没有会话影响也要确认；linked 被一起带走（未在本次 bind 里直接指定）同样算影响。
 */
export function requiresReview(changes: TopologyChange[], impact: Omit<TopologyImpact, 'token'>): boolean {
  if (impact.blocked || impact.sessions.length || impact.browsers.length || impact.warnings.length) return true;
  if (changes.some(change =>
    change.op === 'namespace.remove' || change.op === 'node.remove' || change.op === 'subscription.remove')) return true;
  const requested = new Set(changes
    .filter((change): change is Extract<TopologyChange, { op: 'bind' | 'assign' }> => change.op === 'bind' || change.op === 'assign')
    .map(change => topologyMemberKey(change.member)));
  return impact.moves.some(move => !requested.has(topologyMemberKey(move.member)) || !!move.linked);
}

const vmMoving = (view?: TopologyView) => view?.vm.state === 'installing' || view?.vm.state === 'starting';

export function vmStopWarning(sessions?: number) {
  if (sessions === 0) return '';
  return sessions === undefined ? '关闭后，正在使用虚拟机的会话可能会断开。' : `关闭后，${sessions} 个正在用的会话会断开。`;
}

export class TopologyModel {
  private readonly routes: Record<keyof typeof TOPOLOGY_ROUTES, string>;

  constructor(private readonly vmId?: string) {
    this.routes = vmId ? Object.fromEntries(Object.entries(TOPOLOGY_ROUTES).map(([key, path]) =>
      [key, `${path}?vmId=${encodeURIComponent(vmId)}`])) as typeof this.routes : TOPOLOGY_ROUTES;
  }

  private state: Snapshot = {};
  private listeners = new Set<() => void>();
  private lifecycle = new AbortController();
  private load?: AbortController;
  private timer?: ReturnType<typeof setTimeout>;
  // 只在预览到确认期间持有原请求与令牌，不放进 React 快照、持久化状态或错误文案。
  private pending?: TopologyRequest;
  private approval?: string;

  snapshot = () => this.state;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private update(patch: Partial<Snapshot>) {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach(fn => fn());
    this.watch();
  }

  // 没有推送时也要能看到安装进度，结束即停。
  private watch() {
    if (this.timer || this.lifecycle.signal.aborted || (this.state.busy !== 'vm' && !vmMoving(this.state.view))) return;
    this.timer = setTimeout(async () => {
      await this.poll();
      this.timer = undefined;
      this.watch();
    }, 1500);
  }

  /** 静默刷新：不清错误，不覆盖期间推送来的新状态。 */
  private async poll() {
    const { signal } = this.lifecycle;
    const before = this.state.view;
    try {
      const view = await request<TopologyView>(this.routes.view, signal);
      if (signal.aborted || before !== this.state.view) return;
      this.receive(view);
      // 安装要十几分钟，已经在服务端跑起来就不再占住页面的其他操作。
      if (this.state.busy === 'vm' && vmMoving(view)) this.update({ busy: undefined });
    } catch { /* 断线期间保留原画面，下次再查 */ }
  }

  connect = () => {
    this.lifecycle = new AbortController();
    const off = socket.on((msg: ServerMsg) => {
      if (msg.t !== 'engine.topology') return;
      // 全局推送没有实例归属，不能覆盖当前机器的视图。
      if (this.vmId) void this.reload();
      else this.receive(msg.view);
    });
    const reconnect = socket.onReconnect(this.reload);
    void this.reload();
    return () => {
      off();
      reconnect();
      this.lifecycle.abort();
      clearTimeout(this.timer);
      this.timer = undefined;
      this.load?.abort();
      this.pending = this.approval = undefined;
      this.state = {};
    };
  };

  reload = async () => {
    this.load?.abort();
    const { signal } = this.load = new AbortController();
    const before = this.state.view;
    if (!this.state.review) this.update({ error: undefined });
    try {
      const view = await request<TopologyView>(this.routes.view, signal);
      if (!signal.aborted && (before === this.state.view || view.version > this.state.view!.version)) this.receive(view);
    } catch (error) {
      if (!signal.aborted && before === this.state.view && !this.state.review) this.update({ error: message(error) });
    }
  };

  private receive(view: TopologyView) {
    const current = this.state.view;
    if (current && (view.machine !== current.machine || view.version < current.version)) return;
    const pending = this.pending;
    if (pending && this.state.busy !== 'apply') {
      const review = describeChanges(view, pending.changes);
      if (pending.version !== view.version || review.invalid) {
        this.approval = undefined;
        this.update({ view, review: { ...review, conflict: true } });
        return;
      }
    }
    this.update(current ? { view } : { view, error: undefined });
  }

  cancel = () => {
    if (this.state.busy) return;
    this.pending = this.approval = undefined;
    this.update({ review: undefined, error: undefined });
  };

  preview = (change: TopologyChange | TopologyChange[]) =>
    this.previewMany(Array.isArray(change) ? change : [change]);

  previewMany = async (changes: TopologyChange[]): Promise<Review | undefined> => {
    const { view, busy } = this.state;
    if (!view || busy || !changes.length) return this.state.review;
    const review = describeChanges(view, changes);
    if (review.invalid) {
      this.pending = this.approval = undefined;
      this.update({ review });
      return this.state.review;
    }
    const body: TopologyRequest = { version: view.version, changes };
    this.pending = body;
    this.approval = undefined;
    this.update({ busy: 'preview', review, error: undefined });
    const { signal } = this.lifecycle;
    try {
      const impact = await request<TopologyImpact>(this.routes.preview, signal, body);
      if (!signal.aborted && !this.state.review?.conflict) this.acceptImpact(impact, false);
    } catch (error) {
      if (!signal.aborted) this.failed(error);
    } finally {
      if (!signal.aborted) this.update({ busy: undefined });
    }
    return this.state.review;
  };

  replay = () => {
    if (this.pending) return this.previewMany(this.pending.changes);
  };

  private acceptImpact({ token, ...impact }: TopologyImpact, conflict: boolean) {
    const review = describeChanges(this.state.view!, this.pending!.changes);
    this.approval = token;
    this.update({ review: { ...review, impact, conflict } });
  }

  private failed(error: unknown) {
    const conflict = error instanceof RequestError && error.conflict;
    const changes = this.pending!.changes;
    this.approval = undefined;
    if (conflict) {
      const current = this.state.view!;
      if (conflict.view.version >= current.version) this.receive(conflict.view);
      const view = this.state.view!;
      if (conflict.impact && view.version === conflict.view.version && view.machine === conflict.view.machine) {
        this.pending = { version: view.version, changes };
        this.acceptImpact(conflict.impact, true);
      } else {
        this.update({ review: { ...describeChanges(view, changes), conflict: true } });
      }
      return;
    }
    const secret = changes.some(c => c.op === 'node.add' || c.op === 'subscription.add');
    this.update({
      review: describeChanges(this.state.view!, changes),
      error: secret ? '未能添加，请检查输入和网络后重试。' : message(error),
    });
  }

  confirm = async () => {
    const { review, view, busy } = this.state;
    if (busy || !review?.impact || review.invalid || review.impact.blocked || !this.approval ||
        !this.pending || this.pending.version !== view?.version) return;
    const body: TopologyApply = { ...this.pending, token: this.approval };
    this.approval = undefined;
    this.update({ busy: 'apply' });
    const { signal } = this.lifecycle;
    try {
      const applied = await request<TopologyView>(this.routes.apply, signal, body);
      if (signal.aborted) return;
      this.pending = undefined;
      if (applied.version > this.state.view!.version || this.state.view === view) this.receive(applied);
      this.update({ review: undefined, error: undefined });
    } catch (error) {
      if (!signal.aborted) this.failed(error);
    } finally {
      if (!signal.aborted) this.update({ busy: undefined });
    }
  };

  private stopped = false;

  stopTests = () => {
    this.stopped = true;
    // 已发出的探测等它返回，排队的直接取消。
    this.update({ testing: this.inflight.size ? new Set(this.inflight) : undefined });
  };

  private inflight = new Set<string>();

  /** 批量测速：同时最多 3 个，逐个写回结果；一次失败就停下并报错。 */
  testNodes = async (ids: string[]) => {
    const { view, testing } = this.state;
    if (!view || testing || !ids.length) return;
    const { signal } = this.lifecycle;
    const queue = [...ids];
    this.stopped = false;
    this.update({ testing: new Set(ids), error: undefined });
    const finish = (id: string) => {
      this.inflight.delete(id);
      const left = new Set(this.state.testing);
      left.delete(id);
      this.update({ testing: left.size ? left : undefined });
    };
    const work = async () => {
      while (queue.length && !this.stopped && !signal.aborted) {
        const id = queue.shift()!;
        this.inflight.add(id);
        try {
          const node = await request<TopologyNode>(this.routes.test, signal, { nodeId: id });
          if (signal.aborted) return;
          const current = this.state.view!;
          this.receive({ ...current, nodes: current.nodes.map(n => (n.id === node.id ? node : n)) });
        } catch (error) {
          if (signal.aborted) return;
          this.stopped = true;
          this.update({ error: message(error) });
        } finally {
          if (!signal.aborted) finish(id);
          else this.inflight.delete(id);
        }
      }
    };
    await Promise.all([work(), work(), work()]);
    if (!signal.aborted) this.update({ testing: undefined });
  };

  // 节点探测、虚拟机生命周期不属于 TopologyChange。较晚返回的 HTTP 不覆盖推送的新状态。
  run = async (operation: { action: VmAction } | { nodeId: string }) => {
    const { view, busy, review } = this.state;
    if (!view || busy || review) return;
    const { signal } = this.lifecycle;
    const vmAction = 'action' in operation;
    this.update({ busy: vmAction ? 'vm' : 'test', error: undefined });
    try {
      if ('action' in operation) {
        const vm = await request<EngineVmStatus>(this.routes.vm, signal, operation);
        if (!signal.aborted && view === this.state.view) this.receive({ ...view, vm });
      } else {
        const node = await request<TopologyNode>(this.routes.test, signal, operation);
        if (!signal.aborted && view === this.state.view) {
          this.receive({ ...view, nodes: view.nodes.map(n => n.id === node.id ? node : n) });
        }
      }
    } catch (error) {
      if (signal.aborted) return;
      // 请求可能在途中断开，而服务端仍在安装：先看实际状态，再决定是否报错。
      if (vmAction) {
        await this.poll();
        if (signal.aborted) return;
        if (!(error instanceof RequestError) && vmMoving(this.state.view)) return;
      }
      this.update({ error: message(error) });
    } finally {
      // 安装已转入后台后，页面可能正在做别的操作，不能替它解除占用。
      if (!signal.aborted && this.state.busy === (vmAction ? 'vm' : 'test')) this.update({ busy: undefined });
    }
  };
}
