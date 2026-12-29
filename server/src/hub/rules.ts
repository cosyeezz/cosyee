import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { HubError, type Actor, type Artifact, type Baseline, type Change, type Command,
  type Decision, type Delivery, type HubTask, type Notice, type Phase, type Proposal } from './contract.js';

function valid(ok: unknown): asserts ok {
  if (!ok) throw new HubError(400, '任务指令或交接材料不完整');
}
function current(ok: unknown): asserts ok {
  if (!ok) throw new HubError(409, '任务阶段、版本或授权已变化，请核对最新任务');
}
function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
}
function only(value: object, ...fields: string[]) {
  return Object.keys(value).every(field => fields.includes(field));
}
function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}
function list(values: unknown, minimum = 0): values is string[] {
  if (!Array.isArray(values) || values.length < minimum) return false;
  for (const value of values) if (!text(value)) return false;
  return true;
}
function positive(n: number) { return Number.isSafeInteger(n) && n > 0; }
function artifact(a: Artifact) { return object(a) && only(a, 'ref', 'digest') && text(a.ref) && text(a.digest); }
function baseline(b?: Baseline): b is Baseline {
  return object(b) && only(b, 'goal', 'criteria', 'scope', 'simpleFix', 'singleModule', 'unchangedContract', 'rationale')
    && text(b.goal) && text(b.rationale) && list(b.scope, 1) && list(b.criteria, 1)
    && new Set(b.criteria.map(c => c.trim())).size === b.criteria.length
    && [b.simpleFix, b.singleModule, b.unchangedContract].every(flag => typeof flag === 'boolean');
}
function question(d: Omit<Decision, 'key' | 'answer'>) {
  if (!object(d) || !['behavior', 'data', 'cost', 'reduction', 'conflict'].includes(d.kind)
    || !text(d.question) || !Array.isArray(d.options) || d.options.length < 2) return false;
  const ids = new Set<string>();
  for (const option of d.options) {
    if (!object(option) || !only(option, 'id', 'label', 'effect') || !text(option.id) || !text(option.label) || !text(option.effect)
      || ids.has(option.id.trim())) return false;
    ids.add(option.id.trim());
  }
  return true;
}
// 重分析只留下待核对的索引；原问题、选项和回答留在对应版本的日志中。
type Reanalysis = HubTask & { pendingChecks?: Pick<Decision, 'key' | 'kind'>[] };
type DecisionCheck = { key: string; reason: string; replacement: string | null };
function checkApplicability(task: Reanalysis, checks: DecisionCheck[] = []) {
  const pending = task.pendingChecks ?? [];
  valid(Array.isArray(checks));
  current(checks.length === pending.length);
  if (!pending.length) return;
  const previous = new Map(pending.map(d => [d.key, d.kind]));
  const active = new Map(task.decisions.map(d => [d.key, d.kind]));
  for (const check of checks) {
    valid(object(check) && only(check, 'key', 'reason', 'replacement') && text(check.key) && text(check.reason));
    const kind = previous.get(check.key);
    current(kind && previous.delete(check.key));
    // 只有显式 null 表示不再适用；仍适用必须先 ask，不能复用旧答。
    if (check.replacement !== null) {
      valid(text(check.replacement));
      current(active.get(check.replacement) === kind && active.delete(check.replacement));
    }
  }
}
function decided(task: Reanalysis) {
  if (task.pendingChecks?.length) return false;
  const keys = new Set<string>();
  for (const d of task.decisions) {
    if (!question(d) || !text(d.key) || keys.has(d.key) || !d.options.some(o => o.id === d.answer)) return false;
    keys.add(d.key);
  }
  return true;
}
function owner(task: HubTask, actor: Actor) {
  const owners = task.owners;
  if (!object(owners) || !text(owners.analyst) || !text(owners.architect)
    || owners.analyst === owners.architect || !object(actor)) return false;
  if (actor.role === 'user') return only(actor, 'role');
  return only(actor, 'role', 'sessionId') && (actor.role === 'architect' || actor.role === 'analyst')
    && actor.sessionId === owners[actor.role];
}
function simple(t: HubTask, b: Baseline) {
  return t.contract === 0 && b.simpleFix && b.singleModule && b.unchangedContract;
}
function matches(t: HubTask, p?: Proposal): p is Proposal {
  return object(p) && positive(t.contract) && p.version === t.contract && p.requirement === t.requirement
    && artifact(p.artifact) && list(p.wiring, 1);
}
function authorized(t: HubTask) {
  if (!positive(t.requirement) || !baseline(t.baseline) || !decided(t) || t.intentKey !== undefined) return false;
  if (simple(t, t.baseline)) return !t.proposal && !t.reviewed;
  return matches(t, t.proposal) && isDeepStrictEqual(t.proposal, t.reviewed);
}
export function canImplement(task: HubTask, actor: Actor): boolean {
  return task.phase === 'build' && owner(task, actor) && actor.role === 'architect' && authorized(task);
}

