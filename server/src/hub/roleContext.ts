import { randomInt } from 'node:crypto';
import { HubError, type Artifact, type Baseline, type Command, type Decision, type Delivery, type Proposal, type HubTask, type JournalEntry, type MergeFact, type Role, type TaskStore } from './contract.js';
import type { HubRoleBinding } from './roleTools.js';

export interface RoleContextDeps {
  store: Pick<TaskStore, 'bySession'>;
  workspaceAllowed(id: string): boolean;
  workspaceGrant(id: string): symbol | false;
  /** 同库按 (task, revision) 唯一键点查，不用 history() 或 snapshot() 截页。 */
  entryAt(taskId: number, revision: number): JournalEntry | undefined;
}
export interface RoleContextBinding extends HubRoleBinding { workspaceId: string }
export interface RoleContextPage {
  /** 0 为首页，其余仅接受原绑定签发的 nextOffset。 */
  offset: number;
  limit: number;
}

// 保留数字协议，不把原始偏移当作跨代通行证。过期或重启后从首页重新读取。
type Cursor = { grant: symbol; binding: string; start: number };
const pages = new WeakMap<RoleContextDeps, Map<number, Cursor>>();
function issue(deps: RoleContextDeps, cursor: Cursor) {
  const cache = pages.get(deps) ?? new Map<number, Cursor>();
  pages.set(deps, cache);
  let token: number;
  do { token = randomInt(1, 2 ** 48 - 1); } while (cache.has(token));
  if (cache.size >= 4096) cache.delete(cache.keys().next().value!);
  cache.set(token, cursor);
  return token;
}

type Feedback = { revision: number; requirement: number; contract: number; reason: string } & (
  | { type: 'review' | 'accept'; version: number; pass: boolean }
  | { type: 'mergeStale'; approvalRevision: number; pass: false }
);
function fail(status: HubError['status']): never {
  throw new HubError(status, {
    400: '任务上下文分页参数无效', 403: '当前会话无权读取该任务',
    409: '任务版本已变更，请重新核对绑定', 503: '任务上下文不完整或超出单页容量',
  }[status]);
}
function text(value: unknown): value is string { return typeof value === 'string' && !!value.trim(); }
function positive(n: number) { return Number.isSafeInteger(n) && n > 0; }
function baseline(b: Baseline): Baseline {
  const { goal, criteria, scope, simpleFix, singleModule, unchangedContract, rationale } = b;
  return { goal, criteria: [...criteria], scope: [...scope], simpleFix, singleModule, unchangedContract, rationale };
}
function reference({ ref, digest }: Artifact): Artifact { return { ref, digest }; }
function proposal({ version, requirement, artifact, wiring }: Proposal): Proposal {
  return { version, requirement, artifact: reference(artifact), wiring: [...wiring] };
}
function delivery(d: Delivery): Delivery {
  const { version, requirement, contract, commit, base, summary, evidence, risks, choices } = d;
  return { version, requirement, contract, commit, base, summary, risks: [...risks], choices: [...choices],
    evidence: evidence.map(({ criterion, wiring, environment, method, result, log }) =>
      ({ criterion, wiring, environment, method, result, log: reference(log) })) };
}
function decision(d: Decision): Decision {
  const { key, kind, question, options, answer } = d;
  if (!text(key) || !text(question) || !Array.isArray(options) || options.length < 2
    || (answer !== undefined && !options.some(o => o.id === answer))) fail(503);
  return { key, kind, question, options: options.map(({ id, label, effect }) => ({ id, label, effect })),
    ...(answer === undefined ? {} : { answer }) };
}

// 重分析只追加待核对索引，确认意图才整批清除。以旧卡创建版本为下界，
// 二分找到该卡首次进入 pendingChecks 的版本，前一版才是含最终回答的有效卡。
function previousDecision(task: HubTask, index: number, at: (revision: number) => JournalEntry) {
  const { key, kind } = task.pendingChecks![index];
  const created = Number(key.split(':')[2]);
  if (!positive(created) || created >= task.revision || key !== `${task.id}:decision:${created}`) fail(503);
  let lo = created, hi = task.revision;
  while (hi - lo > 1) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (at(mid).task.pendingChecks?.[index]?.key === key) hi = mid;
    else lo = mid;
  }
  const first = (hi === task.revision ? task : at(hi).task).pendingChecks?.[index];
  if (!first || first.kind !== kind || first.key !== key) fail(503);
  const prior = at(lo).task.decisions.find(d => d.key === key);
  if (!prior || prior.kind !== kind) fail(503);
  return { key, kind, previous: decision(prior) };
}

