import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { closeSync, lstatSync, openSync, readSync } from 'node:fs';
import { mkdir, open, opendir, readFile, unlink } from 'node:fs/promises';
import { quotaRejected, type EngineModel, type QuotaWindow } from '@cosyee/shared';
import { fault, type DriverAccount, type DriverContext, type DriverMessage, type DriverStart } from '../../contract.js';
import { childEnv, locate, Rpc, type Cli, type Json } from '../codex/common/rpc.js';
import { expand, identityEnv, imageBlock, instructions, isUnattended, type Bridge } from '../codex/common/resources.js';

export function split(id: string) {
  const m = /^(.+)-(low|medium|high|xhigh|max)$/.exec(id);
  return { base: m?.[1] ?? id, effort: m?.[2] };
}

export function catalog(info: Json) {
  const current = info.models?.currentModelId;
  const models = new Map<string, EngineModel>();
  const available: Json[] = info.models?.availableModels ?? [];
  const choices = info.configOptions?.find((o: Json) => o.id === 'thought_level')?.options;
  for (const m of [...available, { modelId: current }]) {
    if (!m.modelId) continue;
    const { base, effort } = split(m.modelId);
    const model = models.get(base) ?? { id: base, label: m.name || base, efforts: [] as string[], isDefault: false, defaultEffort: undefined };
    if (effort && !model.efforts.includes(effort)) model.efforts.push(effort);
    if (m.modelId === current) {
      model.isDefault = true;
      model.defaultEffort = effort;
    }
    models.set(base, model);
  }
  for (const m of models.values()) {
    if (!m.efforts.length) m.efforts = choices?.map((o: Json) => o.value) ?? [];
    else m.efforts.sort((a, b) => levels.indexOf(a) - levels.indexOf(b));
  }
  return [...models.values()];
}

export const levels = ['low', 'medium', 'high', 'xhigh', 'max'];

type AgyLogKind = 'fallback' | 'unknown';
interface AgyLogState {
  file: string;
  offset: number;
  carry: string;
  decoder?: TextDecoder;
  reading?: boolean;
  fallback?: string;
  unknown?: string;
  listeners: Set<(line: string, kind: AgyLogKind) => void>;
}
const logStates = new WeakMap<Rpc, AgyLogState>();
const fallbackPattern = /Agent\s+"[^"]*"\s+not found[^\n]*falling back to default/i;
const unknownPattern = /unknown component:?\s*tool\s+"[^"]*"\s+not found in registry/i;

/** 把 Cosyee 侧阈值转换成 agy 的 AGY_CLI_AUTO_COMPACT_OVERRIDE；支持百分比数字及 80%、800K、0.5M 写法。 */
export function agyAutoCompactOverride(value?: number | string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0 || value > 100) throw fault('INVALID_ARGUMENT', 'Agy 自动压缩阈值不合法');
    return `${value}%`;
  }
  const text = value.trim();
  if (!/^(?:\d+(?:\.\d+)?%|\d+(?:\.\d+)?[KkMm])$/.test(text)) throw fault('INVALID_ARGUMENT', 'Agy 自动压缩阈值不合法');
  return text;
}

export async function spawnAgy(ctx: DriverContext, cli: Cli | undefined, a: DriverAccount, spec?: DriverStart, hook?: string,
  agent?: string, autoCompactThreshold?: number | string) {
  const sessionSpec = spec?.spec;
  const skipPermissions = Boolean(sessionSpec?.launch.skipPermissions);
  const override = agyAutoCompactOverride(autoCompactThreshold);
  // 每个进程都传 --log-file，落在 Cosyee 管理账号目录的 log 下；agy 的 fallback / unknown component 只写日志。
  const logFile = path.join(a.home, 'log', 'cosyee-acp-' + randomUUID() + '.log');
  await mkdir(path.dirname(logFile), { recursive: true });
  const args = ['acp', ...(skipPermissions ? ['--dangerously-skip-permissions'] : []), ...(agent ? ['--agent', agent] : []),
    '--gemini-dir', path.dirname(a.home), '--app-data-dir', path.basename(a.home), '--log-file', logFile];
  const rpc = new Rpc(ctx, await locate(ctx, 'agy', cli), args, spec?.cwd ?? ctx.workDir, {
    ...childEnv(a), AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
    AGY_CLI_AUTO_COMPACT_OVERRIDE: override,
    ...(sessionSpec && { ...identityEnv(sessionSpec), COSYEE_AGY_MAIN_HOOK: hook }),
  }, true);
  logStates.set(rpc, { file: logFile, offset: 0, carry: '', listeners: new Set() });
  return rpc;
}

