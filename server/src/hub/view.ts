import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { FlowEntry, HubItem } from '../../../web/src/ui/hub/types.js';
import type { Command, Delivery, HubTask, JournalEntry, MergeFact, Phase, TaskStore } from './contract.js';
import type { FrontRecord } from './front.js';

export interface Workspace {
  id: string;
  name: string;
  path: string;
  description: string;
  aliases: string[];
  disabled: boolean;
  lastUsed: string;
}
export interface HubSnapshot {
  revision: number;
  items: HubItem[];
  flow: FlowEntry[];
  workspaces: Workspace[];
}

type Event = Command | MergeFact | { type: 'create'; text: string; workspaceId: string };
const stages: Record<Phase, string> = {
  analysis: '需求分析', intent: '等待确认意图', design: '架构设计', review: '契约复审',
  build: '实现与验证', acceptance: '分析员验收', delivery: '等待确认交付',
  merging: '已批准，等待合并', merged: '合并结果待核实', abandoned: '已放弃，未合入',
};
const results = { pass: '通过', fail: '失败', untested: '未测' };

function summary(d: Delivery) {
  return `交付 v${d.version}（需求 v${d.requirement}，契约 v${d.contract}，提交 ${d.commit}，基线 ${d.base}）：${d.summary}`;
}

function verification(d: Delivery) {
  return d.evidence.map(e => `${e.criterion}：${results[e.result]}；接线：${e.wiring}；环境：${e.environment}；方法：${e.method}；证据：${e.log.ref}（${e.log.digest}）`).join('\n');
}

// 不能用批准、受理、候选提交或操作号代替目标上的实际提交。
function mergedCommit(t: HubTask) {
  if (t.phase !== 'merged' || typeof t.mergeCommit !== 'string') return;
  const commit = t.mergeCommit.trim();
  const candidate = t.approved ?? t.delivery;
  if (commit && !commit.startsWith('hub:merge:') && commit !== candidate?.commit && commit !== candidate?.base) return commit;
}

function mergeResult(commit?: string) {
  return commit ? `已合并 · 合入提交 ${commit}` : stages.merged;
}

const staleFact = '合并前复核未通过，旧批准已失效，未合入';
const staleResult = `${staleFact}。不会自动返工，请直接回复本任务重开。重新核验、提交新证据并通过验收后，需再次确认合并。`;

function item(t: HubTask, project?: string, stale = false): HubItem {
  const commit = mergedCommit(t);
  const closed = !!commit || t.phase === 'abandoned';
  const canReply = !['merging', 'merged', 'abandoned'].includes(t.phase);
  const pending = canReply && t.decisions.some(d => d.answer === undefined);
  const attention = stale || t.phase === 'intent' || t.phase === 'delivery' || pending;
  const stage = t.phase === 'merged' ? mergeResult(commit) : stages[t.phase];
  const meta = stage + (stale ? ` · ${staleResult}` : '') + (pending ? ' · 等待用户决定' : '');
  const d = t.delivery;
  return {
    id: t.id, title: t.original, machine: '本机', project, updatedAt: t.updatedAt, canReply,
    agent: '分析员 · 架构师', meta, state: closed ? 'done' : attention ? 'attention' : 'running',
    report: {
      conclusion: d ? `${meta} · ${summary(d)}` : meta,
      ...(d && { verify: verification(d), risk: d.risks.join('\n') }),
    },
  };
}

function frontText(record: FrontRecord): string {
  switch (record.state) {
    case 'answer':
    case 'clarify': return record.reply ?? '前台回复尚未核实';
    case 'pending': return '消息已保存，等待发送。';
    case 'accepted': return '管家已收到，等待回复。';
    case 'unknown': return '正在等待管家回复，请勿重复发送。';
  }
}

function timeline(entries: JournalEntry[], front: readonly FrontRecord[], merged: HubTask[]) {
  if (!front.length && !merged.length) return entries;
  const time = (e: JournalEntry | FrontRecord | HubTask) =>
    'operation' in e ? e.operation.at : 'updatedAt' in e ? e.updatedAt : e.at;
  // 同毫秒任务沿用提交顺序，前台按首次来信顺序；不改写宿主快照。
  return [...entries, ...front, ...merged].sort((a, b) => time(a) - time(b)
    || ('seq' in a ? a.seq : 0) - ('seq' in b ? b.seq : 0));
}

