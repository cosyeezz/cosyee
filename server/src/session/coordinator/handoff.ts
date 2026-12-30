import { defaultMainEffort, handoffPrefKey, isUnfinishedDelegate, type HandoffChoice, type HandoffPref, type HandoffProgress, type DelegateNotification, type StopInfo, type SessionConfig, type Decision } from '@cosyee/shared';
import type { DelegateJobs } from '../../delegate/jobs.js';
import type { ArchiveProof } from '../../delegate/store.js';
import type { V2MainEngine } from '../../engine/host/mainEngine.js';
import type { EngineId } from '../../engine/types.js';
import type { TurnEndInfo } from '../../claude/runnerTypes.js';
import { randomUUID } from 'node:crypto';
import { saveHandoffNote } from './handoffNote.js';
import { legacyHandoffRecovery, type HandoffRecord } from './handoffStore.js';
import { isSafeId } from '../../engine/shared/pathIds.js';
import type { SessionStore } from '../store.js';
import { HttpError } from '../../workspaces.js';
import type { StopStore } from '../../stops.js';
import { ACCOUNT_UNAVAILABLE, type SwitchAccountResult, type SwitchPorts, type SwitchAccount } from './switchAccount.js';

export function handoffBlocked(dual: HandoffPorts['dual'], id: string) {
  const { mailbox, handoffs } = dual.local;
  if (mailbox.blocksOrdinary(id)) return true;
  // 新交接尚未分配目标 UUID；重试则可能直接复用已持久化的目标。
  const target = handoffs.pendingTarget(id);
  return !!target && mailbox.blocksOrdinary(target);
}

export const HANDOFF_BLOCKED = '受管或隔离会话不能普通交接';

export interface HandoffOptions {
  record?: boolean;
  background?: boolean;
}

interface LegacyIntent {
  cwd: string;
  /** 整理指令的消息编号 */
  writer?: string;
  msgId?: string;
  toId?: string;
  notifications?: DelegateNotification[];
}
export type HandoffMail = 'pending' | 'done' | { error: string } | undefined;

export interface ActiveHandoff {
  delegatesTransferred?: boolean;
  transferFailed?: boolean;
  stop?: StopInfo | null;
  info: HandoffProgress;
  jobs: DelegateJobs;
  cwd: string;
  pausing?: V2MainEngine;
  pending?: HandoffChoice;
  wake?: () => void;
  writer?: V2MainEngine;
  writerMessageId?: string;
  writerEnded?: boolean;
  finishing?: Promise<void>;
  /** 重启后接着等送达，整理回合已不在 */
  recovered?: boolean;
  failureCleared?: boolean;
  historical?: boolean;
  record?: HandoffRecord;
  msgId?: string;
  toId?: string;
  notifications?: DelegateNotification[];
}

export function activeDelegates(list: ReturnType<DelegateJobs['list']>): number {
  return list.filter(j => isUnfinishedDelegate(j.state)).length;
}

export interface HandoffPorts extends Pick<SwitchPorts, 'coordinator' | 'dual' | 'cwdOf' | 'runners' | 'sessions' | 'sessionAccount' | 'applyModelToSession' | 'shuttingDown' | 'emit' | 'changed'> {
  sessionStore: SwitchPorts['sessionStore'] & Pick<SessionStore, 'binding' | 'setOrigin'>;
  inherit(from: string, to: string, cwd: string): void;
  title(id: string, cwd: string, text: string): void;
  created(id: string, cwd: string): void;
  stops?: Pick<StopStore, 'get' | 'replaceIfCurrent'>;
  shutdownEpoch: number;
  accounts: boolean;
  compactFlows: ReadonlySet<string>;
  dots: {
    markHandoffUnread(id: string, key: string): boolean;
    hasHandoffNotice?(id: string, key: string): boolean;
  };
  publish(id: string, active: ActiveHandoff, info: HandoffProgress): void;
  remove(id: string, active: ActiveHandoff): void;
  buildDirectHandoff?(id: string): Promise<string>;
  transferDelegates?(sourceId: string, targetId: string): void;
  clearColdPrompts?(id: string): void;
  handoffPrefOf?(account: string): HandoffPref | null;
  onHandoffStarted?(account: string, pref: HandoffPref): void;
  trackSessionWork(id: string): () => void;
  engineIdOf(id: string, cwd?: string): EngineId;
  checkRunnerAccount(id: string, runner: V2MainEngine): void;
  requireSessionBinding(id: string): void;
  jobsFor(id: string): DelegateJobs;
  flushPending(id: string, opts: { allowSpawn: true }): Promise<unknown>;
  validateHandoffChoice(engine: EngineId, choice: HandoffChoice, id: string): SwitchAccountResult;
  needsModels(engine: EngineId, account: string): boolean;
  loadModels(account: string, engine: EngineId): Promise<unknown>;
  modelError(key: string): string | undefined;
  performAccountSwitch(id: string, account: string, options: Parameters<SwitchAccount['start']>[2]): Promise<SwitchAccountResult>;
  sessionDefaults(): SessionConfig | null | undefined;
  defaultFallbackConfig(id: string, account: string): SessionConfig;
  defaultConfigForAccount(id: string, account: string): SessionConfig;
  decisionsOf(id: string): Decision[];
  deliver(params: { toId: string; msgId: string; handoffFrom: string; handoff: HandoffChoice; text: string;
    createCwd: string; mode: 'next'; source: 'peer' }): Promise<'ok' | 'not_found' | 'bad_cwd'>;
  sendInternal(id: string, cwd: string, text: string, config: SessionConfig, opts: { source: 'system'; handoff: ActiveHandoff }): Promise<unknown>;
}

function noticeKey(record: HandoffRecord) {
  return `${record.id}:${record.reminder ?? 0}`;
}

