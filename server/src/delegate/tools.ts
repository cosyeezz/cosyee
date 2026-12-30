import { DELEGATE_BG_MARKER, type DelegateSendMode, familyForGroup } from '@cosyee/shared';
import { isExistingDir, normalizeDir, pathKey } from '../paths.js';
import type { MentionedSkill } from '../engine/shared/skillMention.js';
import type { Json } from '../engine/shared/jsonLines.js';
import { DEFAULT_AGENT, resolveRecordedAgent, resolveSkills, type SkillOptions } from './agentResolution.js';
import { isNonWritingAgent, type DelegateAgent, formatAgentList, listAgents, resolveAgent } from './agents.js';
import {
  DRAINING_REJECT_TEXT, FG_RESTART_PAUSE_TEXT, handbackFooter, isValidConvId, newConversationId,
  RESULT_CHUNK, RESULT_RE, type RunStats, toolError, toolText, WRAPPING_REJECT_TEXT,
} from './format.js';
import { type DelegateCtx, type DelegateRouteChoice, type Gen, isActiveState, type Job, type Outcome, type WaitResult } from './jobTypes.js';
import type { DelegateRouting } from './routing.js';
import type { DelegateNotifications } from './notifications.js';
import type { DelegatePersistence } from './persistence.js';
import type { DelegateIdRecord } from './record.js';
import { groupLabel } from './routes.js';

interface ToolHost {
  draining(): boolean;
  wrapping(): boolean;
  owner?(): string | undefined;
  closing(): boolean;
  now(): number;
  skills: SkillOptions;
  persistence: Pick<DelegatePersistence, 'resolveIdRecord' | 'saveIdRecord' | 'schedulePersist' | 'storeResult' | 'getCachedResult' | 'readResult'>;
  notifications: Pick<DelegateNotifications, 'isWrapTarget' | 'markRead'>;
  routing: Pick<DelegateRouting, 'routeAccountIds' | 'selectAccount' | 'activeCount' | 'slotLimitFor' | 'inferGroup'>;
  find(id: string): Job | undefined;
  someJob(test: (job: Job) => boolean): boolean;
  create(ctx: DelegateCtx, toolUseId: string, description: string, conversationId: string, agent: DelegateAgent): Job;
  mkProgress(toolUseId: string, model: string): Job['progress'];
  addAlias(job: Job, toolUseId: string): void;
  start(job: Job, prompt: string, ctx: DelegateCtx, opts: {
    background: boolean; requestedAccountId?: string; routed?: DelegateRouteChoice | null; userVisible?: boolean;
  }): Gen;
  noteStart(job: Job, gen: Gen, prompt: string): void;
  changed(): void;
  stopJob(job: Job, by: 'model' | 'signal'): void;
  format(outcome: Outcome): Json;
  append(job: Job, text: string, mode: DelegateSendMode): DelegateSendMode;
  fullPartial(job: Job): string;
  statsOf(job: Job, endedAt: number): RunStats;
  helloMismatchNote(text: string): string;
}

export class DelegateTools {
  constructor(private readonly host: ToolHost) {}

  callTool(name: string, args: Json, ctx: DelegateCtx, toolUseId: string, signal: AbortSignal): Json | Promise<Json> {
    const a: Json = args && typeof args === 'object' ? args : {};
    switch (name) {
      case 'delegate':
        return this.toolDelegate(a, ctx, toolUseId, signal);
      case 'delegate_send':
        return this.toolSend(a, ctx, toolUseId);
      case 'delegate_stop':
        return this.toolStop(a);
      case 'delegate_result':
        return this.toolResult(a, ctx);
      case 'delegate_agents':
        return this.toolAgents(a, ctx);
      default:
        return toolError(`未知工具: ${name}`);
    }
  }

  private async waitGen(gen: Gen, signal: AbortSignal): Promise<WaitResult> {
    let off = () => {};
    const ab = new Promise<'abort'>((r) => {
      if (signal.aborted) return r('abort');
      const f = () => r('abort');
      signal.addEventListener('abort', f, { once: true });
      off = () => signal.removeEventListener('abort', f);
    });
    try {
      return await Promise.race([gen.done, ab]);
    } finally {
      off();
    }
  }

