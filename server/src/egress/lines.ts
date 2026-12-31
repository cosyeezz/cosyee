import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { LINES_ROUTES as routes, topologyMemberKey, type LineTest, type LineUse, type LinesApply,
  type LinesRequest, type LinesView, type TopologyImpact, type TopologyNode } from '@cosyee/shared';
import { EngineFault, fault } from '../engine/contract.js';
import { writeJsonAtomicSync } from '../state.js';
import { plan } from './changes.js';
import { publicNode, publicSubscription, type NodeEntry } from './nodes.js';
import { check, memberOf, type Configuration, type TopologyStore } from './store.js';
import type { TopologyService } from './topology.js';

const digest = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const conflict = () => fault('CONFLICT', '线路或占用已变化，请重新预览');
class InUse extends Error { constructor(readonly usedBy: LineUse[]) { super(); } }
interface Preview { next: Configuration; scope: string; request: string; expires: number }

export class LineService {
  readonly results = new Map<string, TopologyNode>();
  private previews = new Map<string, Preview>();
  private pending = new Set<string>();
  /** 实测出口国家；名称里的国家只是猜测，实测过就以它为准 */
  private regions: Map<string, string>;
  private regionFile: string;
  /** 本进程自动实测过的节点，失败也不反复重试 */
  private tried = new Set<string>();
  private testing = false;
  private writing = false;
  get applying() { return this.writing; }
  private closed = false;
  private abort = new AbortController();
  constructor(private store: TopologyStore, public config: Configuration, private root: TopologyService,
    private instances: () => Map<string, TopologyService>, private available: () => boolean) {
    this.regionFile = path.join(path.dirname(store.file), 'line-regions.json');
    this.regions = new Map();
    try {
      const saved = JSON.parse(readFileSync(this.regionFile, 'utf8'));
      const live = new Set(config.nodes.map(n => n.id));
      for (const [id, code] of Object.entries(saved)) {
        if (live.has(id) && typeof code === 'string' && /^[A-Z]{2}$/.test(code)) this.regions.set(id, code);
      }
    } catch { /* 没有或读不出时重新实测 */ }
  }

  node(n: NodeEntry): TopologyNode {
    const row = this.results.get(n.id) ?? publicNode(n);
    const region = this.regions.get(n.id);
    return region ? { ...row, region } : row;
  }

  private saveRegions() {
    // 只是展示用的缓存，写不进去不影响线路操作。
    try { writeJsonAtomicSync(this.regionFile, Object.fromEntries(this.regions), 'lines'); }
    catch { console.warn('[lines] 节点国家保存失败'); }
  }

  private async snapshot() {
    const units = this.instances();
    const used = new Map<string, LineUse[]>();
    const referenced = new Set<string>();
    const configs = new Map<TopologyService, Configuration>();
    for (const [vmId, topology] of units) {
      const { config, name, members } = topology.lineSource();
      configs.set(topology, config);
      const spaces = new Map(config.namespaces.map(n => [n.id, n.nodeId]));
      for (const id of spaces.values()) if (id) referenced.add(id);
      if (!config.bindings.length) continue;
      const labels = new Map((await members()).map(m => [topologyMemberKey(m.member), m.label]));
      for (const b of config.bindings) {
        const id = spaces.get(b.namespaceId);
        if (!id) continue;
        const list = used.get(id) ?? [];
        list.push({ vmId, vmName: name, member: memberOf(b), label: labels.get(topologyMemberKey(b)) ?? '未知成员' });
        used.set(id, list);
      }
    }
    // 即使原实例已删除，根拓扑仍持有服务锁和推送通道。
    if (!configs.has(this.root)) {
      const { config } = this.root.lineSource();
      configs.set(this.root, config);
      for (const ns of config.namespaces) if (ns.nodeId) referenced.add(ns.nodeId);
    }
    const scope = digest([...units].map(([id, t]) => [id, configs.get(t)!.version]));
    return { configs, used, referenced, scope };
  }

