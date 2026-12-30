import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import { isMainEngineId } from '@cosyee/shared';
import { nextCompactWork, type CompactionRecord } from './compaction.js';
import { sessionEntry } from '../../engine/shared/pathIds.js';
import { Recovery } from './recovery.js';
import { recoveryPlan, resumeAt } from './recoveryPolicy.js';

// 首次落盘 inject 到建立 work 之间断电，下一步仍是 prepare，不能预造投递。
function pendingInject(record: CompactionRecord | undefined) {
  if (!record || record.terminalClaimed !== undefined) return false;
  const { work } = record;
  return (work === undefined || (!!work && typeof work === 'object' && !Array.isArray(work))) && !!nextCompactWork(record);
}

export class Startup extends Recovery {
  private readonly sleepers = new Set<() => void>();

  async untilDone(run: () => Promise<void>, enabled: () => boolean): Promise<boolean> {
    for (let wait = 1000; !this.closed && enabled(); wait = Math.min(wait * 2, 60_000)) {
      try { await run(); return !this.closed && enabled(); }
      catch (error) { console.error('[server] 会话恢复未完成，稍后重试', error); }
      if (this.closed || !enabled()) break;
      await new Promise<void>(resolve => {
        const finish = () => { clearTimeout(timer); this.sleepers.delete(finish); resolve(); };
        const timer = setTimeout(finish, wait);
        timer.unref?.();
        this.sleepers.add(finish);
      });
    }
    return false;
  }

  override dispose() {
    super.dispose();
    this.startupPermits.clear();
    this.interruptedCompactions.clear();
    for (const finish of this.sleepers) finish();
  }

  override forget(id: string) {
    this.interruptedCompactions.delete(id);
    super.forget(id);
  }

  override cancelResume(id: string) {
    const permit = this.startupPermits.delete(id);
    const compact = this.interruptedCompactions.delete(id);
    return super.cancelResume(id) || permit || compact;
  }

  private readonly taking = new Set<string>();

  // 同宿主重试可能早于上一轮后台收尾。同步接管异常仍交给调用方区分环境故障。
  takeOperation(kind: 'fork' | 'rewind' | 'switch', id: string, start: () => void | Promise<void>) {
    const key = `${kind}:${id}`;
    if (this.taking.has(key)) return;
    this.taking.add(key);
    try {
      const task = start();
      if (task) {
        void task.catch(error => this.backgroundFailure(id, error)).finally(() => this.taking.delete(key));
      } else this.taking.delete(key);
    } catch (error) {
      this.taking.delete(key);
      throw error;
    }
  }

  recoveryIntents<T>(kind: string) {
    const { store, mailbox } = this.p.dual.local;
    return store.recoveryIntents<T>(kind, (id, error) => this.isolate(id, error)).filter(row => !mailbox.blocksOrdinary(row.session));
  }

  private startup?: Promise<void>;

