// 代理环境变量注入：服务端自身 process.env（HTTPS_PROXY 等，子进程自然继承）与子进程专属变量（TZ / JAVA_TOOL_OPTIONS / GIT_SSH_COMMAND）。
// TZ 只进子进程环境，绝不写进服务端 process.env（否则改变服务端日志与调度器时间）。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { noProxyValue } from './match.js';
import { getProxyRuntime, proxyActive, type ProxyRuntime } from './runtime.js';

const PROXY_VARS = ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY'] as const;
/** 记下服务端启动时外部环境的原值，切回 off 时恢复 */
let original: Map<string, string | undefined> | null = null;

function envDel(env: NodeJS.ProcessEnv, name: string): void {
  for (const k of Object.keys(env)) if (k.toUpperCase() === name) delete env[k];
}

function envGet(env: NodeJS.ProcessEnv, name: string): string | undefined {
  for (const [k, v] of Object.entries(env)) if (k.toUpperCase() === name) return v;
  return undefined;
}

/** 代理变量的目标值；未生效返回 null */
export function proxyEnvValues(rt: ProxyRuntime): Record<string, string> | null {
  if (!proxyActive(rt)) return null;
  const url = `http://127.0.0.1:${rt.gatewayPort}`;
  const no = noProxyValue(rt.directCidrs, rt.directDomains);
  return {
    HTTPS_PROXY: url,
    HTTP_PROXY: url,
    ALL_PROXY: url,
    NO_PROXY: no,
    https_proxy: url,
    http_proxy: url,
    all_proxy: url,
    no_proxy: no,
  };
}

/** 把代理变量写进 env（默认服务端 process.env）；代理未生效时恢复启动时的原值 */
export function applyProxyEnv(rt: ProxyRuntime = getProxyRuntime(), env: NodeJS.ProcessEnv = process.env): void {
  if (env === process.env && !original) {
    original = new Map();
    for (const k of Object.keys(env)) {
      if ((PROXY_VARS as readonly string[]).includes(k.toUpperCase())) original.set(k, env[k]);
    }
  }
  const vals = proxyEnvValues(rt);
  for (const name of PROXY_VARS) envDel(env, name);
  if (vals) {
    Object.assign(env, vals);
  } else if (env === process.env && original) {
    for (const [k, v] of original) if (v !== undefined) env[k] = v;
  }
}

// ---------- GIT_SSH_COMMAND ----------

let connectExeCache: string | null | undefined;

/** Windows：Git for Windows 自带的 connect.exe；找不到返回 null */
export function findConnectExe(): string | null {
  if (connectExeCache !== undefined) return connectExeCache;
  connectExeCache = null;
  const candidates: string[] = [];
  try {
    const r = spawnSync('where', ['git'], { encoding: 'utf8', windowsHide: true, timeout: 3000 });
    for (const line of (r.stdout ?? '').split(/\r?\n/)) {
      const git = line.trim();
      if (!git) continue;
      const root = path.resolve(path.dirname(git), '..');
      candidates.push(path.join(root, 'mingw64', 'bin', 'connect.exe'), path.join(root, 'usr', 'bin', 'connect.exe'));
    }
  } catch {
    /* where 不存在 */
  }
  for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs')]) {
    if (base) candidates.push(path.join(base, 'Git', 'mingw64', 'bin', 'connect.exe'));
  }
  connectExeCache = candidates.find((c) => fs.existsSync(c)) ?? null;
  return connectExeCache;
}

/** ssh 走网关的 ProxyCommand；做不到返回 null */
export function gitSshCommand(port: number, platform: NodeJS.Platform = process.platform, connectExe: () => string | null = findConnectExe): string | null {
  if (platform === 'win32') {
    const exe = connectExe();
    if (!exe) return null;
    return `ssh -o ProxyCommand="'${exe.replace(/\\/g, '/')}' -H 127.0.0.1:${port} %h %p"`;
  }
  return `ssh -o ProxyCommand="nc -X connect -x 127.0.0.1:${port} %h %p"`;
}

/** 子进程额外变量：TZ、JAVA_TOOL_OPTIONS（追加，保留原值）、GIT_SSH_COMMAND（用户已设则不动） */
export function childExtraEnv(base: NodeJS.ProcessEnv, rt: ProxyRuntime = getProxyRuntime(), platform: NodeJS.Platform = process.platform): Record<string, string> {
  if (!proxyActive(rt)) return {};
  const out: Record<string, string> = {};
  if (rt.exit?.timezone) out.TZ = rt.exit.timezone;
  const port = rt.gatewayPort;
  const nonProxy = ['localhost', '127.*', '[::1]', ...rt.directDomains.map((d) => (d.startsWith('.') ? `*${d}` : d))].join('|');
  const javaAdd = `-Dhttp.proxyHost=127.0.0.1 -Dhttp.proxyPort=${port} -Dhttps.proxyHost=127.0.0.1 -Dhttps.proxyPort=${port} -Dhttp.nonProxyHosts=${nonProxy}`;
  const javaOld = (envGet(base, 'JAVA_TOOL_OPTIONS') ?? '').replace(/\s*-Dhttps?\.(proxyHost|proxyPort|nonProxyHosts)=\S+/g, '').trim();
  out.JAVA_TOOL_OPTIONS = javaOld ? `${javaOld} ${javaAdd}` : javaAdd;
  if (!envGet(base, 'GIT_SSH_COMMAND')) {
    const ssh = gitSshCommand(port, platform);
    if (ssh) out.GIT_SSH_COMMAND = ssh;
  }
  return out;
}

/** 在子进程环境上叠加代理变量与额外变量（原地修改并返回） */
export function withProxyChildEnv(env: NodeJS.ProcessEnv, rt: ProxyRuntime = getProxyRuntime(), platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const vals = proxyEnvValues(rt);
  if (!vals) return env;
  for (const name of PROXY_VARS) envDel(env, name);
  Object.assign(env, vals);
  const extra = childExtraEnv(env, rt, platform);
  for (const k of Object.keys(extra)) envDel(env, k);
  Object.assign(env, extra);
  return env;
}

/** 测试用 */
export function resetProxyEnvForTest(): void {
  original = null;
  connectExeCache = undefined;
}
