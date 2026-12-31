import { expect, it, vi } from 'vitest';
import { policy } from '../adapters/claude/resources.js';
import type { CapabilityToolSpec, ResourceRequest } from '../contract.js';
import { createResourceResolver } from '../resources/application.js';
import { testDriverStart, testResourceRequest } from '../testing/specFixture.js';
import { appResources, type AppResourceContext } from './appResources.js';

const sessionId = 'synthetic';
const cwd = '/synthetic';
const review = 'mcp__cosyee__hub_review';
const ask = 'mcp__cosyee__hub_ask';
const role: CapabilityToolSpec[] = ['hub_review', 'hub_ask', 'unregistered_tool', 'Bash'].map(name => ({
  name, description: name, inputSchema: { type: 'object' }, category: 'task',
}));
const overrides = { overrides: {}, source: { file: 'tools.json', stamp: 'missing' } };

function fixture(settings?: ResourceRequest['policy'], ephemeral = false) {
  const c: AppResourceContext = { engine: 'claude', accountId: 'a', onNativeId: vi.fn(), hubRoleTools: () => role,
    init: { cwd, sessionId, isNew: true, account: { id: 'a', dir: cwd },
      config: { model: 'test', effort: 'medium', permissionMode: 'auto' },
      hooks: { onEvent: vi.fn(), onSettings: vi.fn(), onStatus: vi.fn(), onTurnEnd: vi.fn(), onExit: vi.fn(), onDecisions: vi.fn() },
      sessionSend: vi.fn(async () => ({ ok: false as const, error: 'offline' })),
    } };
  const r = testResourceRequest({ type: 'claude', accountId: 'a', cwd, sessionId, policy: settings, ephemeral });
  r.spec.policy.discovery = { accountConfig: false, skills: false, externalMcp: false };
  const bind = (request: ResourceRequest) => appResources(c, request, true, overrides);
  return { c, r, bind };
}

it('管家角色与原白名单取交集，真实资源解析和 Claude policy 不开放其他工具', async () => {
  const { c, r, bind } = fixture({ tools: { only: [review, 'Bash', 'mcp__remote__run'] } });
  c.hubRoleTools = vi.fn(() => role);
  const { resources, systemPrompt } = await createResourceResolver(bind).resolve(r);
  expect(c.hubRoleTools).toHaveBeenCalledWith(sessionId);
  expect(resources.tools.only).toEqual([review]);
  expect(resources.skills).toEqual([]);
  expect(resources.mcp).toEqual([]);
  const current = policy(testDriverStart('claude', { cwd, sessionId, spec: r.spec, resources, systemPrompt,
    account: { accountId: 'a', home: cwd, env: {} } }));
  expect(current.defs.map(t => t.name)).toEqual(['hub_review']);
  expect(current.allows(review)).toBe(true);
  for (const id of [ask, 'Bash', 'Read', 'Skill', 'AskUserQuestion', 'mcp__cosyee__AgentStart', 'mcp__cosyee__unregistered_tool', 'mcp__remote__run']) {
    expect(current.allows(id)).toBe(false);
  }
  expect(current.args.slice(0, 3)).toEqual(['--strict-mcp-config', '--tools', '']);
});

it('禁用裸名和桥名均有效，类别禁用、移除桥、空角色及临时会话强制空白名单', () => {
  const { c, r, bind } = fixture({ tools: { disable: ['hub_ask'] } });
  expect(bind(r).policy.tools?.only).toEqual([review]);
  c.deny = () => [review];
  expect(bind(r).policy.tools?.only).toEqual([]);
  for (const f of [fixture({ tools: { disableCategories: ['task'] } }), fixture({ mcp: { remove: ['cosyee'] } }),
    fixture(undefined, true), fixture({ tools: { only: [] } })]) {
    expect(f.bind(f.r).policy.tools?.only).toEqual([]);
    expect(f.bind(f.r).definitions).toEqual([]);
  }
  const empty = fixture();
  empty.c.hubRoleTools = () => [];
  expect(empty.bind(empty.r).policy.tools?.only).toEqual([]);
});

it('身份未知、错绑或未关发现时拒绝，普通会话维持原工具', () => {
  const { c, r, bind } = fixture();
  expect(() => bind({ ...r, sessionId: 'other' })).toThrow();
  for (const key of ['skills', 'externalMcp'] as const) {
    r.spec.policy.discovery[key] = true;
    expect(() => bind(r)).toThrow();
    r.spec.policy.discovery[key] = false;
  }
  c.hubRoleTools = () => { throw new Error('unknown'); };
  expect(() => bind(r)).toThrow('unknown');
  c.hubRoleTools = () => null;
  const ordinary = bind(r);
  expect(ordinary.definitions.map(t => t.name)).toEqual(expect.arrayContaining(['AgentStart', 'AgentAppend']));
  delete c.hubRoleTools;
  expect(bind(r).definitions).toEqual(ordinary.definitions);
  expect(bind(r).policy).toEqual(ordinary.policy);
});
