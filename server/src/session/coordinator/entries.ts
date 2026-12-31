import { createHash } from 'node:crypto';
import path from 'node:path';
import { formatMainDelegateNotification } from '../../delegate/notifications.js';
import { defaultMainEffort, hasAccountCatalog, mainModelPolicy, isSafeEffortValue, type DelegateNotification, type Effort, type SessionConfig } from '@cosyee/shared';
import type { Manager, PeerTurnStartParams } from '../../claude/manager.js';
import { isSafeId } from '../../engine/shared/pathIds.js';
import { effortAllowedForEngine, pickPiEffort } from '../../engine/validate.js';
import { isAcpEngine } from '../../engine/types.js';
import type { SessionMsgDelivery } from '../../collab/sessionMsg.js';
import { isExistingDir, normalizeDir, pathKey } from '../../paths.js';
import { proxyPending, waitProxyReady } from '../../proxy/runtime.js';
import { HttpError } from '../../workspaces.js';
import type { SessionEngineBinding } from '../store.js';
import { HANDOFF_DECISIONS_NOTE, HANDOFF_NOTES_COPIED_NOTE } from './handoffInstruction.js';
import { ACCOUNT_UNAVAILABLE } from './switchAccount.js';

export function createEntries(port: ReturnType<Manager['entryPorts']>) {
  const delivering = new Set<string>();
  return {
    /**
     * 绑定旧 Claude 会话的定时任务（新引擎）：在原会话里排一条无人值守消息。
     * 返回 unavailable 时确定没有投递。sent 时已交给会话（落库暂存或排队），release 归还账号占用。
     * 不新建、不改绑、不顺带绑定账号，沿用会话已保存的设置。
     */
    async scheduled(p: { sessionId: string; runId: string; text: string; accountId?: string; signal: AbortSignal }):
        Promise<{ state: 'sent'; accountId?: string; release(): void }
          | { state: 'unavailable'; cause: 'not-found' | 'account' | 'handoff' | 'switching' | 'unsettled'; reason?: string }> {
      const id = p.sessionId;
      port.validateMessageId(p.runId);
      const dual = isSafeId(id) ? port.dual : undefined;
      if (!dual || port.purging.has(id)) return { state: 'unavailable', cause: 'not-found' };
      const cwd = port.cwdOf.get(id) ?? (await port.sessions.findCwd(id));
      p.signal.throwIfAborted();
      if (!cwd) return { state: 'unavailable', cause: 'not-found' };
      let binding: SessionEngineBinding;
      try {
        binding = port.sessionStore.resolveExistingBinding(id, { cwd });
      } catch (error) {
        return { state: 'unavailable', cause: 'not-found', reason: error instanceof Error ? error.message : String(error) };
      }
      if (!hasAccountCatalog(binding.engine)) return { state: 'unavailable', cause: 'not-found' };
      const unavailable = () => {
        if (port.purging.has(id)) return 'not-found';
        if (port.activeHandoffs.has(id)) return 'handoff';
        if (port.activeAccountSwitches.has(id) || port.isQuotaCompactActive(id) || port.coordinator.isHolding(id) || port.coordinator.isDraining(id)) return 'switching';
        if (dual.local.mailbox.hasBlockedDelivery(id)) return 'unsettled';
        if (port.missingClaudeBinding(id)) return 'account';
      };
      const cause = unavailable();
      if (cause) return { state: 'unavailable', cause };
      const use = port.acquireAgentAccount('claude', p.accountId, id);
      if (use === null) return { state: 'unavailable', cause: 'account' };
      try {
        const config = await port.resolveConfig(id, cwd);
        p.signal.throwIfAborted();
        const changed = unavailable() ?? (use && port.invalidAccount(id, use) ? 'account' : undefined);
        if (changed) {
          use?.release();
          return { state: 'unavailable', cause: changed };
        }
        await port.send(id, cwd, p.text, config, { msgId: p.runId, mode: 'later', source: 'system', auto: true, preserveBinding: true, external: 'scheduled' });
      } catch (error) {
        use?.release();
        throw error;
      }
      return { state: 'sent', accountId: use?.accountId, release: () => use?.release() };
    },

    /**
     * 会话间消息投递（AgentAppend 的普通会话接收侧）：返回 'ok' 表示信箱已受理；
     * 'not_found' 表示目标会话不存在且没指定 cwd（永久失败）；'bad_cwd' 表示要新建但目录不可用。
     * createCwd 有值 = 目标不存在时按普通会话新建（不进 peerSessions / peers），新会话 id 由调用方先用 session_id 决定。
     * 其余异常（如写 stdin 失败）原样抛出，由信箱保留重试。同一 msgId 重复调用不产生重复轮次。
     */
    async session(p: SessionMsgDelivery & {
      /** 持久化定时任务使用 auto，并在查找目录期间响应取消。 */
      permissionMode?: 'auto';
      signal?: AbortSignal;
    }): Promise<'ok' | 'not_found' | 'bad_cwd' | 'bad_binding'> {
      port.validateId(p.toId);
      port.validateMessageId(p.msgId);
      const { bound } = p;
      if (bound !== undefined && (!bound || bound.engine !== 'pi' || typeof bound.accountId !== 'string' || !bound.accountId.trim() ||
          typeof bound.model !== 'string' || !bound.model.trim() || p.handoff !== undefined || p.handoffFrom !== undefined ||
          p.permissionMode !== undefined || (p.source && p.source !== 'peer'))) return 'bad_binding';
      if (bound && (typeof p.createCwd !== 'string' || !path.isAbsolute(p.createCwd) ||
          (process.platform === 'win32' && path.parse(p.createCwd).root.length < 3))) return 'bad_cwd';
      // 正文含发送方会话页脚；另外核对受信来源，不能只凭目标和消息编号唤醒。
      const opening = bound && { ...bound, fingerprint: createHash('sha256').update(JSON.stringify([
        p.toId, p.msgId, p.trigger?.by, p.trigger?.by === 'peer' ? p.trigger.machine : p.trigger?.by === 'tool' ? p.trigger.sessionId : undefined,
        p.sendFrom, pathKey(normalizeDir(p.createCwd!)), bound.engine, bound.accountId, bound.model, p.mode, p.text,
      ])).digest('hex') };
      const replay = (): 'ok' | 'bad_binding' | undefined => {
        const mailbox = port.dual.local.mailbox;
        const saved = mailbox.boundFingerprint(p.msgId);
        if (saved !== opening?.fingerprint) {
          if (saved !== undefined || mailbox.messageState(p.toId, p.msgId) !== 'absent') return 'bad_binding';
          return;
        }
        if (!port.replayExternal(p.toId, p.msgId)) return saved === undefined ? undefined : 'bad_binding';
        if (p.handoff && p.handoffFrom) port.handoffs.handoffDelivery(p.handoffFrom, p.msgId, p.toId);
        return 'ok';
      };
      let prior = replay();
      if (prior) return prior;
      let cwd = port.cwdOf.get(p.toId);
      if (!cwd) {
        cwd = await port.sessions.findCwd(p.toId) ?? undefined;
        if ((prior = replay())) return prior;
      }
      p.signal?.throwIfAborted();
      let explicit: SessionConfig | undefined;
      if (bound) {
        if (cwd || !port.canCreateBound(p.toId)) return 'bad_binding';
        const workspace = port.openWorkspace(p.createCwd);
        if (!workspace) return 'bad_cwd';
        // 模型查询会让出执行权；同号已受理优先，其他请求不能接管已有会话。
        explicit = await port.boundPiConfig(bound.accountId, bound.model);
        if ((prior = replay())) return prior;
        p.signal?.throwIfAborted();
        if (!explicit || !port.canCreateBound(p.toId)) return 'bad_binding';
        if (port.openWorkspace(p.createCwd) !== workspace) return 'bad_cwd';
        if (!port.bindPiOpening(p.toId, bound.accountId, explicit)) return 'bad_binding';
        cwd = workspace;
      }
      const creating = !!bound || (!cwd && typeof p.createCwd === 'string' && p.createCwd.trim() !== '');
      if (!cwd && !creating) {
        if (p.handoff && p.handoffFrom) port.handoffs.handoffDelivery(p.handoffFrom, p.msgId, p.toId, '新会话缺少工作目录');
        return 'not_found';
      }
      if (creating && !bound) {
        const target = normalizeDir(p.createCwd!);
        if (!isExistingDir(target)) {
          if (p.handoff && p.handoffFrom) port.handoffs.handoffDelivery(p.handoffFrom, p.msgId, p.toId, '新会话工作目录不可用');
          return 'bad_cwd';
        }
        cwd = target;
      }
      let config = explicit ?? (creating ? port.defaultFallbackConfig(p.toId) : port.sessionConfigOf(p.toId));
      if (!config) {
        // 只有异步读取历史模型才会让出执行权，需要再核对同号受理。
        config = await port.resolveConfig(p.toId, cwd!);
        if ((prior = replay())) return prior;
      }
      if (creating && p.handoff) {
        const engine = p.handoff.engine ?? (p.handoffFrom ? port.engineIdOf(p.handoffFrom) : 'claude');
        if (hasAccountCatalog(engine)) config = port.applyHandoffTarget(p.toId, p.handoff, config, !!port.useAccount || !!p.handoffFrom);
        else {
          if (port.hasModelLoader(engine)) await port.validateEngineModels(engine, [p.handoff]);
          if (port.engineLoggedIn && !port.engineLoggedIn(engine, p.handoff.account)) throw new HttpError(409, ACCOUNT_UNAVAILABLE);
          const policy = mainModelPolicy(engine);
          const fallback: Effort = policy.mode === 'extended' ? 'default' : defaultMainEffort(engine);
          const effort: Effort = policy.mode === 'dynamic'
            ? pickPiEffort(
              port.engineModelMeta(engine, p.handoff.account, p.handoff.model),
              isSafeEffortValue(p.handoff.effort) ? p.handoff.effort : undefined,
            )
            : isAcpEngine(engine) ? port.acpEffort(engine, p.handoff.account, p.handoff.model, p.handoff.effort)
              : (p.handoff.effort && effortAllowedForEngine(engine, p.handoff.effort) ? p.handoff.effort : fallback);
          config = { engine, model: p.handoff.model, effort };
          port.validateSessionConfig(p.toId, config, true, p.handoff.account);
        }
      }
      if (p.permissionMode) config = { ...config, permissionMode: p.permissionMode };
      if (creating && p.handoff) {
        const copied = port.copyNotes(p.handoffFrom, p.toId, cwd!);
        // 直接交接原文已含完整纪要；仍复制独立文件，但不再附加旧提示或重复正文。
        const record = p.handoffFrom && port.activeHandoffs.get(p.handoffFrom)?.record;
        const direct = record && record.direct && record.targetS === p.toId && record.messageId === p.msgId;
        if (!direct) port.queueInitNote(p.toId, copied ? HANDOFF_NOTES_COPIED_NOTE : HANDOFF_DECISIONS_NOTE);
        if (!direct && !copied && p.handoffFrom) {
          const fallback = port.handoffNotesText(p.handoffFrom);
          if (fallback) port.queueInitNote(p.toId, fallback);
        }
      }
      p.signal?.throwIfAborted();
      const result = await port.send(p.toId, cwd!, p.text, config, {
        isNew: creating, bound: opening,
        msgId: p.msgId,
        mode: p.mode,
        source: p.source ?? 'peer', external: 'session',
        trigger: p.trigger ?? (p.handoffFrom ? { by: 'tool', sessionId: p.handoffFrom } : { by: 'system', reason: 'notification' }),
      }).catch(error => {
        if (bound) port.releaseUnacceptedOpening(p.toId, p.msgId, bound.accountId);
        throw error;
      });
      if (result?.duplicate) {
        if (p.handoff && p.handoffFrom) port.handoffs.handoffDelivery(p.handoffFrom, p.msgId, p.toId);
        return 'ok';
      }
      if (creating) {
        await port.handoffs.created(p.handoff ? 'handoff' : 'send', p.handoff ? p.handoffFrom : p.sendFrom,
          p.toId, p.msgId, cwd!, p.text);
      }
      return 'ok';
    },

    /** B 侧执行器入口：启动或排队一轮跨机会话任务 */
    async peer(params: PeerTurnStartParams): Promise<void> {
      port.validateId(params.sessionId);
      port.validateMessageId(params.msgId);
      if (port.replayExternal(params.sessionId, params.msgId)) return;
      if (typeof params.cwd !== 'string' || !params.cwd) throw new Error('cwd 不能为空');
      if (typeof params.text !== 'string' || params.text.trim() === '') throw new Error('消息不能为空');
      const id = params.sessionId;
      const cwd = normalizeDir(params.cwd);
      const config = params.isNew ? params.config : await port.resolveConfig(id, cwd);
      if (!params.isNew && port.replayExternal(id, params.msgId)) return;
      port.validateSessionConfig(id, config, !!params.isNew);
      port.requireSessionBinding(id);
      port.peerSessions.add(id);
      port.recordPeer(id, cwd, params.peer);
      await port.send(id, cwd, params.text, config, {
        isNew: params.isNew,
        msgId: params.msgId,
        mode: 'later',
        source: 'peer', machine: params.peer.machine, external: 'peer',
      });
    },

    async delegate(id: string, n: DelegateNotification, opts: { allowSpawn: boolean }): Promise<boolean> {
      const jobs = port.delegateJobs.get(id);
      const blocked = () => port.controlledOwner(id) || port.purging.has(id) || port.activeAccountSwitches.has(id) || port.activeHandoffs.has(id) || port.shuttingDown || port.coordinator.isDraining(id) ||
        port.coordinator.isHolding(id) || port.isQuotaCompactActive(id);
      if (blocked()) return false;
      const messageId = n.resultId;
      const key = `${id}:${messageId}`;
      let mine = false;
      try {
        let cwd = port.cwdOf.get(id);
        if (!cwd && port.sessions?.findCwd) {
          try {
            cwd = (await port.sessions.findCwd(id)) ?? undefined;
            if (cwd) port.cwdOf.set(id, cwd);
          } catch { /* ignore */ }
        }
        if (!cwd) {
          console.warn(`[manager] 委派任务完成但不知道会话 ${id.slice(0, 8)} 的工作目录，通知保留待重发`);
          return false;
        }
        if (proxyPending()) await waitProxyReady();
        // 目录查询或代理等待期间可能已进入交接、补投成功或删除会话。
        if (blocked() || port.delegateJobs.get(id) !== jobs) return false;
        if (jobs && !jobs.hasPendingNotification(n)) return true;
        // 另一次调用正在投这一条，补发可以接着投后面的
        if (delivering.has(key)) return true;
        let runner = port.runners.get(id);
        const allowSpawn = opts.allowSpawn;
        const engine = port.engineIdOf(id), binding = port.deliveryAccount(id, engine);
        if (!binding || (!runner && !allowSpawn)) return false;
        delivering.add(key);
        mine = true;
        let config: SessionConfig;
        for (;;) {
          const account = runner?.accountId;
          if (runner) {
            if (!runner.alive || runner.exited) return false;
            port.checkRunnerAccount(id, runner);
          }
          config = await port.resolveConfig(id, cwd);
          if (blocked() || port.delegateJobs.get(id) !== jobs || opts.allowSpawn !== allowSpawn ||
              port.engineIdOf(id) !== engine || port.deliveryAccount(id, engine) !== binding) return false;
          const current = port.runners.get(id);
          if (current !== runner) {
            // 并发补投可能先拉起实例。只允许从空到活一次，保留原绑定和同号投递锁。
            if (runner || !allowSpawn || !current?.alive || current.exited) return false;
            if (jobs && !jobs.hasPendingNotification(n)) return true;
            runner = current;
            continue;
          }
          if (runner) {
            if (!runner.alive || runner.exited || runner.accountId !== account) return false;
            port.checkRunnerAccount(id, runner);
          }
          if (jobs && !jobs.hasPendingNotification(n)) return true;
          break;
        }
        let ultra = false;
        // An optional reminder must not delay or suppress a durable result reference.
        if (runner && n.status === 'done') {
          try { ultra = port.ultraNoticeAllowed(id); } catch { /* unknown authority: normal notice only */ }
        }
        await port.send(id, cwd, formatMainDelegateNotification(n, ultra), config, {
          // AgentCancel 可在本轮工具回执返回之前产生停止通知；不要让通知与本轮结束争抢插话确认。
          msgId: messageId, mode: n.status === 'stopped' || isAcpEngine(engine) ? 'later' : 'next', source: 'system',
          external: 'notice', trigger: { by: 'system', reason: 'delegate-result' },
        });
        if (port.delegateJobs.get(id) !== jobs) return false;
        jobs?.ackNotification(n);
        return true;
      } catch (e) {
        console.warn(`[manager] 委派任务完成通知注入失败 (${id.slice(0, 8)}):`, e instanceof Error ? e.message : e);
        return false;
      } finally {
        if (mine) delivering.delete(key);
      }
    },
  };
}
