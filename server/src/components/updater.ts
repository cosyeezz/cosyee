// 本机组件的注册表、自动更新开关与调度，以及 /api/components* 的路由处理。
import fs from 'node:fs';
import path from 'node:path';
import {
  COMPONENT_GROUP,
  COMPONENT_GROUPS,
  COMPONENT_IDS,
  type ComponentGroup,
  type ComponentGroupSummary,
  type ComponentId,
  type ComponentList,
  type ComponentSettingsView,
  type ComponentStatus,
  type ComponentSummary,
} from '@cosyee/shared';
import { writeFileAtomic } from '../kiro/sanitize.js';
import { cosyeeHome } from '../paths.js';
import { scheduler } from '../scheduler/index.js';
import { RunningError } from '../accounts/index.js';
import { HttpError } from '../workspaces.js';
import { type AdapterInfo, type ComponentAdapter, type PartLoginStatus, errText } from './common.js';
import { SERVER_UPDATE_BY_CLIENT } from './server.js';

export const FIRST_TICK_MS = 5 * 60_000;
export const TICK_INTERVAL_MS = 60 * 60_000;
export const CHECK_INTERVAL_MS = 24 * 60 * 60_000;
/** 一次自动更新尝试之后，至少隔这么久才再自动尝试（失败不连续重试；成功但版本仍落后也不循环） */
export const RETRY_INTERVAL_MS = 24 * 60 * 60_000;
/** list() 内存短时缓存有效期（安装 / 更新 / 检查 / 部件操作后立即失效；过期时 stale-while-revalidate 后台刷新） */
export const LIST_CACHE_TTL_MS = 10_000;
/** 后台刷新 / 预热与冷探测并发上限（避免一次拉起全部 7+ 子进程） */
export const LIST_REFRESH_CONCURRENCY = 2;
/** 服务启动后延迟预热 agent-cli 版本的等待时间 */
export const WARMUP_DELAY_MS = 3_000;
let nextScheduleId = 0;

export function isComponentId(v: string): v is ComponentId {
  return (COMPONENT_IDS as readonly string[]).includes(v);
}

export function isComponentGroup(v: string): v is ComponentGroup {
  return (COMPONENT_GROUPS as readonly string[]).includes(v);
}

/** ~/.cosyee/components.json：{ "auto": { "claude": true, ... } }，缺省 true */
export class ComponentSettings {
  private auto: Partial<Record<ComponentId, boolean>> | null = null;

  constructor(private readonly home: () => string) {}

  private file(): string {
    return path.join(this.home(), 'components.json');
  }

  private load(): Partial<Record<ComponentId, boolean>> {
    if (this.auto) return this.auto;
    const out: Partial<Record<ComponentId, boolean>> = {};
    try {
      const j = JSON.parse(fs.readFileSync(this.file(), 'utf8')) as { auto?: Record<string, unknown> };
      for (const id of COMPONENT_IDS) {
        const v = j?.auto?.[id];
        if (typeof v === 'boolean') out[id] = v;
      }
    } catch { /* 没有文件或格式不对：全部用默认 */ }
    return (this.auto = out);
  }

  autoUpdate(id: ComponentId): boolean {
    return this.load()[id] !== false;
  }

  setAutoUpdate(id: ComponentId, enabled: boolean): void {
    const cur = { ...this.load(), [id]: enabled };
    const auto: Record<string, boolean> = {};
    for (const k of COMPONENT_IDS) auto[k] = cur[k] !== false;
    writeFileAtomic(this.file(), JSON.stringify({ auto }, null, 2) + '\n', 0o600);
    this.auto = cur;
  }
}

export interface ComponentUpdaterOptions {
  adapters: ComponentAdapter[];
  /** cosyee 数据目录，默认 cosyeeHome()；测试注入 */
  home?: () => string;
  now?: () => number;
  firstTickMs?: number;
  tickIntervalMs?: number;
  /** 启动后延迟预热 agent-cli 的时间（ms）；0 表示不自动预热 */
  warmupDelayMs?: number;
  /** list / 后台刷新最大并发数，默认 LIST_REFRESH_CONCURRENCY */
  refreshConcurrency?: number;
  /** 组件安装 / 更新成功后的回调 */
  onUpdated?: (id: ComponentId) => void;
}

interface CheckRecord {
  at: number;
  error: string | null;
}

