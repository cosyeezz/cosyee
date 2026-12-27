import { handoffPrefKey, isUnfinishedDelegate, type HandoffChoice, type HandoffPref, type HandoffProgress, type DelegateNotification, type StopInfo, type SessionConfig, type Decision } from '@cosyee/shared';
import type { DelegateJobs } from '../../delegate/jobs.js';
import type { V2MainEngine } from '../../engine/host/mainEngine.js';
import type { EngineId } from '../../engine/types.js';
import type { TurnEndInfo } from '../../claude/runnerTypes.js';
import { buildHandoffInstruction } from '../../claude/handoff.js';
import { HttpError } from '../../workspaces.js';
import type { StopStore } from '../../stops.js';
import { ACCOUNT_UNAVAILABLE, type SwitchAccountResult, type SwitchPorts, type SwitchAccount } from './switchAccount.js';

export interface HandoffOptions {
  record?: boolean;
  background?: boolean;
}

/** 交接做到哪一步，存在引擎库里，断电后按它收尾。lost 只用来提示用户重新发起 */
type HandoffStep = 'wrapping' | 'writing' | 'sending' | 'done' | 'lost';
interface HandoffIntent {
  cwd: string;
  /** 整理指令的消息编号 */
  writer?: string;
  msgId?: string;
  toId?: string;
  notifications?: DelegateNotification[];
}
export type HandoffMail = 'pending' | 'done' | { error: string } | undefined;

export interface ActiveHandoff {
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
  sending?: boolean;
  msgId?: string;
  toId?: string;
  notifications?: DelegateNotification[];
}

export function activeDelegates(list: ReturnType<DelegateJobs['list']>): number {
  return list.filter(j => isUnfinishedDelegate(j.state)).length;
}

export interface HandoffPorts extends Pick<SwitchPorts, 'coordinator' | 'sessionStore' | 'dual' | 'cwdOf' | 'runners' | 'sessions' | 'sessionAccount' | 'applyModelToSession' | 'shuttingDown' | 'emit' | 'changed'> {
  stops?: Pick<StopStore, 'get' | 'replaceIfCurrent'>;
  shutdownEpoch: number;
  accounts: boolean;
  compactFlows: ReadonlySet<string>;
  dots: { markUnread(id: string): void };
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
  performAccountSwitch: SwitchAccount['start'];
  sessionDefaults(): SessionConfig | null | undefined;
  defaultFallbackConfig(id: string, account: string): SessionConfig;
  defaultConfigForAccount(id: string, account: string): SessionConfig;
  decisionsOf(id: string): Decision[];
  sendInternal(id: string, cwd: string, text: string, config: SessionConfig, opts: { source: 'system'; handoff: ActiveHandoff }): Promise<unknown>;
}

export class Handoff {
  constructor(private readonly p: HandoffPorts) {}
  readonly active = new Map<string, ActiveHandoff>();
  readonly lost = new Set<string>();
  mail?: (msgId: string) => HandoffMail;

  updateHandoff(id: string, active: ActiveHandoff, info: HandoffProgress): void {
    if (this.active.get(id) !== active) return;
    active.info = info;
    this.p.changed(id, active.cwd);
    this.p.emit(id, { t: 'handoff', sessionId: id, info });
  }

  /** 按请求身份释放。旧的换号回调或投递不能结束用户重试的另一轮交接。 */
  endHandoff(id: string, active: ActiveHandoff, info?: HandoffProgress): void {
    if (this.active.get(id) !== active) return;
    // 信箱重放可能早于启动计划。确认落盘前保留 active，避免计划把即将结束的交接重新扣住。
    if (info?.state === 'done' && active.finishing) return;
    this.active.delete(id);
    this.p.changed(id, active.cwd);
    this.releaseHandoffPause(id, active);
    active.jobs.endWrapUp();
    if (!this.p.shuttingDown) {
      this.p.dual.local.store.finishIntent(id, 'handoff');
      // 先撤运行器的整理占位，再由流程并集决定是否放行队首。
      this.p.runners.get(id)?.clearHeldForRestart('handoff');
    }
    this.p.coordinator.syncFlowHolds(id);
    active.wake?.();
    if (!info) return; // 会话已删除或服务正在关闭
    if (info !== active.info) this.p.emit(id, { t: 'handoff', sessionId: id, info });
    active.info = info;
    if (this.p.shuttingDown || this.p.coordinator.isDraining(id) || this.p.coordinator.isHolding(id)) return;
    // 交接期间的消息仍在原队列。失败时委派结果也仍处于 pending，沿原有路径补投。
    this.p.coordinator.recovery.releaseRecovery(id);
    void this.p.flushPending(id, { allowSpawn: true });
  }

  saveHandoff(id: string, active: ActiveHandoff, step: HandoffStep) {
    const data: HandoffIntent = { cwd: active.cwd, writer: active.writerMessageId, msgId: active.msgId, toId: active.toId,
      notifications: active.notifications };
    this.p.dual.local.store.intent(id, 'handoff', step, data);
  }

