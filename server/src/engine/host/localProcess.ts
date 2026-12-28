import { ADAPTER_DECLARATIONS } from '../adapters/declarations.js';
import { isMainEngineId, type DelegateBackendId } from '@cosyee/shared';
import { spawnHost } from '../runtime/process.js';
import { piModelProbe } from '../adapters/pi/probe.js';
import { piEnvironment, type PiOwner } from './piLaunch.js';
import { resolveSpawnDirect, withoutDirectScope } from './directScope.js';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { codexAccountEnv } from '../../accounts/codex-env.js';
import { isIsolatedDir } from '../../accounts/isolated.js';
import { agyNativeCommand } from './windowsCli.js';
import { isPiStrippedVar } from '../../accounts/pi-env.js';
import { apiFlagEnv, claudeEnv, removePrivateSettings, resolveClaude, writePrivateSettings } from '../../claude/bin.js';
import { cleanEnv, killTree, spawnSpec, watchProxyChild } from '../../cli/process.js';
import { taskIdentityEnv, stripInheritedIdentity } from '../../delegate/backend.js';
import { browserCallerEnv } from '../../browser/caller.js';
import { delegateEnv, PROXY_VARS, withGatewayDomainEnv } from '../../proxy/env.js';
import { claudeNativeCompactWindow } from './claudeDelegateProtocol.js';
import { delegateLaunch } from '../adapters/claude/delegate.js';
import { recordChild } from '../../childRegistry.js';
import { assertProxyReady } from '../../proxy/runtime.js';
import { claudeLaunch } from '../adapters/claude/cli.js';
import { fault, type DriverAccount, type DriverContext, type DriverProcess, type DriverSpawnOptions } from '../contract.js';
import type { LocalDualContext, LocalDualOptions } from './localTypes.js';

const KILL_WAIT_MS = 5000;

type Launch = DriverSpawnOptions & { [claudeLaunch]?: { account?: DriverAccount; sessionId?: string } };

function settings(args: string[], c: LocalDualContext | undefined, dir: string | null, direct = false) {
  const i = args.indexOf('--settings');
  if (i < 0) return;
  const base = JSON.parse(args[i + 1]);
  const flags = c?.init.flagSettings?.() ?? {};
  const permissions = flags.permissions as { deny?: string[] } | undefined;
  const api = apiFlagEnv(dir, !direct);
  const clearProxy = direct ? Object.fromEntries(PROXY_VARS.flatMap(k => [[k, ''], [k.toLowerCase(), '']])) : undefined;
  const envPatch = api || clearProxy ? { ...(flags.env as object), ...api, ...clearProxy, ...base.env } : undefined;
  const merged = { ...flags, ...base,
    permissions: { ...permissions, ...base.permissions, deny: [...new Set([...(permissions?.deny ?? []), ...base.permissions.deny])] },
    ...(envPatch && { env: envPatch }),
    ...((c?.config?.() ?? c?.init.config)?.ultracode && { ultracode: true }),
  };
  const plugin = c?.init.pluginDir?.();
  if (plugin) args.push('--plugin-dir', plugin);
  if ((c?.config?.() ?? c?.init.config)?.permissionMode === 'plan') {
    const mode = args.indexOf('--permission-mode');
    if (mode < 0) throw fault('UNSUPPORTED', '不能以计划模式启动');
    args[mode + 1] = 'plan';
  }
  if (api || clearProxy || Object.keys(flags).length) {
    const file = writePrivateSettings('session-' + (c?.init.sessionId ?? (direct ? 'direct' : 'probe')), merged);
    args[i + 1] = file;
    return file;
  }
  args[i + 1] = JSON.stringify(merged);
}

/** 保留系统路径等启动环境，账号变量只取驱动这次传入的值。Windows 环境名不区分大小写。 */
export function acpEnvironment(base: NodeJS.ProcessEnv, overlay: DriverSpawnOptions['env']): NodeJS.ProcessEnv {
  const env = stripInheritedIdentity(base);
  const replaced = new Set(Object.keys(overlay ?? {}).map(k => k.toUpperCase()));
  for (const k of Object.keys(env)) {
    if (replaced.has(k.toUpperCase()) || isPiStrippedVar(k) || /^(COSYEE|CLAUDE|CODEX|KIRO|CODEBUDDY|AGY|ANTIGRAVITY|DSH|AWS)_/i.test(k)) delete env[k];
  }
  for (const [k, value] of Object.entries(overlay ?? {})) if (value !== undefined) env[k] = value;
  return env;
}

