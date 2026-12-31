import { randomUUID } from 'node:crypto';
import type { AccountKind, AccountRef, Route } from '@cosyee/shared';
import type { VmLoginExecution } from './types.js';
import { fault } from '../engine/contract.js';

export type NetworkRouteCheckResult =
  | { ok: true }
  | { ok: false; reason: string; code?: 'node-down' | 'unset' | 'config-broken' };
export type VmBoundRoute = Extract<Route, { place: 'vm'; via: 'direct' | 'node' }>;
export type RawNetworkBinding =
  | { status: 'none' }
  | { status: 'bound'; route: VmBoundRoute }
  | { status: 'unreadable'; reason: string };
export interface BindingWrite {
  expected: RawNetworkBinding;
  permit?: CommitPermit;
  rollback?: boolean;
}

export function selectedVmId(route: Route): string {
  if (route.place !== 'vm' || !route.vmId || route.vmId.trim() !== route.vmId)
    throw fault('CONFLICT', '请先指定虚拟机');
  if (route.via !== 'direct' && (route.via !== 'node' || !route.nodeId?.trim()))
    throw fault('CONFLICT', '请明确选择直连或指定线路');
  return route.vmId;
}

export interface LoginTarget extends AccountRef {
  execution: VmLoginExecution | null;
  dir?: string;
  guest?: { kind: AccountKind; txId: string; closed?: Promise<void> };
  generation: number;
  flowId: string;
  attempt: number;
  signal: AbortSignal;
  route: Route;
}
export type ActiveLogin = Readonly<LoginTarget & { namespaceId: string; lifetime: AbortSignal }>;
export type CommitPermit = { readonly ref: AccountRef };
const key = (r: AccountRef) => JSON.stringify([r.machine, r.type, r.accountId]);

/** 登录协议和写库是两段独立的权限：等待查重时两者都没有。 */
export class LoginTargets {
  private readonly active = new Map<string, ActiveLogin>();
  private readonly permits = new WeakSet<CommitPermit>();

  constructor(private readonly change: (target: ActiveLogin, opening: boolean) => void) {}

  register(input: LoginTarget): () => void {
    const id = key(input);
    if (this.active.has(id) || input.signal.aborted || !Number.isSafeInteger(input.generation) || input.generation < 1)
      throw fault('CONFLICT', '登录目标不可用');
    const lifetime = new AbortController();
    const target = Object.freeze({ ...input, route: Object.freeze({ ...input.route }), lifetime: lifetime.signal,
      namespaceId: input.route.place === 'vm' ? `login:${randomUUID()}` : '' });
    this.active.set(id, target);
    try { if (target.namespaceId) this.change(target, true); }
    catch (err) { this.active.delete(id); throw err; }
    const release = () => {
      if (this.active.get(id) !== target) return;
      this.active.delete(id);
      input.signal.removeEventListener('abort', release);
      lifetime.abort();
      if (target.namespaceId) this.change(target, false);
    };
    input.signal.addEventListener('abort', release, { once: true });
    if (input.signal.aborted) release();
    return release;
  }

  lookup(ref: AccountRef) { return this.active.get(key(ref)); }

  async committing<T>(ref: AccountRef, work: (permit: CommitPermit) => Promise<T>): Promise<T> {
    const permit = Object.freeze({ ref: Object.freeze({ ...ref }) });
    this.permits.add(permit);
    try { return await work(permit); } finally { this.permits.delete(permit); }
  }

  permitsCommit(ref: AccountRef, permit?: CommitPermit) {
    return !!permit && this.permits.has(permit) && key(permit.ref) === key(ref);
  }
}
