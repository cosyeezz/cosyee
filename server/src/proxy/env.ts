// 代理环境变量注入：服务端自身 process.env（HTTPS_PROXY 等，子进程自然继承）与子进程专属变量（TZ / JAVA_TOOL_OPTIONS / GIT_SSH_COMMAND）。
// TZ 只进子进程环境，绝不写进服务端 process.env（否则改变服务端日志与调度器时间）。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { type DelegateBackendId, DEFAULT_DIRECT_DOMAINS } from '@cosyee/shared';
import { noProxyValue } from './match.js';
import { getProxyRuntime, type ProxyRuntime } from './runtime.js';

const JAVA_PROXY = /\s*-Dhttps?\.(proxyHost|proxyPort|nonProxyHosts)=\S+/g;
const BLOCK_SSH = "echo '代理开启但缺少 connect/nc，SSH 已阻断' >&2; exit 1; #";
export const PROXY_VARS = ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY', 'NODE_USE_ENV_PROXY'] as const;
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
  if (rt.mode === 'off') return null;
  const url = `http://127.0.0.1:${rt.gatewayPort ?? 1}`;
  const no = noProxyValue(rt.directCidrs, rt.directDomains);
  return {
    // 新 Node 进程不会继承服务端的 undici dispatcher，启动时显式启用环境代理。
    NODE_USE_ENV_PROXY: '1',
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

let ncCache: boolean | undefined;

/** mac / Linux：PATH 上有没有 nc（OpenBSD nc 才支持 -X connect，macOS 与主流发行版默认即是）；结果缓存 */
export function hasNc(): boolean {
  if (ncCache !== undefined) return ncCache;
  try {
    const r = spawnSync('sh', ['-c', 'command -v nc'], { encoding: 'utf8', timeout: 3000 });
    ncCache = r.status === 0 && !!(r.stdout ?? '').trim();
  } catch {
    ncCache = false;
  }
  return ncCache;
}

/** ssh 走网关的 ProxyCommand；做不到返回 null（connectExe / nc 可注入便于测试） */
export function gitSshCommand(
  port: number,
  platform: NodeJS.Platform = process.platform,
  connectExe: () => string | null = findConnectExe,
  nc: () => boolean = hasNc,
): string | null {
  if (platform === 'win32') {
    const exe = connectExe();
    if (!exe) return null;
    // ProxyCommand 由 Git 自带的 sh 执行：路径换成正斜杠并用单引号包住，含空格（Program Files）也安全
    return `ssh -o ProxyCommand="'${exe.replace(/\\/g, '/')}' -H 127.0.0.1:${port} %h %p"`;
  }
  if (!nc()) return null;
  return `ssh -o ProxyCommand="nc -X connect -x 127.0.0.1:${port} %h %p"`;
}

/**
 * CIDR → Java http.nonProxyHosts 通配（只支持按字节对齐的 IPv4 前缀：/8 → 10.*，/16 → 192.168.*；
 * /12 这类拆成若干个 /16；展开超过 16 项或 IPv6 的跳过——Java 只按主机名字符串匹配，CIDR 无法精确表达）
 */
export function cidrToJavaHosts(cidr: string): string[] {
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)\/(\d+)$/.exec(cidr.trim());
  if (!m) return [];
  const oct = m.slice(1, 5).map(Number);
  const bits = Number(m[5]);
  if (oct.some((o) => o > 255) || bits > 32) return [];
  if (bits === 32) return [oct.join('.')];
  const whole = Math.ceil(bits / 8); // 需要固定的字节数
  if (whole === 0) return ['*'];
  const fixed = oct.slice(0, whole - 1);
  const rem = bits - (whole - 1) * 8; // 最后一个字节固定的位数
  const span = 1 << (8 - rem);
  if (span > 16) return [];
  const start = oct[whole - 1]! & (0xff << (8 - rem)) & 0xff;
  const out: string[] = [];
  for (let i = 0; i < span; i++) out.push([...fixed, start + i].join('.') + (whole < 4 ? '.*' : ''));
  return out;
}

