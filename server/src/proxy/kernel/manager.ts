// 内置内核管理：订阅增删改与拉取、节点列表、选节点、测延迟；按订阅所用内核分组，各起一个 mihomo / Xray 进程，
// 每个节点一个本地 HTTP 入站端口。网关在 kernel 模式下以所选节点的端口为上游，切节点不用重启内核。
import crypto from 'node:crypto';
import { ProxyAgent, fetch as undiciFetch } from 'undici';
import type { ProxyKernelState, ProxyKernelView, ProxyNodeView, ProxySettings, ProxySubscriptionView } from '@cosyee/shared';
import type { Upstream } from '../upstream.js';
import { mihomoConfig, xrayConfig, type PortedNode } from './config.js';
import { KernelInstall } from './install.js';
import { withBootstrap, type BootstrapOpts, type FetchFn } from './net.js';
import { freePorts, KernelProcess } from './process.js';
import type { SubscriptionSecrets } from './secrets.js';
import { parseSubscription, type KernelKind, type KernelNode, type ParsedSubscription } from '../../egress/subscription.js';

const KINDS: KernelKind[] = ['mihomo', 'xray'];
const SUB_MAX_BYTES = 10 * 1024 * 1024;
const SUB_TIMEOUT_MS = 20_000;
const SUB_REFRESH_MS = 12 * 3600_000;
const DELAY_URL = 'https://www.gstatic.com/generate_204';
const DELAY_TIMEOUT_MS = 6000;
const DELAY_CONCURRENCY = 8;

type KernelSettings = ProxySettings['kernel'];
type SubMeta = KernelSettings['subscriptions'][number];

interface SubRuntime {
  parsed: ParsedSubscription | null;
  lastError?: string;
  fetchedVia?: string;
}

export interface KernelManagerDeps {
  getKernel: () => KernelSettings;
  setKernel: (k: KernelSettings) => void;
  /** 当前是否 kernel 模式 */
  active: () => boolean;
  secrets: SubscriptionSecrets;
  /** 拉订阅 / 下内核的出网路径；gatewayPort 只在上游健康时给 */
  bootstrap: () => BootstrapOpts;
  /** 内核就绪、退出、选中节点变化时通知代理服务重新解析上游 */
  onChange: () => void;
  onStarting?: () => void;
  onStop?: () => void;
  installs?: Record<KernelKind, KernelInstall>;
  procs?: Record<KernelKind, KernelProcess>;
  fetchSub?: (fetch: FetchFn, url: string) => Promise<{ body: string; name?: string }>;
  delayProbe?: (port: number) => Promise<number>;
  /** 默认开：内核没装时自动下载（D1） */
  autoInstall?: boolean;
}

export class KernelManager {
  readonly installs: Record<KernelKind, KernelInstall>;
  readonly procs: Record<KernelKind, KernelProcess>;
  private readonly subs = new Map<string, SubRuntime>();
  private readonly ports: Record<KernelKind, Map<string, number>> = { mihomo: new Map(), xray: new Map() };
  private readonly delays = new Map<string, { ms: number | null; error?: string; at: number }>();
  private applying: Promise<void> | null = null;
  private stopped = false;
  private stopEpoch = 0;
  private applyGen = 0;
  private reapply = false;
  private kernelErrors: Partial<Record<KernelKind, string>> = {};
  private refreshTimer: NodeJS.Timeout | null = null;

  constructor(private readonly deps: KernelManagerDeps) {
    this.installs = deps.installs ?? { mihomo: new KernelInstall('mihomo', { bootstrap: deps.bootstrap }), xray: new KernelInstall('xray', { bootstrap: deps.bootstrap }) };
    this.procs = deps.procs ?? {
      mihomo: new KernelProcess('mihomo', { onReady: () => deps.onChange(), onExit: () => deps.onChange() }),
      xray: new KernelProcess('xray', { onReady: () => deps.onChange(), onExit: () => deps.onChange() }),
    };
  }

  /** 从敏感存储读出订阅正文并解析（启动时、vault 切换后） */
  load(): void {
    this.subs.clear();
    for (const s of this.deps.getKernel().subscriptions) {
      const sec = this.deps.secrets.get(s.id);
      this.subs.set(s.id, { parsed: sec?.body ? parseSubscription(s.id, sec.body) : null, ...(sec ? {} : { lastError: '订阅内容丢失，请重新导入' }) });
    }
  }

  /** 同一管理器重新启动时显式恢复，迟到的 apply 不能自行恢复。 */
  resume(): void {
    this.stopped = false;
  }

