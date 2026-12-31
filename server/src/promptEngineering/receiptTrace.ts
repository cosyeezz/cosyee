// 每个宿主 Session 独占。只观察，不参与信箱判重、重发或模板选择。
type Position = 'prompt' | 'steer';
type Evidence = 'driver.call' | 'prompt.resolve' | 'turn.start' | 'steer.consumed' | 'rejected' | 'unconfirmed' | 'history';
export type PolicyAssembly = Readonly<{ delivery: number; ultra: number; strategy: 'included' | 'standard' | 'unavailable' }>;
// Local request identity only: never serialize metadata into driver resources or associate by session ID.
const assemblies = new WeakMap<object, PolicyAssembly>();
export function recordPolicyAssembly(request: object, meta: PolicyAssembly) {
  assemblies.set(request, Object.freeze({ delivery: meta.delivery, ultra: meta.ultra, strategy: meta.strategy }));
}
export function policyAssembly(request: object) { return assemblies.get(request); }

export interface ReceiptTrace {
  readonly assembly?: PolicyAssembly;
  readonly position: Position;
  readonly status: 'attempted' | 'accepted' | 'failed' | 'unknown';
  readonly evidence: Evidence;
  readonly driverGeneration: number | null;
  readonly attempt: number | null;
  readonly system: 'unknown';
}

export function historyReceipt(position: Position): ReceiptTrace {
  return { position, status: 'accepted', evidence: 'history', driverGeneration: null, attempt: null, system: 'unknown' };
}

// 同批共用一个句柄；迟到回执只更新原尝试，不按消息号覆盖新尝试。
export class ReceiptAttempt {
  private evidence: Exclude<Evidence, 'history'> = 'driver.call';
  constructor(private readonly position: Position, private readonly driverGeneration: number, private readonly attempt: number, private readonly assembly?: PolicyAssembly) {}

  observe(evidence: Exclude<Evidence, 'history' | 'driver.call'>) {
    if (this.evidence === 'turn.start' || this.evidence === 'steer.consumed' || this.evidence === 'prompt.resolve') return;
    if (this.evidence === 'rejected' && evidence === 'unconfirmed') return;
    this.evidence = evidence;
  }

  snapshot(): ReceiptTrace {
    const { position, driverGeneration, attempt, evidence } = this;
    const status = evidence === 'driver.call' ? 'attempted' : evidence === 'rejected' ? 'failed'
      : evidence === 'unconfirmed' ? 'unknown' : 'accepted';
    return { position, driverGeneration, attempt, evidence, status, system: 'unknown', ...(this.assembly ? { assembly: this.assembly } : {}) };
  }
}

export class ReceiptTraces {
  private sequence = 0;
  private readonly latest = new Map<string, ReceiptAttempt>();

  begin(position: Position, generation: number, ids: readonly string[], assembly?: PolicyAssembly) {
    const attempt = new ReceiptAttempt(position, generation, ++this.sequence, assembly);
    for (const id of ids) {
      if (!validTraceId(id)) continue;
      this.latest.delete(id);
      this.latest.set(id, attempt);
      if (this.latest.size > 256) this.latest.delete(this.latest.keys().next().value!);
    }
    return attempt;
  }

  read(id: string) { return this.latest.get(id)?.snapshot(); }
}

export function validTraceId(id: string) {
  return typeof id === 'string' && id.length > 0 && id.length <= 256;
}