export class Handoff {
  constructor(private readonly p: HandoffPorts) {}
  readonly active = new Map<string, ActiveHandoff>();
  readonly lost = new Map<string, string>();
  format?: (id: string, text: string, toId: string, msgId: string) => string;
  mail?: (msgId: string) => HandoffMail;

  updateHandoff(id: string, active: ActiveHandoff, info: HandoffProgress): void {
    if (this.active.get(id) !== active) return;
    this.p.publish(id, active, info);
  }

  /** 按请求身份释放。旧的换号回调或投递不能结束用户重试的另一轮交接。 */
  endHandoff(id: string, active: ActiveHandoff, info?: HandoffProgress): void {
    if (this.active.get(id) !== active) return;
    // 信箱重放可能早于启动计划。确认落盘前保留 active，避免计划把即将结束的交接重新扣住。
    if (info?.state === 'done' && active.finishing) return;
    if (!this.p.shuttingDown && active.record?.state === 'writing') {
      try {
        this.p.dual.local.handoffs.advance(active.record, info?.state === 'cancelled' ? 'cancelled' : 'failed');
      } catch {
        // 失败标记也不能落盘时仍须放行来源；重启按未完成整理处理。
        info = { state: 'failed', error: '交接说明未能保存，请重新发起交接。' };
      }
    }
    this.p.remove(id, active);
    this.releaseHandoffPause(id, active);
    active.jobs.endWrapUp();
    if (!this.p.shuttingDown) {
      if (active.recovered && !active.record) this.p.dual.local.store.finishIntent(id, 'handoff');
      // 先撤运行器的整理占位，再由流程并集决定是否放行队首。
      this.p.runners.get(id)?.clearHeldForRestart('handoff');
    }
    if (!active.recovered || !this.p.dual.local.mailbox.blocksOrdinary(id)) this.p.coordinator.syncFlowHolds(id);
    active.wake?.();
    if (!info) return; // 会话已删除或服务正在关闭
    // 冷恢复只静默与订阅快照相同的失败；正式重试即使不再标未读也要发终态。
    const silent = active.recovered && info.state === 'failed' && active.info.state === 'failed' && active.info.error === info.error;
    if (!active.historical && info !== active.info && !silent) {
      this.p.emit(id, { t: 'handoff', sessionId: id, info });
    }
    active.info = info;
    if (this.p.shuttingDown || (active.recovered && this.p.dual.local.mailbox.blocksOrdinary(id)) || this.p.coordinator.isDraining(id) || this.p.coordinator.isHolding(id)) return;
    // 放行普通队列；失败交接引用的结果保留在来源，不能在失败回调内自动签收。
    this.p.coordinator.recovery.releaseRecovery(id);
    if (info.state === 'failed' && active.record?.notifications?.length) return;
    void this.p.flushPending(id, { allowSpawn: true });
  }

  beginWriting(id: string, active: ActiveHandoff, writer: string) {
    const record = this.p.dual.local.handoffs.writer(active.record!, writer);
    if (!record || record.s !== id) throw new Error('交接已取消');
    active.record = record;
  }

  private takeOver(id: string, active: ActiveHandoff) {
    active.jobs.beginWrapUp();
    this.active.set(id, active);
    try {
      this.p.changed(id, active.cwd);
      if (!this.p.dual.local.mailbox.blocksOrdinary(id)) this.p.coordinator.takeFlow(id, 'handoff');
      if (!active.historical) this.lost.delete(id);
    } catch (error) {
      this.active.delete(id);
      active.jobs.endWrapUp();
      throw error;
    }
  }

  private readonly notices = new Set<string>();

  private async saveNotice(record: HandoffRecord, key: string) {
    try {
      await this.p.sessionStore.idle();
      if (!this.p.shuttingDown && !this.p.coordinator.recovery.disposed) this.p.dual.local.handoffs.notified(record);
    } catch {
      console.warn('交接提醒标记未保存，下次启动重试');
    } finally { this.notices.delete(key); }
  }

  private notice(record: HandoffRecord, emit = true) {
    const id = record.s;
    if (record.dismissed) return;
    const previous = this.lost.get(id);
    this.lost.set(id, record.state === 'delivered' ? record.error! : '服务重启，交接已中断，请重新发起');
    if (emit && previous !== this.lost.get(id)) this.p.emit(id, { t: 'handoff', sessionId: id, info: this.progress(id) });
    if (record.notified) return;
    const key = noticeKey(record);
    if (this.notices.has(key)) return;
    this.p.dots.markHandoffUnread(id, key);
    this.notices.add(key);
    void this.saveNotice(record, key);
  }

  private interrupt(record: HandoffRecord, historical = false) {
    const { store, mailbox } = this.p.dual.local, id = record.s;
    if (mailbox.blocksOrdinary(id)) return;
    if (!historical) this.notice(record);
    // 整理前断电时仍有原回合，须让续跑先占系统头。
    const wake = !store.hasAnyInflight(id);
    this.p.coordinator.takeFlow(id, 'handoff', wake);
    if (wake) this.p.coordinator.recovery.releaseRecovery(id);
  }

  // 两个库不能共用事务。只在 done 提交后签收；断电后按原通知编号补签，不再登记或投递。
  private async transferDone(record: HandoffRecord, jobs: DelegateJobs, notices: DelegateNotification[], archive?: ArchiveProof) {
    const { store, handoffs } = this.p.dual.local;
    if (record.state !== 'done' || !record.targetS || jobs.controlled || store.hasManagedSession(record.targetS)) return;
    if (archive) jobs.ackNotification(notices, record.targetS, archive);
    else jobs.ackNotification(notices, record.targetS);
    if (record.transferPending) {
      await jobs.flushPersist(true);
      const refs = record.notifications ?? [];
      const check = jobs.checkHandoffArchives(refs);
      const proof = check && await check;
      if (!this.p.shuttingDown && !jobs.controlled && !store.hasManagedSession(record.s) && !store.hasManagedSession(record.targetS) &&
          !jobs.handoffPending() && jobs.handoffSaved(record.targetS, refs, proof)) handoffs.transferred(record);
    }
  }

