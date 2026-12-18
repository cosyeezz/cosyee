import type { Json } from '../acp/rpc.js';
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** Pi 工具调用 → 前端认识的工具名 / ACP kind / 入参 */
export function piToolShape(toolName: string, args: unknown): { name: string; kind: string; title: string; rawInput: Json; locations?: { path: string }[] } {
  const a = isObj(args) ? args : {};
  const p = str(a.path);
  const loc = p ? { locations: [{ path: p }] } : {};
  switch (toolName) {
    case 'read':
      return { name: 'Read', kind: 'read', title: p || 'read', rawInput: { file_path: p, ...(a.offset != null ? { offset: a.offset } : {}), ...(a.limit != null ? { limit: a.limit } : {}) } as Json, ...loc };
    case 'write':
      return { name: 'Write', kind: 'edit', title: p || 'write', rawInput: { file_path: p, content: str(a.content) }, ...loc };
    case 'edit': {
      const edits = Array.isArray(a.edits) ? a.edits.filter(isObj) : [];
      if (edits.length <= 1) {
        const e = edits[0] ?? a;
        return { name: 'Edit', kind: 'edit', title: p || 'edit', rawInput: { file_path: p, old_string: str(e.oldText), new_string: str(e.newText) }, ...loc };
      }
      return {
        name: 'MultiEdit',
        kind: 'edit',
        title: p || 'edit',
        rawInput: { file_path: p, edits: edits.map((e) => ({ old_string: str(e.oldText), new_string: str(e.newText) })) } as Json,
        ...loc,
      };
    }
    case 'bash':
    case 'powershell': {
      const command = str(a.command);
      return { name: toolName === 'bash' ? 'Bash' : 'PowerShell', kind: 'execute', title: command || toolName, rawInput: { command, ...(a.timeout != null ? { timeout: a.timeout } : {}) } as Json };
    }
    case 'grep':
      return {
        name: 'Grep',
        kind: 'search',
        title: str(a.pattern) || 'grep',
        rawInput: { pattern: str(a.pattern), ...(p ? { path: p } : {}), ...(a.glob ? { glob: a.glob } : {}), ...(a.ignoreCase ? { '-i': true } : {}) } as Json,
        ...loc,
      };
    case 'find':
      return { name: 'Glob', kind: 'search', title: str(a.pattern) || 'find', rawInput: { pattern: str(a.pattern), ...(p ? { path: p } : {}) }, ...loc };
    case 'ls':
      return { name: 'LS', kind: 'read', title: p || '.', rawInput: { path: p || '.' }, ...loc };
    default:
      return { name: toolName || 'tool', kind: 'other', title: toolName || 'tool', rawInput: a as Json };
  }
}

export const native: Record<string, string> = {
  read: 'read', grep: 'read', find: 'read', ls: 'read', bash: 'shell', powershell: 'shell', edit: 'edit', write: 'edit',
  tool_search: 'other',
};
