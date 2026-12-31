import type { StartLoginInput } from '@cosyee/shared';
import { claudeIdentityHash } from '../account.js';
import { normalizeApiKey, normalizeBaseUrl } from './api-config.js';
import type { AccountDatabase, AccountApi } from './database.js';
import { guestEngines } from './guestEngines.js';
import type { GuestStore } from './guestStore.js';
import { findLoginUrl, stripAnsi, type VmLogin } from './index.js';
import type { AdapterLoginContext, AdapterLoginHandle, AdapterLoginOutcome } from './types.js';

export interface GuestLoginServices { store(vmId: string): GuestStore; login: VmLogin }
export type GuestAttempt = Awaited<ReturnType<GuestStore['begin']>>;
export type GuestOutcome = Pick<AdapterLoginOutcome, 'sameIdentity' | 'identityHash' | 'canCompareIdentity' | 'label' | 'previousIdentityHash' | 'afterCommit'> & {
  publish(label: string): Promise<void>;
};
export type FlowOutcome = GuestOutcome | AdapterLoginOutcome;
export type FlowHandle = Omit<AdapterLoginHandle, 'done'> & { done: Promise<FlowOutcome> };

export async function guestLogin(login: VmLogin, db: AccountDatabase, tx: GuestAttempt, input: StartLoginInput,
  id: string, flowId: string, signal: AbortSignal, waiting: AdapterLoginContext['onWaiting']): Promise<FlowHandle> {
  const old = db.get({ family: 'claude', id });
  const declaration = guestEngines[input.kind]!;
  function outcome(identityHash: string | null, api?: AccountApi): GuestOutcome {
    return {
      label: old?.label, identityHash, canCompareIdentity: !!identityHash,
      sameIdentity: candidate => {
        const row = db.get({ family: 'claude', id: candidate });
        if (!row || !identityHash || row.api) return false;
        if (row.place === 'vm') return row.identityHash === identityHash;
        return (candidate === 'default' || !!row.dir) && claudeIdentityHash(row.dir) === identityHash;
      },
      publish: label => tx.commit({ label, identityHash: identityHash ?? undefined, api }),
    };
  }
  if (declaration.login === 'put') {
    const done = (async () => {
      const apiKey = normalizeApiKey(input.apiKey);
      if (!apiKey) {
        if (input.apiKey?.trim() || !old?.guest || old.api?.kind !== 'api') throw new Error('请填写有效的 API Key');
        if (input.baseUrl !== undefined && normalizeBaseUrl(input.baseUrl) !== (old.api.origin ?? '')) throw new Error('修改接口地址时请重新填写 API Key');
        return outcome(null, old.api);
      }
      const baseUrl = normalizeBaseUrl(input.baseUrl ?? old?.api?.origin);
      if (baseUrl === null || baseUrl && (new URL(baseUrl).username || new URL(baseUrl).password)) throw new Error('接口地址无效');
      const authType = (input.extra?.authType ?? old?.api?.authType) === 'authToken' ? 'authToken' : 'apiKey';
      const bytes = Buffer.from(JSON.stringify({ apiKey, baseUrl, authType }));
      try { await tx.put(declaration.auth.put[0]!, bytes); } finally { bytes.fill(0); }
      return outcome(null, { ...old?.api, kind: 'api', origin: baseUrl, authType });
    })();
    return { done, cancel() {} };
  }
  const proc = await login.start(id, signal);
  const cancel = async () => { await proc.stop().catch(() => {}); };
  if (signal.aborted) { await cancel(); signal.throwIfAborted(); }
  let page: string | null = null, output = '';
  const done = (async () => {
    let shown: ReturnType<VmLogin['page']>;
    try { shown = login.page({ accountId: id, flowId, label: input.label || old?.label || id, page: () => page }); }
    catch { await cancel(); throw new Error('无法打开虚拟机登录页面'); }
    const read = (chunk: Buffer) => {
      if (page || signal.aborted || output.length >= 16384) return;
      output += chunk.toString().slice(0, 16384 - output.length);
      page = findLoginUrl(stripAnsi(output)) ?? findLoginUrl(output);
      if (page) waiting({ url: shown.url, authCode: 'optional' });
    };
    proc.child.stdin?.on('error', () => {});
    proc.child.stdout?.on('data', read);
    proc.child.stderr?.on('data', read);
    try {
      if ((await proc.exited).code !== 0) throw new Error('虚拟机登录失败');
      signal.throwIfAborted();
      const hash = (await login.profile(id))?.identityHash;
      if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) throw new Error('无法确认登录身份');
      return outcome(hash);
    } finally { await shown.end().catch(() => {}); }
  })();
  return { done, cancel, submitCode(code) {
    if (!code.trim() || /[\r\n\0]/.test(code) || code.length > 2000 || !proc.child.stdin?.writable) throw new Error('授权码无效');
    proc.child.stdin.write(code.trim() + '\n');
  } };
}
