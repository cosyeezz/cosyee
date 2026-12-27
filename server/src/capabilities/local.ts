import os from 'node:os';
import path from 'node:path';
import { adapterPolicy } from '../engine/adapters/declarations.js';
import { engineTools, canonicalCosyeeToolName, type ContextUsage } from '@cosyee/shared';
import { baseClaudeHome, baseCodexHome, claudeJsonPath } from '../paths.js';
import { syncedSkillRoot } from '../skillsDisk.js';
import { guardedBytes, within } from './files.js';
import type { NativeSkillSource } from './skills.js';
import type { Observation } from './catalog.js';

export function localHome() { return path.resolve(os.homedir()); }

/** Explicit manager scan only. These paths never participate in skill lookup. */
export function configuredSources(engine: string, directory?: string | null) {
  const items: NativeSkillSource[] = [];
  function add(agent: string, base: string | undefined | null, child = 'skills') {
    if (!base || !path.isAbsolute(base)) return;
    items.push({agent,range:'global',root:path.resolve(base, child)});
  }
  add('Claude',baseClaudeHome());
  add('Codex',baseCodexHome());
  add('Pi',process.env.PI_CODING_AGENT_DIR);
  add('DSH',process.env.DSH_AGENTS_HOME);
  add('DSH',process.env.DSH_HOME,'agents/skills');
  add('OpenCode',process.env.XDG_CONFIG_HOME,'opencode/skills');
  add('OpenCode',process.env.OPENCODE_CONFIG_DIR);
  add('Gemini',process.env.GEMINI_CLI_HOME,'.gemini/skills');
  if (directory) add(adapterPolicy(engine)?.skillDirectory ?? 'Claude',directory);
  const config = engineTools(engine).route === 'sdk' && directory ? directory : baseClaudeHome();
  const synced = syncedSkillRoot(config,claudeJsonPath(config === baseClaudeHome() ? null : config));
  if (synced) items.push({agent:'Claude 云端',range:'global',root:synced});
  // An installed project plugin must never be promoted to global. Only explicitly user-scoped
  // installations under the driver's own plugin cache can participate in a global scan.
  try {
    const plugins = path.resolve(config,'plugins');
    const manifest = JSON.parse(guardedBytes(path.join(plugins,'installed_plugins.json'),2*1024*1024).toString('utf8'));
    for (const [name, records] of Object.entries(manifest.plugins ?? {})) {
      if (!Array.isArray(records) || !/^[a-zA-Z0-9_.-]+(?:@[a-zA-Z0-9_.-]+)?$/.test(name)) continue;
      for (const entry of records) {
        if (entry?.scope !== 'user' || entry?.projectPath || typeof entry.installPath !== 'string'
          || !path.isAbsolute(entry.installPath) || !within(plugins,entry.installPath)) continue;
        add('Claude 插件 ' + name.split('@')[0],entry.installPath);
      }
    }
  } catch { /* Optional metadata is not available. */ }
  return items;
}

/** Retain only facts from this live runner. A configured/disabled name is not a visibility receipt. */
export function observations(context: ContextUsage | undefined, initTools: readonly string[], initSkills: readonly string[]) {
  const out = new Map<string, Observation>();
  const add = (id:string, row:Observation) => out.set(id,row);
  const canonical = (server: string, name: string) => name.startsWith('mcp__') ? name : 'mcp__'+server+'__'+name;
  for (const name of initTools) {
    const id = canonicalCosyeeToolName(name);
    const server = /^mcp__(.*?)__/.exec(id)?.[1];
    add(id,{name:id, kind:'tool', provider:server === 'cosyee' ? undefined : server, registered:true,
      description:context?.toolCatalog?.[id]?.description});
  }
  for (const name of initSkills) add('skill:'+name,{name,kind:'skill',registered:true});
  for (const server of context?.mcpServers ?? []) {
    for (const item of server.tools) {
      const id = canonical(server.name,item.name);
      add(id,{name:id,kind:'tool',provider:server.name === 'cosyee' ? undefined : server.name,
        description:item.description,registered:server.status === 'connected' ? true : null,disabled:server.status==='disabled'});
    }
  }
  for (const item of context?.mcpTools ?? []) {
    const id = canonical(item.server,item.name);
    const previous = out.get(id);
    add(id,{name:id,kind:'tool',provider:item.server==='cosyee' ? undefined : item.server,
      ...previous, ...(item.tokens > 0 && {visible:true})});
  }
  return [...out.values()];
}