  clearLostHandoff(id: string) {
    if (!this.lost.delete(id)) return;
    this.p.dual.local.store.finishIntent(id, 'handoff');
    this.p.emit(id, { t: 'handoff', sessionId: id, info: null });
  }

  /**
   * 重启后收尾。以信箱里有没有交接说明为准：没有就恢复成普通会话，提示重新发起；有就等它送达再确认，不再新建。
   * 信箱可能先于启动恢复开始投递，两处都会调用，重复调用无害。
   */
  recoverHandoff(id: string): void {
    const store = this.p.dual.local.store;
    const intent = store.intents<HandoffIntent>('handoff', id)[0];
    if (!intent || this.active.has(id) || this.lost.has(id)) return;
    const { step, data } = intent;
    if (step !== 'lost' && data.writer) this.dropHandoffTurn(id, data.writer);
    const mail = step === 'sending' && data.msgId ? this.mail?.(data.msgId) : undefined;
    if (step === 'done' || mail) {
      this.p.cwdOf.set(id, data.cwd);
      const active: ActiveHandoff = {
        jobs: this.p.jobsFor(id), cwd: data.cwd,
        info: { state: 'preparing' }, recovered: true, writerEnded: true, writerMessageId: data.writer,
        msgId: data.msgId, toId: data.toId, notifications: data.notifications,
      };
      this.active.set(id, active);
      this.p.changed(id, active.cwd);
      this.p.coordinator.takeFlow(id, 'handoff');
      if (step === 'done' || mail === 'done') this.handoffDelivery(id, data.msgId!, data.toId!);
      else if (mail !== 'pending') this.failHandoff(id, active, mail!.error);
      return;
    }
    if (step !== 'lost') {
      store.intent(id, 'handoff', 'lost', { cwd: data.cwd });
      this.p.dots.markUnread(id);
    }
    this.lost.add(id);
    this.p.coordinator.takeFlow(id, 'handoff', !store.hasAnyInflight(id));
    // 整理前断电时仍有原回合，须让续跑先占系统头，不能先放普通队列。
    if (!store.hasAnyInflight(id)) this.p.coordinator.recovery.releaseRecovery(id);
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
    this.endHandoff(id, active, { state: 'failed', error });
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
    if (active.writer !== runner) return;
    active.writerEnded = true;
    if (active.info.state === 'done') this.endHandoff(id, active, active.info);
    else if (!active.sending && active.pending) {
      this.failHandoff(id, active, info?.interrupted ? '交接整理已取消' :
        info?.failureReason || '整理轮已结束，未发送交接说明');
    }
    // 信箱可能还在投递。只有实际新建成功才确认委派结果并发送 done。
  }

