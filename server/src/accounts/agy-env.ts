import { randomUUID } from 'node:crypto';
// Antigravity CLI（agy）多账号的环境变量与额外参数：集中在这里，登录与运行都只走这里。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { tunedAllowList } from '@cosyee/shared';
import { cleanEnv } from '../claude/bin.js';
import { getDelegateTuning } from '../delegate/tuning.js';
import { HttpError } from '../workspaces.js';
import { AGY_DELEGATE_SYSTEM_PROMPT } from './agy-prompt.js';
import { isIsolatedDir } from './isolated.js';
import { guardFunctions } from './agy-tool-guard-script.js';

export const AGY_DELEGATE_AGENT_NAME = 'delegate';

/** 本机启动 agy 都要从这里取环境变量和参数，独立账号在这里统一拦住 */
function assertHostAccount(dir: string | null): void {
  if (isIsolatedDir(dir, 'agy')) throw new HttpError(409, '这个账号只能在虚拟机里使用');
}

export const AGY_TOOL_GUARD_HOOK_NAME = 'cosyee-delegate-tools';
export const AGY_TOOL_GUARD_SCRIPT_NAME = 'cosyee-tool-guard.mjs';

export const AGY_DELEGATE_AGENT_TOOLS = [
  'read_file',
  'write_file',
  'edit_file',
  'run_command',
  'search_web',
] as const;

/** 当前生效的 agy 委派工具白名单：默认 ∪ 覆盖放开的 − 覆盖禁用的 */
export function agyDelegateTools(): string[] {
  return tunedAllowList(AGY_DELEGATE_AGENT_TOOLS, 'agy', getDelegateTuning());
}

/** 子代理定义文件内容：工具表 = 默认 ∪ 覆盖放开的 − 覆盖禁用的 */
export function agyDelegateAgentContent(): string {
  return [
    '---',
    `name: ${AGY_DELEGATE_AGENT_NAME}`,
    'description: General-purpose delegated task agent.',
    `tools: [${agyDelegateTools().join(', ')}]`,
    '---',
    '',
    AGY_DELEGATE_SYSTEM_PROMPT,
    '',
  ].join('\n');
}

/**
 * 账号对应的 agy `--gemini-dir` 目录：
 * - dir 为 null（agy 默认目录）：~/.gemini
 * - dir 非空（<root>/<id>）：<root>（与 agyAccountArgs 里 --gemini-dir 一致）
 */
export function agyGeminiDir(dir: string | null): string {
  if (dir === null) return path.join(os.homedir(), '.gemini');
  return path.dirname(path.resolve(dir));
}

/**
 * 确保 `<geminiDir>/config/agents/delegate.md` 存在且内容最新（仅声明委派所需工具）。
 * 内容一致时不重写；写失败不影响启动。
 */
export function ensureAgyDelegateAgent(geminiDir: string): void {
  const dir = path.join(geminiDir, 'config', 'agents');
  const file = path.join(dir, `${AGY_DELEGATE_AGENT_NAME}.md`);
  const content = agyDelegateAgentContent();
  try {
    try {
      const st = fs.lstatSync(file);
      if (st.isSymbolicLink() || !st.isFile()) return;
      if (fs.readFileSync(file, 'utf8') === content) return;
    } catch { /* 文件不存在或不可读：继续创建/覆写 */ }
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, content, 'utf8');
  } catch { /* 写不了就算了：不影响进程启动 */ }
}

/** 找 node 可执行文件：当前进程是 node 时直接用绝对路径，否则从 PATH 找，最后回退 'node' */
function resolveNodeBin(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  const base = path.basename(process.execPath).toLowerCase();
  if (base === 'node' || base === 'node.exe') return process.execPath;
  const names = platform === 'win32' ? ['node.exe'] : ['node'];
  const dirs = (env.PATH ?? env.Path ?? '')
    .split(path.delimiter)
    .map((d) => (platform === 'win32' ? d.trim().replace(/^"|"$/g, '') : d.trim()))
    .filter((d) => d && path.isAbsolute(d));
  for (const d of dirs) {
    for (const n of names) {
      const p = path.join(d, n);
      try {
        if (fs.statSync(p).isFile()) return p;
      } catch { /* 继续找 */ }
    }
  }
  return 'node';
}

/** 构造 hooks.json 里 Cosyee 工具白名单 PreToolUse hook 的配置对象 */
export function agyToolGuardHookEntry(opts?: {
  nodeBin?: string;
  tools?: readonly string[];
}): Record<string, unknown> {
  const nodeBin = opts?.nodeBin ?? resolveNodeBin();
  const tools = opts?.tools ?? agyDelegateTools();
  // 命令末尾是 --allow=...，不以引号结尾，避免 Windows `cmd /c` 剥离首尾引号；
  // agy 执行 hook 时工作目录固定为 hooks.json 所在目录（<geminiDir>/config）。
  const command = `"${nodeBin}" ./${AGY_TOOL_GUARD_SCRIPT_NAME} --allow=${tools.join(',')}`;
  return {
    PreToolUse: [
      {
        matcher: '*',
        hooks: [
          {
            type: 'command',
            command,
            timeout: 10,
          },
        ],
      },
    ],
  };
}

