import { HubError, type JournalEntry, type Letter, type TaskStore } from './contract.js';
import type { HubRoleCall, HubRoleDeps } from './roleTools.js';

export interface LetterProofDeps {
  store: Pick<TaskStore, 'bySession'>;
  /** 当前工具执行的原始宿主登记。仅明确无关联时登记 null；不能从工具参数或最近来信补齐。 */
  execution(): (Readonly<HubRoleCall> & { turnId: string; letterId: string | null }) | undefined;
  /** 独立读取仍获准执行的主回合；结束、撤权或无法确认返回 undefined。 */
  currentTurn(): { sessionId: string; turnId: string } | undefined;
  /** 同库按唯一键点查，state 取实时列。 */
  letterById(id: string): Letter | undefined;
  entryAt(taskId: number, revision: number): JournalEntry | undefined;
}

function text(value: unknown): value is string { return typeof value === 'string' && !!value.trim(); }
function reject(status: 403 | 409 | 503): never {
  throw new HubError(status, '无法核实本次管家操作的来信关联');
}

export function createVerifiedLetter(deps: LetterProofDeps): HubRoleDeps['verifiedLetter'] {
  return (call, role) => {
    try {
      const { sessionId, taskId, revision, operationId } = call;
      const origin = deps.execution();
      const turn = deps.currentTurn();
      if (!origin || !turn || !text(turn.turnId)) reject(503);
      if (call.authorizedMain !== true || origin.authorizedMain !== true || !text(sessionId) || !text(operationId)
        || !Number.isSafeInteger(taskId) || taskId < 1 || !Number.isSafeInteger(revision) || revision < 1
        || origin.sessionId !== sessionId || turn.sessionId !== sessionId || origin.turnId !== turn.turnId
        || origin.taskId !== taskId || origin.revision !== revision || origin.operationId !== operationId) reject(403);
      const task = deps.store.bySession(sessionId);
      if (!task || task.id !== taskId || (role !== 'analyst' && role !== 'architect') || task.owners[role] !== sessionId
        || !text(task.owners.analyst) || !text(task.owners.architect) || task.owners.analyst === task.owners.architect) reject(403);
      if (!Number.isSafeInteger(task.revision) || task.revision < revision) reject(409);
      if (!Object.hasOwn(origin, 'letterId')) reject(503);
      const id = origin.letterId;
      let state: Letter['state'] | undefined;
      if (id !== null) {
        if (!text(id)) reject(503);
        const letter = deps.letterById(id);
        if (!letter || letter.id !== id) reject(503);
        if (letter.taskId !== taskId || letter.sessionId !== sessionId || letter.to !== role) reject(403);
        if (!Number.isSafeInteger(letter.revision) || letter.revision < 1 || letter.revision > revision) reject(409);
        state = letter.state;
        if (task.revision === revision) {
          if (state !== 'accepted') reject(409);
          const source = deps.entryAt(taskId, letter.revision);
          if (!source || source.taskId !== taskId || source.revision !== letter.revision
            || source.task.id !== taskId || source.task.revision !== letter.revision) reject(503);
          if (source.task.owners.analyst !== task.owners.analyst || source.task.owners.architect !== task.owners.architect) reject(403);
        }
      }
      if (task.revision === revision) return id;
      // 旧版本只可能重放紧接该版本提交的操作。命令语义仍由 HubApi.submit 的指纹核对。
      const entry = deps.entryAt(taskId, revision + 1);
      if (!entry || entry.taskId !== taskId || entry.revision !== revision + 1) reject(503);
      const { actor, handledLetterId, id: savedId } = entry.operation;
      if (actor.role !== role || actor.sessionId !== sessionId || savedId !== JSON.stringify(['session', sessionId, operationId])
        || handledLetterId !== (id ?? undefined) || (id !== null && state !== 'handled')) reject(409);
      return id;
    } catch (error) {
      reject(error instanceof HubError && (error.status === 403 || error.status === 409) ? error.status : 503);
    }
  };
}
