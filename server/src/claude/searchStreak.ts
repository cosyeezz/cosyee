import { isWriteTool, SHELL_TOOL_RE } from '../evolve/monitor.js';

export type ToolKind = 'search' | 'reset' | 'neutral';

export const STREAK_ROUNDS = 3;
export const STREAK_CALLS = 8;

const SEARCH_TOOLS: ReadonlySet<string> = new Set([
  'Read',
  'Grep',
  'Glob',
  'LS',
  'NotebookRead',
  'WebFetch',
  'WebSearch',
]);

const RESET_TOOLS: ReadonlySet<string> = new Set([
  'mcp__cosyee__delegate',
  'mcp__cosyee__delegate_send',
  'mcp__cosyee__delegate_result',
]);

const READ_ONLY_CMDS: ReadonlySet<string> = new Set([
  // 通用只读
  'cat', 'head', 'tail', 'less', 'more', 'grep', 'egrep', 'fgrep', 'rg',
  'ls', 'dir', 'tree', 'wc', 'uniq', 'cut', 'tr', 'nl', 'file', 'stat',
  'du', 'df', 'pwd', 'echo', 'printf', 'which', 'where', 'type', 'realpath',
  'dirname', 'basename', 'diff', 'cmp', 'md5sum', 'sha1sum', 'sha256sum',
  'jq', 'xxd', 'od', 'hexdump', 'strings', 'column', 'cd', 'true', 'test',
  // PowerShell（小写）
  'get-content', 'gc', 'get-childitem', 'gci', 'select-string', 'sls',
  'get-item', 'gi', 'test-path', 'resolve-path', 'measure-object',
  'select-object', 'where-object', 'sort-object', 'format-table',
  'format-list', 'out-string', 'get-location', 'get-command',
  'split-path', 'join-path', 'get-filehash', 'write-output', 'write-host',
]);

const GIT_READ_ONLY_SUBS: ReadonlySet<string> = new Set([
  'status', 'log', 'diff', 'show', 'blame', 'grep', 'ls-files', 'ls-tree',
  'rev-parse', 'describe', 'shortlog', 'reflog', 'cat-file',
]);

const GIT_GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-C', '--git-dir', '--work-tree', '--namespace', '--super-prefix',
]);

const GIT_GLOBAL_BOOL_FLAGS: ReadonlySet<string> = new Set([
  '--no-pager', '-p', '--paginate', '--bare', '--no-replace-objects',
  '--literal-pathspecs', '--glob-pathspecs', '--noglob-pathspecs',
  '--icase-pathspecs', '--no-optional-locks',
]);

const FIND_FORBIDDEN_RE = /^-(?:delete|exec|execdir|ok|okdir|fls|fprint)/;
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SAFE_REDIR_RE = /^(?:2>&1|(?:\d|\*)?>(?:\/dev\/null|\$null|nul))$/i;
const SAFE_REDIR_PREFIX_RE = /^(?:\d|\*)?>$/;
const SAFE_REDIR_TARGET_RE = /^(?:\/dev\/null|\$null|nul)$/i;

/**
 * 引号感知地把命令按 && / || / | / ; / 换行 拆成段。
 * 遇到未闭合引号、引号外单个 &（非 2>&1）或引号外非白名单 > 时返回 null。
 */