const CHECKS_FILE = 'component-checks.json';
const SNAPSHOT_FILE = 'component-snapshot.json';

interface SavedCheck extends CheckRecord {
  latest: string | null;
}

interface SnapshotEntry {
  installed: boolean;
  updateAvailable: boolean;
  at: number;
}

interface SnapshotFile {
  at: number;
  items: Partial<Record<ComponentId, SnapshotEntry>>;
}

interface JobRecord {
  kind: 'install' | 'update';
  state: 'running' | 'failed';
  error: string | null;
}

export class ComponentUpdater {
  private readonly adapters = new Map<ComponentId, ComponentAdapter>();
  private readonly settings: ComponentSettings;
  private readonly now: () => number;
  private readonly firstTickMs: number;
  private readonly tickIntervalMs: number;
  private readonly warmupDelayMs: number;
  private readonly refreshConcurrency: number;
  private readonly checks = new Map<ComponentId, CheckRecord>();
  private readonly checking = new Map<ComponentId, Promise<void>>();
  private readonly jobs = new Map<ComponentId, JobRecord>();
  private readonly running = new Map<ComponentId, Promise<void>>();
  private readonly lastAttempt = new Map<ComponentId, number>();
  private readonly infoCache = new Map<ComponentId, { at: number; info: AdapterInfo }>();
  private readonly infoGen = new Map<ComponentId, number>();
  private readonly inflightInfo = new Map<ComponentId, Promise<AdapterInfo>>();
  private readonly bgQueued = new Set<ComponentId>();
  private readonly bgRefreshes = new Set<Promise<void>>();
  private snapshotCache: SnapshotFile | null | undefined = undefined;
  private schedulerOwner: string | null = null;
  private ticking: Promise<void> | null = null;
  private readonly home: () => string;
  private readonly onUpdated?: (id: ComponentId) => void;

  constructor(opts: ComponentUpdaterOptions) {
    for (const a of opts.adapters) this.adapters.set(a.id, a);
    this.home = opts.home ?? cosyeeHome;
    this.onUpdated = opts.onUpdated;
    this.settings = new ComponentSettings(this.home);
    this.now = opts.now ?? Date.now;
    this.firstTickMs = opts.firstTickMs ?? FIRST_TICK_MS;
    this.tickIntervalMs = opts.tickIntervalMs ?? TICK_INTERVAL_MS;
    this.warmupDelayMs = opts.warmupDelayMs ?? WARMUP_DELAY_MS;
    this.refreshConcurrency = Math.max(1, opts.refreshConcurrency ?? LIST_REFRESH_CONCURRENCY);
    this.loadChecks();
  }

  /** ~/.cosyee/component-checks.json：上次检查的时间、错误和查到的最新版。服务端和命令行入口共用 */
  private checksFile(): string {
    return path.join(this.home(), CHECKS_FILE);
  }

  private loadChecks(): void {
    let j: Record<string, unknown>;
    try {
      j = JSON.parse(fs.readFileSync(this.checksFile(), 'utf8')) as Record<string, unknown>;
    } catch {
      return; // 没有文件或格式不对：当作没检查过
    }
    for (const [id, a] of this.adapters) {
      const r = j?.[id] as Partial<SavedCheck> | undefined;
      if (!r || typeof r.at !== 'number' || !Number.isFinite(r.at)) continue;
      this.checks.set(id, { at: r.at, error: typeof r.error === 'string' ? r.error : null });
      if (typeof r.latest === 'string' && r.latest) a.restore?.(r.latest, r.at);
    }
  }

  private saveCheck(id: ComponentId, rec: SavedCheck): void {
    let j: Record<string, unknown> = {};
    try {
      const cur = JSON.parse(fs.readFileSync(this.checksFile(), 'utf8')) as unknown;
      if (cur && typeof cur === 'object' && !Array.isArray(cur)) j = cur as Record<string, unknown>;
    } catch { /* 没有文件：新建 */ }
    // 这次检查失败时保留上次查到的最新版
    const prev = j[id] as Partial<SavedCheck> | undefined;
    j[id] = { ...rec, latest: rec.latest ?? (typeof prev?.latest === 'string' ? prev.latest : null) };
    try {
      writeFileAtomic(this.checksFile(), JSON.stringify(j, null, 2) + '\n', 0o600);
    } catch { /* 写不了只影响重启后的显示 */ }
  }

