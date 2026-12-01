import { describe, expect, it } from 'vitest';
import { applySchemaOverride, PARAM_DESC_MAX, TOOL_DESC_MAX, type ToolDef } from './schemaOverride.js';

const base: ToolDef = {
  name: 'demo',
  description: 'A demo tool that runs things. {{AGENT_LIST}} Use it with care and read the result before reporting.',
  inputSchema: {
    type: 'object',
    properties: {
      target: { type: 'string', description: 'What to run it on, given as a path or a name' },
      mode: { type: 'string', enum: ['steer', 'queue', 'drop'], description: 'How to deliver the message to it' },
      limit: { type: 'integer', minimum: 1, maximum: 100, description: 'How many results to return at most' },
      offset: { type: 'number', description: 'Character position to start from' },
      tags: { type: 'array', items: { type: 'string' }, description: 'Labels to attach to this run' },
    },
    required: ['target'],
  },
  annotations: { readOnlyHint: true },
};
const frozen = JSON.stringify(base);
const apply = (o: unknown) => applySchemaOverride(base, o, { placeholders: ['{{AGENT_LIST}}'] });
const param = (name: string, o: unknown) => apply({ properties: { [name]: o } });

describe('applySchemaOverride 合法覆盖', () => {
  it('空覆盖得到与出厂相同的定义', () => {
    const r = apply({});
    expect(r.ok && JSON.stringify(r.tool)).toBe(frozen);
  });

  it('改描述、examples、default，收紧约束，增加必填项；不改原对象', () => {
    const r = apply({
      description: 'Runs things. {{AGENT_LIST}} Read the result before reporting.',
      properties: {
        target: { description: 'Path or name to run on', examples: ['src/a.ts'] },
        mode: { enum: ['queue'], default: 'queue' },
        limit: { minimum: 5, maximum: 50, default: 20 },
        offset: { minimum: 0 },
        tags: { examples: [['a', 'b']] },
      },
      required: ['target', 'mode'],
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.tool.description).toBe('Runs things. {{AGENT_LIST}} Read the result before reporting.');
    expect(r.tool.inputSchema.properties).toMatchObject({
      target: { type: 'string', description: 'Path or name to run on', examples: ['src/a.ts'] },
      mode: { enum: ['queue'], default: 'queue' },
      limit: { minimum: 5, maximum: 50, default: 20 },
      offset: { type: 'number', minimum: 0 },
      tags: { items: { type: 'string' }, examples: [['a', 'b']] },
    });
    expect(r.tool.inputSchema.required).toEqual(['target', 'mode']);
    expect(r.tool.annotations).toEqual({ readOnlyHint: true });
    expect(JSON.stringify(base)).toBe(frozen);
  });

  it('描述可以比出厂长 15% 以内', () => {
    const text = base.description + 'x'.repeat(Math.floor(base.description.length * 0.15));
    expect(apply({ description: text }).ok).toBe(true);
    expect(apply({ description: `${text}x` }).ok).toBe(false);
  });
});

describe('applySchemaOverride 拒绝越权与放宽', () => {
  it.each<[string, unknown]>([
    ['不是对象', ['x']],
    ['null', null],
    ['改工具名', { name: 'other' }],
    ['未知的顶层字段', { annotations: {} }],
    ['整体换掉 inputSchema', { inputSchema: {} }],
    ['改参数类型', { properties: { target: { type: 'number' } } }],
    ['改结构', { properties: { tags: { items: { type: 'number' } } } }],
    ['新增参数', { properties: { extra: { description: 'x' } } }],
    ['原型链上的名字当参数', { properties: { constructor: { description: 'x' } } }],
    ['删参数', { properties: { target: null } }],
    ['放宽 enum', { properties: { mode: { enum: ['steer', 'queue', 'drop', 'any'] } } }],
    ['空 enum', { properties: { mode: { enum: [] } } }],
    ['给没有 enum 的参数新增', { properties: { target: { enum: ['a'] } } }],
    ['调小 minimum', { properties: { limit: { minimum: 0 } } }],
    ['调大 maximum', { properties: { limit: { maximum: 101 } } }],
    ['min 大于 max', { properties: { limit: { minimum: 60, maximum: 50 } } }],
    ['非数值参数加上下限', { properties: { target: { minimum: 1 } } }],
    ['default 类型不对', { properties: { limit: { default: '5' } } }],
    ['default 超出收紧后的范围', { properties: { limit: { maximum: 10, default: 20 } } }],
    ['default 不在 enum 里', { properties: { mode: { default: 'any' } } }],
    ['examples 类型不对', { properties: { target: { examples: [1] } } }],
    ['examples 超预算', { properties: { target: { examples: ['x'.repeat(300)] } } }],
    ['空描述', { properties: { target: { description: ' ' } } }],
    ['减少 required', { required: [] }],
    ['required 换成别的', { required: ['mode'] }],
    ['required 里有不存在的参数', { required: ['target', 'ghost'] }],
    ['required 重复', { required: ['target', 'target'] }],
    ['丢占位符', { description: 'A demo tool.' }],
    ['占位符重复', { description: '{{AGENT_LIST}} {{AGENT_LIST}}' }],
    ['参数描述里凭空加占位符', { properties: { target: { description: '{{AGENT_LIST}}' } } }],
  ])('%s', (_label, override) => {
    const r = apply(override);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.length).toBeGreaterThan(0);
    expect(JSON.stringify(base)).toBe(frozen);
  });

  it('一处违规整份作废', () => {
    expect(param('mode', { enum: ['queue'], extra: 1 }).ok).toBe(false);
    expect(apply({ description: 'ok {{AGENT_LIST}}', required: [] }).ok).toBe(false);
  });

  it('绝对上限：工具 1500、参数 200；出厂本身超限的只能不变或变短', () => {
    const near: ToolDef = {
      name: 'n',
      description: 'd'.repeat(TOOL_DESC_MAX - 10),
      inputSchema: { type: 'object', properties: { p: { type: 'string', description: 'p'.repeat(PARAM_DESC_MAX - 10) } } },
    };
    expect(applySchemaOverride(near, { description: 'e'.repeat(TOOL_DESC_MAX) }).ok).toBe(true);
    expect(applySchemaOverride(near, { description: 'e'.repeat(TOOL_DESC_MAX + 1) }).ok).toBe(false);
    expect(applySchemaOverride(near, { properties: { p: { description: 'q'.repeat(PARAM_DESC_MAX) } } }).ok).toBe(true);
    expect(applySchemaOverride(near, { properties: { p: { description: 'q'.repeat(PARAM_DESC_MAX + 1) } } }).ok).toBe(false);

    const over: ToolDef = { name: 'o', description: 'd'.repeat(2000), inputSchema: { type: 'object' } };
    expect(applySchemaOverride(over, { description: 'e'.repeat(2000) }).ok).toBe(true);
    expect(applySchemaOverride(over, { description: 'e'.repeat(2001) }).ok).toBe(false);
  });
});
