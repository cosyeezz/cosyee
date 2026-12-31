import { randomUUID } from 'node:crypto';
import type { DelegateSendMode } from '@cosyee/shared';
import { isExistingDir, normalizeDir, pathKey } from '../paths.js';
import type { Json } from '../engine/shared/jsonLines.js';
import { resolveSkills, type SkillOptions } from './agentResolution.js';
import { agentRoles, roleFacts, isNonWritingAgent, permittedAgent, type DelegateAgent, listAgents } from './agents.js';
import {
  DLG_RE, DRAINING_REJECT_TEXT, newConversationId, TASK_RE,
  RESULT_CHUNK, RESULT_RE, toolError, toolText, WRAPPING_REJECT_TEXT,
} from './format.js';
import { managedAgentFields } from './agentSchemas.js';
import { type DelegateCtx, type DelegateRouteChoice, type Gen, isActiveState, type Job } from './jobTypes.js';
import { type DelegateRouting, parentAccountId, runDefaults } from './routing.js';
import type { DelegateNotifications } from './notifications.js';
import type { DelegatePersistence } from './persistence.js';
import type { DelegateJobsOptions } from './jobs.js';

interface ToolHost {
  draining(): boolean;
  wrapping(): boolean;
  owner?(): string | undefined;
  closing(): boolean;
  now(): number;
  // jobs.ts 传入运行体的完整选项，交接时 persist 随宿主切换。
  skills: SkillOptions & Pick<DelegateJobsOptions, 'persist' | 'results'>;
  persistence: Pick<DelegatePersistence, 'flushPersist' | 'resolveIdRecord' | 'saveIdRecord' | 'getCachedResult' | 'readResult'>;
  notifications: Pick<DelegateNotifications, 'markRead' | 'advance' | 'resultNotice'>;
  routing: Pick<DelegateRouting, 'slotFamily' | 'routeAccountIds' | 'selectAccount' | 'activeCount' | 'slotLimitFor' | 'inferGroup'>;
  find(id: string): Job | undefined;
  someJob(test: (job: Job) => boolean): boolean;
  create(ctx: DelegateCtx, toolUseId: string, description: string, conversationId: string, agent: DelegateAgent): Job;
  mkProgress(toolUseId: string, model: string): Job['progress'];
  addAlias(job: Job, toolUseId: string): void;
  start(job: Job, prompt: string, ctx: DelegateCtx, opts: {
    background: true; taskId: string; requestedAccountId?: string; routed?: DelegateRouteChoice | null; userVisible?: boolean;
  }): Gen;
  noteStart(job: Job, gen: Gen, prompt: string): void;
  stopJob(job: Job, by: 'model'): void;
  append(job: Job, text: string, mode: DelegateSendMode): DelegateSendMode;
  helloMismatchNote(text: string): string;
}

function pageEnd(text: string, offset: number): number {
  const end = Math.min(text.length, offset + RESULT_CHUNK);
  return end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!) ? end - 1 : end;
}

const newTask = () => `task_${randomUUID().replace(/-/g, '')}`;
const receipt = (job: Job, status: string, detail: Json = {}) => toolText(JSON.stringify({
  session_id: job.conversationId, task_id: job.taskId, status, ...detail,
}));

export class DelegateTools {
  constructor(private readonly host: ToolHost) {}

  callTool(name: string, a: Json, ctx: DelegateCtx, toolUseId: string, signal: AbortSignal): Json | Promise<Json> {
    const allowed = managedAgentFields.get(name);
    if (!allowed) return toolError(`未知工具: ${name}`);
    if (!a || typeof a !== 'object' || Array.isArray(a) || Object.keys(a).some(k => !allowed.includes(k))) return toolError('参数错误：请按工具定义传参');
    if (signal.aborted || this.host.closing()) return toolError('已取消');
    if (ctx.assignment && !ctx.assignment.valid()) return toolError('委派未获授权');
    if (name === 'AgentList') return this.list(ctx);
    if (name === 'AgentResult') return this.toolResult(a, ctx, signal);
    if (name === 'AgentStart') return this.start(a, ctx, toolUseId);
    if (typeof a.session_id !== 'string' || !DLG_RE.test(a.session_id)) return toolError('session_id 不合法');
    if ((name === 'AgentCancel' || a.task_id !== undefined) && (typeof a.task_id !== 'string' || !TASK_RE.test(a.task_id))) return toolError('task_id 不合法');
    if (name === 'AgentCancel') return this.cancel(a, ctx);
    return this.append(a, ctx, toolUseId, signal);
  }