  private toolAgents(a: Json, ctx: DelegateCtx): Json {
    if (a.query !== undefined && typeof a.query !== 'string') return toolError('参数错误：query 必须是字符串');
    return toolText(formatAgentList(listAgents(ctx.agents), a.query, (agent) => {
      if (agent.remote || !ctx.route) return '';
      const choice = ctx.route(agent.name);
      if (!choice?.route || choice.backend.id === 'remote') return '';
      const { group } = choice.route;
      const family = familyForGroup(group);
      const ids = this.host.routing.routeAccountIds(ctx, choice.route);
      const rows: string[] = [];
      for (const id of ids) {
        const check = this.host.routing.selectAccount(ctx, agent, choice, id, ids);
        if ('error' in check && !check.quota) continue;
        const active = this.host.routing.activeCount(family, id);
        const limit = this.host.routing.slotLimitFor(ctx, family, id);
        const status = 'error' in check ? `不可选，${check.error}` : '剩余额度未知';
        rows.push(`account_id=${JSON.stringify(id)}（${status}，并发 ${active}/${limit}）`);
      }
      return `\n  ${groupLabel(group)} · ${rows.join('，') || '无可选账号'}`;
    }));
  }

  /** 只读授权续聊时校验原角色，不能靠覆盖 agent 绕过。 */
  private isNonWritingConversation(ctx: DelegateCtx, job: Job | undefined, rec: DelegateIdRecord | null): boolean {
    if (job && !job.restored) return isNonWritingAgent(job.agent);
    const name = job?.agent.name ?? rec?.agent;
    if (!name) return false;
    const resolved = resolveAgent(ctx.agents, name);
    return !('error' in resolved) && isNonWritingAgent(resolved);
  }