  /** ~/.cosyee/component-snapshot.json：最近一次 list() 的结果快照，供 summary() 零命令读取 */
  private snapshotFile(): string {
    return path.join(this.home(), SNAPSHOT_FILE);
  }

  private loadSnapshot(): SnapshotFile | null {
    if (this.snapshotCache !== undefined) return this.snapshotCache;
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(this.snapshotFile(), 'utf8'));
    } catch {
      this.snapshotCache = null;
      return null;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      this.snapshotCache = null;
      return null;
    }
    const obj = raw as { at?: unknown; items?: unknown };
    if (typeof obj.at !== 'number' || !Number.isFinite(obj.at)) {
      this.snapshotCache = null;
      return null;
    }
    const items: Partial<Record<ComponentId, SnapshotEntry>> = {};
    if (obj.items && typeof obj.items === 'object' && !Array.isArray(obj.items)) {
      const rec = obj.items as Record<string, unknown>;
      for (const id of COMPONENT_IDS) {
        const e = rec[id];
        if (!e || typeof e !== 'object' || Array.isArray(e)) continue;
        const o = e as { installed?: unknown; updateAvailable?: unknown; at?: unknown };
        if (typeof o.installed !== 'boolean' || typeof o.updateAvailable !== 'boolean') continue;
        const at = typeof o.at === 'number' && Number.isFinite(o.at) ? o.at : obj.at;
        items[id] = { installed: o.installed, updateAvailable: o.updateAvailable, at };
      }
    }
    this.snapshotCache = { at: obj.at, items };
    return this.snapshotCache;
  }

  private saveSnapshot(list: ComponentStatus[]): void {
    const prev = this.loadSnapshot();
    const at = this.now();
    const items: Partial<Record<ComponentId, SnapshotEntry>> = { ...(prev?.items ?? {}) };
    for (const item of list) {
      items[item.id] = {
        installed: item.installed,
        updateAvailable: item.updateAvailable,
        at,
      };
    }
    const next: SnapshotFile = { at, items };
    this.snapshotCache = next;
    try {
      writeFileAtomic(this.snapshotFile(), JSON.stringify(next, null, 2) + '\n', 0o600);
    } catch { /* 写不了只影响下次启动的概览显示 */ }
  }

  private invalidateCache(id?: ComponentId): void {
    if (id) {
      this.infoGen.set(id, (this.infoGen.get(id) ?? 0) + 1);
      this.infoCache.delete(id);
      this.inflightInfo.delete(id);
    } else {
      for (const k of this.adapters.keys()) this.infoGen.set(k, (this.infoGen.get(k) ?? 0) + 1);
      this.infoCache.clear();
      this.inflightInfo.clear();
    }
  }

  /** 启动后台预热和自动检查，检查间隔从上一轮结束起算 */
  start(): void {
    if (this.schedulerOwner !== null) return;
    const key = String(++nextScheduleId);
    const owner = `components:${key}`;
    this.schedulerOwner = owner;
    scheduler.upsertKeyed({
      id: 'components.check',
      owner,
      title: '自动检查和更新组件',
      group: 'infra',
      lane: 'process',
      cost: 'medium',
      schedule: {
        kind: 'nextAt',
        nextAt: ({ now, lastRunAt }) => now + (lastRunAt === null ? this.firstTickMs : this.tickIntervalMs),
      },
      run: () => this.tick(),
    }, key);
    if (this.warmupDelayMs > 0) {
      scheduler.upsertKeyed({
        id: 'components.warmup',
        owner,
        title: '预热代理命令行组件',
        group: 'infra',
        lane: 'process',
        cost: 'medium',
        schedule: { kind: 'delay', delayMs: this.warmupDelayMs },
        run: () => this.warmup('agent-cli'),
      }, key);
    }
  }

  /** 停止排程，已开始的更新继续完成，避免留下半装的程序 */
  stop(): void {
    if (this.schedulerOwner !== null) scheduler.disposeOwner(this.schedulerOwner);
    this.schedulerOwner = null;
    for (const a of this.adapters.values()) a.dispose?.();
  }

  private adapter(id: string): ComponentAdapter {
    const a = isComponentId(id) ? this.adapters.get(id) : undefined;
    if (!a) throw new HttpError(404, '未找到');
    return a;
  }

  private build(a: ComponentAdapter, info: AdapterInfo): ComponentStatus {
    const own = this.checks.get(a.id);
    const infoAt = info.checkedAt ?? 0;
    const checkedAt = own || info.checkedAt !== null ? Math.max(own?.at ?? 0, infoAt) : null;
    const checkError = own && own.at >= infoAt ? own.error : info.checkError;
    const autoUpdate = this.settings.autoUpdate(a.id);
    const job: ComponentStatus['job'] = this.jobs.get(a.id) ?? info.job;
    const jobRunning = job?.state === 'running';
    const eligible = !info.custom && info.installed && info.updateAvailable && autoUpdate;
    return {
      id: a.id,
      ...(a.id !== 'server' ? { group: COMPONENT_GROUP[a.id] } : {}),
      name: a.name,
      installed: info.installed,
      custom: info.custom,
      version: info.version,
      latest: info.latest,
      updateAvailable: info.updateAvailable,
      checkedAt,
      checkError,
      autoUpdate,
      busy: info.busy,
      // 有新版、开关开着、不是 custom，但组件忙：等空闲后自动更新（server 组件由客户端更新，同样显示）
      pending: eligible && info.busy > 0 && !jobRunning && !this.coolingDown(a.id),
      updatedBy: a.updatedBy,
      ...(a.installable ? { installable: true } : {}),
      job,
      ...(a.service && info.installed ? { service: a.service.status() } : {}),
      ...(info.parts ? { parts: info.parts } : {}),
      ...(a.settings ? { hasSettings: true } : {}),
    };
  }

  private coolingDown(id: ComponentId): boolean {
    const t = this.lastAttempt.get(id);
    return t !== undefined && this.now() - t < RETRY_INTERVAL_MS;
  }

  async status(id: string): Promise<ComponentStatus> {
    const a = this.adapter(id);
    return this.build(a, await a.info());
  }

  private targetsOf(group?: ComponentGroup): ComponentAdapter[] {
    const targets: ComponentAdapter[] = [];
    for (const id of COMPONENT_IDS) {
      if (group && (id === 'server' || COMPONENT_GROUP[id] !== group)) continue;
      const a = this.adapters.get(id);
      if (a) targets.push(a);
    }
    return targets;
  }

  /** 单飞探测单个组件并写回 infoCache（正在执行任务时不缓存） */
  private probeOne(a: ComponentAdapter): Promise<AdapterInfo> {
    const existing = this.inflightInfo.get(a.id);
    if (existing) return existing;
    const gen = this.infoGen.get(a.id) ?? 0;
    const p = (async (): Promise<AdapterInfo> => {
      const info = await a.info();
      if ((this.infoGen.get(a.id) ?? 0) !== gen) return info;
      const jobRunning = this.jobs.get(a.id)?.state === 'running';
      const infoRunning =
        jobRunning ||
        info.job?.state === 'running' ||
        Boolean(info.parts?.some((part) => part.job?.state === 'running'));
      if (!infoRunning) {
        this.infoCache.set(a.id, { at: this.now(), info });
      } else {
        this.infoCache.delete(a.id);
      }
      return info;
    })();
    this.inflightInfo.set(a.id, p);
    const clear = () => {
      if (this.inflightInfo.get(a.id) === p) this.inflightInfo.delete(a.id);
    };
    p.then(clear, clear);
    return p;
  }

  /** 限并发执行一组组件探测，保证前 limit 项同步启动、不一次拉起全部子进程 */
  private async probeMany(adapters: ComponentAdapter[]): Promise<Map<ComponentId, AdapterInfo>> {
    const results = new Map<ComponentId, AdapterInfo>();
    if (!adapters.length) return results;
    const limit = Math.min(this.refreshConcurrency, adapters.length);
    let nextIdx = 0;
    const worker = async (): Promise<void> => {
      while (nextIdx < adapters.length) {
        const a = adapters[nextIdx++]!;
        try {
          const info = await this.probeOne(a);
          results.set(a.id, info);
        } catch { /* 单个组件探测出错不影响其它组件 */ }
      }
    };
    const workers: Promise<void>[] = [];
    for (let i = 0; i < limit; i++) workers.push(worker());
    await Promise.all(workers);
    return results;
  }

  /** 后台刷新一批过期组件（限并发，不阻塞请求路径） */
  private refreshInBackground(adapters: ComponentAdapter[]): void {
    const pending = adapters.filter((a) => !this.inflightInfo.has(a.id) && !this.bgQueued.has(a.id));
    if (!pending.length) return;
    for (const a of pending) this.bgQueued.add(a.id);
    const job = (async () => {
      try {
        const probed = await this.probeMany(pending);
        if (probed.size > 0) {
          const updated: ComponentStatus[] = [];
          for (const a of pending) {
            const info = probed.get(a.id);
            if (info) updated.push(this.build(a, info));
          }
          if (updated.length > 0) this.saveSnapshot(updated);
        }
      } finally {
        for (const a of pending) this.bgQueued.delete(a.id);
      }
    })();
    this.bgRefreshes.add(job);
    const done = () => this.bgRefreshes.delete(job);
    job.then(done, done);
  }

  /** 预热组件缓存（默认只预热指定分组或全部），跳过仍在有效期内的项 */
  async warmup(group?: ComponentGroup): Promise<void> {
    const now = this.now();
    const targets = this.targetsOf(group).filter((a) => {
      if (this.jobs.get(a.id)?.state === 'running') return false;
      const cached = this.infoCache.get(a.id);
      return !cached || now - cached.at >= LIST_CACHE_TTL_MS;
    });
    if (!targets.length) return;
    const probed = await this.probeMany(targets);
    const built: ComponentStatus[] = [];
    for (const a of targets) {
      const info = probed.get(a.id);
      if (info) built.push(this.build(a, info));
    }
    if (built.length > 0) this.saveSnapshot(built);
  }

  /** 等待当前所有 stale-while-revalidate 后台刷新完成（测试用） */
  async waitForRefresh(): Promise<void> {
    while (this.bgRefreshes.size > 0) await Promise.all([...this.bgRefreshes]);
  }

  async list(group?: ComponentGroup): Promise<ComponentList> {
    const targets = this.targetsOf(group);
    const now = this.now();
    const cachedInfos = new Map<ComponentId, AdapterInfo>();
    const staleTargets: ComponentAdapter[] = [];
    const coldTargets: ComponentAdapter[] = [];

    for (const a of targets) {
      const cached = this.infoCache.get(a.id);
      const jobRunning = this.jobs.get(a.id)?.state === 'running';
      if (!jobRunning && cached) {
        cachedInfos.set(a.id, cached.info);
        if (now - cached.at >= LIST_CACHE_TTL_MS) {
          staleTargets.push(a);
        }
      } else {
        coldTargets.push(a);
      }
    }

    // 过期项走 stale-while-revalidate：立即返回旧缓存，同时后台限并发刷新
    if (staleTargets.length > 0) {
      this.refreshInBackground(staleTargets);
    }

    let coldProbed: Map<ComponentId, AdapterInfo> | null = null;
    if (coldTargets.length > 0) {
      coldProbed = await this.probeMany(coldTargets);
    }

    const list: ComponentStatus[] = [];
    for (const a of targets) {
      const info = coldProbed?.get(a.id) ?? cachedInfos.get(a.id);
      if (info) list.push(this.build(a, info));
    }

    if (coldTargets.length > 0 && list.length > 0) {
      this.saveSnapshot(list);
    }
    return { list };
  }

  /** 只读磁盘快照与当前运行中的任务，不跑任何探测命令 */
  summary(): ComponentSummary {
    const snap = this.loadSnapshot();
    const groups = {} as Record<ComponentGroup, ComponentGroupSummary>;
    for (const g of COMPONENT_GROUPS) {
      let total = 0;
      let installed = 0;
      let updates = 0;
      let cached = 0;
      let running = 0;
      for (const id of COMPONENT_IDS) {
        if (id === 'server' || COMPONENT_GROUP[id] !== g) continue;
        if (!this.adapters.has(id)) continue;
        total++;
        if (this.jobs.get(id)?.state === 'running') running++;
        const entry = snap?.items[id];
        if (entry) {
          cached++;
          if (entry.installed) installed++;
          if (entry.updateAvailable) updates++;
        }
      }
      groups[g] = {
        total,
        installed: cached > 0 ? installed : null,
        updates: cached > 0 ? updates : null,
        running,
      };
    }
    return { groups, at: snap ? snap.at : null };
  }

  /** 立即查最新版；失败记入 checkError，不抛错 */
  async check(id: string): Promise<ComponentStatus> {
    const a = this.adapter(id);
    await this.doCheck(a);
    return this.status(id);
  }

  private doCheck(a: ComponentAdapter): Promise<void> {
    const cur = this.checking.get(a.id);
    if (cur) return cur;
    const p = (async () => {
      let error: string | null = null;
      try {
        await a.check();
      } catch (e) {
        error = errText(e);
      }
      const at = this.now();
      this.checks.set(a.id, { at, error });
      this.invalidateCache(a.id);
      const latest = error === null ? await a.info().then((i) => i.latest, () => null) : null;
      this.saveCheck(a.id, { at, error, latest });
    })();
    this.checking.set(a.id, p);
    const clear = () => {
      if (this.checking.get(a.id) === p) this.checking.delete(a.id);
    };
    p.then(clear, clear);
    return p;
  }

  /** 手动更新：后台执行，立即返回带 job 的状态 */
  async update(id: string): Promise<ComponentStatus> {
    const a = this.adapter(id);
    if (a.updatedBy === 'client') throw new HttpError(409, SERVER_UPDATE_BY_CLIENT);
    const info = await a.info();
    if (info.custom) throw new HttpError(409, '已用环境变量指定或源码运行，不支持自动更新');
    if (!info.installed && !a.installable) throw new HttpError(409, `${a.name} 未安装`);
    if (this.running.has(a.id) || info.job?.state === 'running') throw new HttpError(409, '正在更新中，请稍候');
    if (info.busy > 0) throw new HttpError(409, `有 ${info.busy} 个任务正在使用，等任务结束后再更新`);
    this.launch(a, info.installed ? 'update' : 'install');
    return this.status(id);
  }

  private launch(a: ComponentAdapter, kind: 'install' | 'update' = 'update'): void {
    this.invalidateCache(a.id);
    this.jobs.set(a.id, { kind, state: 'running', error: null });
    this.lastAttempt.set(a.id, this.now());
    const p = (async () => {
      try {
        await a.update();
        this.jobs.delete(a.id);
        this.onUpdated?.(a.id);
      } catch (e) {
        this.jobs.set(a.id, { kind, state: 'failed', error: errText(e) });
      } finally {
        this.invalidateCache(a.id);
      }
    })();
    this.running.set(a.id, p);
    p.then(() => {
      if (this.running.get(a.id) === p) this.running.delete(a.id);
    });
  }

  async setAuto(id: string, enabled: boolean): Promise<ComponentStatus> {
    const a = this.adapter(id);
    this.settings.setAutoUpdate(a.id, enabled);
    this.invalidateCache(a.id);
    return this.status(id);
  }

  /** 服务启停：start / stop / restart；组件没有服务时 404 */
  private settingsOf(id: string) {
    const s = this.adapter(id).settings;
    if (!s) throw new HttpError(404, '未找到');
    return s;
  }

  async componentSettings(id: string): Promise<ComponentSettingsView> {
    return this.settingsOf(id).get();
  }

  /** 只接受 fields 里列出的 key，值必须是范围内的整数 */
  async setSettings(id: string, body: unknown): Promise<ComponentSettingsView> {
    const s = this.settingsOf(id);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, '请求体不合法');
    const { fields } = await s.get();
    const patch: Record<string, number> = {};
    for (const [key, raw] of Object.entries(body as Record<string, unknown>)) {
      const f = fields.find((x) => x.key === key);
      if (!f) throw new HttpError(400, `未知设置项：${key}`);
      if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < f.min || raw > f.max) {
        throw new HttpError(400, `${f.label}必须是 ${f.min}–${f.max} 的整数`);
      }
      patch[key] = raw;
    }
    return s.set(patch);
  }

  async clearCache(id: string): Promise<ComponentSettingsView> {
    const s = this.settingsOf(id);
    if (!s.clearCache) throw new HttpError(404, '未找到');
    await s.clearCache();
    return s.get();
  }

  async serviceOp(id: string, op: 'start' | 'stop' | 'restart', force: boolean): Promise<ComponentStatus> {
    const a = this.adapter(id);
    const svc = a.service;
    if (!svc) throw new HttpError(404, '未找到');
    if (op === 'start') await svc.start();
    else if (op === 'stop') await svc.stop(force);
    else await svc.restart(force);
    this.invalidateCache(a.id);
    return this.status(id);
  }

  /** 发起单个部件的安装 / 更新（后台执行）；组件没有部件时 404 */
  async installPart(id: string, partId: string): Promise<ComponentStatus> {
    const a = this.adapter(id);
    await this.partsOf(id).install(partId);
    this.invalidateCache(a.id);
    return this.status(id);
  }

  /** 等单个部件的安装 / 更新任务完成（离线命令行用） */
  async waitForPart(id: string, partId: string): Promise<void> {
    const a = this.adapter(id);
    await this.partsOf(id).wait?.(partId);
    this.invalidateCache(a.id);
  }

  async setPartEnabled(id: string, partId: string, enabled: boolean): Promise<ComponentStatus> {
    const a = this.adapter(id);
    await this.partsOf(id).setEnabled(partId, enabled);
    this.invalidateCache(a.id);
    return this.status(id);
  }

  async setPartLevel(id: string, partId: string, level: string): Promise<ComponentStatus> {
    const a = this.adapter(id);
    const parts = this.partsOf(id);
    if (!parts.setLevel) throw new HttpError(404, '未找到');
    await parts.setLevel(partId, level);
    this.invalidateCache(a.id);
    return this.status(id);
  }

  async partLogin(id: string, partId: string, action: 'status' | 'start' | 'cancel'): Promise<PartLoginStatus> {
    const login = this.partsOf(id).login;
    if (!login) throw new HttpError(404, '未找到');
    if (action === 'status') return login.status(partId);
    if (action === 'cancel') return login.cancel(partId);
    return login.start(partId);
  }

  private partsOf(id: string): NonNullable<ComponentAdapter['parts']> {
    const parts = this.adapter(id).parts;
    if (!parts) throw new HttpError(404, '未找到');
    return parts;
  }

  log(id: string, from: number): { lines: string[]; next: number } {
    return this.adapter(id).log(from);
  }

  /** 等所有后台更新结束（测试用） */
  async waitForJobs(): Promise<void> {
    while (this.running.size > 0) await Promise.all([...this.running.values()]);
  }

  /** 调度一轮（也供测试直接调用）；上一轮没结束时直接复用 */
  tick(): Promise<void> {
    this.ticking ??= this.runTick().finally(() => {
      this.ticking = null;
    });
    return this.ticking;
  }

  private async runTick(): Promise<void> {
    for (const a of this.adapters.values()) {
      try {
        await this.tickOne(a);
      } catch { /* 单个组件出错不影响其它组件 */ }
    }
  }

  private async tickOne(a: ComponentAdapter): Promise<void> {
    let info = await a.info();
    if (info.custom || !info.installed) return;
    const status = this.build(a, info);
    if (status.checkedAt === null || this.now() - status.checkedAt >= CHECK_INTERVAL_MS) {
      await this.doCheck(a);
      info = await a.info();
    }
    if (a.updatedBy === 'client') return;
    if (!info.updateAvailable || !this.settings.autoUpdate(a.id)) return;
    if (this.running.has(a.id) || info.job?.state === 'running') return;
    if (this.coolingDown(a.id)) return;
    if (info.busy > 0) return; // 标记 pending 由 build() 按 busy 实时算出
    this.launch(a);
  }
}

