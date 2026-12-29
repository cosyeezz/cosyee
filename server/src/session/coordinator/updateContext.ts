import { randomUUID } from 'node:crypto';
import { isMainEngineId, MAIN_ENGINES, type MainEngineId } from '@cosyee/shared';
import type { SameSessionDelegateBrief } from '../../delegate/jobs.js';
import type { Store } from '../../engine/runtime/store.js';
import { BindingSegments } from '../bindingSegments.js';
import { checkSegmentAnchor } from '../segmentAnchors.js';
import { carryQueue } from '../switchDelivery.js';
import { checkRebuildTarget, type SwitchTargetPorts } from '../switchTarget.js';
import { EngineSwitchJournal, type SwitchIntent } from './engineSwitchJournal.js';

export interface ContextUpdateRequest {
  readonly type: 'update-context';
  readonly sessionId: string;
  readonly strategy: 'rebuild' | 'native-compact';
  readonly target?: {
    readonly engine?: MainEngineId;
    readonly accountId?: string;
    readonly model?: string;
    readonly effort?: string;
  };
  readonly reason: 'manual' | 'threshold' | 'quota-switch' | 'account-switch';
}

export interface ContextUpdateOutcome {
  readonly sessionId: string;
  readonly strategyUsed: 'rebuild' | 'native-compact';
  readonly segmentIndex: number;
  readonly epoch: number;
  readonly delegatesRechecked: {
    readonly runningIds: readonly string[];
    readonly unreadResultIds: readonly string[];
  };
}

interface UpdatePorts {
  targets: SwitchTargetPorts;
  /** 授权侧提供的不透明版本，不能用账号记录 generation 或路由编号替代。 */
  authorizationVersion?(engine: MainEngineId, accountId: string): string | undefined;
  configured?(intent: SwitchIntent): void;
  compact(id: string): Promise<void>;
  /** 仅本次工具边界实际暂停的轮可随段事务结算。 */
  safePoint(id: string): Promise<void | { pausedTurnId: string }>;
  /** 试开和释放均可让出执行权，提交时须同步复核排空归属。 */
  checkDrain?(): void;
  probe(target: SwitchIntent['target']): Promise<NonNullable<SwitchIntent['proof']>>;
  release(id: string, recheck: () => void): Promise<void>;
  brief(id: string): SameSessionDelegateBrief;
}

export class ContextUpdates {
  readonly segments: BindingSegments;
  readonly journal: EngineSwitchJournal;
  private readonly durable: <T>(work: () => T) => T;

  constructor(private readonly store: Store) {
    const attached = store.attach((db, durable) => ({ segments: new BindingSegments(db), journal: new EngineSwitchJournal(db), durable }));
    this.segments = attached.segments;
    this.journal = attached.journal;
    this.durable = attached.durable;
    store.receipts.onSettlement = (id, messageId, action, replacement) => {
      const segment = this.segments.active(id);
      if (!segment?.seq) return;
      const intent = this.journal.find(id, segment.requestId);
      const token = intent?.injection;
      if (!intent || !token || !('messageId' in token) || token.messageId !== messageId) return;
      const receipt = { messageId, epoch: store.bindingEpoch(id), seq: segment.seq };
      let latest = intent;
      if (action === 'resend' || action === 'discard') {
        if (this.journal.injectDelivery(intent, { ...receipt, kind: 'unknown' }, Date.now())) {
          latest = this.journal.find(id, segment.requestId)!;
        }
      }
      this.journal.injectDelivery(latest, action === 'resend'
        ? { ...receipt, kind: action, newMessageId: replacement! } : { ...receipt, kind: action }, Date.now());
    };
    store.segmentHooks = {
      reserve: (id, { messageId, source, meta }) => {
        const segment = this.segments.active(id);
        if (!segment?.seq) return false;
        const intent = this.journal.find(id, segment.requestId);
        const token = intent?.injection;
        if (!intent || !token || token.state === 'consumed' || token.state === 'unknown' ||
            store.receipts.stateOf(id, messageId)?.state !== 'reserved') return false;
        const epoch = store.bindingEpoch(id);
        if (token.state === 'reserved') return token.messageId === messageId && token.epoch === epoch;
        // 队列迁移会换掉消息的投递代次，但不能给旧系统头授予新段的首轮资格。
        if (source === 'system' && (meta?.retryHead !== true || meta.retryHeadEpoch !== epoch)) return false;
        return store.transaction(() => this.journal.injectDelivery(intent,
          { kind: 'reserve', messageId, epoch, seq: segment.seq }, Date.now()));
      },
      active: id => this.segments.active(id),
      fresh: id => this.fresh(id),
      omittedPiEffort: row => {
        if (row.kind !== 'chat' || row.ephemeral || row.account.type !== 'pi' || row.effort !== 'default') return false;
        // 正式补号后 fresh 已失效；恢复仍按活动段的提交请求判断，不能只看配置占位。
        const segment = this.segments.active(row.sessionId);
        if (!segment?.seq || segment.engine !== 'pi' || segment.accountId !== row.account.accountId ||
            segment.native !== (row.native?.id ?? null)) return false;
        const intent = this.journal.find(row.sessionId, segment.requestId);
        return !!intent && (intent.phase === 'committed' || intent.phase === 'configuring' || intent.phase === 'done') &&
          intent.injection?.seq === segment.seq && intent.createdAt === row.createdAt && intent.target.engine === 'pi' &&
          intent.target.accountId === segment.accountId && intent.target.model === row.model && intent.target.effort === 'default';
      },
      native: (id, native) => {
        const current = this.segments.active(id);
        if (!current?.seq || current.native !== null) throw new Error('活动段已变化');
        this.segments.bindNative(id, current.seq, native);
        const intent = this.journal.find(id, current.requestId);
        if (intent?.phase === 'configuring') this.journal.advance(intent, 'success', Date.now());
      },
      started: (id, turn) => {
        const current = this.segments.active(id);
        if (current?.seq && !current.firstTurn) this.segments.firstTurn(id, current.seq, turn.turnId);
      },
    };
  }

