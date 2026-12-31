// 本机宿主：策略来自 Manager，不另建一份可被会话覆盖的全局设置。
import { createHash } from 'node:crypto';
import { isMainEngineId, supportsVm, type ResourcePolicy } from '@cosyee/shared';
import { baseClaudeHome, claudeJsonPath, builtinResourceRoot } from '../../paths.js';
import { fault, type CapabilityToolSpec, type DriverInventory, type ResourceRequest, type ResourceResolver,
  type ResolvedResources, type SandboxMount } from '../contract.js';
import { capabilityTools } from './capabilityTools.js';
import { bindAgentTools, type AgentBinding } from '../shared/agentToolNames.js';
import { bridgeId, toolCatalog } from './catalog.js';
import { externalServers, mcpInventory } from './external.js';
import { readJson, ResourceWatch } from './files.js';
import { readBody, resolveSkills, scanSkills } from './applicationSkills.js';
import { agentToolInScope, blockEditForReadOnly, normalizeTuning, toolAllowed } from './tools.js';
import { resolveSkillSource } from '../shared/skillSource.js';
import { skillDocument } from '../../capabilities/skills.js';

export interface LocalResources {
  configDir: string | null;
  pluginDir?: string | null;
  policy: ResourcePolicy;
  definitions: CapabilityToolSpec[];
  prompt(registration?: AgentBinding): string;
  /** Only resident skills are delegated to a driver with automatic slash expansion. */
  controlledMentions?: boolean;
}