  private async resumeTransfer(record: HandoffRecord, jobs: DelegateJobs) {
    const { handoffs, store } = this.p.dual.local;
    const refs = record.notifications ?? [], target = record.targetS;
    if (!target || !refs.length) return;
    const retry = jobs.handoffPending();
    if (retry) await jobs.flushPersist(true);
    if (this.p.shuttingDown || jobs.handoffPending()) return;
    const check = jobs.checkHandoffArchives(refs);
    const proof = check && await check;
    if ((check || retry) && (this.p.shuttingDown || this.active.has(record.s) || jobs.controlled || jobs.handoffPending() ||
        store.hasManagedSession(record.s) || store.hasManagedSession(target) || this.p.jobsFor(record.s) !== jobs ||
        !handoffs.pendingTransfers().some(r => r.id === record.id && r.s === record.s && r.targetS === target &&
          JSON.stringify(r.notifications) === JSON.stringify(refs)))) return;
    const pending = jobs.handoffRemaining(target, refs, proof);
    if (!pending) return;
    if (!pending.length) handoffs.transferred(record);
    else await this.transferDone(record, jobs, pending, proof);
  }

  recoverSaved() {
    const { handoffs, store, mailbox } = this.p.dual.local;
    const { recovery } = this.p.coordinator;
    for (const record of handoffs.pendingTransfers()) {
      if (!record.targetS || this.active.has(record.s) || store.hasManagedSession(record.s) || store.hasManagedSession(record.targetS)) continue;
      try {
        const jobs = this.p.jobsFor(record.s);
        if (jobs.controlled) continue;
        void this.resumeTransfer(record, jobs).catch(error => recovery.backgroundFailure(record.s, error));
      } catch (error) { recovery.isolate(record.s, error); }
    }
    const actions = handoffs.recover((id, writer) => {
      try { this.dropHandoffTurn(id, writer); }
      catch (error) { recovery.isolate(id, error); return false; }
    }, record => handoffs.accepted(record), this.active,
      record => !store.hasManagedSession(record.s) && (!record.targetS || !store.hasManagedSession(record.targetS)));
    for (const record of handoffs.interrupted()) {
      if (this.active.has(record.s) || this.lost.has(record.s) && record.notified) continue;
      try { this.interrupt(record); }
      catch (error) { recovery.isolate(record.s, error); }
    }
    for (const { action, record } of actions) {
      const id = record.s;
      try {
        const historical = !handoffs.latestResult(record);
        if (action === 'interrupt') {
          if (record.state !== 'interrupted') this.interrupt(record, historical);
          continue;
        }
        // 补登记只传递工作区标识，不在来源目录启动进程。
        const cwd = store.get(id)?.cwd ?? this.p.cwdOf.get(id) ?? mailbox.opening(record.targetS!)?.cwd ?? store.get(record.targetS!)?.cwd;
        if (!cwd) {
          const failed = record.error ? record : handoffs.confirmationFailed(record, '交接说明已送达，缺少工作区信息，恢复后会自动完成');
          if (failed) this.interrupt(failed, historical);
          continue;
        }
        // 后台补确认期间，新订阅也应看到已提醒的失败，包括蓝点已落盘但交接库还没记账的情况。
        const key = noticeKey(record);
        const info: HandoffProgress = !historical && !record.dismissed && record.error
          && (record.notified || this.notices.has(key) || this.p.dots.hasHandoffNotice?.(id, key))
          ? { state: 'failed', error: record.error } : { state: 'preparing' };
        const active: ActiveHandoff = { jobs: this.p.jobsFor(id), cwd, recovered: true, writerEnded: true, record, historical, info };
        const publish = info.state === 'failed' && this.lost.get(id) !== info.error;
        if (active.jobs.controlled) continue;
        this.takeOver(id, active);
        if (publish) this.p.emit(id, { t: 'handoff', sessionId: id, info });
        void this.deliverSaved(id, active);
      } catch (error) { recovery.isolate(id, error); }
    }
  }

  progress(id: string): HandoffProgress | null {
    const error = this.lost.get(id);
    const active = this.active.get(id);
    if (active?.failureCleared) return null;
    return (active?.historical ? undefined : active?.info) ?? (error ? { state: 'failed', error } : null);
  }

  forget(id: string) {
    const active = this.active.get(id);
    if (active) this.endHandoff(id, active);
    this.lost.delete(id);
  }

  clearLostHandoff(id: string, explicit = false) {
    this.clearFailure(id, true, explicit);
  }

  private clearFailure(id: string, dismiss: boolean, explicit = false) {
    const active = this.active.get(id);
    if (dismiss && active?.recovered && active.info.state === 'failed' && !active.failureCleared && active.record) {
      // 只消费本次补确认的旧错误；继续用新版本确认，不能让迟到的同一失败重新弹出。
      active.record = this.p.dual.local.handoffs.dismissConfirmation(active.record);
      active.failureCleared = true;
    } else {
      // 投递前失败只有实时事件，尚未进入 lost。普通消息不为此额外查库。
      if (!this.lost.has(id) && !(explicit && !active)) return;
      if (dismiss && active && !active.historical) return;
      // 同来源的历史交接可能正在补确认，消费中断提示不能改动它的版本。
      if (dismiss) this.p.dual.local.handoffs.dismiss(id, active?.record?.id);
    }
    if (this.lost.delete(id)) this.p.dual.local.store.finishIntent(id, 'handoff');
    this.p.emit(id, { t: 'handoff', sessionId: id, info: null });
  }