  private async impacts(configs: Map<TopologyService, Configuration>, next: Configuration) {
    const all = await Promise.all([...configs.keys()].map(t => t.lineImpact(next)));
    return { sessions: all.flatMap(i => i.sessions), browsers: all.flatMap(i => i.browsers) };
  }

  async view(): Promise<LinesView> {
    const { used } = await this.snapshot();
    const { version, nodes, subscriptions } = this.config;
    if (this.running()) {
      for (const n of nodes) if (!this.tried.has(n.id) && !this.node(n).region) this.pending.add(n.id);
      if (this.pending.size) void this.drain();
    }
    const subs = new Map(subscriptions.map(s => [s.id, { ...publicSubscription(s), usedBy: [] as LineUse[] }]));
    return { version, nodes: nodes.map(n => {
      const usedBy = used.get(n.id) ?? [];
      const sub = n.subscriptionId ? subs.get(n.subscriptionId) : undefined;
      sub?.usedBy.push(...usedBy);
      return { ...this.node(n), stale: n.stale, expiresAt: sub?.expiresAt, usedBy };
    }), subscriptions: [...subs.values()], ...(!this.available() && { readOnly: true, blocked: '虚拟机拓扑不可用或正在维护' }) };
  }

  private validate(request: LinesRequest) {
    check(request && Array.isArray(request.changes) && request.changes.length && request.changes.length <= 128 &&
      request.changes.every(c => typeof c?.op === 'string' && /^(node\.|subscription\.|legacy\.import$)/.test(c.op)));
    if (this.closed || this.writing || !this.available() || request.version !== this.config.version) throw conflict();
  }

  async preview(request: LinesRequest): Promise<TopologyImpact> {
    this.validate(request);
    const { configs, scope, used, referenced } = await this.snapshot();
    this.validate(request);
    const source = this.root.lineSource();
    const { next } = await plan(this.config, request.changes, [], {
      fetch: source.fetch, legacy: request.changes.some(c => c.op === 'legacy.import') ? await source.legacy() : [],
      used: new Set(used.keys()), referenced,
      inUse(ids) { throw new InUse([...ids].flatMap(id => used.get(id) ?? [])); },
    });
    if (next.deleted) next.deleted = next.deleted.filter(id => referenced.has(id));
    const impact = await this.impacts(configs, next);
    this.validate(request);
    const token = randomUUID();
    for (const [key, p] of this.previews) if (p.expires <= Date.now()) this.previews.delete(key);
    while (this.previews.size >= 8) this.previews.delete(this.previews.keys().next().value!);
    this.previews.set(token, { next, scope: digest([scope, impact]), request: digest(request.changes), expires: Date.now() + 120_000 });
    const gone = [...used.keys()].some(id => next.deleted?.includes(id) && !this.config.deleted?.includes(id));
    return { token, moves: [], ...impact, warnings: gone ? ['线路已删除，使用该线路的成员将断网'] : [] };
  }