  fresh(id: string) {
    const current = this.segments.active(id);
    return !!current?.seq && current.native === null;
  }

  configured(id: string, requestId: string) {
    this.durable(() => {
      const intent = this.journal.find(id, requestId);
      if (!intent || intent.phase === 'done') return;
      const current = this.segments.active(id);
      if (current?.requestId !== requestId) throw new Error('活动段已变化');
      const next = intent.phase === 'committed' ? this.journal.advance(intent, 'success', Date.now()) : intent;
      if (current.native) this.journal.advance(next, 'success', Date.now());
    });
  }

  recover() {
    // 提交前没有改正式绑定；提交后只允许继续配置，不能重做换代或回滚旧段。
    return this.journal.unfinished().map(intent => this.journal.advance(intent, 'restart', Date.now()))
      .filter(intent => intent.phase !== 'interrupted');
  }

  checkAnchor(id: string, action: 'fork' | 'rewind', messageId?: string) {
    const current = this.segments.active(id);
    if (!current) return;
    const turn = messageId && this.store.turnOfMessage(id, messageId);
    const target = !messageId ? undefined : !turn ? null : {
      seq: current.firstTurn && !this.store.turnAtOrAfter(id, turn.turnId, current.firstTurn) ? -1 : current.seq,
      messageId, turnId: turn.turnId,
    };
    const decision = checkSegmentAnchor(current, action, target);
    if (!decision.ok) throw new Error(`当前会话段不支持该操作：${decision.reason}`);
    return current;
  }

  private lastTurn(id: string) { return this.store.lastTurn(id)?.turnId ?? 'initial'; }

  private commitSegmentRebuild(ready: SwitchIntent, pausedTurnId: string | undefined, check: () => void) {
    const { sessionId: id, from, target } = ready;
    return this.durable(() => {
      check();
      const row = this.store.get(id);
      if (!row || row.createdAt !== ready.createdAt || row.account.type !== from.engine || row.account.accountId !== from.accountId ||
          row.native?.id !== from.native || row.model !== from.model || (row.effort ?? 'default') !== from.effort ||
          this.store.receipts.hasPending(id) || this.store.inflightTurnId(id) !== pausedTurnId) {
        throw new Error('来源会话已变化或仍有未决投递');
      }
      const epoch = this.store.bindingEpoch(id);
      const pending = this.store.pending(id);
      const queue = pending.map(item => {
        if (item.state === 'started') throw new Error('请等待投递结束');
        return { ...item, state: item.state ?? (item.heldReason ? 'held' as const : 'pending' as const), epoch, accountId: from.accountId };
      });
      if (pausedTurnId !== undefined && !this.store.finishInflight(id, pausedTurnId)) throw new Error('暂停回合已变化');
      const result = this.journal.commit(ready, { epoch, lastTurnId: this.lastTurn(id), deliveries: queue.map(item => item.state) }, Date.now());
      if (!result?.plan.open || !this.segments.apply(result.plan)) throw new Error('段提交冲突');
      // S1 不变，纪要路径仍由 S1 确定。段号是逻辑代次，信箱另用随机令牌防止 ABA。
      const seq = result.plan.open.seq;
      const saved = this.store.save({ ...row, account: { ...row.account, type: target.engine, accountId: target.accountId },
        native: undefined, paths: undefined, lastContext: undefined, model: target.model, effort: target.effort, revision: row.revision + 1 });
      if (!saved) throw new Error('无法提交新绑定');
      const token = this.store.rotateBinding(id);
      const carried = carryQueue(queue, epoch, token, target);
      for (const [i, next] of carried.entries()) {
        if (!this.store.updatePending(id, pending[i]!, next)) throw new Error('排队消息已变化');
      }
      return seq;
    });
  }