function feedback(entry: JournalEntry, at: (revision: number) => JournalEntry): Feedback | undefined {
  const command = entry.event as Command | MergeFact;
  const { task, operation: { actor }, revision } = entry;
  if (command?.type === 'mergeStale') {
    const { approvalRevision } = command;
    if (actor.role !== 'mergeHost' || revision < 2 || approvalRevision !== revision - 1
      || task.phase !== 'build' || task.approved !== undefined || task.delivery !== undefined
      || task.deliveryKey !== undefined || task.mergeCommit !== undefined) fail(503);
    const previous = at(revision - 1);
    const approval = previous.event as Command;
    if (previous.operation.actor.role !== 'user' || approval?.type !== 'deliver' || approval.op !== 'merge'
      || !text(approval.key) || previous.task.phase !== 'merging' || !previous.task.approved
      || previous.task.mergeCommit !== undefined || previous.task.requirement !== task.requirement
      || previous.task.contract !== task.contract || previous.task.submission !== task.submission) fail(503);
    return { revision, requirement: task.requirement, contract: task.contract, type: 'mergeStale',
      approvalRevision, pass: false, reason: '合并前复核未通过，旧批准已失效，未合入' };
  }
  if (command?.type !== 'review' && command?.type !== 'accept') return;
  const version = command.type === 'review' ? command.proposal.version : command.version;
  if (actor.role !== 'analyst' || actor.sessionId !== task.owners.analyst || !positive(version)
    || typeof command.pass !== 'boolean' || !text(command.reason)
    || (command.type === 'review' ? version !== task.contract || command.proposal.requirement !== task.requirement
      : version !== task.submission)) fail(503);
  return { revision, requirement: task.requirement, contract: task.contract, type: command.type,
    version, pass: command.pass, reason: command.reason };
}

/** 仅供宿主从已认证的主会话请求调用。每页重新授权；只返回业务字段，不返回登记、日志或回执。 */
export function readHubRoleContext(deps: RoleContextDeps, binding: RoleContextBinding,
  page: RoleContextPage = { offset: 0, limit: 8 }) {
  try {
    const { sessionId, taskId, revision, workspaceId } = binding;
    if (binding.authorizedMain !== true || !text(sessionId) || !positive(taskId) || !positive(revision) || !text(workspaceId)) fail(403);
    const task = deps.store.bySession(sessionId);
    if (!task || task.id !== taskId || task.workspaceId !== workspaceId || deps.workspaceAllowed(workspaceId) !== true) fail(403);
    const { analyst, architect } = task.owners;
    if (!text(analyst) || !text(architect) || analyst === architect) fail(403);
    const role: Role = sessionId === analyst ? 'analyst' : sessionId === architect ? 'architect' : fail(403);
    if (task.revision !== revision) fail(409);
    const grant = deps.workspaceGrant(workspaceId);
    if (typeof grant !== 'symbol') fail(403);
    const key = JSON.stringify([sessionId, taskId, revision, workspaceId, role]);
    const { limit } = page;
    if (!Number.isSafeInteger(page.offset) || page.offset < 0) fail(400);
    const cursor = pages.get(deps)?.get(page.offset);
    if (page.offset && (!cursor || cursor.grant !== grant || cursor.binding !== key)) fail(409);
    const offset = cursor?.start ?? 0;
    const pending = role === 'analyst' ? task.pendingChecks?.length ?? 0 : 0;
    const total = Math.max(task.decisions.length, pending, role === 'architect' ? revision : 0);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > total || !positive(limit) || limit > 16) fail(400);
    const end = offset + Math.min(limit, total - offset);
    // 同批失效的卡通常共享二分路径，只在本页短暂复用最近几版，避免缓存整段历史。
    const recent = new Map<number, JournalEntry>();
    function at(n: number) {
      const cached = recent.get(n);
      if (cached) return cached;
      const row = deps.entryAt(taskId, n);
      if (!row || row.taskId !== taskId || row.revision !== n || row.task.id !== taskId || row.task.revision !== n
        || row.task.workspaceId !== workspaceId || row.task.owners.analyst !== analyst || row.task.owners.architect !== architect) fail(503);
      if (role === 'analyst') {
        if (recent.size >= 16) recent.clear();
        recent.set(n, row);
      }
      return row;
    }
    const common = { taskId, revision, phase: task.phase, requirement: task.requirement, contract: task.contract,
      submission: task.submission, baseline: task.baseline && baseline(task.baseline),
      intentKey: task.intentKey, deliveryKey: task.deliveryKey,
      proposal: task.proposal && proposal(task.proposal), reviewed: task.reviewed && proposal(task.reviewed),
      delivery: task.delivery && delivery(task.delivery),
      decisions: task.decisions.slice(offset, end).map(decision), decisionCount: task.decisions.length,
      offset, nextOffset: end < total ? issue(deps, { grant, binding: key, start: end }) : null };
    const result = role === 'analyst' ? {
      ...common, role: 'analyst' as const, original: task.original, pendingCount: pending,
      pendingChecks: (task.pendingChecks ?? []).slice(offset, end).map((_, i) => previousDecision(task, offset + i, at)),
    } : {
      ...common, role: 'architect' as const, feedback: Array.from({ length: end - offset }, (_, i) => feedback(at(revision - offset - i), at))
        .filter((item): item is Feedback => item !== undefined),
    };
    // 单条材料也可能过大。不能截断选项、理由或基线并让接收者误以为材料齐备。
    if (Buffer.byteLength(JSON.stringify(result)) > 64 * 1024) fail(503);
    if (deps.workspaceGrant(workspaceId) !== grant) fail(403);
    return result;
  } catch (error) {
    // 存储和授权端口可能带内部路径或操作号，不透传原异常。
    fail(error instanceof HubError ? error.status : 503);
  }
}
