import type { AccountKind, StartLoginInput } from '@cosyee/shared';
import type { AccountSite, DriverProcess } from '../engine/contract.js';
import type { AccountEngine } from '../vm/accountProtocol.js';
import type { AccountApi, AccountRecord } from './database.js';
import type { GuestAttempt } from './guestLogin.js';
import type { AdapterLoginContext } from './types.js';
import { kiroGuest } from './guestKiro.js';
import { codexGuest } from './guestCodex.js';
import { claudeGuests } from './guestClaude.js';

export type GuestAuthorization = {
  proc: DriverProcess; signal: AbortSignal;
  show(url: string, details: Omit<Parameters<AdapterLoginContext['onWaiting']>[0], 'url'>): void;
};
export type GuestMethod =
  | { login: 'browser'; url(output: string): string | null | undefined }
  | { login: 'interactive'; args?: string[]; metadata?: AccountApi; authorize(ctx: GuestAuthorization): Promise<void> }
  | { login: 'put'; write(tx: GuestAttempt, input: StartLoginInput, old?: AccountRecord): Promise<AccountApi & { endpointHash?: string }> };
export interface GuestEngine {
  engine: AccountEngine;
  home: string;
  sessions: readonly string[];
  probe: string;
  site(source: NonNullable<AccountSite['guestAccount']>, api: boolean): AccountSite;
  hostIdentity(row: AccountRecord): string | null | undefined;
  method(input: StartLoginInput): GuestMethod;
}
export const guestEngines: Partial<Record<AccountKind, GuestEngine>> = { ...claudeGuests, codex: codexGuest, kiro: kiroGuest };

export async function guestProbe(kind: AccountKind, operation: 'identity' | 'quota' | 'models' | 'test',
  spawn: (command: string, args: string[]) => Promise<DriverProcess>): Promise<Record<string, unknown>> {
  const declaration = guestEngines[kind];
  if (!declaration) throw new Error('引擎尚未接入虚拟机仓库');
  const proc = await spawn('/usr/local/bin/node', ['-e', declaration.probe, operation, kind]);
  proc.child.stderr?.resume();
  let text = '';
  proc.child.stdout?.setEncoding('utf8').on('data', (chunk: string) => { if (text.length < 128 * 1024) text += chunk; });
  try {
    const { code } = await proc.exited;
    if (code === 0 && text.length <= 128 * 1024) return JSON.parse(text);
  } catch { /* Never propagate probe output. */ }
  throw new Error('虚拟机账号探测失败');
}
