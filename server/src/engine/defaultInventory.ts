import os from 'node:os';
import path from 'node:path';
import { readdir } from 'node:fs/promises';
import { checked, descendant, guardedBytes, safeSegment } from '../capabilities/files.js';
import { frontmatterDescription, splitFrontmatter } from '../capabilities/frontmatter.js';
import { sharedRoot } from '../capabilities/skills.js';
import { engineTools } from '@cosyee/shared';
import type { EngineMcpInfo, EngineSkillInfo, EngineToolInfo, EngineType, ResourcePolicy } from '@cosyee/shared';
import { fault, type CapabilityToolSpec, type ResourceRequest } from './contract.js';
import { buildSessionSpec } from './spec.js';
import { resolveSkills } from './resources/applicationSkills.js';
import { toolCatalog } from './resources/catalog.js';
import { mcpInventory, mergeServers } from './resources/external.js';
import { object, type Json } from './resources/files.js';

/** Only the host may construct this scope. Never spread an HTTP query into it.
 * The host authorizes cwd and supplies effective restrictions and only the
 * definitions available in this scope, not those of the active session. */
export interface DefaultInventoryScope {
  type: EngineType;
  cwd: string;
  sessionId?: never;
  policy: ResourcePolicy;
  definitions: readonly CapabilityToolSpec[];
  pluginDir?: string | null;
  defaultAccount?: { id: string; claudeJsonPath?: string };
}

type Inventory = { tools: EngineToolInfo[]; skills: EngineSkillInfo[]; mcp: EngineMcpInfo[] };

/** scanSkills also scans the global user root before resolving duplicates. Never
 * include that root in a workspace-only listing, even for disambiguation. */
async function scopedSkills(request: ResourceRequest, pluginDir?: string | null) {
  const disk: Parameters<typeof resolveSkills>[0] = [];
  for (const source of ['project', 'cosyee'] as const) {
    const project = source === 'project';
    let names: string[], root: string | undefined;
    try {
      root = project
        ? sharedRoot({ home: os.homedir(), project: request.cwd }, 'project')
        : pluginDir && path.isAbsolute(pluginDir) ? descendant(pluginDir, ['skills']) : undefined;
      if (!root) continue;
      names = await readdir(root);
    } catch { continue; } // Missing, linked or inaccessible roots have no fallback.
    const unique = new Map<string, string | null>();
    for (const name of names) {
      if (!safeSegment(name) || !(project ? /^[\p{L}\p{N}][\p{L}\p{N}_.-]{0,127}$/u : /^[A-Za-z0-9_@+-][A-Za-z0-9._@+-]*$/).test(name)) continue;
      const key = name.normalize('NFC').toLowerCase();
      unique.set(key, unique.has(key) ? null : name);
    }
    for (const name of unique.values()) {
      if (!name) continue;
      try {
        const dir = path.join(root, name);
        checked(dir, 'dir');
        const bytes = guardedBytes(path.join(dir, 'SKILL.md'), project ? 512 * 1024 : 2 * 1024 * 1024);
        if (bytes.includes(0)) continue;
        const { head, body } = splitFrontmatter(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        if (!body.trim()) continue;
        disk.push({ name: project ? name : `cosyee:${name}`, source, dir, digest: '',
          description: frontmatterDescription(head)?.slice(0, 2048) });
      } catch { /* Ignore malformed or linked entries without following them. */ }
    }
  }
  disk.sort((a, b) => a.name.localeCompare(b.name));
  return resolveSkills(disk, { seen: [] }, undefined, request).map(s => s.info).filter(s => s.mode !== 'off');
}

/** A linked, hard-linked, replaced or malformed file reads as absent. The target is never opened. */
function guardedJson(file: string): Json {
  try {
    return object(JSON.parse(guardedBytes(file, 16 * 1024 * 1024).toString('utf8')));
  } catch {
    return {};
  }
}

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
  const spec = buildSessionSpec({
    engine: type,
    mode: 'chat',
    cwd,
    account: { type, machine: 'local', accountId },
    ephemeral: false,
    unattended: false,
    toolPolicy: policy.tools,
    tuning: policy.tuning,
  });
  const request: ResourceRequest = { type, cwd, accountId, policy, spec };
  if (kind === 'skills') return scopedSkills(request, pluginDir);
  const file = defaultAccount?.claudeJsonPath;
  if (kind !== 'mcp' || !engineTools(type).privateMcp || !accountId || !file || !path.isAbsolute(file)) return [];
  // Project .mcp.json entries also require approval in this specific account.
  // Names and sources only: commands are never resolved, so PATH is not probed.
  const external = mergeServers(request, guardedJson(file), guardedJson(path.join(cwd, '.mcp.json')), { remove: policy.mcp?.remove }, {});
  return mcpInventory(external, [], null).filter(s => s.state !== 'disabled');
}
