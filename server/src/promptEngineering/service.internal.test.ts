import { expect, it } from 'vitest';
import { PromptService, type PromptContext, type PromptUnit } from './service.js';

const context = {
  at: 'result', audience: 'main', event: 'test', mode: 'standard', roles: [], tools: {}, facts: { 'fact:n': 0 },
} as const satisfies PromptContext;
const base = { at: 'result', audience: 'both', event: 'test', order: 1, key: 'base', text: 'ok' } as const;
const unit = {
  format: 1, id: 'test', version: 1, entries: [base,
    { ...base, key: 'dynamic', editable: true, text: '{{fact:n}}', vars: { 'fact:n': 'number' } },
    { ...base, key: 'fragment', at: 'fragment', editable: true },
    { ...base, key: 'optional', optional: true, text: '{{ref:test/fragment}}' },
  ],
} as const satisfies PromptUnit;

it.each(['{{fact:n}}{{fact:n}}', '{{role:x}}', '{{fact:n}}}}', '', { text: 'bad', editable: true }])(
  'invalid override stays local and never contaminates later previews: %j', value => {
    const service = new PromptService([unit], {});
    const before = service.compose(context);
    const overrides = { 'test/dynamic': value } as PromptContext['overrides'];
    const result = service.compose({ ...context, overrides });
    expect(result.blocked).toBe(true);
    expect(result.parts.map(p => p.id)).toEqual(['test/base', 'test/optional']);
    expect(result.trace).toContainEqual({ id: 'test/dynamic', version: 1, source: 'override', reason: 'invalid-override' });
    expect(service.compose(context)).toEqual(before);
  },
);

it('rejects an invalid fragment override only for dependent entries', () => {
  const service = new PromptService([unit], {});
  const result = service.compose({ ...context, overrides: { 'test/fragment': '{{ref:test/fragment}}' } });
  expect(result.blocked).toBe(false);
  expect(result.parts.map(p => p.id)).toEqual(['test/base', 'test/dynamic']);
  expect(result.trace).toContainEqual({ id: 'test/fragment', version: 1, source: 'override', reason: 'invalid-override' });
});

it('never reads inherited tool, fact or override values', () => {
  const service = new PromptService([{ ...unit, entries: [...unit.entries,
    { ...base, key: 'tool', text: '{{tool:constructor}}', vars: { 'tool:constructor': 'string' } },
  ] }], { constructor: [] });
  const result = service.compose({ ...context, tools: Object.create({ constructor: 'secret' }),
    facts: Object.create(context.facts), overrides: Object.create({ 'test/base': 'secret' }) });
  expect(result.parts.map(p => p.id)).toEqual(['test/base', 'test/optional']);
  expect(result.blocked).toBe(true);
  expect(JSON.stringify(result)).not.toContain('secret');
});
