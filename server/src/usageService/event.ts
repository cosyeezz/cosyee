import { ledgerPolicy } from '../../../shared/src/protocol.ts';
import type { LedgerRequest, UnknownAmount } from '../ledger/sink.js';
import { hash } from 'node:crypto';
import { encode } from './encode.ts';
import { labelText, modelName } from './model.ts';
import { content, type UsageEvent, type Value } from './v1.ts';

/** 新账本里一笔请求的规范形式：字段齐全、标识符合规，与 UsageEvent 可以互相还原。 */
export type Fact = Required<Omit<LedgerRequest, 'credits' | 'usd'>> & Pick<LedgerRequest, 'credits' | 'usd'>;

/** 数据库里没有账号的旧记录。空串不是合规标识符。 */
const noAccount = 'none:account';

export function identifier(value: string) {
  return /^[\w.:/@+-]{1,160}$/.test(value) && !/^(sk-|bearer)/i.test(value);
}
const hashed = (text: string) => `hashed:${hash('sha256', text, 'hex')}`;
// 保留哈希前缀，避免原始 id 恰好等于另一个 id 的替代键。
const kept = (text: string, allowed: (text: string) => boolean) => allowed(text) && !text.startsWith('hashed:') ? text : hashed(text);
export const safeId = (text: string) => kept(text, identifier);
const whole = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
/** 最终值里的 0 要留下，用来下修之前的值。 */
const amount = (n: unknown, final: boolean) => typeof n === 'number' && Number.isFinite(n) && (n > 0 || (final && n === 0)) ? n : undefined;

export const amounts = {
  input: ['input'], write: ['create5m', 'create1h'], read: ['read'], output: ['output'], reasoning: ['reasoning'],
} as const satisfies Record<UnknownAmount, readonly (keyof LedgerRequest)[]>;
const unknownNames = Object.keys(amounts) as UnknownAmount[];

/** 有数值就不是未知。 */
export function keepUnknown(r: Pick<LedgerRequest, 'input' | 'create5m' | 'create1h' | 'read' | 'output' | 'reasoning'>,
    names: Iterable<UnknownAmount>) {
  const wanted = new Set(names);
  return unknownNames.filter(name => wanted.has(name) && amounts[name].every(field => !r[field]));
}

/** 这些后端不报的量，旧采集一律写 0。 */
function unreported(r: Fact): UnknownAmount[] {
  const missing = ledgerPolicy(r.backend)?.missing;
  if (missing === 'write' || missing === 'reasoning') return [missing];
  if (missing === 'creditsOnly' && r.credits && !(r.input || r.create5m || r.create1h || r.read || r.output || r.reasoning)) return unknownNames;
  return [];
}

export function toFact(r: LedgerRequest): Fact {
  const estimated = r.estimated === true;
  const fact: Fact = {
    backend: r.backend, id: safeId(r.id), at: Math.trunc(r.at),
    account: r.account ? safeId(r.account) : '', accountKind: r.accountKind,
    session: r.session ? safeId(r.session) : null, layer: r.layer,
    agent: r.agent ? kept(r.agent, labelText) : null,
    toolUseId: r.toolUseId ? safeId(r.toolUseId) : null,
    model: r.model ? kept(r.model, modelName) : null,
    effort: r.effort ? safeId(r.effort) : null,
    input: whole(r.input), create5m: whole(r.create5m), create1h: whole(r.create1h),
    read: whole(r.read), output: whole(r.output), reasoning: whole(r.reasoning),
    fast: r.fast === true, usGeo: r.usGeo === true, estimated, allocated: estimated && r.allocated === true,
    final: !estimated && r.final === true, unknown: [],
  };
  const credits = amount(r.credits, fact.final), usd = amount(r.usd, fact.final);
  if (credits !== undefined) fact.credits = credits;
  // 实际花费放不下更大的数，这种值也不可能是真的。
  if (usd !== undefined && usd < 1e8) fact.usd = usd;
  fact.unknown = keepUnknown(fact, [...r.unknown ?? [], ...unreported(fact)]);
  return fact;
}

const named = ['id', 'account', 'session', 'agent', 'toolUseId', 'model', 'effort'] as const;
const secret = /(^|[^a-z0-9])(sk-|bearer)/i;

/** 被换成摘要的标识及其原文，供读取端还原。像密钥的和过长的不留原文，记为 null。 */
export function aliases(r: LedgerRequest, fact: Fact) {
  const list: [string, string | null][] = [];
  for (const name of named) {
    const raw = r[name], key = fact[name];
    if (raw && key && raw !== key) list.push([key, secret.test(raw) || raw.length > 1024 ? null : raw]);
  }
  return list;
}

// 128 位足够区分，写入量少一半。
const short = (text: string) => hash('sha256', text, 'hex').slice(0, 32);

