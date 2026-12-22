import { piEnvironment, type PiOwner } from './piLaunch.js';
import { spawn } from 'node:child_process';
import { codexAccountEnv } from '../../accounts/codex-env.js';
import { apiFlagEnv, claudeEnv, killTree, removePrivateSettings, resolveClaude, spawnSpec,
  watchProxyChild, writePrivateSettings } from '../../claude/bin.js';
import { recordChild } from '../../childRegistry.js';
import { assertProxyReady } from '../../proxy/runtime.js';
import { claudeLaunch } from '../adapters/claude/cli.js';
import { fault, type DriverAccount, type DriverContext, type DriverProcess, type DriverSpawnOptions } from '../contract.js';
import type { LocalDualContext, LocalDualOptions } from './localTypes.js';

type Launch = DriverSpawnOptions & { [claudeLaunch]?: { account?: DriverAccount; sessionId?: string } };

function settings(args: string[], c: LocalDualContext | undefined, dir: string | null) {
  const i = args.indexOf('--settings');
  if (i < 0) return;
  const base = JSON.parse(args[i + 1]);
  const flags = c?.init.flagSettings?.() ?? {};
  const permissions = flags.permissions as { deny?: string[] } | undefined;
  const api = apiFlagEnv(dir);
  const merged = { ...flags, ...base,
    permissions: { ...permissions, ...base.permissions, deny: [...new Set([...(permissions?.deny ?? []), ...base.permissions.deny])] },
    ...(api && { env: { ...(flags.env as object), ...api } }),
    ...(c?.init.config.ultracode && { ultracode: true }),
  };
  const plugin = c?.init.pluginDir?.();
  if (plugin) args.push('--plugin-dir', plugin);
  if (c?.init.config.permissionMode === 'plan') {
    const mode = args.indexOf('--permission-mode');
    if (mode < 0) throw fault('UNSUPPORTED', '不能以计划模式启动');
    args[mode + 1] = 'plan';
  }
  if (api || Object.keys(flags).length) {
    const file = writePrivateSettings('session-' + (c?.init.sessionId ?? 'probe'), merged);
    args[i + 1] = file;
    return file;
  }
  args[i + 1] = JSON.stringify(merged);
}

/** The registry owns the process until Node reports exit, not until a kill request returns. */
export function localSpawn(o: LocalDualOptions, lookup: (id: string) => LocalDualContext | undefined, piOwner?: PiOwner): DriverContext['spawn'] {
  return (command, argv, options: Launch = {}) => {
    const launch = options[claudeLaunch];
    const args = [...argv];
    const c = launch?.sessionId ? lookup(launch.sessionId) : undefined;
    let env: NodeJS.ProcessEnv;
    let file: string | undefined;
    if (options.signal?.aborted) throw fault('CANCELLED', '启动已取消');
    assertProxyReady();
    const pi = options.env?.PI_CODING_AGENT_DIR !== undefined || options.env?.COSYEE_PI_PIPE !== undefined;
    if (pi) {
      if (launch) throw fault('ACCOUNT_UNAVAILABLE', '引擎身份冲突');
      env = piEnvironment(o.piLaunch, piOwner, command, args, options);
    } else if (launch) {
      const account = launch.account;
      const dir = account ? o.accounts.dirFor(account.accountId) : null;
      if (dir === undefined || (dir && dir !== account?.home) || (launch.sessionId &&
          (!c || c.accountId !== account?.accountId || c.engine !== 'claude' || c.init.cwd !== options.cwd))) {
        throw fault('ACCOUNT_UNAVAILABLE', 'Claude 启动归属不符');
      }
      command = c?.init.claudePath ?? resolveClaude();
      // cmd.exe 遇到换行就结束命令行，后面的参数（含停用名单）会丢，处理与原执行器一致。
      const prompt = args.indexOf('--append-system-prompt') + 1;
      if (prompt && process.platform === 'win32' && /\.(cmd|bat)$/i.test(command)) args[prompt] = args[prompt]!.replace(/[\r\n]+/g, ' ');
      // Re-resolve the API and gateway per spawn, never reuse credentials from a cached site.
      env = claudeEnv(dir);
      delete env.COSYEE_AGENT_TOKEN;
      delete env.COSYEE_API_URL;
      const extra = c?.init.extraEnv?.();
      if (extra?.COSYEE_API_URL && extra.COSYEE_AGENT_TOKEN) {
        env.COSYEE_API_URL = extra.COSYEE_API_URL;
        env.COSYEE_AGENT_TOKEN = extra.COSYEE_AGENT_TOKEN;
      }
      if (options.env?.MCP_TOOL_TIMEOUT) env.MCP_TOOL_TIMEOUT = options.env.MCP_TOOL_TIMEOUT;
      file = settings(args, c, dir);
    } else {
      const home = options.env?.CODEX_HOME;
      if (!home) throw fault('ACCOUNT_UNAVAILABLE', '缺少 Codex 账号目录');
      env = codexAccountEnv(home);
      for (const [key, value] of Object.entries(options.env!)) if (value === undefined) delete env[key];
    }
    let child;
    try {
      const spec = spawnSpec(command, args);
      child = spawn(spec.command, spec.args, { env, cwd: options.cwd, windowsHide: true,
        windowsVerbatimArguments: spec.verbatim, stdio: 'pipe', detached: process.platform !== 'win32' });
    } catch {
      removePrivateSettings(file);
      throw fault('ENGINE_UNAVAILABLE', '无法启动本机引擎');
    }
    child.on('error', () => {});
    const pid = child.pid;
    if (!pid) {
      removePrivateSettings(file);
      throw fault('ENGINE_UNAVAILABLE', '本机引擎没有启动');
    }
    let done = false;
    const exited: DriverProcess['exited'] = new Promise(resolve => {
      child.once('exit', (code, signal) => {
        done = true;
        options.signal?.removeEventListener('abort', terminate);
        removePrivateSettings(file);
        resolve({ code, signal });
      });
    });
    function terminate() {
      if (done) return;
      if (process.platform === 'win32') killTree(pid!);
      else try { process.kill(-pid!, 'SIGKILL'); } catch { /* only exit confirms termination */ }
    }
    options.signal?.addEventListener('abort', terminate, { once: true });
    watchProxyChild(child, terminate);
    // Never log the system prompt, settings, or MCP configuration.
    if (pi) recordChild(pid, 'pi', 'pi rpc');
    else recordChild(pid, launch ? 'claude-main' : 'codex', launch ? 'claude -p' : 'codex app-server');
    if (options.signal?.aborted) terminate();
    return { child, pid, exited, async stop() { terminate(); await exited; } };
  };
}