  handoffDelivery(id: string, msgId: string, newSessionId: string, error?: string): Promise<void> | void {
    this.recoverHandoff(id);
    const active = this.active.get(id);
    if (!(active?.writer || active?.recovered) || active.pending || (active.msgId && active.msgId !== msgId)) return;
    if (active.info.state === 'done') return active.finishing;
    if (error) return this.failHandoff(id, active, error);
    active.msgId = msgId;
    active.toId = newSessionId;
    this.saveHandoff(id, active, 'done');
    active.jobs.ackNotification(active.notifications ?? [], newSessionId);
    // 确认落盘和整理轮结束都完成后，才能放行原会话。
    active.finishing = active.jobs.flushPersist().then(() => {
      if (this.p.shuttingDown || this.active.get(id) !== active) return;
      active.finishing = undefined;
      if (active.writerEnded) this.endHandoff(id, active, active.info);
    }).catch(() => {
      if (this.active.get(id) !== active) return;
      this.p.emit(id, { t: 'error', message: '交接确认未能保存，请重启后重试' });
    });
    this.updateHandoff(id, active, { state: 'done', newSessionId });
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

  /** 已经排队的消息留在原会话，可撤回，不能在整理前抢开下一轮。 */
  private holdHandoffQueue(id: string, active: ActiveHandoff): void {
    if (this.active.get(id) === active) this.p.coordinator.syncFlowHolds(id);
  }

  private releaseHandoffPause(id: string, active: ActiveHandoff): void {
    const runner = active.pausing;
    active.pausing = undefined;
    if (runner) this.p.coordinator.pauseHandoff(id, false);
  }

  /** 等待两个独立事件：主轮停在工具边界、最后一个委派自然结束。不等空闲时长，不强停。 */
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
        if (!activeDelegates(active.jobs.list())) {
          r?.settleWaiting();
          if (!r || r.status === 'exited' || !busy) {
            this.releaseHandoffPause(id, active);
            return;
          }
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

  startHandoff(id: string, req: HandoffPref): Promise<SwitchAccountResult & { wrapping?: number }> {
    return this.handoffSession(id, req, { background: true });
  }

  /** 一次交接只占用一个原会话，重复触发复用当前进度。 */
  async handoffSession(
    id: string,
    req: HandoffPref,
    opts: HandoffOptions = {},
  ): Promise<SwitchAccountResult & { wrapping?: number }> {
    const decision = this.p.coordinator.admit(id, 'handoff');
    if (decision.action === 'reject') return { ok: false, error: decision.error, code: 409 };
    const done = this.p.trackSessionWork(id);
    try { return await this.beginHandoff(id, req, opts); }
    finally { done(); }
  }

  private async beginHandoff(id: string, req: HandoffPref, opts: HandoffOptions): Promise<SwitchAccountResult & { wrapping?: number }> {
    if (!this.p.accounts) return { ok: false, error: '多账号未启用', code: 400 };
    if (this.p.shuttingDown) return { ok: false, error: '服务正在关闭', code: 409 };
    const stop = this.p.stops?.get(id);
    const cwd = this.p.cwdOf.get(id) ?? this.p.runners.get(id)?.cwd ?? stop?.cwd ?? await this.p.sessions.findCwd(id);
    if (!cwd) return { ok: false, error: '会话不存在', code: 404 };
    const existing = this.active.get(id);
    if (existing) return existing.info.state === 'wrapping'
      ? { ok: true, wrapping: existing.info.remaining ?? 0 } : { ok: true };
    const engine = this.p.engineIdOf(id, cwd);
    const decision = this.p.coordinator.admit(id, 'handoff');
    if (decision.action === 'reject') return { ok: false, code: 409, error: decision.error };
    if (req.organize.engine !== undefined && req.organize.engine !== engine) {
      return { ok: false, error: '整理引擎必须与原会话一致', code: 400 };
    }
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
    const total = activeDelegates(jobs.list());
    const active: ActiveHandoff = {
      jobs, cwd, stop,
      info: { state: 'wrapping', total, remaining: total },
    };
    jobs.beginWrapUp();
    this.active.set(id, active);
    this.p.changed(id, cwd);
    this.p.coordinator.syncFlowHolds(id);
    const choices = [req.organize, req.target];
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
        this.lost.delete(id);
        this.saveHandoff(id, active, 'wrapping');
        this.holdHandoffQueue(id, active);
        const current = this.p.runners.get(id);
        if (current && this.p.compactFlows.has(id)) await current.holdForHandoff(); // 压完不放行排队的消息
        if (this.p.shuttingDown || this.active.get(id) !== active) return { ok: false, code: 409, error: '交接已取消' };
        if (active.info.remaining || this.handoffSafety(id).waiting) {
          this.updateHandoff(id, active, active.info);
          await this.waitForHandoff(id, active);
          if (this.active.get(id) !== active) return { ok: false, code: 409, error: active.info.error ?? '交接已取消' };
          const valid = validate();
          if (!valid.ok) throw new Error(valid.error);
        }
        this.handoffSafety(id);
        this.updateHandoff(id, active, { state: 'preparing' });
        const result = await this.prepareHandoff(id, cwd, req, fromAccount, active, opts);
        if (!result.ok) this.failHandoff(id, active, result.error);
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

  private async prepareHandoff(
    id: string, cwd: string, req: HandoffPref, fromAccount: string, active: ActiveHandoff,
    opts: HandoffOptions,
  ): Promise<SwitchAccountResult> {
    const stop = active.stop?.state === 'waiting' ? this.p.coordinator.retry.cancel(id, active.stop) : active.stop;
    const org = req.organize;
    // 等待期间可能完成一次已在进行的换号。用实际账号决定是否还需切换。
    const currentAccount = this.p.runners.get(id)?.accountId ?? this.p.sessionAccount(id)?.id;
    if (org.account === currentAccount) {
      this.p.applyModelToSession(id, org.account, org.model, org.effort);
    } else {
      const r = await this.p.performAccountSwitch(id, org.account, { model: org.model, ...(org.effort ? { effort: org.effort } : {}) }, undefined, true, true);
      if (!r.ok) return r;
      if (this.active.get(id) !== active) return { ok: false, code: 409, error: '交接已取消' };
    }
    this.p.cwdOf.set(id, cwd);
    active.pending = { ...req.target };
    const config = this.p.sessionStore.configOf(id) ?? this.p.runners.get(id)?.config ?? this.p.sessionDefaults() ?? { model: org.model, effort: org.effort ?? 'medium' };
    const digest = active.jobs.handoffDigest();
    active.notifications = digest?.notifications;
    // 目标 id 和 cwd 要到 session_send 才确定，不能提前复制，否则会漏掉整理轮的补记。
    const items = this.p.decisionsOf(id);
    const handoffText = buildHandoffInstruction(items, digest?.text, items.length ? { notesCopied: true } : undefined);
    await this.p.sendInternal(id, cwd, handoffText, config, { source: 'system', handoff: active });
    // 交接指令已发出：停止记录（原请求）不再需要，新一轮若再次失败会重新记录
    if (stop) this.p.stops?.replaceIfCurrent(id, stop, null);
    if (opts.record !== false) {
      try {
        this.p.onHandoffStarted?.(handoffPrefKey(this.p.engineIdOf(id), fromAccount), { organize: { ...req.organize }, target: { ...req.target } });
      } catch { /* 记录失败不影响交接 */ }
    }
    return { ok: true };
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