  private permitted(ctx: DelegateCtx, agent: DelegateAgent): boolean {
    // 当前执行上下文没有逐资源能力证明，不能把可选能力或描述当授权。
    return permittedAgent(agent, ctx.readOnly);
  }

  /** 只用本地可用性与账号缓存，绝不把路由配置、凭证或运行中任务返回给调用方。 */
  private resources(ctx: DelegateCtx, agent: DelegateAgent, route: DelegateRouteChoice | null, requested?: string) {
    if (!this.permitted(ctx, agent) || (ctx.route && !route)) return [];
    const backend = route?.backend ?? ctx.backend;
    const remote = backend.id === 'remote';
    if (remote && (requested || ctx.assignment)) return [];
    const selectable = !remote && route?.route;
    const ids = selectable ? this.host.routing.routeAccountIds(ctx, selectable, route.accountId) : new Set([route?.accountId ?? parentAccountId(backend.id, ctx) ?? 'default']);
    if (requested && (!selectable || !ids.has(requested))) return [];
    return [...(requested ? [requested] : ids)].flatMap(id => {
      const choice = selectable ? this.host.routing.selectAccount(ctx, agent, route, id, ids) : route;
      if (choice && 'error' in choice) return [];
      if (!selectable && !(backend.accountAvailability?.(id)?.ok ?? backend.availability?.().ok ?? backend.available())) return [];
      const group = this.host.routing.inferGroup(backend.id, id, choice?.group ?? choice?.route?.group);
      const family = this.host.routing.slotFamily(backend.id, group);
      const capacity = remote ? null : this.host.routing.slotLimitFor(ctx, family, id);
      if (capacity !== null && capacity <= 0) return [];
      const { resolvedDefaults } = runDefaults(agent, backend.id, choice?.defaults ?? ctx.defaults, choice?.accountDefault === true);
      return [{ choice, resource: {
        machine: agent.remote?.machine ?? (remote ? id : 'local'), engine: backend.id, model: resolvedDefaults?.model ?? null,
        account_id: remote ? null : id, selectable_account: !!selectable, capacity,
        available_slots: capacity === null ? null : Math.max(0, capacity - this.host.routing.activeCount(family, id)),
      } }];
    });
  }

  eligible(ctx: DelegateCtx) {
    if (this.host.closing() || this.host.draining() || this.host.wrapping()) return [];
    return agentRoles(listAgents(ctx.agents)).filter(agent => this.permitted(ctx, agent)).flatMap(agent => {
      const resources = this.resources(ctx, agent, ctx.route?.(agent.name) ?? null).map(r => r.resource);
      return resources.length ? [{ agent, resources }] : [];
    });
  }

  private list(ctx: DelegateCtx): Json {
    const roles = this.eligible(ctx).map(({ agent, resources }) => ({
      type: agent.name, description: roleFacts(agent), read_only: isNonWritingAgent(agent), resources,
    }));
    return toolText(JSON.stringify({ roles }));
  }

  private cancel(a: Json, ctx: DelegateCtx): Json {
    const job = this.host.find(a.session_id);
    if (!job || job.taskId !== a.task_id) return toolError('当前任务与 session_id / task_id 不匹配');
    if (!this.authorizedTarget(ctx, job.agent.name) || (ctx.assignment && !ctx.assignment.authority.check({
      step: 'stop', conversationId: job.conversationId, cwd: job.cwd || ctx.cwd,
    }))) return toolError('委派未获授权');
    if (job.state === 'paused') return toolError('暂停恢复期间无法取消');
    if (!isActiveState(job.state)) return receipt(job, 'already_terminal', { state: job.state });
    this.host.stopJob(job, 'model');
    return receipt(job, 'cancel_requested', { rollback: false });
  }

