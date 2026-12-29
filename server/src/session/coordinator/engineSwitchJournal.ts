import type { DatabaseSync } from 'node:sqlite';
import type { SessionConfig } from '@cosyee/shared';
import type { StartReadback } from '../../engine/contract.js';
import { planBindingChange, type SegmentBinding } from '../bindingSegments.js';
import { deliveryGate, nextInjection, type DeliveryState, type Injection, type InjectionEvent } from '../switchDelivery.js';

const before = ['waiting', 'writing', 'probing', 'stopping', 'ready'] as const;
const after = ['committed', 'configuring'] as const;
const active = [...before, ...after];
const finished = ['done', 'failed', 'cancelled', 'interrupted'] as const;
type Phase = typeof active[number] | typeof finished[number];
type Event = 'success' | 'failure' | 'cancel' | 'restart';
type Choice = SegmentBinding & Omit<SessionConfig, 'engine'>;
interface Request {
  sessionId: string;
  requestId: string;
  nativeMode: 'new';
  from: Choice;
  target: Choice;
  epoch: string;
  seq: number | null;
  createdAt: number;
  organizingAccountId?: string;
  authorizationVersion?: string;
}
interface Evidence {
  descriptionId?: string;
  lastTurnId?: string;
  proof?: Omit<SegmentBinding, 'accountId'> & { native: string; actual: StartReadback; accountId?: string;
    identity?: { source: 'unknown' } | { source: 'engine'; accountId: string; authorizationVersion: string } };
}
export interface SwitchIntent extends Request, Evidence {
  from: Choice & { native: string };
  phase: Phase;
  version: number;
  error?: string;
  injection?: Injection;
}

export function nextPhase(phase: Phase, event: Event): Phase {
  const index = active.findIndex(p => p === phase);
  if (index < 0) return phase;
  if (event === 'success') return active[index + 1] ?? 'done';
  if (index >= before.length) return phase;
  if (event === 'restart') return 'interrupted';
  return event === 'cancel' ? 'cancelled' : 'failed';
}

export function reusableDescription(intent: SwitchIntent, sessionId: string, seq: number | null, lastTurnId: string) {
  if (intent.sessionId === sessionId && intent.seq === seq && intent.lastTurnId === lastTurnId &&
      (intent.phase === 'failed' || intent.phase === 'cancelled' || intent.phase === 'interrupted')) return intent.descriptionId;
}

function choice({ engine, accountId, place, native, model, effort, ultracode, permissionMode }: Choice): Choice {
  return { engine, accountId, place, native, model, effort, ultracode, permissionMode };
}

function decode(row: Record<string, unknown>): SwitchIntent {
  const data = JSON.parse(String(row.data));
  if (!Number.isSafeInteger(data?.version) || ![...active, ...finished].some(p => p === row.step)) {
    throw new Error('切换意图损坏');
  }
  return { ...data, sessionId: String(row.s), requestId: String(row.id), phase: row.step };
}

function verifiedTrial(db: DatabaseSync, intent: SwitchIntent, proof: Evidence['proof']) {
  const { target } = intent;
  if (!proof?.native?.trim() || proof.native === target.native || proof.native === intent.from.native ||
      proof.engine !== target.engine || proof.place !== target.place) {
    throw new Error('试开结果与目标不符');
  }
  const { engine, place, native, actual, identity } = proof;
  if (db.prepare('SELECT 1 FROM binding_segments WHERE s=? AND native=? AND ended_at IS NOT NULL').get(intent.sessionId, native)) {
    throw new Error('试开编号与封存段冲突');
  }
  if (actual?.source !== 'rpc' || !actual.model || actual.model !== target.model) throw new Error('试开未证实目标模型');
  if (target.effort && target.effort !== 'default' && actual.effort !== target.effort) throw new Error('试开未证实目标强度');
  if (target.ultracode) throw new Error('试开未证实超强模式');
  // 默认档位是请求策略，不是回读值。仅持久化允许的字段，不存驱动原始响应。
  const effort = typeof actual.effort === 'string' && actual.effort !== 'default' ? actual.effort : null;
  if (identity?.source !== 'engine' || !intent.authorizationVersion?.trim() || identity.accountId !== target.accountId ||
      identity.authorizationVersion !== intent.authorizationVersion || (proof.accountId !== undefined && proof.accountId !== identity.accountId)) {
    throw new Error('试开未证实账号或授权版本');
  }
  return { engine, place, native, identity: { source: identity.source, accountId: identity.accountId,
    authorizationVersion: identity.authorizationVersion }, actual: { source: actual.source, model: actual.model, effort } };
}

