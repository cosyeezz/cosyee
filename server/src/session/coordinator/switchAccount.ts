import { familyForBackend, isMainEngineId, type AppliedSettings, type Effort, type HandoffPref, type QuotaCompactSnapshot, type ServerMsg, type SessionConfig } from '@cosyee/shared';
import type { AccountUseLease } from '../../accounts/account-purge.js';
import type { AccountKey } from '../../accounts/database.js';
import type { AccountSwitchLog } from '../../accounts/switchLog.js';
import type { DualApplication } from '../../engine/host/application.js';
import type { V2MainEngine } from '../../engine/host/mainEngine.js';
import type { RecordData } from '../../engine/runtime/store.js';
import { ADAPTER_DECLARATIONS, storageFor } from '../../engine/adapters/declarations.js';
import type { EngineId } from '../../engine/types.js';
import { migrateSession as migrateCodexSession } from '../../engine/host/migrateCodex.js';
import type { StopStore } from '../../stops.js';
import type { SessionEngineBinding, SessionStore } from '../store.js';
import type { createCoordinator } from './index.js';
import { resumePhaseOf, type ResumePhase } from './recovery.js';
import type { DrainPorts } from './drain.js';

/** 会话级账号切换状态事件 */
export interface AccountSwitchEvent {
  sessionId: string;
  state: 'waiting' | 'done' | 'failed' | 'cancelled';
  from?: string | null;
  to?: string;
  phase?: string;
  error?: string;
  forced?: boolean;
}

/** 单会话切换账号返回结果 */
export type SwitchAccountResult = { ok: true } | { ok: false; error: string; code: 400 | 404 | 409 | 410 };

export const ACCOUNT_UNAVAILABLE = '会话账号不可用，请重新选择账号';

export function separateAccount(engine: EngineId): engine is Exclude<EngineId, 'claude'> {
  return ADAPTER_DECLARATIONS[engine].directory !== 'bound';
}

export interface SwitchPorts {
  coordinator: ReturnType<typeof createCoordinator>;
  accounts?: { boundAccount?(id: string): string | null; validateTarget?(target: string): SwitchAccountResult };
  engineLoggedIn?(engine: Exclude<EngineId, 'claude'>, account: string): boolean;
  engineAccount?(engine: Exclude<EngineId, 'claude'>, account: string): { id: string; dir: string | null } | null;
  useAccount?(key: AccountKey): AccountUseLease | null;
  knownBinding(id: string): SessionEngineBinding;
  engineIdOf(id: string): EngineId;
  sessionAccount(id: string): { id: string } | null | undefined;
  sessionConfigOf(id: string): SessionConfig | null;
  validateEngineChoice(engine: EngineId, target: string, model: string | undefined, id: string, effort?: Effort, previous?: string): SwitchAccountResult;
  applyModelToSession(id: string, target: string, model: string, effort?: Effort): void;
  alignConfigToAccount(id: string, target: string): void;
  sessionStore: Pick<SessionStore, 'configOf' | 'setConfig' | 'bind' | 'unbind' | 'idle'>;
  dual: DualApplication;
  runners: Map<string, V2MainEngine>;
  cwdOf: Map<string, string>;
  stops?: Pick<StopStore, 'get'>;
  dots: ReturnType<DrainPorts['dots']> & { markUnread(id: string): void };
  settingsCache: Map<string, AppliedSettings>;
  switchLog?: Pick<AccountSwitchLog, 'append'>;
  sessions: { findCwd(id: string): Promise<string | null> };
  store?: { idle(): Promise<void> };
  shuttingDown: boolean;
  now(): number;
  hasPendingPrompt(id: string): boolean;
  awaitRunnerExit(id: string): Promise<void>;
  clearSessionAccountCache(id: string): void;
  copyAgyConversation(src: string, dst: string, nativeId: string): void;
  createEngine(id: string, cwd: string, isNew: boolean, config: SessionConfig, probe: boolean): V2MainEngine;
  quotaCancelled(id: string): boolean;
  isQuotaCompactActive(id: string): boolean;
  interruptSession(id: string): boolean;
  wakeHandoff(id: string): void;
  handoffSession(id: string, pref: HandoffPref, opts: { record: false }): Promise<SwitchAccountResult>;
  emitAccountSwitch(event: AccountSwitchEvent): void;
  emit(id: string, message: ServerMsg): void;
  broadcast(message: ServerMsg): void;
  changed(id: string, cwd?: string): void;
}

