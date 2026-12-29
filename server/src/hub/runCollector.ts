import { isDeepStrictEqual } from 'node:util';
import type { ArtifactCollector, ArtifactGrant, Measurement } from './artifactRegistry.js';
import { HubError } from './contract.js';

/** 实例变化也须换持久 grantId，登记库只按 ArtifactGrant 识别授权。 */
export interface RunGrant extends ArtifactGrant { instanceId: string }
export interface RunObservation {
  actual: RunGrant;
  ref: string;
  criterion: string;
  wiring: string;
  method: string;
  entryObserved: boolean;
  assertions: readonly boolean[];
  exitCode: number | null;
  bytes: Uint8Array;
  covers: readonly string[];
  missed: readonly string[];
  reason?: string;
}

/** 仅宿主提供。consume 原子领取一次已完成的观测（含实际归属），不得按当前授权补填或重新执行。 */
export interface RunPort {
  current(taskId: number, workspaceId: string): RunGrant | undefined;
  consume(run: symbol): Promise<RunObservation | undefined>;
}

type Run = Extract<Measurement, { kind: 'run' }>;
function text(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 4096 && !!value.trim() && !value.includes('\0');
}
function list(items: readonly string[]) {
  return Array.isArray(items) && items.length <= 128 && Array.from(items).every(text);
}
function valid(grant: RunGrant) {
  return [grant.taskId, grant.requirement, grant.version].every(n => Number.isSafeInteger(n) && n > 0)
    && Number.isSafeInteger(grant.contract) && grant.contract >= 0
    && [grant.workspaceId, grant.architectSessionId, grant.sourceId, grant.instanceId, grant.grantId,
      grant.commit, grant.base, grant.environment].every(text)
    && [grant.semantics?.proposal, grant.semantics?.run].every(s => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s));
}
function measure(grant: RunGrant, o: RunObservation): Run {
  const { ref, criterion, wiring, method, entryObserved, assertions, exitCode, covers, missed, reason } = o;
  if (![ref, criterion, wiring, method].every(text) || typeof entryObserved !== 'boolean'
    || !Array.isArray(assertions) || assertions.length > 4096 || Array.from(assertions).some(a => typeof a !== 'boolean')
    || (exitCode !== null && !Number.isSafeInteger(exitCode)) || !list(covers) || !list(missed)
    || !(o.bytes instanceof Uint8Array) || !o.bytes.length || o.bytes.length > 256 * 1024) {
    throw new HubError(400, '执行观测不完整');
  }
  const bytes = Buffer.from(o.bytes);
  const log = bytes.toString('utf8');
  if (!log.replaceAll('\0', '').trim()) throw new HubError(400, '缺少执行日志');
  const failed = (exitCode !== null && exitCode !== 0) || assertions.includes(false);
  const complete = entryObserved && exitCode === 0 && assertions.length > 0 && !missed.length
    && (grant.contract === 0 || covers.length > 0);
  const result: Run['result'] = failed ? 'fail' : complete ? 'pass' : 'untested';
  if (result !== 'pass' && (!text(reason) || !log.includes(reason))) throw new HubError(400, '日志缺少失败或未测原因');
  const { instanceId: _instance, ...target } = grant;
  const facts = { ...target, kind: 'run', ref, criterion, wiring, method, entryObserved, covers: [...covers], result } as const;
  if (Buffer.byteLength(JSON.stringify(facts)) > 32 * 1024) throw new HubError(400, '执行登记信息过大');
  return { ...facts, bytes };
}

/** 仅保留最近 16 张未读票据，签发后宿主应立即交 LocalArtifactRegistry.register。 */
export class RunCollector implements ArtifactCollector {
  private readonly pending = new Map<symbol, { grant: RunGrant; record: Run }>();

  constructor(private readonly port: RunPort) {}

  current(taskId: number, workspaceId: string): RunGrant | undefined {
    if (!Number.isSafeInteger(taskId) || taskId <= 0 || !text(workspaceId)) return;
    const grant = this.port.current(taskId, workspaceId);
    if (!grant || grant.taskId !== taskId || grant.workspaceId !== workspaceId || !valid(grant)) return;
    const { architectSessionId, sourceId, instanceId, grantId, requirement, contract, version, commit, base, environment } = grant;
    // 不跨 consume 的异步边界保留宿主可变引用；两项语义均随原授权进入登记记录。
    const { proposal, run } = grant.semantics;
    return { taskId, workspaceId, architectSessionId, sourceId, instanceId, grantId, requirement, contract, version,
      commit, base, environment, semantics: { proposal, run } };
  }

  async collect(taskId: number, workspaceId: string, run: symbol): Promise<symbol> {
    const grant = this.current(taskId, workspaceId);
    if (!grant || typeof run !== 'symbol') throw new HubError(403, '缺少执行授权或宿主凭据');
    const observation = await this.port.consume(run);
    if (!observation || !isDeepStrictEqual(grant, observation.actual)
      || !isDeepStrictEqual(grant, this.current(taskId, workspaceId))) throw new HubError(403, '执行归属或授权已变化');
    const record = measure(grant, observation);
    if (this.pending.size >= 16) this.pending.delete(this.pending.keys().next().value!);
    const ticket = Symbol();
    this.pending.set(ticket, { grant, record });
    return ticket;
  }

  take(ticket: symbol): Run | undefined {
    const pending = this.pending.get(ticket);
    if (!pending) return;
    this.pending.delete(ticket);
    const { grant, record } = pending;
    if (isDeepStrictEqual(grant, this.current(grant.taskId, grant.workspaceId))) return record;
  }
}
