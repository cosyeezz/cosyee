// CodeBuddy Code 多账号的隔离：集中在这里，登录、探测、委派都只走这里。
//
// 实测（2.187.0，2026-11-28）：
// - 登录凭据不在 CODEBUDDY_CONFIG_DIR 里，而是按 os.homedir() 定位的
//   <home>/AppData/Local/CodeBuddyExtension/Data/Public/auth/Tencent-Cloud.coding-copilot.info（Windows；
//   macOS 是 ~/Library/Application Support/CodeBuddyExtension/…，Linux 是 ~/.local/share/CodeBuddyExtension/…）。
// - 所以隔离 = 把 home 换成账号目录（Windows 设 USERPROFILE，其它平台设 HOME）+ CODEBUDDY_CONFIG_DIR=<账号目录>/.codebuddy。
//   Windows 上保留真实 HOME，工具里跑的 git / ssh 仍读用户自己的配置；其它平台用 GIT_CONFIG_GLOBAL 指回真实的 ~/.gitconfig。
// - 退出登录时 CLI 不删凭据，而是写 <凭据>.logged-out 与 <凭据>.logout-origin.json 两个标记。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { tunedDenyList } from '@cosyee/shared';
import { cleanEnv } from '../claude/bin.js';
import { getDelegateTuning } from '../delegate/tuning.js';
import { mkdirPrivate } from './fs.js';

/** 凭据文件名（来自 CLI 的 product.json authentication.id） */
export const CODEBUDDY_CRED_FILE = 'Tencent-Cloud.coding-copilot.info';
export const CODEBUDDY_LOGGED_OUT_MARKERS = [`${CODEBUDDY_CRED_FILE}.logged-out`, `${CODEBUDDY_CRED_FILE}.logout-origin.json`] as const;

/** 从宿主环境里去掉的变量：会让 CLI 绕过账号目录（API Key / 令牌 / 配置目录覆盖等） */
const STRIP = [
  'CODEBUDDY_API_KEY',
  'CODEBUDDY_AUTH_TOKEN',
  'CODEBUDDY_HOME',
  'CODEBUDDY_CONFIG_DIR',
  'CODEBUDDY_AUTH_SNAPSHOT_PATH',
  'CODEBUDDY_CREDENTIALS_IN_MEMORY',
  'CODEBUDDY_BASE_URL',
  'CODEBUDDY_INTERNET_ENVIRONMENT',
];
const STRIP_RE = [/^CODEBUDDY_.*_FILE_DESCRIPTOR$/i, /^COSYEE_SENSITIVE/i];

function deleteEnvIgnoreCase(env: NodeJS.ProcessEnv, name: string): void {
  const upper = name.toUpperCase();
  for (const k of Object.keys(env)) if (k.toUpperCase() === upper) delete env[k];
}

/** 账号目录（假 home）里凭据所在目录的相对路径 */
export function credDirRel(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') return path.join('AppData', 'Local', 'CodeBuddyExtension', 'Data', 'Public', 'auth');
  if (platform === 'darwin') return path.join('Library', 'Application Support', 'CodeBuddyExtension', 'Data', 'Public', 'auth');
  return path.join('.local', 'share', 'CodeBuddyExtension', 'Data', 'Public', 'auth');
}

/** 某个 home 下的凭据文件 */
export function credFileIn(home: string, platform: NodeJS.Platform = process.platform): string {
  return path.join(home, credDirRel(platform), CODEBUDDY_CRED_FILE);
}

/** 本机 CodeBuddy 自己的凭据文件（只读，复制登录时用） */
export function localCredFile(): string {
  return credFileIn(os.homedir());
}

/**
 * 委派时隐藏的 CLI 自带工具（写进账号的 settings.json permissions.deny；ACP 模式下 --disallowedTools 不生效，实测这样可以）：
 * 子代理 / 团队 / 任务编排（防套娃）、计划模式进出、worktree、定时任务、推送、交互提问、生成类工具、自带 skill。
 */