/**
 * 按内容和版本编号，同一内容重放得到同一编号。
 * 时间前缀让先后写入的编号相邻：纯随机编号每笔都会弄脏不同的索引页，落盘慢两倍多。
 */
export function numbered(e: UsageEvent): UsageEvent {
  // fingerprint 与 content 逐字相同，只是更快；编不了的走通用路径。
  const text = encode(e)?.fingerprint ?? content(e);
  return { ...e, eventId: `${e.occurredAt.toString(16).padStart(12, '0')}-${short(text)}` };
}

/** eventId 待填，提交前用 numbered 补上。 */
export function toEvent(r: Fact, revision: number): UsageEvent {
  const requestId = short(JSON.stringify([r.backend, r.id]));
  const quality = r.estimated ? (r.allocated ? 'allocated' : 'estimated') : 'reported';
  const missing = new Set(r.unknown);
  const write = r.create5m + r.create1h;
  const values: [string, number, UnknownAmount?][] = [
    ['input', r.input + r.read + write, 'input'], ['ordinary', r.input, 'input'],
    ['write', write, 'write'], ['write5m', r.create5m, 'write'], ['write1h', r.create1h, 'write'],
    ['read', r.read, 'read'], ['output', r.output, 'output'], ['reasoning', r.reasoning, 'reasoning'],
  ];
  if (r.credits !== undefined) values.push(['credits', r.credits]);
  // 各项数值已在 measures 里，raw 只记那里放不下的。
  const raw: Record<string, number> = {};
  const measures: Record<string, Value> = {};
  let known = false;
  for (const [name, value, group] of values) {
    if (group && missing.has(group)) { measures[name] = { value: null, quality: 'unknown' }; continue; }
    measures[name] = { value, quality };
    known = true;
  }
  if (r.final) raw.final = 1;
  if (r.usd !== undefined) raw.usd = r.usd;
  // 一个量都没有时，质量没有别处可记。
  if (!known && r.estimated) raw[r.allocated ? 'allocated' : 'estimated'] = 1;
  return {
    v: 1, eventId: requestId, requestId, logicalId: requestId, attempt: 1, revision,
    occurredAt: r.at, source: 'ledger', normalizer: 'ledger.v2', identity: 'provider',
    provider: { namespace: r.backend, key: r.id }, grain: 'request', status: 'success',
    execution: {
      machine: 'local', node: 'local', engine: r.backend, account: r.account || noAccount, accountType: r.accountKind,
      purpose: r.layer,
      ...(r.session && { session: r.session }), ...(r.agent && { agent: r.agent }),
      ...(r.toolUseId && { tool: r.toolUseId }), ...(r.model && { model: r.model }),
      ...(r.effort && { effort: r.effort }), ...(r.fast && { tier: 'fast' }), ...(r.usGeo && { region: 'us' }),
    },
    raw, measures,
    // 订阅账号自报的美元是折算值，不是实际扣款。
    ...(r.usd !== undefined && r.accountKind === 'api' && !r.estimated
      && { actual: { amount: r.usd.toFixed(9), currency: 'USD' } }),
  };
}

/** 不是按后端请求号记的账返回 null。 */
export function factOf(e: UsageEvent): Fact | null {
  if (e.identity !== 'provider' || !e.provider || e.grain !== 'request' || e.source !== 'ledger') return null;
  const { execution: x, measures: m, raw } = e;
  const n = (name: keyof typeof m) => m[name]?.value ?? 0;
  const quality = Object.values(m).find(v => v.value !== null)?.quality
    ?? (raw.allocated ? 'allocated' : raw.estimated ? 'estimated' : 'reported');
  const fact: Fact = {
    backend: e.provider.namespace as Fact['backend'], id: e.provider.key, at: e.occurredAt,
    account: x.account === noAccount ? '' : x.account, accountKind: x.accountType as Fact['accountKind'],
    session: x.session ?? null, layer: x.purpose as Fact['layer'], agent: x.agent ?? null, toolUseId: x.tool ?? null,
    model: x.model ?? null, effort: x.effort ?? null,
    input: n('ordinary'), create5m: n('write5m'), create1h: n('write1h'), read: n('read'),
    output: n('output'), reasoning: n('reasoning'),
    fast: x.tier === 'fast', usGeo: x.region === 'us',
    estimated: quality === 'estimated' || quality === 'allocated', allocated: quality === 'allocated',
    final: raw.final === 1, unknown: [],
  };
  if (m.credits?.value != null) fact.credits = m.credits.value;
  if (raw.usd !== undefined) fact.usd = raw.usd;
  fact.unknown = unknownNames.filter(name => m[name === 'input' ? 'ordinary' : name]?.quality === 'unknown');
  return fact;
}
