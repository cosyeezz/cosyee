import { AsyncLocalStorage } from 'node:async_hooks';
import { createMainCallProof, type MainCallProof } from '../engine/adapters/claude/mainCallProof.js';
import type { DriverEvent } from '../engine/contract.js';
import { createCallRegistry, type CallRegistryDeps } from './callRegistry.js';
import type { LetterProofDeps } from './letterProof.js';
import type { RoleChannelDeps } from './roleChannel.js';

type Start = Readonly<Extract<DriverEvent, { kind: 'turn.start' }>['data']>;
type Owner = RoleChannelDeps['original'];
export interface MainCallBindingDeps {
  original: Owner;
  /** 仅返回本实例仍获准的主回合。start 是运行时核准后保存的同一份开轮原件。 */
  current(): (Owner & { start: Start }) | undefined;
  letterById: LetterProofDeps['letterById'];
}

const scope = new AsyncLocalStorage<() => MainCallProof | undefined>();

/** 每个宿主运行实例独占；启动时将 registration 交给租约，只有真实开轮后才能登记。 */
export function createMainCallBinding(deps: MainCallBindingDeps) {
  const original = Object.freeze({ ...deps.original });
  const started = new WeakSet<Start>();
  let active: { close(): void; registration: RoleChannelDeps['registration'] } | undefined;
  let closed = false;
  function close() {
    closed = true;
    active?.close();
  }
  function start(event: Start) {
    if (closed || !event || typeof event !== 'object' || started.has(event)) return;
    function live() {
      try {
        const owner = deps.current();
        if (!closed && owner?.start === event && owner.kind === 'owner' && owner.authorizedMain === true
          && original.kind === 'owner' && original.authorizedMain === true && owner.generation === original.generation
          && owner.sessionId === original.sessionId && owner.accountId === original.accountId && owner.role === original.role
          && owner.taskId === original.taskId && owner.revision === original.revision && owner.workspaceId === original.workspaceId) return true;
      } catch { /* 缺少当前实例证明 */ }
      return false;
    }
    if (!live()) return;
    active?.close();
    started.add(event);
    const { turnId, startedBy, messageIds } = event;
    if (typeof turnId !== 'string' || !turnId || turnId.trim() !== turnId || turnId.length > 4096
      || !Array.isArray(messageIds) || messageIds.length !== 1 || startedBy !== 'message') return;
    const letterId = messageIds[0];
    if (typeof letterId !== 'string' || !letterId || letterId.trim() !== letterId || letterId.length > 4096) return;
    const turn = Object.freeze({ ...original, turnId, turnGeneration: Symbol(), letterId, messageIds: Object.freeze([letterId]) });
    const current: CallRegistryDeps['current'] = () => {
      if (!live() || event.turnId !== turnId || event.startedBy !== startedBy || !Array.isArray(event.messageIds)
        || event.messageIds.length !== 1 || event.messageIds[0] !== letterId) return;
      try {
        const letter = deps.letterById(letterId);
        if (letter?.id === letterId && letter.state === 'accepted' && letter.sessionId === original.sessionId
          && letter.taskId === original.taskId && letter.to === original.role
          && Number.isSafeInteger(letter.revision) && letter.revision >= 1 && letter.revision <= original.revision
          && live()) return turn;
      } catch { /* 不按最近来信、首信或空信兜底 */ }
    };
    if (!current() || closed || active) return;
    // 流式观察只核实例与回合，不按每个内容块读库。登记和授权时另查原信实时状态。
    const proof = createMainCallProof(() => live() ? turn : undefined);
    const registry = createCallRegistry({ current, mainCall: () => scope.getStore()?.() });
    function end() {
      if (active?.close === end) active = undefined;
      proof.close();
      registry.close();
    }
    if (closed || active || !live()) { end(); return; }
    active = { close: end, registration: registry.registration };
    async function run<T>(req: unknown, signal: AbortSignal, invoke: () => T | Promise<T>): Promise<T | undefined> {
      let read = proof.bind(req, signal);
      if (!read) return;
      try {
        return await scope.run(() => read?.(), async () => {
          const release = registry.register();
          if (!release) return;
          try { return await invoke(); } finally { release(); }
        });
      } finally { read = undefined; }
    }
    return { observe: proof.observe, run, close: end };
  }
  const registration: RoleChannelDeps['registration'] = ref => active?.registration(ref);
  return { start, registration, close };
}
