import { expect, it } from 'vitest';
import { agentTools, REQUEST_COMPACTION_TOOL } from '../delegate/mcp.js';
import { definitions } from '../engine/host/appResources.js';
import { testResourceRequest } from '../engine/testing/specFixture.js';
import { HOST_TOOLS } from '../engine/tools/registry.js';
import { composeToolCatalog } from './toolCatalog.js';

const host = { scope: 'host', audience: 'main', tools: Object.fromEntries(HOST_TOOLS.map(t => [t.name, t.canonicalName])) } as const;
const roles = [{ name: 'review', prompt: '', description: '', source: 'builtin' as const, omitClaudeMd: true, omitGitStatus: true }];

it('round trips all ordinary host definitions including nested array descriptions without rewriting schema or metadata', () => {
  const request = testResourceRequest({ type: 'codex', accountId: 'a', sessionId: 's', cwd: process.cwd(),
    kind: 'chat', ephemeral: false, unattended: false });
  const input = definitions({ engine: 'codex', accountId: 'a', onNativeId() {}, requestCompaction: () => undefined,
    init: { sessionId: 's', cwd: process.cwd(), capabilities: {}, delegateJobs: {}, sessionSend: async () => ({}),
      decisions: {}, vaultDeps: { vault: {}, cards: {} } } as never }, request, true,
    { overrides: {} } as Parameters<typeof definitions>[3], roles);
  const before = structuredClone(input);
  const result = composeToolCatalog(input, host);
  expect(result.definitions).toHaveLength(16);
  expect(result.definitions).toEqual(before);
  expect(input).toEqual(before);
  expect(result.parts.filter(p => !p.parameter)).toHaveLength(16);
  expect(result.parts.some(p => p.parameter === 'skills[]')).toBe(true);
  expect(result.parts.some(p => p.parameter === 'description')).toBe(true);
  expect(result.trace.every(t => t.reason === 'included' && t.source === 'factory')).toBe(true);
  expect(result.diagnostics).toEqual([]);
});

it.each([[true, false], [false, true], [true, true], [false, false]])('preserves role and mode variants %s/%s', (delegate, independent) => {
  for (const agents of [roles, []]) {
    const input = agentTools(agents, { delegate, independent });
    expect(composeToolCatalog(input, host).definitions).toEqual(input);
    expect(composeToolCatalog(input, { ...host, audience: 'child' }).definitions).toEqual([]);
  }
});

it('uses the current authorized binding only, never chooses an ambiguous alias', () => {
  const input = agentTools(roles);
  const result = composeToolCatalog(input, { ...host, tools: { AgentStart: 'local.start' } });
  expect(result.definitions.map(d => d.name)).toEqual(['AgentStart']);
  expect(result.parts.every(p => p.tool === 'local.start')).toBe(true);
  expect(composeToolCatalog(input, { ...host, tools: Object.create(host.tools) }).definitions).toEqual([]);
  expect(() => composeToolCatalog(input, { ...host, tools: { AgentStart: 'a', AgentList: 'a' } })).toThrow(/Ambiguous/);
});

it('validates the old snapshot once, preserves factory locks and falls back on incompatible edits', () => {
  const input = [REQUEST_COMPACTION_TOOL, ...agentTools(roles)];
  const legacyOverrides = { request_compaction: { description: '申请压缩。' }, AgentStart: { description: 'bad' } };
  const result = composeToolCatalog(input, { ...host, legacyOverrides });
  expect(result.definitions[0].description).toBe('申请压缩。');
  expect(result.definitions.slice(1)).toEqual(input.slice(1));
  expect(result.trace.filter(t => t.source === 'override')).toHaveLength(1);
  expect(result.diagnostics).toEqual([{ name: 'AgentStart', reason: 'locked-override' }]);
  for (const invalid of [{ properties: { extra: {} } }, { description: '{{fact:private}}' }]) {
    const rejected = composeToolCatalog(input, { ...host, legacyOverrides: { request_compaction: invalid } });
    expect(rejected.definitions).toEqual(input);
    expect(rejected.diagnostics).toHaveLength(1);
    expect(rejected.parts[0].text).toBe(REQUEST_COMPACTION_TOOL.description);
    expect(rejected.trace[0]).toMatchObject({ source: 'factory', reason: 'included' });
  }
});

it('keeps hub bindings separate and traverses nested object arrays without mistaking constraints for fields', () => {
  const input = [{ name: 'hub_submit', description: 'submit', inputSchema: { type: 'object', properties: {
    delivery: { properties: { evidence: { type: 'array', items: { properties: { log: { description: 'artifact' } } } } } },
  }, then: { properties: { extra: { description: 'constraint' } } } } }];
  const options = { ...host, tools: { hub_submit: 'submit' } };
  expect(composeToolCatalog(input, options).definitions).toEqual([]);
  const result = composeToolCatalog(input, { ...options, scope: 'hub' });
  expect(result.parts.map(p => p.parameter)).toEqual([undefined, 'delivery.evidence[].log']);
  expect(result.definitions).toEqual(input);
});
