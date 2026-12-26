import { describe, expect, it } from 'vitest';
import type { ResourceRequest, ResourceResolver } from '../contract.js';
import { resolveResources } from '../runtime/common.js';
import { createTestResources } from '../runtime/testing.js';
import { registerTestEngineProfile } from '../spec.js';
import { testResourceRequest, type LegacyResourceRequestInput } from '../testing/specFixture.js';

registerTestEngineProfile('scripted');

function request(overrides: Partial<LegacyResourceRequestInput> = {}): ResourceRequest {
  return testResourceRequest({
    type: 'scripted', accountId: 'a', cwd: '/tmp', kind: 'chat',
    unattended: false, ephemeral: false, ...overrides,
  });
}

const seen = {
  tools: [
    { id: 'Read', name: 'Read', category: 'read' as const, source: 'builtin' as const, visible: true },
    { id: 'Edit', name: 'Edit', category: 'edit' as const, source: 'builtin' as const, visible: true },
  ],
  mcp: [],
};

describe('测试资源夹具 ephemeral 语义', () => {
  it('传空对象或只传禁用项时，工具、Skill 和 MCP 仍全关', async () => {
    const resources = createTestResources();
    const r = request({
      ephemeral: true,
      policy: { tools: { disable: ['Read'] }, skills: {}, mcp: {} },
    });
    expect((await resources.resolve(r)).resources.tools).toMatchObject({ only: [] });
    expect((await resources.tools(r, seen)).map((t) => [t.id, t.enabled])).toEqual([
      ['Read', false], ['Edit', false],
    ]);
    const resolved = await resolveResources(resources, r);
    expect(resolved.resources.tools).toMatchObject({ only: [] });
    expect(resolved.resources.skills).toEqual([]);
    expect(resolved.resources.mcp).toEqual([]);
    const explicit = await resources.tools(request({
      ephemeral: true, policy: { tools: { only: ['Read'] } },
    }), seen);
    expect(explicit.map((t) => [t.id, t.enabled])).toEqual([['Read', true], ['Edit', false]]);
  });

  it('解析器残留的 Skill 和 MCP 在 ephemeral 空策略下被清空，显式配置保留', async () => {
    const resolver = {
      async policy() { return {}; },
      async setPolicy() {},
      async skills() { return []; },
      async tools() { return []; },
      watch: () => () => {},
      async resolve(r) {
        const only = r.policy?.tools?.only;
        const added = r.policy?.mcp?.add ?? [];
        return {
          systemPrompt: '', mounts: [],
          resources: {
            revision: 'stub',
            tools: only ? { only } : { disable: ['Read'] },
            skills: [{ id: 's', name: 's', mode: 'on' as const, source: 'project' as const, dir: '/tmp' }],
            mcp: added.length ? added : [{ name: 'demo', transport: 'stdio' as const, command: 'fake-mcp' }],
            cosyeeTools: [],
          },
        };
      },
    } satisfies ResourceResolver;
    const closed = await resolveResources(resolver, request({
      ephemeral: true,
      policy: { tools: { disable: ['Read'] }, skills: {}, mcp: {} },
    }));
    expect(closed.resources.tools).toMatchObject({ only: [] });
    expect(closed.resources.skills).toEqual([]);
    expect(closed.resources.mcp).toEqual([]);

    const explicit = await resolveResources(resolver, request({
      ephemeral: true,
      policy: {
        tools: { only: ['Read'] },
        skills: { s: 'on' },
        mcp: { add: [{ name: 'explicit', transport: 'stdio', command: 'fake-mcp' }] },
      },
    }));
    expect(explicit.resources.tools.only).toEqual(['Read']);
    expect(explicit.resources.skills).toHaveLength(1);
    expect(explicit.resources.mcp.map((m) => m.name)).toEqual(['explicit']);

    const emptyAdd = await resolveResources(resolver, request({
      ephemeral: true,
      policy: { mcp: { add: [] } },
    }));
    expect(emptyAdd.resources.mcp).toEqual([]);

    const removeOnly = await resolveResources(resolver, request({
      ephemeral: true,
      policy: { mcp: { remove: ['demo'] } },
    }));
    expect(removeOnly.resources.mcp).toEqual([]);
  });
});