  /**
   * 重启后收尾。以信箱里有没有交接说明为准：没有就恢复成普通会话，提示重新发起；有就等它送达再确认，不再新建。
   * 信箱可能先于启动恢复开始投递，两处都会调用，重复调用无害。
   */
  recoverHandoff(id: string): void {
    const store = this.p.dual.local.store;
    const intent = store.intents<LegacyIntent>('handoff', id)[0];
    if (!intent || this.active.has(id) || this.lost.has(id)) return;
    const { step, data } = intent;
    if (step !== 'lost' && data.writer) this.dropHandoffTurn(id, data.writer);
    const mail = step === 'sending' && data.msgId ? this.mail?.(data.msgId) : undefined;
    const action = legacyHandoffRecovery(intent, () => mail);
    if (action !== 'interrupt') {
      this.p.cwdOf.set(id, data.cwd);
      const active: ActiveHandoff = {
        jobs: this.p.jobsFor(id), cwd: data.cwd,
        info: { state: 'preparing' }, recovered: true, writerEnded: true, writerMessageId: data.writer,
        msgId: data.msgId, toId: data.toId, notifications: data.notifications,
      };
      if (active.jobs.controlled) return;
      this.takeOver(id, active);
      if (action === 'confirm') this.handoffDelivery(id, data.msgId!, data.toId!);
      else if (mail && typeof mail === 'object') this.failHandoff(id, active, mail.error);
      return;
    }
    const saved = this.p.dual.local.handoffs;
    this.interrupt(saved.interruptLegacy(id, step === 'lost', () => store.finishIntent(id, 'handoff')));
  }

  /** 断电时没做完的整理回合直接丢掉：续跑可能再新建一个会话。 */
  dropHandoffTurn(id: string, writer: string) {
    const store = this.p.dual.local.store;
    store.transaction(() => {
      const pending = store.receipts.blocked(id).find(row => row.item.messageId === writer);
      if (pending && !this.p.dual.local.mailbox.settleAttempt(id, pending.attempt, 'discard', () => {})) {
        throw new Error('交接整理投递尚未结束');
      }
      store.finishIntent(id, 'send', writer);
      const turns = [...store.inflight()].filter(item => item.sessionId === id && store.turnInput(id, item.turnId).some(input => input.id === writer));
      for (const { turnId } of turns) store.finishInflight(id, turnId);
    });
  }

  failHandoff(id: string, active: ActiveHandoff, error: string): void {
    const info = { state: 'failed', error } as const;
    if (active.failureCleared && active.info.error === error) return this.endHandoff(id, active, info);
    if (active.record?.state === 'delivered' && this.active.get(id) === active) {
      if (!active.historical) this.lost.set(id, error);
      try {
        const failed = this.p.dual.local.handoffs.confirmationFailed(active.record, error);
        if (failed && !active.historical) this.notice(failed, false);
      } catch (cause) { this.p.coordinator.recovery.backgroundFailure(id, cause); }
    }
    this.endHandoff(id, active, info);
  }

  cancelHandoff(id: string): boolean {
    const active = this.active.get(id);
    if (active?.info.state !== 'wrapping') return false;
    this.endHandoff(id, active, { state: 'cancelled' });
    return true;
  }

  handoffTurnEnded(id: string, runner: V2MainEngine, info?: TurnEndInfo): void {
    const active = this.active.get(id);
    if (!active) return;
    active.wake?.();
    if (active.writer !== runner || active.writerEnded || !active.pending || !active.record) return;
    active.writerEnded = true;
    const store = this.p.dual.local.handoffs;
    let record: HandoffRecord | null;
    try {
      record = info ? saveHandoffNote(store, active.record, info, this.settings(id, active.pending), active.notifications ?? [])
        : store.failWriting(active.record, 'interrupted');
    } catch {
      return this.failHandoff(id, active, '交接说明未能保存，请重新发起交接。');
    }
    if (!record) return this.failHandoff(id, active, '交接已取消');
    active.record = record;
    if (record.error) return this.failHandoff(id, active, record.error);
    void this.deliverSaved(id, active);
  }

  private settings(id: string, target: HandoffChoice) {
    // 未指定强度时保留缺省，由目标引擎按模型能力选择。
    return { ...target, engine: target.engine ?? this.p.engineIdOf(id) };
  }

  /** 有记录的交接由 deliverSaved 核实受理后登记；普通发送不确认交接，也不重设标题。 */
  async created(kind: 'send' | 'handoff', from: string | undefined, to: string, msgId: string, cwd: string, text: string) {
    if (kind === 'handoff' && from && this.active.get(from)?.record?.messageId === msgId) return;
    await this.registerTarget(kind, from, to, cwd, kind === 'handoff' ? text : undefined);
    if (kind === 'handoff' && from) await this.handoffDelivery(from, msgId, to);
  }

  private async registerTarget(kind: 'send' | 'handoff', from: string | undefined, to: string, cwd: string, text: string | undefined, record?: HandoffRecord) {
    const { sessionStore } = this.p;
    const target = record?.target;
    if (target) {
      let config: SessionConfig | undefined;
      try {
        const { item } = this.p.dual.local.store.inputState(to, record.messageId!);
        config = item?.meta?.config as SessionConfig | undefined;
      } catch (error) {
        this.p.coordinator.recovery.isolate(to, error);
      }
      const binding = sessionStore.binding(to);
      if (binding.engine === target.engine && !binding.accountId) {
        sessionStore.bind(to, { ...binding, engine: target.engine, accountId: target.account });
      }
      if (binding.engine === target.engine && !sessionStore.configOf(to) && (!binding.accountId || binding.accountId === target.account)) {
        // 首条原件带有校验后实际选用的强度（包括动态模型缺省值）。
        sessionStore.setConfig(to, config ?? { engine: target.engine, model: target.model, effort: target.effort ?? defaultMainEffort(target.engine) });
      }
    }
    try { if (text) this.p.title(to, cwd, text); }
    catch (error) {
      if (record) throw error;
      console.warn('[title] handoff capture failed', to);
    }
    if (from && isSafeId(from) && from !== to) {
      sessionStore.setOrigin(kind, to, from);
      this.p.inherit(from, to, cwd);
    }
    try { this.p.created(to, cwd); }
    catch (error) { if (record) throw error; }
    if (record) await sessionStore.idle();
  }