/** 历史卡来自当时的任务，是否可操作只看当前任务。 */
export function buildHubSnapshot(data: ReturnType<TaskStore['snapshot']>, workspaces: Workspace[], now: number,
  front: readonly FrontRecord[] = [], mergeAvailable = true): HubSnapshot {
  const projects = new Map(workspaces.map(w => [w.id, w.name]));
  const tasks = new Map(data.tasks.map(t => [t.id, t]));
  const decisions = new Map(data.tasks.flatMap(t => t.decisions.map(d => [d.key, d] as const)));
  const flow: FlowEntry[] = [];
  const receipts = new Set<number>();
  const replies = new Map<string, string>();
  const approvals = new Map<number, { revision: number; key: string }>();
  const staleFacts = new Set<JournalEntry>();
  const staleTasks = new Set<number>();
  for (const entry of data.entries) {
    const { taskId, revision, operation, task } = entry;
    const event = entry.event as Event;
    if (operation.actor.role === 'mergeHost') {
      const approval = approvals.get(taskId);
      const current = tasks.get(taskId);
      if (event.type === 'mergeStale' && approval && approval.revision === event.approvalRevision
        && revision === approval.revision + 1 && task.id === taskId && task.revision === revision
        && task.phase === 'build' && task.approved === undefined && task.delivery === undefined
        && task.deliveryKey === undefined && task.mergeCommit === undefined && current
        && (current.revision > revision || isDeepStrictEqual(current, task))) {
        staleFacts.add(entry);
        replies.set(approval.key, '旧批准已失效');
        if (current.revision === revision) staleTasks.add(taskId);
      }
      approvals.delete(taskId);
      continue;
    }
    if (event.type === 'deliver' && event.op === 'merge' && operation.actor.role === 'user'
      && task.id === taskId && task.revision === revision && task.phase === 'merging' && task.approved) {
      approvals.set(taskId, { revision, key: event.key });
    }
    if (event.type === 'decide') replies.set(event.key, event.optionId);
    if (event.type === 'intent') replies.set(event.key, event.correction ? `已纠正：${event.correction}` : '已确认意图');
    if (event.type === 'deliver') replies.set(event.key, event.op === 'merge' ? '已批准合并' : event.op === 'abandon' ? '已放弃' : '要求修改');
  }
  // 合入是宿主事实，不是用户命令；按任务最终更新时间单独展示一次。
  for (const entry of timeline(data.entries, front, data.tasks.filter(t => t.phase === 'merged'))) {
    if ('phase' in entry) {
      const commit = mergedCommit(entry);
      flow.push({ kind: 'notice', key: `merge-result:${entry.id}`, itemId: entry.id,
        tone: commit ? 'ok' : 'warn', text: mergeResult(commit) });
      continue;
    }
    if (!('operation' in entry)) {
      const key = `front:${createHash('sha256').update(entry.id).digest('base64url')}`;
      flow.push({ kind: 'user', key: `${key}:user`, text: entry.text },
        { kind: 'front', key, text: frontText(entry),
          ...(entry.state === 'answer' || entry.state === 'clarify' ? {} : { waiting: true }) });
      continue;
    }
    const { taskId: itemId, revision, task, event: raw, operation } = entry;
    const current = tasks.get(itemId);
    if (!current) continue;
    const event = raw as Event;
    const key = `event:${itemId}:${revision}`;
    const notice = (text: string, tone: 'warn' | 'info' | 'ok' = 'info') => {
      flow.push({ kind: 'notice', key, itemId, tone, text });
    };
    if (operation.actor.role === 'mergeHost') {
      if (staleFacts.has(entry)) notice(current.revision === revision ? staleResult : staleFact, 'warn');
      continue;
    }
    switch (event.type) {
      case 'create':
        if (receipts.has(itemId)) break;
        receipts.add(itemId);
        flow.push({ kind: 'user', key, text: task.original }, {
          kind: 'front', key: `receipt:${itemId}`,
          receipts: [{ id: itemId, title: task.original, machine: '本机', how: '已建单 · 分析员与架构师负责' }],
        });
        break;
      case 'supplement':
        flow.push({ kind: 'user', key, text: event.text });
        break;
      case 'baseline': {
        const card = task.intentKey;
        if (!card) break;
        const { goal, scope, criteria } = event.baseline;
        const active = current.phase === 'intent' && current.intentKey === card;
        const seconds = Math.ceil(Math.max(0, Math.min(20_000, operation.at + 20_000 - now)) / 1000);
        flow.push({ kind: 'intent', key: card, itemId, goal, effects: [...scope, ...criteria.map(c => `验收：${c}`)],
          seconds: active ? seconds : 0, ...(!active && { settled: `${goal} · ${replies.get(card) ?? '已失效'}` }) });
        break;
      }
      case 'intent':
        if (event.correction) flow.push({ kind: 'user', key, text: event.correction });
        break;
      case 'ask': {
        // ask 只追加一个决定；不要随每次任务快照重发所有问题。
        const d = task.decisions.at(-1);
        if (!d) break;
        const latest = decisions.get(d.key);
        const active = latest && latest.answer === undefined && !['merging', 'merged', 'abandoned'].includes(current.phase);
        const answer = d.options.find(o => o.id === (latest?.answer ?? replies.get(d.key)));
        const result = answer ? `${answer.label}：${answer.effect}` : '';
        flow.push({ kind: 'decide', key: d.key, itemId, question: d.question,
          options: d.options.map(({ id, label, effect }) => ({ id, label, effect })),
          ...(!active && { settled: [d.question, result, !latest || !answer ? '已失效' : ''].filter(Boolean).join(' · ') }) });
        break;
      }
      case 'decide': break; // 选择显示在原问题上。
      case 'expand': notice(`范围扩大：${event.reason}`, 'warn'); break;
      case 'propose': notice(`契约 v${task.contract} 提审：${event.wiring.join('；')}`); break;
      case 'review':
        notice(`契约 v${event.proposal.version} 复审${event.pass ? '通过' : '退回'}：${event.reason}`, event.pass ? 'ok' : 'warn');
        break;
      case 'submit': {
        const d = event.delivery;
        notice([summary(d), verification(d), ...d.risks.map(r => `风险：${r}`), ...d.choices.map(c => `选择：${c}`)].join('\n'));
        break;
      }
      case 'accept': {
        if (!event.pass) {
          notice(`交付 v${event.version} 验收退回：${event.reason}`, 'warn');
          break;
        }
        const { deliveryKey: card, delivery: d } = task;
        if (!card || !d) break;
        const active = current.phase === 'delivery' && current.deliveryKey === card
          && !current.approved && current.submission === d.version && current.requirement === d.requirement
          && current.contract === d.contract && isDeepStrictEqual(current.delivery, d);
        flow.push({ kind: 'deliver', key: card, itemId, summary: summary(d), alsoPushed: [], choices: [...d.choices],
          unverified: d.evidence.filter(e => e.result !== 'pass').map(e => `${e.criterion}：${results[e.result]}`),
          ...(!active && { settled: `交付 v${d.version} · ${replies.get(card) ?? '已失效'}` }),
          ...(active && !mergeAvailable && { mergeAvailable: false as const }) });
        break;
      }
      case 'deliver':
        if (event.op === 'revise' && event.text) flow.push({ kind: 'user', key, text: event.text });
        if (event.op === 'merge' && current.phase === 'merging' && current.revision === revision) notice(stages.merging);
        break;
    }
  }
  return {
    revision: data.revision, items: data.tasks.map(t => item(t, projects.get(t.workspaceId), staleTasks.has(t.id))), flow,
    workspaces: workspaces.map(({ id, name, path, description, aliases, disabled, lastUsed }) =>
      ({ id, name, path, description, aliases: [...aliases], disabled, lastUsed })),
  };
}
