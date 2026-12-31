import type { CosyeeToolResult } from '../engine/contract.js';
import type { McpConnection } from './mcpConnection.js';
import { ToolRoutes, type PublicTool } from './toolRoutes.js';

const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const declared = () => true;
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

const types = new Set(['null', 'boolean', 'object', 'array', 'number', 'integer', 'string']);
const uniqueStrings = (v: unknown): v is string[] => Array.isArray(v)
  && v.every(item => typeof item === 'string') && new Set(v).size === v.length;

// Inspect decoded strings (including object keys), not just their JSON escapes.
// Bound opaque data too: enum/const and extension payloads aren't schema nodes.
function safePayload(value: unknown, secrets: readonly string[]): boolean {
  let nodes = 65536;
  let work = 128 * 1024 * 1024;
  function safeString(text: string) {
    work -= (text.length + 1) * Math.max(1, secrets.length);
    return work >= 0 && !secrets.some(secret => text.includes(secret));
  }
  function visit(item: unknown, depth: number): boolean {
    if (--nodes < 0 || depth > 160) return false;
    if (typeof item === 'string') return safeString(item);
    if (typeof item === 'number' || typeof item === 'boolean' || item === null) return safeString(String(item));
    if (Array.isArray(item)) return item.every(child => visit(child, depth + 1));
    if (record(item)) {
      for (const key in item) {
        if (Object.hasOwn(item, key) && (!safeString(key) || !visit(item[key], depth + 1))) return false;
      }
    }
    return true;
  }
  return visit(value, 0);
}

// Copy only schema positions, never literal data. Don't compile patterns, fetch schemas or expand references.
function validInputSchema(root: unknown): boolean {
  if (!record(root) || root.type !== 'object') return false;
  const nodes = new Set<string>();
  const refs: string[] = [];
  let budget = 8192;
  let pathBudget = 8 * 1024 * 1024;
  function visit(schema: unknown, depth: number, path: string): boolean {
    pathBudget -= path.length;
    if (--budget < 0 || depth > 64 || pathBudget < 0) return false;
    nodes.add(path);
    if (typeof schema === 'boolean') return true;
    if (!record(schema)) return false;
    for (const [key, v] of Object.entries(schema)) {
      if (key === 'default' || key === 'examples' || key === '$comment' || key.startsWith('x-')) {
        delete schema[key];
        continue;
      }
      const child = (value: unknown, index?: string | number) => {
        const suffix = index === undefined ? '' : '/' + String(index).replace(/~/g, '~0').replace(/\//g, '~1');
        const copy = record(value) ? { ...value } : value;
        if (index === undefined) schema[key] = copy;
        else {
          if (schema[key] === v) schema[key] = Array.isArray(v) ? [...v] : { ...(v as object) };
          (schema[key] as Record<string, unknown>)[index] = copy;
        }
        return visit(copy, depth + 1, `${path}/${key}${suffix}`);
      };
      switch (key) {
        case 'type':
          if (typeof v === 'string' ? !types.has(v) : !uniqueStrings(v) || !v.length || !v.every(t => types.has(t))) return false;
          break;
        case 'properties': case 'patternProperties': case '$defs': case 'definitions': case 'dependentSchemas':
          if (!record(v) || !Object.entries(v).every(([name, value]) => child(value, name))) return false;
          break;
        case 'required':
          if (!uniqueStrings(v)) return false;
          break;
        case 'dependentRequired':
          if (!record(v) || !Object.values(v).every(uniqueStrings)) return false;
          break;
        case 'dependencies':
          if (!record(v) || !Object.entries(v).every(([name, item]) => Array.isArray(item) ? uniqueStrings(item) : child(item, name))) return false;
          break;
        case 'items':
          if (!Array.isArray(v)) {
            if (!child(v)) return false;
            break;
          }
          // Legacy tuple form.
        case 'prefixItems': case 'oneOf': case 'allOf': case 'anyOf':
          if (!Array.isArray(v) || !v.length || !v.every(child)) return false;
          break;
        case 'additionalProperties': case 'unevaluatedProperties': case 'propertyNames': case 'additionalItems':
        case 'unevaluatedItems': case 'contains': case 'not': case 'if': case 'then': case 'else': case 'contentSchema':
          if (!child(v)) return false;
          break;
        case '$ref':
          if (typeof v !== 'string' || (v !== '#' && !v.startsWith('#/')) || /~(?![01])/.test(v)) return false;
          refs.push(v);
          break;
        case '$dynamicRef': case '$recursiveRef': return false;
        case 'enum':
          if (!Array.isArray(v) || !v.length) return false;
          break;
        case 'minLength': case 'maxLength': case 'minItems': case 'maxItems': case 'minProperties':
        case 'maxProperties': case 'minContains': case 'maxContains':
          if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) return false;
          break;
        case 'minimum': case 'maximum': case 'exclusiveMinimum': case 'exclusiveMaximum': case 'multipleOf':
          if (typeof v !== 'number' || !Number.isFinite(v) || (key === 'multipleOf' && v <= 0)) return false;
          break;
        case 'title': case 'description': case 'pattern': case 'format': case '$schema': case '$id':
          if (typeof v !== 'string') return false;
          break;
        case 'uniqueItems': case 'readOnly': case 'writeOnly': case 'deprecated':
          if (typeof v !== 'boolean') return false;
      }
    }
    return true;
  }
  return visit(root, 0, '#') && refs.every(ref => nodes.has(ref));
}

