import { piModelProbe, type PiProbe } from '../adapters/pi/probe.js';
import { isAbsolute } from 'node:path';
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
  const result: NodeJS.ProcessEnv = { PI_CODING_AGENT_DIR: site.dir, PI_SKIP_VERSION_CHECK: '1',
    PI_TELEMETRY: '0', COSYEE_SESSION_ID: id, COSYEE_PI_PIPE: env.COSYEE_PI_PIPE };
  if (site.provider) result.COSYEE_PI_PROVIDER = site.provider;
  for (const key of ['COSYEE_PI_RELOAD_MARKER', 'COSYEE_PI_CANONICAL_TOOLS', 'COSYEE_PI_BOOT_ACTIVE_NATIVE']) {
    if (env[key] !== undefined) result[key] = env[key];
  }
  for (const key of ['PATH', 'SystemRoot', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP', 'LANG']) {
    if (process.env[key] !== undefined) result[key] = process.env[key];
  }
  return result;
}
