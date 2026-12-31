const positions = ['system', 'role', 'tool', 'parameter', 'skill', 'task', 'result', 'notice', 'resume', 'fragment'] as const;
type Position = typeof positions[number];
type Audience = 'main' | 'child';
type Mode = 'standard' | 'ultra';
type Value = string | number | boolean;
type Dictionary<T> = Readonly<Record<string, T>>;
type Schemas = Dictionary<readonly string[]>;

type Entry = Readonly<{
  key: string;
  text: string;
  at: Position;
  audience: Audience | 'both';
  event: string;
  order: number;
  optional?: boolean;
  editable?: boolean;
  mode?: Mode;
  role?: string;
  tool?: string;
  parameter?: string;
  vars?: Dictionary<'string' | 'number' | 'boolean'>;
}>;

export type PromptUnit = Readonly<{
  format: 1;
  id: string;
  version: number;
  entries: readonly Entry[];
}>;

const scopes = ['global', 'engine', 'model', 'project', 'session'] as const;
type Scope = typeof scopes[number];
export type PromptChange = Readonly<{ version: number; action: 'inherit' | 'replace' | 'append' | 'disable'; text?: string }>;

export type PromptContext = Readonly<{
  at: Position;
  event: string;
  audience: Audience;
  mode: Mode;
  roles: readonly string[];
  tools: Dictionary<string>;
  facts: Dictionary<Value>;
  overrides?: Dictionary<string>;
  /** Already selected for this request by the host, not arbitrary client scopes. */
  layers?: Readonly<Partial<Record<Scope, Dictionary<PromptChange>>>>;
  accepted?: readonly string[];
}>;

type Identity = { id: string; version: number };
type Part = Identity & { text: string; tool?: string; parameter?: string };
type Trace = Identity & { reason: string; source: 'factory' | 'override'; scopes?: Scope[] };
type Template = { chunks: string[]; keys: string[] };
type Registered = Identity & { entry: Entry; template: Template };

const identifier = /^[a-z][a-z0-9-]*$/;
const nonempty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

