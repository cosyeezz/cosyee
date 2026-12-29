import { HubError } from './contract.js';
import type { LetterProofDeps } from './letterProof.js';
import type { RoleChannelDeps } from './roleChannel.js';

type LetterScope = Pick<LetterProofDeps, 'execution' | 'currentTurn'> & Pick<RoleChannelDeps, 'withLetter'>;
type Origin = Parameters<RoleChannelDeps['withLetter']>[0];

function valid(value: unknown): value is string {
  return typeof value === 'string' && !!value && value.trim() === value;
}
function deny(): never { throw new HubError(403, '当前回合不能使用该来信登记'); }

/** 仅桥接宿主已核准的同步调用，不签发登记，也不跨异步边界传递。 */
export function createLetterScope(currentTurn: LetterProofDeps['currentTurn']): LetterScope {
  let busy = false;
  let active: Origin | undefined;

  function live() {
    const turn = currentTurn();
    if (!turn) return;
    const { sessionId, turnId } = turn;
    if (valid(sessionId) && valid(turnId)) return Object.freeze({ sessionId, turnId });
  }
  function matches(origin: Origin) {
    const turn = live();
    return !!turn && turn.sessionId === origin.sessionId && turn.turnId === origin.turnId;
  }
  function execution() {
    if (active && !matches(active)) active = undefined;
    return active;
  }
  const withLetter: RoleChannelDeps['withLetter'] = (origin, run) => {
    // 读取登记或查询实时授权时也不能嵌套进入，内层失败不能清掉外层登记。
    if (busy) deny();
    busy = true;
    try {
      if (!origin || !Object.hasOwn(origin, 'letterId')) deny();
      const { authorizedMain, sessionId, taskId, revision, operationId, turnId, letterId } = origin;
      if (authorizedMain !== true || !valid(sessionId) || !valid(turnId) || !valid(operationId)
        || !Number.isSafeInteger(taskId) || taskId < 1 || !Number.isSafeInteger(revision) || revision < 1
        || (letterId !== null && !valid(letterId))) deny();
      const copy = Object.freeze({ authorizedMain, sessionId, taskId, revision, operationId, turnId, letterId });
      if (!matches(copy)) deny();
      active = copy;
      const result: unknown = run();
      active = undefined;
      // TypeScript 的 void 回调也可传入 async 函数，不能把它当作同步完成。
      if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
        if (result instanceof Promise) void result.catch(() => {});
        deny();
      }
    } finally {
      active = undefined;
      busy = false;
    }
  };
  return Object.freeze({ execution, currentTurn: live, withLetter });
}
