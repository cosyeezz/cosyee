import type { AccountKind, StartLoginInput } from '@cosyee/shared';
import type { AccountSite, DriverProcess } from '../engine/contract.js';
import type { AccountEngine } from '../vm/accountProtocol.js';
import type { AccountApi, AccountRecord } from './database.js';
import type { GuestAttempt } from './guestLogin.js';
import type { AdapterLoginContext } from './types.js';
import { agyGuest } from './guestAgy.js';
import { dshGuest } from './guestDsh.js';
import { piGuest } from './guestPi.js';
import { codeBuddyGuest } from './guestCodeBuddy.js';
import { kiroGuest } from './guestKiro.js';
import { codexGuest } from './guestCodex.js';
import { claudeGuests } from './guestClaude.js';

export type ProbeOp = 'identity' | 'quota' | 'models' | 'test';
export type GuestAuthorization = {
  proc: DriverProcess; signal: AbortSignal;
  show(url: string, details: Omit<Parameters<AdapterLoginContext['onWaiting']>[0], 'url'>): void;
};
export type GuestMethod =
  | { login: 'browser'; url(output: string): string | null | undefined }
  | { login: 'interactive'; args?: string[]; metadata?: AccountApi; authorize(ctx: GuestAuthorization): Promise<void>; answer?(id: string, value: string): void }
  | { login: 'put'; verify?: boolean; write(tx: GuestAttempt, input: StartLoginInput, old?: AccountRecord): Promise<AccountApi & { endpointHash?: string }> };
export interface GuestEngine {
  engine: AccountEngine;
  home: string;
  sessions: readonly string[];
  probe: string;
  /** 引擎特有的探测结果只放行声明的字段；返回 undefined 表示无效。未声明的操作用通用格式。 */
  project?: Partial<Record<ProbeOp, (row: Record<string, unknown>) => Record<string, unknown> | undefined>>;
  site(source: NonNullable<AccountSite['guestAccount']>, api: boolean): AccountSite;
  hostIdentity(row: AccountRecord): string | null | undefined;
  method(input: StartLoginInput, old?: AccountRecord): GuestMethod & { piProvider?: string };
}
export const guestEngines: Partial<Record<AccountKind, GuestEngine>> = { ...claudeGuests, codex: codexGuest, agy: agyGuest, pi: piGuest, dsh: dshGuest, kiro: kiroGuest, codebuddy: codeBuddyGuest };

function projectProbe(kind: AccountKind, op: ProbeOp, value: unknown): Record<string, unknown> {
  const invalid = () => { throw new Error('虚拟机账号探测失败'); };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid();
  const row = value as Record<string, unknown>;
  const project = guestEngines[kind]?.project?.[op];
  if (project) return project(row) ?? invalid();
  if (op === 'identity') {
    if (row.loggedIn === false) return { loggedIn: false };
    if (row.loggedIn !== true) return invalid();
    if (kind === 'api') return { loggedIn: true };
    const { identityHash, authMode } = row;
    if (authMode !== undefined && authMode !== 'apiKey' && authMode !== 'chatgpt') return invalid();
    // API Key 没有账号身份，其余登录必须带摘要，缺了就无法核对是否同一账号。
    if (authMode === 'apiKey') return { loggedIn: true, authMode };
    if (typeof identityHash !== 'string' || !/^[a-f0-9]{64}$/.test(identityHash)) return invalid();
    return { loggedIn: true, ...(authMode && { authMode }), identityHash };
  }
  if (op === 'test') return row.ok === true ? { ok: true } : invalid();
  if (op === 'models') {
    const { models } = row;
    if (!Array.isArray(models) || models.length > 500 || !models.every(id => typeof id === 'string' && /^[\w.:/-]{1,160}$/.test(id))) return invalid();
    return { models };
  }
  const quota: Record<string, unknown> = {};
  for (const name of ['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet']) {
    if (!Object.hasOwn(row, name)) continue;
    const window = row[name];
    if (!window || typeof window !== 'object' || Array.isArray(window)) return invalid();
    const { utilization, resets_at } = window as Record<string, unknown>;
    if (typeof utilization !== 'number' || !Number.isFinite(utilization) || utilization < 0 || utilization > 100
      || typeof resets_at !== 'string' || resets_at.length !== 24 || new Date(resets_at).toISOString() !== resets_at) return invalid();
    quota[name] = { utilization, resets_at };
  }
  return quota;
}

export async function guestProbe(kind: AccountKind, operation: ProbeOp,
  spawn: (command: string, args: string[]) => Promise<DriverProcess>): Promise<Record<string, unknown>> {
  const declaration = guestEngines[kind];
  if (!declaration) throw new Error('引擎尚未接入虚拟机仓库');
  const proc = await spawn('/usr/local/bin/node', ['-e', declaration.probe, operation, kind]);
  proc.child.stderr?.resume();
  let text = '';
  const limit = 128 * 1024;
  let bytes = 0;
  proc.child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
    bytes += Buffer.byteLength(chunk);
    if (bytes <= limit) text += chunk;
  });
  try {
    const { code } = await proc.exited;
    if (code === 0 && bytes <= limit) return projectProbe(kind, operation, JSON.parse(text));
  } catch { /* Never propagate probe output. */ }
  throw new Error('虚拟机账号探测失败');
}
