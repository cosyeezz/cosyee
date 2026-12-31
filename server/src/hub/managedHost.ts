import { isAbsolute } from 'node:path';
import { HubError } from './contract.js';
import { openFrontModel } from './localFront.js';
import type { HubRuntimeHost } from './assembly.js';
import { createRunnerBridge } from './runnerBridge.js';
import { createHubRuntimeHost } from './runtimeHost.js';
import { createTaskOwners, type TaskOwnerOptions } from './taskOwners.js';
import { createTaskTrees } from './taskTrees.js';

/** Statically supplied by the trusted process, never hydrated from the chat or workspace. */
export type ManagedHostOptions = Omit<TaskOwnerOptions, 'authority'> &
  Omit<Parameters<typeof createTaskTrees>[0], 'git'> &
  Pick<Parameters<typeof createHubRuntimeHost>[0], 'report' | 'assignments' | 'evidence' | 'fileAuthority'> &
  { front?: HubRuntimeHost['front'] };

export function createManagedHost(options: ManagedHostOptions, accountLive?: () => boolean) {
  if (!isAbsolute(options.databasePath)) throw new HubError(503, '管家数据库路径无效');
  let closed = false;
  const available = () => !closed && (!accountLive || accountLive());
  const trees = createTaskTrees({ root: options.root, workspace: options.workspace, workspaceId: options.workspaceId,
    generation: options.generation, git: options.evidence.git }, available);
  const { authority } = trees;
  const owners = createTaskOwners({ databasePath: options.databasePath, authority,
    generation: options.generation, accountId: options.accountId, config: options.config,
    current: options.current, provesAbsent: options.provesAbsent });
  const bridge = createRunnerBridge();
  let model: ReturnType<typeof openFrontModel> | undefined;
  const front: HubRuntimeHost['front'] = options.front ?? {
    available: () => model?.available() === true,
    answer: async request => model?.answer(request) ?? 'unknown',
    inspect: async request => model?.inspect(request) ?? 'unknown',
    stop: async () => model?.stop(),
  };
  function closeResources() {
    if (closed) return;
    closed = true;
    bridge.close();
    void model?.stop().catch(() => options.report('close'));
    owners.close();
  }
  try {
    const runtime = createHubRuntimeHost({ databasePath: options.databasePath, authority, gate: owners.gate,
      fileAuthority: options.fileAuthority, report: options.report, evidence: options.evidence, assignments: options.assignments, front,
      runners: bridge.runners, runnerBridge: bridge, closeResources,
      routeGeneration: id => available() && id === options.workspaceId ? options.generation : undefined,
      prepareTask: async task => available() && await trees.prepareTask(task) && available() && owners.prepareTask(task),
      restoreTask: async task => available() && await trees.restoreTask(task) && available() && owners.restoreTask(task),
    });
    if (!options.front) runtime.bindFront = resolve => {
      if (closed || model) throw new HubError(503, '管家前台不可重新绑定');
      model = openFrontModel(options.databasePath, resolve);
    };
    return runtime;
  } catch (error) { closeResources(); throw error; }
}