  private readonly delivering = new Map<string, ActiveHandoff>();

  /** 信箱受理事务提交后、唤醒目标前同步调用。普通队列变化只查一次内存表。 */
  targetAccepted(to: string): void {
    const active = this.delivering.get(to);
    if (active && !active.transferFailed) this.transferAccepted(active, to);
  }

  private transferAccepted(active: ActiveHandoff, to: string): void {
    const record = active.record;
    if (active.transferFailed) throw new Error('委派归属转移失败');
    if (!record?.direct || active.delegatesTransferred || !this.p.transferDelegates || active.historical ||
        this.active.get(record.s) !== active || this.p.shuttingDown || active.jobs.controlled ||
        this.p.dual.local.mailbox.blocksOrdinary(record.s) || this.p.dual.local.mailbox.blocksOrdinary(to) ||
        !this.p.dual.local.handoffs.accepted(record)) return;
    active.delegatesTransferred = true;
    try { this.p.transferDelegates(record.s, to); }
    catch (error) {
      // 信箱隔离队列通知异常，单纯抛错不能阻止首轮启动。先暂扣原件，再让本次交接失败。
      active.transferFailed = true;
      this.p.dual.local.mailbox.applyHoldSync(to, 'handoff');
      throw error;
    }
    const mailbox = this.p.dual.local.mailbox;
    if (mailbox.holdReasons(to).includes('handoff')) mailbox.releaseSync(to, 'handoff');
  }

  private async deliverSaved(id: string, active: ActiveHandoff): Promise<SwitchAccountResult> {
    const { handoffs } = this.p.dual.local;
    if (active.jobs.controlled) {
      this.endHandoff(id, active);
      return { ok: false, code: 409, error: '管家委派不允许交接' };
    }
    let record = active.record!;
    const { targetS: toId, messageId: msgId } = record;
    const { mailbox } = this.p.dual.local;
    // 隔离目标禁止新投递；已有同号受理凭据时仍须登记来源并按损坏路径收尾。受管目标不例外放行。
    const registerOnly = active.recovered && mailbox.isIsolated(id) && handoffs.accepted(record);
    if ((mailbox.blocksOrdinary(id) && !registerOnly) || this.p.dual.local.store.hasManagedSession(id) ||
        (toId && this.p.dual.local.store.hasManagedSession(toId))) {
      this.failHandoff(id, active, HANDOFF_BLOCKED);
      return { ok: false, code: 409, error: HANDOFF_BLOCKED };
    }
    try {
      if (!toId || !msgId) throw new Error('交接记录缺少编号');
      active.msgId = msgId;
      active.toId = toId;
      active.pending = undefined;
      if (!handoffs.accepted(record)) {
        if (registerOnly || mailbox.isIsolated(toId)) {
          this.failHandoff(id, active, HANDOFF_BLOCKED);
          return { ok: false, code: 409, error: HANDOFF_BLOCKED };
        }
        if (record.state !== 'prepared') {
          const error = '交接已中断，请重新发起';
          this.failHandoff(id, active, error);
          return { ok: false, code: 409, error };
        }
        if (record.lastTurnId !== (handoffs.lastTurn(id) ?? '')) {
          handoffs.advance(record, 'interrupted');
          throw new Error('原会话已有新回合');
        }
        const next = handoffs.advance(record, 'delivering');
        if (!next) throw new Error('交接已取消');
        active.record = record = next;
        const text = this.format?.(id, record.description!, toId, msgId) ?? record.description!;
        this.delivering.set(toId, active);
        try {
          await this.p.deliver({ toId, msgId, handoffFrom: id, handoff: record.target!, text,
            createCwd: active.cwd, mode: 'next', source: 'peer' });
        } finally { this.delivering.delete(toId); }
        if (!handoffs.accepted(record)) throw new Error('交接说明未送达');
      }
      if (record.state !== 'delivered') {
        const sent = handoffs.advance(record, 'delivered');
        if (!sent) throw new Error('交接已取消');
        active.record = record = sent;
      }
      this.transferAccepted(active, toId);
      await this.registerTarget('handoff', id, toId, active.cwd, record.description, record);
      if (this.p.shuttingDown || this.active.get(id) !== active) throw new Error('交接已取消');
      await this.confirm(id, active, toId);
      if (active.info.state === 'failed') return { ok: false, code: 409, error: active.info.error ?? '交接确认未能保存，请重启后重试' };
      return { ok: true };
    } catch {
      if (this.p.shuttingDown || this.active.get(id) !== active) return { ok: false, code: 409, error: '交接已取消' };
      // 受理之后的异常不撤销投递；查不清时也保留原编号，下次先核对信箱。
      let error = '交接确认未能保存，请重启后重试';
      try {
        if ((record.state === 'prepared' || record.state === 'delivering') && toId && msgId && !handoffs.accepted(record)) {
          error = record.error ?? '交接说明投递失败，请重试。';
          handoffs.advance(record, 'failed');
        }
      } catch { /* 保留上次落盘阶段 */ }
      this.failHandoff(id, active, error);
      return { ok: false, code: 409, error };
    }
  }

  handoffDelivery(id: string, msgId: string, newSessionId: string, error?: string): Promise<void> | void {
    this.recoverHandoff(id);
    const active = this.active.get(id);
    if (!active?.recovered || active.record || active.msgId !== msgId) return;
    if (active.finishing || active.info.state === 'done') return active.finishing;
    if (error) return this.failHandoff(id, active, error);
    active.msgId = msgId;
    active.toId = newSessionId;
    // 旧信件未完成确认时保留原意图，重启仍可按同一信箱编号收尾。
    return this.confirm(id, active, newSessionId);
  }