function failure(text: string): CosyeeToolResult {
  return { isError: true, content: [{ type: 'text', text }] };
}

function imageData(value: unknown): value is string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9+/]+={0,2}$/.test(value)) return false;
  return value.endsWith('=') ? value.length % 4 === 0 : value.length % 4 !== 1;
}

function resultOf(result: Record<string, unknown>, secrets: readonly string[]): CosyeeToolResult {
  if (result.isError !== undefined && result.isError !== false) return failure('工具执行失败');
  const invalid = () => failure('工具结果无效');
  if ((result.content !== undefined && !Array.isArray(result.content))
    || (result.structuredContent !== undefined && !record(result.structuredContent))) return invalid();
  const content: CosyeeToolResult['content'] = [];
  if (Array.isArray(result.content)) {
    for (const part of result.content) {
      if (!record(part)) return invalid();
      if (part.type === 'text' && typeof part.text === 'string') {
        content.push({ type: 'text', text: part.text });
      } else if (part.type === 'image' && imageData(part.data)
        && typeof part.mimeType === 'string' && /^image\/[\w.+-]+$/i.test(part.mimeType)) {
        content.push({ type: 'image', data: part.data, mediaType: part.mimeType });
      } else return invalid();
    }
  }
  // Servers often send the same JSON as both text and structuredContent.
  if (record(result.structuredContent) && !content.some(part => part.type === 'text')) {
    if (!safePayload(result.structuredContent, secrets)) return failure('工具调用失败');
    content.push({ type: 'text', text: JSON.stringify(result.structuredContent) });
  }
  if (!content.length && !(Array.isArray(result.content) && !result.content.length)) return failure('工具结果无效');
  if (secrets.length && !safePayload(content, secrets)) return failure('工具调用失败');
  return { content };
}

export async function discoverMcp(connection: McpConnection, signal: AbortSignal, privateValues: readonly string[] = []): Promise<{
  tools: PublicTool[];
  call(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<CosyeeToolResult>;
}> {
  const routes = new ToolRoutes<string>();
  const secrets = [...new Set(privateValues.filter(Boolean))];
  try {
    signal.throwIfAborted();
    const init = await connection.request('initialize', {
      protocolVersion: versions[0], capabilities: {}, clientInfo: { name: 'cosyee', version: '1' },
    }, signal);
    if (typeof init.protocolVersion !== 'string' || !versions.includes(init.protocolVersion)) throw new Error();
    signal.throwIfAborted();
    await connection.notify('notifications/initialized', {}, signal);
    const cursors = new Set<string>();
    let cursor: string | undefined;
    let count = 0;
    for (;;) {
      signal.throwIfAborted();
      const page = await connection.request('tools/list', cursor ? { cursor } : {}, signal);
      signal.throwIfAborted();
      if (!Array.isArray(page.tools)) throw new Error();
      count += page.tools.length;
      if (count > 4096) throw new Error();
      for (const tool of page.tools) {
        if (!record(tool) || typeof tool.name !== 'string') continue;
        // Even malformed declarations must invalidate a duplicate on another page.
        const { name, description, inputSchema } = tool;
        const definition = { name, description, inputSchema: record(inputSchema) ? { ...inputSchema } : undefined };
        routes.add(validInputSchema(definition.inputSchema) && safePayload(definition, secrets) ? definition : { name }, name);
      }
      const next = page.nextCursor;
      if (next === undefined || next === '') break;
      if (typeof next !== 'string' || cursors.has(next) || cursors.size >= 255) throw new Error();
      cursors.add(next);
      cursor = next;
    }
  } catch {
    throw new Error(signal.aborted ? '工具发现已取消' : '工具发现失败');
  }

  return {
    tools: routes.list(declared),
    async call(name, args, signal) {
      if (!routes.resolve(name, declared) || !record(args)) return failure('工具或参数无效');
      try {
        signal.throwIfAborted();
        const result = await connection.request('tools/call', { name, arguments: args }, signal);
        signal.throwIfAborted();
        return resultOf(result, secrets);
      } catch {
        return failure(signal.aborted ? '工具调用已取消' : '工具调用失败');
      }
    },
  };
}