  startTimers(): void {
    if (this.stopped || this.refreshTimer) return;
    this.refreshTimer = setInterval(() => void this.refreshDue(), 30 * 60_000);
    this.refreshTimer.unref?.();
  }

  private effective(meta: SubMeta): KernelKind | null {
    if (meta.kind !== 'auto') return meta.kind;
    return this.subs.get(meta.id)?.parsed?.detected ?? null;
  }

  /** 全部节点及其承载内核 */
  private allNodes(): { node: KernelNode; kernel: KernelKind | null }[] {
    const out: { node: KernelNode; kernel: KernelKind | null }[] = [];
    for (const meta of this.deps.getKernel().subscriptions) {
      const eff = this.effective(meta);
      for (const node of this.subs.get(meta.id)?.parsed?.nodes ?? []) {
        out.push({ node, kernel: eff && node[eff] ? eff : null });
      }
    }
    return out;
  }

  private selectedNode(): { node: KernelNode; kernel: KernelKind | null } | null {
    const all = this.allNodes();
    const sel = this.deps.getKernel().selected;
    return all.find((n) => n.node.id === sel) ?? null;
  }

  private readyPort(kind: KernelKind | null, id: string): number | undefined {
    if (!kind) return undefined;
    const proc = this.procs[kind];
    const port = this.ports[kind].get(id);
    if (!proc.ready || port === undefined) return undefined;
    const readyPorts = proc.readyPorts?.();
    return readyPorts === undefined || readyPorts?.includes(port) ? port : undefined;
  }

  selectedReady(): boolean {
    const sel = this.selectedNode();
    return !!sel && this.readyPort(sel.kernel, sel.node.id) !== undefined;
  }

  /** kernel 模式的上游：所选节点的本地端口 */
  upstream(): { upstream: Upstream | null; error?: string } {
    const k = this.deps.getKernel();
    if (!k.subscriptions.length) return { upstream: null, error: '还没有导入订阅' };
    const sel = this.selectedNode();
    if (!sel) return { upstream: null, error: '没有选择节点' };
    if (!sel.kernel) return { upstream: null, error: '所选节点不被当前内核支持' };
    const inst = this.installs[sel.kernel].status();
    if (!inst.installed) return { upstream: null, error: inst.installing ? `正在下载 ${sel.kernel} 内核` : (inst.error ? `${sel.kernel} 内核下载失败：${inst.error}` : `${sel.kernel} 内核未安装`) };
    const ps = this.procs[sel.kernel].state();
    const port = this.readyPort(sel.kernel, sel.node.id);
    if (!port) return { upstream: null, error: ps.error ?? this.kernelErrors[sel.kernel] ?? `${sel.kernel} 内核${ps.running ? '未就绪' : '未运行'}` };
    return { upstream: { kind: 'http', host: '127.0.0.1', port } };
  }

