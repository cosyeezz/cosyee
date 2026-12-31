import { assignmentTool, type AssignmentRun, type AssignmentDispatch } from './assignmentRuntime.js';
import type { CosyeeToolResult } from '../engine/contract.js';
import type { AppHubTools } from '../engine/host/appTools.js';
import { captureEvidence, evidenceDefinition, evidenceName, type EvidenceTool } from './evidenceTool.js';
import type { LetterProofDeps } from './letterProof.js';
import { classifyOwnerSession, type SessionProof } from './ownerIdentity.js';
import { projectDefinitions, runProject, type ProjectTool } from './projectTools.js';
import type { createHubRoleTools } from './roleTools.js';

export type { ProjectTool } from './projectTools.js';

const projectNames = new Set(projectDefinitions().map(spec => spec.name));

type Ref = Readonly<Parameters<AppHubTools['authorize']>[0]>;
type Owner = Extract<SessionProof, { kind: 'owner' }> & { readonly accountId: string };
type Origin = Readonly<NonNullable<ReturnType<LetterProofDeps['execution']>>>;
export type RoleRegistration = Owner & Ref & Origin & { readonly callGeneration: symbol };

export interface RoleChannelDeps {
  run?: AssignmentRun;
  assignment?: AssignmentDispatch;
  evidence?: EvidenceTool;
  project?: ProjectTool;
  store: NonNullable<Parameters<typeof classifyOwnerSession>[0]>;
  workspaces: NonNullable<Parameters<typeof classifyOwnerSession>[1]> & { workspaceGrant(id: string): symbol | false };
  tools: ReturnType<typeof createHubRoleTools>;
  /** 仅为已核准的主会话创建；任务换版须重新签发，不能就地刷新。 */
  original: Owner;
  /** 从当前运行实例读取。启动列工具时可尚无回合。 */
  current(): (SessionProof & { accountId: string; turnId?: string }) | undefined;
  /** 仅返回未撤销的主回合原始登记。驱动字段只能用于查找，不得据此生成证明。 */
  registration(ref: Ref): RoleRegistration | undefined;
  /** 同步设置 verifiedLetter 的 execution，执行一次后在 finally 恢复。 */
  withLetter(origin: Origin, run: () => void): void;
}

function valid(value: unknown): value is string {
  return typeof value === 'string' && !!value && value.trim() === value;
}
function failed(): CosyeeToolResult {
  return { isError: true, content: [{ type: 'text', text: '未能确认管家操作结果，请由宿主按原操作号核对' }] };
}

export function createRoleChannel(deps: RoleChannelDeps): AppHubTools {
  const original = Object.freeze({ ...deps.original });
  const workspace = deps.workspaces.workspaceGrant(original.workspaceId);
  function owner(sessionId: string, ref?: Ref) {
    const live = deps.current();
    if (!live || sessionId !== original.sessionId || !valid(original.accountId) || live.accountId !== original.accountId
      || (ref && (ref.accountId !== live.accountId || ref.turnId !== live.turnId))) return;
    const identity = classifyOwnerSession(deps.store, deps.workspaces, original, live);
    if (identity.kind === 'owner' && typeof workspace === 'symbol'
      && deps.workspaces.workspaceGrant(original.workspaceId) === workspace) return identity.binding;
  }
  function lookup(ref: Ref) {
    const entry = deps.registration(ref);
    if (!entry || entry.kind !== 'owner' || entry.authorizedMain !== true || entry.generation !== original.generation
      || entry.taskId !== original.taskId || entry.revision !== original.revision || entry.role !== original.role
      || entry.workspaceId !== original.workspaceId || entry.sessionId !== ref.sessionId || entry.accountId !== ref.accountId
      || entry.turnId !== ref.turnId || entry.toolUseId !== ref.toolUseId || entry.name !== ref.name
      || typeof entry.callGeneration !== 'symbol' || !valid(entry.operationId) || !Object.hasOwn(entry, 'letterId')
      || (entry.letterId !== null && !valid(entry.letterId))) return;
    const binding = owner(ref.sessionId, ref);
    if (!binding) return;
    const { operationId, letterId, callGeneration } = entry;
    return { binding, operationId, letterId, callGeneration };
  }
  function definitions(binding: Parameters<typeof deps.tools.definitions>[0]) {
    const specs = deps.tools.definitions(binding, !!deps.assignment);
    if (specs.length && original.role === 'architect') {
      if (typeof deps.project === 'function') return [...specs, ...projectDefinitions()];
      if (typeof deps.evidence === 'function') return [...specs, evidenceDefinition()];
    }
    return specs;
  }
  return {
    definitions(sessionId) {
      try {
        const binding = owner(sessionId);
        return binding ? definitions(binding) : [];
      } catch { return []; }
    },
    authorize(request) {
      try {
        const { sessionId, accountId, turnId, toolUseId, name } = request;
        if (![sessionId, accountId, turnId, toolUseId, name].every(valid)) return;
        const ref = Object.freeze({ sessionId, accountId, turnId, toolUseId, name });
        const grant = lookup(ref);
        if (!grant || !definitions(grant.binding).some(spec => spec.name === name)) return;
        const { operationId, letterId, callGeneration } = grant;
        const evidence = name === evidenceName ? deps.evidence : undefined;
        const project = projectNames.has(name) ? deps.project : undefined;
        const call = Object.freeze({ ...grant.binding, operationId });
        const origin = Object.freeze({ ...call, turnId, letterId });
        return {
          authorizedMain: true, operationId,
          execute(args, signal, input) {
            if (assignmentTool(name)) {
              const valid = () => {
                const live = lookup(ref);
                return !!live && live.callGeneration === callGeneration && live.operationId === operationId
                  && live.letterId === letterId && !signal.aborted;
              };
              if (!input || !deps.assignment || original.role !== 'architect' || !valid()) return failed();
              return deps.assignment(operationId, name, input, args, toolUseId, signal, valid).catch(failed);
            }
            let open = true;
            let result: CosyeeToolResult | Promise<CosyeeToolResult> | undefined;
            const current = () => {
              const entry = lookup(ref);
              return !!entry && entry.callGeneration === callGeneration && entry.operationId === operationId &&
                entry.letterId === letterId && !signal.aborted;
            };
            try {
              if (signal.aborted) return failed();
              deps.withLetter(origin, () => {
                // 作用域不能留存回调，也不能在进入期间替换调用或撤权后继续提交。
                if (!open) return;
                open = false;
                if (project) {
                  if (original.role !== 'architect') return;
                  const { taskId, revision } = original;
                  result = runProject(project, { name, args, operationId, sessionId, taskId, revision }, signal,
                    () => current() && deps.project === project).catch(failed);
                  return;
                }
                if (name === evidenceName) {
                  if (!evidence || original.role !== 'architect') return;
                  result = captureEvidence(evidence, args, operationId, signal,
                    () => current() && !deps.project && deps.evidence === evidence).catch(failed);
                  return;
                }
                if (!current()) return;
                const saved = deps.tools.execute(call, name, args, current);
                result = { content: [{ type: 'text', text: JSON.stringify(saved) }] };
              });
              return result ?? failed();
            } catch { return failed(); } finally { open = false; }
          },
        };
      } catch { return undefined; }
    },
  };
}