/** agy 1.6.0 自定义 Agent 文件缺失/工具名非法时的回退日志。绝不带着默认全量工具继续运行。 */
export function agyUnknownComponentError(line: string) {
  const text = line.trim().replace(/\s+/g, ' ').slice(0, 200);
  return fault('UNSUPPORTED', 'Agy 自定义 Agent 工具名无效（unknown component）：' + text);
}

export function agyFallbackError(line: string) {
  if (/unknown component/i.test(line)) return agyUnknownComponentError(line);
  const text = line.trim().replace(/\s+/g, ' ').slice(0, 200);
  return fault('UNSUPPORTED', 'Agy 自定义 Agent 未加载（falling back to default），已拒绝以默认全量工具运行：' + text);
}

function logMatch(state: AgyLogState, line: string) {
  if (!state.fallback && fallbackPattern.test(line)) {
    state.fallback = line;
    for (const listener of state.listeners) listener(line, 'fallback');
  }
  if (!state.unknown && unknownPattern.test(line)) {
    state.unknown = line;
    for (const listener of state.listeners) listener(line, 'unknown');
  }
}

const logBlockSize = 256 * 1024;

function openLog(state: AgyLogState) {
  let st;
  try { st = lstatSync(state.file); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  if (st && !st.isFile()) throw new Error('Agy 日志不是普通文件');
  const end = st?.size ?? 0;
  if (end < state.offset) {
    state.offset = 0;
    state.carry = '';
    state.decoder = undefined;
  }
  if (end === state.offset) return;
  const buffer = Buffer.allocUnsafe(Math.min(end - state.offset, logBlockSize));
  return { end, buffer, fd: openSync(state.file, 'r') };
}

function readLogBlock(state: AgyLogState, log: NonNullable<ReturnType<typeof openLog>>) {
  const { fd, end, buffer } = log;
  const length = Math.min(end - state.offset, buffer.length);
  const read = readSync(fd, buffer, 0, length, state.offset);
  if (read <= 0) throw new Error('Agy 日志提前结束');
  state.offset += read;
  const decoder = state.decoder ??= new TextDecoder();
  const text = state.carry + decoder.decode(buffer.subarray(0, read), { stream: true });
  const lines = text.split('\n');
  const tail = lines.pop() ?? '';
  state.carry = tail.slice(-8192);
  for (const line of lines) logMatch(state, line);
  if (tail) logMatch(state, tail);
}

/** 工作会话和定时轮询每次至多读取一块。主动检查期间共用同一游标，避免重入。 */
function scanLog(rpc: Rpc) {
  const state = logStates.get(rpc);
  if (!state || state.reading) return;
  state.reading = true;
  try {
    const log = openLog(state);
    if (log) {
      try { readLogBlock(state, log); } finally { closeSync(log.fd); }
    }
  } catch { /* 轮询维持原有容错，临时进程在关键回包处另行核验。 */ }
  finally { state.reading = false; }
}

/** 监听日志与 stderr 中的 agent fallback / unknown component 文本；返回清理函数。 */
export function watchAgyFallback(rpc: Rpc, onHit: (line: string, kind: AgyLogKind) => void) {
  const stream = rpc.proc.child.stderr;
  let buffer = '';
  let fallbackSeen = false;
  let unknownSeen = false;
  const notify = (line: string, kind: AgyLogKind) => {
    if (kind === 'fallback') { if (fallbackSeen) return; fallbackSeen = true; }
    else { if (unknownSeen) return; unknownSeen = true; }
    onHit(line, kind);
  };
  const feed = (line: string) => {
    if (!fallbackSeen && fallbackPattern.test(line)) notify(line, 'fallback');
    if (!unknownSeen && unknownPattern.test(line)) notify(line, 'unknown');
  };
  const listener = (chunk: Buffer | string) => {
    buffer = (buffer + String(chunk)).slice(-16384);
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) feed(line);
    if (buffer) feed(buffer);
  };
  stream?.on('data', listener);
  const state = logStates.get(rpc);
  if (state) state.listeners.add(notify);
  const timer = setInterval(() => scanLog(rpc), 50);
  timer.unref?.();
  scanLog(rpc);
  return () => {
    clearInterval(timer);
    stream?.off?.('data', listener);
    state?.listeners.delete(notify);
  };
}

export function agyLogFallback(rpc: Rpc) {
  scanLog(rpc);
  return logStates.get(rpc)?.fallback;
}

