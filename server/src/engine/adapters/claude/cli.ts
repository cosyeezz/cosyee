import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { ControlTracker } from './control.js';
import { resolvedTools, EngineFault, fault, type DriverAccount, type DriverContext, type DriverProcess, type DriverStart } from '../../contract.js';
import { resolveNodeBin } from '../../runtime/nodeBin.js';
import { delegateLaunch } from './delegate.js';
import { policy, promptText, type Json } from './resources.js';

// 旧 claude/bin 同时导入了代理和进程管理模块，驱动只保留定位顺序。
export async function resolveCli(platform: NodeJS.Platform): Promise<NonNullable<DriverContext['cli']>> {
  const win = platform === 'win32';
  const override = process.env.COSYEE_CLAUDE;
  const dirs = (process.env.PATH ?? '').split(path.delimiter).map(d => d.trim().replace(/^"|"$/g, '')).filter(Boolean);
  dirs.push(path.join(os.homedir(), '.local', 'bin'));
  const names = win ? ['claude.exe', 'claude.cmd', 'claude.bat'] : ['claude'];
  const files = override ? [override] : dirs.flatMap(dir => names.map(name => path.join(dir, name)));
  const isFile = (file: string) => fs.stat(file).then(s => s.isFile(), () => false);
  for (const command of files) {
    if (!override && !await isFile(command)) continue;
    if (!win || !/\.(cmd|bat)$/i.test(command)) return { command };
    // npm 的批处理转发需要 windowsVerbatimArguments，直接执行包入口避免 cmd 对提示词二次展开。
    const entry = path.join(path.dirname(command), 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js');
    if (await isFile(entry)) return { command: resolveNodeBin({ platform }), args: [entry] };
    if (override) throw fault('UNSUPPORTED', '请指定 Claude 可执行文件或标准 npm 入口');
  }
  return { command: 'claude' };
}

export function environment(account: DriverAccount) {
  const env: Record<string, string | undefined> = {};
  for (const name of account.unset ?? []) env[name] = undefined;
  return Object.assign(env, account.env);
}

/** 只给本机启动器的归属信息，不进入命令行、进程环境或协议。 */
export const claudeLaunch = Symbol('claudeLaunch');
export function execute(ctx: DriverContext, args: string[], cwd: string, account?: DriverAccount, sessionId?: string) {
  try {
    const options = { cwd, env: account && environment(account), [claudeLaunch]: { account, sessionId } };
    if (options.env?.COSYEE_GUEST_API === '1') {
      if (ctx.cli?.command !== '/cli/bin/claude' || account?.home !== '/home/self/.claude') throw fault('ACCOUNT_UNAVAILABLE', '需要客体账号沙箱');
      const cfg = JSON.parse(readFileSync('/home/self/.claude/cosyee-api.json', 'utf8'));
      if (typeof cfg.apiKey !== 'string' || !cfg.apiKey) throw fault('ACCOUNT_UNAVAILABLE', '接口账号需要重新登录');
      options.env[cfg.authType === 'authToken' ? 'ANTHROPIC_AUTH_TOKEN' : 'ANTHROPIC_API_KEY'] = cfg.apiKey;
      if (cfg.baseUrl) options.env.ANTHROPIC_BASE_URL = cfg.baseUrl;
    }
    return ctx.spawn(ctx.cli?.command ?? 'claude', [...ctx.cli?.args ?? [], ...args], options);
  } catch (error) {
    if (error instanceof EngineFault) throw error;
    throw fault('ENGINE_UNAVAILABLE', 'Claude CLI 启动失败');
  }
}

async function bootstrap(account: DriverAccount) {
  const config = account.env.CLAUDE_CONFIG_DIR;
  if (!config || config === account.home) return;
  await fs.mkdir(config, { recursive: true, mode: 0o700 });
  try {
    await fs.writeFile(path.join(config, '.claude.json'), '{"hasCompletedOnboarding":true}', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
}

/** 日志实现可能异步返回，诊断不参与业务 Promise 的成败。 */
export function warn(ctx: DriverContext, message: string) {
  try { void Promise.resolve(ctx.log('warn', message)).catch(() => {}); } catch { /* 日志不可用 */ }
}

// stop 是操作回执，exited 是托管器交付（可能还要排空输出）。只有交付失败时
// 才用同一 child 的真实 exit 补证，error、close 和停止超时都不是退出证据。
export function watchProcess(ctx: DriverContext, proc: DriverProcess, onExit: () => void | Promise<void>,
  onLost: () => void) {
  let childExited = false, lost = false, confirmed = false, reported = false;
  let stopping: Promise<void> | undefined;
  function report(message: string) {
    if (reported) return;
    reported = true;
    warn(ctx, message);
  }
  function detach(remove: () => void) {
    // EventEmitter 的 removeListener 自身也会调用外部监听器。
    try { remove(); } catch { report('Claude 退出清理失败'); }
  }
  async function finish() {
    confirmed = true;
    detach(() => proc.child.off('exit', childExit));
    try { await onExit(); } catch { report('Claude 退出清理失败'); }
  }
  function childExit() {
    if (childExited) return;
    childExited = true;
    if (lost) void finish();
  }
  const done = proc.exited.then(finish, async error => {
    // onLost 的收轮监听可能同步触发 child exit。回调返回后才把尚未发生的退出交给 childExit 清理。
    onLost();
    if (childExited) await finish();
    else lost = true;
    throw error;
  });
  void done.catch(() => report('Claude 退出观察失败'));

  async function shutdown(graceMs: number) {
    let inputFailed = false;
    if (!confirmed) {
      if (graceMs) {
        try { proc.child.stdin?.end(); } catch { inputFailed = true; }
      }
      try { await proc.stop({ graceMs }); }
      catch (error) {
        if (confirmed) await done.catch(() => {});
        throw error;
      }
    }
    await done;
    if (inputFailed) throw fault('INTERNAL', 'Claude 输入流关闭失败');
  }
  async function bounded(graceMs: number) {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(fault('TIMEOUT', '等待 Claude 停止超时')), 10_000);
      timer.unref();
    });
    try { await Promise.race([shutdown(graceMs), timeout]); }
    finally { clearTimeout(timer); }
  }
  return {
    report, detach,
    listen: () => proc.child.on('exit', childExit),
    stop: (graceMs: number) => stopping ??= Promise.resolve().then(() => bounded(graceMs)),
  };
}

