import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PIPE_CLIENT, PIPE_WAIT_MS } from '../codebuddy/pipe.js';

export interface PluginOptions { pipe: string; shaping: boolean }

/** 三个插件各自声明所需服务，缺一个不影响其他。监听器抛错会变成工具错误，全部自带捕获。 */
const shared = (pipe: string) => `${PIPE_CLIENT}
const pipe = ${JSON.stringify(pipe)};
const wait = ${PIPE_WAIT_MS};
let last = Promise.resolve();
// 逐条发送，保证宿主按发生次序收到。
export function report(event, data) {
  const params = { kind: 'dsh', event, ...data };
  last = last.then(() => ask(pipe, params, wait)).catch(() => {});
}
export { ask, pipe, wait };
`;

const result = `import { ask, pipe, wait } from './cosyee.dsh-shared.mjs';
export const name = 'cosyee-tool-result';
export const inject = ['tools'];

async function shorten(exec, result, decision) {
  if (decision?.kind !== 'accept' || 'value' in decision) return decision;
  if (typeof exec.name !== 'string' || exec.name.startsWith('mcp__cosyee__')) return decision;
  const content = decision.content ?? result.content;
  if (!Array.isArray(content)) return decision;
  const texts = content.filter(part => part?.type === 'text' && typeof part.text === 'string');
  const text = texts.map(part => part.text).join('\\n');
  if (!text) return decision;
  const value = result.value;
  const storedPath = value?.stdout?.spillPath ?? value?.stderr?.spillPath
    ?? /\\[output truncated; full output: ([^\\]\\r\\n]+)\\]|Full formatted result stored at: ([^\\r\\n]+?)\\.?(?:\\)|$)/m.exec(text)?.slice(1).find(Boolean);
  const exit = /\\[exit code: (-?\\d+)\\]/.exec(text);
  const short = await ask(pipe, { toolName: exec.name, toolUseId: exec.callId && String(exec.callId), text,
    ...(exit && { exitCode: Number(exit[1]) }), ...(result.isError && { isError: true }), ...(storedPath && { storedPath }) }, wait);
  if (!short) return decision;
  const tail = exit && !short.includes(exit[0]) ? '\\n' + exit[0] : '';
  // 图片等内容原样保留，文字合成一段放在第一段文字的位置。
  let placed = false;
  return { ...decision, content: content.flatMap(part => {
    if (!texts.includes(part)) return [part];
    if (placed) return [];
    placed = true;
    return [{ ...part, text: short + tail }];
  }) };
}

export function apply(ctx) {
  if (!ctx.tools) return;
  ctx.on('tools/post-execute', async (exec, result, next) => {
    // 自带的存盘策略在里层，先等它处理完。
    const decision = await next();
    try { return await shorten(exec, result, decision); } catch { return decision; }
  });
}
`;

