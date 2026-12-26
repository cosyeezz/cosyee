import { isLockedTool, type AccountRef, type DelegateTuningPolicy, type EngineContent, type EngineQueueItem, type ResourcePolicy, type ToolCategory } from '@cosyee/shared';
import { EngineFault, fault, type EngineSession, type ResourceRequest, type ResourceResolver } from '../contract.js';
import { buildSessionSpec } from '../spec.js';
import { blockEditForReadOnly, toolAllowed, type EffectiveToolPolicy } from '../resources/tools.js';
export { blockEditForReadOnly };

export function asFault(e: unknown) {
  return e instanceof EngineFault ? e : fault('INTERNAL', '引擎操作失败', { cause: e });
}

export function accountKey(ref: AccountRef) {
  return JSON.stringify([ref.machine, ref.type, ref.accountId]);
}

export function supported(ok: unknown): asserts ok {
  if (!ok) throw fault('UNSUPPORTED', '该引擎不支持此操作');
}

export function allowed(p: EffectiveToolPolicy, id: string, category: ToolCategory, engineType: string) {
  return toolAllowed(p, id, category, isLockedTool(id, engineType));
}

export function normalizeTuning(tuning?: DelegateTuningPolicy): DelegateTuningPolicy | undefined {
  if (!tuning) return undefined;
  const deny = tuning.deny?.length ? [...tuning.deny] : undefined;
  const allow = tuning.allow?.length ? [...tuning.allow] : undefined;
  if (!deny && !allow) return undefined;
  return { ...(deny ? { deny } : {}), ...(allow ? { allow } : {}) };
}

export function tuningEqual(a?: DelegateTuningPolicy, b?: DelegateTuningPolicy): boolean {
  const na = normalizeTuning(a);
  const nb = normalizeTuning(b);
  if (!na && !nb) return true;
  if (!na || !nb) return false;
  const eq = (x?: readonly string[], y?: readonly string[]) =>
    (x?.length ?? 0) === (y?.length ?? 0) && (x ?? []).every((v, i) => v === y?.[i]);
  return eq(na.deny, nb.deny) && eq(na.allow, nb.allow);
}

export function mergePolicy(base?: ResourcePolicy, patch?: ResourcePolicy): ResourcePolicy {
  const next: ResourcePolicy = {
    tools: base?.tools || patch?.tools ? { ...base?.tools, ...patch?.tools } : undefined,
    skills: base?.skills || patch?.skills ? { ...base?.skills, ...patch?.skills } : undefined,
    mcp: base?.mcp || patch?.mcp ? { ...base?.mcp, ...patch?.mcp } : undefined,
  };
  if (patch && 'readOnly' in patch) {
    if (patch.readOnly !== undefined) next.readOnly = patch.readOnly;
  } else if (base?.readOnly !== undefined) {
    next.readOnly = base.readOnly;
  }
  if (patch && 'tuning' in patch) {
    const normalized = normalizeTuning(patch.tuning);
    if (normalized) next.tuning = normalized;
  } else if (base?.tuning !== undefined) {
    const normalized = normalizeTuning(base.tuning);
    if (normalized) next.tuning = normalized;
  }
  return next;
}

export async function resolveResources(resolver: ResourceResolver, request: ResourceRequest) {
  const spec = request.spec ?? buildSessionSpec({
    engine: request.type,
    mode: request.kind,
    sessionId: request.sessionId ?? '',
    cwd: request.cwd,
    account: { type: request.type, machine: 'local', accountId: request.accountId },
    ephemeral: request.ephemeral,
    unattended: request.unattended,
    toolPolicy: request.policy?.tools,
    tuning: request.policy?.tuning,
  });
  const effective: ResourceRequest = {
    ...request,
    spec,
    unattended: !spec.policy.interactive,
    ephemeral: spec.persistence === 'ephemeral',
  };
  const result = await resolver.resolve(effective);
  const r = result.resources;
  let tools: EffectiveToolPolicy = { ...r.tools };
  if (!spec.policy.interactive) {
    tools = {
      ...tools, unattended: true,
      disableCategories: [...new Set([...(tools.disableCategories ?? []), 'ask', 'plan'])],
    };
  }
  if (spec.persistence === 'ephemeral') tools = { ...tools, only: tools.only ?? [] };
  const readOnlyBlocked = blockEditForReadOnly(request.policy?.readOnly, spec);
  return { ...result, resources: {
    ...r, tools,
    skills: spec.persistence === 'ephemeral' && !Object.keys(request.policy?.skills ?? {}).length ? [] : r.skills,
    mcp: spec.persistence === 'ephemeral' && !request.policy?.mcp?.add?.length ? [] : r.mcp,
    cosyeeTools: r.cosyeeTools.filter((t) => {
      if (readOnlyBlocked && t.category === 'edit') return false;
      // 工具目录以 MCP id 下策略，反向调用使用裸名。两种形式的禁用都应生效。
      const id = 'mcp__cosyee__' + t.name;
      return allowed(tools, id, t.category, request.type)
        || allowed(tools, t.name, t.category, request.type);
    }),
  } };
}

export function userFrame(item: EngineQueueItem, mode: 'next' | 'start' | 'later') {
  const text = item.content.map((part: EngineContent) => part.type === 'text' ? part.text
    : part.path ? '@"' + part.path + '"' : '[图片]').join('');
  return { type: 'cosyee_user', id: item.messageId, at: item.at, text, mode, source: item.source,
    meta: item.meta, origin: item.meta?.origin };
}

export type Invoke = EngineSession['invoke'];
