// 复用旧 CodexTurnTranslator 的协议转换，去掉宿主 CLI 定位依赖。
import type { Json } from './common/rpc.js';

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);
type Change = { path: string; kind: 'add' | 'delete' | 'update'; movePath: string | null; diff: string };

/** 统一 diff → 旧 / 新文本（忽略头部与 @@ 行；上下文行两边都留） */
export function diffToOldNew(diff: string): { oldText: string; newText: string } {
  const o: string[] = [];
  const n: string[] = [];
  for (const line of diff.split('\n')) {
    if (line.startsWith('@@') || line.startsWith('---') || line.startsWith('+++') || line.startsWith('\\ No newline')) continue;
    if (line.startsWith('+')) n.push(line.slice(1));
    else if (line.startsWith('-')) o.push(line.slice(1));
    else if (line.startsWith(' ')) {
      o.push(line.slice(1));
      n.push(line.slice(1));
    }
  }
  return { oldText: o.join('\n'), newText: n.join('\n') };
}

/** 新增文件的 diff 字段：多数情况就是全文；若是 "+行" 形式则去掉前缀 */
function addedContent(diff: string): string {
  const lines = diff.split('\n').filter((l) => l.length > 0 && !l.startsWith('+++') && !l.startsWith('@@'));
  if (lines.length > 0 && lines.every((l) => l.startsWith('+'))) return diff.split('\n').filter((l) => !l.startsWith('+++') && !l.startsWith('@@')).map((l) => (l.startsWith('+') ? l.slice(1) : l)).join('\n');
  return diff;
}

export function parseChanges(v: unknown): Change[] {
  const out: Change[] = [];
  for (const c of Array.isArray(v) ? v : []) {
    if (!isObj(c) || typeof c.path !== 'string' || !c.path) continue;
    const k = isObj(c.kind) ? c.kind : {};
    const kind = k.type === 'add' ? 'add' : k.type === 'delete' ? 'delete' : 'update';
    out.push({ path: c.path, kind, movePath: typeof k.move_path === 'string' ? k.move_path : null, diff: typeof c.diff === 'string' ? c.diff : '' });
  }
  return out;
}

const SHELL_EXE = /^(?:pwsh|powershell|bash|sh|zsh|cmd)(?:\.exe)?$/i;

/**
 * Codex 的 commandExecution.command 是整条 shell 调用（如 `"C:\\…\\pwsh.exe" -Command "…"`、`/bin/bash -lc '…'`），
 * 引号内按 shlex 规则转义。界面只显示真正执行的命令：去掉外层 shell 与它的参数，还原转义；认不出时原样返回。
 */
export function unwrapShellCommand(command: string): { name: string; command: string } {
  const m = /^\s*(?:"([^"]+)"|(\S+))\s+((?:(?:-{1,2}|\/)[A-Za-z][\w-]*\s+)*?)(?:-Command|-c|-lc|\/c)\s+([\s\S]+?)\s*$/i.exec(command);
  if (!m) return { name: 'Bash', command };
  const exe = (m[1] ?? m[2] ?? '').split(/[\\/]/).pop() ?? '';
  if (!SHELL_EXE.test(exe)) return { name: 'Bash', command };
  const name = /^(pwsh|powershell)/i.test(exe) ? 'PowerShell' : /^cmd/i.test(exe) ? 'Cmd' : 'Bash';
  let body = m[4]!;
  if (body.length >= 2 && body.startsWith("'") && body.endsWith("'")) body = body.slice(1, -1).replace(/'\\''/g, "'");
  else if (body.length >= 2 && body.startsWith('"') && body.endsWith('"')) body = body.slice(1, -1).replace(/\\(["\\$`])/g, '$1');
  return { name, command: body };
}

export function fileToolShape(changes: Change[]): { name: string; kind: string; input: Json } {
  if (changes.length === 1) {
    const c = changes[0]!;
    if (c.kind === 'add') return { name: 'Write', kind: 'edit', input: { file_path: c.path, content: addedContent(c.diff) } };
    if (c.kind === 'delete') return { name: 'Delete', kind: 'delete', input: { file_path: c.path } };
    const { oldText, newText } = diffToOldNew(c.diff);
    return { name: 'Edit', kind: 'edit', input: { file_path: c.path, old_string: oldText, new_string: newText, ...(c.movePath ? { move_path: c.movePath } : {}) } };
  }
  const allDelete = changes.length > 0 && changes.every((c) => c.kind === 'delete');
  return {
    name: 'apply_patch',
    kind: allDelete ? 'delete' : 'edit',
    input: { changes: changes.map((c) => ({ path: c.path, kind: c.kind, ...(c.movePath ? { move_path: c.movePath } : {}), diff: c.diff })) },
  };
}

export function mcpOutput(item: Json): string {
  if (isObj(item.error)) return String(item.error.message ?? '工具调用失败');
  const r = item.result;
  if (!isObj(r)) return '';
  const parts: string[] = [];
  for (const c of Array.isArray(r.content) ? r.content : []) {
    if (isObj(c) && typeof c.text === 'string') parts.push(c.text);
    else if (isObj(c) && c.type === 'image') parts.push('[图片]');
    else if (c !== undefined) parts.push(JSON.stringify(c));
  }
  if (parts.length) return parts.join('\n');
  return r.structuredContent !== undefined && r.structuredContent !== null ? JSON.stringify(r.structuredContent, null, 2) : '';
}
