import { describe, expect, it } from 'vitest';
import { PromptService, type PromptContext, type PromptUnit } from './service.js';

type Entry = PromptUnit['entries'][number];
const schemas = { Inspect: ['input', 'input.path'], Ping: [] } as const;
const check: Entry = {
  key: 'check', text: '请用 {{tool:Inspect}} 核对 {{fact:count}} 项。',
  at: 'result', audience: 'main', event: 'check', order: 10, optional: true,
  vars: { 'tool:Inspect': 'string', 'fact:count': 'number' },
};
const note: Entry = { key: 'note', text: '记录结果。', at: 'result', audience: 'both', event: 'check', order: 20 };
const sample: PromptUnit = { format: 1, id: 'sample', version: 1, entries: [check] };
const context = (patch: Partial<PromptContext> = {}): PromptContext => ({
  at: 'result', event: 'check', audience: 'main', mode: 'standard', roles: [],
  tools: { Inspect: 'inspect_local' }, facts: { 'fact:count': 2 }, accepted: [], ...patch,
});
const service = (...entries: Entry[]) => new PromptService([{ ...sample, entries }], schemas);
const fragment = (key: string, text: string): Entry => ({ ...note, key, text, at: 'fragment' });

describe('PromptService 装配与预览', () => {
  it('契约示例：只改 count，只更新引用它的正文，预览不消费事件或改写输入', () => {
    const prompts = service(note, check);
    const input = context();
    const before = structuredClone(input);
    const preview = prompts.compose(input);
    expect(preview).toEqual({
      blocked: false,
      parts: [
        { id: 'sample/check', version: 1, text: '请用 inspect_local 核对 2 项。' },
        { id: 'sample/note', version: 1, text: '记录结果。' },
      ],
      trace: [
        { id: 'sample/check', version: 1, reason: 'included', source: 'factory' },
        { id: 'sample/note', version: 1, reason: 'included', source: 'factory' },
      ],
    });
    expect(prompts.compose(context({ facts: { 'fact:count': 0 } }))).toEqual({
      ...preview, parts: [{ ...preview.parts[0], text: '请用 inspect_local 核对 0 项。' }, preview.parts[1]],
    });
    expect(prompts.compose(input)).toEqual(preview);
    expect(input).toEqual(before);
  });

  it('同序按全名排序；仅本次传入的已受理全名去重，不跨能力或事件实例', () => {
    const prompts = new PromptService([
      { ...sample, id: 'z', entries: [note] },
      { ...sample, entries: [note, { ...note, key: 'a' }] },
    ], schemas);
    const accepted = ['sample/note'];
    const result = prompts.compose(context({ accepted }));
    expect(result.parts.map(p => p.id)).toEqual(['sample/a', 'z/note']);
    expect(result.trace).toContainEqual({ id: 'sample/note', version: 1, source: 'factory', reason: 'accepted' });
    expect(accepted).toEqual(['sample/note']);
    expect(prompts.compose(context()).parts.map(p => p.id)).toEqual(['sample/a', 'sample/note', 'z/note']);
  });

  it('跨引擎按本次映射重装配；facts 不能冒充工具，必需段只阻断对应出口', () => {
    const prompts = service(check, note);
    const other = context({ tools: { Inspect: 'remote_inspect' } });
    expect(prompts.compose(other).parts[0]?.text).toBe('请用 remote_inspect 核对 2 项。');
    const revoked = context({ tools: {}, facts: { 'tool:Inspect': 'remote_inspect', 'fact:count': 2 } });
    const skipped = prompts.compose(revoked);
    expect(skipped.blocked).toBe(false);
    expect(skipped.parts.map(p => p.id)).toEqual(['sample/note']);
    expect(prompts.compose(context()).parts[0]?.text).toBe('请用 inspect_local 核对 2 项。');
    const required = service({ ...check, optional: false }, { ...note, at: 'notice' });
    expect(required.compose(revoked)).toMatchObject({ blocked: true, parts: [] });
    expect(required.compose({ ...revoked, at: 'notice' })).toMatchObject({ blocked: false, parts: [{ id: 'sample/note' }] });
    expect(required.compose(other).blocked).toBe(false);
  });

  it('精确筛选位置、事件、身份、模式和角色，未命中不因缺值阻断', () => {
    const prompts = service({ ...check, optional: false, mode: 'ultra', role: 'reviewer' });
    const eligible = context({ mode: 'ultra', roles: ['reviewer'] });
    expect(prompts.compose(eligible).parts).toHaveLength(1);
    const missing = prompts.compose({ ...eligible, facts: {} });
    expect(missing.blocked).toBe(true);
    const misses: Partial<PromptContext>[] = [
      { at: 'task' }, { event: 'check-again' }, { audience: 'child' }, { mode: 'standard' }, { roles: [] },
    ];
    for (const patch of misses) {
      const result = prompts.compose({ ...eligible, facts: {}, ...patch });
      expect(result).toMatchObject({ blocked: false, parts: [] });
      expect(result.trace).toHaveLength(1);
      expect(result.trace[0]?.reason).not.toBe(missing.trace[0]?.reason);
    }
  });

  it('角色同时要求授权和同名事实；result 保留 false，数据不做第二次模板解释', () => {
    const prompts = service({ ...note, text: '{{role:reviewer}}：{{result:ok}}',
      vars: { 'role:reviewer': 'string', 'result:ok': 'boolean' } });
    const facts = { 'role:reviewer': '私有值 {{fact:count}}', 'result:ok': false, 'fact:count': 3 };
    const input = context({ audience: 'child', roles: ['reviewer'], facts });
    const result = prompts.compose(input);
    expect(result.parts[0]?.text).toBe('私有值 {{fact:count}}：false');
    expect(JSON.stringify(result.trace)).not.toContain('私有值');
    expect(prompts.compose({ ...input, roles: [] }).blocked).toBe(true);
    expect(prompts.compose({ ...input, facts: { 'result:ok': false } }).blocked).toBe(true);
    expect(prompts.compose({ ...input, facts: { ...facts, 'role:reviewer': '' } }).blocked).toBe(true);
    expect(prompts.compose({ ...input, facts: { ...facts, 'result:ok': 'false' } }).blocked).toBe(true);
  });

  it.each([NaN, Infinity, -Infinity, '2', true])('拒绝非有限数或错误类型 %s', value => {
    expect(service(check).compose(context({ facts: { 'fact:count': value } }))).toMatchObject({ blocked: false, parts: [] });
  });

  it.each(['tool', 'parameter'] as const)('%s 说明只交付给可见工具，参数保留完整路径', at => {
    const path = at === 'parameter' ? { parameter: 'input.path' } : {};
    const prompts = service({ ...note, at, tool: 'Inspect', ...path });
    expect(prompts.compose(context({ at })).parts).toEqual([
      { id: 'sample/note', version: 1, text: note.text, tool: 'inspect_local', ...path },
    ]);
    expect(prompts.compose(context({ at, tools: {} })).parts).toEqual([]);
  });
});

