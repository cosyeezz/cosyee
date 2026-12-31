import { applySchemaOverride } from '../delegate/schemaOverride.js';
import { toolPromptPolicy } from '../engine/tools/registry.js';
import { PromptService, type PromptContext, type PromptUnit } from './service.js';

type Schema = Record<string, unknown>;
type Definition = { name: string; description: string; inputSchema: Schema };
type Entry = PromptUnit['entries'][number];
type Options = Pick<PromptContext, 'audience' | 'tools'> & {
  readonly scope: 'host' | 'hub';
  /** 仅在传入出厂定义时提供旧快照。已套用的有效定义不要重复应用。 */
  readonly legacyOverrides?: Readonly<Record<string, unknown>>;
};

function object(value: unknown): value is Schema {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// 只遍历实际字段与数组项。条件分支里的 properties 是约束，不是额外的参数出口。
function parameters(schema: Schema, visit: (path: string, node: Schema) => void, prefix = '') {
  if (object(schema.properties)) {
    for (const [name, node] of Object.entries(schema.properties)) {
      if (!object(node)) continue;
      const path = prefix ? `${prefix}.${name}` : name;
      visit(path, node);
      parameters(node, visit, path);
    }
  }
  if (prefix && object(schema.items)) {
    visit(`${prefix}[]`, schema.items);
    parameters(schema.items, visit, `${prefix}[]`);
  }
}

// 保持同一字段跨角色枚举、模式增删和顺序变化的身份；不同路径编码不能碰撞。
function key(value: string) {
  return value.replace(/[^a-z0-9]/g, c => `-${c.charCodeAt(0).toString(16)}-`);
}

/**
 * 仅接收宿主本次筛选的自有定义和获准映射，不读盘、不发现工具、不执行或认领。
 * 返回定义保留驱动所需的裸名，parts.tool 则是调用方提供的实际注册名。
 */
export function composeToolCatalog<T extends Definition>(input: readonly T[], options: Options) {
  const definitions: T[] = [];
  const entries: Entry[] = [];
  const schemas: Record<string, string[]> = Object.create(null);
  const targets = new Map<string, Schema>();
  const overrides: Record<string, string> = Object.create(null);
  const diagnostics: { name: string; reason: string }[] = [];
  const actualNames = new Set<string>();
  const id = `${options.scope}-tools`;
  const event = 'definitions';
  for (const original of input) {
    const { name } = original;
    const policy = toolPromptPolicy(name, options.scope);
    if (!policy || (policy.audience === 'main' && options.audience !== 'main')) {
      diagnostics.push({ name, reason: policy ? 'audience-mismatch' : 'scope-mismatch' });
      continue;
    }
    const actual = Object.hasOwn(options.tools, name) ? options.tools[name] : undefined;
    if (typeof actual !== 'string' || !actual.trim()) {
      diagnostics.push({ name, reason: 'missing-tool' });
      continue;
    }
    if (Object.hasOwn(schemas, name) || actualNames.has(actual)) throw new Error(`Ambiguous tool: ${name}`);
    actualNames.add(actual);
    const paths: string[] = [];
    schemas[name] = paths;
    const definition = structuredClone(original);
    const legacy = options.legacyOverrides;
    let replacement: string | undefined;
    if (legacy && Object.hasOwn(legacy, name)) {
      if (!policy.editable) diagnostics.push({ name, reason: 'locked-override' });
      else {
        const { type } = original.inputSchema;
        if (type !== 'object') throw new Error(`Invalid host schema: ${name}`);
        const result = applySchemaOverride({ name, description: original.description,
          inputSchema: { ...original.inputSchema, type } }, legacy[name]);
        if (!result.ok) diagnostics.push({ name, reason: 'invalid-legacy-override' });
        else {
          definition.inputSchema = result.tool.inputSchema;
          replacement = result.tool.description;
        }
      }
    }
    const add = (node: Schema, parameter?: string) => {
      if (typeof node.description !== 'string' || !node.description.trim()) return;
      const local = parameter ? `parameter-${key(name)}-${key(parameter)}` : `tool-${key(name)}`;
      const full = `${id}/${local}`;
      entries.push({ key: local, at: parameter ? 'parameter' : 'tool', event, audience: policy.audience,
        order: entries.length, tool: name, parameter, text: node.description, editable: !parameter && policy.editable });
      targets.set(full, node);
      if (!parameter && replacement !== undefined) overrides[full] = replacement;
    };
    add(definition);
    parameters(definition.inputSchema, (path, node) => {
      paths.push(path);
      add(node, path);
    });
    definitions.push(definition);
  }
  const service = new PromptService([{ format: 1, id, version: 1, entries }], schemas);
  const context = { event, audience: options.audience, tools: options.tools, mode: 'standard', roles: [], facts: {}, overrides } as const;
  let tool = service.compose({ ...context, at: 'tool' });
  // 旧校验器允许双花括号，V1 不允许覆盖引入引用。整份覆盖退厂后重新装配，预览和定义一致。
  if (tool.blocked) {
    for (const item of tool.trace) {
      if (item.reason !== 'invalid-override') continue;
      const target = targets.get(item.id)!;
      const name = String(target.name);
      diagnostics.push({ name, reason: item.reason });
      target.inputSchema = structuredClone(input.find(d => d.name === name)!.inputSchema);
      delete overrides[item.id];
    }
    tool = service.compose({ ...context, at: 'tool' });
  }
  const parameter = service.compose({ ...context, at: 'parameter' });
  const trace = [...tool.trace, ...parameter.trace].filter(t => t.reason !== 'position-mismatch');
  const parts = [...tool.parts, ...parameter.parts];
  for (const part of parts) targets.get(part.id)!.description = part.text;
  if (tool.blocked || parameter.blocked) throw new Error('Incomplete tool prompt catalog');
  return { definitions, parts, trace, diagnostics };
}
