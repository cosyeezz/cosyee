import { piModelProbe, type PiProbe } from '../adapters/pi/probe.js';
import { isAbsolute } from 'node:path';
import { piAccountEnv } from '../../accounts/pi-env.js';
import { stripInheritedIdentity } from '../../delegate/backend.js';
import { fault, type DriverSpawnOptions } from '../contract.js';
export type PiLaunch = (accountId: string) => { command: string; args?: readonly string[]; dir: string; provider?: string } | undefined;

export type PiOwner = (id: string) => { accountId: string; cwd: string } | undefined;

export function piEnvironment(resolve: PiLaunch | undefined, owner: PiOwner | undefined,
  command: string, args: readonly string[], options: DriverSpawnOptions): NodeJS.ProcessEnv {
  const env = options.env;
  const id = env?.COSYEE_SESSION_ID;
  const probe = (env as { [piModelProbe]?: PiProbe } | undefined)?.[piModelProbe];
  const session = id && (probe ? (probe.sessionId === id ? probe : undefined) : owner?.(id));
  const site = session && resolve?.(session.accountId);
  const prefix = site ? site.args ?? [] : [];
  if (!id || !session || !site || !env?.COSYEE_PI_PIPE || env.CODEX_HOME !== undefined ||
      !isAbsolute(site.dir) || site.dir !== env.PI_CODING_AGENT_DIR || session.cwd !== options.cwd ||
      !isAbsolute(command) || command !== site.command || prefix.some((v, i) => args[i] !== v) ||
      args[prefix.length] !== '--mode' || args[prefix.length + 1] !== 'rpc') {
    throw fault('ACCOUNT_UNAVAILABLE', 'Pi 启动归属不符');
  }
  // 与旧引擎同一套环境：保留代理与用户目录，去掉各家密钥和内部变量。
  // 宿主自己可能就在某个委派里启动，先去掉继承来的会话号、任务号和浏览器标识，再写本次的值。
  const result = stripInheritedIdentity(piAccountEnv(site.dir));
  for (const key of Object.keys(result)) if (/^(COSYEE_PI_|CODEX_HOME$)/i.test(key)) delete result[key];
  const sessionId = env.COSYEE_PI_PARENT_SESSION !== undefined ? env.COSYEE_PI_PARENT_SESSION : id;
  if (sessionId) result.COSYEE_SESSION_ID = sessionId;
  result.COSYEE_PI_PIPE = env.COSYEE_PI_PIPE;
  if (site.provider) result.COSYEE_PI_PROVIDER = site.provider;
  for (const key of ['COSYEE_TASK_ID', 'COSYEE_BROWSER_CALLER', 'COSYEE_PI_RELOAD_MARKER', 'COSYEE_PI_CANONICAL_TOOLS', 'COSYEE_PI_BOOT_ACTIVE_NATIVE']) {
    if (env[key] !== undefined) result[key] = env[key];
  }
  return result;
}