  private authorizedTarget(ctx: DelegateCtx, name: string): DelegateAgent | undefined {
    return agentRoles(listAgents(ctx.agents)).find(agent => agent.name === name && this.permitted(ctx, agent));
  }

  private accepted(job: Job, status: string, detail: Json): Json | Promise<Json> {
    // 等待期间可能交接或在同一会话开启下一代，先固定本次受理的标识和回执。
    const result = receipt(job, status, detail);
    if (!this.host.skills.persist) return result;
    const { conversationId, taskId } = job;
    return this.host.persistence.flushPersist(true).then(() => result, () =>
      toolError(`委派保存未确认，任务可能已在执行，请先核对状态，不要重复提交。session_id=${conversationId} task_id=${taskId}`));
  }

  private start(a: Json, ctx: DelegateCtx, toolUseId: string): Json | Promise<Json> {
    if (a.mode !== undefined && a.mode !== 'delegate') return toolError('仅支持 delegate 模式');
    if (typeof a.description !== 'string' || !a.description.trim() || typeof a.type !== 'string' || !a.type.trim()) return toolError('type 和 description 必须是非空字符串');
    if (typeof a.prompt !== 'string' || !a.prompt.trim()) return toolError('参数错误：prompt 必须是非空字符串');
    if (a.skills !== undefined && !(Array.isArray(a.skills) && a.skills.every((s: unknown) => typeof s === 'string'))) return toolError('参数错误：skills 必须是字符串数组');
    if (a.cwd !== undefined && (typeof a.cwd !== 'string' || !a.cwd.trim())) return toolError('参数错误：cwd 必须是非空字符串（绝对路径）');
    if (a.account_id !== undefined && (typeof a.account_id !== 'string' || !a.account_id.trim())) return toolError('参数错误：account_id 必须是非空字符串');
    if (this.host.draining()) return toolError(DRAINING_REJECT_TEXT);
    if (this.host.wrapping()) return toolError(WRAPPING_REJECT_TEXT);
    const chosen = agentRoles(listAgents(ctx.agents)).find(item => item.name === a.type);
    if (!chosen || !this.permitted(ctx, chosen)) return toolError('角色不可用或未获授权');
    const route = ctx.route?.(chosen.name) ?? null;
    const options = this.resources(ctx, chosen, route, a.account_id?.trim());
    const selected = options.find(r => r.resource.account_id === route?.accountId) ?? options[0];
    if (!selected) return toolError('角色、路线或所选账号不可用，请重新发现可用资源');
    const chosenRoute = selected.choice;
    const target = chosenRoute?.backend ?? ctx.backend;
    const remote = target.id === 'remote';
    let requestedCwd = a.cwd?.trim();
    if (requestedCwd) {
      try {
        requestedCwd = normalizeDir(remote ? requestedCwd : target.hostDirectory?.(requestedCwd, chosenRoute?.accountId ?? 'default') ?? requestedCwd);
      } catch { return toolError(`参数错误：工作目录不可用：${requestedCwd}`); }
      if (!remote && !isExistingDir(requestedCwd)) return toolError(`参数错误：工作目录不可用：${requestedCwd}`);
    }
    const jobCtx = requestedCwd ? { ...ctx, cwd: requestedCwd } : ctx;
    const skills = resolveSkills(this.host.skills, jobCtx, chosen, a.skills ?? [], false);
    if ('error' in skills) return toolError(skills.error);
    const id = newConversationId();
    const group = this.host.routing.inferGroup(target.id, chosenRoute?.accountId, chosenRoute?.group);
    if (ctx.assignment) {
      const { authority, requestId, valid } = ctx.assignment;
      const readOnly = ctx.readOnly === true || isNonWritingAgent(chosen);
      if (chosen.remote || !valid() || !authority.check({ step: 'bind', conversationId: id, cwd: jobCtx.cwd,
        backend: target.id, accountId: chosenRoute?.accountId, agent: chosen.name, readOnly }, requestId)) return toolError('委派未获授权');
      ctx.readOnly = readOnly;
    }
    this.host.persistence.saveIdRecord(id, {
      backend: target.id, ...(group ? { group } : {}),
      ...(remote && chosenRoute?.accountId ? { accountId: chosenRoute.accountId } : {}),
      agent: chosen.name, cwd: jobCtx.cwd, createdAt: this.host.now(), ...(toolUseId ? { toolUseId } : {}),
    });
    const job = this.host.create(jobCtx, toolUseId, a.description, id, chosen);
    job.cwdExplicit = !!requestedCwd;
    job.skills = skills;
    job.skillNames = skills.map(s => s.name);
    if (chosenRoute?.route) job.persistedRoute = chosenRoute.route;
    const sameCwdOther = !remote && !isNonWritingAgent(job.agent) && this.host.someJob(j =>
      j !== job && isActiveState(j.state) && !j.agent.remote && !isNonWritingAgent(j.agent) && !!j.ctx && pathKey(j.ctx.cwd) === pathKey(jobCtx.cwd));
    const gen = this.host.start(job, a.prompt, ctx, { background: true, requestedAccountId: a.account_id?.trim(), routed: chosenRoute, taskId: newTask() });
    this.host.noteStart(job, gen, a.prompt);
    return this.accepted(job, 'accepted', { ...(sameCwdOther && { warning: 'Concurrent writers share this workspace; keep edits disjoint.' }) });
  }