// 允许如实交回失败和未测；只有逐点且全部通过的证据才能验收。
function checkDelivery(t: HubTask, d: Delivery, version: number, passing: boolean) {
  valid(object(d) && only(d, 'version', 'requirement', 'contract', 'commit', 'base', 'summary', 'evidence', 'risks', 'choices')
    && positive(d.version) && positive(d.requirement) && Number.isSafeInteger(d.contract)
    && text(d.commit) && text(d.base) && text(d.summary) && list(d.risks) && list(d.choices)
    && Array.isArray(d.evidence));
  current(authorized(t) && d.version === version && d.requirement === t.requirement && d.contract === t.contract);
  const remaining = new Set(t.baseline!.criteria);
  for (const e of d.evidence) {
    valid(object(e) && only(e, 'criterion', 'wiring', 'environment', 'method', 'result', 'log')
      && remaining.delete(e.criterion) && text(e.wiring) && text(e.environment)
      && text(e.method) && artifact(e.log) && ['pass', 'fail', 'untested'].includes(e.result));
    if (passing) current(e.result === 'pass');
  }
  valid(remaining.size === 0);
}

const commandFields: Record<Command['type'], string[]> = {
  supplement: ['text'], baseline: ['baseline', 'decisionChecks'], intent: ['key', 'correction'], ask: ['decision'],
  decide: ['key', 'optionId'], propose: ['artifact', 'wiring'], review: ['proposal', 'pass', 'reason'],
  expand: ['reason'], submit: ['delivery'], accept: ['version', 'pass', 'reason'], deliver: ['key', 'op', 'text'],
};

