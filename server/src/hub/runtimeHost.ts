import { isAbsolute } from 'node:path';
import type { RunnerExecutionHost } from '../engine/host/localTypes.js';
import type { HubRuntimeHost } from './assembly.js';
import { HubChannelRegistry } from './channelRegistry.js';
import { HubError } from './contract.js';
import { createEvidence, type EvidenceAuthority } from './hostProducers.js';
import { syntheticMergeGit, type MergeGitAuthority } from './mergeGit.js';

// 身份回查仍由持有原 runner 登记的管理器负责。
type Options = Pick<HubRuntimeHost, 'databasePath' | 'authority' | 'gate' | 'front' | 'report' | 'assignments' | 'prepareTask' | 'restoreTask' | 'closeResources' | 'runnerBridge' | 'routeGeneration' | 'fileAuthority'> & {
  evidence: EvidenceAuthority;
  runners(registry: HubChannelRegistry): RunnerExecutionHost;
  synthetic?: MergeGitAuthority;
};

type RuntimeHost = HubRuntimeHost & {
  executionHost: RunnerExecutionHost;
  capture: ReturnType<typeof createEvidence>['capture'];
};

/** 只由进程显式构造。库、受控树和登记写端在 attach 时取自本次总装。 */
export function createHubRuntimeHost(options: Options & { synthetic?: never }): RuntimeHost & { mergeGit?: never };
export function createHubRuntimeHost(options: Options): RuntimeHost;
export function createHubRuntimeHost(options: Options): RuntimeHost {
  if (!isAbsolute(options.databasePath) || !isAbsolute(options.evidence.git)) throw new HubError(503, '管家路径无效');
  const registry = new HubChannelRegistry();
  const runners = options.runners(registry);
  const evidence = createEvidence(options.evidence);
  let attached = false;
  const executionHost: RunnerExecutionHost = {
    resolve(...args) {
      if (!attached) return { kind: 'denied' };
      const identity = runners.resolve(...args);
      if (identity?.kind === 'owner' && (identity.registry !== registry || identity.retired.aborted)) return { kind: 'denied' };
      return identity;
    },
  };
  const host: HubRuntimeHost = {
    databasePath: options.databasePath, authority: options.authority, gate: options.gate, front: options.front,
    report: problem => options.report(problem), runs: evidence.runs, proposals: evidence.proposals,
    fileAuthority: options.fileAuthority, assignments: options.assignments, prepareTask: options.prepareTask, restoreTask: options.restoreTask,
    closeResources: options.closeResources, runnerBridge: options.runnerBridge, routeGeneration: options.routeGeneration,
    ...(options.synthetic ? { mergeGit: syntheticMergeGit(options.synthetic) } : {}),
    drainEvidence: evidence.drainEvidence,
    captureFor: options.evidence.claim ? async (request, signal, current) => {
      const bound = Object.freeze({ ...request });
      const key = attached && current() && !signal.aborted && options.evidence.claim?.(bound, signal);
      if (typeof key !== 'symbol') throw new HubError(403, '探针未获授权');
      const { kind, artifact } = await evidence.capture(key, { request: bound, signal, current });
      if (!attached || !current() || signal.aborted) throw new HubError(403, '本次采集已失效');
      return { kind, artifact };
    } : undefined,
    attachChannel(bind, collect, context) {
      const stop = evidence.attach(context, collect);
      try {
        const detach = registry.attachChannel(bind, () => { attached = false; stop(); });
        attached = true;
        return detach;
      } catch (error) { stop(); throw error; }
    },
  };
  return { ...host, executionHost, capture: evidence.capture };
}
