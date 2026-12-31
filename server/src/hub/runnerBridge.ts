import type { RunnerExecutionHost, RunnerIdentity } from '../engine/host/localTypes.js';
import type { HubChannelRegistry } from './channelRegistry.js';
import type { OwnerGrant } from './owner.js';
import { HubError, type HubTask, type Letter } from './contract.js';

type Runner = Parameters<RunnerExecutionHost['resolve']>[0];
export interface RunnerChecks {
  registered(runner: Runner): boolean;
  ordinary(id: string): boolean;
  existing(id: string): OwnerGrant | undefined;
  active(id: string, instance: object): boolean;
  letter(id: string): Letter | undefined;
}
const denied = { kind: 'denied' } as const;

/** One registration per real runner. A stale instance can never acquire the next task revision. */
export function createRunnerBridge() {
  let checks: RunnerChecks | undefined;
  let stopped = false;
  const cache = new WeakMap<Runner, { identity: RunnerIdentity; current(): boolean }>();
  const live = new Map<string, { task: number; revision: number; controller: AbortController }>();
  function retire(id: string) {
    const entry = live.get(id);
    live.delete(id);
    entry?.controller.abort();
  }
  function runners(registry: HubChannelRegistry): RunnerExecutionHost {
    return { resolve(runner, accountId, cwd) {
      const id = runner.sessionId;
      const source = checks;
      function registered() {
        return !stopped && !!source && source === checks && source.registered(runner) && !runner.exited &&
          runner.sessionId === id && runner.accountId === accountId && runner.cwd === cwd;
      }
      try {
        const cached = cache.get(runner);
        // 先按首次登记复核。若实例已被移除或替换，不能让早退跳过永久撤销。
        if (cached) return cached.current() && runner.accountId === accountId && runner.cwd === cwd ? cached.identity : denied;
        if (!source || !registered()) return denied;
        const grant = source.existing(id);
        if (!grant) {
          if (!source.ordinary(id)) return denied;
          let valid = true;
          const ordinary = { kind: 'ordinary' as const, current() {
            try { return valid &&= registered() && source.ordinary(id); } catch { return valid = false; }
          } };
          cache.set(runner, { identity: ordinary, current: ordinary.current });
          return ordinary;
        }
        if (runner.engine !== 'claude' || grant.sessionId !== id || grant.action !== 'resume' || !grant.generation || !grant.tree ||
            accountId !== grant.accountId || grant.cwd !== cwd) return denied;
        const pinned = { ...grant };
        retire(id);
        const controller = new AbortController();
        live.set(id, { task: grant.taskId, revision: grant.revision, controller });
        function validGrant() {
          if (controller.signal.aborted) return false;
          try {
            const now = registered() && runner.engine === 'claude' && source!.existing(id);
            if (now && now.action === 'resume' && now.sessionId === id && now.accountId === accountId && now.cwd === cwd &&
                now.generation === pinned.generation && now.tree === pinned.tree && now.revision === pinned.revision &&
                now.taskId === pinned.taskId && now.workspaceId === pinned.workspaceId && now.role === pinned.role) return true;
          } catch { /* A failed lookup invalidates the cached capability. */ }
          if (live.get(id)?.controller === controller) retire(id);
          return false;
        }
        let last = 0;
        const owner: RunnerIdentity = { kind: 'owner', registry, retired: controller.signal,
          begin(instance, version, signal) {
            if (!Number.isSafeInteger(version) || version <= last || signal.aborted) throw new HubError(403, '负责人驱动代次无效');
            last = version;
            const generation = Symbol();
            const current = () => {
              if (last !== version || signal.aborted || controller.signal.aborted) return;
              try {
                if (source.active(id, instance) && validGrant()) {
                  return { kind: 'owner' as const, generation, accountId, sessionId: id, role: pinned.role, authorizedMain: true as const,
                    taskId: pinned.taskId, revision: pinned.revision, workspaceId: pinned.workspaceId };
                }
              } catch { /* Unavailable state is not ordinary identity. */ }
              if (live.get(id)?.controller === controller) retire(id);
              return;
            };
            const original = current();
            if (!original) throw new HubError(403, '负责人登记已失效');
            return { original, current, letterById(key) {
              if (!current()) return;
              const letter = source.letter(key);
              return letter?.id === key && letter.sessionId === id && letter.taskId === pinned.taskId && letter.to === pinned.role ? letter : undefined;
            } };
          } };
        cache.set(runner, { identity: owner, current: validGrant });
        return owner;
      } catch { return denied; }
    } };
  }
  return { runners, bind(source: RunnerChecks) {
    if (stopped || checks) throw new HubError(503, '负责人登记不可重绑');
    checks = source;
  }, changed(task: HubTask) {
    for (const [id, entry] of live) if (entry.task === task.id && entry.revision !== task.revision) retire(id);
  }, close() {
    stopped = true;
    checks = undefined;
    for (const id of live.keys()) retire(id);
  } };
}