export async function launch(ctx: DriverContext, spec: DriverStart, compact: boolean,
  onFrame: (msg: Json) => void, onExit: (cli: ClaudeCli) => void, onLost: (cli: ClaudeCli) => void) {
  const sessionSpec = spec.spec;
  const ephemeral = sessionSpec.persistence === 'ephemeral';
  const current = policy(spec);
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--include-partial-messages', '--forward-subagent-text', '--replay-user-messages',
    '--allow-dangerously-skip-permissions', '--permission-mode', 'bypassPermissions',
    '--permission-prompt-tool', 'stdio', ...current.args];
  if (!compact) args.push('--disable-slash-commands');
  if (ephemeral) args.push('--no-session-persistence');
  else args.push(spec.native ? '--resume' : '--session-id', spec.native?.id ?? spec.sessionId);
  if (spec.model) args.push('--model', spec.model);
  if (spec.effort) args.push('--effort', spec.effort);
  const prompt = promptText(spec);
  if (prompt) args.push('--append-system-prompt', prompt);
  // API 账号不用用户/项目 settings 中的 env 覆盖登录和上游，凭据只随环境传递。
  const api = spec.account.env.COSYEE_GUEST_API || spec.account.env.ANTHROPIC_API_KEY || spec.account.env.ANTHROPIC_AUTH_TOKEN;
  const once = Boolean(sessionSpec.launch.textOnly);
  const sources = sessionSpec.launch.settingSources;
  if (api || sources) args.push('--setting-sources', api ? '' : sources!.join(','));
  const skillOverrides: Record<string, string> = Object.fromEntries(
    spec.resources.skills.map(s => [s.name, s.mode]));
  for (const skill of spec.resources.disabledSkills ?? []) skillOverrides[skill.name] = 'off';
  const settings: Record<string, unknown> = { permissions: { deny: current.deny } };
  if (once) {
    settings.alwaysThinkingEnabled = false;
    settings.env = { CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', MAX_THINKING_TOKENS: '0' };
  }
  if (Object.keys(skillOverrides).length) settings.skillOverrides = skillOverrides;
  args.push('--settings', JSON.stringify(settings));
  let file: string | undefined;
  const cleanup = async () => {
    if (!file) return;
    try { await fs.unlink(file); } catch { warn(ctx, 'Claude MCP 临时配置清理失败'); }
  };
  try {
    if (!once && (!sources || sources.includes('user'))) await bootstrap(spec.account);
    if (Object.keys(current.servers).length) {
      const target = path.join(ctx.workDir, crypto.randomUUID() + '.json');
      const handle = await fs.open(target, 'wx', 0o600);
      file = target; // 独占创建成功后才取得清理权，写入途中失败也要回收。
      try { await handle.writeFile(JSON.stringify({ mcpServers: current.servers })); }
      finally { await handle.close(); }
      args.push('--mcp-config', file);
    }
    const env = { ...spec.account.env };
    if (spec.resources.skills.length && !ephemeral) {
      try {
        const access = await ctx.host.api(spec.sessionId);
        env.COSYEE_API_URL = access.url;
        env.COSYEE_AGENT_TOKEN = access.token;
      } catch (e) {
        if (!(e instanceof EngineFault && e.code === 'UNSUPPORTED')) throw e;
      }
    }
    if (resolvedTools(spec.resources).length && !process.env.MCP_TOOL_TIMEOUT) env.MCP_TOOL_TIMEOUT = '3600000';
    const proc = execute(ctx, args, spec.cwd, { ...spec.account, env }, ephemeral ? undefined : spec.sessionId);
    const scoped = delegateLaunch.getStore();
    const launch = scoped && scoped.accountId === spec.account.accountId && (!scoped.sessionId || scoped.sessionId === spec.sessionId)
      ? scoped : undefined;
    const observe = launch?.started?.(proc, spec);
    return new ClaudeCli(ctx, proc, msg => {
      observe?.(msg);
      if (!launch?.error) onFrame(msg);
    }, onExit, onLost, cleanup);
  } catch (error) {
    await cleanup();
    if (error instanceof EngineFault) throw error;
    throw fault('ENGINE_UNAVAILABLE', '无法准备 Claude 配置或进程');
  }
}