export function agyLogUnknown(rpc: Rpc) {
  scanLog(rpc);
  return logStates.get(rpc)?.unknown;
}

function logFault(state?: AgyLogState) {
  if (state?.fallback) return agyFallbackError(state.fallback);
  if (state?.unknown) return agyUnknownComponentError(state.unknown);
  return undefined;
}

export function agyLogFault(rpc: Rpc) {
  scanLog(rpc);
  return logFault(logStates.get(rpc));
}

/** 仅供临时回放/摘要使用。固定本次可见终点，短读按实际字节推进，块间让出事件循环。 */
export async function pendingAgyLogFault(rpc: Rpc, interrupted: () => boolean) {
  const state = logStates.get(rpc);
  if (!state) return;
  if (state.reading) return fault('ENGINE_UNAVAILABLE', 'Agy 临时日志正在读取');
  state.reading = true;
  try {
    const log = openLog(state);
    if (log) {
      try {
        for (; state.offset < log.end && !interrupted();) {
          readLogBlock(state, log);
          if (state.fallback || state.unknown || state.offset === log.end) break;
          await new Promise<void>(resolve => setImmediate(resolve));
        }
      } finally { closeSync(log.fd); }
    }
  } catch {
    return logFault(state) ?? fault('ENGINE_UNAVAILABLE', 'Agy 临时日志读取失败');
  } finally { state.reading = false; }
  return logFault(state);
}

export async function cleanupAgyLog(rpc: Rpc) {
  const state = logStates.get(rpc);
  if (!state) return;
  logStates.delete(rpc);
  await unlink(state.file).catch(() => {});
}

export function fallbackRace<T>(work: Promise<T>, fallback: Promise<never>): Promise<T> {
  return Promise.race([work, fallback]);
}

export async function initialize(rpc: Rpc, cwd: string, spec?: DriverStart, bridge?: Bridge) {
  const interactive = spec && !isUnattended(spec);
  await rpc.call('initialize', { protocolVersion: 1, clientCapabilities: interactive ? { elicitation: { form: true } } : {} }, 10000);
  return load(rpc, cwd, spec, bridge?.url);
}

export function load(rpc: Rpc, cwd: string, spec?: DriverStart, url?: string) {
  const mcpServers: Json[] = [];
  if (url) mcpServers.push({ name: 'cosyee', type: 'http', url, headers: [] });
  const pairs = (kv?: Record<string, string>) => Object.entries(kv ?? {}).map(([name, value]) => ({ name, value }));
  for (const s of spec?.resources.mcp ?? []) {
    mcpServers.push(s.transport === 'stdio' ? { name: s.name, command: s.command, args: s.args ?? [], env: pairs(s.env) } :
      { name: s.name, type: s.transport, url: s.url, headers: pairs(s.headers) });
  }
  const sessionSpec = spec?.spec;
  const append = spec && [sessionSpec?.launch.taskDirective && 'Execute the assigned task directly using the available tools.',
    instructions(spec)].filter(Boolean).join('\n\n');
  return rpc.call(spec?.native ? 'session/load' : 'session/new', {
    sessionId: spec?.native?.id, cwd, mcpServers, ...(spec && { _meta: { antigravity: { systemPrompt: { append } } } }),
  }, spec ? 180000 : 10000);
}

export async function blocks(spec: DriverStart, messages: DriverMessage[]) {
  const prompt: Json[] = [];
  for (const m of messages) {
    for (const b of await expand(spec, m.content)) {
      if (b.type === 'image') { prompt.push(await imageBlock(b, spec.cwd)); continue; }
      const text = b.type === 'file' ? '@"' + b.path + '"' : b.text;
      let pos = 0;
      for (const match of text.matchAll(/@"([^"]+\.(png|jpe?g|gif|webp))"/gi)) {
        if (match.index > pos) prompt.push({ type: 'text', text: text.slice(pos, match.index) });
        prompt.push(await imageBlock({ type: 'image', path: match[1] }, spec.cwd));
        pos = match.index + match[0].length;
      }
      if (!pos || pos < text.length) prompt.push({ type: 'text', text: text.slice(pos) });
    }
  }
  return prompt;
}

