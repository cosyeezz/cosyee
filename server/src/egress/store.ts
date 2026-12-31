import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DIRECT_NAMESPACE_ID, topologyMemberKey, type TopologyBinding, type TopologyMember, type TopologyNamespace } from '@cosyee/shared';
import { fault } from '../engine/contract.js';
import type { VmPolicy } from '@cosyee/shared';
import { acquireLock, LockUnavailable } from './lock.js';
import { label, maxNodes, proxySpec, subscriptionUrl, validId, type NodeEntry, type Subscription } from './nodes.js';

export type Namespace = Pick<TopologyNamespace, 'id' | 'name' | 'kind' | 'nodeId'>;
export interface Configuration {
  version: number;
  namespaces: Namespace[];
  nodes: NodeEntry[];
  subscriptions: Subscription[];
  bindings: TopologyBinding[];
  deleted?: string[];
}

export function memberOf(m: TopologyMember): TopologyMember {
  if (m.kind === 'account') {
    validId(m.type);
    label(m.accountId);
    return { kind: 'account', type: m.type, accountId: m.accountId };
  }
  if (m.kind === 'browser') return { kind: 'browser', profileId: label(m.profileId) };
  throw fault('INVALID_ARGUMENT', '未知的拓扑成员');
}

export function check(ok: unknown, message = '拓扑配置不合法'): asserts ok {
  if (!ok) throw fault('INVALID_ARGUMENT', message);
}

function ids(rows: { id: string }[]) {
  const set = new Set<string>();
  for (const row of rows) {
    validId(row.id);
    check(!set.has(row.id), '标识重复');
    set.add(row.id);
  }
  return set;
}

export function validate(c: Configuration) {
  check(Number.isSafeInteger(c.version) && c.version >= 0);
  check([c.namespaces, c.nodes, c.subscriptions, c.bindings].every(Array.isArray));
  check(c.nodes.length <= maxNodes && c.subscriptions.length <= 256 && c.namespaces.length <= 256);
  const nodes = ids(c.nodes);
  check(c.deleted === undefined || Array.isArray(c.deleted));
  const deleted = new Set(c.deleted ?? []);
  for (const id of deleted) { validId(id); check(!nodes.has(id), '已删除的线路标识不能复用'); }
  const namespaces = ids(c.namespaces);
  const subs = ids(c.subscriptions);
  const members = new Set<string>();
  for (const n of c.namespaces) {
    label(n.name);
    check(n.kind === undefined || n.kind === 'node' || n.kind === 'direct');
    // 直连只认保留标识加类型，缺一个都不能让别的分组变成直连。
    check((n.kind === 'direct') === (n.id === DIRECT_NAMESPACE_ID), '直连分组不合法');
    check(n.kind !== 'direct' || n.nodeId === null, '直连不能使用节点');
    check(n.nodeId === null || nodes.has(n.nodeId) || deleted.has(n.nodeId), '节点不存在');
  }
  for (const b of c.bindings) {
    const key = topologyMemberKey(memberOf(b));
    check(!members.has(key) && namespaces.has(b.namespaceId));
    members.add(key);
  }
  for (const node of c.nodes) {
    label(node.name);
    proxySpec(node.proxy);
    check(node.stale === undefined || typeof node.stale === 'boolean');
    if (node.feedId !== undefined) validId(node.feedId);
    check(['manual', 'subscription', 'imported'].includes(node.source));
    check(node.subscriptionId === undefined || subs.has(node.subscriptionId));
  }
  for (const s of c.subscriptions) {
    label(s.name);
    if (s.url !== undefined) subscriptionUrl(s.url);
    if (s.feedId !== undefined) validId(s.feedId);
    for (const n of [s.nodeCount, s.updatedAt, s.expiresAt, s.usedBytes, s.totalBytes]) {
      check(n === undefined || Number.isSafeInteger(n) && n >= 0);
    }
  }
}

const maxBytes = 32 * 1024 * 1024;
const ownTmpSuffix = /^\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/i;

/** 按 engine-vm.json 规范路径在模块级串行化读改写，避免多实例并发写丢字段或 rename 冲突。 */
const vmFileQueues = new Map<string, Promise<void>>();