function own<T>(record: Dictionary<T>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

// Split once, never parse substituted facts or the rendered output again.
function parse(text: string): Template | undefined {
  if (!nonempty(text)) return;
  const chunks: string[] = [];
  const keys: string[] = [];
  let start = 0;
  for (const match of text.matchAll(/\{\{([^{}\s]+)\}\}/g)) {
    const chunk = text.slice(start, match.index);
    if (/\{\{|\}\}|\{$/.test(chunk) || text[match.index! + match[0].length] === '}') return;
    chunks.push(chunk);
    keys.push(match[1]);
    start = match.index! + match[0].length;
  }
  const tail = text.slice(start);
  if (/\{\{|\}\}/.test(tail)) return;
  chunks.push(tail);
  return { chunks, keys };
}

function sameReferences(a: Template, b: Template): boolean {
  if (a.keys.length !== b.keys.length) return false;
  const expected = [...a.keys].sort();
  return [...b.keys].sort().every((key, i) => key === expected[i]);
}

function register(unit: PromptUnit, input: Entry, schemas: Schemas): Registered {
  const entry = { ...input, vars: { ...input.vars } };
  const { key, at, audience, event, order, mode, role, tool, parameter, optional, editable, vars } = entry;
  const id = `${unit.id}/${key}`;
  const template = parse(entry.text);
  if (!nonempty(key) || !identifier.test(key) || !template || !positions.includes(at) ||
      !['main', 'child', 'both'].includes(audience) || !nonempty(event) || !Number.isInteger(order) ||
      (mode !== undefined && mode !== 'standard' && mode !== 'ultra') ||
      (role !== undefined && !nonempty(role)) || (optional !== undefined && typeof optional !== 'boolean') ||
      (editable !== undefined && typeof editable !== 'boolean')) throw new Error(`Invalid prompt entry: ${id}`);

  if (at === 'tool' || at === 'parameter') {
    if (!nonempty(tool) || !Array.isArray(own(schemas, tool))) throw new Error(`Unknown tool: ${id}`);
  } else if (tool !== undefined) throw new Error(`Unexpected tool: ${id}`);
  if (at === 'parameter') {
    if (!nonempty(parameter) || parameter.split('.').some(p => !nonempty(p)) || !schemas[tool!].includes(parameter)) {
      throw new Error(`Unknown parameter: ${id}`);
    }
  } else if (parameter !== undefined) throw new Error(`Unexpected parameter: ${id}`);
  if (at === 'fragment' && (audience !== 'both' || mode || role || optional || Object.keys(vars).length)) {
    throw new Error(`Conditional or dynamic fragment: ${id}`);
  }
  for (const [name, type] of Object.entries(vars)) {
    if (!/^(tool|role|fact|result):[^{}\s]+$/.test(name) || !['string', 'number', 'boolean'].includes(type) ||
        (name.startsWith('tool:') && (type !== 'string' || !Array.isArray(own(schemas, name.slice(5)))))) {
      throw new Error(`Invalid variable declaration: ${id} ${name}`);
    }
  }
  for (const name of template.keys) {
    if (!name.startsWith('ref:') && !Object.hasOwn(vars, name)) throw new Error(`Undeclared variable: ${id} ${name}`);
  }
  return { id, version: unit.version, entry, template };
}

function resolve(context: PromptContext, key: string, vars: NonNullable<Entry['vars']>): string | undefined {
  const name = key.slice(key.indexOf(':') + 1);
  if (key.startsWith('role:') && !context.roles.includes(name)) return;
  const value = key.startsWith('tool:') ? own(context.tools, name) : own(context.facts, key);
  if (typeof value !== vars[key]) return;
  if (typeof value === 'string' && !nonempty(value)) return;
  if (typeof value === 'number' && !Number.isFinite(value)) return;
  return String(value);
}

export class PromptService {
  private readonly entries: Registered[] = [];
  private readonly fragments = new Map<string, Registered>();

  constructor(units: readonly PromptUnit[], schemas: Schemas) {
    const ids = new Set<string>();
    for (const unit of units) {
      if (unit.format !== 1 || !nonempty(unit.id) || !identifier.test(unit.id) || ids.has(unit.id) ||
          !Number.isSafeInteger(unit.version) || unit.version < 1 || !Array.isArray(unit.entries)) {
        throw new Error(`Invalid or duplicate prompt unit: ${unit.id}`);
      }
      ids.add(unit.id);
      for (const input of unit.entries) {
        const item = register(unit, input, schemas);
        if (ids.has(item.id)) throw new Error(`Duplicate prompt entry: ${item.id}`);
        ids.add(item.id);
        if (item.entry.at === 'fragment') this.fragments.set(item.id, item);
        else this.entries.push(item);
      }
    }
    const visiting = new Set<string>();
    const checked = new Set<string>();
    const check = (item: Registered) => {
      if (checked.has(item.id)) return;
      if (visiting.has(item.id)) throw new Error(`Cyclic fragment reference: ${item.id}`);
      visiting.add(item.id);
      for (const key of item.template.keys) {
        if (!key.startsWith('ref:')) continue;
        const fragment = this.fragments.get(key.slice(4));
        if (!fragment) throw new Error(`Unknown fragment: ${item.id} ${key}`);
        check(fragment);
      }
      visiting.delete(item.id);
      checked.add(item.id);
    };
    this.fragments.forEach(check);
    this.entries.forEach(check);
    this.entries.sort((a, b) => a.entry.order - b.entry.order || (a.id < b.id ? -1 : 1));
  }

  /** Reference identities are immutable across valid overrides. */
  affectedBy(fragment: string) {
    if (!this.fragments.has(fragment)) return [];
    const affected = new Set([fragment]);
    for (let size = 0; size !== affected.size;) {
      size = affected.size;
      for (const item of this.fragments.values()) {
        if (item.template.keys.some(k => k.startsWith('ref:') && affected.has(k.slice(4)))) affected.add(item.id);
      }
    }
    return this.entries.filter(({ template }) => template.keys.some(k => k.startsWith('ref:') && affected.has(k.slice(4))))
      .map(({ id, version, entry }) => ({ id, version, at: entry.at, event: entry.event }));
  }

  compose(context: PromptContext) {
    const parts: Part[] = [];
    const trace: Trace[] = [];
    let blocked = false;
    const accepted = new Set(context.accepted);
    const fragments = new Map<string, string | undefined>();
    const render = ({ id, version, entry, template }: Registered, tool?: string): string | undefined => {
      const overridden = context.overrides !== undefined && Object.hasOwn(context.overrides, id);
      const applied: Scope[] = [];
      const record = (reason: string) => {
        trace.push({ id, version, reason, source: overridden || applied.length ? 'override' : 'factory',
          ...(applied.length ? { scopes: applied } : {}) });
        return undefined;
      };
      if (overridden) {
        if (!entry.editable) return record('locked-override');
        const replacement = parse(context.overrides![id]);
        if (!replacement || !sameReferences(template, replacement)) return record('invalid-override');
        template = replacement;
      }
      if (context.layers) {
        let disabled = false;
        for (const scope of scopes) {
          if (!Object.hasOwn(context.layers, scope)) continue;
          const layer = context.layers[scope];
          if (!layer || !Object.hasOwn(layer, id)) continue;
          const change = layer[id];
          if (change?.action === 'inherit') continue;
          applied.push(scope);
          if (!entry.editable) return record('locked-override');
          if (!change || change.version !== version) return record('version-mismatch');
          if ((scope === 'project' || scope === 'session') && change.action !== 'append') return record('scope-restricted');
          if (change.action === 'disable') {
            if (!entry.optional || entry.tool) return record('disable-restricted');
            disabled = true;
            continue;
          }
          const candidate = parse(change.text ?? '');
          if (!candidate) return record('invalid-override');
          if (change.action === 'replace' && sameReferences(template, candidate)) {
            template = candidate;
            disabled = false;
          } else if (change.action === 'append' && !candidate.keys.length && !entry.tool) {
            const chunks = template.chunks.slice();
            chunks[chunks.length - 1] += '\n' + candidate.chunks[0];
            template = { keys: template.keys, chunks };
          } else return record('invalid-override');
        }
        if (disabled) return record('disabled');
      }
      if (entry.tool && !nonempty(tool)) return record(`missing-tool:${entry.tool}`);
      let text = template.chunks[0];
      for (const [i, key] of template.keys.entries()) {
        let value: string | undefined;
        if (key.startsWith('ref:')) {
          const target = key.slice(4);
          if (!fragments.has(target)) fragments.set(target, render(this.fragments.get(target)!));
          value = fragments.get(target);
        } else value = resolve(context, key, entry.vars!);
        if (value === undefined) return record(`missing:${key}`);
        text += value + template.chunks[i + 1];
      }
      record('included');
      return text;
    };

    for (const item of this.entries) {
      const { id, version, entry } = item;
      const reason = entry.at !== context.at ? 'position-mismatch'
        : entry.event !== context.event ? 'event-mismatch'
        : entry.audience !== 'both' && entry.audience !== context.audience ? 'audience-mismatch'
        : entry.mode && entry.mode !== context.mode ? 'mode-mismatch'
        : entry.role && !context.roles.includes(entry.role) ? 'role-mismatch'
        : accepted.has(id) ? 'accepted' : undefined;
      if (reason) {
        trace.push({ id, version, reason, source: context.overrides && Object.hasOwn(context.overrides, id) ? 'override' : 'factory' });
        continue;
      }
      const tool = entry.tool && own(context.tools, entry.tool);
      const text = render(item, tool);
      if (text === undefined) {
        if (!entry.optional) blocked = true;
        continue;
      }
      const part: Part = { id, version, text };
      if (tool) part.tool = tool;
      if (entry.parameter) part.parameter = entry.parameter;
      parts.push(part);
    }
    return { parts, trace, blocked };
  }
}
