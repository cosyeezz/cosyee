import path from 'node:path';
import { open, opendir } from 'node:fs/promises';
import type { EngineModel, QuotaWindow } from '@cosyee/shared';
import { fault, type DriverAccount, type DriverContext, type DriverMessage, type DriverStart } from '../../contract.js';
import { childEnv, locate, Rpc, type Cli, type Json } from '../codex/common/rpc.js';
import { caller, expand, imageBlock, instructions, isUnattended, type Bridge } from '../codex/common/resources.js';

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

export async function spawnAgy(ctx: DriverContext, cli: Cli | undefined, a: DriverAccount, spec?: DriverStart, hook?: string) {
  const delegate = spec?.kind === 'delegate';
  const args = ['acp', ...(delegate ? ['--dangerously-skip-permissions'] : []),
    '--gemini-dir', path.dirname(a.home), '--app-data-dir', path.basename(a.home)];
  return new Rpc(ctx, await locate(ctx, 'agy', cli), args, spec?.cwd ?? ctx.workDir, {
    ...childEnv(a), AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1', AGY_CLI_AUTO_COMPACT_OVERRIDE: '95%',
    ...(spec && { COSYEE_SESSION_ID: spec.sessionId, COSYEE_BROWSER_CALLER: caller(spec.sessionId),
      COSYEE_AGY_MAIN_HOOK: hook, ...(delegate && { COSYEE_TASK_ID: spec.sessionId }) }),
  }, true);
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
  const append = spec && [spec.kind === 'delegate' && 'Execute the assigned task directly using the available tools.',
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

export async function quota(ctx: DriverContext, a: DriverAccount, rpc: Rpc): Promise<QuotaWindow[] | null> {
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
    const res = await ctx.fetch('http://127.0.0.1:' + port + '/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1' },
      body: JSON.stringify({ metadata: { ideName: 'antigravity', extensionName: 'antigravity', locale: 'en' } }),
      signal: AbortSignal.timeout(4000), redirect: 'error',
    });
    if (!res.ok || rpc.closed) return null;
    const windows: QuotaWindow[] = [];
    const groups = (await res.json() as Json).response?.groups ?? [];
    for (const g of groups) for (const b of g.buckets ?? []) {
      const group = g.displayName ?? '模型';
      const window = b.window || b.bucketId;
      const resetsAt = Date.parse(b.resetTime);
      windows.push({ id: group + '.' + window, label: group + ' ' + window,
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