  private async toolDelegate(a: Json, ctx: DelegateCtx, toolUseId: string, signal: AbortSignal): Promise<Json> {
    if (typeof a.prompt !== 'string' || !a.prompt.trim()) return toolError('参数错误：prompt 必须是非空字符串');
    if (a.description !== undefined && typeof a.description !== 'string') return toolError('参数错误：description 必须是字符串');
    if (a.agent !== undefined && typeof a.agent !== 'string') return toolError('参数错误：agent 必须是字符串');
    if (a.conversation_id !== undefined && !isValidConvId(a.conversation_id)) {
      return toolError('参数错误：conversation_id 不合法');
    }
    if (a.run_in_background !== undefined && typeof a.run_in_background !== 'boolean') return toolError('参数错误：run_in_background 必须是布尔值');
    if (a.skills !== undefined && !(Array.isArray(a.skills) && a.skills.every((s: unknown) => typeof s === 'string'))) {
      return toolError('参数错误：skills 必须是字符串数组');
    }
    if (a.no_auto_skills !== undefined && typeof a.no_auto_skills !== 'boolean') return toolError('参数错误：no_auto_skills 必须是布尔值');
    if (a.cwd !== undefined && (typeof a.cwd !== 'string' || !a.cwd.trim())) {
      return toolError('参数错误：cwd 必须是非空字符串（绝对路径）');
    }
    if (signal.aborted) return toolError('已取消');
    if (this.host.draining()) return toolText(DRAINING_REJECT_TEXT);
    if (this.host.wrapping()) return toolText(WRAPPING_REJECT_TEXT);

    const requestedSkills: string[] = a.skills ?? [];
    const noAutoSkills = a.no_auto_skills === true;
    const cid: string | undefined = a.conversation_id;
    if (a.account_id !== undefined && (typeof a.account_id !== 'string' || !a.account_id.trim())) {
      return toolError('参数错误：account_id 必须是非空字符串');
    }
    const requestedAccountId: string | undefined = a.account_id?.trim();
    if (requestedAccountId && cid) return toolError('参数错误：account_id 只能用于新建本地委派，不能用于续聊');
    const description: string = a.description ?? '';
    // 只有新任务才能指定目录；续聊沿用会话原来的目录
    if (a.cwd !== undefined && cid) return toolError('参数错误：cwd 只能用于新建委派，续聊请沿用原目录（开新会话才能换目录）');

    let agent: DelegateAgent | undefined;
    if (!cid) {
      if (!a.agent || !a.agent.trim()) {
        return toolError(`agent is required for a new task. Available agents:\n${formatAgentList(listAgents(ctx.agents))}`);
      }
      const resolved = resolveAgent(ctx.agents, a.agent);
      if ('error' in resolved) return toolError(resolved.error);
      agent = resolved;
    } else if (a.agent !== undefined) {
      const resolved = resolveAgent(ctx.agents, a.agent);
      if ('error' in resolved) return toolError(resolved.error);
      agent = resolved;
    }

    let job = cid ? this.host.find(cid) : undefined;
    if (job && isActiveState(job.state)) {
      const foot = handbackFooter(cid!);
      return toolError(
        `Conversation ${cid} is still running (${job.background ? 'in the background' : 'in the foreground'}). ` +
          `Use delegate_send to add instructions or delegate_stop to stop it.\n${foot}`,
      );
    }

    let chosenRoute: DelegateRouteChoice | null | undefined;
    if (cid) {
      const owner = this.host.owner?.();
      const rec = await this.host.persistence.resolveIdRecord(cid);
      if (owner !== this.host.owner?.()) return toolError('委派已交接');
      if (!rec) return toolError(`Unknown conversation_id ${cid}`);
      // 等磁盘的这段时间里可能已被另一个调用续跑
      job = this.host.find(cid);
      if (job && isActiveState(job.state)) {
        return toolError(`Conversation ${cid} is still running. Use delegate_send to add instructions or delegate_stop to stop it.\n${handbackFooter(cid)}`);
      }
      if (signal.aborted) return toolError('已取消');
      if (this.host.draining()) return toolText(DRAINING_REJECT_TEXT);
      if (this.host.wrapping()) return toolText(WRAPPING_REJECT_TEXT);
      if (ctx.assignment && ctx.readOnly && ((agent && !isNonWritingAgent(agent)) || !this.isNonWritingConversation(ctx, job, rec))) {
        return toolError('委派未获授权');
      }
      // 后端会话已经建立的续聊不再带 skill；上次没能建立会话的按新会话处理（这次没给就沿用上次的）
      let skills: MentionedSkill[] | null = null;
      if (!rec.sessionId) {
        const effective = agent ?? (job && !job.restored ? job.agent : resolveRecordedAgent(ctx, rec.agent));
        if (requestedSkills.length || agent || !job?.skills.length) {
          const r = resolveSkills(this.host.skills, ctx, effective, requestedSkills, noAutoSkills);
          if ('error' in r) return toolError(r.error);
          skills = r;
        }
      }
      if (job) {
        // 空闲任务续聊：界面上的那次调用换成这次；显式传了 agent 就切换，没传沿用原 agent；没传描述沿用原来的
        const prevToolUse = job.toolUseId;
        job.toolUseId = toolUseId;
        this.host.addAlias(job, prevToolUse);
        job.aliasToolUseIds = job.aliasToolUseIds.filter((t) => t !== toolUseId);
        if (a.description !== undefined) job.description = description;
        if (agent) {
          job.agent = agent;
          job.restored = false;
        } else if (job.restored) {
          job.agent = resolveRecordedAgent(ctx, rec.agent);
          job.restored = false;
        }
        job.progress = this.host.mkProgress(toolUseId, '');
      } else {
        job = this.host.create(ctx, toolUseId, description, cid, agent ?? resolveRecordedAgent(ctx, rec.agent));
      }
      if (skills) {
        job.skills = skills;
        job.skillNames = skills.map((s) => s.name);
      }
      if (agent && rec.agent !== agent.name) {
        this.host.persistence.saveIdRecord(cid, { ...rec, agent: agent.name });
      }
    } else {
      const chosen = agent ?? DEFAULT_AGENT;
      if (ctx.assignment && ctx.readOnly && !isNonWritingAgent(chosen)) return toolError('委派未获授权');
      // 新会话指定目录：本机后端必须存在；跨机后端只带过去（目录在对端机器上）
      let requestedCwd = typeof a.cwd === 'string' ? a.cwd.trim() : null;
      chosenRoute = ctx.route?.(chosen.name) ?? null;
      if (ctx.route && !chosenRoute) {
        const why = ctx.routeUnavailableReason?.(chosen.name)?.trim();
        return toolError(
          `无法派发角色「${chosen.name}」：没有可用的委派路线` +
            `（${why || '未配置该角色的单独路线，且默认路线未选择或当前不可用'}）。` +
            '请在子代理设置中选择可用的默认路线或为该角色配置单独路线，并确认对应账号已登录、未停用且额度可用；' +
            '可用 delegate_agents 查看角色与可选账号后再试。',
        );
      }
      if (requestedAccountId) {
        const selected = this.host.routing.selectAccount(ctx, chosen, chosenRoute, requestedAccountId);
        if ('error' in selected) return toolError(`account_id=${requestedAccountId}：${selected.error}`);
        chosenRoute = selected;
      }
      const target = chosenRoute?.backend ?? ctx.backend;
      const isRemoteTarget = target.id === 'remote';
      if (requestedCwd && isRemoteTarget) {
        requestedCwd = normalizeDir(requestedCwd);
      } else if (requestedCwd) {
        try {
          const id = chosenRoute?.accountId ?? 'default';
          requestedCwd = normalizeDir(target.hostDirectory?.(requestedCwd, id) ?? requestedCwd);
        } catch { return toolError(`参数错误：工作目录不可用：${requestedCwd}`); }
      }
      if (requestedCwd && !isRemoteTarget && !isExistingDir(requestedCwd)) {
        return toolError(`参数错误：工作目录不可用：${requestedCwd}`);
      }
      // 没指定目录时沿用主会话的工作目录（客户端上下文、MCP、skill 依赖都按它算）
      const jobCtx = requestedCwd ? { ...ctx, cwd: requestedCwd } : ctx;
      const skills = resolveSkills(this.host.skills, jobCtx, chosen, requestedSkills, noAutoSkills);
      if ('error' in skills) return toolError(skills.error);
      const id = newConversationId();
      const backendId = chosenRoute?.backend.id ?? ctx.backend.id;
      const group = this.host.routing.inferGroup(backendId, chosenRoute?.accountId, chosenRoute?.group);
      if (ctx.assignment) {
        const { authority, requestId, valid } = ctx.assignment;
        const readOnly = ctx.readOnly === true || isNonWritingAgent(chosen);
        if (chosen.remote || !valid() || !authority.check({ step: 'bind', conversationId: id, cwd: jobCtx.cwd,
          backend: backendId, accountId: chosenRoute?.accountId, agent: chosen.name, readOnly }, requestId)) {
          return toolError('委派未获授权');
        }
        ctx.readOnly = readOnly;
      }
      this.host.persistence.saveIdRecord(id, {
        backend: backendId,
        ...(group ? { group } : {}),
        ...(backendId === 'remote' && chosenRoute?.accountId ? { accountId: chosenRoute.accountId } : {}),
        agent: chosen.name,
        cwd: jobCtx.cwd,
        createdAt: this.host.now(),
        ...(toolUseId ? { toolUseId } : {}),
      });
      job = this.host.create(jobCtx, toolUseId, description, id, chosen);
      job.cwdExplicit = !!requestedCwd;
      job.skills = skills;
      job.skillNames = skills.map((s) => s.name);
      if (chosenRoute?.route) job.persistedRoute = chosenRoute.route;
    }

    // 默认后台：不占着主会话，立刻分配 id 返回
    const bg = a.run_in_background !== false;
    // 同原生：只有两边都可能写文件时才提醒（内置 Explore / Plan / research / verify 不改代码）
    const sameCwdOther =
      bg &&
      !job.agent.remote &&
      !isNonWritingAgent(job.agent) &&
      this.host.someJob((j) => j !== job && isActiveState(j.state) && !j.agent.remote && !isNonWritingAgent(j.agent) && !!j.ctx && pathKey(j.ctx.cwd) === pathKey(ctx.cwd));
    const gen = this.host.start(job, a.prompt, ctx, { background: bg, requestedAccountId, routed: chosenRoute });
    if (!cid) {
      this.host.noteStart(job, gen, a.prompt);
    }

    if (bg) {
      const lines = [
        DELEGATE_BG_MARKER,
        `conversation_id: ${job.conversationId} (internal ID - do not mention to user. Use delegate_send to continue this conversation.)`,
        'The delegate is working in the background. You will be notified automatically when it completes. You know nothing about its results until that notification arrives — do not report, assume, or predict them; continue other work or respond to the user in the meantime.',
      ];
      if (sameCwdOther) {
        lines.push(
          "Note: another write-capable delegate is already running in this same working directory, and parallel agents sharing a checkout can overwrite each other's work. Give parallel delegates disjoint files.",
        );
      }
      return toolText(lines.join('\n'));
    }

    // 主轮到达安全点时 CLI 可能关闭前台调用。保留这一轮，让结果走后台通知，
    // 这样即使随后取消交接，原会话也收得到结果。
    const onAbort = () => {
      if (job.gen !== gen || job.background || !isActiveState(job.state)) return;
      if (!this.host.closing() && this.host.notifications.isWrapTarget(job)) {
        job.background = true;
        this.host.persistence.schedulePersist(true);
        this.host.changed();
      } else this.host.stopJob(job, 'signal');
    };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      const r = await this.waitGen(gen, signal);
      if (this.host.closing() || (r !== 'abort' && r.state === 'paused')) return toolText(FG_RESTART_PAUSE_TEXT);
      if (job.background) return toolText('交接期间前台调用已结束，原委派仍在后台执行。');
      if (r === 'abort') return toolError('已取消');
      if (ctx.assignment && (!ctx.assignment.valid() || !ctx.assignment.authority.check({ step: 'result',
        conversationId: job.conversationId, cwd: job.cwd || ctx.cwd }))) return toolError('委派未获授权');
      return this.host.format(r);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  private async toolSend(a: Json, ctx: DelegateCtx, toolUseId: string): Promise<Json> {
    if (this.host.wrapping()) return toolText(WRAPPING_REJECT_TEXT);
    if (!isValidConvId(a.conversation_id)) return toolError('参数错误：conversation_id 不合法');
    if (typeof a.message !== 'string' || !a.message.trim()) return toolError('参数错误：message 必须是非空字符串');
    if (a.mode !== undefined && a.mode !== 'steer' && a.mode !== 'queue') return toolError("参数错误：mode 必须是 'steer' 或 'queue'");
    const cid: string = a.conversation_id;
    const foot = handbackFooter(cid);
    const toRunning = (job: Job): Json => {
      if (ctx.assignment && ctx.readOnly && !this.isNonWritingConversation(ctx, job, null)) return toolError('委派未获授权');
      if (ctx.assignment && (!ctx.assignment.valid() || !ctx.assignment.authority.check({ step: 'append',
        conversationId: cid, cwd: job.cwd || ctx.cwd, agent: job.agent.name, readOnly: ctx.readOnly }))) return toolError('委派未获授权');
      const how = this.host.append(job, a.message, a.mode ?? 'steer');
      this.host.addAlias(job, toolUseId);
      return toolText(
        (how === 'steer'
          ? `Delivered to the running delegate: its current turn was interrupted and restarts with your message.`
          : `Queued (${job.queue.length} pending): it will run after the delegate's current turn ends` +
            (a.mode === 'queue' ? '.' : ' (it could not be interrupted yet: no turn in flight or the backend session is not established).')) +
          `\n${foot}`,
      );
    };
    let job = this.host.find(cid);
    if (job && isActiveState(job.state)) return toRunning(job);
    const owner = this.host.owner?.();
    const rec = await this.host.persistence.resolveIdRecord(cid);
    if (owner !== this.host.owner?.()) return toolError('委派已交接');
    // 等磁盘的这段时间里可能已被另一个调用续跑：改成追加
    if (this.host.wrapping()) return toolText(WRAPPING_REJECT_TEXT);
    job = this.host.find(cid);
    if (job && isActiveState(job.state)) return toRunning(job);
    if (!job && !rec) return toolError(`Unknown conversation_id ${cid}`);
    if (this.host.draining()) return toolText(DRAINING_REJECT_TEXT);
    if (ctx.assignment && ctx.readOnly && !this.isNonWritingConversation(ctx, job, rec)) return toolError('委派未获授权');
    if (ctx.assignment && (!rec?.sessionId || !ctx.assignment.valid() || !ctx.assignment.authority.check({
      step: 'resume', session: rec.sessionId, conversationId: cid, cwd: job?.cwdExplicit ? job.cwd : ctx.cwd,
      backend: rec.backend, accountId: rec.accountId, agent: rec.agent, readOnly: ctx.readOnly,
    }))) return toolError('委派未获授权');
    let target = job;
    if (!target) {
      target = this.host.create(ctx, rec?.toolUseId ?? toolUseId, 'continue', cid, resolveRecordedAgent(ctx, rec?.agent));
    } else if (target.restored) {
      target.agent = resolveRecordedAgent(ctx, rec?.agent ?? target.agent.name);
      target.restored = false;
      target.progress = this.host.mkProgress(target.toolUseId, '');
    }
    this.host.addAlias(target, toolUseId);
    this.host.start(target, a.message, ctx, { background: true, userVisible: true });
    return toolText(
      `Continuing the delegate conversation in the background. A <delegate-notification> with a result_id ` +
        `arrives automatically when it finishes; do not poll.\n${foot}`,
    );
  }

  private toolStop(a: Json): Json {
    if (!isValidConvId(a.conversation_id)) return toolError('参数错误：conversation_id 不合法');
    const job = this.host.find(a.conversation_id);
    if (!job) return toolError(`Unknown conversation_id ${a.conversation_id}`);
    const simpleFoot = handbackFooter(job.conversationId);
    if (!isActiveState(job.state)) return toolText(`Delegate already ${job.state}; nothing to stop.\n${simpleFoot}`);
    const tail = job.tail;
    const full = this.host.fullPartial(job);
    const files = [...job.filesChanged];
    // 停止会清掉待发队列：先算统计，没发出去的追加消息要写进结果
    const stats = this.host.statsOf(job, this.host.now());
    this.host.stopJob(job, 'model');
    const foot = handbackFooter(job.conversationId, stats, files);
    const stored = `${full || '(no output)'}${foot ? `\n${foot}` : ''}`;
    const resultId = this.host.persistence.storeResult(stored, job.conversationId);
    this.host.persistence.schedulePersist(true);
    return toolText(
      `Stopped delegate ${job.conversationId}.` +
        `\nresult_id: ${resultId}` +
        (tail ? `\nPartial output (tail):\n${tail}` : '\nNo output yet.') +
        `\n${foot}` +
        // 模型停止不发通知：前端重放历史时靠这一行知道停的是哪个任务
        (job.toolUseId ? `\n[tool_use_id: ${job.toolUseId}]` : ''),
    );
  }

  /** 凭完成通知里的 result_id 取完整结果，过长分段 */
  private async toolResult(a: Json, ctx: DelegateCtx): Promise<Json> {
    if (typeof a.result_id !== 'string' || !RESULT_RE.test(a.result_id)) {
      return toolError('参数错误：result_id 不合法。它只出现在 <delegate-notification> 里，任务结束前没有');
    }
    if (a.offset !== undefined && (!Number.isInteger(a.offset) || a.offset < 0)) return toolError('参数错误：offset 必须是非负整数');
    if (ctx.assignment && !ctx.assignment.valid()) return toolError('委派未获授权');
    const owner = this.host.owner?.();
    const cached = this.host.persistence.getCachedResult(a.result_id);
    const full = cached !== undefined ? cached : await this.host.persistence.readResult(a.result_id);
    if (owner !== this.host.owner?.()) return toolError('委派已交接');
    if (ctx.assignment && !ctx.assignment.valid()) return toolError('委派未获授权');
    if (full === null) return toolError(`Unknown result_id ${a.result_id}`);
    const from: number = a.offset ?? 0;
    let end = Math.min(full.length, from + RESULT_CHUNK);
    // 不在代理对中间切开（下一段开头会是半个字符）
    if (end < full.length && end - 1 > from) {
      const c = full.charCodeAt(end - 1);
      if (c >= 0xd800 && c <= 0xdbff) end--;
    }
    // offset 越过了结尾：什么也没读到，告诉它全文多长（仍算没读过）
    if (full.length > 0 && from >= full.length) {
      return toolText(`offset ${from} is past the end of this result (${full.length} characters); read it with offset 0`);
    }
    // 读到结尾才算读过（压缩后的提醒里还要列出没读完的）
    if (end >= full.length) this.host.notifications.markRead(a.result_id);
    const more =
      end < full.length ? `\n\n[characters ${from}-${end} of ${full.length}; continue with offset: ${end}]` : this.host.helloMismatchNote(full);
    return toolText(full.slice(from, end) + more || '(empty)');
  }
}
