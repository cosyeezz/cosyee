import { createHash } from 'node:crypto';
import type { RoleChannelDeps, RoleRegistration } from './roleChannel.js';

type Ref = Parameters<RoleChannelDeps['registration']>[0];
type Turn = RoleChannelDeps['original'] & Readonly<{
  turnId: string;
  turnGeneration: symbol;
  /** 宿主已逐项核对开轮回执与信箱预留；空列表也须明确证明无原信。 */
  messageIds: readonly string[];
  letterId: string | null;
}>;

export interface CallRegistryDeps {
  /** 只读当前仍获准的主回合；撤权、结束、无法核实均返回 undefined。 */
  current(): Turn | undefined;
  /** 独立于驱动查询的原始主调用证明。每次执行使用新的实例代次，重放保留原号和原名。 */
  mainCall(): (Ref & Readonly<{
    source: 'main'; generation: symbol; turnGeneration: symbol; instance: object;
  }>) | undefined;
}

function valid(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 4096 && value.trim() === value;
}
function local(value: unknown): value is symbol {
  return typeof value === 'symbol' && Symbol.keyFor(value) === undefined;
}
function verified(turn: Turn | undefined): turn is Turn {
  if (!turn || turn.kind !== 'owner' || turn.authorizedMain !== true || !local(turn.generation) || !local(turn.turnGeneration)
    || (turn.role !== 'analyst' && turn.role !== 'architect') || !valid(turn.workspaceId) || !valid(turn.sessionId)
    || !valid(turn.accountId) || !valid(turn.turnId) || !Number.isSafeInteger(turn.taskId) || turn.taskId < 1
    || !Number.isSafeInteger(turn.revision) || turn.revision < 1 || !Array.isArray(turn.messageIds)
    || !Object.hasOwn(turn, 'letterId')) return false;
  return turn.letterId === null ? turn.messageIds.length === 0
    : valid(turn.letterId) && turn.messageIds.length === 1 && turn.messageIds[0] === turn.letterId;
}

/** 一个已核主回合一张表。不得跨回合刷新；结束时由宿主 close。 */
export function createCallRegistry(deps: CallRegistryDeps) {
  const used = new WeakSet<object>();
  const calls = new Map<string, { name: string; active?: { instance: object; entry: RoleRegistration } }>();
  let closed = false;
  function close() { closed = true; calls.clear(); }
  function readTurn() {
    try {
      const turn = deps.current();
      if (verified(turn)) {
        const { sessionId, accountId, turnId, generation, turnGeneration, role, workspaceId, taskId, revision, letterId } = turn;
        return { sessionId, accountId, turnId, generation, turnGeneration, role, workspaceId, taskId, revision, letterId };
      }
    } catch { /* 无证明 */ }
  }
  const original = readTurn();
  function proof() {
    if (closed || !original) return;
    try {
      const call = deps.mainCall();
      const turn = readTurn();
      if (!turn || turn.generation !== original.generation || turn.turnGeneration !== original.turnGeneration
        || turn.sessionId !== original.sessionId || turn.accountId !== original.accountId || turn.turnId !== original.turnId
        || turn.role !== original.role || turn.taskId !== original.taskId || turn.revision !== original.revision
        || turn.workspaceId !== original.workspaceId || turn.letterId !== original.letterId) {
        close();
        return;
      }
      if (!closed && call?.source === 'main' && call.instance && typeof call.instance === 'object' && call.generation === turn.generation
        && call.turnGeneration === turn.turnGeneration && call.sessionId === turn.sessionId && call.accountId === turn.accountId
        && call.turnId === turn.turnId && valid(call.toolUseId) && valid(call.name)) return call;
    } catch { close(); }
  }

  function register() {
    const call = proof();
    if (!original || !call || closed) return;
    const { toolUseId, name, instance } = call;
    const previous = calls.get(toolUseId);
    // 已释放的号仍保留原名，不能靠换名或淘汰旧记录绕过同号异义检查。
    if (used.has(instance) || (previous ? previous.name !== name : calls.size >= 1024)) return;
    used.add(instance);
    const { sessionId, accountId, turnId, generation, taskId, revision, workspaceId, role, letterId } = original;
    const operationId = createHash('sha256').update(JSON.stringify([sessionId, accountId, turnId, toolUseId])).digest('hex');
    const callGeneration = Symbol();
    const entry: RoleRegistration = Object.freeze({ kind: 'owner', authorizedMain: true, generation, taskId, revision,
      workspaceId, role, sessionId, accountId, turnId, toolUseId, name, letterId, operationId, callGeneration });
    calls.set(toolUseId, { name, active: { instance, entry } });
    return () => {
      const slot = calls.get(toolUseId);
      if (slot?.active?.entry.callGeneration === callGeneration) delete slot.active;
    };
  }

  const registration: RoleChannelDeps['registration'] = ref => {
    const call = proof();
    if (!call || closed) return;
    const active = calls.get(call.toolUseId)?.active;
    if (!active || active.instance !== call.instance || active.entry.name !== call.name) return;
    const { entry } = active;
    if (entry.sessionId === ref.sessionId && entry.accountId === ref.accountId && entry.turnId === ref.turnId
      && entry.toolUseId === ref.toolUseId && entry.name === ref.name) return entry;
  };
  return { register, registration, close };
}