const jobs = (dir: string) => `import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { report } from './cosyee.dsh-shared.mjs';
export const name = 'cosyee-jobs';
export const inject = ['tools', 'jobs'];

const stops = ${JSON.stringify(path.join(dir, 'stop'))};
const outputs = ${JSON.stringify(path.join(dir, 'jobs'))};
const states = { completed: 'done', killed: 'stopped', cancelled: 'stopped' };

function run(command, args) {
  return new Promise(resolve => {
    const child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let text = '';
    const timer = setTimeout(() => child.kill(), 6000);
    child.stdout.setEncoding('utf8').on('data', chunk => { text += chunk; });
    child.on('error', () => {});
    child.on('close', code => { clearTimeout(timer); resolve({ code, text }); });
  });
}

/** dsh 不给任务的进程号，只能从自己的后代里按命令行找。返回整棵树，找不到为空。 */
async function tree(job, running) {
  const query = '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_Process | ForEach-Object { '
    + '[pscustomobject]@{ pid=$_.ProcessId; parent=$_.ParentProcessId; line=$_.CommandLine; at=([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } } | ConvertTo-Json -Compress';
  const { text } = await run(path.join(process.env.SystemRoot ?? 'C:\\\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', query]);
  const all = JSON.parse(text);
  const children = parent => all.filter(p => p.parent === parent.pid && p.pid !== parent.pid && p.at >= parent.at);
  const below = parent => children(parent).flatMap(p => [p, ...below(p)]);
  const self = all.find(p => p.pid === process.pid);
  if (!self) return [];
  const flat = value => String(value ?? '').replace(/["\\\\\\s]+/g, '');
  const command = flat(job.label);
  if (!command) return [];
  const matches = below(self).filter(p => flat(p.line).includes(command));
  // 只取最外层：命令自己启动的下级也可能带着同样的文字。
  const roots = matches.filter(p => !matches.some(other => other !== p && below(other).includes(p))).sort((a, b) => a.at - b.at);
  // 同一条命令可能有多个任务，按启动先后对应；对不上就不动手。
  const same = running.filter(other => flat(other.label) === command).sort((a, b) => a.startedAt - b.startedAt);
  if (roots.length !== same.length) return [];
  const root = roots[same.findIndex(other => other.id === job.id)];
  return root ? [root, ...below(root)] : [];
}

const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

export function apply(ctx) {
  if (!ctx.jobs) return;
  const running = new Map();
  const cursors = new Map();
  const listed = new Set();
  let timer;
  let idle = 0;

  const file = id => path.join(outputs, String(id).replace(/[^\\w-]/g, '_') + '.log');
  // 任务输出只在 dsh 内存里，另写一份给界面看。
  const copy = (id, owner) => {
    const from = cursors.get(id) ?? 0;
    const read = ctx.jobs.readAt(id, from, owner);
    const text = read.chunks.map(chunk => chunk.text).join('');
    if (typeof read.next === 'number') cursors.set(id, read.next);
    if (text) appendFileSync(file(id), text);
  };

  async function stop(id) {
    const job = running.get(id);
    if (!job) return report('stopped', { id, stopped: false });
    const processes = process.platform === 'win32' ? await tree(job, [...running.values()]) : [];
    if (process.platform === 'win32' && !processes.length) return report('stopped', { id, stopped: false });
    ctx.jobs.kill(id, job.owner, 'stopped by user');
    if (processes.length) await run('taskkill.exe', ['/F', ...processes.flatMap(p => ['/PID', String(p.pid)])]);
    for (let i = 0; i < 20 && (running.has(id) || processes.some(p => alive(p.pid))); i++) await new Promise(r => setTimeout(r, 100));
    report('stopped', { id, stopped: !running.has(id) && !processes.some(p => alive(p.pid)) });
  }

  function poll() {
    // 任务都结束后再留 5 秒，答完刚好撞上任务自己结束的停止请求。
    if (running.size) idle = 0;
    else if (++idle > 20) {
      clearInterval(timer);
      timer = undefined;
      return;
    }
    let names = [];
    try { names = readdirSync(stops); } catch { return; }
    for (const name of names) {
      const request = path.join(stops, name);
      let id;
      try { ({ id } = JSON.parse(readFileSync(request, 'utf8'))); } catch { continue; }
      rmSync(request, { force: true });
      stop(id).catch(() => report('stopped', { id, stopped: false }));
    }
  }

  ctx.jobs.events.subscribe({ owners: 'all' }, event => {
    try {
      const job = event.job;
      if (event.type === 'registered') {
        running.set(job.id, job);
        idle = 0;
        mkdirSync(outputs, { recursive: true });
        appendFileSync(file(job.id), '');
        timer ??= setInterval(poll, 250);
      }
      if (event.type === 'output') copy(event.id, event.owner);
      if (event.type === 'settled') {
        try { copy(job.id, job.owner); } catch {}
        running.delete(job.id);
        cursors.delete(job.id);
        // 前台命令也会登记成任务，没转到后台的不列出。
        if (!listed.delete(job.id)) return rmSync(file(job.id), { force: true });
        report('job', { id: job.id, state: states[job.status] && !(job.exitCode > 0) ? states[job.status] : 'failed',
          startedAt: job.startedAt, endedAt: job.finishedAt });
      }
    } catch {}
  });
  ctx.on('tools/post-execute', async (exec, result, next) => {
    try {
      const id = result.value?.jobId;
      const job = id && running.get(id);
      // 命令还在跑、工具已经返回，才是真正的后台任务。
      if (job && !listed.has(id)) {
        listed.add(id);
        report('job', { id, jobKind: job.kind, command: job.label, outputPath: file(id), state: 'running', startedAt: job.startedAt,
          toolUseId: exec.callId && String(exec.callId), description: exec.arguments?.description });
      }
    } catch {}
    return next();
  });
}
`;

const turns = `import { report } from './cosyee.dsh-shared.mjs';
export const name = 'cosyee-turns';
export const inject = [];

export function apply(ctx) {
  if (!ctx.on) return;
  ctx.on('session/event', (session, event) => {
    if (event?.type === 'turn/start' || event?.type === 'turn/end') report(event.type, { turn: event.data?.turn, at: Date.now() });
  });
}
`;

const limit = `import { report } from './cosyee.dsh-shared.mjs';
export const name = 'cosyee-compact-limit';
export const inject = ['compaction', 'llm'];

export function apply(ctx) {
  if (!ctx.compaction || !ctx.llm) return;
  let sent;
  async function measure(session) {
    const config = session?.requestHeader?.()?.config;
    const { thresholdRatio, headroomTokens } = ctx.compaction.config ?? {};
    if (!config?.provider || !config.model || !(thresholdRatio > 0) || !(headroomTokens >= 0)) return;
    const info = await ctx.llm.resolveModelInfo(config.provider, config.model);
    const window = info?.context?.contextWindow;
    if (!(window > 0)) return;
    const compactAt = Math.floor(Math.min(window * thresholdRatio, window - (config.maxTokens ?? info.defaultMaxTokens ?? 0) - headroomTokens));
    const key = config.provider + '\\0' + config.model + '\\0' + compactAt;
    if (compactAt > 0 && key !== sent) {
      sent = key;
      report('limit', { compactAt });
    }
  }
  ctx.on('session/event', (session, event) => {
    if (event?.type === 'assistant/message') measure(session).catch(() => {});
  });
}
`;

/** 会话私有插件，返回要插入的条目。 */
export async function pluginEntries(dir: string, { pipe, shaping }: PluginOptions) {
  const sources = { turns, jobs: jobs(dir), 'compact-limit': limit, ...(shaping && { 'tool-result': result }) };
  await writeFile(path.join(dir, 'cosyee.dsh-shared.mjs'), shared(pipe), { mode: 0o600 });
  const entries = [];
  for (const [name, source] of Object.entries(sources)) {
    const file = path.join(dir, 'cosyee.dsh-' + name + '.mjs');
    await writeFile(file, source, { mode: 0o600 });
    entries.push({ id: 'cosyee-' + name, name: pathToFileURL(file).href });
  }
  return entries;
}