export class SwitchAccount {
  constructor(private readonly p: SwitchPorts) {}

  recover() {
    const { coordinator, sessionStore } = this.p;
    const intents = coordinator.recovery.recoveryIntents<{ from: string; target: string; model?: string; effort?: Effort }>('switch');
    for (const { session: id, data } of intents) {
      try { coordinator.recovery.takeOperation('switch', id, () => {
        const row = this.p.dual.local.store.get(id);
        if (!row) return;
        const { type, accountId } = row.account;
        if (accountId !== data.from && accountId !== data.target) {
          coordinator.takeFlow(id, 'switch');
          return;
        }
        if (!isMainEngineId(type)) return;
        if (separateAccount(type)) sessionStore.bind(id, { ...this.p.knownBinding(id), engine: type, accountId });
        else sessionStore.bind(id, { engine: type, accountId });
        const config = sessionStore.configOf(id);
        if (config && accountId === data.target && data.model) {
          sessionStore.setConfig(id, { ...config, model: data.model, effort: data.effort ?? config.effort });
        }
        const task = this.finishSwitchIntent(id, accountId);
        coordinator.takeFlow(id, 'switch');
        return task;
      }); } catch (error) { coordinator.recovery.isolate(id, error, () => this.p.dots.markUnread(id)); }
    }
  }

  private finishSwitchIntent(id: string, account: string) {
    const store = this.p.dual.local.store;
    // 绑定异步写入，等待期间可能已有下一次切换。
    const intent = store.intents('switch', id)[0];
    if (!intent) return;
    return Promise.resolve(this.p.sessionStore.idle() ?? this.p.store?.idle()).then(() => {
      if (this.p.shuttingDown || store.get(id)?.account.accountId !== account) return;
      if (store.intents('switch', id)[0]?.step === intent.step) store.finishIntent(id, 'switch');
    }).catch(error => this.p.coordinator.recovery.backgroundFailure(id, error));
  }
  /** 加载期暂存引擎配置，成功后写入并广播一次，失败丢弃。 */
  readonly loading = new Map<string, { applied?: AppliedSettings }>();
  /** 当前进行中的单会话账号切换任务（同一会话串行） */
  readonly active = new Map<
    string,
    {
      from: string | null;
      to: string;
      since: number;
      stage: 'validating' | 'waiting' | 'switching';
      draining: boolean;
      wakeCompact?: () => void;
      cancelled: boolean;
      forced: boolean;
      committed: boolean;
      internal: boolean;
      promise: Promise<SwitchAccountResult>;
      /** 换号前的配置 */
      original?: SessionConfig;
      /** 换号途中用户改过的配置，失败退回时保留 */
      picked?: SessionConfig;
    }
  >();

  /** 换号途中记下用户改的配置，须在写入 configs 前调用。模型和强度只认用户改过的，换号写入的目标值不算 */
  notePicked(id: string, config: SessionConfig): void {
    const entry = this.active.get(id);
    if (!entry) return;
    const shown = this.p.sessionStore.configOf(id);
    const kept = entry.picked ?? entry.original ?? config;
    entry.picked = {
      ...config,
      model: config.model === shown?.model ? kept.model : config.model,
      effort: config.effort === shown?.effort ? kept.effort : config.effort,
    };
  }


  /**
   * 换号请求的同步校验（路由在返回 202 之前先调，错误才能以 400 回给调用方）：
   * 目标账号可用；给了 model 时它在目标账号可用（该账号不支持模型 X）；
   * run:true 只在会话有停止记录（额度停止 / 报错停下）且没在执行时允许。
   */
  validateAccountSwitch(
    id: string,
    target: string,
    opts: { model?: string; effort?: Effort; run?: boolean } = {},
  ): SwitchAccountResult {
    const decision = this.p.coordinator.admit(id, 'switch-account', { sameTarget: this.active.get(id)?.to === target, run: opts.run });
    if (decision.action === 'reject') return { ok: false, error: decision.error, code: decision.error === '会话正在执行中，无法直接执行' ? 400 : 409 };
    return decision.action === 'join' ? { ok: true } : this.checkAccountSwitch(id, target, opts);
  }