const ongoing = `kind='switch-engine' AND step IN ('${active.join("','")}')`;
const completed = `kind='switch-engine' AND step='done'`;

export class EngineSwitchJournal {
  constructor(private readonly db: DatabaseSync) {
    // 复用引擎库 operations，终态保留请求编号；说明等待用户输入时不再占用切换槽。
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS engine_switch_active ON operations(s) WHERE ${ongoing};
      CREATE INDEX IF NOT EXISTS engine_switch_done ON operations(s,json_extract(data,'$.injection.seq')) WHERE ${completed};`);
  }

  begin(request: Request, at: number): SwitchIntent {
    if (!request.from.native?.trim()) throw new Error('当前引擎还没打开完成');
    const { sessionId, requestId, epoch, seq, createdAt, organizingAccountId } = request;
    const data = { epoch, seq, createdAt, organizingAccountId, nativeMode: request.nativeMode, authorizationVersion: request.authorizationVersion,
      from: choice(request.from), target: choice(request.target), version: 0 };
    this.db.prepare(`INSERT INTO operations(s,kind,id,step,data,at) VALUES (?,'switch-engine',?,'waiting',?,?)
      ON CONFLICT DO NOTHING`).run(sessionId, requestId, JSON.stringify(data), at);
    const row = this.db.prepare(`SELECT * FROM operations WHERE s=? AND kind='switch-engine' AND id=?`).get(sessionId, requestId);
    if (!row) throw new Error('会话正在切换引擎');
    return decode(row);
  }

  find(sessionId: string, requestId: string) {
    const row = this.db.prepare(`SELECT * FROM operations WHERE s=? AND kind='switch-engine' AND id=?`).get(sessionId, requestId);
    return row && decode(row);
  }

  unfinished(): SwitchIntent[] {
    return this.db.prepare(`SELECT * FROM operations WHERE ${ongoing}`).all().map(decode);
  }

  private update(intent: SwitchIntent, phase: Phase, at: number, patch: Evidence & { error?: string | null; injection?: Injection }) {
    const row = this.db.prepare(`UPDATE operations SET step=?, at=?, data=json_patch(data,?)
      WHERE s=? AND kind='switch-engine' AND id=? AND step=? AND json_extract(data,'$.version')=? RETURNING *`)
      .get(phase, at, JSON.stringify({ ...patch, version: intent.version + 1 }), intent.sessionId, intent.requestId,
        intent.phase, intent.version);
    if (!row) throw new Error('切换意图已变化');
    return decode(row);
  }

  advance(intent: SwitchIntent, event: Event, at: number, evidence: Evidence = {}): SwitchIntent {
    const phase = nextPhase(intent.phase, event);
    if (finished.some(p => p === intent.phase)) return intent;
    if (intent.phase === 'ready' && event === 'success') throw new Error('必须在绑定事务中提交');
    if (event === 'failure') return this.update(intent, phase, at, {
      // 失败的试开号也不能再补入正式段；只留编号，不把未经核验的字段保存为凭据。
      ...(intent.phase === 'probing' && evidence.proof?.native?.trim() ? { proof: { native: evidence.proof.native,
        engine: evidence.proof.engine, place: evidence.proof.place, actual: { source: 'unknown' as const } } } : {}),
      error: phase === 'failed' ? '切换未提交，保留原引擎。' : '已切换引擎，等待完成绑定和配置同步。',
    });
    if (phase === intent.phase) return intent;
    if (phase === 'probing') {
      const { descriptionId, lastTurnId } = evidence;
      if (!lastTurnId) throw new Error('缺少来源回合');
      return this.update(intent, phase, at, { descriptionId: descriptionId?.trim() || undefined, lastTurnId });
    }
    if (phase === 'stopping') {
      return this.update(intent, phase, at, { proof: verifiedTrial(this.db, intent, evidence.proof) });
    }
    if (phase === 'done') {
      // 正式打开可能晚于提交。用同一条语句核对活动段并收敛编号，重启后不必重开已补号的会话。
      const row = this.db.prepare(`UPDATE operations SET step='done', at=?,
        data=json_set(json_remove(operations.data,'$.error'),'$.target.native',b.native,'$.version',?)
        FROM binding_segments AS b
        WHERE operations.s=? AND kind='switch-engine' AND id=? AND step='configuring'
          AND json_extract(operations.data,'$.version')=? AND b.s=operations.s AND b.ended_at IS NULL
          AND b.seq=json_extract(operations.data,'$.injection.seq') AND b.native IS NOT NULL
          AND b.native<>json_extract(operations.data,'$.proof.native')
          AND b.native=coalesce(json_extract(operations.data,'$.target.native'),b.native) RETURNING *`)
        .get(at, intent.version + 1, intent.sessionId, intent.requestId, intent.version);
      if (!row) throw new Error('正式会话尚未打开或切换意图已变化');
      return decode(row);
    }
    return this.update(intent, phase, at, { error: phase === 'interrupted' ? '切换已中断，保留原引擎。' : null });
  }

  // 只写提交点和说明引用。调用方必须同事务应用计划、换代、改正式绑定与队列，任一步失败整体回滚。
  commit(expected: SwitchIntent, current: { epoch: string; lastTurnId: string; deliveries: readonly DeliveryState[] }, at: number) {
    if (!this.db.isTransaction) throw new Error('切换必须在提交事务内');
    const row = this.db.prepare(`SELECT * FROM operations WHERE s=? AND kind='switch-engine' AND id=?`)
      .get(expected.sessionId, expected.requestId);
    if (!row) throw new Error('切换意图不存在');
    const intent = decode(row);
    if (intent.phase === 'done' || after.some(p => p === intent.phase)) return null;
    if (intent.phase !== 'ready' || expected.version !== intent.version || !intent.proof) {
      throw new Error('切换未就绪或意图已变化');
    }
    // 提交只信事务内重读的记录，旧版请求回显没有实际回读凭据。
    verifiedTrial(this.db, intent, intent.proof);
    if (intent.authorizationVersion !== expected.authorizationVersion) throw new Error('目标授权版本已变化');
    if (current.epoch !== intent.epoch || current.lastTurnId !== intent.lastTurnId) throw new Error('来源会话已变化');
    const gate = deliveryGate(current.deliveries);
    if (gate === 'reject') throw new Error('请先处理结果不明的投递');
    if (gate === 'wait') throw new Error('请等待投递结束');
    const plan = planBindingChange({ ...intent, at });
    if (!plan.open) throw new Error('同原生会话无需整理切段');
    const committed = this.update(intent, 'committed', at, {
      // 没有模型说明时保留同号恢复令牌，消费端按源段与末轮读取确定性锚点。
      injection: { descriptionId: intent.descriptionId ?? `segment:${plan.close}:${intent.lastTurnId}`,
        seq: plan.open.seq, state: 'pending' },
    });
    return { intent: committed, plan };
  }

  // 只在信箱预留队首、处置回执或开轮确认的事务中调用。仅新获预留者拿到说明引用。
  // Claude 首次成功写入后才回报正式编号；此时仅允许真实信箱占用携带说明，不提前完成配置。
  injectDelivery(intent: SwitchIntent, event: InjectionEvent, at: number) {
    if (!this.db.isTransaction) throw new Error('说明消费必须在投递事务内');
    if (!intent.injection || (intent.phase !== 'done' && intent.phase !== 'configuring')) return false;
    const injection = nextInjection(intent.injection, event);
    if (injection === intent.injection) return false;
    this.update(intent, intent.phase, at, { injection });
    return true;
  }

  inject(current: { sessionId: string; seq: number; epoch: string }, event: InjectionEvent, at: number): string | undefined {
    if (!this.db.isTransaction) throw new Error('说明消费必须在投递事务内');
    const { sessionId, seq, epoch } = current;
    if (seq !== event.seq || epoch !== event.epoch) return;
    const row = this.db.prepare(`SELECT * FROM operations WHERE ${completed} AND s=? AND json_extract(data,'$.injection.seq')=?`)
      .get(sessionId, event.seq);
    if (!row) return;
    const intent = decode(row);
    if (!intent.injection) return;
    const injection = nextInjection(intent.injection, event);
    if (injection === intent.injection) return;
    this.update(intent, 'done', at, { injection });
    if (injection.state === 'reserved') return injection.descriptionId;
  }
}