/**
 * 把 Cosyee 的 PreToolUse hook 合并进已有 hooks.json 文本：
 * - 保留用户在顶层定义的其它命名 hook
 * - 本条目内容未变化时返回 null（不重写，保持幂等）
 * - 已有文件是非法 JSON 或非对象时返回 null（不覆盖用户文件）
 */
export function mergeAgyHooksJson(existingRaw: string | null, entry: Record<string, unknown>): string | null {
  let root: Record<string, unknown> = {};
  if (existingRaw !== null && existingRaw.trim() !== '') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(existingRaw);
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    root = { ...(parsed as Record<string, unknown>) };
    if (JSON.stringify(root[AGY_TOOL_GUARD_HOOK_NAME]) === JSON.stringify(entry)) return null;
  }
  root[AGY_TOOL_GUARD_HOOK_NAME] = entry;
  return JSON.stringify(root, null, 2) + '\n';
}

/**
 * 确保 `<geminiDir>/config/cosyee-tool-guard.mjs` 和 `<geminiDir>/config/hooks.json` 存在且最新。
 * 幂等：内容未变不重写；合并保留用户其它 hook；写失败不影响进程启动。
 */
export function ensureAgyToolGuard(
  geminiDir: string,
  opts?: { nodeBin?: string; tools?: readonly string[]; scriptSource?: string },
): void {
  const configDir = path.join(geminiDir, 'config');
  const scriptDest = path.join(configDir, AGY_TOOL_GUARD_SCRIPT_NAME);
  const hooksFile = path.join(configDir, 'hooks.json');
  try {
    prepareRegistry(geminiDir);
    const scriptContent = opts?.scriptSource ?? hookScript(true);
    let writeScript = true;
    try {
      const st = fs.lstatSync(scriptDest);
      if (st.isSymbolicLink() || !st.isFile()) return;
      if (fs.readFileSync(scriptDest, 'utf8') === scriptContent) writeScript = false;
    } catch { /* 文件不存在或不可读：继续创建 */ }
    if (writeScript) {
      fs.mkdirSync(configDir, { recursive: true });
      install(scriptDest, scriptContent);
    }

    let existingHooks: string | null = null;
    try {
      const st = fs.lstatSync(hooksFile);
      if (st.isSymbolicLink() || !st.isFile()) return;
      existingHooks = fs.readFileSync(hooksFile, 'utf8');
    } catch { /* 文件不存在或不可读：按新建处理 */ }

    const entry: Record<string, any> = agyToolGuardHookEntry(opts);
    const merged = mergeAgyHooksJson(existingHooks, entry);
    const config = JSON.parse(merged ?? existingHooks ?? '{}');
    if (!config || typeof config !== 'object' || Array.isArray(config)) return;
    installMainHooks(configDir, hooksFile, config, entry);
  } catch { /* 写不了就算了：不影响进程启动 */ }
}

/** 删除环境变量（忽略大小写，适配 Windows） */
function deleteEnvIgnoreCase(env: NodeJS.ProcessEnv, name: string): void {
  const upper = name.toUpperCase();
  for (const k of Object.keys(env)) {
    if (k.toUpperCase() === upper) delete env[k];
  }
}

/**
 * 运行 agy 用的环境变量：
 * - dir 为 null（不接账号管理时，agy 自己的默认目录）：只 cleanEnv
 * - dir 非空（Cosyee 里登录的账号）：cleanEnv + AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1（不改 USERPROFILE/HOME）
 */