export function createResourceResolver(bind: (r: ResourceRequest) => LocalResources): ResourceResolver {
  const changes = new ResourceWatch();
  function context(r: ResourceRequest) {
    const { spec } = r;
    const discovery = spec.policy.discovery;
    if (r.paths && !(isMainEngineId(spec.account.type) && supportsVm(spec.account.type))) throw fault('UNSUPPORTED', '不支持跨机资源');
    const local = bind(r);
    const tools = local.policy.tools ?? {};
    const removed = new Set(local.policy.mcp?.remove);
    const readOnlyBlocked = blockEditForReadOnly(local.policy.readOnly, spec);
    const bridge = removed.has('cosyee') ? [] : capabilityTools(local.definitions).filter(t => agentToolInScope(spec, t.name));
    const candidates = bridge.filter(t => (!readOnlyBlocked || t.category !== 'edit') && toolAllowed(tools, bridgeId(t.name), t.category));
    const registration = bindAgentTools(spec.account.type, candidates, r.agentVersion ?? 'preview');
    const cosyeeTools = candidates.filter(t => !registration.entries.some(e => !e.available && e.logical === t.name));
    const roots = { configDir: local.configDir ?? baseClaudeHome(),
      pluginDir: local.pluginDir ?? builtinResourceRoot() };
    const request = { ...r, spec, policy: local.policy };
    const account = () => {
      if (!discovery.accountConfig || r.paths) return Promise.resolve({});
      const file = claudeJsonPath(local.configDir);
      changes.track(file);
      return readJson(file);
    };
    const discover = async (json: Awaited<ReturnType<typeof readJson>>) => {
      if (!discovery.skills || spec.persistence === 'ephemeral') return [];
      const disk = await scanSkills(request, roots, json, changes);
      return resolveSkills(disk, { seen: [] }, undefined, request);
    };
    const external = (json: Awaited<ReturnType<typeof readJson>>, mounted?: string[]) => !discovery.externalMcp
      ? Promise.resolve({ servers: new Map(), specs: [], disabled: new Set<string>() }) : externalServers(
      request, json, local.policy.mcp ?? {}, {}, changes, process.env, 'application', mounted);
    return { spec, local, tools, bridge, registration, cosyeeTools, removed, account, discover, external };
  }
  return {
    watch: cb => changes.watch(cb),
    async invocationPolicy(r) {
      const c = context(r);
      if (c.local.policy.readOnly || r.policy?.readOnly) return null;
      const json = await c.account();
      const mounted = r.paths && c.local.policy.mcp?.add?.some(s => s.transport === 'stdio')
        ? (await c.discover(json)).filter(s => s.info.mode === 'on').map(s => r.paths!.toGuest(s.dir)) : [];
      return {mcp:(await c.external(json,mounted)).specs, tools:c.tools, cosyeeTools:c.cosyeeTools};
    },
    policy: async () => ({}),
    async setPolicy() { throw fault('UNSUPPORTED', '请通过应用工具配置修改权限'); },
    async skills(r) {
      const c = context(r);
      return (await c.discover({})).map(s => s.info);
    },
    async skillContent(r, id, source) {
      const c = context(r);
      const entry = (await c.discover({})).find(s => s.info.id === id);
      if (r.paths && entry?.info.mode !== 'on') return null;
      // A string supplied by a driver is not proof of a manual user mention. The
      // controlled path delivers those documents only from the marked user input.
      if (!entry || entry.info.mode === 'off' ||
          ((c.local.controlledMentions || source !== 'user') && entry.info.mode !== 'on')) return null;
      if (entry.info.source === 'project' || entry.info.source === 'user') {
        try {
          const doc = skillDocument({ name: entry.info.name, dir: entry.dir, version: entry.digest },
            r.paths ? r.paths.toGuest(entry.dir) : entry.dir);
          return { dir: doc.root, body: doc.body };
        } catch { return null; }
      }
      const body = await readBody(entry.dir);
      if (body === undefined) return null;
      const dir = r.paths?.toGuest(entry.dir) ?? entry.dir.replaceAll('\\', '/');
      return { dir, body: resolveSkillSource(body, dir) };
    },
    async tools(r, seen: DriverInventory | null) {
      const c = context(r);
      return toolCatalog(r.type, c.tools, c.bridge, seen, c.removed);
    },
    async mcp(r, seen = null) {
      const c = context(r);
      const json = await c.account();
      const mounted = r.paths && c.local.policy.mcp?.add?.some(s => s.transport === 'stdio')
        ? (await c.discover(json)).filter(s => s.info.mode === 'on').map(s => r.paths!.toGuest(s.dir)) : [];
      return mcpInventory(await c.external(json, mounted), c.cosyeeTools.map(t => bridgeId(t.name)), seen);
    },
    async resolve(r) {
      const c = context(r);
      const json = await c.account();
      const [disk, localExternal] = await Promise.all([c.discover(json), r.paths ? undefined : c.external(json)]);
      const mounts: SandboxMount[] = [];
      if (r.paths && c.local.policy.readOnly) mounts.push({ host: r.cwd, guest: r.paths.toGuest(r.cwd), mode: 'ro' });
      const skills: ResolvedResources['skills'] = [];
      const disabled = new Set(Object.entries(c.local.policy.skills ?? {}).filter(([, m]) => m === 'off').map(([k]) => k));
      for (const { info, dir } of disk) {
        if (info.mode === 'off' || ((r.paths || c.local.controlledMentions) && info.mode !== 'on')) disabled.add(info.name);
        else if (r.paths) {
          const guest = r.paths.toGuest(dir);
          const project = r.paths.toGuest(r.cwd);
          if (!guest.startsWith(project + '/')) mounts.push({ host:dir, guest, mode:'ro' });
          skills.push({ ...info, mode: info.mode, dir:guest });
        } else skills.push({ ...info, mode: info.mode, dir });
      }
      const external = localExternal ?? await c.external(json, mounts.map(m => m.guest));
      const disabledSkills = Array.from(disabled, name => ({ id: name, name }));
      const systemPrompt = [c.local.prompt(c.registration), r.systemPrompt].filter(Boolean).join('\n\n');
      const tuning = c.spec.launch.tuning ? normalizeTuning(c.local.policy.tuning) : undefined;
      const body = { tools: c.tools, skills, disabledSkills, mcp: external.specs, cosyeeTools: c.cosyeeTools, ...(tuning ? { tuning } : {}) };
      const revision = createHash('sha256').update(JSON.stringify([body, !!c.local.policy.readOnly, systemPrompt, disk.map(s => s.digest)])).digest('hex');
      // 启动与热配置将提示词使用的同一张表交给驱动；绑定版本不参与内容摘要。
      const registration = r.agentVersion && c.registration.entries.some(e => e.available) ? { agentBinding: c.registration } : {};
      return { resources: { ...body, revision, ...registration }, systemPrompt, mounts };
    },
  };
}
