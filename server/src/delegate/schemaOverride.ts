// 自有 MCP 工具定义的覆盖校验：只允许改提示部分、收紧约束。
// 参数名、类型、结构是服务端代码要解析的契约，不能改；任何一条违规都让整份覆盖作废。

export interface ParamDef {
  type?: string;
  description?: string;
  examples?: unknown;
  default?: unknown;
  enum?: readonly unknown[];
  minimum?: number;
  maximum?: number;
  [key: string]: unknown;
}

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: {
    type: string;
    properties?: Record<string, ParamDef>;
    required?: readonly string[];
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export type SchemaOverrideResult = { ok: true; tool: ToolDef } | { ok: false; errors: string[] };

/** 描述最多比出厂长这么多倍；出厂本身超过绝对上限的，只能不变或变短 */
const DESC_GROWTH = 1.15;
export const TOOL_DESC_MAX = 1500;
export const PARAM_DESC_MAX = 200;
/** examples / default 序列化后的上限（免得绕过描述预算往定义里塞文字） */
const VALUE_MAX = 200;

const TOOL_KEYS = new Set(['description', 'properties', 'required']);
const PARAM_KEYS = new Set(['description', 'examples', 'default', 'enum', 'minimum', 'maximum']);

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const countOf = (text: string, part: string): number => text.split(part).length - 1;

function matchesType(v: unknown, def: ParamDef): boolean {
  switch (def.type) {
    case 'string':
      return typeof v === 'string';
    case 'boolean':
      return typeof v === 'boolean';
    case 'number':
      return typeof v === 'number' && Number.isFinite(v);
    case 'integer':
      return Number.isInteger(v);
    case 'array': {
      const items = isPlainObject(def.items) ? (def.items as ParamDef) : null;
      return Array.isArray(v) && (!items || v.every((x) => matchesType(x, items)));
    }
    case 'object':
      return isPlainObject(v);
    default:
      return false;
  }
}

function checkDescription(
  where: string,
  base: string,
  next: unknown,
  cap: number,
  placeholders: readonly string[],
  errors: string[],
): next is string {
  if (typeof next !== 'string' || !next.trim()) {
    errors.push(`${where}: description 必须是非空字符串`);
    return false;
  }
  const limit = Math.max(base.length, Math.min(Math.floor(base.length * DESC_GROWTH), cap));
  if (next.length > limit) errors.push(`${where}: description 超出预算（${next.length} > ${limit} 字符）`);
  // 占位符由代码展开：原来有几处就保留几处
  for (const p of placeholders) {
    if (countOf(next, p) !== countOf(base, p)) errors.push(`${where}: description 里的占位符 ${p} 必须原样保留`);
  }
  return true;
}

/** value 是否合乎这个参数（类型 + 收紧后的 enum / 上下限） */
function fits(value: unknown, def: ParamDef): boolean {
  if (!matchesType(value, def)) return false;
  if (def.enum && !def.enum.includes(value)) return false;
  if (typeof value === 'number') {
    if (def.minimum !== undefined && value < def.minimum) return false;
    if (def.maximum !== undefined && value > def.maximum) return false;
  }
  return true;
}

function applyParam(name: string, def: ParamDef, o: unknown, placeholders: readonly string[], errors: string[]): void {
  const where = `参数 ${name}`;
  if (!isPlainObject(o)) {
    errors.push(`${where}: 覆盖内容必须是对象`);
    return;
  }
  for (const k of Object.keys(o)) {
    if (!PARAM_KEYS.has(k)) errors.push(`${where}: 不允许覆盖字段 ${k}`);
  }
  if (o.description !== undefined && checkDescription(where, def.description ?? '', o.description, PARAM_DESC_MAX, placeholders, errors)) {
    def.description = o.description;
  }
  if (o.enum !== undefined) {
    const next = o.enum;
    const base = def.enum;
    if (!base) errors.push(`${where}: 原定义没有 enum，不能新增`);
    else if (!Array.isArray(next) || !next.length || new Set(next).size !== next.length || !next.every((x) => base.includes(x))) {
      errors.push(`${where}: enum 只能是原集合的非空子集`);
    } else def.enum = [...next];
  }
  for (const key of ['minimum', 'maximum'] as const) {
    const next = o[key];
    if (next === undefined) continue;
    const base = def[key];
    if (def.type !== 'number' && def.type !== 'integer') errors.push(`${where}: 非数值参数不能设置 ${key}`);
    else if (typeof next !== 'number' || !Number.isFinite(next)) errors.push(`${where}: ${key} 必须是有限数值`);
    else if (base !== undefined && (key === 'minimum' ? next < base : next > base)) errors.push(`${where}: ${key} 只能收紧`);
    else def[key] = next;
  }
  if (def.minimum !== undefined && def.maximum !== undefined && def.minimum > def.maximum) {
    errors.push(`${where}: minimum 大于 maximum`);
  }
  if (o.examples !== undefined) {
    const next = o.examples;
    if (!Array.isArray(next) || !next.every((x) => fits(x, def))) errors.push(`${where}: examples 必须是符合参数定义的数组`);
    else if (JSON.stringify(next).length > VALUE_MAX) errors.push(`${where}: examples 超出预算`);
    else def.examples = structuredClone(next);
  }
  if (o.default !== undefined) {
    if (!fits(o.default, def)) errors.push(`${where}: default 不符合参数定义`);
    else if (JSON.stringify(o.default).length > VALUE_MAX) errors.push(`${where}: default 超出预算`);
    else def.default = structuredClone(o.default);
  } else if (def.default !== undefined && !fits(def.default, def)) {
    errors.push(`${where}: 收紧后原 default 不再合法`);
  }
}

/**
 * 把 override（tools.json 里某个工具的条目）套到出厂定义上；不改 base。
 * override.required 是完整的新列表：必须包含原有的全部必填项，多出的只能是已存在的参数。
 */
export function applySchemaOverride(base: ToolDef, override: unknown, opts: { placeholders?: string[] } = {}): SchemaOverrideResult {
  if (!isPlainObject(override)) return { ok: false, errors: ['覆盖内容必须是对象'] };
  const placeholders = opts.placeholders ?? [];
  const errors: string[] = [];
  const tool = structuredClone(base);
  const properties = tool.inputSchema.properties ?? {};
  for (const k of Object.keys(override)) {
    if (!TOOL_KEYS.has(k)) errors.push(`不允许覆盖字段 ${k}`);
  }
  if (override.description !== undefined && checkDescription('工具', base.description, override.description, TOOL_DESC_MAX, placeholders, errors)) {
    tool.description = override.description;
  }
  if (override.properties !== undefined) {
    if (!isPlainObject(override.properties)) errors.push('properties 必须是对象');
    else {
      for (const [name, o] of Object.entries(override.properties)) {
        if (!Object.hasOwn(properties, name)) errors.push(`不能新增参数 ${name}`);
        else applyParam(name, properties[name]!, o, placeholders, errors);
      }
    }
  }
  if (override.required !== undefined) {
    const next = override.required;
    if (!Array.isArray(next) || !next.every((x): x is string => typeof x === 'string') || new Set(next).size !== next.length) {
      errors.push('required 必须是不重复的参数名数组');
    } else {
      const missing = (base.inputSchema.required ?? []).filter((n) => !next.includes(n));
      const unknown = next.filter((n) => !Object.hasOwn(properties, n));
      if (missing.length) errors.push(`required 不能减少: ${missing.join(', ')}`);
      if (unknown.length) errors.push(`required 里有不存在的参数: ${unknown.join(', ')}`);
      if (!missing.length && !unknown.length) tool.inputSchema.required = [...next];
    }
  }
  return errors.length ? { ok: false, errors } : { ok: true, tool };
}