  startRecovery(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.startup) return this.startup;
    // 首次开库可能同步回调 whenReady，先登记共享任务，避免重入启动。
    const task = Promise.resolve().then(() => this.startMailbox());
    this.startup = task;
    void task.catch(error => {
      if (this.startup === task) {
        this.startup = undefined;
        this.recoveryStarted = false;
        for (const timer of this.pendingResume.values()) clearTimeout(timer);
        this.pendingResume.clear();
      }
      console.error('[manager] 信箱启动失败', error);
    });
    return task;
  }

  private readonly startupPermits = new Map<string, () => boolean>();

  private gateOpening?: Promise<void>;

  /** 只迁移旧消息并开闸，不续接旧会话。不等代理就绪，否则代理连不上时新消息会一直压在闸门后且没有原因。 */
  openMailbox(): Promise<void> {
    if (this.closed) return Promise.resolve();
    return this.gateOpening ??= Promise.resolve().then(() => this.openGate()).finally(() => { this.gateOpening = undefined; });
  }

  private async openGate() {
    if (this.closed) return;
    const { mailbox, store } = this.p.dual.local;
    const routes = this.startupRoutes, permits = this.startupPermits;
    const savedHandoffs = new Set<string>();
    // 空队列也可能有旧卡或仅有 inflight.json。先快照编号，不能跨 await 持有 SQLite 游标。
    const candidates = new Set([...Object.keys(this.p.dots.allInflight?.() ?? {}), ...(this.p.legacySessions?.() ?? [])]);
    if (mailbox.gateClosed) for (const id of store.legacyPlanSessions()) candidates.add(id);
    for (const { sessionId } of store.inflight() ?? []) candidates.add(sessionId);
    for (const { sessionId } of store.receipts.pendingSessions()) candidates.add(sessionId);
    for (const id of candidates) {
      if (sessionEntry(this.p.store?.state.deleted, id) || mailbox.isIsolated(id)) continue;
      try {
        const scan = this.legacy.native(id);
        if (scan && !await scan) {
          if (this.closed) return;
          continue; // 未取得稳定阴性结果；后续 take 和授权仍由同一门禁拦截。
        }
      } catch (error) { this.isolate(id, error); }
      if (this.closed) return;
    }
    const dropped = new Set<string>();
    // 旧整理指令不能被普通发送意图迁移抢先变成待投正文。
    if (mailbox.gateClosed) {
      const { handoffs } = this.p.dual.local;
      const records = handoffs.unfinished();
      const occupied = handoffs.occupied();
      for (const record of records) {
        if (record.kind !== 'handoff' || mailbox.blocksOrdinary(record.s) || (record.targetS && store.hasManagedSession(record.targetS)) || this.host.flow(record.s).handoff) continue;
        try {
          if (record.state === 'writing' && record.writer) {
            this.p.dropWriter(record.s, record.writer);
            dropped.add(record.s);
          }
        } catch (error) {
          this.isolate(record.s, error);
          continue;
        }
        if (occupied.has(record.s)) savedHandoffs.add(record.s);
      }
      for (const { session, data } of this.recoveryIntents<{ writer?: string }>('handoff')) {
        if (!data.writer || this.host.flow(session).handoff) continue;
        this.guarded(session, () => { this.p.dropWriter(session, data.writer!); dropped.add(session); });
      }
      // 撤销整理轮会改变恢复代次，旧的阴性证明不能授权新边界。
      for (const id of dropped) {
        try { await this.legacy.native(id); }
        catch (error) { this.isolate(id, error); }
        if (this.closed) return;
      }
    }
    // 开闸后的恢复失败只能重试业务收尾，不能重复启动信箱或重签原批次许可。
    const report = mailbox.gateClosed ? await mailbox.startup(path.join(this.p.dots.stateDir, 'queues'), () => {
      routes.clear();
      permits.clear();
      this.drains.pendingFlows.clear();
      for (const id of savedHandoffs) if (!mailbox.blocksOrdinary(id)) this.drains.pendingFlows.set(id, new Set(['handoff']));
      const planSession = (id: string) => {
        const row = store.get(id);
        const head = store.pending(id, true, 1)[0];
        this.p.dual.local.handoffs.checkOriginal(id, head);
        const first = mailbox.opening(id);
        // 等环境时可能已登记空壳。同步环境可能直接放行，须在开闸前补齐首条新会话的绑定。
        if (first?.isNew && first.machine === 'local' && !sessionEntry(this.p.store?.state.deleted, id) &&
            !this.p.sessionStore.hasEngineBinding(id) && !this.p.sessionStore.boundClaudeAccount(id) && this.p.sessionStore.knownEngineId(id) &&
            (!row || (row.kind === 'chat' && !row.ephemeral && !row.native && !store.hasAnyTurn(id) && row.cwd === first.cwd &&
              row.account.machine === first.machine && row.account.type === first.engine && row.account.accountId === first.accountId))) {
          try { this.p.sessionStore.bind(id, { engine: first.engine, accountId: first.accountId }); }
          catch (e) { this.p.error(id, e instanceof Error ? e.message : '会话账号不可用，请重新选择账号'); }
        }
        const cwd = row?.cwd ?? first?.cwd;
        if (!this.allowed(id)) return;
        if (this.p.stops?.get(id) && store.hasExternalInput(id)) this.externalRecovery.add(id);
        if (cwd && !this.p.cwdOf.has(id)) this.p.cwdOf.set(id, cwd);
        if (!this.drains.pendingFlows.has(id)) this.drains.syncFlowHolds(id, false);
        // 流程扣可能先于意图落库；仍在接管的扣由信箱的 flowHolds 保护。
        const held = mailbox.holdReasons(id);
        const reconcile = held.filter(reason => reason === 'switch' || reason === 'handoff' ||
          (reason === 'compact' && store.readCompaction(id) === undefined));
        for (const reason of reconcile) mailbox.clearHoldSync(id, reason);
        const reasons = reconcile.length ? mailbox.holdReasons(id) : held;
        const dot = this.p.dots.getInflight(id);
        const recovering = store.hasAnyInflight(id) || mailbox.hasBlockedDelivery(id) || row?.requests?.length ||
          this.p.prompt(id) || (dot && ((!row && !first) || dot.phase === 'waiting-user')) || this.p.stops?.get(id) || sessionEntry(this.p.store?.state.deleted, id);
        const target = row ? ((!row.kind || row.kind === 'chat') && !row.ephemeral && row.account.machine === 'local' && isMainEngineId(row.account.type)
          ? { ...row.account, engine: row.account.type, cwd: row.cwd, isNew: false } : undefined)
          : first?.machine === 'local' && isMainEngineId(first.engine) ? first : undefined;
        const flow = reasons.filter(reason => reason !== 'env');
        if (!recovering && target && flow.length === 1 && flow[0] === 'restart' && (this.p.resolveConfig || this.p.sessionStore.configOf(id))) {
          const permit = mailbox.recoveryPermit(id, () => this.p.matches(id, target) ? this.p.runners.get(id) ?? this : undefined);
          if (permit) {
            const valid = this.identity(id);
            permits.set(id, () => valid() && permit());
          }
        }
        if (recovering || permits.has(id)) routes.set(id, 'recovery');
        else {
          // 只看队首：导入暂扣不占名额，后项暂扣也不能让普通队首跳过错峰。
          routes.set(id, reasons.length && head && mailbox.messageState(id, head.messageId) === 'held' ? 'ready' : 'staggered');
        }
      };
      // 断电时队列可能为空，开闸后的首条新消息也要等意图被接管。
      for (const kind of ['handoff', 'switch'] as const) {
        for (const { session } of this.recoveryIntents(kind)) {
          const flows = this.drains.pendingFlows.get(session) ?? new Set<'handoff' | 'switch'>();
          this.drains.pendingFlows.set(session, flows.add(kind));
        }
      }
      for (const id of [...this.drains.pendingFlows.keys()]) this.guarded(id, () => this.drains.syncFlowHolds(id, false));
      for (const id of mailbox.pendingSessions()) {
        routes.set(id, 'recovery');
        if (!sessionEntry(this.p.store?.state.deleted, id)) this.guarded(id, () => planSession(id));
      }
      return routes;
    }, (id, error) => this.isolate(id, error), id => !store.hasManagedSession(id)) : undefined;
    if (report && (report.files.failedFiles.length || report.files.corruptFiles.length)) {
      console.warn('[manager] 部分旧消息未能迁移，保留原记录', report);
    }
  }

  private async startMailbox() {
    await this.openMailbox();
    if (this.closed) return;
    const { mailbox } = this.p.dual.local;
    this.recoveryStarted = true;
    this.p.operations();
    if (this.closed) return;
    // 单项接管失败时保留意图和现有扣，下一次同步按实际流程判断。
    this.drains.pendingFlows.clear();
    this.p.quota();
    this.host.wake();
    let index = this.recoverInterrupted();
    const release = (id: string) => this.guarded(id, () => this.releaseRecovery(id));
    for (const id of this.answeredPrompts.keys()) release(id);
    for (const id of this.externalRecovery) release(id);
    // 计划和开闸间新受理的会话由信箱默认分到 recovery。
    for (const id of mailbox.pendingSessions()) if (!this.startupRoutes.has(id)) release(id);
    for (const [id, permit] of this.startupPermits) {
      index = this.deferResume(id, index, () => this.releaseRecovery(id, 'recovery', permit));
    }
    for (const [id, route] of this.startupRoutes) {
      if (route === 'staggered') index = this.deferResume(id, index, route);
    }
    this.reconcileGhostSessions();
    if (this.p.stops) this.p.poll();
    this.startupRoutes.clear();
    this.startupPermits.clear();
  }

  private recoverInterrupted(): number {
    const p = this.p;
    const { store, mailbox } = p.dual.local;
    let index = this.pendingResume.size;
    const planned = new Set<string>();
    for (const { sessionId: id } of store.receipts.pendingSessions()) {
      if (planned.has(id) || sessionEntry(p.store?.state.deleted, id)) continue;
      planned.add(id);
      if (mailbox.ownerHeld(id)) {
        this.checkOwnerReceipt(id);
        continue;
      }
      // 错峰和占用只延后投递，不延后发现损坏的批次。
      if (!this.guarded(id, () => store.receipts.blocked(id).length)) continue;
      if (!this.busy(id)) this.guarded(id, () => { void this.checkDelivery(id, 'restart', resumeAt(0, index++)); });
    }
    // 无输入、开场、回执或旧在途，不进普通泵，也不借用启动时签发的队尾许可。
    for (const id of store.compactWorkSessions()) {
      if (this.closed) break;
      if (planned.has(id) || this.startupRoutes.has(id) || this.busy(id) ||
          !this.guarded(id, () => !mailbox.blocksOrdinary(id) && !store.hasAnyInflight(id) && this.allowed(id))) continue;
      const prior = this.interruptedCompactions.get(id);
      if (prior) {
        // 启动失败清掉了错峰计时器；复用首次身份和记录号，解析中的申请由原恢复者完成。
        if (prior.standalone) { planned.add(id); index = this.deferCompaction(id, index); }
        continue;
      }
      const entry = this.guarded(id, () => {
        const record = store.readCompaction(id) as CompactionRecord | undefined;
        if (!record || !pendingInject(record) || mailbox.hasOutstanding(id) || mailbox.hasBlockedDelivery(id)) return;
        return { same: this.identity(id), recordId: record.id, original: record, standalone: true };
      });
      if (!entry) continue;
      planned.add(id);
      this.interruptedCompactions.set(id, entry);
      index = this.deferCompaction(id, index);
    }
    // 没有开轮的首条消息不能凭旧状态点虚构中断回合。
    const entries = p.dots.takeInflight((rec, id) => rec.phase !== 'waiting-user' && !planned.has(id) && !!this.guarded(id, () => !mailbox.blocksOrdinary(id) && this.legacy.take(id)))
      .filter(({ id }) => this.guarded(id, () => !store.get(id) && !mailbox.opening(id)));
    for (const item of store.inflight() ?? []) {
      const id = item.sessionId;
      if (mailbox.blocksOrdinary(id) || planned.has(id)) continue;
      this.guarded(id, () => {
        const row = store.get(id);
        if (!row || row.account.machine !== 'local' || row.kind !== 'chat' || row.ephemeral) return;
        if (!this.allowed(id) || row.requests?.length || p.prompt(id) || mailbox.hasBlockedDelivery(id) || sessionEntry(p.store?.state.deleted, id)) return;
        entries.push({ id, cwd: row.cwd, at: row.lastActiveAt, phase: item.tool ? 'tool-running' : 'generating' });
      });
    }
    for (const [id, rec] of Object.entries(p.dots.allInflight?.() ?? {})) {
      if (rec.phase === 'waiting-user' && rec.cwd && !mailbox.blocksOrdinary(id)) p.cwdOf.set(id, rec.cwd);
    }
    for (const { id, cwd, phase } of entries) this.guarded(id, () => {
      if (this.closed || planned.has(id) || this.busy(id) || !this.allowed(id)) return;
      p.cwdOf.set(id, cwd);
      const flow = this.host.flow(id);
      const stop = p.stops?.get(id);
      const plan = recoveryPlan({ phase, vm: false, queue: 'empty', deleted: !!sessionEntry(p.store?.state.deleted, id),
        compacting: flow.quota, handingOff: flow.handoff, switching: flow.switching,
        draining: this.drains.isDraining(id), holding: this.drains.isHolding(id), stop: stop?.state, stopError: !!stop?.error,
        unavailable: !flow.quota && p.unavailable(id), missingCwd: !p.dirExists(cwd), missingConfig: !p.resolveConfig && !p.sessionStore.configOf(id) });
      if (plan.action === 'mark-unread') p.dots.markUnread(id);
      if (plan.action === 'interrupted-stop') this.fallbackInterrupted(id, 'restart');
      if (plan.action !== 'resume') return;
      planned.add(id);
      const expectedTurn = store.inflightTurnId(id);
      const same = index ? this.identity(id, !expectedTurn) : undefined;
      index = this.deferResume(id, index, async () => {
        if (same && !same()) return;
        const live = recoveryPlan({ phase, expectedTurn, currentTurn: store.inflightTurnId(id), queue: 'empty', vm: false,
          prompt: p.prompt(id), switching: p.switching(id), stop: p.stops?.get(id)?.state });
        if (live.action === 'resume') await this.resumeSession(id, live.phase, 'restart', { cwd });
      });
    });
    // 普通压缩已落盘但尚未开轮，没有中断回合或纯重启许可负责加载会话。
    for (const [id, route] of this.startupRoutes) {
      if (planned.has(id) || route !== 'ready' || !this.guarded(id, () => !mailbox.blocksOrdinary(id) && mailbox.holdReasons(id).includes('compact')) || this.busy(id)) continue;
      if (!this.interruptedCompactions.has(id)) {
        const same = this.guarded(id, () => this.identity(id));
        if (!same) continue;
        this.interruptedCompactions.set(id, { same });
      }
      index = this.deferCompaction(id, index);
    }
    return index;
  }

  private readonly interruptedCompactions = new Map<string, {
    same: () => boolean; recordId?: string; original?: CompactionRecord; resolving?: boolean; standalone?: boolean;
  }>();

  // 解扣重排仍须核验首次登记的身份，不能提前释放 identity 持有的停止记录版本。
  protected override retire(id: string) {
    if (!this.interruptedCompactions.has(id)) super.retire(id);
  }

  deferCompaction(id: string, index = this.pendingResume.size + 1) {
    const entry = this.interruptedCompactions.get(id);
    if (!entry || entry.resolving || this.closed || this.busy(id)) return index;
    const p = this.p;
    const { store, mailbox } = p.dual.local;
    const pending = () => {
      const record = store.readCompaction(id) as CompactionRecord | undefined;
      if (entry.standalone) {
        return pendingInject(record) && isDeepStrictEqual(entry.original, record) && !mailbox.hasOutstanding(id) && !mailbox.hasBlockedDelivery(id)
          ? record : undefined;
      }
      return record && record.origin !== 'quota' && mailbox.holdReasons(id).includes('compact') ? record : undefined;
    };
    const record = this.guarded(id, () => entry.same() ? pending() : undefined);
    if (!record || (entry.recordId !== undefined && record.id !== entry.recordId)) {
      if (this.interruptedCompactions.get(id) === entry) this.interruptedCompactions.delete(id);
      this.retire(id);
      return index;
    }
    const permit = this.guarded(id, () => this.legacyTicket(id));
    if (!permit) return index;
    entry.recordId = record.id;
    const waitForRelease = () => {
      if (this.isDeliveryIdle(id)) return false;
      // 仅压缩待办没有 runner、队列或局部闸门。占用时登记到 flows，最后解扣仍走 onReleased。
      if (entry.standalone && (this.drains.holdingForRestart || this.drains.draining)) {
        this.guarded(id, () => this.drains.syncFlowHolds(id, false));
      }
      return true;
    };
    if (waitForRelease()) return index;
    return this.deferResume(id, index, async () => {
      // 查历史模型期间解扣不能重复排期；仍被占用时由最后一次解扣重排原记录。
      let waiting = false;
      const ready = () => {
        if (this.interruptedCompactions.get(id) !== entry || mailbox.blocksOrdinary(id) || !permit() || !entry.same()) return;
        if (waitForRelease()) { waiting = true; return; }
        const row = store.get(id);
        if (!row || row.kind !== 'chat' || row.ephemeral || row.account.machine !== 'local' || !isMainEngineId(row.account.type) ||
            p.runners.has(id) || p.stops?.get(id) || p.prompt(id) || row.requests?.length || p.purging(id) ||
            store.hasAnyInflight(id) || mailbox.hasBlockedDelivery(id) || sessionEntry(p.store?.state.deleted, id) ||
            pending()?.id !== record.id || p.unavailable(id) || !p.dirExists(row.cwd) ||
            !p.matches(id, { ...row.account, engine: row.account.type, cwd: row.cwd, isNew: false })) return;
        return row;
      };
      entry.resolving = true;
      try {
        const row = ready();
        if (!row) return;
        if (entry.standalone && !p.admitCompactWork) {
          p.error(id, '压缩待办缺少恢复入口，原记录已保留');
          return;
        }
        let config = p.sessionStore.configOf(id);
        if (!config) {
          try { config = await p.resolveConfig?.(id, row.cwd) ?? null; }
          catch (error) {
            // 仅等待中新增的占用可触发重排，读取失败仍交给后台恢复统一处理。
            waiting = !this.closed && this.interruptedCompactions.get(id) === entry && waitForRelease();
            throw error;
          }
          if (!ready()) return;
        }
        if (entry.standalone) {
          // 不把 ready 闭包交给异步执行方；原登记在本次申请结束后即失效。
          if (!ready()) return;
          if (!config || !p.admitCompactWork?.(id, record.id, row.cwd, config)) {
            p.error(id, '压缩待办未获接管，原记录已保留');
          }
          return;
        }
        if (config) p.acquire(id, row.cwd, config).start();
      } finally {
        entry.resolving = false;
        if (!waiting && this.interruptedCompactions.get(id) === entry) this.interruptedCompactions.delete(id);
      }
    });
  }

  private deferResume(id: string, index: number, resume: 'staggered' | (() => void | Promise<void>)) {
    if (this.closed || this.busy(id)) return index;
    const permit = this.guarded(id, () => this.legacyTicket(id));
    if (!permit) return index;
    const run = async () => {
      if (this.closed || this.p.dual.local.mailbox.blocksOrdinary(id)) {
        this.interruptedCompactions.delete(id);
        this.retire(id);
        return;
      }
      try {
        // 用户提前放行后路由已撤销，迟到的错峰回调只核销原路由，不替新回合签票。
        if (resume === 'staggered') this.p.dual.local.mailbox.allowSession(id, resume, permit);
        else if (permit()) await resume();
      }
      catch (error) {
        if (this.closed) return;
        this.backgroundFailure(id, error);
        if (!this.p.dual.local.mailbox.blocksOrdinary(id)) this.p.error(id, error instanceof Error ? error.message : '恢复会话失败');
      } finally { this.retire(id); }
    };
    if (!index) void run();
    else {
      const timer = setTimeout(() => {
        if (this.pendingResume.get(id) !== timer) return;
        this.pendingResume.delete(id);
        void run();
      }, resumeAt(0, index));
      timer.unref?.();
      this.pendingResume.set(id, timer);
    }
    return index + 1;
  }

  reconcileGhostSessions() {
    const p = this.p;
    if (!p.store || typeof p.sessions?.locateSync !== 'function') return;
    const st = p.store.state;
    const candidates = new Set([...Object.keys(st.stops), ...Object.keys(st.autoPinned)]);
    const locate = p.sessions.locateSync.bind(p.sessions);
    for (const id of candidates) this.guarded(id, () => {
      if (this.closed || sessionEntry(st.deleted, id) || this.busy(id) || !this.allowed(id) || this.host.flow(id).quota || !p.sessionStore.knownEngineId(id) || p.protectedGhost(id)) return;
      const cwd = st.autoPinned[id]?.cwd ?? st.stops[id]?.cwd;
      if (cwd && !p.dirExists(cwd)) return;
      let accountDir: string | null;
      try { accountDir = p.accountDir(id); } catch { return; }
      if (!locate(id, cwd, accountDir)) p.forgetGhost(id, cwd);
    });
  }
}
