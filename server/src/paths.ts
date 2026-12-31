// 路径相关：cwd 编码、~/.claude（含多账号的配置目录）与 ~/.cosyee 目录、路径规范化。
import { isSafeId } from './engine/shared/pathIds.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * 基础配置目录（默认账号）：CLAUDE_CONFIG_DIR 或 ~/.claude。
 * 共享内容（projects 会话记录、skills、settings.json 等）的「本体」都在这里，其它账号目录用链接指过来。
 */
export function baseClaudeHome(): string {
  return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
}

/** 当前账号的配置目录；null = 默认账号（用基础目录） */
let activeDir: string | null | undefined = null;

/** 切换账号时由 accounts 模块设置；传 null 回到默认账号 */
export function setActiveConfigDir(dir: string | null | undefined): void {
  activeDir = dir;
}

/** 非默认账号的配置目录；默认账号返回 null（此时子进程不设置 CLAUDE_CONFIG_DIR，沿用外部环境） */
export function activeConfigDir(): string | null {
  if (activeDir === undefined) throw new Error('虚拟机账号没有宿主配置目录');
  return activeDir;
}

/** 当前账号的 Claude 配置目录。只读使用。 */
export function claudeHome(): string {
  return activeConfigDir() ?? baseClaudeHome();
}

/** 会话记录目录：所有账号共用基础目录下的 projects（账号目录里的 projects 是指向它的链接） */
export function projectsDir(): string {
  return path.join(baseClaudeHome(), 'projects');
}

/**
 * 某个配置目录对应的全局状态文件（.claude.json）。
 * dir 为 null 表示默认账号：设置了 CLAUDE_CONFIG_DIR 时在它里面，否则在用户目录根下（~/.claude.json）。
 */
export function claudeJsonPath(dir: string | null): string {
  if (dir) return path.join(dir, '.claude.json');
  const env = process.env.CLAUDE_CONFIG_DIR;
  return env ? path.join(env, '.claude.json') : path.join(os.homedir(), '.claude.json');
}

/** 额外账号的配置目录放在这里（每个账号一个子目录）。可用 COSYEE_ACCOUNTS_DIR 覆盖（测试用）。 */
export function accountsRoot(): string {
  return process.env.COSYEE_ACCOUNTS_DIR || path.join(os.homedir(), '.claude-accounts');
}

/** 子代理配置空间根目录（与 accountsRoot 并列，不会被主会话扫描）。可用 COSYEE_SUBAGENT_ACCOUNTS_DIR 覆盖（测试用）。 */
export function subagentAccountsRoot(): string {
  return process.env.COSYEE_SUBAGENT_ACCOUNTS_DIR || path.join(os.homedir(), '.claude-subagents');
}

/** 某个账号（含默认账号 'default'）的子代理配置目录；accountId 非法或试图路径穿越时抛错 */
export function subagentAccountDir(accountId: string): string {
  if (!isSafeId(accountId)) throw new Error(`非法的子代理账号 id: ${String(accountId)}`);
  const root = path.resolve(subagentAccountsRoot());
  const abs = path.resolve(root, accountId);
  const rel = path.relative(root, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.includes(path.sep) || rel.includes('/')) {
    throw new Error(`非法的子代理账号 id: ${accountId}`);
  }
  return abs;
}

/** Cosyee 自己的数据目录（state.json）。可用 COSYEE_HOME 覆盖（测试用）。 */
export function cosyeeHome(): string {
  return process.env.COSYEE_HOME || path.join(os.homedir(), '.cosyee');
}

/** 内置 skills、bin、packs 共用一个根。旧目录整棵优先，不迁移、不合并，也不跟随链接挂载其他目录。 */
export function builtinResourceRoot(home = cosyeeHome()): string {
  const legacy = path.join(home, 'claude-plugin');
  if (fs.lstatSync(legacy, { throwIfNoEntry: false })?.isDirectory()) return legacy;

  const root = path.join(home, 'builtin');
  const entry = fs.lstatSync(root, { throwIfNoEntry: false });
  if (entry && !entry.isDirectory()) throw new Error(`内置资源根不是独立目录: ${root}`);
  return root;
}