  private confirm(id: string, active: ActiveHandoff, newSessionId: string) {
    const { handoffs, store, mailbox } = this.p.dual.local, record = active.record;
    if (store.hasManagedSession(newSessionId)) return this.failHandoff(id, active, HANDOFF_BLOCKED);
    // 委派通知另库存储，落盘期间信箱和失败提示的消费版本都可能变化。
    const transfer = !active.jobs.controlled && (!record || handoffs.accepted(record));
    let savingLegacy = transfer && !!active.recovered && !record;
    // 直接交接随运行时整体转移通知；旧记录仍须按原编号逐项签收。
    active.finishing = (transfer && !record?.direct ? active.jobs.flushPersist(true) : Promise.resolve()).then(async () => {
      savingLegacy = false;
      if (this.p.shuttingDown || this.active.get(id) !== active) return;
      const record = active.record;
      if (record) {
        const refs = record.notifications ?? [];
        const check = transfer && refs.length ? active.jobs.checkHandoffArchives(refs) : undefined;
        const proof = check && await check;
        if (check && (this.p.shuttingDown || this.active.get(id) !== active)) return;
        if (check && active.record !== record) throw new Error('交接记录已变更');
        const remaining = transfer && refs.length ? active.jobs.deliveredNotices(newSessionId, refs, proof) : [];
        if (!remaining) throw new Error('来源委派通知尚未落盘');
        let closedColdTurn = false;
        const saved = handoffs.advance(record, 'done', () => {
          if (active.jobs.controlled || store.hasManagedSession(id) || store.hasManagedSession(newSessionId)) throw new Error(HANDOFF_BLOCKED);
          if (!handoffs.accepted(record)) return 'missing';
          if (!transfer) throw new Error('交接受理状态已变更');
          try {
            const { item } = store.inputState(newSessionId, record.messageId!);
            handoffs.checkOriginal(newSessionId, item, true);
          } catch (error) {
            this.p.coordinator.recovery.isolate(newSessionId, error);
            return 'damaged';
          }
          // 登记或通知落盘期间也可能隔离。即使原件完好，仍保留交接说明。
          return mailbox.isIsolated(newSessionId) ? 'damaged' : 'accepted';
        }, () => {
          // 重启后的旧卡片原先由整理开轮撤销。仅在同一笔确认提交时撤销对应的冷轮，不代答、不碰新轮。
          if (!record.direct || active.historical || this.p.runners.has(id) || !record.lastTurnId ||
              store.inflightTurnId(id) !== record.lastTurnId || handoffs.lastTurn(id) !== record.lastTurnId) return;
          const row = store.get(id);
          if (!row?.requests?.length) return;
          if (!store.save({ ...row, requests: [] }, row, 'requests') || !store.finishInflight(id, record.lastTurnId)) {
            throw new Error('交接来源待答状态已变更');
          }
          closedColdTurn = true;
        });
        if (!saved) throw new Error('交接已取消');
        if (closedColdTurn) this.p.clearColdPrompts?.(id);
        if (saved.state !== 'done') {
          active.record = saved;
          active.finishing = undefined;
          if (!active.historical) this.notice(saved, false);
          return this.failHandoff(id, active, '交接已中断，请重新发起');
        }
        active.record = saved;
        if (!saved.direct) await this.transferDone(saved, active.jobs, remaining, proof);
      } else if (transfer) {
        if (active.jobs.controlled || store.hasManagedSession(newSessionId)) throw new Error(HANDOFF_BLOCKED);
        savingLegacy = !!active.recovered;
        const notices = active.notifications ?? [];
        // v8 可能已签收同批中的现代通知，只补签剩余项，最后仍按整批复核。
        const current = () => {
          if (this.p.shuttingDown || this.active.get(id) !== active || active.jobs.controlled ||
              store.hasManagedSession(id) || store.hasManagedSession(newSessionId)) return false;
          if (!savingLegacy) return true;
          const intent = store.intents<LegacyIntent>('handoff', id)[0];
          return intent?.step === 'sending' && intent.data.msgId === active.msgId && intent.data.toId === newSessionId &&
            JSON.stringify(intent.data.notifications) === JSON.stringify(notices);
        };
        const check = notices.length ? active.jobs.checkHandoffArchives(notices) : undefined;
        const proof = check && await check;
        if (check && !current()) throw new Error('交接记录已变更');
        const remaining = (savingLegacy || check) && notices.length ? active.jobs.handoffRemaining(newSessionId, notices, proof) : notices;
        if (!remaining) throw new Error('来源委派通知尚未落盘');
        if (remaining.length) {
          if (proof) active.jobs.ackNotification(remaining, newSessionId, proof);
          else active.jobs.ackNotification(remaining, newSessionId);
          await active.jobs.flushPersist(true);
          if (savingLegacy || check) {
            const verify = active.jobs.checkHandoffArchives(notices);
            const verified = verify && await verify;
            if (((check || verify) && !current()) || !active.jobs.handoffSaved(newSessionId, notices, verified)) {
              throw new Error('委派授权尚未落盘');
            }
          }
        }
        savingLegacy = false;
      }
      active.finishing = undefined;
      this.endHandoff(id, active, { state: 'done', newSessionId });
    }).catch(() => {
      if (this.active.get(id) !== active) return;
      active.finishing = undefined;
      const error = '交接确认未能保存，请重启后重试';
      // 旧信件已经送达。保留意图与收尾占位，避免放行来源补投；同一回执可再次确认。
      if (savingLegacy) return this.updateHandoff(id, active, { state: 'failed', error });
      this.failHandoff(id, active, error);
    });
    return active.finishing;
  }

  checkHandoffWriter(id: string, active: ActiveHandoff, epoch: number, runner?: V2MainEngine) {
    if (this.active.get(id) !== active || this.p.shuttingDown || epoch !== this.p.shutdownEpoch ||
        this.p.coordinator.isDraining(id) || this.p.coordinator.isHolding(id) || (runner && (this.p.runners.get(id) !== runner || runner.exited))) {
      throw new Error('交接已取消或会话状态已变更');
    }
  }