function splitSegments(command: string): string[] | null {
  // 任意位置出现反引号、$(、<< 一律判否
  if (command.includes('`') || command.includes('$(') || command.includes('<<')) {
    return null;
  }

  const segments: string[] = [];
  let cur = '';
  let quote: "'" | '"' | null = null;
  const len = command.length;

  for (let i = 0; i < len; i++) {
    const ch = command[i]!;
    if (quote === "'") {
      cur += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      cur += ch;
      if (ch === '\\' && i + 1 < len) {
        cur += command[++i]!;
      } else if (ch === '"') {
        quote = null;
      }
      continue;
    }

    // 引号外
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }

    // 换行或分号
    if (ch === '\n' || ch === '\r' || ch === ';') {
      if (cur.trim()) segments.push(cur);
      cur = '';
      continue;
    }

    // || 或 |
    if (ch === '|') {
      if (command[i + 1] === '|') {
        if (!cur.trim()) return null;
        segments.push(cur);
        cur = '';
        i++;
        continue;
      }
      // |& 拒绝
      if (command[i + 1] === '&') return null;
      if (!cur.trim()) return null;
      segments.push(cur);
      cur = '';
      continue;
    }

    // && 或单个 &
    if (ch === '&') {
      if (command[i + 1] === '&') {
        if (!cur.trim()) return null;
        segments.push(cur);
        cur = '';
        i++;
        continue;
      }
      // 仅放行 2>&1 中的 &
      if (
        cur.endsWith('2>') &&
        command[i + 1] === '1' &&
        (i + 2 === len || /[\s;|&)\r\n]/.test(command[i + 2]!)) &&
        (cur.length === 2 || /[\s;|&(\r\n]/.test(cur[cur.length - 3]!))
      ) {
        cur += ch;
        continue;
      }
      return null;
    }

    // 引号外 >：仅放行 2>&1、[N|*]>/dev/null、[N|*]>$null、[N|*]>NUL
    if (ch === '>') {
      // >> 追加一律拒绝
      if (command[i + 1] === '>') return null;
      // 检查前缀：只能是空、单个数字或 *，且再往前是段首或空白
      const before = cur;
      let prefixLen = 0;
      if (before.length > 0) {
        const prev = before[before.length - 1]!;
        if ((prev >= '0' && prev <= '9') || prev === '*') {
          if (before.length === 1 || /\s/.test(before[before.length - 2]!)) {
            prefixLen = 1;
          } else {
            return null;
          }
        } else if (!/\s/.test(prev)) {
          return null;
        }
      }
      const rest = command.slice(i + 1);
      // 2>&1
      if (prefixLen === 1 && before[before.length - 1] === '2' && /^&1(?=$|[\s;|&)\r\n])/.test(rest)) {
        cur += ch;
        continue;
      }
      // [N|*]>/dev/null、[N|*]>$null、[N|*]>NUL（允许 > 后有可选空格）
      const m = /^\s*(?:\/dev\/null|\$null|nul)(?=$|[\s;|&)\r\n])/i.exec(rest);
      if (m) {
        cur += ch;
        continue;
      }
      return null;
    }

    cur += ch;
  }

  if (quote !== null) return null;
  if (cur.trim()) segments.push(cur);
  return segments.length > 0 ? segments : null;
}

/** 引号感知地把单段拆为 token（去掉包裹引号） */
function tokenizeSegment(seg: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let hasToken = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < seg.length) {
        cur += seg[++i]!;
      } else if (ch === '"') {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(cur);
        cur = '';
        hasToken = false;
      }
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push(cur);
  return tokens;
}

function normalizeCmdName(raw: string): string {
  const base = raw.replace(/^.*[\\/]/, '');
  return base.replace(/\.exe$/i, '').toLowerCase();
}

function isReadOnlyFind(args: string[]): boolean {
  for (const arg of args) {
    if (FIND_FORBIDDEN_RE.test(arg)) return false;
  }
  return true;
}

function isReadOnlySort(args: string[]): boolean {
  for (const arg of args) {
    if (arg === '--') break;
    if (arg === '--output' || arg.startsWith('--output=')) return false;
    if (arg.startsWith('-') && !arg.startsWith('--') && arg.includes('o')) return false;
  }
  return true;
}

function isReadOnlySed(args: string[]): boolean {
  for (const arg of args) {
    if (arg === '--') break;
    if (arg === '--in-place' || arg.startsWith('--in-place=')) return false;
    if (arg.startsWith('-') && !arg.startsWith('--') && /^-[a-zA-Z]*i/.test(arg)) return false;
  }
  return true;
}

