import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { isHostBlockedTool } from '@cosyee/shared';
import { fault } from '../../contract.js';
import { PLAN_MCP_DENIED } from '../../resources/planMcp.js';
import { resolveNodeBin } from '../../runtime/nodeBin.js';
import { ccTool, planReason, bareToolName } from '../codex/common/frames.js';
import type { Bridge } from '../codex/common/resources.js';
import type { Json } from '../codex/common/rpc.js';

const guardFunctions = `
const DEFAULT_ALLOW = ['read_file', 'write_file', 'edit_file', 'run_command', 'search_web'];

function decide(parsed) {
  const arg = process.argv.slice(2).find(a => a.startsWith('--allow='));
  const allow = arg === undefined ? DEFAULT_ALLOW : arg.slice(8).split(',').map(s => s.trim());
  const name = typeof parsed?.toolCall?.name === 'string' ? parsed.toolCall.name.trim() : '';
  if (!name) return { decision: 'deny', reason: 'Invalid hook input: missing tool name.' };
  if (allow.includes(name)) return { decision: 'allow' };
  return { decision: 'deny', reason: 'Tool "' + name + '" is not allowed in this delegated session.' };
}
`;


const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

function hookScript(guard: boolean) {
  return `
import { readFileSync } from 'node:fs';
${guardFunctions}
const allow = { decision: 'allow' };
const denyUnavailable = { decision: 'deny', reason: 'Cosyee permission gateway unavailable.' };
const guard = ${guard} || process.argv.includes('--delegate-guard');
let managed = Boolean(process.env.COSYEE_SESSION_ID);
let isPreToolUse = true;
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
  if (!url || !/^http:\\/\\/127\\.0\\.0\\.1:\\d+\\/[a-f0-9]{64}$/.test(url)) return fail();
  const res = await fetch(url, {method:'POST', body, redirect:'error', signal:AbortSignal.timeout(4000)});
  if (!res.ok) return fail();
  const result = await res.json();
  if (isPreToolUse && !result?.decision) return denyUnavailable;
  return result;
}
console.log(JSON.stringify(await run().catch(() => fail())));
`;
}


