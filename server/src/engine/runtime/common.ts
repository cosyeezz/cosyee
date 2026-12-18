import type { AccountRef, EngineContent, EngineQueueItem, ResourcePolicy, ToolPolicy } from '@cosyee/shared';
import { EngineFault, fault, type EngineSession, type ResourceRequest, type ResourceResolver } from '../contract.js';

export function asFault(e: unknown) {
  return e instanceof EngineFault ? e : fault('INTERNAL', '引擎操作失败', { cause: e });
}

export function accountKey(ref: AccountRef) {
  return JSON.stringify([ref.machine, ref.type, ref.accountId]);
}

export function supported(ok: unknown): asserts ok {
  if (!ok) throw fault('UNSUPPORTED', '该引擎不支持此操作');
}

export function allowed(p: ToolPolicy, id: string, category: string) {
  return (!p.only || p.only.includes(id)) && !p.disable?.includes(id) && !p.disableCategories?.includes(category);
}

export function mergePolicy(base?: ResourcePolicy, patch?: ResourcePolicy): ResourcePolicy {
  return {
    tools: base?.tools || patch?.tools ? { ...base?.tools, ...patch?.tools } : undefined,
    skills: base?.skills || patch?.skills ? { ...base?.skills, ...patch?.skills } : undefined,
    mcp: base?.mcp || patch?.mcp ? { ...base?.mcp, ...patch?.mcp } : undefined,
  };
}

export async function resolveResources(resolver: ResourceResolver, request: ResourceRequest) {
  const result = await resolver.resolve(request);
  const r = result.resources;
  let tools = r.tools;
  if (request.unattended) {
    tools = { ...tools, disableCategories: [...new Set([...(tools.disableCategories ?? []), 'ask', 'plan'])] };
  }
  if (request.ephemeral && !request.policy?.tools) tools = { only: [] };
  return { ...result, resources: {
    ...r, tools,
    skills: request.ephemeral && !request.policy?.skills ? [] : r.skills,
    mcp: request.ephemeral && !request.policy?.mcp ? [] : r.mcp,
    cosyeeTools: r.cosyeeTools.filter((t) => {
      // 工具目录以 MCP id 下策略，反向调用使用裸名。两种形式的禁用都应生效。
      const id = 'mcp__cosyee__' + t.name;
      return !tools.disable?.includes(t.name) && !tools.disable?.includes(id)
        && (allowed(tools, id, t.category) || allowed(tools, t.name, t.category));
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

