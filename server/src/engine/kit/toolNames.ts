import { canonicalCosyeeToolName, normalizeAgyFile } from '@cosyee/shared';
import type { Json } from '../../transcript.js';

export type EngineSource = 'agy' | 'pi' | 'codex';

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

const agyNames = new Map(Object.entries({
  view_file: 'Read', read_file: 'Read', replace_file_content: 'Edit', edit_file: 'Edit',
  write_file: 'Write', write_to_file: 'Write', multi_replace_file_content: 'MultiEdit',
  run_command: 'Bash', list_dir: 'LS', search_web: 'WebSearch',
  ask_question: 'AskUserQuestion', exit_plan_mode: 'ExitPlanMode', enter_plan_mode: 'EnterPlanMode',
}));
const native = new Set(['Skill', 'AskUserQuestion', 'ExitPlanMode', 'EnterPlanMode']);

export function bareToolName(name: string) {
  return name.replace(/^(?:mcp__cosyee__|mcp_cosyee_|cosyee__|cosyee[.:/])+/, '');
}

/** 计算引擎真实原生工具名（供 rawTool 字段与独立调用计数使用）；Cosyee 桥工具归一化为标准名 */
export function nativeToolName(source: EngineSource, name: string, bridge = false): string {
  const bare = bareToolName(name);
  if (bridge || bare !== name || native.has(name)) {
    return canonicalCosyeeToolName(name);
  }
  if (source === 'codex') {
    switch (name) {
      case 'commandExecution': return 'exec_command';
      case 'fileChange': return 'apply_patch';
      case 'webSearch': return 'web_search';
      case 'imageView': return 'view_image';
      default: return canonicalCosyeeToolName(name);
    }
  }
  return canonicalCosyeeToolName(name);
}

export function ccTool(source: EngineSource, name: string, input: Obj, bridge = false) {
  const bare = bareToolName(name);
  if (bridge || bare !== name || native.has(name)) {
    return { name: native.has(bare) ? bare : 'mcp__cosyee__' + bare, input };
  }
  if (source === 'codex') {
    switch (name) {
      case 'commandExecution': {
        const { shell, ...rest } = input;
        const toolName = typeof shell === 'string' && shell ? shell : 'Bash';
        return { name: toolName, input: rest };
      }
      case 'fileChange': return { name: 'content' in input ? 'Write' : 'Edit', input };
      case 'webSearch': return { name: 'url' in input ? 'WebFetch' : 'WebSearch', input };
      case 'imageView': return { name: 'view_image', input: { file_path: input.path } };
      default: return { name, input };
    }
  }
  if (source === 'pi') {
    const shape = piToolShape(name, input);
    return { name: shape.name, input: shape.rawInput };
  }
  const mapped = agyNames.get(name);
  input = normalizeAgyFile(mapped ?? name, input);
  if (!mapped) return { name, input };
  const keys = new Map(Object.entries({
    AbsolutePath: 'file_path', TargetFile: 'file_path', FilePath: 'file_path',
    path: mapped === 'LS' ? 'path' : 'file_path', DirectoryPath: 'path',
    TargetContent: 'old_string', ReplacementContent: 'new_string', OldString: 'old_string',
    NewString: 'new_string', oldText: 'old_string', newText: 'new_string',
    CodeContent: 'content', Content: 'content', CommandLine: 'command', Cwd: 'cwd',
    Query: 'query', Questions: 'questions', StartLine: 'offset',
  }));
  const args = Object.fromEntries(Object.entries(input).map(([k, v]) => [keys.get(k) ?? k, v]));
  if (typeof input.EndLine === 'number') {
    args.limit = input.EndLine - Number(input.StartLine ?? 1) + 1;
    delete args.EndLine;
  }
  return { name: mapped, input: args };
}