function isReadOnlyGit(args: string[]): boolean {
  let idx = 0;
  while (idx < args.length) {
    const a = args[idx]!;
    if (!a.startsWith('-')) break;
    if (GIT_GLOBAL_BOOL_FLAGS.has(a)) {
      idx++;
      continue;
    }
    if (GIT_GLOBAL_VALUE_FLAGS.has(a)) {
      idx += 2;
      continue;
    }
    if (/^--(?:git-dir|work-tree|namespace|super-prefix)=/.test(a)) {
      idx++;
      continue;
    }
    // 其他全局选项（如 -c）保守拒绝
    return false;
  }

  const sub = args[idx];
  if (!sub) return false;
  const rest = args.slice(idx + 1);

  if (GIT_READ_ONLY_SUBS.has(sub)) {
    if (sub === 'reflog' && rest.some((a) => a === 'expire' || a === 'delete')) return false;
    return true;
  }

  if (sub === 'branch') {
    const forbidden = new Set([
      '-d', '-D', '--delete', '-m', '-M', '--move', '-c', '-C', '--copy',
      '-f', '--force', '-u', '--set-upstream-to', '--unset-upstream', '--edit-description',
    ]);
    if (rest.some((a) => forbidden.has(a) || a.startsWith('--set-upstream-to='))) return false;
    return rest.some((a) =>
      a === '--list' || a === '-v' || a === '-vv' || a === '-a' || a === '-r' ||
      a === '--all' || a === '--remotes' || a === '--verbose' || a === '--show-current',
    );
  }

  if (sub === 'remote') {
    const forbidden = new Set(['add', 'remove', 'rm', 'rename', 'set-url', 'set-head', 'set-branches', 'prune', 'update']);
    if (rest.some((a) => forbidden.has(a))) return false;
    return rest.length === 0 || rest.some((a) => a === '-v' || a === '--verbose' || a === 'show' || a === 'get-url');
  }

  if (sub === 'config') {
    const forbidden = new Set(['--unset', '--unset-all', '--add', '--replace-all', '--remove-section', '--rename-section', '--edit', '-e']);
    if (rest.some((a) => forbidden.has(a))) return false;
    return rest.some((a) => a === '--list' || a === '-l' || a.startsWith('--get'));
  }

  if (sub === 'stash') {
    const action = rest.find((a) => !a.startsWith('-'));
    return action === 'list';
  }

  return false;
}

function isReadOnlySegment(seg: string): boolean {
  const rawTokens = tokenizeSegment(seg);
  // 过滤已放行的重定向 token（2>&1、[N|*]>/dev/null 等）
  const tokens: string[] = [];
  for (let i = 0; i < rawTokens.length; i++) {
    const t = rawTokens[i]!;
    if (SAFE_REDIR_RE.test(t)) continue;
    if (SAFE_REDIR_PREFIX_RE.test(t) && i + 1 < rawTokens.length && SAFE_REDIR_TARGET_RE.test(rawTokens[i + 1]!)) {
      i++;
      continue;
    }
    tokens.push(t);
  }

  // 去掉前导 VAR=x
  let start = 0;
  while (start < tokens.length && ENV_ASSIGN_RE.test(tokens[start]!)) {
    start++;
  }
  if (start >= tokens.length) return false;

  const cmd = normalizeCmdName(tokens[start]!);
  const args = tokens.slice(start + 1);

  if (READ_ONLY_CMDS.has(cmd)) return true;
  if (cmd === 'find') return isReadOnlyFind(args);
  if (cmd === 'sort') return isReadOnlySort(args);
  if (cmd === 'sed') return isReadOnlySed(args);
  if (cmd === 'git') return isReadOnlyGit(args);
  return false;
}

export function isReadOnlyShell(command: string): boolean {
  if (!command || !command.trim()) return false;
  const segments = splitSegments(command);
  if (!segments) return false;
  return segments.every(isReadOnlySegment);
}

export function classifyTool(name: string, input: unknown): ToolKind {
  if (isWriteTool(name) || RESET_TOOLS.has(name)) return 'reset';
  if (SEARCH_TOOLS.has(name)) return 'search';
  if (SHELL_TOOL_RE.test(name)) {
    const cmd =
      typeof input === 'object' && input !== null && typeof (input as { command?: unknown }).command === 'string'
        ? (input as { command: string }).command
        : '';
    return isReadOnlyShell(cmd) ? 'search' : 'neutral';
  }
  return 'neutral';
}

export class SearchStreak {
  private rounds = 0;
  private calls = 0;

  /** 记一批；满额返回 {rounds, calls} 并清零，否则 null */
  record(calls: ReadonlyArray<{ name: string; input: unknown }>): { rounds: number; calls: number } | null {
    if (calls.length === 0) return null;
    let searchCount = 0;
    for (const c of calls) {
      const kind = classifyTool(c.name, c.input);
      if (kind === 'reset') {
        this.reset();
        return null;
      }
      if (kind === 'search') searchCount++;
    }
    if (searchCount === 0) return null;
    this.rounds += 1;
    this.calls += searchCount;
    if (this.rounds >= STREAK_ROUNDS || this.calls >= STREAK_CALLS) {
      const hit = { rounds: this.rounds, calls: this.calls };
      this.reset();
      return hit;
    }
    return null;
  }

  reset(): void {
    this.rounds = 0;
    this.calls = 0;
  }
}
