// 本机宿主：策略来自 Manager，不另建一份可被会话覆盖的全局设置。
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { ResourcePolicy } from '@cosyee/shared';
import { baseClaudeHome, claudeJsonPath, cosyeeHome } from '../../paths.js';
import { fault, type CosyeeToolSpec, type DriverInventory, type ResourceRequest, type ResourceResolver,
  type ResolvedResources, type SandboxMount } from '../contract.js';
import { buildSessionSpec } from '../spec.js';
import { bridgeId, toolCatalog } from './catalog.js';
import { externalServers, mcpInventory } from './external.js';
import { readJson, ResourceWatch } from './files.js';
import { readBody, resolveSkills, scanSkills } from './applicationSkills.js';
import { blockEditForReadOnly, toolAllowed } from './tools.js';
import { skillDocument } from '../../capabilities/skills.js';

export interface LocalResources {
  configDir: string | null;
  pluginDir?: string | null;
  policy: ResourcePolicy;
  definitions: CosyeeToolSpec[];
  prompt(): string;
  /** Only resident skills are delegated to a driver with automatic slash expansion. */
  controlledMentions?: boolean;
}

export function createResourceResolver(bind: (r: ResourceRequest) => LocalResources): ResourceResolver {
  const changes = new ResourceWatch();
  function context(r: ResourceRequest) {
    // 兼容三个未解锁禁区测试文件（delegate/texts.test.ts、systemPrompt/*.test.ts）未传 r.spec
    const spec = r.spec ?? buildSessionSpec({
      engine: r.type,
      mode: r.kind,
      sessionId: r.sessionId ?? '',
      cwd: r.cwd,
      account: { type: r.type, machine: 'local', accountId: r.accountId },
      ephemeral: r.ephemeral,
      unattended: r.unattended,
      toolPolicy: r.policy?.tools,
      tuning: r.policy?.tuning,
    });
    const discovery = spec.policy.discovery;
    if (r.paths && !spec.policy.sandboxResources) throw fault('UNSUPPORTED', '不支持跨机资源');
    const local = bind(r);
    const tools = local.policy.tools ?? {};
    const removed = new Set(local.policy.mcp?.remove);
    const readOnlyBlocked = blockEditForReadOnly(local.policy.readOnly, spec);
    const bridge = removed.has('cosyee') ? [] : local.definitions;
    const cosyeeTools = bridge.filter(t => (!readOnlyBlocked || t.category !== 'edit') && toolAllowed(tools, bridgeId(t.name), t.category));
    const roots = { configDir: local.configDir ?? baseClaudeHome(),
      pluginDir: local.pluginDir ?? path.join(cosyeeHome(), 'claude-plugin') };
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
    const external = (json: Awaited<ReturnType<typeof readJson>>) => !discovery.externalMcp
      ? Promise.resolve({ servers: new Map(), specs: [], disabled: new Set<string>() }) : externalServers(
      request, json, local.policy.mcp ?? {}, {}, changes);
    return { spec, local, tools, bridge, cosyeeTools, removed, account, discover, external };
  }
  return {
    watch: cb => changes.watch(cb),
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
          const doc = skillDocument({ name: entry.info.name, dir: entry.dir, version: entry.digest }, entry.dir);
          const dir = r.paths?.toGuest(entry.dir) ?? doc.root;
          return { dir, body: r.paths ? doc.body.replaceAll(doc.root,dir) : doc.body };
        } catch { return null; }
      }
      const body = await readBody(entry.dir);
      if (body === undefined) return null;
      const dir = r.paths?.toGuest(entry.dir) ?? entry.dir.replaceAll('\\', '/');
      return { dir, body: body.replace(/\$\{(?:CLAUDE_)?SKILL_DIR\}/g, () => dir) };
    },
    async tools(r, seen: DriverInventory | null) {
      const c = context(r);
      return toolCatalog(r.type, c.tools, c.bridge, seen, c.removed);
    },
    async mcp(r, seen = null) {
      const c = context(r);
      return mcpInventory(await c.external(await c.account()), c.cosyeeTools.map(t => bridgeId(t.name)), seen);
    },
    async resolve(r) {
      const c = context(r);
      const json = await c.account();
      const [disk, external] = await Promise.all([c.discover(json), c.external(json)]);
      const mounts: SandboxMount[] = [];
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
      const disabledSkills = Array.from(disabled, name => ({ id: name, name }));
      const systemPrompt = [c.local.prompt(), r.systemPrompt].filter(Boolean).join('\n\n');
      const rawTuning = c.spec.launch.tuning ? c.local.policy.tuning : undefined;
      const deny = rawTuning?.deny?.length ? [...rawTuning.deny] : undefined;
      const allow = rawTuning?.allow?.length ? [...rawTuning.allow] : undefined;
      const tuning = deny || allow ? { ...(deny ? { deny } : {}), ...(allow ? { allow } : {}) } : undefined;
      const body = { tools: c.tools, skills, disabledSkills, mcp: external.specs, cosyeeTools: c.cosyeeTools, ...(tuning ? { tuning } : {}) };
      const revision = createHash('sha256').update(JSON.stringify([body, !!c.local.policy.readOnly, systemPrompt, disk.map(s => s.digest)])).digest('hex');
      return { resources: { ...body, revision }, systemPrompt, mounts };
    },
  };
}