  private async append(a: Json, ctx: DelegateCtx, toolUseId: string, signal: AbortSignal): Promise<Json> {
    if (this.host.wrapping()) return toolError(WRAPPING_REJECT_TEXT);
    if (this.host.draining()) return toolError(DRAINING_REJECT_TEXT);
    if (typeof a.message !== 'string' || !a.message.trim()) return toolError('参数错误：message 必须是非空字符串');
    if (a.mode !== undefined && a.mode !== 'steer' && a.mode !== 'queue') return toolError("参数错误：mode 必须是 'steer' 或 'queue'");
    const cid: string = a.session_id;
    let job = this.host.find(cid);
    if (job && isActiveState(job.state)) {
      if (!a.task_id || a.task_id !== job.taskId) return toolError('追加到运行中的工作必须提供匹配的 task_id');
      if (!this.authorizedTarget(ctx, job.agent.name)) return toolError('委派未获授权');
      if (ctx.assignment && (!ctx.assignment.valid() || !ctx.assignment.authority.check({ step: 'append',
        conversationId: cid, cwd: job.cwd || ctx.cwd, agent: job.agent.name, readOnly: ctx.readOnly }))) return toolError('委派未获授权');
      const how = this.host.append(job, a.message, a.mode ?? 'steer');
      this.host.addAlias(job, toolUseId);
      return this.accepted(job, how === 'queue' ? 'queued' : 'steer_requested', { message_id: `msg_${randomUUID()}`, mode: how });
    }
    if (a.task_id !== undefined || job?.state === 'paused') return toolError('指定工作不在运行中，未追加');
    const previous = job?.gen;
    const owner = this.host.owner?.();
    const rec = await this.host.persistence.resolveIdRecord(cid);
    if (owner !== this.host.owner?.()) return toolError('委派已交接');
    if (this.host.wrapping()) return toolError(WRAPPING_REJECT_TEXT);
    if (this.host.draining()) return toolError(DRAINING_REJECT_TEXT);
    if (signal.aborted || this.host.closing()) return toolError('已取消');
    job = this.host.find(cid);
    if (job?.gen !== previous || (job && (isActiveState(job.state) || job.state === 'paused'))) return toolError('工作已变更，未追加');
    const role = rec && this.authorizedTarget(ctx, rec.agent);
    if (!rec || !role || (job && rec.agent !== job.agent.name)) return toolError('未找到已授权的 session_id');
    if (ctx.assignment && (!rec.sessionId || !ctx.assignment.valid() || !ctx.assignment.authority.check({
      step: 'resume', session: rec.sessionId, conversationId: cid, cwd: job?.cwdExplicit ? job.cwd : ctx.cwd,
      backend: rec.backend, accountId: rec.accountId, agent: rec.agent, readOnly: ctx.readOnly,
    }))) return toolError('委派未获授权');
    // 续接使用本次获准的角色定义，不复用上一任务的旧提示或通过别名再次解析。
    const agent = rec.backend === 'remote' && rec.accountId ? { ...role, remote: { machine: rec.accountId } } : role;
    if (!job) job = this.host.create(ctx, rec.toolUseId ?? toolUseId, 'continue', cid, agent);
    else job.agent = agent;
    if (job.restored) {
      job.restored = false;
      job.progress = this.host.mkProgress(job.toolUseId, '');
    }
    this.host.start(job, a.message, ctx, { background: true, userVisible: true, taskId: newTask() });
    this.host.addAlias(job, toolUseId);
    return this.accepted(job, 'accepted', { message_id: `msg_${randomUUID()}` });
  }