describe('PromptService 编辑与注册校验', () => {
  it('可编辑文案可调整语序，不改版本、出厂值或下一次预览', () => {
    const prompts = service({ ...check, editable: true });
    const original = prompts.compose(context());
    const overrides = { 'sample/check': '共 {{fact:count}} 项，用 {{tool:Inspect}}。' };
    expect(prompts.compose(context({ overrides }))).toEqual({
      blocked: false, parts: [{ id: 'sample/check', version: 1, text: '共 2 项，用 inspect_local。' }],
      trace: [{ id: 'sample/check', version: 1, reason: 'included', source: 'override' }],
    });
    expect(prompts.compose(context())).toEqual(original);
  });

  it.each([
    ['默认锁定', 'sample/note', '改写'],
    ['删除变量', 'sample/check', '{{tool:Inspect}}'],
    ['增加变量', 'sample/check', check.text + '{{result:ok}}'],
    ['新增片段', 'sample/check', check.text + '{{ref:sample/footer}}'],
    ['模板残缺', 'sample/check', check.text + '{{fact:count'],
    ['修改代码约束', 'sample/check', { text: check.text, order: 0 }],
  ] as const)('拒绝%s，随后仍可预览原文', (_, id, value) => {
    const prompts = service({ ...check, editable: true }, note, fragment('footer', '尾注'));
    const original = prompts.compose(context());
    const overrides = { [id]: value } as PromptContext['overrides'];
    const rejected = prompts.compose(context({ overrides }));
    const locked = id === 'sample/note';
    expect(rejected.blocked).toBe(locked);
    expect(rejected.parts).toEqual(original.parts.filter(part => part.id !== id));
    expect(rejected.trace).toContainEqual({ id, version: 1, source: 'override', reason: locked ? 'locked-override' : 'invalid-override' });
    expect(prompts.compose(context())).toEqual(original);
  });

  it('跨单元嵌套静态片段，不单独投递，覆盖不可移除引用', () => {
    const prompts = new PromptService([
      { ...sample, entries: [{ ...note, editable: true, text: '前{{ref:shared/outer}}后' }] },
      { ...sample, id: 'shared', entries: [fragment('outer', '（{{ref:shared/inner}}）'), { ...fragment('inner', '说明'), editable: true }] },
    ], schemas);
    expect(prompts.compose(context()).parts).toEqual([{ id: 'sample/note', version: 1, text: '前（说明）后' }]);
    expect(prompts.compose(context({ overrides: { 'sample/note': '前后' } }))).toMatchObject({ blocked: true, parts: [] });
    const edited = prompts.compose(context({ overrides: { 'shared/inner': '新版' } }));
    expect(edited.parts[0]?.text).toBe('前（新版）后');
    expect(edited.trace).toContainEqual({ id: 'shared/inner', version: 1, reason: 'included', source: 'override' });
    expect(prompts.compose(context({ at: 'fragment' })).parts).toEqual([]);
  });

  const invalid: [string, Partial<PromptUnit>][] = [
    ['格式', { format: 2 as PromptUnit['format'] }], ['非法 id', { id: 'Bad' }],
    ['重复注册同一单元', { id: 'sample' }],
    ['版本为零', { version: 0 }], ['非整数版本', { version: 1.5 }],
    ['非法 key', { entries: [{ ...note, key: 'a/b' }] }], ['重复全名', { entries: [note, note] }],
    ['非整数顺序', { entries: [{ ...note, order: 0.5 }] }],
    ['未知工具', { entries: [{ ...note, at: 'tool', tool: 'Unknown' }] }],
    ['未知参数', { entries: [{ ...note, at: 'parameter', tool: 'Inspect', parameter: 'path' }] }],
    ['无参数工具', { entries: [{ ...note, at: 'parameter', tool: 'Ping', parameter: 'input' }] }],
    ['未声明变量', { entries: [{ ...note, text: '{{fact:count}}' }] }],
    ['无效模板', { entries: [{ ...note, text: '{{fact:count' }] }],
    ['未知引用', { entries: [{ ...note, text: '{{ref:sample/missing}}' }] }],
    ['引用可执行出口', { entries: [fragment('a', '{{ref:sample/check}}')] }],
    ['片段带条件', { entries: [{ ...fragment('a', '说明'), mode: 'ultra' }] }],
    ['动态片段', { entries: [{ ...fragment('a', '{{fact:n}}'), vars: { 'fact:n': 'number' } }] }],
    ['间接循环', { entries: [fragment('a', '{{ref:bad/b}}'), fragment('b', '{{ref:bad/a}}')] }],
  ];
  it.each(invalid)('%s：整批候选注册失败，上一有效目录仍可装配', (_, patch) => {
    let active = new PromptService([sample], schemas);
    const original = active.compose(context());
    const updated = { ...sample, version: 2 };
    const candidate = { ...sample, id: 'bad', ...patch };
    expect(() => { active = new PromptService([updated, candidate], schemas); }).toThrow();
    expect(active.compose(context())).toEqual(original);
  });
});
