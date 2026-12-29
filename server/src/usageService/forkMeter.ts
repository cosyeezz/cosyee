import type { ContextForkPort, ContextForkSource as Source, ContextForkUsage } from '../engine/runtime/contextFork.js';
import type { LedgerRequest, UnknownAmount } from '../ledger/sink.js';

// 仅供 usageService 内部装配。不是结算口，不提供 registry.meter 终证。
type Binding = Readonly<Pick<LedgerRequest, 'backend' | 'account' | 'accountKind' | 'effort' | 'fast' | 'usGeo'> & {
  source: Source; modelRequestId: string; revision: number; layer: 'main' | 'internal';
}>;
type Claim = Readonly<{ binding: Binding; key: string; request: Readonly<LedgerRequest> }>;
export interface ForkMeterIO {
  /** 同连接同步根事务，提交后才返回，异常全回滚；不接受只保进程崩溃的 NORMAL。 */
  durable<T>(run: () => T): T;
  /** 持久原登记 + 可信发送侧实际请求凭据；逐字段核验该次上报，含完整 final 及顺序证明。
   * 无法证明真实请求、分拆计量或完整终值时不得签认。不能从回调自建凭据。 */
  verify(requestId: string, usage: Readonly<ContextForkUsage>): Binding | undefined;
  /** 必须复用 event.safeId，原文仍用于凭据、冲突比对和 intake.add。 */
  safeId(raw: string): string;
  /** 普通与分叉所有写者共享 (backend,key) CAS，覆盖历史、别名及在途，不能过期。
   * 仅相同原始身份、实际号及绑定可修正；核对可信版本，拒绝冲突、旧版及终值倒退。
   * duplicate 只认同版同内容且已持久受理。与 add 同事务，禁止另存一套计费结果。 */
  claimShared(value: Claim): 'write' | 'duplicate' | 'conflict' | 'unknown';
  /** 唯一入口 intake.add；同步失败抛错，不是 sink.record。 */
  add(kind: 'request', request: LedgerRequest): void;
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('分叉计量未确认');
}
function id(s: string) {
  return typeof s === 'string' && !!s.trim() && !s.includes('\0') && Buffer.from(s).toString() === s;
}
function same(a: Source, b: Source) {
  return a.sessionId === b.sessionId && a.turnId === b.turnId && a.segmentId === b.segmentId
    && a.generation === b.generation && a.contextRef === b.contextRef
    && a.requestId === b.requestId && a.attemptId === b.attemptId;
}

function snapshot(value: ContextForkUsage): ContextForkUsage {
  const { requestId, at, model, input, output, cacheRead, cacheWrite, cacheWrite1h, reasoning, estimated, final, amounts } = value;
  check(id(requestId) && requestId.length <= 1024 && Number.isSafeInteger(at) && at > 0
    && (model === undefined || (id(model) && !model.startsWith('<')))
    && [estimated, final].every(v => v === undefined || typeof v === 'boolean') && !(estimated && final));
  const counts = [input, output, cacheRead, cacheWrite, reasoning];
  check([...counts, cacheWrite1h].every(n => n == null || (Number.isSafeInteger(n) && n >= 0))
    && (cacheWrite1h ?? 0) <= (cacheWrite ?? 0));
  check(amounts === undefined || (Array.isArray(amounts) && amounts.length <= 2));
  const units = new Set<string>();
  const copy = amounts?.map(({ unit, value, estimated: approx }) => {
    check((unit === 'credit' || unit === 'usd') && !units.has(unit) && (approx === undefined || approx === false)
      && Number.isFinite(value) && value >= 0 && (unit !== 'usd' || value < 1e8));
    units.add(unit);
    return Object.freeze({ unit, value, estimated: approx });
  });
  if (copy) Object.freeze(copy);
  check(counts.some(n => n != null) || units.size > 0);
  return Object.freeze({ requestId, at, model, input, output, cacheRead, cacheWrite, cacheWrite1h, reasoning,
    estimated, final, amounts: copy });
}

function project(b: Binding, u: ContextForkUsage): LedgerRequest {
  const unknown: UnknownAmount[] = [];
  const count = (name: UnknownAmount, n?: number | null) => {
    if (n == null) unknown.push(name);
    return n ?? 0;
  };
  const create1h = u.cacheWrite1h ?? 0;
  return Object.freeze({ backend: b.backend, id: u.requestId, at: u.at, session: b.source.sessionId,
    account: b.account, accountKind: b.accountKind, layer: b.layer, agent: null, toolUseId: null,
    effort: b.effort, fast: b.fast, usGeo: b.usGeo,
    model: (b.backend === 'pi' ? u.model?.replace(/^[^/]+\//, '') : u.model) ?? null,
    input: count('input', u.input), output: count('output', u.output), read: count('read', u.cacheRead),
    create5m: count('write', u.cacheWrite) - create1h, create1h, reasoning: count('reasoning', u.reasoning),
    credits: u.amounts?.find(a => a.unit === 'credit')?.value, usd: u.amounts?.find(a => a.unit === 'usd')?.value,
    estimated: u.estimated === true, final: u.final === true, unknown: Object.freeze(unknown) });
}

export function createForkMeter(io?: Partial<ForkMeterIO>): Pick<ContextForkPort, 'onUsage'> | 'restricted' {
  if (typeof io?.durable !== 'function' || typeof io.verify !== 'function' || typeof io.safeId !== 'function'
    || typeof io.claimShared !== 'function' || typeof io.add !== 'function') return 'restricted';
  const durable = io.durable.bind(io), verify = io.verify.bind(io), safeId = io.safeId.bind(io);
  const claim = io.claimShared.bind(io), add = io.add.bind(io);
  return {
    onUsage(raw, value) {
      const { sessionId, turnId, segmentId, generation, contextRef, requestId, attemptId } = raw;
      check([sessionId, turnId, segmentId, contextRef, requestId, attemptId].every(id)
        && requestId !== attemptId && Number.isSafeInteger(generation) && generation >= 0);
      const source = Object.freeze({ sessionId, turnId, segmentId, generation, contextRef, requestId, attemptId });
      const u = snapshot(value);
      check(u.requestId !== requestId && u.requestId !== attemptId);
      const receipt = Symbol();
      check(durable(() => {
        const b = verify(requestId, u);
        check(b && Number.isSafeInteger(b.revision) && b.revision >= 0 && same(source, b.source) && b.modelRequestId === u.requestId && id(b.backend) && id(b.account)
          && ['subscription', 'api', 'kiro'].includes(b.accountKind) && (b.layer === 'main' || b.layer === 'internal')
          && typeof b.fast === 'boolean' && typeof b.usGeo === 'boolean' && (b.effort === null || id(b.effort)));
        const binding = Object.freeze({ ...b, source });
        const key = safeId(u.requestId);
        check(id(key));
        const request = project(binding, u);
        const result = claim({ binding, key, request });
        if (result === 'write') check(add('request', request) === undefined);
        else check(result === 'duplicate');
        return receipt;
      }) === receipt);
    },
  };
}