  /** 按当前订阅与模式（重新）启动或停掉内核；并发调用合并 */
  apply(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.applying) {
      this.reapply = true;
      return this.applying;
    }
    let epoch = this.stopEpoch;
    this.applying = (async () => {
      do {
        epoch = this.stopEpoch;
        this.reapply = false;
        await this.doApply(epoch);
      } while (this.reapply);
    })().finally(() => {
      this.applying = null;
      if (epoch === this.stopEpoch) this.deps.onChange();
    });
    return this.applying;
  }

  private async doApply(epoch: number): Promise<void> {
    this.ensureSelection();
    const active = this.deps.active();
    if (active && this.selectedNode()?.kernel) this.deps.onStarting?.();
    const groups: Record<KernelKind, KernelNode[]> = { mihomo: [], xray: [] };
    if (active) for (const { node, kernel } of this.allNodes()) if (kernel) groups[kernel].push(node);
    const selected = this.selectedNode()?.kernel;
    const primary = selected && groups[selected].length ? selected : KINDS[0]!;
    const gen = ++this.applyGen;
    const stale = () => {
      if (epoch !== this.stopEpoch || gen !== this.applyGen) return true;
      if (active !== this.deps.active()) {
        if (this.applying) this.reapply = true;
        return true;
      }
      return this.reapply;
    };
    const launch = async (kind: KernelKind) => {
      if (stale()) return;
      const nodes = groups[kind];
      try {
        if (!nodes.length) {
          delete this.kernelErrors[kind];
          this.ports[kind].clear();
          await this.procs[kind].shutdown();
          return;
        }
        const inst = this.installs[kind];
        if (!inst.installed()) {
          if (this.deps.autoInstall === false) throw new Error(`${kind} 内核未安装`);
          this.deps.onChange();
          await inst.install();
          if (stale()) return;
        }
        // 端口尽量沿用，内核配置不变时不重启
        const proc = this.procs[kind];
        const current = this.ports[kind];
        const reuse = (proc.ready || proc.startingUp) && nodes.every((n) => current.has(n.id));
        const list = reuse ? nodes.map((n) => current.get(n.id)!) : await freePorts(nodes.length);
        if (stale()) return;
        const ported: PortedNode[] = nodes.map((node, i) => ({ node, port: list[i]! }));
        const config = kind === 'mihomo' ? mihomoConfig(ported) : xrayConfig(ported);
        // 退避重启不会再走 apply，先登记端口，由 readyPort 校验就绪状态。
        const next = new Map(ported.map(p => [p.node.id, p.port]));
        this.ports[kind] = next;
        if (await proc.start({ bin: inst.binPath(), config, ports: list }, () => !stale()) === 'cancelled') {
          if (this.ports[kind] === next) next.clear();
          return;
        }
        if (stale()) return;
        delete this.kernelErrors[kind];
      } catch (e) {
        if (stale()) return;
        // 进程自身的错误随 close 清除，不能在管理器中保留第二份 PID 状态。
        if (!nodes.length || this.procs[kind].state().error) delete this.kernelErrors[kind];
        else this.kernelErrors[kind] = (e as Error).message;
        console.warn(`[proxy] ${kind} 内核${nodes.length ? '启动' : '停止'}失败：${(e as Error).message}`);
      }
    };

    await launch(primary);
    if (stale()) return;
    this.deps.onChange();
    for (const kind of KINDS) {
      if (kind === primary || stale()) continue;
      // 停用时仍等待进程退出。未选内核启动不阻塞当前节点。
      if (!groups[kind].length) await launch(kind);
      else void launch(kind).then(() => {
        if (!stale()) this.deps.onChange();
      });
    }
  }

  /** 没选或所选节点已不存在时，自动选第一个可用节点 */
  private ensureSelection(): void {
    const k = this.deps.getKernel();
    const all = this.allNodes().filter((n) => n.kernel);
    if (k.selected && all.some((n) => n.node.id === k.selected)) return;
    const next = all[0]?.node.id ?? null;
    if (next !== k.selected) this.deps.setKernel({ ...k, selected: next });
  }

  // —— 订阅 ——

  async addSubscription(input: { allowDirect?: boolean; name?: string; url?: string; content?: string; kind?: SubMeta['kind'] }): Promise<SubMeta> {
    const url = input.url?.trim();
    const content = input.content?.trim();
    if (!url && !content) throw new Error('请填写订阅链接或粘贴订阅内容');
    if (url && !/^https?:\/\//i.test(url)) throw new Error('订阅链接应以 http:// 或 https:// 开头');
    const id = crypto.randomBytes(6).toString('base64url');
    let body = content ?? '';
    let via: string | undefined;
    let guessed: string | undefined;
    if (url) {
      const epoch = this.stopEpoch;
      const r = await this.fetchBody(url, false, input.allowDirect);
      if (this.stopped || epoch !== this.stopEpoch) throw new Error('内核已停止，订阅导入已取消');
      body = r.body;
      via = r.via;
      guessed = r.name;
    }
    const parsed = parseSubscription(id, body);
    if (!parsed.nodes.length) throw new Error(`没有解析出可用节点：${parsed.errors.slice(0, 3).join('；') || '格式不支持'}`);
    const name = input.name?.trim() || guessed || (url ? new URL(url).hostname : '粘贴的订阅');
    const meta: SubMeta = { id, name, kind: input.kind ?? 'auto', updatedAt: Date.now() };
    this.deps.secrets.put(id, name, { ...(url ? { url } : {}), body });
    this.subs.set(id, { parsed, ...(via ? { fetchedVia: via } : {}) });
    const k = this.deps.getKernel();
    this.deps.setKernel({ ...k, subscriptions: [...k.subscriptions, meta] });
    await this.apply();
    return meta;
  }

  async updateSubscription(id: string, scheduled = false, allowDirect = false): Promise<void> {
    const meta = this.meta(id);
    const sec = this.deps.secrets.get(id);
    if (!sec?.url) throw new Error('这条订阅是粘贴的内容，没有可更新的链接');
    const epoch = this.stopEpoch;
    const rt = this.subs.get(id) ?? { parsed: null };
    try {
      const r = await this.fetchBody(sec.url, scheduled, allowDirect);
      if (this.stopped || epoch !== this.stopEpoch) {
        if (scheduled) return;
        throw new Error('内核已停止，订阅更新已取消');
      }
      const parsed = parseSubscription(id, r.body);
      if (!parsed.nodes.length) throw new Error(`没有解析出可用节点：${parsed.errors.slice(0, 3).join('；') || '格式不支持'}`);
      this.deps.secrets.put(id, meta.name, { url: sec.url, body: r.body });
      this.subs.set(id, { parsed, fetchedVia: r.via });
      this.patchMeta(id, { updatedAt: Date.now() });
    } catch (e) {
      if (this.stopped || epoch !== this.stopEpoch) throw e;
      this.subs.set(id, { ...rt, lastError: (e as Error).message });
      throw e;
    }
    await this.apply();
  }

  async patchSubscription(id: string, patch: { name?: unknown; kind?: unknown }): Promise<void> {
    this.meta(id);
    const p: Partial<SubMeta> = {};
    if (patch.name !== undefined) {
      if (typeof patch.name !== 'string' || !patch.name.trim()) throw new Error('名称不能为空');
      p.name = patch.name.trim().slice(0, 60);
    }
    if (patch.kind !== undefined) {
      if (patch.kind !== 'auto' && patch.kind !== 'mihomo' && patch.kind !== 'xray') throw new Error('内核取值应为 auto / mihomo / xray');
      p.kind = patch.kind;
    }
    this.patchMeta(id, p);
    if (p.kind !== undefined) {
      // 网关缓存了上游，不能等迁移完成才撤下旧端口。
      if (!this.stopped && this.deps.active() && !this.selectedReady()) this.deps.onChange();
      await this.apply();
    }
  }

  async removeSubscription(id: string): Promise<void> {
    this.meta(id);
    const k = this.deps.getKernel();
    this.deps.setKernel({ ...k, subscriptions: k.subscriptions.filter((s) => s.id !== id) });
    this.deps.secrets.delete(id);
    this.subs.delete(id);
    await this.apply();
  }

  async select(nodeId: string): Promise<void> {
    const n = this.allNodes().find((x) => x.node.id === nodeId);
    if (!n) throw new Error('节点不存在');
    if (!n.kernel) throw new Error('该节点不被所在订阅的内核支持');
    this.deps.setKernel({ ...this.deps.getKernel(), selected: nodeId });
    this.deps.onChange();
  }

  /** 测延迟：经各节点本地端口请求 generate_204 */
  async testDelays(ids?: string[]): Promise<void> {
    const targets = this.allNodes().filter(({ node }) => !ids || ids.includes(node.id));
    const probe = this.deps.delayProbe ?? delayVia;
    let i = 0;
    const worker = async () => {
      while (i < targets.length) {
        const { node: { id }, kernel } = targets[i++]!;
        const port = this.readyPort(kernel, id);
        if (!port) continue;
        try {
          this.delays.set(id, { ms: await probe(port), at: Date.now() });
        } catch (e) {
          this.delays.set(id, { ms: null, error: shortErr(e), at: Date.now() });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(DELAY_CONCURRENCY, targets.length) }, worker));
  }

  private async refreshDue(): Promise<void> {
    const epoch = this.stopEpoch;
    for (const s of this.deps.getKernel().subscriptions) {
      if (this.stopped || epoch !== this.stopEpoch || !this.deps.active()) return;
      if (Date.now() - s.updatedAt < SUB_REFRESH_MS || !this.deps.secrets.get(s.id)?.url) continue;
      await this.updateSubscription(s.id, true).catch((e: Error) => console.warn(`[proxy] 订阅 ${s.name} 定时更新失败：${e.message}`));
    }
  }

  private async fetchBody(url: string, gatewayOnly: boolean, allowDirect = false): Promise<{ body: string; via: string; name?: string }> {
    const fetchSub = this.deps.fetchSub ?? defaultFetchSub;
    const { value, via } = await withBootstrap({ ...this.deps.bootstrap(), gatewayOnly, allowDirect }, (f) => fetchSub(f, url));
    return { ...value, via };
  }

  private meta(id: string): SubMeta {
    const m = this.deps.getKernel().subscriptions.find((s) => s.id === id);
    if (!m) throw new Error('订阅不存在');
    return m;
  }

  private patchMeta(id: string, p: Partial<SubMeta>): void {
    const k = this.deps.getKernel();
    this.deps.setKernel({ ...k, subscriptions: k.subscriptions.map((s) => (s.id === id ? { ...s, ...p } : s)) });
  }

  // —— 视图 ——

  kernelStates(): ProxyKernelState[] {
    return KINDS.map((kind) => {
      const inst = this.installs[kind].status();
      const ps = this.procs[kind].state();
      const error = ps.error ?? this.kernelErrors[kind] ?? inst.error ?? undefined;
      return { kind, installed: inst.installed, version: inst.version, installing: inst.installing, running: ps.running, pid: ps.pid, ...(error ? { error } : {}) };
    });
  }

  view(vaultLocked = false): ProxyKernelView {
    const k = this.deps.getKernel();
    const subscriptions: ProxySubscriptionView[] = k.subscriptions.map((m) => {
      const rt = this.subs.get(m.id);
      const sec = this.deps.secrets.get(m.id);
      let host: string | null = null;
      try {
        host = sec?.url ? new URL(sec.url).hostname : null;
      } catch {
        host = null;
      }
      return {
        id: m.id,
        name: m.name,
        kind: m.kind,
        detected: rt?.parsed?.detected ?? null,
        effective: this.effective(m),
        source: sec?.url ? 'url' : 'inline',
        host,
        updatedAt: m.updatedAt,
        nodeCount: rt?.parsed?.nodes.length ?? 0,
        errors: (rt?.parsed?.errors ?? []).slice(0, 20),
        ...(rt?.lastError ? { lastError: rt.lastError } : {}),
        ...(rt?.fetchedVia ? { fetchedVia: rt.fetchedVia } : {}),
      };
    });
    const nodes: ProxyNodeView[] = this.allNodes().map(({ node, kernel }) => {
      const d = this.delays.get(node.id);
      return {
        id: node.id,
        subId: node.subId,
        name: node.name,
        type: node.type,
        server: node.server,
        port: node.port,
        kernel,
        localPort: this.readyPort(kernel, node.id) ?? null,
        delayMs: d?.ms ?? null,
        ...(d?.error ? { delayError: d.error } : {}),
        ...(d ? { testedAt: d.at } : {}),
      };
    });
    return { subscriptions, nodes, selected: k.selected, kernels: this.kernelStates(), storage: this.deps.secrets.kind, vaultLocked };
  }

  /** 内核进程 PID（P3 泄露监控排除） */
  pids(): number[] {
    return KINDS.map((k) => this.procs[k].pid()).filter((p): p is number => p !== null);
  }

  private invalidateWork(): void {
    this.stopped = true;
    this.stopEpoch++;
    this.reapply = false;
    for (const kind of KINDS) this.ports[kind].clear();
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    this.refreshTimer = null;
  }

  async stop(): Promise<void> {
    this.invalidateWork();
    this.deps.onStop?.();
    await Promise.all(KINDS.map((k) => this.procs[k].shutdown()));
  }

  killSync(): void {
    this.invalidateWork();
    for (const k of KINDS) this.procs[k].killSync();
  }
}