/** The registry owns the process until Node reports exit, not until a kill request returns. */
export function localSpawn(o: LocalDualOptions, lookup: (id: string) => LocalDualContext | undefined, piOwner?: PiOwner, engine?: string): DriverContext['spawn'] {
  const acp = isMainEngineId(engine) && ADAPTER_DECLARATIONS[engine].host.spawn === 'acp';
  const cli = acp ? ADAPTER_DECLARATIONS[engine].cli : undefined;
  return (command, argv, options: Launch = {}) => {
    const launch = options[claudeLaunch];
    const args = [...argv];
    const c = launch?.sessionId ? lookup(launch.sessionId) : undefined;
    const scope = launch?.sessionId && !c ? delegateLaunch.getStore() : undefined;
    const worker = scope?.sessionId && scope.sessionId === launch?.sessionId && scope.accountId === launch.account?.accountId ? scope : undefined;
    let env: NodeJS.ProcessEnv;
    let file: string | undefined;
    if (options.signal?.aborted) throw fault('CANCELLED', '启动已取消');
    assertProxyReady();
    const pi = options.env?.PI_CODING_AGENT_DIR !== undefined || options.env?.COSYEE_PI_PIPE !== undefined;
    const backend: DelegateBackendId = acp ? engine : pi ? 'pi' : launch ? 'claude' : 'codex';
    // 本次 spawn 只读一次直连开关，与 CodexPool 分组键共用同一判定函数；环境清理、代理重载监听与子进程登记共用同一判定。
    const { direct } = resolveSpawnDirect(backend, {
      forceChat: !!c,
      fallbackOrigin: worker ? 'delegate' : 'chat',
    });
    if (acp) {
      if (launch || pi) throw fault('ACCOUNT_UNAVAILABLE', '引擎身份冲突');
      if (cli?.isolatedHome && isIsolatedDir(cli.isolatedHome(args, options.env), engine)) {
        throw fault('ACCOUNT_UNAVAILABLE', '这个账号只能在虚拟机里使用');
      }
      if (cli?.wrapper === 'native-sibling' && process.platform === 'win32') command = agyNativeCommand(command);
      env = acpEnvironment(cleanEnv(), options.env);
      if (cli?.gatewayDomain) withGatewayDomainEnv(env);
    } else if (pi) {
      if (launch) throw fault('ACCOUNT_UNAVAILABLE', '引擎身份冲突');
      env = piEnvironment(o.piLaunch, piOwner, command, args, options);
    } else if (launch) {
      const account = launch.account;
      const dir = account ? o.accounts.dirFor(account.accountId) : null;
      if (isIsolatedDir(dir, 'claude') || isIsolatedDir(account?.home, 'claude')) {
        throw fault('ACCOUNT_UNAVAILABLE', '这个账号只能在虚拟机里使用');
      }
      if (dir === undefined || (dir && dir !== account?.home) || (launch.sessionId && !worker &&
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
      try {
        const rtk = c?.init.rtkBin?.();
        if (rtk) {
          const key = Object.keys(env).find(k => k.toUpperCase() === 'PATH') ?? 'PATH';
          env[key] = [path.dirname(rtk), env[key]].filter(Boolean).join(path.delimiter);
          // 改写由宿主在工具钩子里做，rtk 查不到全局钩子会提示安装，关掉以免模型照做
          env.RTK_SUPPRESS_HOOK_WARNING = '1';
        }
      } catch { /* 查不到就不加 */ }
      if (options.env?.MCP_TOOL_TIMEOUT) env.MCP_TOOL_TIMEOUT = options.env.MCP_TOOL_TIMEOUT;
      if (worker) {
        env = stripInheritedIdentity(env);
        Object.assign(env, taskIdentityEnv(worker), browserCallerEnv(worker.taskId));
        const model = args.indexOf('--model');
        const api = o.accounts.resolveApi(worker.accountId, dir);
        const window = claudeNativeCompactWindow(model < 0 ? null : args[model + 1], api?.models);
        const i = args.indexOf('--settings');
        if (i < 0) throw fault('INVALID_ARGUMENT', '委派缺少启动配置');
        file = writePrivateSettings('delegate-' + crypto.randomUUID(), { ...JSON.parse(args[i + 1]),
          autoCompactEnabled: true, autoMemoryEnabled: false, outputStyle: 'default', env: {
            ...(window !== null && { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(window) }),
            CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', ...apiFlagEnv(dir, !direct),
            ...(direct && Object.fromEntries(PROXY_VARS.flatMap(k => [[k, ''], [k.toLowerCase(), '']]))),
          } });
        args[i + 1] = file;
      } else file = settings(args, c, dir, direct);
    } else {
      const home = options.env?.CODEX_HOME;
      if (!home) throw fault('ACCOUNT_UNAVAILABLE', '缺少 Codex 账号目录');
      env = codexAccountEnv(home);
      for (const [key, value] of Object.entries(options.env!)) if (value === undefined) delete env[key];
    }
    if (direct) delegateEnv(env, backend);
    if (pi && options.env && piModelProbe in options.env) {
      // spawnHost 接受覆盖量，显式删除宿主环境中被 Pi 白名单过滤的变量。
      const clean = Object.fromEntries(Object.keys(process.env).map(key => [key, undefined]));
      const proc = withoutDirectScope(() => spawnHost(command, args, { ...options, env: { ...clean, ...env } }));
      if (!direct) watchProxyChild(proc.child, () => { void proc.stop().catch(() => {}); });
      recordChild(proc.pid!, 'pi', 'pi rpc', { backend: 'pi', direct });
      return proc;
    }
    let child;
    let lease: { release(): void } | null | undefined;
    try {
      lease = worker?.acquire?.();
      if (lease === null) throw fault('ACCOUNT_UNAVAILABLE', 'Claude 账号配置不可用');
      const spec = spawnSpec(command, args);
      // 切断子进程异步上下文，避免 stdout/stderr/exit 回调把直连上下文带到后续触发的新会话。
      child = withoutDirectScope(() => spawn(spec.command, spec.args, { env, cwd: options.cwd, windowsHide: true,
        windowsVerbatimArguments: spec.verbatim, stdio: 'pipe', detached: process.platform !== 'win32' }));
    } catch (error) {
      lease?.release();
      removePrivateSettings(file);
      if (lease === null) throw error;
      throw fault('ENGINE_UNAVAILABLE', '无法启动本机引擎');
    }
    child.on('error', () => {});
    const pid = child.pid;
    if (!pid) {
      lease?.release();
      removePrivateSettings(file);
      throw fault('ENGINE_UNAVAILABLE', '本机引擎没有启动');
    }
    let done = false;
    let killing: Promise<unknown> | undefined;
    let stopping: Promise<void> | undefined;
    const exited: DriverProcess['exited'] = new Promise(resolve => {
      child.once('exit', (code, signal) => {
        done = true;
        lease?.release();
        options.signal?.removeEventListener('abort', terminate);
        removePrivateSettings(file);
        resolve({ code, signal });
      });
    });
    function terminate() {
      if (done) return;
      if (process.platform === 'win32') killing ??= killTree(pid!);
      else try { process.kill(-pid!, 'SIGKILL'); } catch { /* only exit confirms termination */ }
    }
    options.signal?.addEventListener('abort', terminate, { once: true });
    if (!direct) watchProxyChild(child, terminate);
    // Never log the system prompt, settings, or MCP configuration.
    if (acp) recordChild(pid, 'acp', engine, { backend: engine, direct });
    else if (pi) recordChild(pid, 'pi', 'pi rpc', { backend: 'pi', direct });
    else if (worker) recordChild(pid, 'claude-delegate', 'claude -p', { backend: 'claude', direct });
    else recordChild(pid, launch ? 'claude-main' : 'codex', launch ? 'claude -p' : 'codex app-server', { backend, direct });
    if (options.signal?.aborted) terminate();
    return { child, pid, exited, stop() {
      return stopping ??= (async () => {
        terminate();
        await exited;
        // 经 .cmd 启动时外壳先退出，真正的 CLI 要等 taskkill 处理完整棵树。它卡住时不拖住关闭。
        if (killing) {
          const timedOut = await Promise.race([
            killing.then(() => false),
            sleep(KILL_WAIT_MS, true, { ref: false }),
          ]);
          if (timedOut) {
            const session = launch?.sessionId ? `，会话 ${launch.sessionId}` : '';
            console.warn(`[localProcess] 等待进程树终止超过 ${KILL_WAIT_MS / 1000} 秒（pid=${pid}${session}），已放弃继续等待`);
          }
        }
      })();
    } };
  };
}