/** 跨机协同工作空间的默认目录（未在设置里指定时用） */
export function defaultCollabWorkspace(): string {
  return path.join(cosyeeHome(), 'collab-workspace');
}

/** Antigravity（agy）额外账号的数据目录（每个账号一个子目录）。可用 COSYEE_AGY_ACCOUNTS_DIR 覆盖（测试用）。 */
export function agyAccountsRoot(): string {
  return process.env.COSYEE_AGY_ACCOUNTS_DIR || path.join(cosyeeHome(), 'agy-accounts');
}

/** Codex 额外账号的 CODEX_HOME 根目录（每个账号一个子目录）。可用 COSYEE_CODEX_ACCOUNTS_DIR 覆盖（测试用）。 */
export function codexAccountsRoot(): string {
  return process.env.COSYEE_CODEX_ACCOUNTS_DIR || path.join(cosyeeHome(), 'codex-accounts');
}

/** Codex 默认账号的 CODEX_HOME：委派专用的独立目录，不复用本机 codex 自己的数据目录 */
export function codexDefaultAccountHome(root: string = codexAccountsRoot()): string {
  return path.join(root, 'default');
}

/** CodeBuddy Code 账号的数据目录根（每个账号一个子目录，作为该账号的假 home）。可用 COSYEE_CODEBUDDY_ACCOUNTS_DIR 覆盖（测试用）。 */
export function codebuddyAccountsRoot(): string {
  return process.env.COSYEE_CODEBUDDY_ACCOUNTS_DIR || path.join(cosyeeHome(), 'codebuddy-accounts');
}

/** DeepSeek Harness 账号的 DSH_HOME 根目录（每个账号一个子目录）。可用 COSYEE_DSH_ACCOUNTS_DIR 覆盖（测试用）。 */
export function dshAccountsRoot(): string {
  return process.env.COSYEE_DSH_ACCOUNTS_DIR || path.join(cosyeeHome(), 'dsh-accounts');
}

/** Kiro CLI 子代理的 KIRO_HOME 根目录（每个 Kiro 账号一个子目录，只放 Kiro CLI 自己的会话 / 设置；凭据在 kiro.rs 里）。可用 COSYEE_KIROCLI_DIR 覆盖（测试用）。 */
export function kirocliHomeRoot(): string {
  return path.resolve(process.env.COSYEE_KIROCLI_DIR || path.join(cosyeeHome(), 'kirocli'));
}

/** Pi 账号的 PI_CODING_AGENT_DIR 根目录（每个账号一个子目录）。可用 COSYEE_PI_ACCOUNTS_DIR 覆盖（测试用）。 */
export function piAccountsRoot(): string {
  return process.env.COSYEE_PI_ACCOUNTS_DIR || path.join(cosyeeHome(), 'pi-accounts');
}

/** 本机 codex 自己的数据目录：CODEX_HOME 或 ~/.codex（委派账号不用它，见 codexDefaultAccountHome） */
export function baseCodexHome(): string {
  return process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
}

const isWin = process.platform === 'win32';
const caseInsensitive = isWin || process.platform === 'darwin';
const TRAILING_SEP = /[\\/]+$/;

/** 规范化目录路径：绝对化、去尾部分隔符、Windows 盘符大写。 */
export function normalizeDir(p: string): string {
  let r = path.resolve(p);
  const root = path.parse(r).root;
  if (r.length > root.length) r = r.replace(TRAILING_SEP, '');
  if (isWin && /^[a-z]:/.test(r)) r = r[0]!.toUpperCase() + r.slice(1);
  return r;
}

/** 用于比较两个路径是否同一目录（Windows / macOS 默认大小写不敏感，两种分隔符视为相同）。 */
export function pathKey(p: string): string {
  let r = p;
  if (r.length > 1) r = r.replace(TRAILING_SEP, '') || r;
  if (isWin) r = r.replace(/\//g, '\\');
  return caseInsensitive ? r.toLowerCase() : r;
}

/** 目录是否存在且确实是目录（新建会话 / 跨机执行方指定目录时的校验）。 */
export function isExistingDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}