function vmFileKey(file: string): string {
  const resolved = path.resolve(file);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function serializeVmFile<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const key = vmFileKey(file);
  const prev = vmFileQueues.get(key) ?? Promise.resolve();
  const result = prev.catch(() => {}).then(fn);
  const tail = result.then(() => {}, () => {});
  vmFileQueues.set(key, tail);
  void tail.finally(() => {
    if (vmFileQueues.get(key) === tail) vmFileQueues.delete(key);
  });
  return result;
}

/** 空闲关闭分钟数的允许范围：最少 1 分钟，最多 24 小时 */
export const VM_IDLE_MINUTES_MIN = 1;
export const VM_IDLE_MINUTES_MAX = 1440;
export class VmPolicyReadError extends Error {
  constructor(cause?: unknown) {
    super('无法读取虚拟机策略，请检查 engine-vm.json 的内容和读取权限后重试', { cause });
  }
}

export const DEFAULT_VM_POLICY: Readonly<VmPolicy> = Object.freeze({ idleMinutes: 10, resident: false });

export function isValidIdleMinutes(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= VM_IDLE_MINUTES_MIN && value <= VM_IDLE_MINUTES_MAX;
}

export function normalizeVmPolicy(raw: unknown): VmPolicy {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...DEFAULT_VM_POLICY };
  const record = raw as Record<string, unknown>;
  return {
    idleMinutes: isValidIdleMinutes(record.idleMinutes) ? record.idleMinutes : DEFAULT_VM_POLICY.idleMinutes,
    resident: typeof record.resident === 'boolean' ? record.resident : DEFAULT_VM_POLICY.resident,
  };
}

export class TopologyStore {
  readonly file: string;
  /** 不能以 network-topology.json 开头，否则临时文件会被 write() 当作遗留清掉 */
  private readonly vmFile: string;
  constructor(readonly home: string, readonly library?: 'global' | (() => Configuration)) {
    this.file = path.join(home, library === 'global' ? 'network-lines.json' : 'network-topology.json');
    this.vmFile = path.join(home, 'engine-vm.json');
  }