async function previous(file: string) {
  try {
    const st = await lstat(file);
    if (!st.isFile() || st.size > 1024 * 1024) throw fault('INVALID_ARGUMENT', 'Agy hook 配置无效');
    return await readFile(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
}

async function install(file: string, text: string) {
  if (await previous(file) === text) return;
  const temp = file + '.' + randomUUID();
  await writeFile(temp, text, { flag: 'wx', mode: 0o600 });
  try { await rename(temp, file); }
  catch (e) { await unlink(temp).catch(() => {}); throw e; }
}

const config = (home: string) => path.join(path.dirname(home), 'config');
const hookUrl = /^http:\/\/127\.0\.0\.1:(\d+)\/[a-f0-9]{64}$/;
const cleaned = new Set<string>();

function isPortRefused(port: number, timeoutMs = 500): Promise<boolean> {
  return new Promise(resolve => {
    let settled = false;
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const done = (refused: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(refused);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    timer.unref();
    socket.once('connect', () => done(false));
    socket.once('error', (err: NodeJS.ErrnoException) => done(err.code === 'ECONNREFUSED'));
  });
}

async function cleanStaleHooks(dir: string) {
  const key = path.resolve(dir);
  if (cleaned.has(key)) return;
  cleaned.add(key);
  try {
    const names = await readdir(dir);
    await Promise.allSettled(names.map(async name => {
      if (!name.endsWith('.json') || !uuid.test(name.slice(0, -5))) return;
      const file = path.join(dir, name);
      const st = await lstat(file);
      if (!st.isFile() || st.size > 1024 * 1024) return;
      const raw = await readFile(file, 'utf8');
      let remove = false;
      try {
        const entry = JSON.parse(raw);
        const match = typeof entry?.url === 'string' ? hookUrl.exec(entry.url) : null;
        const port = match ? Number(match[1]) : 0;
        if (!match || !Number.isInteger(port) || port < 1 || port > 65535) remove = true;
        else remove = await isPortRefused(port);
      } catch {
        remove = true;
      }
      if (!remove) return;
      if (await readFile(file, 'utf8').catch(() => undefined) === raw) {
        await unlink(file).catch(() => {});
      }
    }));
  } catch {
    // 清理失败不影响启动
  }
}

export async function prepare(home: string) {
  const dir = config(home);
  await mkdir(dir, { recursive: true });
  if (!(await lstat(dir)).isDirectory()) throw fault('INVALID_ARGUMENT', 'Agy 配置目录无效');
  await cleanStaleHooks(path.join(dir, 'cosyee-main-hooks'));
  const file = path.join(dir, 'hooks.json');
  const data = JSON.parse(await previous(file) ?? '{}');
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw fault('INVALID_ARGUMENT', 'Agy hook 配置无效');
  const node = resolveNodeBin();
  const entry = (name: string) => [{ type: 'command', command: '"' + node + '" ./' + name + '.mjs', timeout: 5 }];
  const hooks = entry('cosyee-main');
  delete data.cosyeeMain;
  data['cosyee-delegate-tools'] = { enabled: true, PreToolUse: [{ matcher: '*', hooks: entry('cosyee-tool-guard') }] };
  data.cosyeeMain = { enabled: true, PreInvocation: hooks, PreToolUse: [{ matcher: '.*', hooks }],
    PostToolUse: [{ matcher: '.*', hooks }] };
  await install(path.join(dir, 'cosyee-tool-guard.mjs'), hookScript(true));
  await install(path.join(dir, 'cosyee-main.mjs'), hookScript(false));
  await install(file, JSON.stringify(data, null, 2) + '\n');
}

export async function register(home: string, id: string, url: string, sessionId: string) {
  if (!uuid.test(id)) return;
  const dir = path.join(config(home), 'cosyee-main-hooks');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (!(await lstat(dir)).isDirectory()) throw fault('INVALID_ARGUMENT', 'Agy hook 目录无效');
  const file = path.join(dir, id + '.json');
  const text = JSON.stringify({ url, sessionId });
  await install(file, text);
  return async () => {
    if (await previous(file) === text) await unlink(file);
  };
}

/** 命令结果开头的退出码说明，截短时原样保留 */
const COMMAND_HEAD = /^(?:Duration: [^\n]*\n)?Command exited with code (-?\d+)\.\n(?:\nCommand output:\n)?/;

/** 把执行后钩子的内容整理成截短入口要的参数；不该截短的返回 undefined。 */
export function shapeInput(name: string, args: Json, result: unknown, error: unknown) {
  // 有错误时模型看到的不只是 result，不替换。
  if (typeof result !== 'string' || !name || error) return;
  let toolName = name;
  if (name === 'call_mcp_tool') {
    const server = args.ServerName ?? args.serverName ?? args.server_name;
    const tool = args.ToolName ?? args.toolName ?? args.tool_name;
    if (!server || !tool) return;
    toolName = 'mcp__' + server + '__' + tool;
  }
  if (bareToolName(toolName) !== toolName) return;
  const head = name === 'run_command' ? COMMAND_HEAD.exec(result) : null;
  const saved = name === 'run_command' ? undefined : /^The output was large and was saved to: (\S.*)$/m.exec(result)?.[1];
  return { head: head?.[0] ?? '', text: result.slice(head?.[0].length ?? 0), toolName,
    ...(head && { exitCode: Number(head[1]), isError: head[1] !== '0' }), ...(saved && { storedPath: saved.trim() }) };
}

/** 外部 MCP 工具既可能经 call_mcp_tool 调用，也可能以 mcp_<服务>_<工具> 直接出现 */
export function externalTool(name: string, args: Json) {
  if (name === 'call_mcp_tool') {
    return { server: String(args.ServerName ?? args.serverName ?? args.server_name ?? ''),
      tool: String(args.ToolName ?? args.toolName ?? args.tool_name ?? '') };
  }
  if (name.startsWith('mcp_')) return { direct: name };
}

export const delegateTools = ['read_file', 'write_file', 'edit_file', 'run_command', 'search_web'];

export function permit(bridge: Bridge, delegate: boolean, name: string, args: Json, allow = delegateTools) {
  if (!name || isHostBlockedTool(name, 'agy')) return false;
  if (name === 'call_mcp_tool' && (args.ServerName ?? args.serverName ?? args.server_name) === 'cosyee') {
    name = 'mcp_cosyee_' + (args.ToolName ?? args.toolName ?? args.tool_name);
  }
  const bare = bareToolName(name);
  if (bare !== name) return bridge.permits(bare);
  if (delegate && !allow.includes(name)) return false;
  if (bridge.readOnly && externalTool(name, args)) return PLAN_MCP_DENIED;
  return !planReason(bridge.readOnly ? 'plan' : 'auto', ccTool('agy', name, args));
}