  /** 换号、已有压缩和重启排空自己完成清理，交接跟随完成事件继续。 */
  handoffSafety(id: string) {
    const held = this.p.coordinator.occupants(id);
    if (held.includes('unknown')) throw new HttpError(409, '上次投递尚未确认，暂时无法交接');
    const transition = held.some(f => f !== 'handoff' && f !== 'turn');
    const busy = held.includes('turn') || this.handoffUnsettled(id);
    return { busy, transition, waiting: busy || transition };
  }

  private handoffUnsettled(id: string): boolean {
    const box = this.p.dual.local.mailbox;
    return !!this.p.runners.get(id) && (box.hasBlockedDelivery(id) || box.queue(id).some(item => !item.held));
  }

  /** 已经排队的消息留在原会话，可撤回，不能在交接前抢开下一轮。 */
  private holdHandoffQueue(id: string, active: ActiveHandoff): void {
    if (this.active.get(id) === active) this.p.coordinator.syncFlowHolds(id);
  }

  private releaseHandoffPause(id: string, active: ActiveHandoff): void {
    const runner = active.pausing;
    active.pausing = undefined;
    if (runner) this.p.coordinator.pauseHandoff(id, false);
  }

  /** 只等主轮安全点，运行中的委派随交接转移。 */
  async waitForHandoff(id: string, active: ActiveHandoff, delivering = false): Promise<void> {
    while (this.active.get(id) === active) {
      const { transition, busy } = this.handoffSafety(id);
      const replacing = !delivering && this.p.coordinator.replacement(id);
      if (!transition) {
        const r = this.p.runners.get(id);
        if (r && busy && (active.pausing !== r || !r.draining)) {
          active.pausing = r;
          if (r.queueItems().some(q => !q.held)) this.holdHandoffQueue(id, active);
          // 复用引擎的安全点，不进入换号/重启的超时强制排空流程。
          this.p.coordinator.pauseHandoff(id, true);
        }
        if (!r || r.status === 'exited' || !busy) {
          this.releaseHandoffPause(id, active);
          return;
        }
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      await new Promise<void>(resolve => {
        active.wake = resolve;
        if (replacing) void replacing.then(resolve, resolve);
        // 投递结清、消息暂扣和压缩收尾没有唤醒事件。
        if (this.handoffUnsettled(id) || this.p.compactFlows.has(id)) timer = setTimeout(resolve, 100);
      });
      clearTimeout(timer);
      active.wake = undefined;
    }
  }

  /** 一次交接只占用一个原会话，重复触发复用当前进度。 */
  async handoffSession(
    id: string,
    req: HandoffPref,
    opts: HandoffOptions = {},
  ): Promise<SwitchAccountResult & { wrapping?: number }> {
    if (handoffBlocked(this.p.dual, id)) return { ok: false, code: 409, error: HANDOFF_BLOCKED };
    // 重启遗留卡片必须先完成原生历史核验，再直接交接。
    const { mailbox, store } = this.p.dual.local;
    if (mailbox.gateClosed && store.get(id)?.requests?.length) {
      await this.p.coordinator.recovery.openMailbox();
      if (handoffBlocked(this.p.dual, id)) return { ok: false, code: 409, error: HANDOFF_BLOCKED };
    }
    const decision = this.p.coordinator.admit(id, 'handoff');
    if (decision.action === 'reject') return { ok: false, error: decision.error, code: 409 };
    if (decision.action === 'join' && !this.active.has(id)) return { ok: true };
    const done = this.p.trackSessionWork(id);
    try { return await this.beginHandoff(id, req, opts); }
    finally { done(); }
  }

  private async beginHandoff(id: string, req: HandoffPref, opts: HandoffOptions): Promise<SwitchAccountResult & { wrapping?: number }> {
    if (!this.p.accounts) return { ok: false, error: '多账号未启用', code: 400 };
    if (this.p.shuttingDown) return { ok: false, error: '服务正在关闭', code: 409 };
    const stop = this.p.stops?.get(id);
    const cwd = this.p.cwdOf.get(id) ?? this.p.runners.get(id)?.cwd ?? stop?.cwd ?? await this.p.sessions.findCwd(id);
    if (handoffBlocked(this.p.dual, id)) return { ok: false, code: 409, error: HANDOFF_BLOCKED };
    if (!cwd) return { ok: false, error: '会话不存在', code: 404 };
    const existing = this.active.get(id);
    if (existing) return existing.info.state === 'wrapping'
      ? { ok: true, wrapping: existing.info.remaining ?? 0 } : { ok: true };
    const engine = this.p.engineIdOf(id, cwd);
    const decision = this.p.coordinator.admit(id, 'handoff');
    if (decision.action === 'reject') return { ok: false, code: 409, error: decision.error };
    const runner = this.p.runners.get(id);
    const fromAccount = runner?.accountId ?? this.p.sessionAccount(id)?.id;
    if (!fromAccount) return { ok: false, code: 410, error: '原账号不可用' };
    if (!this.handoffSafety(id).transition) {
      try {
        if (runner) this.p.checkRunnerAccount(id, runner);
        else this.p.requireSessionBinding(id);
      } catch { return { ok: false, code: 409, error: ACCOUNT_UNAVAILABLE }; }
    }

    // 在异步读模型表之前占位。校验失败也走同一条释放路径，不改变原主轮或子代理。
    const jobs = this.p.jobsFor(id);
    if (jobs.controlled) return { ok: false, code: 409, error: '管家委派不允许交接' };
    const active: ActiveHandoff = {
      jobs, cwd, stop,
      info: { state: 'wrapping', total: 0, remaining: 0 },
    };
    jobs.beginWrapUp();
    this.active.set(id, active);
    this.p.changed(id, cwd);
    this.p.coordinator.syncFlowHolds(id);
    const choices = [req.target];
    const loaded = new Set<string>();
    const validate = (): SwitchAccountResult => {
      for (const choice of choices) {
        const e = choice.engine ?? engine;
        const valid = this.p.validateHandoffChoice(e, choice, id);
        if (!valid.ok) return valid;
        const key = e + ':' + choice.account;
        const error = loaded.has(key) && this.p.modelError(key);
        if (error) return { ok: false, code: 400, error };
      }
      return { ok: true };
    };
    try {
      for (const choice of choices) {
        const e = choice.engine ?? engine;
        const key = e + ':' + choice.account;
        if (loaded.has(key) || !this.p.needsModels(e, choice.account)) continue;
        loaded.add(key);
        await this.p.loadModels(choice.account, e);
        if (this.active.get(id) !== active) return { ok: false, code: 409, error: '交接已取消' };
      }
      const valid = validate();
      if (!valid.ok) {
        this.failHandoff(id, active, valid.error);
        return valid;
      }
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      this.failHandoff(id, active, error);
      return { ok: false, code: 400, error };
    }

    const run = async (): Promise<SwitchAccountResult> => {
      try {
        if (handoffBlocked(this.p.dual, id)) throw new Error(HANDOFF_BLOCKED);
        const store = this.p.dual.local.handoffs;
        let saved: HandoffRecord | null;
        try {
          this.clearFailure(id, false);
          // 此请求已独占 active，重复发起只会并入，残留 writing 没有在跑的整理轮。
          saved = store.reusable(id, store.lastTurn(id) ?? '', store);
          active.record = saved ?? store.begin(id, randomUUID());
        } catch { throw new Error('交接记录未能保存，请重新发起交接。'); }
        this.holdHandoffQueue(id, active);
        const current = this.p.runners.get(id);
        if (current && this.p.compactFlows.has(id)) await current.holdForHandoff(); // 压完不放行排队的消息
        if (this.p.shuttingDown || this.active.get(id) !== active) return { ok: false, code: 409, error: '交接已取消' };
        if (this.handoffSafety(id).waiting) {
          this.updateHandoff(id, active, active.info);
          await this.waitForHandoff(id, active);
          if (this.active.get(id) !== active) return { ok: false, code: 409, error: active.info.error ?? '交接已取消' };
          const valid = validate();
          if (!valid.ok) throw new Error(valid.error);
        }
        this.handoffSafety(id);
        this.updateHandoff(id, active, { state: 'preparing' });
        if (saved) {
          if (saved.state === 'prepared') {
            const target = store.retarget(saved, this.settings(id, req.target));
            if (!target) throw new Error('交接已取消');
            active.record = target;
          }
        } else {
          if (!this.p.buildDirectHandoff) throw new Error('交接原文生成服务不可用');
          const lastTurn = store.lastTurn(id) ?? '';
          const text = await this.p.buildDirectHandoff(id);
          if (this.p.shuttingDown || this.active.get(id) !== active) throw new Error('交接已取消');
          if (active.jobs.controlled || handoffBlocked(this.p.dual, id)) throw new Error(HANDOFF_BLOCKED);
          if (this.handoffSafety(id).waiting || lastTurn !== (store.lastTurn(id) ?? '')) throw new Error('原会话状态已变更');
          const valid = validate();
          if (!valid.ok) throw new Error(valid.error);
          let prepared: HandoffRecord | null;
          try { prepared = store.prepare(active.record!, text, this.settings(id, req.target), lastTurn, [], true); }
          catch { throw new Error('交接说明未能保存，请重新发起交接。'); }
          if (!prepared) throw new Error('交接已取消');
          active.record = prepared;
        }
        const stopped = stop?.state === 'waiting' ? this.p.coordinator.retry.cancel(id, stop) : stop;
        const result = await this.deliverSaved(id, active);
        if (result.ok) {
          if (stopped) this.p.stops?.replaceIfCurrent(id, stopped, null);
          if (opts.record !== false) {
            try { this.p.onHandoffStarted?.(handoffPrefKey(engine, fromAccount), { organize: { ...req.organize }, target: { ...req.target } }); }
            catch { /* 记录失败不影响交接 */ }
          }
        }
        return result;
      } catch (e) {
        if (this.active.get(id) !== active) return { ok: false, code: 409, error: '交接已取消' };
        const error = e instanceof Error ? e.message : String(e);
        this.failHandoff(id, active, error);
        return { ok: false, error, code: 409 };
      }
    };
    const result = run();
    return opts.background && active.info.state === 'wrapping' ? { ok: true, wrapping: active.info.remaining ?? 0 } : result;
  }

  /**
   * 到点交接的设置：取该账号的交接记忆（停止提示条「设置」保存的，或上次手动交接记下的），某组失效时落到默认：
   * 整理用 = 原账号 + 会话当前模型，新会话用 = 原账号 + 该账号默认模型
   */
  resetHandoffRequest(id: string, fromAccount: string): HandoffPref {
    const cur = this.p.sessionStore.configOf(id) ?? this.p.runners.get(id)?.config ?? this.p.defaultFallbackConfig(id, fromAccount);
    let organize: HandoffChoice = { account: fromAccount, model: cur.model, effort: cur.effort };
    const def = this.p.defaultConfigForAccount(id, fromAccount);
    let target: HandoffChoice = { account: fromAccount, model: def.model, effort: def.effort };
    const engine = this.p.engineIdOf(id);
    const saved = this.p.handoffPrefOf?.(handoffPrefKey(engine, fromAccount)) ?? null;
    if (saved && (saved.organize.engine ?? engine) === engine && this.p.validateHandoffChoice(engine, saved.organize, id).ok) organize = { ...saved.organize };
    if (saved && this.p.validateHandoffChoice(saved.target.engine ?? engine, saved.target, id).ok) target = { ...saved.target };
    return { organize, target };
  }
}