function shortErr(e: unknown): string {
  const m = (e as Error)?.message ?? String(e);
  return /abort|timeout/i.test(m) ? '超时' : m.slice(0, 80);
}

async function delayVia(port: number): Promise<number> {
  const agent = new ProxyAgent(`http://127.0.0.1:${port}`);
  try {
    // 先打一次建立连接，再计时第二次，减少握手抖动
    const t0 = Date.now();
    const res = await undiciFetch(DELAY_URL, { dispatcher: agent, signal: AbortSignal.timeout(DELAY_TIMEOUT_MS) });
    await res.arrayBuffer();
    if (res.status !== 204 && res.status !== 200) throw new Error(`HTTP ${res.status}`);
    return Date.now() - t0;
  } finally {
    void agent.close().catch(() => undefined);
  }
}

async function defaultFetchSub(f: FetchFn, url: string): Promise<{ body: string; name?: string }> {
  const res = await f(url, { headers: { 'User-Agent': 'clash.meta/1.19 mihomo' }, signal: AbortSignal.timeout(SUB_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`订阅拉取失败（HTTP ${res.status}）`);
  const len = Number(res.headers.get('content-length'));
  if (Number.isFinite(len) && len > SUB_MAX_BYTES) throw new Error('订阅内容过大');
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > SUB_MAX_BYTES) throw new Error('订阅内容过大');
  return { body: buf.toString('utf8'), ...(nameFromDisposition(res.headers.get('content-disposition')) ? { name: nameFromDisposition(res.headers.get('content-disposition'))! } : {}) };
}

function nameFromDisposition(v: string | null): string | null {
  if (!v) return null;
  const star = /filename\*=(?:UTF-8'')?([^;]+)/i.exec(v)?.[1];
  const plain = /filename="?([^";]+)"?/i.exec(v)?.[1];
  const raw = star ?? plain;
  if (!raw) return null;
  try {
    return decodeURIComponent(raw.trim()).replace(/\.(ya?ml|txt|json)$/i, '').slice(0, 60) || null;
  } catch {
    return raw.trim().slice(0, 60) || null;
  }
}