  private async toolResult(a: Json, ctx: DelegateCtx, signal: AbortSignal): Promise<Json> {
    if (typeof a.result_id !== 'string' || !RESULT_RE.test(a.result_id)) return toolError('参数错误：result_id 不合法');
    if (a.offset !== undefined && (!Number.isInteger(a.offset) || a.offset < 0)) return toolError('参数错误：offset 必须是非负整数');
    const owner = this.host.owner?.();
    let full: string | null;
    try {
      // 持久宿主按当前归属和授权重读，旧缓存不能绕过撤权或把未提交的正文当成已保存。
      const storage = this.host.skills.results;
      if (storage && this.host.skills.persist?.canReadResult) {
        full = await storage.readResult(a.result_id);
      } else {
        full = this.host.persistence.getCachedResult(a.result_id) ?? await this.host.persistence.readResult(a.result_id);
      }
    } catch { return toolError('读取结果失败'); }
    if (signal.aborted || this.host.closing()) return toolError('已取消');
    if (owner !== this.host.owner?.()) return toolError('委派已交接');
    if (ctx.assignment && !ctx.assignment.valid()) return toolError('委派未获授权');
    if (full === null) return toolError(`Unknown result_id ${a.result_id}`);
    const from: number = a.offset ?? 0;
    const notice = this.host.notifications.resultNotice(a.result_id);
    try {
      if (this.host.skills.persist?.canReadResult?.(a.result_id, notice?.conversationId, full) === false) {
        return toolError(`Unknown result_id ${a.result_id}`);
      }
    } catch { return toolError('读取结果失败'); }
    if (ctx.assignment && notice && !ctx.assignment.authority.check({ step: 'result', conversationId: notice.conversationId, cwd: ctx.cwd })) return toolError('委派未获授权');
    const cursor = notice?.readOffset ?? 0;
    if (from && (from >= full.length || (notice && from > cursor))) return toolError('offset 不合法，请从开头或上次返回的位置读取');
    if (from !== cursor) {
      let boundary = 0;
      while (boundary < from) boundary = pageEnd(full, boundary);
      if (boundary !== from) return toolError('offset 不在分页边界');
    }
    const end = pageEnd(full, from);
    const eof = end === full.length;
    const note = eof ? this.host.helloMismatchNote(full) : '';
    const page = toolText(JSON.stringify({ result_id: a.result_id, body: full.slice(from, end), eof, offset: eof ? null : end, ...(note && { note }) }));
    if (eof) this.host.notifications.markRead(a.result_id);
    else if (notice) this.host.notifications.advance(notice, end);
    if (notice && this.host.skills.persist?.canReadResult) {
      try { await this.host.persistence.flushPersist(true); }
      catch { return toolError('委派结果读取进度保存失败，请重试'); }
    }
    return page;
  }
}
