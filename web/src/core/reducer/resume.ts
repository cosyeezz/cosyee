// AgentAppend 续跑和跨轮进度仍使用最初 AgentStart 的 tool_use_id。
import type { SubagentRun } from '@cosyee/shared';
import { cloneTurn, type ConvState, type Draft } from './core';

function find(list: SubagentRun[], toolUseId: string): SubagentRun | undefined {
  for (let j = list.length - 1; j >= 0; j--) {
    const run = list[j];
    if (run.delegate && run.toolUseId === toolUseId) return run;
  }
  return undefined;
}

/** 找到委派并确保它在当前轮、处于运行中；更早轮的原件保持不变。 */
export function resolveRun(s: ConvState, d: Draft, toolUseId: string): SubagentRun | undefined {
  let run = find(d.turn.subagents, toolUseId);
  for (let i = s.turns.length - 2; !run && i >= 0; i--) {
    const old = find(s.turns[i].subagents, toolUseId);
    if (old) {
      run = { ...old, afterStep: d.turn.steps.length, turn: cloneTurn(old.turn) };
      d.turn.subagents.push(run);
    }
  }
  if (run && run.status !== 'running') {
    run.background = true;
    run.status = 'running';
    delete run.delegateState;
    run.turn.status = 'running';
    delete run.turn.endedAt;
    delete run.turn.reason;
  }
  return run;
}

/** 该委派最近一份运行（从新到旧）是否已经结束 */
export function delegateEnded(s: ConvState, toolUseId: string): boolean {
  for (let i = s.turns.length - 1; i >= 0; i--) {
    const run = find(s.turns[i]!.subagents, toolUseId);
    if (run) return run.status !== 'running';
  }
  return false;
}