export function transition(task: HubTask, actor: Actor, command: Command, now: number): Change {
  valid(object(command) && positive(task.id) && positive(task.revision + 1) && Number.isSafeInteger(now));
  valid(text(command.type) && Object.hasOwn(commandFields, command.type) && only(command, 'type', ...commandFields[command.type]));
  if (!owner(task, actor)) throw new HubError(403, '发起人不是任务负责人');
  current(!['merging', 'merged', 'abandoned'].includes(task.phase));
  const next: Reanalysis = { ...task, revision: task.revision + 1, updatedAt: now };
  const notices: Notice[] = [];
  const key = (kind: string) => `${task.id}:${kind}:${next.revision}`;
  function requireRole(...roles: Actor['role'][]) {
    if (!roles.includes(actor.role)) throw new HubError(403, '发起人无权执行此操作');
  }
  function phase(...allowed: Phase[]) { current(allowed.includes(task.phase)); }
  function clearReview() {
    delete next.proposal;
    delete next.reviewed;
    delete next.delivery;
    delete next.deliveryKey;
    delete next.approved;
  }
  function reanalyze(reason: string) {
    valid(text(reason));
    clearReview();
    delete next.baseline;
    delete next.intentKey;
    next.phase = 'analysis';
    if (task.decisions.length) {
      next.pendingChecks = [...(next.pendingChecks ?? []), ...task.decisions.map(({ key, kind }) => ({ key, kind }))];
      next.decisions = [];
    }
    const keys = next.pendingChecks?.map(d => d.key).join('、');
    notices.push({ to: 'analyst', text: keys ? `${reason}\n逐项复核旧决定：${keys}。仍适用的请重新提问。` : reason });
  }
  switch (command.type) {
    case 'supplement':
      requireRole('user');
      reanalyze(command.text);
      break;
    case 'baseline':
      requireRole('analyst');
      phase('analysis', 'intent');
      valid(baseline(command.baseline));
      const sameBaseline = task.phase === 'intent' && isDeepStrictEqual(task.baseline, command.baseline);
      // 有活动决定时换版必须先走重新分析，旧卡不能随基线迁移。
      current(task.phase !== 'intent' || sameBaseline || !task.decisions.length);
      const submission: typeof command & { decisionChecks?: DecisionCheck[] } = command;
      checkApplicability(next, submission.decisionChecks);
      // 意图未确认前重提基线仍需复核，不能先以别的范围移除问题再换回原需求。
      clearReview();
      if (!sameBaseline) {
        valid(positive(task.requirement + 1));
        next.requirement++;
      }
      next.baseline = structuredClone(command.baseline);
      next.phase = 'intent';
      next.intentKey = key('intent');
      break;
    case 'intent':
      requireRole('user');
      phase('intent');
      valid(text(command.key));
      current(command.key === task.intentKey && baseline(task.baseline));
      if (command.correction !== undefined) {
        reanalyze(command.correction);
        break;
      }
      delete next.intentKey;
      delete next.pendingChecks;
      next.phase = simple(task, task.baseline) ? 'build' : 'design';
      notices.push({ to: 'architect', text: `已确认需求 v${task.requirement}：${task.baseline.goal}` });
      break;
    case 'ask': {
      requireRole('analyst', 'architect');
      phase('analysis', 'intent', 'design', 'review', 'build');
      const d = command.decision;
      valid(question(d) && only(d, 'kind', 'question', 'options'));
      next.decisions = [...task.decisions, { ...structuredClone(d), key: key('decision') }];
      if (task.proposal) {
        clearReview();
        next.phase = 'design';
      }
      break;
    }
    case 'decide': {
      requireRole('user');
      valid(text(command.key) && text(command.optionId));
      const d = task.decisions.find(item => item.key === command.key);
      current(d && d.answer === undefined);
      valid(question(d) && d.options.some(o => o.id === command.optionId));
      next.decisions = task.decisions.map(item => item === d ? { ...d, answer: command.optionId } : item);
      notices.push({ to: task.phase === 'analysis' || task.phase === 'intent' ? 'analyst' : 'architect',
        text: `用户决定 ${d.key}：${command.optionId}` });
      break;
    }
    case 'expand':
      requireRole('architect', 'analyst');
      phase('design', 'review', 'build', 'acceptance', 'delivery');
      valid(text(command.reason));
      // 保留非零契约代次，即便新基线再次声称简单也必须提审。
      if (next.contract === 0) next.contract = 1;
      reanalyze(command.reason);
      break;
    case 'propose':
      requireRole('architect');
      phase('design', 'review', 'build');
      valid(artifact(command.artifact) && list(command.wiring, 1) && positive(task.contract + 1));
      current(baseline(task.baseline) && decided(task));
      clearReview();
      next.contract++;
      next.proposal = { version: next.contract, requirement: task.requirement,
        artifact: structuredClone(command.artifact), wiring: [...command.wiring] };
      next.phase = 'review';
      notices.push({ to: 'analyst', text: `请复审契约 v${next.contract}：${command.artifact.ref}` });
      break;
    case 'review':
      requireRole('analyst');
      phase('review');
      valid(typeof command.pass === 'boolean' && text(command.reason));
      current(matches(task, task.proposal) && isDeepStrictEqual(task.proposal, command.proposal));
      if (command.pass) {
        current(decided(task));
        next.reviewed = structuredClone(task.proposal);
        next.phase = 'build';
      } else {
        clearReview();
        next.phase = 'design';
      }
      notices.push({ to: 'architect', text: `契约 v${task.contract} ${command.pass ? '通过' : '退回'}：${command.reason}` });
      break;
    case 'submit':
      requireRole('architect');
      phase('build');
      checkDelivery(task, command.delivery, task.submission + 1, false);
      next.submission++;
      next.delivery = structuredClone(command.delivery);
      next.phase = 'acceptance';
      notices.push({ to: 'analyst', text: `请验收交付 v${next.submission}：${command.delivery.summary}` });
      break;
    case 'accept':
      requireRole('analyst');
      phase('acceptance');
      valid(positive(command.version) && typeof command.pass === 'boolean' && text(command.reason));
      current(task.delivery && task.submission === command.version);
      if (command.pass) {
        checkDelivery(task, task.delivery, command.version, true);
        next.phase = 'delivery';
        next.deliveryKey = keyForDelivery(next, task.delivery);
      } else {
        delete next.delivery;
        next.phase = 'build';
        notices.push({ to: 'architect', text: `交付 v${command.version} 退修：${command.reason}` });
      }
      break;
    case 'deliver':
      requireRole('user');
      phase('delivery');
      valid(text(command.key) && ['merge', 'revise', 'abandon'].includes(command.op));
      valid(command.op === 'revise' ? text(command.text) : command.text === undefined);
      current(task.delivery && task.deliveryKey === command.key && command.key === keyForDelivery(task, task.delivery));
      delete next.deliveryKey;
      if (command.op === 'revise') {
        reanalyze(command.text!);
      } else if (command.op === 'abandon') {
        next.phase = 'abandoned';
      } else {
        checkDelivery(task, task.delivery, task.submission, true);
        next.approved = structuredClone(task.delivery);
        next.phase = 'merging';
      }
      break;
    default:
      throw new HubError(400, '不支持的任务指令');
  }
  return { task: next, notices };
}

function keyForDelivery(task: HubTask, delivery: Delivery) {
  const snapshot = JSON.stringify([task.baseline, task.reviewed, task.decisions, delivery]);
  const digest = createHash('sha256').update(snapshot).digest('hex');
  return `${task.id}:delivery:${task.revision}:${digest}`;
}