// ---- 路由 ----

export interface ComponentRouteRequest {
  method: string;
  pathname: string;
  query: URLSearchParams;
  fromLocal: boolean;
  /** POST /settings 的 JSON 请求体 */
  body?: unknown;
}

export interface ComponentRouteResponse {
  status: number;
  body: unknown;
}

const ROUTE_RE = /^\/api\/components\/([^/]+)\/(check|update|auto|log|start|stop|restart)$/;
const PART_ROUTE_RE = /^\/api\/components\/([^/]+)\/parts\/([^/]+)\/(install|enable|level|login)$/;
const PART_ID_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;
const SETTINGS_ROUTE_RE = /^\/api\/components\/([^/]+)\/(settings|cache-clear)$/;

async function partRoute(
  updater: ComponentUpdater,
  req: ComponentRouteRequest,
  [id, partId, op]: [string, string, string],
): Promise<ComponentRouteResponse> {
  if (!isComponentId(id)) throw new HttpError(404, '未找到');
  if (!req.fromLocal && !(id === 'android' && op === 'install')) return { status: 403, body: { error: '该操作仅允许本机连接' } };
  if (!PART_ID_RE.test(partId)) return { status: 400, body: { error: '部件 id 不合法' } };
  if (op === 'install') return { status: 200, body: await updater.installPart(id, partId) };
  if (op === 'login') {
    const action = req.method === 'GET' ? 'status' : req.query.get('cancel') === '1' ? 'cancel' : 'start';
    return { status: 200, body: await updater.partLogin(id, partId, action) };
  }
  if (op === 'level') {
    const level = req.query.get('level');
    if (!level || !PART_ID_RE.test(level)) return { status: 400, body: { error: 'level 不合法' } };
    return { status: 200, body: await updater.setPartLevel(id, partId, level) };
  }
  const enabled = req.query.get('enabled');
  if (enabled !== '0' && enabled !== '1') return { status: 400, body: { error: 'enabled 必须为 0 或 1' } };
  return { status: 200, body: await updater.setPartEnabled(id, partId, enabled === '1') };
}

