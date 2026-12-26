import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import type {
  AccountRef, EgressInfo, EngineMcpInfo, EngineSkillInfo, McpServerSpec, ResourcePolicy, ToolPolicy,
} from '@cosyee/shared';
import type {
  CosyeeToolSpec, EngineAdapter, ResolvedSkill, ResourceRequest, ResourceResolver,
} from '../contract.js';
import { buildSessionSpec, registerTestEngineProfile } from '../spec.js';
import { allowed, blockEditForReadOnly, mergePolicy } from './common.js';
import { RuntimeRegistry, type RegistryOptions } from './index.js';

export interface HostTestOptions extends Partial<Omit<RegistryOptions, 'bindings'>> {
  skills?: ResolvedSkill[];
  mcp?: McpServerSpec[];
  cosyeeTools?: CosyeeToolSpec[];
}

export function createTestResources(o: HostTestOptions = {}): ResourceResolver {
  const policies = new Map<string, ResourcePolicy>();
  const skills: ResolvedSkill[] = o.skills ?? [
    { id: 'demo', name: 'demo', source: 'project', mode: 'on', dir: tmpdir() },
  ];
  const servers: McpServerSpec[] = o.mcp ?? [{ name: 'demo', transport: 'stdio', command: 'fake-mcp' }];
  const policy = (r: ResourceRequest) => mergePolicy(r.ephemeral ? {} : policies.get(r.type), r.policy);
  const toolsPolicy = (r: ResourceRequest): ToolPolicy => {
    const p: ToolPolicy = { ...policy(r).tools };
    if (r.unattended) p.unattended = true;
    if (r.ephemeral) p.only ??= [];
    return p;
  };
  const list = (r: ResourceRequest): EngineSkillInfo[] => {
    const modes = policy(r).skills;
    return skills.map(({ dir: _, ...s }) => ({ ...s, mode: modes?.[s.id] ?? (r.ephemeral ? 'off' : s.mode) }));
  };
  return {
    async policy(type) { return structuredClone(policies.get(type) ?? {}); },
    async setPolicy(type, p) {
      const copy = structuredClone(p);
      delete copy.readOnly;
      policies.set(type, copy);
    },
    async skills(r) { return list(r); },
    async resolve(r) {
      const p = policy(r);
      const mcp = new Map((r.ephemeral ? [] : servers).map((m) => [m.name, m]));
      for (const m of p.mcp?.add ?? []) mcp.set(m.name, m);
      for (const id of p.mcp?.remove ?? []) mcp.delete(id);
      const listed = list(r);
      const resolved = listed.flatMap((s, i) => s.mode === 'off' ? [] : [{ ...skills[i], mode: s.mode }]);
      const disabledSkills = listed.flatMap((s) => s.mode === 'off' ? [{ id: s.id, name: s.name }] : []);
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
      const readOnlyBlocked = blockEditForReadOnly(p.readOnly, spec);
      const cosyeeTools = (o.cosyeeTools ?? []).filter((t) => !readOnlyBlocked || t.category !== 'edit');
      const resources = {
        tools: toolsPolicy(r), skills: resolved, disabledSkills,
        mcp: [...mcp.values()], cosyeeTools,
        ...(spec.launch.tuning && p.tuning ? { tuning: structuredClone(p.tuning) } : {}),
      };
      const revision = createHash('sha256').update(JSON.stringify([resources, !!p.readOnly, r.unattended, r.ephemeral])).digest('hex');
      return { systemPrompt: r.systemPrompt ?? '', mounts: [], resources: { ...resources, revision } };
    },
    async tools(r, seen) {
      const p = toolsPolicy(r);
      return (seen?.tools ?? []).map((t) => ({ ...t, enabled: allowed(p, t.id, t.category, r.type) }));
    },
    async mcp(r, seen = null): Promise<EngineMcpInfo[]> {
      const p = policy(r);
      const names = new Set((r.ephemeral ? [] : servers).map((m) => m.name));
      for (const m of p.mcp?.add ?? []) names.add(m.name);
      for (const id of p.mcp?.remove ?? []) names.delete(id);
      const list: EngineMcpInfo[] = [...(seen?.mcp ?? [])];
      for (const name of names) {
        if (list.some((item) => item.name === name)) continue;
        list.push({
          name, source: 'project', state: 'connected',
          toolIds: (seen?.tools ?? []).filter((tool) => tool.server === name).map((tool) => tool.id),
        });
      }
      return list.filter((item) => item.name === 'cosyee' || names.has(item.name));
    },
    watch: () => () => {},
  };
}

/** 只用直连定位。测试可临时阻断某账号或所有账号，不访问真实拓扑。 */
export function createHostTestRegistry(adapters: readonly EngineAdapter[], o: HostTestOptions = {}) {
  for (const a of adapters) registerTestEngineProfile(a.type);
  let state: EgressInfo['state'] = 'ok';
  const listeners = new Set<(accounts: AccountRef[]) => void>();
  const registry = new RuntimeRegistry({
    ...o, machine: o.machine ?? 'local', database: o.database ?? ':memory:',
    resources: o.resources ?? createTestResources(o),
    bindings: {
      namespaceOf: () => null,
      info: () => ({ mode: 'direct', state }),
      onChange(cb) { listeners.add(cb); return () => { listeners.delete(cb); }; },
    },
  });
  const registrations = new Map(adapters.map((adapter) => [adapter.type, registry.register(adapter)]));
  return Object.assign(registry, {
    registrations,
    async setEgress(next: EgressInfo['state']) {
      state = next;
      const refs = (await Promise.all(adapters.map((a) => a.accounts()))).flat().map((a) => a.ref);
      for (const cb of listeners) cb(refs);
    },
  });
}
