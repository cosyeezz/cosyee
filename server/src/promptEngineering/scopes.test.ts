import { expect, it } from 'vitest';
import { PromptService, type PromptContext, type PromptChange } from './service.js';

const entry = { audience: 'both', event: 'start', order: 1, editable: true } as const;
const service = new PromptService([{ format: 1, version: 2, id: 'test', entries: [
  { ...entry, key: 'base', at: 'fragment', text: 'base' },
  { ...entry, key: 'nested', at: 'fragment', text: '[{{ref:test/base}}]' },
  { ...entry, key: 'visible', at: 'system', text: '{{ref:test/nested}}', optional: true },
  { ...entry, key: 'required', at: 'system', text: 'required', order: 2 },
] }], {});
const compose = (layers?: PromptContext['layers']) => service.compose({ at: 'system', event: 'start', audience: 'main',
  mode: 'standard', tools: {}, facts: {}, roles: [], layers });
const change = (action: PromptChange['action'], text?: string, id = 'visible', version = 2) =>
  ({ [`test/${id}`]: { action, version, text } });

it('按范围合并，片段反查到出口；不改变下一请求', () => {
  const result = compose({ session: change('append', 'session'), project: change('append', 'project'),
    model: change('inherit'), engine: change('replace', 'engine', 'base'), global: change('replace', 'global', 'base') });
  expect(result.parts[0].text).toBe('[engine]\nproject\nsession');
  expect(result.trace.find(t => t.id === 'test/base')?.scopes).toEqual(['global', 'engine']);
  expect(service.affectedBy('test/base')).toEqual([{ id: 'test/visible', version: 2, at: 'system', event: 'start' }]);
  expect(compose().parts[0].text).toBe('[base]');
});
it('可选禁用不能被项目追加恢复，必需项拒绝禁用', () => {
  expect(compose({ engine: change('disable'), project: change('append', 'project') }).parts.map(p => p.text)).toEqual(['required']);
  expect(compose({ global: change('disable', undefined, 'required') }).blocked).toBe(true);
});
it('会话不得替换，追加不得引入变量，过期版本不装配', () => {
  for (const [layers, reason] of [
    [{ session: change('replace', 'bad') }, 'scope-restricted'],
    [{ project: change('append', '{{ref:test/base}}') }, 'invalid-override'],
    [{ global: change('replace', 'bad', 'visible', 1) }, 'version-mismatch'],
  ] as const) {
    const result = compose(layers);
    expect(result.trace[0].reason).toBe(reason);
    expect(result.parts.map(p => p.text)).toEqual(['required']);
  }
});