  async run(request: ContextUpdateRequest, ports: UpdatePorts): Promise<ContextUpdateOutcome> {
    const { sessionId: id, strategy, target } = request;
    let seq = this.segments.active(id)?.seq ?? 0;
    if (strategy === 'native-compact') {
      if (target) throw new Error('原生压缩不能更换绑定');
      await ports.compact(id);
    } else {
      const row = this.store.get(id);
      if (!row?.native || row.kind !== 'chat' || !isMainEngineId(row.account.type)) throw new Error('来源会话不可用');
      const engine = target?.engine ?? row.account.type;
      const source = { engine: row.account.type, place: ports.targets.routeOf(row.account).place, using: [] };
      const query = { source, engine, account: { family: MAIN_ENGINES[engine].family, id: target?.accountId ?? row.account.accountId },
        model: target?.model ?? row.model, effort: target?.effort };
      const preview = checkRebuildTarget(query, ports.targets);
      if (!preview.ok) throw new Error(preview.reason);
      const selected = preview.target;
      const authorizationVersion = ports.authorizationVersion?.(engine, selected.account.id);
      let intent = this.journal.begin({ sessionId: id, requestId: randomUUID(), nativeMode: 'new',
        from: { engine: source.engine, accountId: row.account.accountId, place: source.place, native: row.native.id,
          model: row.model, effort: row.effort ?? 'default' },
        target: { engine, accountId: selected.account.id, place: selected.route.place, native: null, model: selected.model, effort: selected.effort },
        epoch: this.store.bindingEpoch(id), seq: this.segments.active(id)?.seq ?? null, createdAt: row.createdAt, authorizationVersion }, Date.now());
      const recheck = () => {
        ports.checkDrain?.();
        const current = this.store.get(id);
        if (!current || current.revision !== row.revision || current.kind !== row.kind || current.createdAt !== row.createdAt ||
            current.account.machine !== row.account.machine || current.account.type !== row.account.type ||
            current.account.accountId !== row.account.accountId || current.native?.kind !== row.native?.kind ||
            current.native?.id !== row.native?.id || current.model !== row.model || current.effort !== row.effort ||
            this.store.bindingEpoch(id) !== intent.epoch) throw new Error('来源会话已变化');
        const checked = checkRebuildTarget(query, ports.targets, selected);
        if (!checked.ok) throw new Error(checked.reason);
        if (ports.targets.routeOf(row.account).place !== source.place) throw new Error('来源位置已变化');
        if (ports.authorizationVersion?.(engine, selected.account.id) !== authorizationVersion) throw new Error('目标授权版本已变化');
      };
      let proof: SwitchIntent['proof'];
      try {
        const pause = await ports.safePoint(id);
        intent = this.journal.advance(intent, 'success', Date.now());
        const lastTurnId = this.lastTurn(id);
        intent = this.journal.advance(intent, 'success', Date.now(), { lastTurnId });
        proof = await ports.probe({ ...intent.target });
        intent = this.journal.advance(intent, 'success', Date.now(), { proof });
        // 缺失委派证据不能当作无在办任务；提交前失败仍可沿用来源。
        ports.brief(id);
        recheck();
        await ports.release(id, recheck);
        intent = this.journal.advance(intent, 'success', Date.now());
        seq = this.commitSegmentRebuild(intent, pause?.pausedTurnId, recheck);
      } catch (error) {
        this.journal.advance(intent, 'failure', Date.now(), { proof });
        throw error;
      }
      ports.configured?.(this.journal.find(id, intent.requestId)!);
    }
    const brief = ports.brief(id);
    return { sessionId: id, strategyUsed: strategy, segmentIndex: seq, epoch: seq, delegatesRechecked: {
      runningIds: brief.groups.filter(group => group.tasks.some(task => task.status === 'running')).map(group => group.conversationId),
      unreadResultIds: brief.unreadResults.map(result => result.resultId),
    } };
  }
}
