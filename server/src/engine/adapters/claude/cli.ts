import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { ControlTracker } from '../../../claude/control.js';
import { EngineFault, fault, type DriverAccount, type DriverContext, type DriverProcess, type DriverStart } from '../../contract.js';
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
    if (await isFile(entry)) return { command: process.execPath, args: [entry] };
    if (override) throw fault('UNSUPPORTED', '请指定 Claude 可执行文件或标准 npm 入口');
  }
  return { command: 'claude' };
}

export function environment(account: DriverAccount) {
  const env: Record<string, string | undefined> = {};
  for (const name of account.unset ?? []) env[name] = undefined;
  return Object.assign(env, account.env);
}

export function execute(ctx: DriverContext, args: string[], cwd: string, account?: DriverAccount) {
  try {
    return ctx.spawn(ctx.cli?.command ?? 'claude', [...ctx.cli?.args ?? [], ...args],
      { cwd, env: account && environment(account) });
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

export async function launch(ctx: DriverContext, spec: DriverStart, compact: boolean,
  onFrame: (msg: Json) => void, onExit: () => void) {
  const current = policy(spec);
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--include-partial-messages', '--forward-subagent-text', '--replay-user-messages',
    '--allow-dangerously-skip-permissions', '--permission-mode', 'bypassPermissions',
    '--permission-prompt-tool', 'stdio', ...current.args];
  if (!compact) args.push('--disable-slash-commands');
  if (spec.ephemeral) args.push('--no-session-persistence');
  else args.push(spec.native ? '--resume' : '--session-id', spec.native?.id ?? spec.sessionId);
  if (spec.model) args.push('--model', spec.model);
  if (spec.effort) args.push('--effort', spec.effort);
  const prompt = promptText(spec);
  if (prompt) args.push('--append-system-prompt', prompt);
  // API 账号不用用户/项目 settings 中的 env 覆盖登录和上游，凭据只随环境传递。
  const api = spec.account.env.ANTHROPIC_API_KEY || spec.account.env.ANTHROPIC_AUTH_TOKEN;
  if (api || spec.kind === 'delegate') args.push('--setting-sources', api ? '' : 'project,local');
  const skillOverrides: Record<string, string> = Object.fromEntries(
    spec.resources.skills.map(s => [s.name, s.mode]));
  for (const skill of spec.resources.disabledSkills ?? []) skillOverrides[skill.name] = 'off';
  const settings: Record<string, unknown> = { permissions: { deny: current.deny } };
  if (Object.keys(skillOverrides).length) settings.skillOverrides = skillOverrides;
  args.push('--settings', JSON.stringify(settings));
  let file: string | undefined;
  const cleanup = async () => {
    if (file) await fs.unlink(file).catch(() => ctx.log('warn', 'Claude MCP 临时配置清理失败'));
  };
  try {
    await bootstrap(spec.account);
    if (Object.keys(current.servers).length) {
      file = path.join(ctx.workDir, crypto.randomUUID() + '.json');
      await fs.writeFile(file, JSON.stringify({ mcpServers: current.servers }), { mode: 0o600, flag: 'wx' });
      args.push('--mcp-config', file);
    }
    const env = { ...spec.account.env };
    if (spec.resources.skills.length && !spec.ephemeral) {
      try {
        const access = await ctx.host.api(spec.sessionId);
        env.COSYEE_API_URL = access.url;
        env.COSYEE_AGENT_TOKEN = access.token;
      } catch (e) {
        if (!(e instanceof EngineFault && e.code === 'UNSUPPORTED')) throw e;
      }
    }
    if (spec.resources.cosyeeTools.length && !process.env.MCP_TOOL_TIMEOUT) env.MCP_TOOL_TIMEOUT = '3600000';
    const proc = execute(ctx, args, spec.cwd, { ...spec.account, env });
    return new ClaudeCli(proc, onFrame, onExit, cleanup);
  } catch (error) {
    await cleanup();
    if (error instanceof EngineFault) throw error;
    throw fault('ENGINE_UNAVAILABLE', '无法准备 Claude 配置或进程');
  }
}

/** 一个 stream-json 连接。主动替换进程（压缩）不代表整个 DriverSession 退出。 */
export class ClaudeCli {
  private readonly control = new ControlTracker(frame => this.write(frame));
  private readonly done: Promise<void>;
  private stopping?: Promise<void>;
  private dead = false;

  constructor(private proc: DriverProcess, onFrame: (msg: Json) => void,
    onExit: () => void, cleanup: () => Promise<void>) {
    const { child } = proc;
    const fail = () => { void proc.stop({ graceMs: 0 }).catch(() => {}); };
    child.on('error', fail);
    child.stdin?.on('error', fail);
    child.stderr?.on('error', fail).resume();
    const lines = child.stdout && createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines?.on('error', fail);
    lines?.on('line', line => {
      if (this.dead || this.stopping || !line.trim()) return;
      try {
        const msg = JSON.parse(line);
        if (msg?.type === 'control_response') this.control.handleResponse(msg);
        else if (msg?.type) onFrame(msg);
      } catch {
        // 损坏的帧不可作为成功继续，也不能把原行（可能含隐私）转发到日志。
        fail();
      }
    });
    this.done = proc.exited.catch(() => undefined).then(async () => {
      this.dead = true;
      this.control.rejectAll('Claude 已退出');
      lines?.close();
      await cleanup();
      if (!this.stopping) onExit();
    });
  }

  write(frame: Json) {
    const input = this.proc.child.stdin;
    if (this.dead || this.stopping || !input?.writable || input.writableEnded) throw fault('SESSION_CLOSED', 'Claude 进程不可写');
    input.write(JSON.stringify(frame) + '\n');
  }

  async request(subtype: string, payload?: Json, timeout?: number) {
    try {
      return await this.control.request(subtype, payload, timeout);
    } catch (e) {
      if (e instanceof EngineFault) throw e;
      if (this.dead) throw fault('ENGINE_UNAVAILABLE', 'Claude 进程已退出');
      if (e instanceof Error && e.message.endsWith('超时')) throw fault('TIMEOUT', '等待 Claude 响应超时');
      throw fault(subtype === 'set_model' ? 'MODEL_UNAVAILABLE' : 'UNSUPPORTED', 'Claude 无法执行该操作');
    }
  }

  respond(id: string, response?: Json) {
    if (this.dead || this.stopping) return;
    this.write({ type: 'control_response', response: response ?
      { subtype: 'success', request_id: id, response } :
      { subtype: 'error', request_id: id, error: 'not supported by host' } });
  }

  stop() {
    return this.stopping ??= this.shutdown();
  }

  private async shutdown() {
    if (!this.dead) {
      this.proc.child.stdin?.end();
      await this.proc.stop({ graceMs: 5000 });
    }
    await this.done;
  }
}