export async function quota(ctx: DriverContext, a: DriverAccount, rpc: Rpc, signal?: AbortSignal): Promise<QuotaWindow[] | null> {
  signal?.throwIfAborted();
  const dir = path.join(a.home, 'log');
  try {
    let name = '';
    for await (const file of await opendir(dir)) {
      if (file.isFile() && file.name.startsWith('acp-server-') && file.name.endsWith('-' + rpc.proc.pid + '.log') &&
        file.name > name) name = file.name;
    }
    if (!name || rpc.closed) return null;
    const f = await open(path.join(dir, name), 'r');
    const data = Buffer.alloc(128 * 1024);
    try { await f.read(data, 0, data.length, 0); } finally { await f.close(); }
    const port = Number(/listening on random port at (\d{2,5}) for HTTP\b/.exec(data.toString())?.[1]);
    if (!port || port > 65535 || rpc.closed) return null;
    const daemon = JSON.parse(await readFile(path.join(a.home, 'daemon', 'cli_' + port + '.json'), 'utf8')) as Json;
    const csrfToken = daemon?.pid === rpc.proc.pid && daemon?.httpPort === port && typeof daemon?.csrfToken === 'string'
      ? daemon.csrfToken.trim()
      : '';
    if (!csrfToken || rpc.closed) return null;
    const res = await ctx.fetch('http://127.0.0.1:' + port + '/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-codeium-csrf-token': csrfToken,
      },
      body: JSON.stringify({ metadata: { ideName: 'antigravity', extensionName: 'antigravity', locale: 'en' } }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(4000)]) : AbortSignal.timeout(4000), redirect: 'error',
    });
    if (!res.ok || rpc.closed) return null;
    const windows: QuotaWindow[] = [];
    const groups = (await res.json() as Json).response?.groups ?? [];
    if (!Array.isArray(groups)) return null;
    for (const g of groups.slice(0, 32)) for (const b of Array.isArray(g?.buckets) ? g.buckets.slice(0, 16) : []) {
      const group = g.displayName ?? '模型';
      const window = b?.window || b?.bucketId;
      if (typeof group !== 'string' || !/^[\p{L}\p{N} ._·+,:()&/-]{1,80}$/u.test(group)
        || typeof window !== 'string' || !/^[\w -]{1,64}$/.test(window)
        || group.includes(csrfToken) || window.includes(csrfToken)) continue;
      const resetsAt = Date.parse(b.resetTime);
      windows.push({ id: group + '.' + window, label: group + ' ' + window, ...(quotaRejected(b) && { rejected: true }),
        usedPercent: Number.isFinite(b.remainingFraction) ? Math.max(0, Math.min(100, Math.round((1 - b.remainingFraction) * 100))) : null,
        resetsAt: Number.isFinite(resetsAt) ? resetsAt : undefined });
    }
    return windows.length ? windows : null;
  } catch (e) {
    if ((e as { code?: string }).code === 'EGRESS_BLOCKED') throw e;
    return null;
  }
}

export function responseError(text: string) {
  if (/^(?:⚠️?\s*)?(?:Individual|Third-party) quota reached/i.test(text.trim())) {
    const span = /Resets in\s+([0-9hms ]+)/i.exec(text)?.[1];
    const seconds = [...(span ?? '').matchAll(/(\d+)\s*([hms])/gi)].reduce((total, m) =>
      total + Number(m[1]) * ({ h: 3600, m: 60, s: 1 }[m[2].toLowerCase()] ?? 0), 0);
    return fault('QUOTA_EXCEEDED', 'Antigravity 额度已用完', { retryable: true,
      retryAt: seconds ? Date.now() + seconds * 1000 : undefined });
  }
  if (/^(?:⚠️?\s*)?This service has been disabled in this account/i.test(text.trim())) return fault('ACCOUNT_UNAVAILABLE', '账号已停用');
  if (/(?:^|\n)\s*⚠️?\s*[A-Z_]+ \(code \d{3}\):[^\n]*$/.test(text.trimEnd())) return fault('ENGINE_UNAVAILABLE', 'Antigravity 上游请求失败', { retryable: true });
}
const MODEL_NOT_READY = /^(?:⚠️?\s*)?(?:failed to construct executor:\s*(?:unknown model key MODEL_PLACEHOLDER_M\d+:\s*model not found|plan model not specified\b.*)|plan model not specified)$/i;

export function agyModelNotReady(text: string): boolean {
  const lines = text.trim().split('\n').map(line => line.trim()).filter(Boolean);
  return lines.length > 0 && lines.every(line => MODEL_NOT_READY.test(line));
}

export function agyModelNotReadyPrefix(text: string): boolean {
  const start = text.trimStart().replace(/^⚠️?\s*/, '').slice(0, 'failed to construct executor'.length).toLowerCase();
  return ['failed to construct executor', 'plan model not specified'].some(
    prefix => prefix.startsWith(start) || start.startsWith(prefix),
  );
}