/** Java http.nonProxyHosts：| 分隔（写进环境变量值，不经 shell，不需要引号） */
export function javaNonProxyHosts(rt: Pick<ProxyRuntime, 'directCidrs' | 'directDomains'>): string {
  const hosts = [
    'localhost',
    '127.*',
    '[::1]',
    ...rt.directCidrs.flatMap(cidrToJavaHosts),
    ...DEFAULT_DIRECT_DOMAINS.map((d) => (d.startsWith('.') ? `*${d}` : d)),
  ];
  return [...new Set(hosts)].join('|');
}

/** 子进程额外变量：TZ、JAVA_TOOL_OPTIONS（追加，保留原值）、GIT_SSH_COMMAND（用户已设则不动） */
export function childExtraEnv(
  base: NodeJS.ProcessEnv,
  rt: ProxyRuntime = getProxyRuntime(),
  platform: NodeJS.Platform = process.platform,
  probes: { connectExe?: () => string | null; nc?: () => boolean } = {},
): Record<string, string> {
  if (rt.mode === 'off') return {};
  const out: Record<string, string> = {};
  if (rt.exit?.timezone) out.TZ = rt.exit.timezone;
  const port = rt.gatewayPort ?? 1;
  const nonProxy = javaNonProxyHosts(rt);
  const javaAdd = `-Dhttp.proxyHost=127.0.0.1 -Dhttp.proxyPort=${port} -Dhttps.proxyHost=127.0.0.1 -Dhttps.proxyPort=${port} -Dhttp.nonProxyHosts=${nonProxy}`;
  const javaOld = (envGet(base, 'JAVA_TOOL_OPTIONS') ?? '').replace(JAVA_PROXY, '').trim();
  out.JAVA_TOOL_OPTIONS = javaOld ? `${javaOld} ${javaAdd}` : javaAdd;
  if (!envGet(base, 'GIT_SSH_COMMAND')) {
    const ssh = gitSshCommand(port, platform, probes.connectExe, probes.nc);
    out.GIT_SSH_COMMAND = ssh ?? BLOCK_SSH;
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

/** CodeBuddy 在子进程自行解析公网域名时，监控只能看到共享 IP。
 * 仅保留本地和 tailnet 域名例外，用户域名由网关按原规则判断并登记连接。 */
export function withGatewayDomainEnv(env: NodeJS.ProcessEnv, rt = getProxyRuntime()): NodeJS.ProcessEnv {
  // CodeBuddy 只允许 system 来源回落直连，继承的 system/none 会覆盖显式代理来源。
  if (rt.mode !== 'off') envDel(env, 'WORKBUDDY_PROXY_SOURCE');
  return withProxyChildEnv(env, {
    ...rt,
    directDomains: rt.directDomains.filter(domain => DEFAULT_DIRECT_DOMAINS.includes(domain)),
  });
}

export function isBackendDirect(backend: DelegateBackendId, rt = getProxyRuntime()): boolean {
  return rt.directBackends.includes(backend);
}

export function delegateMeta(backend: DelegateBackendId) {
  return { backend, direct: isBackendDirect(backend) };
}

export function delegateEnv(env: NodeJS.ProcessEnv, backend: DelegateBackendId): NodeJS.ProcessEnv {
  if (!isBackendDirect(backend)) return env;
  for (const name of PROXY_VARS) envDel(env, name);
  for (const key of Object.keys(env)) {
    const value = env[key];
    if (!value) continue;
    if (key.toUpperCase() === 'JAVA_TOOL_OPTIONS') {
      const rest = value.replace(JAVA_PROXY, '').trim();
      if (rest) env[key] = rest;
      else delete env[key];
    }
    if (key.toUpperCase() === 'GIT_SSH_COMMAND' &&
        value === (gitSshCommand(getProxyRuntime().gatewayPort ?? 1) ?? BLOCK_SSH)) delete env[key];
  }
  return env;
}

/** 测试用 */
export function resetProxyEnvForTest(): void {
  original = null;
  connectExeCache = undefined;
  ncCache = undefined;
}
