import { createHash } from 'node:crypto';
import type { HubTask, Proposal } from './contract.js';

function fingerprint(fields: unknown[]) {
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

function design(p?: Proposal) {
  return p && [p.version, p.requirement, p.artifact.ref, p.artifact.digest, p.wiring];
}

/** 固定字段顺序，保留列表顺序；不绑定流转版本、阶段和交付回执。 */
export function artifactSemantics(task: HubTask): { proposal: string; run: string } {
  const b = task.baseline;
  // 设计的目标契约号由授权另核，提审本身会递增 task.contract。
  const proposal = fingerprint(['hub-proposal-v1', task.id, task.workspaceId, task.owners.analyst,
    task.owners.architect, task.original, task.requirement,
    b && [b.goal, b.criteria, b.scope, b.simpleFix, b.singleModule, b.unchangedContract, b.rationale],
    task.decisions.map(d => [d.key, d.kind, d.question, d.options.map(o => [o.id, o.label, o.effect]), d.answer]),
    (task.pendingChecks ?? []).map(d => [d.key, d.kind])]);
  const run = fingerprint(['hub-run-v1', proposal, task.contract, design(task.proposal), design(task.reviewed)]);
  return { proposal, run };
}
