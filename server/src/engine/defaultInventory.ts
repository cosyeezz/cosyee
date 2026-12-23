import path from 'node:path';
import type { EngineMcpInfo, EngineSkillInfo, EngineToolInfo, EngineType, ResourcePolicy } from '@cosyee/shared';
import { fault, type CosyeeToolSpec, type ResourceRequest } from './contract.js';
import { resolveSkills, scanSkills } from './resources/applicationSkills.js';
import { toolCatalog } from './resources/catalog.js';
import { externalServers, mcpInventory } from './resources/external.js';
import { readJson, ResourceWatch } from './resources/files.js';

/** Only the host may construct this scope. Never spread an HTTP query into it.
 * The host authorizes cwd and supplies effective restrictions and only the
 * definitions available in this scope, not those of the active session. */
export interface DefaultInventoryScope {
  type: EngineType;
  cwd: string;
  sessionId?: never;
  policy: ResourcePolicy;
  definitions: readonly CosyeeToolSpec[];
  pluginDir?: string | null;
  defaultAccount?: { id: string; claudeJsonPath?: string };
}

type Inventory = { tools: EngineToolInfo[]; skills: EngineSkillInfo[]; mcp: EngineMcpInfo[] };

/** Metadata only: no runner, session, prompt, live inventory or policy writes. */
export function resolveDefaultInventory<K extends keyof Inventory>(kind: K, scope: DefaultInventoryScope): Promise<Inventory[K]>;
export async function resolveDefaultInventory(kind: keyof Inventory, scope: DefaultInventoryScope): Promise<Inventory[keyof Inventory]> {
  const { type, cwd, policy, definitions, defaultAccount, pluginDir } = scope;
  if (scope.sessionId !== undefined) throw fault('SESSION_CLOSED', '会话查询不能回退到引擎默认清单');
  if (!type.trim() || !path.isAbsolute(cwd)) throw fault('INVALID_ARGUMENT', '引擎或工作空间无效');
  const removed = new Set(policy.mcp?.remove);
  if (kind === 'tools') {
    return toolCatalog(type, policy.tools ?? {}, definitions, null, removed).filter(t => t.enabled && t.visible !== false);
  }
  // No account fallback: neither a missing id nor a missing path means the current CLI user.
  const accountId = defaultAccount?.id.trim() || '';
  const request: ResourceRequest = { type, cwd, accountId, policy, kind: 'chat', ephemeral: false, unattended: false };
  const watch = new ResourceWatch(); // No subscriber, hence no filesystem watchers.
  if (kind === 'skills') {
    if (!pluginDir || !path.isAbsolute(pluginDir)) return [];
    // Keep shared-name ambiguity checks, but do not expose OS user entries as workspace defaults.
    const disk = await scanSkills(request, { pluginDir, configDir: '' }, {}, watch);
    const scoped = disk.filter(s => s.source === 'cosyee' || s.source === 'project');
    return resolveSkills(scoped, { seen: [] }, undefined, request).map(s => s.info).filter(s => s.mode !== 'off');
  }
  const file = defaultAccount?.claudeJsonPath;
  if (kind !== 'mcp' || type !== 'claude' || !accountId || !file || !path.isAbsolute(file)) return [];
  // Project .mcp.json entries also require approval in this specific account.
  const external = await externalServers(request, await readJson(file), { remove: policy.mcp?.remove }, {}, watch);
  return mcpInventory(external, [], null).filter(s => s.state !== 'disabled');
}