  private async readVmFileRaw(): Promise<Record<string, unknown>> {
    try {
      const parsed = JSON.parse(await readFile(this.vmFile, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw new VmPolicyReadError(error);
    }
    throw new VmPolicyReadError();
  }

  private async writeVmFileRaw(data: Record<string, unknown>): Promise<void> {
    await mkdir(this.home, { recursive: true, mode: 0o700 });
    const tmp = this.vmFile + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(tmp, JSON.stringify(data), { flag: 'wx', mode: 0o600, flush: true });
      await rename(tmp, this.vmFile);
    } finally {
      await rm(tmp, { force: true }).catch(() => {});
    }
  }

  /** 启动门禁不能把损坏的状态按允许启动处理。兼容旧版明确写入的 on:false。 */
  async readWakeAllowed(): Promise<boolean> {
    const { on } = await this.readVmFileRaw();
    if (on !== undefined && typeof on !== 'boolean') throw new VmPolicyReadError();
    return on !== false;
  }

  /** 用户最后一次手动开关虚拟机的选择；从没设过或文件损坏都按“开”。 */
  async readVmOn(): Promise<boolean> {
    try {
      return (await this.readVmFileRaw()).on !== false;
    } catch {
      return true;
    }
  }

  async writeVmOn(on: boolean): Promise<void> {
    await serializeVmFile(this.vmFile, async () => {
      const existing = await this.readVmFileRaw();
      const next: Record<string, unknown> = { ...existing, on };
      await this.writeVmFileRaw(next);
    });
  }

  /** 读取虚拟机空闲策略；只有文件不存在或单个字段非法时才使用默认值。 */
  async readVmPolicy(): Promise<VmPolicy> {
    return normalizeVmPolicy(await this.readVmFileRaw());
  }

  /** 写入虚拟机空闲策略；保留文件里已有的 on 和未知字段，让旧版本与扩展字段均不受影响。 */
  async writeVmPolicy(policy: VmPolicy): Promise<void> {
    if (!isValidIdleMinutes(policy.idleMinutes)) {
      throw fault('INVALID_ARGUMENT', `空闲关闭时间需为 ${VM_IDLE_MINUTES_MIN} 到 ${VM_IDLE_MINUTES_MAX} 之间的整数分钟`);
    }
    if (typeof policy.resident !== 'boolean') {
      throw fault('INVALID_ARGUMENT', '常驻开关必须为布尔值');
    }
    await serializeVmFile(this.vmFile, async () => {
      const existing = await this.readVmFileRaw();
      const next: Record<string, unknown> = {
        ...existing,
        idleMinutes: policy.idleMinutes,
        resident: policy.resident,
      };
      await this.writeVmFileRaw(next);
    });
  }

  private held = false;

  /** 放置层常驻期间独占拓扑；只有同一个 store 的写入才能复用此锁。 */
  async hold() {
    const lock = await acquireLock(this.file + '.lock', 'topology');
    this.held = true;
    return async () => {
      this.held = false;
      await lock.release();
    };
  }

  private join(data: Configuration): Configuration {
    if (typeof this.library !== 'function') return data;
    const { nodes, subscriptions, deleted } = this.library();
    return { version: data.version, namespaces: data.namespaces, bindings: data.bindings, nodes, subscriptions, ...(deleted && { deleted }) };
  }

  async read(): Promise<Configuration> {
    try {
      const info = await stat(this.file).catch(e => {
        if (e.code !== 'ENOENT') throw e;
      });
      if (!info) return this.join({ version: 0, namespaces: [], nodes: [], subscriptions: [], bindings: [] });
      if (info.size > maxBytes) throw new Error();
      const data = JSON.parse(await readFile(this.file, 'utf8'));
      if (data.globalLines === true) {
        check(typeof this.library === 'function' && !('nodes' in data) && !('subscriptions' in data));
        check(this.library().version > 0, '全局线路库丢失');
        const joined = this.join(data);
        validate(joined);
        return joined;
      }
      validate(data);
      if (this.library === 'global') check(data.version > 0 && !data.namespaces.length && !data.bindings.length);
      return data;
    } catch {
      // 不能把读取失败当作空拓扑，否则所有绑定都会丢失。
      throw fault('EGRESS_BLOCKED', '虚拟机与网络配置无法读取，已阻止启动');
    }
  }

  /** 先占写锁、复核版本、准备好完整文件，再让调用方排空使用者。 */
  async write(next: Configuration, around: (commit: () => Promise<void>) => Promise<void> = commit => commit()) {
    validate(next);
    const data = JSON.stringify(typeof this.library === 'function'
      ? { version: next.version, globalLines: true, namespaces: next.namespaces, bindings: next.bindings } : next);
    check(Buffer.byteLength(data) <= maxBytes, '拓扑配置过大');
    await mkdir(this.home, { recursive: true, mode: 0o700 });
    const lock = this.file + '.lock';
    const handle = this.held ? undefined : await acquireLock(lock, 'topology').catch(e => {
      if (e instanceof LockUnavailable) throw fault('CONFLICT', '拓扑正在修改，请稍后刷新');
      throw e;
    });
    let tmp: string | undefined;
    try {
      // 持锁后只清理强杀遗留的数据临时文件（<basename>.<标准 UUID>.tmp），
      // 不删除锁或守卫的临时文件，也不碰无关文件。
      const base = path.basename(this.file);
      for (const name of await readdir(this.home)) {
        if (name.startsWith(base) && ownTmpSuffix.test(name.slice(base.length))) {
          await rm(path.join(this.home, name), { force: true }).catch(() => {});
        }
      }
      if (next.version !== (await this.read()).version + 1) throw fault('CONFLICT', '拓扑版本已过期');
      const file = this.file + '.' + randomUUID() + '.tmp';
      tmp = file;
      await writeFile(file, data, { flag: 'wx', mode: 0o600, flush: true });
      await around(() => rename(file, this.file));
    } finally {
      if (tmp) await rm(tmp, { force: true }).catch(() => {});
      await handle?.release();
    }
  }
}