export function agyAccountEnv(dir: string | null, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  assertHostAccount(dir);
  const env = cleanEnv(base);
  deleteEnvIgnoreCase(env, 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE');
  if (dir !== null) {
    env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1';
  }
  return env;
}

/**
 * 运行 / 登录 agy 的额外 CLI 参数：
 * - dir 为 null（agy 自己的默认目录）：空数组
 * - dir 非空（<root>/<id>）：['--gemini-dir', <root>, '--app-data-dir', <id>]
 */
export function agyAccountArgs(dir: string | null): string[] {
  if (dir === null) return [];
  assertHostAccount(dir);
  const abs = path.resolve(dir);
  return ['--gemini-dir', path.dirname(abs), '--app-data-dir', path.basename(abs)];
}

/**
 * 登录 agy 用的环境变量：在 agyAccountEnv 基础上加 SSH_CONNECTION，
 * 让 `agy acp --login` 不弹本机浏览器，只输出登录链接等待粘贴授权码。运行时不要设。
 */
export function agyLoginEnv(dir: string | null, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = agyAccountEnv(dir, base);
  deleteEnvIgnoreCase(env, 'SSH_CONNECTION');
  env.SSH_CONNECTION = '127.0.0.1 54321 127.0.0.1 22';
  return env;
}

// 内嵌独立入口，源码运行和 server 单文件 bundle 用同一份，无需 tsx。
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const prepared = new Set<string>();

// 每个目录首次使用时清理上次服务残留。委派会反复安装守卫，不能清掉活跃登记。
function prepareRegistry(geminiDir: string) {
  const dir = path.resolve(geminiDir, 'config', 'cosyee-main-hooks');
  if (!prepared.has(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    for (const file of fs.readdirSync(dir)) {
      if (file.endsWith('.json') && uuid.test(file.slice(0, -5))) {
        try { fs.unlinkSync(path.join(dir, file)); } catch { /* 残留不可删除 */ }
      }
    }
    prepared.add(dir);
  }
  return dir;
}

export function registerAgyMainHook(geminiDir: string, conversationId: string, hook: { url: string; sessionId: string }) {
  if (!uuid.test(conversationId)) return;
  install(path.join(prepareRegistry(geminiDir), conversationId + '.json'), JSON.stringify(hook));
}

export function unregisterAgyMainHook(geminiDir: string, conversationId: string, url?: string) {
  if (!uuid.test(conversationId)) return;
  const file = path.join(geminiDir, 'config', 'cosyee-main-hooks', conversationId + '.json');
  try {
    // 换号时旧进程可能晚于新登记退出。
    if (!url || JSON.parse(fs.readFileSync(file, 'utf8')).url === url) fs.unlinkSync(file);
  } catch { /* 下次启动清理 */ }
}

function hookScript(guard: boolean) {
  return `
import { readFileSync } from 'node:fs';
${guardFunctions}
const allow = { decision: 'allow' };
const denyUnavailable = { decision: 'deny', reason: 'Cosyee permission gateway unavailable.' };
const guard = ${guard} || process.argv.includes('--delegate-guard');
let managed = Boolean(process.env.COSYEE_SESSION_ID);
let isPreToolUse = false;
const fail = () => guard ? { decision: 'deny', reason: 'Invalid guard input.' } : (managed && isPreToolUse ? denyUnavailable : {});
async function run() {
  let url = process.env.COSYEE_SESSION_ID && process.env.COSYEE_AGY_MAIN_HOOK;
  if (guard && url) return allow;
  let body = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) body += chunk;
  const payload = JSON.parse(body);
  isPreToolUse = payload?.hookEventName === 'PreToolUse';
  const id = payload?.conversationId;
  if (typeof id === 'string' && ${uuid}.test(id)) {
    let raw;
    try {
      raw = readFileSync('./cosyee-main-hooks/' + id + '.json', 'utf8');
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    if (raw !== undefined) {
      managed = true;
      const entry = JSON.parse(raw);
      if (entry.sessionId && entry.url) url = entry.url;
    }
  }
  if (guard) return url ? allow : decide(payload);
  if (!url) return fail();
  const res = await fetch(url, {method:'POST', body, redirect:'error', signal:AbortSignal.timeout(4000)});
  if (!res.ok) return fail();
  const result = await res.json();
  if (isPreToolUse && !result?.decision) return denyUnavailable;
  return result;
}
console.log(JSON.stringify(await run().catch(() => fail())));
`;
}

const search = 'view_file|read_file|list_dir|grep_search|find_by_name|search_web|run_command';
const writes = 'replace_file_content|multi_replace_file_content|edit_file|write_file|write_to_file';

function install(file: string, content: string) {
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === content) return;
  const tmp = file + '.' + randomUUID();
  fs.writeFileSync(tmp, content, { flag: 'wx' });
  fs.renameSync(tmp, file);
}

function installMainHooks(dir: string, file: string, config: Record<string, any>, entry: Record<string, any>) {
  const script = path.join(dir, 'cosyee-main.mjs');
  install(script, hookScript(false));
  // 沿用委派层的 node 定位和 Windows cmd 引号约定。只包装仓库生成的守卫。
  const command = entry.PreToolUse[0].hooks[0].command.split(' ./')[0] + ' ./cosyee-main.mjs';
  const hooks = [{ type: 'command', command, timeout: 5 }];
  // 重新插入，确保旧配置里的主 hook 也排在委派守卫之后。
  delete config.cosyeeMain;
  config.cosyeeMain = {
    enabled: true, PreInvocation: hooks,
    PreToolUse: [{ matcher: '.*', hooks }],
    PostToolUse: [{ matcher: '^(' + search + '|' + writes + '|.*delegate.*)$', hooks }],
  };
  install(file, JSON.stringify(config, null, 2) + '\n');
}