/** /api/components* 路由；未命中返回 null（调用方按 404 处理） */
export async function componentRoutes(
  updater: ComponentUpdater,
  req: ComponentRouteRequest,
): Promise<ComponentRouteResponse | null> {
  const { method, pathname, query, fromLocal } = req;
  if (pathname === '/api/components') {
    if (method !== 'GET') return null;
    const rawGroup = query.get('group');
    if (rawGroup !== null && rawGroup !== '') {
      if (!isComponentGroup(rawGroup)) return { status: 400, body: { error: '未知分组' } };
      return { status: 200, body: await updater.list(rawGroup) };
    }
    return { status: 200, body: await updater.list() };
  }
  if (pathname === '/api/components/summary') {
    return method === 'GET' ? { status: 200, body: updater.summary() } : null;
  }
  const part = PART_ROUTE_RE.exec(pathname);
  if (part) {
    const op = part[3]!;
    if (op === 'login' ? method !== 'GET' && method !== 'POST' : method !== 'POST') return null;
    try {
      return await partRoute(updater, req, [part[1]!, part[2]!, op]);
    } catch (e) {
      if (e instanceof HttpError) return { status: e.status, body: { error: e.message } };
      throw e;
    }
  }
  const st = SETTINGS_ROUTE_RE.exec(pathname);
  if (st) {
    const [, id, op] = st as unknown as [string, string, string];
    if (op === 'settings' ? method !== 'GET' && method !== 'POST' : method !== 'POST') return null;
    try {
      if (method === 'GET') return { status: 200, body: await updater.componentSettings(id) };
      if (!isComponentId(id)) throw new HttpError(404, '未找到');
      if (!fromLocal) return { status: 403, body: { error: '该操作仅允许本机连接' } };
      if (op === 'settings') return { status: 200, body: await updater.setSettings(id, req.body) };
      return { status: 200, body: await updater.clearCache(id) };
    } catch (e) {
      if (e instanceof HttpError) return { status: e.status, body: { error: e.message } };
      throw e;
    }
  }
  const m = ROUTE_RE.exec(pathname);
  if (!m) return null;
  const id = m[1]!;
  const op = m[2]!;
  const isGet = method === 'GET' && op === 'log';
  if (!isGet && !(method === 'POST' && op !== 'log')) return null;
  try {
    if (!isComponentId(id)) throw new HttpError(404, '未找到');
    if (op === 'log') {
      const raw = query.get('from');
      let from = 0;
      if (raw !== null && raw !== '') {
        if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
          return { status: 400, body: { error: 'from 参数必须为非负整数' } };
        }
        from = Number(raw);
      }
      return { status: 200, body: updater.log(id, from) };
    }
    if (!fromLocal && !(id === 'android' && op === 'update')) return { status: 403, body: { error: '该操作仅允许本机连接' } };
    if (op === 'check') return { status: 200, body: await updater.check(id) };
    if (op === 'update') return { status: 200, body: await updater.update(id) };
    if (op === 'start' || op === 'stop' || op === 'restart') {
      try {
        return { status: 200, body: await updater.serviceOp(id, op, query.get('force') === '1') };
      } catch (e) {
        if (e instanceof RunningError) return { status: 409, body: { error: e.message, running: e.running } };
        throw e;
      }
    }
    const enabled = query.get('enabled');
    if (enabled !== '0' && enabled !== '1') return { status: 400, body: { error: 'enabled 必须为 0 或 1' } };
    return { status: 200, body: await updater.setAuto(id, enabled === '1') };
  } catch (e) {
    if (e instanceof HttpError) return { status: e.status, body: { error: e.message } };
    throw e;
  }
}
