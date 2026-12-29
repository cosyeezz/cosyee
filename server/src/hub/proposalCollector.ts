import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ArtifactCollector, Measurement } from './artifactRegistry.js';
import { HubError } from './contract.js';
import type { RunCollector, RunGrant } from './runCollector.js';

/** 宿主从受保护的设计快照锁定，不能由提审命令或模型声明生成。contract 是待提审版本。 */
export interface ProposalTarget {
  readonly grant: RunGrant;
  readonly ref: string;
  readonly digest: string;
  readonly wiring: readonly string[];
}
export interface ProposalObservation {
  readonly actual: RunGrant;
  readonly ref: string;
  readonly bytes: Uint8Array;
}
export interface ProposalPort {
  target(taskId: number, workspaceId: string): ProposalTarget | undefined;
  /** 按宿主句柄原子领取一次只读观测，不解析请求路径，不按当前授权补填实际归属。 */
  consume(handle: symbol): Promise<ProposalObservation | undefined>;
}

type Design = Extract<Measurement, { kind: 'proposal' }>;
function text(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 4096 && !!value.trim() && !value.includes('\0');
}

// 复审只改变实测语义；设计仍须核对原决定和全部授权字段，不用新授权重签旧记录。
function sameGrant(expected: RunGrant, actual: RunGrant) {
  const run = actual?.semantics?.run;
  return typeof run === 'string' && /^[0-9a-f]{64}$/.test(run)
    && isDeepStrictEqual(expected, { ...actual, semantics: { ...actual.semantics, run: expected.semantics.run } });
}
function sameTarget(expected: ProposalTarget, actual: ProposalTarget | undefined) {
  return actual && sameGrant(expected.grant, actual.grant) && expected.ref === actual.ref
    && expected.digest === actual.digest && isDeepStrictEqual(expected.wiring, actual.wiring);
}

/** 与实测共用一个授权源和登记库；两类票据均为采集器内部新建的唯一 symbol。 */
export class ProposalCollector implements ArtifactCollector {
  private readonly pending = new Map<symbol, { target: ProposalTarget; record: Design }>();

  constructor(private readonly runs: RunCollector, private readonly port: ProposalPort) {}

  current(taskId: number, workspaceId: string) {
    return this.runs.current(taskId, workspaceId);
  }

  private target(taskId: number, workspaceId: string): ProposalTarget | undefined {
    const grant = this.current(taskId, workspaceId);
    if (!grant || grant.contract <= 0) return;
    const pinned = this.port.target(taskId, workspaceId);
    if (!pinned || !sameGrant(grant, pinned.grant)) return;
    const { ref, digest, wiring } = pinned;
    if (!text(ref) || typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)
      || !Array.isArray(wiring) || !wiring.length || wiring.length > 128 || !Array.from(wiring).every(text)) return;
    return { grant: { ...grant, semantics: { ...grant.semantics } }, ref, digest, wiring: [...wiring] };
  }

  async collect(taskId: number, workspaceId: string, handle: symbol): Promise<symbol> {
    const target = this.target(taskId, workspaceId);
    if (!target || typeof handle !== 'symbol') throw new HubError(403, '缺少设计采集授权或宿主凭据');
    const { grant, ref, wiring } = target;
    const { instanceId: _instance, ...binding } = grant;
    const facts = { ...binding, kind: 'proposal', ref, wiring } as const;
    if (Buffer.byteLength(JSON.stringify(facts)) > 32 * 1024) throw new HubError(400, '设计登记信息过大');
    const observation = await this.port.consume(handle);
    if (!observation || !sameGrant(grant, observation.actual) || observation.ref !== ref
      || !sameTarget(target, this.target(taskId, workspaceId))) throw new HubError(403, '设计归属、授权或目标已变化');
    if (!(observation.bytes instanceof Uint8Array) || !observation.bytes.length || observation.bytes.length > 256 * 1024) {
      throw new HubError(400, '设计工件大小无效');
    }
    const bytes = Buffer.from(observation.bytes);
    if (!bytes.toString('utf8').replaceAll('\0', '').trim()) throw new HubError(400, '设计工件为空白');
    if (createHash('sha256').update(bytes).digest('hex') !== target.digest) throw new HubError(409, '设计工件内容已变化');
    if (this.pending.size >= 16) this.pending.delete(this.pending.keys().next().value!);
    const ticket = Symbol();
    this.pending.set(ticket, { target, record: { ...facts, bytes } });
    return ticket;
  }

  take(ticket: symbol): Measurement | undefined {
    const pending = this.pending.get(ticket);
    if (!pending) return this.runs.take(ticket);
    this.pending.delete(ticket);
    const { target, record } = pending;
    if (sameTarget(target, this.target(record.taskId, record.workspaceId))) return record;
  }
}