  async apply(request: LinesApply) {
    this.validate(request);
    const p = this.previews.get(request.token);
    this.previews.delete(request.token);
    if (!p || p.expires <= Date.now() || p.request !== digest(request.changes)) throw conflict();
    const { configs, scope } = await this.snapshot();
    const impact = await this.impacts(configs, p.next);
    this.validate(request);
    if (digest([scope, impact]) !== p.scope) throw conflict();
    this.writing = true;
    const previous = new Map(this.config.nodes.map(n => [n.id, n]));
    const added = p.next.nodes.filter(n => !previous.has(n.id) || digest(previous.get(n.id)?.proxy) !== digest(n.proxy));
    try {
      await this.store.write(p.next, async commit => {
        const units = [...configs];
        const publish: (() => void)[] = [];
        const enter = async (i: number): Promise<void> => {
          if (i < units.length) {
            const [unit, config] = units[i];
            return unit.switchLines(p.next, config, fn => { publish.push(fn); return enter(i + 1); });
          }
          if (this.closed || !this.available()) throw conflict();
          await commit();
          this.config = p.next;
          this.previews.clear();
          const live = new Map(p.next.nodes.map(n => [n.id, n]));
          for (const id of this.results.keys()) {
            if (!live.has(id) || digest(previous.get(id)) !== digest(live.get(id))) this.results.delete(id);
          }
          for (const id of this.pending) if (!live.has(id)) this.pending.delete(id);
          let moved = false;
          for (const [id, old] of previous) {
            if (live.has(id) && digest(old.proxy) === digest(live.get(id)!.proxy)) continue;
            this.tried.delete(id);
            moved = this.regions.delete(id) || moved;
          }
          if (moved) this.saveRegions();
          for (const fn of publish) fn();
        };
        await enter(0);
      });
    } finally { this.writing = false; }
    if (this.running()) {
      for (const n of added) this.pending.add(n.id);
      void this.drain();
    }
    return this.view();
  }

  private running(vmId?: string) {
    return [...this.instances()].find(([id, t]) => (vmId === undefined || id === vmId) && t.lifecycle.status().state === 'running')?.[1];
  }

  private async drain() {
    if (this.testing) return;
    this.testing = true;
    let lastPush = Date.now();
    try {
      for (const nodeId of this.pending) {
        this.pending.delete(nodeId);
        if (this.closed || !this.running()) { this.pending.clear(); break; }
        this.tried.add(nodeId);
        await this.test({ nodeId }, true).catch(() => {});
        if (Date.now() - lastPush >= 2000) { this.root.changed(); lastPush = Date.now(); }
      }
    } finally { this.testing = false; if (!this.closed) this.root.changed(); }
  }

  async test({ nodeId, vmId }: LineTest, background = false) {
    check(typeof nodeId === 'string' && this.config.nodes.some(n => n.id === nodeId));
    check(vmId === undefined || typeof vmId === 'string');
    const vm = this.running(vmId);
    if (!vm || this.closed) throw fault('vm_not_running', '没有可用的运行中虚拟机');
    const before = this.config;
    const result = await vm.test(nodeId, this.abort.signal, background);
    if (before !== this.config || this.closed) throw conflict();
    this.results.set(nodeId, result);
    const country = result.exit?.country;
    if (country && this.regions.get(nodeId) !== country) { this.regions.set(nodeId, country); this.saveRegions(); }
    if (!background) this.root.changed();
    return result;
  }

  close() { this.closed = true; this.abort.abort(); this.pending.clear(); this.previews.clear(); }

  async handle(method: string, path: string, body: unknown) {
    try {
      if (method === 'GET' && path === routes.view) return { status: 200, body: await this.view() };
      check(method === 'POST' && body && typeof body === 'object');
      if (path === routes.preview) return { status: 200, body: await this.preview(body as LinesRequest) };
      if (path === routes.apply) return { status: 200, body: await this.apply(body as LinesApply) };
      check(path === routes.test);
      return { status: 200, body: await this.test(body as LineTest) };
    } catch (e) {
      if (e instanceof InUse) return { status: 409, body: { error: fault('CONFLICT', '线路正在使用').error, usedBy: e.usedBy } };
      if (e instanceof EngineFault && e.code === 'CONFLICT') return { status: 409, body: { error: conflict().error, view: await this.view() } };
      if (e instanceof EngineFault && e.code === 'vm_not_running') return { status: 409, body: { error: e.error } };
      const bad = e instanceof EngineFault && e.code === 'INVALID_ARGUMENT';
      return { status: bad ? 400 : 503, body: { error: fault(bad ? 'INVALID_ARGUMENT' : 'ENGINE_UNAVAILABLE', '线路操作失败，请检查输入或实例状态').error } };
    }
  }
}