  private checkAccountSwitch(id: string, target: string, opts: { model?: string; effort?: Effort; run?: boolean }): SwitchAccountResult {
    const engine = this.p.engineIdOf(id);
    const current = this.p.sessionConfigOf(id);
    const valid = this.p.validateEngineChoice(engine, target, opts.model, id, opts.effort, current?.model ?? undefined);
    if (!valid.ok) return valid;
    if (opts.run === true) {
      const stop = this.p.stops?.get(id);
      if (!stop || stop.state === 'retrying') return { ok: false, error: '会话没有可重试的停止记录，无法直接执行', code: 400 };
    }
    return { ok: true };
  }

  start(
    id: string,
    target: string,
    opts: { force?: boolean; run?: boolean; model?: string; effort?: Effort },
    quota?: QuotaCompactSnapshot,
    loadSession = true,
    organizing = false,
    accepted = false,
  ): Promise<SwitchAccountResult> {
    if (!quota && !organizing && !accepted) {
      const valid = this.validateAccountSwitch(id, target, opts);
      if (!valid.ok) return Promise.resolve(valid);
    }
    const existing = this.active.get(id);
    if (existing) {
      if (existing.to === target) {
        if (opts.force) {
          this.forceSessionSwitch(id);
        }
        return existing.promise;
      }
      return Promise.resolve({ ok: false, error: '该会话正在切换账号', code: 409 });
    }

    let resolvePromise!: (res: SwitchAccountResult) => void;
    const promise = new Promise<SwitchAccountResult>((resolve) => {
      resolvePromise = resolve;
    });
    const entry = {
      from: null as string | null,
      to: target,
      since: this.p.now(),
      stage: 'validating' as 'validating' | 'waiting' | 'switching',
      draining: false,
      wakeCompact: undefined as (() => void) | undefined,
      cancelled: false,
      forced: opts.force === true,
      committed: false,
      internal: !!quota || organizing,
      promise,
      original: undefined as SessionConfig | undefined,
      picked: undefined as SessionConfig | undefined,
    };
    this.active.set(id, entry);
    let fallback = false;
    let forced = false;
    const run = async (): Promise<SwitchAccountResult> => {
      const validate = (): SwitchAccountResult => {
        if (!quota) return this.checkAccountSwitch(id, target, opts);
        const engine = this.p.engineIdOf(id);
        if (separateAccount(engine) && this.p.engineLoggedIn && !this.p.engineLoggedIn(engine, target)) {
          return { ok: false, error: '账号已停用或未登录', code: 400 };
        }
        const current = this.p.sessionConfigOf(id);
        return this.p.validateEngineChoice(engine, target, opts.model, id, opts.effort, current?.model ?? undefined);
      };

      const binding = this.p.knownBinding(id);
      const native = binding && separateAccount(binding.engine) ? binding : undefined;
      const engine = native?.engine ?? 'claude';
      const family = familyForBackend(engine);
      const prevBound = native ? native.accountId : this.p.accounts?.boundAccount?.(id) ?? null;
      const from = quota ? (quota.phase === 'switching-out' ? quota.originalAccount : quota.target.account)
        : this.p.runners.get(id)?.accountId ?? prevBound ?? this.p.sessionAccount(id)?.id ?? '';
      entry.from = from || null;
      // 先通知受理；目录验证结束前仍处于 validating，强制只登记。
      if (from !== target) {
        const phase = this.p.runners.get(id)?.phase;
        this.p.emitAccountSwitch({ sessionId: id, state: 'waiting', from, to: target, ...(phase ? { phase } : {}) });
      }

      const saved = this.p.sessionStore.configOf(id);
      const previous = native ? saved ?? this.p.runners.get(id)?.config ?? quota?.originalConfig : undefined;
      entry.original = previous ?? saved ?? undefined;
      const bind = () => {
        if (native) this.p.sessionStore.bind(id, { ...this.p.knownBinding(id)!, accountId: target });
        else this.p.sessionStore.bind(id, { engine: 'claude', accountId: target });
      };
      const applyConfig = (): void => {
        // 反向切换由 restoreQuotaCompact 完整写回，避免夹取强度、重复广播。
        if (quota?.phase === 'switching-back') return;
        if (native) {
          if (previous) this.p.applyModelToSession(id, target, opts.model ?? previous.model, opts.effort);
          return;
        }
        // 模型配置跟着账号走：给了 model 就显式应用，否则旧账号专属的模型别名在新账号不存在时对齐
        if (opts.model !== undefined) this.p.applyModelToSession(id, target, opts.model, opts.effort);
        else this.p.alignConfigToAccount(id, target);
      };
      const runStop = opts.run ? this.p.stops?.get(id) : null;
      const maybeRun = (): void => {
        if (runStop && runStop.state !== 'retrying') void this.p.coordinator.retry.execute(id, runStop).catch(() => {});
      };

      let drainStarted = false;
      const releaseDrain = (release: boolean) => {
        if (!entry.draining) return;
        entry.draining = false;
        this.p.coordinator.cancelSessionDrain(id, { release });
      };
      let bindWritten = false;
      let runtimeMoved = false;
      /** 换号前的会话记录，失败时按它还原模型和强度 */
      let recorded: RecordData | undefined;
      let restored = false;
      let sourceUse: AccountUseLease | null = null;
      let targetUse: AccountUseLease | null = null;
      let rebindOnly = false;
      let canHandoff = false;
      let failure = '账号不可用或会话迁移失败';
      const acquire = (account: string) => (family && this.p.useAccount?.({ family, id: account })) || null;
      const checkUse = () => {
        if (this.p.shuttingDown || entry.cancelled) throw new Error('已取消切换');
        if (!this.p.useAccount) return;
        const latest = this.p.knownBinding(id);
        const bound = native ? latest?.accountId : this.p.accounts?.boundAccount?.(id);
        if ((latest?.engine ?? 'claude') !== engine ||
            (native && latest?.nativeId !== native.nativeId) ||
            ((native || this.p.accounts?.boundAccount) && bound !== (bindWritten ? target : prevBound))) {
          throw new Error(ACCOUNT_UNAVAILABLE);
        }
        for (const account of sourceUse ? [from, target] : [target]) {
          const probe = acquire(account);
          if (!probe) throw new Error(ACCOUNT_UNAVAILABLE);
          probe.release();
        }
        if (separateAccount(engine) && this.p.engineAccount?.(engine, target)?.id !== target) throw new Error(ACCOUNT_UNAVAILABLE);
      };

      try {
        this.p.coordinator.syncFlowHolds(id);
        if (!from) return { ok: false, error: '原账号不可用', code: 410 };
        if (!this.p.useAccount) {
          const valid = validate();
          if (!valid.ok) return valid;
        } else {
          if (prevBound && prevBound !== from) return { ok: false, error: ACCOUNT_UNAVAILABLE, code: 409 };
          targetUse = acquire(target);
          if (!targetUse) return { ok: false, error: ACCOUNT_UNAVAILABLE, code: 409 };
          if (from !== target) {
            sourceUse = acquire(from);
            // 仅用户显式改绑可跳过已失效来源。不得迁移旧目录、交接或恢复旧进程。
            rebindOnly = !sourceUse;
            const automatic = opts.run && this.p.stops?.get(id)?.onReset === 'switch';
            if (rebindOnly && (quota || automatic || prevBound !== from)) return { ok: false, error: ACCOUNT_UNAVAILABLE, code: 409 };
          }
          const valid = validate();
          if (!valid.ok) return valid;
        }
        let cwd = this.p.cwdOf.get(id) ?? this.p.runners.get(id)?.cwd;
        if (!cwd && this.p.sessions?.findCwd) {
          try {
            cwd = (await this.p.sessions.findCwd(id)) ?? undefined;
          } catch { /* ignore */ }
        }
        if (!cwd && !this.p.runners.has(id)) {
          return { ok: false, error: '会话不存在', code: 404 };
        }
        if (cwd) this.p.cwdOf.set(id, cwd);

        if (entry.cancelled) {
          return { ok: false, error: '已取消切换', code: 409 };
        }

        // 与当前实际账号相同：只改绑定 / 配置，不排空
        checkUse();
        if (from === target) {
          const valid = validate();
          if (!valid.ok) return valid;
          bind();
          bindWritten = true;
          checkUse();
          applyConfig();
          this.p.changed(id, cwd);
          entry.committed = true;
          // 同账号不排空，提交时就是最后一次解扣。
          this.p.coordinator.syncFlowHolds(id, !quota);
          maybeRun();
          return { ok: true };
        }

        entry.stage = 'waiting';
        const journal = this.p.dual.local.store;
        if (journal.get(id)) journal.intent(id, 'switch', 'drain', { from, target, model: opts.model, effort: opts.effort, quota });
        drainStarted = entry.draining = true;
        const outcome = await this.p.coordinator.drainSession(id, { reason: 'account', force: opts.force || entry.forced });

        // 原生压缩进度可能比回合结束晚，甚至已没有运行器。
        while (outcome !== 'cancelled' && !entry.cancelled && !this.p.shuttingDown &&
          this.p.coordinator.occupants(id, false).includes('native-compact')) {
          await new Promise<void>(resolve => { entry.wakeCompact = resolve; });
          entry.wakeCompact = undefined;
        }
        if (outcome === 'cancelled' || entry.cancelled || this.p.shuttingDown) {
          return { ok: false, error: '已取消切换', code: 409 };
        }

        checkUse();
        const uncertain = !quota && this.p.coordinator.occupants(id).includes('unknown');
        const recheck = uncertain ? { ok: false, code: 409 as const, error: '上次投递尚未确认，暂时无法切换账号' }
          : native || quota ? validate() : this.p.accounts!.validateTarget?.(target);
        if (recheck && !recheck.ok) {
          const code: 400 | 404 | 409 | 410 = recheck.code === 404 ? 410 : recheck.code;
          // 尚未迁移或写绑定，复验失败无需重启补写。
          if (journal.intents('switch', id)[0]?.step === 'drain') journal.finishIntent(id, 'switch');
          drainStarted = false;
          return { ok: false, error: recheck.error, code };
        }

        entry.stage = 'switching';
        const prevPhase =
          (outcome === 'forced' ? this.p.dots.getInflight(id)?.phase : null) ??
          this.p.runners.get(id)?.phase ??
          this.p.dots.getInflight(id)?.phase ??
          null;
        const hasPrompt = outcome === 'waiting-user' || this.p.hasPendingPrompt(id);

        await this.p.awaitRunnerExit(id);
        checkUse();
        if (!validate().ok) throw new Error(ACCOUNT_UNAVAILABLE);
        this.p.clearSessionAccountCache(id);

        const latest = this.p.knownBinding(id);
        if (native && !rebindOnly && (!previous || !latest?.nativeId)) throw new Error('缺少原生会话或配置');
        this.loading.set(id, {});
        const dual = this.p.dual;
        if (dual.local.store.get(id)) {
          if (rebindOnly) throw new Error(ACCOUNT_UNAVAILABLE);
          journal.intent(id, 'switch', 'migrate', { from, target, model: opts.model, effort: opts.effort, quota });
          recorded = dual.local.store.get(id);
          await dual.switchAccount(id, from, target);
          runtimeMoved = true;
          checkUse();
        } else if (!rebindOnly && latest?.nativeId && storageFor(latest.engine)?.kind === 'thread') {
          const copied = await migrateCodexSession({ sessionId: latest.nativeId, cwd: cwd ?? '', fromAccountId: from, toAccountId: target });
          if (!copied.ok) {
            // 迁移器只有文本原因，只识别确定的缺失记录，不透传任何原文。
            if (copied.reason === `源账号 ${from} 中找不到 Codex rollout 文件 (${latest.nativeId})`) {
              failure = '未找到 Codex 会话记录';
            }
            throw new Error(failure);
          }
        }
        if (!rebindOnly && latest?.nativeId && separateAccount(latest.engine) && storageFor(latest.engine)?.kind === 'session') {
          const src = this.p.engineAccount?.(latest.engine, from)?.dir;
          const dst = this.p.engineAccount?.(latest.engine, target)?.dir;
          if (!src || !dst) throw new Error('账号目录不可用');
          checkUse();
          canHandoff = true;
          try {
            this.p.copyAgyConversation(src, dst, latest.nativeId);
          } catch (error) {
            if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') failure = '复制 Agy 会话记录所需的文件或目录不存在';
            throw new Error(failure);
          }
        }
        checkUse();
        if (!validate().ok) throw new Error(ACCOUNT_UNAVAILABLE);
        bind();
        bindWritten = true;
        checkUse();
        if (!rebindOnly && native && previous && cwd && latest?.nativeId && loadSession && (!quota || !this.p.quotaCancelled(id))) {
          const next = this.p.createEngine(id, cwd, false, { ...previous, model: opts.model ?? previous.model, effort: opts.effort ?? previous.effort }, true);
          this.p.runners.set(id, next);
          await next.loadSession?.({ allowDuringDrain: true });
          checkUse();
          // Agy 拒绝 set_model 时仍能加载会话，但 config 会保留实际模型。
          if (quota && storageFor(native.engine)?.kind === 'session' && next.config.model !== opts.model) {
            failure = 'Agy 未能切换到所选模型';
            throw new Error(failure);
          }
        }

        forced = Boolean(opts.force || entry.forced || outcome === 'forced');
        try {
          this.p.switchLog?.append({
            sessionId: id,
            at: this.p.now(),
            from,
            to: target,
            forced,
          });
        } catch { /* ignore */ }

        releaseDrain(false);
        drainStarted = false;

        // 换号成功：结束加载期，按最终值写一次宿主配置、广播一次
        const heldSettings = this.loading.get(id)?.applied;
        this.loading.delete(id);
        if (heldSettings) {
          this.p.settingsCache.set(id, { ...this.p.settingsCache.get(id), ...heldSettings });
          this.p.emit(id, { t: 'settings', sessionId: id, applied: heldSettings });
        }
        applyConfig();
        if (runtimeMoved) {
          await this.p.store?.idle();
          checkUse();
          journal.finishIntent(id, 'switch');
        }

        // 仍以 entry 串行化换号，但中断续跑预留前必须解除本次 switch。
        entry.committed = true;
        this.p.coordinator.syncFlowHolds(id, false);
        const phase: ResumePhase = hasPrompt ? 'waiting-user' : resumePhaseOf(outcome, prevPhase);
        if (!quota) await this.p.coordinator.recovery.resumeSession(id, phase, 'account', cwd ? { cwd } : undefined);
        checkUse();
        if (!quota && phase === 'deliver-only') dual.local.mailbox.wakeHead(id);

        // 账号变了：侧栏摘要里的 account / 配置要刷新（不依赖 HTTP 路由的同步 / 异步分支）
        this.p.changed(id, cwd);
        // 只有显式 run:true 才对停止记录里的原消息立即重试（空闲且没给 run 只改绑定）
        if (outcome === 'idle' && !hasPrompt) maybeRun();
        return { ok: true };
      } catch {
        entry.committed = false;
        this.p.coordinator.syncFlowHolds(id);
        if (runtimeMoved) {
          try {
            await this.p.awaitRunnerExit(id);
            this.p.dual.local.store.intent(id, 'switch', 'rollback', { from: target, target: from, model: previous?.model, effort: previous?.effort });
            await this.p.dual.switchAccount(id, target, from, recorded);
            restored = true;
          } catch {
            // 回滚也可能发生在排空已取消之后，重新持有直到核对绑定。
            entry.draining = false;
            this.p.coordinator.retainSwitch(id);
            failure = '账号切换未能安全还原，已暂停会话，请核对绑定';
            return { ok: false, error: failure, code: 409 };
          }
        }
        if (bindWritten) {
          try {
            if (native) {
              await this.p.awaitRunnerExit(id);
              this.p.sessionStore.bind(id, { ...this.p.knownBinding(id)!, accountId: from });
              bindWritten = false;
            } else if (prevBound) this.p.sessionStore.bind(id, { engine: 'claude', accountId: prevBound });
            else this.p.sessionStore.unbind(id, 'account');
            const { original, picked } = entry;
            let kept = picked ?? original;
            if (original && picked && (picked.model !== original.model || picked.effort !== original.effort)) {
              // 途中按目标账号的模型列表选的，原账号未必支持
              const valid = this.p.validateEngineChoice(engine, from, picked.model, id, picked.effort);
              if (!valid.ok) {
                kept = { ...picked, model: original.model, effort: original.effort };
                this.p.emit(id, { t: 'error', message: valid.error });
              }
            }
            const current = this.p.sessionStore.configOf(id);
            if (kept && (current?.model !== kept.model || current.effort !== kept.effort)) {
              this.p.sessionStore.setConfig(id, kept);
              // 目标账号上的新值可能已经推给界面
              this.p.broadcast({ t: 'session.config', sessionId: id, config: kept, account: from });
            }
          } catch {
            restored = false;
            entry.draining = false;
            this.p.coordinator.retainSwitch(id);
            failure = '账号切换未能安全还原，已暂停会话，请核对绑定';
            return { ok: false, error: failure, code: 409 };
          }
        }
        // 退回已完成：结束加载期，之后的交接兜底按正常路径同步配置
        this.loading.delete(id);
        releaseDrain(!quota && !rebindOnly);
        if (!quota && canHandoff && native && storageFor(native.engine)?.kind === 'session' && previous && drainStarted && entry.stage === 'switching') {
          try {
            checkUse();
            if (!validate().ok) throw new Error(ACCOUNT_UNAVAILABLE);
          } catch {
            return { ok: false, error: ACCOUNT_UNAVAILABLE, code: 409 };
          }
          fallback = true;
          this.active.delete(id);
          this.p.wakeHandoff(id);
          const { model, effort } = this.p.sessionStore.configOf(id) ?? previous;
          const organize = { account: from, model, effort };
          try {
            const result = await this.p.handoffSession(id, { organize, target: { account: target, model: opts.model ?? previous.model, effort: opts.effort ?? previous.effort } }, { record: false });
            if (result.ok) return result;
          } catch { /* 不回显后端异常 */ }
          finally { this.p.coordinator.syncFlowHolds(id); }
          return { ok: false, error: '会话交接失败', code: 409 };
        }
        return { ok: false, error: failure, code: 409 };
      } finally {
        releaseDrain(!quota && !rebindOnly);
        // 失败退回：暂存的目标值丢弃，不写不广播
        this.loading.delete(id);
        sourceUse?.release();
        targetUse?.release();
        if (restored || drainStarted && !bindWritten && !runtimeMoved) this.finishSwitchIntent(id, from);
      }
    };

    // 交接兜底成功也只表示交接已受理，换号本身仍是失败。
    const finish = (result: SwitchAccountResult) => {
      if (this.active.get(id) === entry) {
        this.active.delete(id);
        try {
          this.p.coordinator.syncFlowHolds(id, !quota);
          this.p.wakeHandoff(id);
          const recovery = this.p.coordinator.recovery;
          if (recovery.externalRecovery.has(id) || recovery.answeredPrompts.has(id)) recovery.releaseRecovery(id);
        } catch { console.warn('[switch] 换号收尾失败'); }
      }
      try {
        // 同账号成功只写绑定和配置，不曾发起切换，沿用目录通知。
        if (!result.ok || entry.from !== target) {
          this.p.emitAccountSwitch({ sessionId: id, from: entry.from, to: target, ...(entry.cancelled ? { state: 'cancelled' as const }
            : fallback ? { state: 'failed' as const, error: '迁移失败，改用交接' }
            : result.ok ? { state: 'done' as const, forced } : { state: 'failed' as const, error: result.error }) });
        }
      } catch { console.warn('[switch] 终态通知失败'); }
      resolvePromise(result);
    };
    void run().then(finish, () => finish({ ok: false, error: '账号不可用或会话迁移失败', code: 409 }));
    return promise;
  }

  /** 取消等待阶段的单会话账号切换，放行暂存消息到原账号 */
  cancelSessionSwitch(id: string): boolean {
    if (this.p.isQuotaCompactActive(id)) return this.p.interruptSession(id);
    const entry = this.active.get(id);
    if (!entry || entry.cancelled || entry.stage === 'switching') return false;
    entry.cancelled = true;
    entry.wakeCompact?.();
    if (entry.draining) {
      entry.draining = false;
      this.p.coordinator.cancelSessionDrain(id, { release: true });
    }
    return true;
  }

  /** 强制立即中断正在等待安全点的单会话切换（对全局切换等待中的会话也生效） */
  forceSessionSwitch(id: string): boolean {
    if (this.p.isQuotaCompactActive(id)) return false;
    const entry = this.active.get(id);
    if (entry && !entry.cancelled) {
      entry.forced = true;
      if (entry.draining) void this.p.coordinator.drainSession(id, { force: true, reason: 'account' });
      return true;
    }
    if (this.p.coordinator.switching(id)) {
      void this.p.coordinator.drainSession(id, { force: true, reason: 'account' });
      return true;
    }
    return false;
  }
}
