import { bindAgentTools } from '../shared/agentToolNames.js';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import type {
  AccountRef, EgressInfo, EngineMcpInfo, EngineSkillInfo, McpServerSpec, ResourcePolicy, ToolPolicy,
} from '@cosyee/shared';
import { fault } from '../contract.js';
import type {
  CapabilityToolSpec, EngineAdapter, ResolvedSkill, ResourceRequest, ResourceResolver,
} from '../contract.js';
import { installFixtureProfile } from '../testing/specFixture.js';
import { allowed, blockEditForReadOnly, mergePolicy } from './common.js';
import { testMailbox } from '../testing/mailbox.js';
import { RuntimeRegistry, type RegistryOptions } from './index.js';

export interface HostTestOptions extends Partial<Omit<RegistryOptions, 'bindings'>> {
  skills?: ResolvedSkill[];
  mcp?: McpServerSpec[];
  cosyeeTools?: CapabilityToolSpec[];
}

export function createTestResources(o: HostTestOptions = {}): ResourceResolver {
  const policies = new Map<string, ResourcePolicy>();
  const skills: ResolvedSkill[] = o.skills ?? [
    { id: 'demo', name: 'demo', source: 'project', mode: 'on', dir: tmpdir() },
  ];
  const servers: McpServerSpec[] = o.mcp ?? [{ name: 'demo', transport: 'stdio', command: 'fake-mcp' }];
  const policy = (r: ResourceRequest) => mergePolicy(r.spec.persistence === 'ephemeral' ? {} : policies.get(r.type), r.policy);
  const toolsPolicy = (r: ResourceRequest): ToolPolicy => {
    const p: ToolPolicy = { ...policy(r).tools };
    if (!r.spec.policy.interactive) p.unattended = true;
    if (r.spec.persistence === 'ephemeral') p.only ??= [];
    return p;
  };
  const list = (r: ResourceRequest): EngineSkillInfo[] => {
    const modes = policy(r).skills;
    return skills.map(({ dir: _, ...s }) => ({ ...s, mode: modes?.[s.id] ?? (r.spec.persistence === 'ephemeral' ? 'off' : s.mode) }));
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
      const mcp = new Map((r.spec.persistence === 'ephemeral' ? [] : servers).map((m) => [m.name, m]));
      for (const m of p.mcp?.add ?? []) mcp.set(m.name, m);
      for (const id of p.mcp?.remove ?? []) mcp.delete(id);
      const listed = list(r);
      const resolved = listed.flatMap((s, i) => s.mode === 'off' ? [] : [{ ...skills[i], mode: s.mode }]);
      const disabledSkills = listed.flatMap((s) => s.mode === 'off' ? [{ id: s.id, name: s.name }] : []);
      const { spec } = r;
      const readOnlyBlocked = blockEditForReadOnly(p.readOnly, spec);
      const cosyeeTools = (o.cosyeeTools ?? []).filter((t) => !readOnlyBlocked || t.category !== 'edit');
      const resources = {
        tools: toolsPolicy(r), skills: resolved, disabledSkills,
        mcp: [...mcp.values()], cosyeeTools,
        ...(spec.launch.tuning && p.tuning ? { tuning: structuredClone(p.tuning) } : {}),
      };
      const revision = createHash('sha256').update(JSON.stringify([resources, !!p.readOnly, !spec.policy.interactive, spec.persistence === 'ephemeral'])).digest('hex');
      const binding = r.agentVersion && bindAgentTools(spec.account.type, cosyeeTools, r.agentVersion);
      const registration = binding && binding.entries.some(e => e.available) ? { agentBinding: binding } : {};
      return { systemPrompt: r.systemPrompt ?? '', mounts: [], resources: { ...resources, revision, ...registration } };
    },
    async tools(r, seen) {
      const p = toolsPolicy(r);
      return (seen?.tools ?? []).map((t) => ({ ...t, enabled: allowed(p, t.id, t.category, r.type) }));
    },
    async mcp(r, seen = null): Promise<EngineMcpInfo[]> {
      const p = policy(r);
      const names = new Set((r.spec.persistence === 'ephemeral' ? [] : servers).map((m) => m.name));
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
  for (const a of adapters) installFixtureProfile(a.type);
  let state: EgressInfo['state'] = 'ok';
  const listeners = new Set<(accounts: AccountRef[]) => void>();
  const registry: RuntimeRegistry = new RuntimeRegistry({
    createMailbox: testMailbox(() => registry),
    ...o, machine: o.machine ?? 'local', database: o.database ?? ':memory:',
    resources: o.resources ?? createTestResources(o),
    route: o.route ?? {
      // 本机账号的网络状态固定为直连；要阻断只能让位置不可用，与生产里没选运行位置时一致。
      routeOf: () => {
        if (state !== 'ok') throw fault('EGRESS_BLOCKED', '测试已阻断出口');
        return { place: 'host' };
      },
      onChange(cb) { listeners.add(cb); return () => { listeners.delete(cb); }; },
    },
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
