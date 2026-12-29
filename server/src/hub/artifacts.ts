import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { HubError, type Artifact, type Delivery, type HubTask, type Proposal } from './contract.js';
import { transition } from './rules.js';

/** 登记时固定归属、摘要和观测事实；bytes 是本次重新取得的内容，不是提交者给的副本。 */
export type RegisteredArtifact = Readonly<Artifact & {
  taskId: number;
  workspaceId: string;
  architectSessionId: string;
  requirement: number;
  contract: number;
  bytes: Uint8Array;
} & ({ kind: 'proposal'; wiring: readonly string[] } | {
  kind: 'run';
  version: number;
  commit: string;
  base: string;
  criterion: string;
  wiring: string;
  /** 宿主从实际入口观测到的链路及其对应的复审清单项，不能由模型填写。 */
  entryObserved: boolean;
  covers: readonly string[];
  environment: string;
  method: string;
  result: 'pass' | 'fail' | 'untested';
})>;

/** 同一次核验使用一致的只读快照。只按不透明登记号查找，禁止把 ref 当路径或网址。 */
export interface ArtifactRegistry {
  snapshot(taskId: number, workspaceId: string): {
    readonly commit: string;
    readonly base: string;
    readonly environment: string;
    lookup(ref: string): RegisteredArtifact | undefined;
  } | undefined;
}

function current(ok: unknown): asserts ok {
  if (!ok) throw new HubError(409, '工件、接线或实测证据与当前版本不符');
}
function read<T>(load: () => T | undefined): T {
  try {
    const value = load();
    if (value != null) return value;
  } catch { /* 不将登记库内部错误带给调用方。 */ }
  throw new HubError(503, '无法核实工件或测试记录');
}

function verify(registry: ArtifactRegistry, task: HubTask, proposal?: Proposal, delivery?: Delivery, submitting = false) {
  const snapshot = read(() => registry.snapshot(task.id, task.workspaceId));
  function resolve(artifact: Artifact) {
    const record = read(() => snapshot.lookup(artifact.ref));
    if (record.ref !== artifact.ref || record.taskId !== task.id || record.workspaceId !== task.workspaceId
      || record.architectSessionId !== task.owners.architect) throw new HubError(403, '工件不属于当前任务负责人');
    current(record.requirement === task.requirement && record.contract === task.contract
      && record.digest === artifact.digest && record.bytes instanceof Uint8Array && record.bytes.length > 0
      && createHash('sha256').update(record.bytes).digest('hex') === record.digest);
    return record;
  }
  if (proposal) {
    const design = resolve(proposal.artifact);
    current(design.kind === 'proposal' && isDeepStrictEqual(design.wiring, proposal.wiring));
  }
  if (!delivery) return;
  current(snapshot.commit === delivery.commit && snapshot.base === delivery.base);
  const planned = new Set(proposal?.wiring);
  const remaining = new Set(planned);
  let needsRepair = false;
  for (const evidence of delivery.evidence) {
    const run = resolve(evidence.log);
    current(run.kind === 'run' && run.version === delivery.version && run.commit === snapshot.commit
      && run.base === snapshot.base && run.environment === snapshot.environment && run.environment === evidence.environment
      && run.criterion === evidence.criterion && run.wiring === evidence.wiring && run.method === evidence.method
      && evidence.result === run.result);
    if (run.result !== 'pass') {
      // 仅提交时可交回失败或未测的登记，不计入实际覆盖。
      current(submitting);
      needsRepair = true;
      continue;
    }
    current(run.entryObserved === true);
    if (proposal) {
      current(Array.isArray(run.covers) && run.covers.length > 0);
      for (const item of run.covers) {
        current(planned.has(item));
        remaining.delete(item);
      }
    }
  }
  current(needsRepair || remaining.size === 0);
}

/** 直接作为 HubApi 的 transition 依赖。先由规则核权、校验逐点覆盖，再查宿主事实；退回不依赖失效工件。 */
export function artifactTransition(registry: ArtifactRegistry): typeof transition {
  return (task, actor, command, now) => {
    const change = transition(task, actor, command, now);
    const next = change.task;
    if (command.type === 'propose' || (command.type === 'review' && command.pass)) {
      verify(registry, next, next.proposal);
    } else if (command.type === 'submit' || (command.type === 'accept' && command.pass)
      || (command.type === 'deliver' && command.op === 'merge')) {
      verify(registry, next, next.reviewed, next.delivery, command.type === 'submit');
    }
    return change;
  };
}
