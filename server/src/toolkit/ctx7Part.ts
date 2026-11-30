// Context7 登录部件接入：本地读取凭证、用托管 Node 直接运行 ctx7 bin 入口 JS、交给内置浏览器打开授权页。
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PackPartLogin } from '../pack/adapter.js';
import type { PackManager } from '../pack/manager.js';
import { Ctx7Login } from './ctx7Login.js';

const TOKEN_KEYS = ['access_token', 'accessToken', 'token', 'api_key', 'apiKey', 'refresh_token', 'refreshToken'] as const;
const ACCOUNT_KEYS = ['email', 'username', 'userName', 'account', 'name'] as const;

const nonEmptyStr = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

export function defaultCtx7CredentialsPath(): string {
  return path.join(os.homedir(), '.config', 'context7', 'credentials.json');
}

/** 本地读取 ~/.config/context7/credentials.json，不联网 */
export function readCtx7Credentials(file: string = defaultCtx7CredentialsPath()): { loggedIn: boolean; account: string | null } {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return { loggedIn: false, account: null };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { loggedIn: false, account: null };
  const obj = raw as Record<string, unknown>;
  const hasToken = TOKEN_KEYS.some((k) => nonEmptyStr(obj[k]) !== null);
  let account: string | null = null;
  for (const k of ACCOUNT_KEYS) {
    account = nonEmptyStr(obj[k]);
    if (account) break;
  }
  if (!account && obj.user && typeof obj.user === 'object' && !Array.isArray(obj.user)) {
    const user = obj.user as Record<string, unknown>;
    for (const k of ACCOUNT_KEYS) {
      account = nonEmptyStr(user[k]);
      if (account) break;
    }
  }
  return { loggedIn: hasToken, account };
}

/** 读取 <root>/node_modules/ctx7/package.json 的 bin 入口 JS 绝对路径 */
export function resolveCtx7Entry(root: string): string | null {
  const pkgDir = path.resolve(root, 'node_modules', 'ctx7');
  let pkg: { bin?: unknown };
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8')) as { bin?: unknown };
  } catch {
    return null;
  }
  let binRel: string | null = null;
  if (typeof pkg.bin === 'string') {
    binRel = pkg.bin;
  } else if (pkg.bin && typeof pkg.bin === 'object' && !Array.isArray(pkg.bin)) {
    const map = pkg.bin as Record<string, unknown>;
    const pick = typeof map.ctx7 === 'string' ? map.ctx7 : Object.values(map).find((v): v is string => typeof v === 'string');
    if (pick) binRel = pick;
  }
  if (!binRel) return null;
  const entry = path.resolve(pkgDir, binRel);
  if (!entry.startsWith(pkgDir + path.sep)) return null;
  try {
    return fs.statSync(entry).isFile() ? entry : null;
  } catch {
    return null;
  }
}

/** 优先包目录托管的 node，其次 PATH 上的系统 node，最后退回当前 Node 进程 */
export function resolveNodeBin(
  root: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): { bin: string; electron: boolean } {
  const exe = platform === 'win32' ? 'node.exe' : 'node';
  const managed = platform === 'win32' ? path.join(root, 'node', exe) : path.join(root, 'node', 'bin', exe);
  try {
    if (fs.statSync(managed).isFile()) return { bin: managed, electron: false };
  } catch { /* 不存在 */ }

  const sep = platform === 'win32' ? ';' : ':';
  const pathVal = platform === 'win32'
    ? (Object.entries(env).find(([k]) => k.toLowerCase() === 'path')?.[1] ?? '')
    : (env.PATH ?? '');
  const resolvedRoot = path.resolve(root) + path.sep;
  for (const raw of pathVal.split(sep)) {
    const dir = raw.replace(/^"|"$/g, '');
    if (!dir || !path.isAbsolute(dir) || path.resolve(dir).startsWith(resolvedRoot)) continue;
    const file = path.join(dir, exe);
    try {
      if (fs.statSync(file).isFile()) return { bin: file, electron: false };
    } catch { /* 不存在 */ }
  }

  return { bin: process.execPath, electron: Boolean(process.versions.electron) };
}

function mergeEnv(
  base: NodeJS.ProcessEnv,
  packEnv: Record<string, string>,
  extra: Record<string, string>,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  const win = platform === 'win32';
  const set = (name: string, value: string) => {
    const key = win ? (Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase()) ?? name) : name;
    if (value === '') {
      for (const k of Object.keys(env)) {
        if (win ? k.toLowerCase() === name.toLowerCase() : k === name) delete env[k];
      }
    } else {
      env[key] = value;
    }
  };
  for (const [k, v] of Object.entries(packEnv)) set(k, v);
  for (const [k, v] of Object.entries(extra)) set(k, v);
  return env;
}

export interface Ctx7PartLoginOptions {
  toolkit: PackManager;
  root: () => string;
  openUrl: (url: string) => Promise<unknown>;
  credentialsFile?: () => string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  spawnFn?: typeof spawn;
  log?: (line: string) => void;
}

export function createCtx7PartLogin(opts: Ctx7PartLoginOptions): PackPartLogin {
  const platform = opts.platform ?? process.platform;
  const spawnFn = opts.spawnFn ?? spawn;
  const login = new Ctx7Login({
    spawn(args, loginEnv): ChildProcess {
      const root = opts.root();
      const entry = resolveCtx7Entry(root);
      if (!entry) throw new Error('文档检索工具（ctx7）未安装');
      const merged = mergeEnv(opts.env ?? process.env, opts.toolkit.runEnv(), loginEnv, platform);
      const node = resolveNodeBin(root, platform, merged);
      if (node.electron) merged.ELECTRON_RUN_AS_NODE = '1';
      return spawnFn(node.bin, [entry, ...args], {
        env: merged,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    },
    openUrl: opts.openUrl,
    log: opts.log,
  });

  return {
    info: () => readCtx7Credentials(opts.credentialsFile?.()),
    status: () => login.status(),
    start() {
      const cur = login.status();
      if (cur.state === 'starting' || cur.state === 'waiting') return cur;
      if (!resolveCtx7Entry(opts.root())) {
        try {
          opts.toolkit.install('context7');
        } catch { /* ignore */ }
        return { state: 'failed', error: '文档检索工具尚未安装，已开始安装，请等待安装完成后再登录' };
      }
      return login.start();
    },
    cancel: () => login.cancel(),
    dispose: () => login.dispose(),
  };
}
