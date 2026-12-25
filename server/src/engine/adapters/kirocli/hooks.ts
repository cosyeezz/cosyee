import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { resolveNodeBin } from '../../runtime/nodeBin.js';
import { PIPE_CLIENT, PIPE_WAIT_MS } from '../codebuddy/pipe.js';
import { safeName } from '../acp/migrate.js';
import type { Json } from '../acp/rpc.js';

/** Kiro 满 60 秒会把前台命令转到后台，在那之前改为直接输出，免得后台日志一直是空的。 */
const HOLD_MS = 50_000;

const hook = `import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
${PIPE_CLIENT}
const here = path.dirname(fileURLToPath(import.meta.url));
const windows = process.platform === 'win32';
const quote = value => "'" + value.replaceAll("'", windows ? "''" : "'\\\\''") + "'";

async function run() {
  const event = JSON.parse(readFileSync(0, 'utf8'));
  if (!/^pre/i.test(event.hook_event_name) || !/^[\\w.-]+$/.test(event.session_id)) return;
  // 没登记的会话不归当前进程管，照常执行。
  const { pipe, dir } = JSON.parse(readFileSync(path.join(here, 'sessions', event.session_id + '.json'), 'utf8'));
  const input = event.tool_input ?? {};
  const name = event.tool_name;
  const work = path.join(dir, 'kiro');
  const id = event.tool_use_id;
  // 留一份原参数，界面显示模型给的命令和路径，而不是改写后的。
  const keep = () => {
    mkdirSync(work, { recursive: true });
    if (/^[\\w.-]+$/.test(id)) writeFileSync(path.join(work, id + '.input.json'), JSON.stringify(input), { mode: 0o600 });
  };
  if (['execute_pwsh', 'execute_bash'].includes(name) && typeof input.command === 'string') {
    if (input.run_in_background || input.start_in_background) return;
    keep();
    const request = path.join(work, randomUUID() + '.json');
    writeFileSync(request, JSON.stringify({ pipe, toolName: name, toolUseId: event.tool_use_id, command: input.command, timeout: input.timeout }), { mode: 0o600 });
    const command = [process.execPath, path.join(here, 'run.mjs'), request].map(quote).join(' ');
    // 把当前 shell 的路径交给包装脚本，原命令仍由同一种 shell 执行。
    return { ...input, command: windows ? '& ' + command + ' (Get-Process -Id $PID).Path; exit $LASTEXITCODE' : command + ' "\${SHELL:-/bin/sh}"' };
  }
  if (name === 'read_file' && typeof input.path === 'string') {
    if (['offset', 'limit', 'start_line', 'end_line'].some(key => input[key] != null)) return;
    const file = path.resolve(event.cwd || '.', input.path);
    const { size } = statSync(file);
    if (size < 1600 || size > 3_000_000) return;
    const text = readFileSync(file, 'utf8');
    if (text.includes('\\0') || text.includes('\\ufffd')) return;
    const short = await ask(pipe, { toolName: name, toolUseId: event.tool_use_id, text }, ${PIPE_WAIT_MS});
    if (!short) return;
    keep();
    const view = path.join(work, randomUUID() + path.extname(file));
    writeFileSync(view, short + '\\n[以上是截短内容，原文件：' + file + '，要看其余部分请带 offset 和 limit 读取原文件]\\n', { mode: 0o600 });
    return { ...input, path: view };
  }
}
const updatedInput = await run().catch(() => {});
if (updatedInput) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput } }));
`;

