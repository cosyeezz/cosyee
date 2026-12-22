import { expect, it } from 'vitest';
import { canonicalCosyeeToolName } from '@cosyee/shared';
import { hostedDefinition, hostedName } from './hosted.js';

const define = (name: string) => hostedDefinition({
  name, inputSchema: {}, description: 'test', category: 'other',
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