/** 一个 stream-json 连接。主动替换进程（压缩）不代表整个 DriverSession 退出。 */
export class ClaudeCli {
  private readonly control = new ControlTracker(frame => this.write(frame));
  private readonly owner: ReturnType<typeof watchProcess>;
  private stopping?: Promise<void>;
  private disconnected = false;
  readonly setupError?: EngineFault;
  closed = false;

  constructor(ctx: DriverContext, private proc: DriverProcess, onFrame: (msg: Json) => void,
    onExit: (cli: ClaudeCli) => void, onLost: (cli: ClaudeCli) => void, cleanup: () => Promise<void>) {
    const { child } = proc;
    const lost = () => {
      if (this.disconnected) return;
      this.disconnected = true;
      this.control.rejectAll('Claude 连接已断开');
      onLost(this);
    };
    const fail = () => {
      if (this.stopping || this.closed) return;
      void this.stop(0).catch(() => this.report('Claude 异常停止失败'));
      lost();
    };
    const line = (text: string) => {
      if (this.disconnected || this.stopping || !text.trim()) return;
      try {
        const msg = JSON.parse(text);
        if (msg?.type === 'control_response') this.control.handleResponse(msg);
        else if (msg?.type) onFrame(msg);
      } catch {
        // 损坏的帧不可作为成功继续，也不能把原行（可能含隐私）转发到日志。
        fail();
      }
    };
    let lines: ReturnType<typeof createInterface> | undefined;
    this.owner = watchProcess(ctx, proc, async () => {
      this.disconnected = true;
      this.control.rejectAll('Claude 已退出');
      const { detach } = this.owner;
      detach(() => child.off('error', fail));
      detach(() => child.stdin?.off('error', fail));
      detach(() => child.stderr?.off('error', fail));
      detach(() => lines?.off('error', fail));
      detach(() => lines?.off('line', line));
      detach(() => lines?.close());
      await cleanup();
      this.closed = true;
      onExit(this);
    }, lost);
    // spawn 已成功。标准流接管失败也由 open 走同一个 stop，不能在 launch 里提前删配置。
    try {
      child.on('error', fail);
      this.owner.listen();
      child.stdin?.on('error', fail);
      child.stderr?.on('error', fail).resume();
      if (child.stdout) {
        lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
        lines.on('error', fail);
        lines.on('line', line);
      }
    } catch (error) {
      this.setupError = error instanceof EngineFault ? error : fault('ENGINE_UNAVAILABLE', '无法连接 Claude 标准流');
    }
  }

  write(frame: Json) {
    const input = this.proc.child.stdin;
    if (this.disconnected || this.stopping || !input?.writable || input.writableEnded) throw fault('SESSION_CLOSED', 'Claude 进程不可写');
    input.write(JSON.stringify(frame) + '\n');
  }

  async request(subtype: string, payload?: Json, timeout?: number) {
    try {
      return await this.control.request(subtype, payload, timeout);
    } catch (e) {
      if (e instanceof EngineFault) throw e;
      if (this.disconnected) throw fault('ENGINE_UNAVAILABLE', 'Claude 进程连接已断开');
      if (e instanceof Error && e.message.endsWith('超时')) throw fault('TIMEOUT', '等待 Claude 响应超时');
      throw fault(subtype === 'set_model' ? 'MODEL_UNAVAILABLE' : 'UNSUPPORTED', 'Claude 无法执行该操作');
    }
  }

  respond(id: string, response?: Json) {
    if (this.disconnected || this.stopping) return;
    this.write({ type: 'control_response', response: response ?
      { subtype: 'success', request_id: id, response } :
      { subtype: 'error', request_id: id, error: 'not supported by host' } });
  }

  report(message: string) {
    this.owner.report(message);
  }

  stop(graceMs = 5000) {
    return this.stopping ??= this.owner.stop(graceMs).catch(error => {
      this.disconnected = true;
      this.control.rejectAll('Claude 连接已断开');
      throw error;
    });
  }
}