const runner = `import { spawn } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
${PIPE_CLIENT}
const [, , file, shell] = process.argv;
const { pipe, toolName, toolUseId, command, timeout } = JSON.parse(readFileSync(file, 'utf8'));
rmSync(file, { force: true });
// 参数与 Kiro 自己执行命令时一致。
const child = spawn(shell, process.platform === 'win32' ? ['-NoProfile', '-Command', command] : ['-c', command],
  { stdio: ['inherit', 'pipe', 'pipe'], windowsHide: true });
let chunks = [];
let size = 0;
const release = () => {
  clearTimeout(timer);
  for (const chunk of chunks ?? []) process.stdout.write(chunk);
  chunks = undefined;
};
const timer = setTimeout(release, Math.max(0, Math.min(${HOLD_MS}, timeout > 0 ? timeout - 5000 : Infinity)));
const receive = chunk => {
  if (!chunks) return void process.stdout.write(chunk);
  chunks.push(chunk);
  size += chunk.length;
  if (size > 3_000_000) release();
};
child.stdout.on('data', receive);
child.stderr.on('data', receive);
child.on('error', e => { process.stderr.write(String(e.message) + '\\n'); process.exitCode = 1; });
child.on('close', async code => {
  process.exitCode = code ?? 1;
  if (!chunks) return;
  clearTimeout(timer);
  const all = Buffer.concat(chunks);
  const text = all.toString('utf8');
  // 不是 UTF-8 的输出原样交回。
  const short = text.includes('\\ufffd') ? null
    : await ask(pipe, { toolName, toolUseId, text, exitCode: code ?? 1, isError: code !== 0 }, ${PIPE_WAIT_MS}).catch(() => null);
  process.stdout.write(short ?? all);
});
`;

/** 内容没变就不写；同账号可能有多个会话同时启动，用改名保证读到的总是完整文件。 */
async function put(file: string, text: string) {
  if (await readFile(file, 'utf8').catch(() => undefined) === text) return;
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = file + '.' + randomUUID() + '.tmp';
  await writeFile(temporary, text, { mode: 0o600 });
  await rename(temporary, file).catch(async e => {
    await rm(temporary, { force: true });
    throw e;
  });
}

const root = (home: string) => path.join(home, 'cosyee-hook');
const entry = (home: string, sid: string) => path.join(root(home), 'sessions', safeName(sid) + '.json');

/** 钩子放在账号目录，只对登记过的会话生效。Kiro 执行后不能换结果，只能在执行前改写命令和读取路径。 */
export async function installHooks(home: string) {
  const script = path.join(root(home), 'hook.mjs');
  // 钩子可能由 cmd 或 PowerShell 执行，带引号的程序路径在后者里不是命令，因此有空格时改用 PATH 里的 node。
  const nodeBin = resolveNodeBin();
  const node = process.platform !== 'win32' ? "'" + nodeBin.replaceAll("'", "'\\''") + "'"
    : /\s/.test(nodeBin) ? 'node' : nodeBin;
  await put(script, hook);
  await put(path.join(root(home), 'run.mjs'), runner);
  await put(path.join(home, 'hooks', 'cosyee.json'), JSON.stringify({ version: 'v1', hooks: [{ name: 'cosyee-tool-result',
    trigger: 'PreToolUse', matcher: '^(execute_pwsh|execute_bash|read_file)$', action: { type: 'command', command: node + ' "' + script + '"' } }] }));
}

/** 钩子改写过的调用还原成原参数；没改写过返回 undefined。同步读取，保证界面第一帧就是原命令。 */
export function originalInput(dir: string, toolCallId: unknown, rawInput: Json | undefined): Json | undefined {
  const work = path.join(dir, 'kiro');
  if (![rawInput?.command, rawInput?.path].some(value => typeof value === 'string' && value.includes(work))) return;
  const id = String(toolCallId).replace(/^run_command_/, '');
  if (!/^[\w.-]+$/.test(id)) return;
  try { return JSON.parse(readFileSync(path.join(work, id + '.input.json'), 'utf8')); } catch { return; }
}

export async function register(home: string, sid: string, target: { pipe: string; dir: string }) {
  await put(entry(home, sid), JSON.stringify(target));
}

export async function unregister(home: string, sid: string) {
  await rm(entry(home, sid), { force: true });
}