export const CODEBUDDY_DENIED_TOOLS = [
  'Agent', 'Task', 'TeamCreate', 'TeamDelete', 'SendMessage',
  'TaskCreate', 'TaskGet', 'TaskUpdate', 'TaskList', 'TaskStop', 'TaskOutput',
  'CronCreate', 'CronDelete', 'CronList',
  'Workflow', 'WorkflowDone',
  'EnterPlanMode', 'ExitPlanMode', 'EnterWorktree', 'LeaveWorktree',
  'PushNotification', 'AskUserQuestion', 'ReportFindings',
  'ImageGen', 'VideoGen', 'Artifact', 'ArtifactControl', 'LibraryUpload',
  'Skill',
] as const;

/** 账号目录的 CLI 配置目录 */
export function configDirOf(home: string): string {
  return path.join(home, '.codebuddy');
}

/**
 * 确保账号的 settings.json 里 permissions.deny 包含 CODEBUDDY_DENIED_TOOLS 与覆盖配置追加的、去掉覆盖配置放开的（保留用户自己加的其它设置）。
 * 每次起进程前调用，幂等；写失败不影响启动。
 */
export function ensureCodeBuddySettings(home: string): void {
  const dir = configDirOf(home);
  const file = path.join(dir, 'settings.json');
  try {
    mkdirPrivate(dir);
    let cur: Record<string, unknown> = {};
    try {
      const st = fs.lstatSync(file);
      if (st.isSymbolicLink() || !st.isFile()) return;
      const j = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
      if (j && typeof j === 'object' && !Array.isArray(j)) cur = j as Record<string, unknown>;
    } catch { /* 没有或坏了：重写 */ }
    const perms = cur.permissions && typeof cur.permissions === 'object' && !Array.isArray(cur.permissions)
      ? (cur.permissions as Record<string, unknown>)
      : {};
    const deny = Array.isArray(perms.deny) ? perms.deny.filter((x): x is string => typeof x === 'string') : [];
    const tuning = getDelegateTuning();
    const allowed = tuning.allowed.codebuddy ?? [];
    const missing = tunedDenyList(CODEBUDDY_DENIED_TOOLS, 'codebuddy', tuning).filter((t) => !deny.includes(t));
    const kept = deny.filter((t) => !allowed.includes(t));
    if (!missing.length && kept.length === deny.length && cur.permissions === perms) return;
    const next = { ...cur, permissions: { ...perms, deny: [...kept, ...missing] } };
    fs.writeFileSync(file, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  } catch { /* 写不了就算了：只影响工具隐藏，委派仍可用 */ }
}

/**
 * 运行 / 登录 codebuddy 的环境变量：
 * - home 为 null（不接账号管理时）：只 cleanEnv + 剥离覆盖变量
 * - home 非空：home 换成账号目录，CODEBUDDY_CONFIG_DIR 指向 <home>/.codebuddy
 */
export function codebuddyAccountEnv(
  home: string | null,
  base: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const env = cleanEnv(base);
  for (const n of STRIP) deleteEnvIgnoreCase(env, n);
  for (const k of Object.keys(env)) if (STRIP_RE.some((re) => re.test(k))) delete env[k];
  env.CODEBUDDY_DISABLE_AUTO_MEMORY = '1';
  if (home === null) return env;
  const abs = path.resolve(home);
  if (platform === 'win32') {
    deleteEnvIgnoreCase(env, 'USERPROFILE');
    env.USERPROFILE = abs;
  } else {
    const realHome = base.HOME || os.homedir();
    deleteEnvIgnoreCase(env, 'HOME');
    env.HOME = abs;
    // git 仍用用户自己的全局配置（ssh 按 passwd 找 ~/.ssh，不受 HOME 影响）
    const gitcfg = path.join(realHome, '.gitconfig');
    if (!env.GIT_CONFIG_GLOBAL && fs.existsSync(gitcfg)) env.GIT_CONFIG_GLOBAL = gitcfg;
  }
  env.CODEBUDDY_CONFIG_DIR = configDirOf(abs);
  return env;
}
