// 将外部智能体（目前为 agy acp）的工具名与入参归一化为 Claude 等价形状，
// 让下游展示（图标、摘要、可点击文件路径、Bash 高亮等）统一走 Claude 工具路径。
import { isObj, str, type Obj } from './util';

function fileArgs(o: Obj): Obj {
  return {
    ...o,
    Path: o.file_path ?? o.path ?? o.AbsolutePath ?? o.TargetFile ?? o.FilePath ?? o.Path,
    Target: o.TargetContent ?? o.OldString ?? o.oldText ?? o.Target,
    Replacement: o.ReplacementContent ?? o.NewString ?? o.newText ?? o.Replacement,
    Content: o.CodeContent ?? o.Content,
  };
}

function mapRead(o: Obj): Obj {
  const out: Obj = {};
  if (typeof o.Path === 'string') out.file_path = o.Path;
  if (typeof o.StartLine === 'number') {
    out.offset = o.StartLine;
    if (typeof o.EndLine === 'number') out.limit = o.EndLine - o.StartLine + 1;
  }
  return out;
}

function mapEdit(o: Obj): Obj {
  const out: Obj = {};
  if (typeof o.Path === 'string') out.file_path = o.Path;
  if (typeof o.Target === 'string') out.old_string = o.Target;
  if (typeof o.Replacement === 'string') out.new_string = o.Replacement;
  return out;
}

function mapWrite(o: Obj): Obj {
  const out: Obj = {};
  if (typeof o.Path === 'string') out.file_path = o.Path;
  if (typeof o.Content === 'string') out.content = o.Content;
  return out;
}

function mapBash(o: Obj): Obj {
  const out: Obj = {};
  if (typeof o.Cwd === 'string') out.cwd = o.Cwd;
  if (typeof o.CommandLine === 'string') out.command = o.CommandLine;
  if (typeof o.toolSummary === 'string') out.description = o.toolSummary;
  return out;
}

function mapTodoStatus(status: unknown): 'in_progress' | 'completed' | 'pending' {
  if (status === 'in_progress') return 'in_progress';
  if (status === 'done' || status === 'completed') return 'completed';
  return 'pending';
}

function mapTodoWrite(o: Obj): Obj {
  const out: Obj = {};
  if (Array.isArray(o.steps)) {
    out.todos = o.steps.filter(isObj).map((s) => ({
      content: str(s.title),
      status: mapTodoStatus(s.status),
    }));
  }
  return out;
}

/** Foreign (agy acp) tool → Claude-equivalent tool name + input; returns null if not a known foreign tool. */
export function normalizeForeignTool(name: string, input: unknown): { name: string; input: unknown } | null {
  switch (name) {
    case 'list_dir':
      return { name: 'LS', input: isObj(input) ? { path: input.DirectoryPath ?? input.AbsolutePath ?? input.Path ?? input.path } : input };
    case 'search_web':
      return { name: 'WebSearch', input: isObj(input) ? { query: input.Query ?? input.query } : input };
    case 'ask_question':
      return { name: 'AskUserQuestion', input: isObj(input) ? { questions: input.Questions ?? input.questions } : input };
    case 'grep_search':
    case 'find_by_name':
      return {
        name: name === 'grep_search' ? 'Grep' : 'Glob',
        input: isObj(input) ? {
          pattern: input.Query ?? input.Pattern ?? input.pattern,
          path: input.SearchPath ?? input.SearchDirectory ?? input.DirectoryPath ?? input.Path ?? input.path,
        } : input,
      };
    case 'view_file':
    case 'read_file':
    case 'read':
      return { name: 'Read', input: isObj(input) ? mapRead(fileArgs(input)) : input };
    case 'replace_file_content':
    case 'edit_file':
      return { name: 'Edit', input: isObj(input) ? mapEdit(fileArgs(input)) : input };
    case 'write_file':
      return { name: 'Write', input: isObj(input) ? mapWrite(fileArgs(input)) : input };
    case 'edit':
      if (isObj(input)) input = fileArgs(input);
      if (isObj(input) && input.Content !== undefined && input.Target === undefined) {
        return { name: 'Write', input: mapWrite(input) };
      }
      return { name: 'Edit', input: isObj(input) ? mapEdit(input) : input };
    case 'run_command':
    case 'execute':
      return { name: 'Bash', input: isObj(input) ? mapBash(input) : input };
    case 'update_steps':
      return { name: 'TodoWrite', input: isObj(input) ? mapTodoWrite(input) : input };
    default:
      return null;
  }
}
