import { expect, it } from 'vitest';
import { canonicalCosyeeToolName, filterDisabledToolsForEngine } from '@cosyee/shared';
import { eagerBridgeTool } from '../kit/catalog.js';
import { toolAllowed } from '../resources/tools.js';
import { claudeSdk, hostedDefinition, hostedName } from './hosted.js';
import { AGENT_HOST_TOOL_NAMES } from './registry.js';
import { EngineTools } from './session.js';

const define = (name: string) => hostedDefinition({
  name, inputSchema: {}, description: 'test', category: 'other',
});

it.each(AGENT_HOST_TOOL_NAMES)('scopes grants and denials to %s alone', name => {
  const id = canonicalCosyeeToolName(name);
  for (const other of AGENT_HOST_TOOL_NAMES) {
    expect(toolAllowed({ only: [other] }, id)).toBe(other === name);
    expect(toolAllowed({ disable: [other] }, id)).toBe(other !== name);
  }
  expect(toolAllowed({ disable: ['mcp__external__' + name] }, id)).toBe(true);
});

it('hides registered main-only agent tools from subagents', () => {
  const scope = { engine: 'claude' as const, accountId: 'A', sessionId: 'S', cwd: '/app' };
  let subagent = false;
  const engine = new EngineTools({ scope, driver: claudeSdk, current: () => ({ ...scope, policy: {}, subagent }) }, []);
  try {
    engine.replaceDefinitions(AGENT_HOST_TOOL_NAMES.map(define));
    expect(engine.registrations()).toHaveLength(5);
    subagent = true;
    expect(engine.registrations()).toEqual([]);
  } finally { engine.close(); }
});

it.each(AGENT_HOST_TOOL_NAMES)('enforces both spellings of %s without claiming a foreign MCP', name => {
  const canonical = 'mcp__cosyee__' + name;
  const foreign = 'mcp__external__' + name;
  expect(canonicalCosyeeToolName(name)).toBe(canonical);
  expect(hostedName(foreign)).toBeUndefined();
  expect(toolAllowed({ disable: [name] }, foreign)).toBe(true);
  for (const engine of ['pi', 'codex']) {
    expect(filterDisabledToolsForEngine([name, canonical], engine)).toEqual([canonical]);
    expect(toolAllowed({ disable: [canonical] }, name)).toBe(false);
    expect(toolAllowed({ disable: [name] }, canonical)).toBe(false);
  }
  expect(eagerBridgeTool(name)).toBe(true);
  expect(hostedDefinition({ name: canonical, category: 'agent', description: 'agent', inputSchema: { type: 'object' } })).toMatchObject({
    name, mainOnly: true, permission: ['AgentList', 'AgentResult'].includes(name) ? 'read' : 'write',
  });
});

it.each(['AgentList', 'AgentStart', 'AgentAppend', 'AgentCancel', 'AgentResult', 'CapabilitySearch'])(
  'binds %s to the host without absorbing another MCP service', name => {
    const id = 'mcp__cosyee__' + name;
    expect(canonicalCosyeeToolName(name)).toBe(id);
    expect(define(id)).toEqual(define(name));
    expect(define(id)).toMatchObject({
      mainOnly: true, mode: 'resident', source: 'cosyee',
      permission: ['AgentList', 'AgentResult', 'CapabilitySearch'].includes(name) ? 'read' : 'write',
    });
    const foreign = 'mcp__other__' + name;
    expect(canonicalCosyeeToolName(foreign)).toBe(foreign);
    expect(hostedName(foreign)).toBeUndefined();
    expect(() => define(foreign)).toThrow();
    expect(() => define('cosyee.' + name)).toThrow();
  },
);
