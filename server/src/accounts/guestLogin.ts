import { familyOfKind, type AccountKind, type StartLoginInput } from '@cosyee/shared';
import type { AccountDatabase, AccountApi, GuestLoginMetadata } from './database.js';
import { guestEngines } from './guestEngines.js';
import type { GuestStore } from './guestStore.js';
import type { VmLogin } from './index.js';
import type { AdapterLoginContext, AdapterLoginHandle, AdapterLoginOutcome } from './types.js';

export interface GuestLoginServices { store(vmId: string): GuestStore; login(kind: AccountKind): VmLogin }
export type GuestAttempt = Awaited<ReturnType<GuestStore['begin']>>;
export type GuestOutcome = Pick<AdapterLoginOutcome, 'sameIdentity' | 'identityHash' | 'canCompareIdentity' | 'label' | 'previousIdentityHash' | 'afterCommit'> & {
  publish(label: string, origin?: GuestLoginMetadata['origin']): Promise<void>;
};
export type FlowOutcome = GuestOutcome | AdapterLoginOutcome;
export type FlowHandle = Omit<AdapterLoginHandle, 'done'> & { done: Promise<FlowOutcome> };

export async function guestLogin(login: VmLogin, db: AccountDatabase, tx: GuestAttempt, input: StartLoginInput,
  id: string, flowId: string, signal: AbortSignal, waiting: AdapterLoginContext['onWaiting']): Promise<FlowHandle> {
  const family = familyOfKind(input.kind), old = db.get({ family, id });
  const declaration = guestEngines[input.kind]!;
  const method = declaration.method(input, old ?? undefined);
  if (old?.guest && (old.api?.kind === 'api') !== (method.login === 'put')) throw new Error('重新登录不能切换认证类型');
  function outcome(identityHash: string | null, api?: AccountApi): GuestOutcome {
    return {
      label: old?.label, identityHash: api ? null : identityHash, canCompareIdentity: !api && !!identityHash,
      sameIdentity: candidate => {
        const row = db.get({ family, id: candidate });
        if (api || !row || !identityHash || row.api && row.api.kind !== 'kiro') return false;
        return (row.place === 'vm' ? row.identityHash : declaration.hostIdentity(row)) === identityHash;
      },
      publish: async (label, origin) => {
        if (input.kind === 'codebuddy' && old && db.hasCodeBuddyReference(id) && old.identityHash !== identityHash)
          throw new Error('该账号已被主账号引用，请使用原身份重新登录');
        return tx.commit({ label, identityHash: identityHash ?? undefined, origin, piProvider: method.piProvider,
          api: method.login === 'interactive' && method.metadata ? method.metadata : api });
      },
    };
  }
  if (method.login === 'put') {
    return { done: method.write(tx, input, old ?? undefined).then(async api => {
      signal.throwIfAborted();
      if (method.verify && (await login.profile(id))?.loggedIn !== true) throw new Error('虚拟机验证 API Key 失败');
      return outcome(api.endpointHash ?? null, api);
    }), cancel() {} };
  }
  const proc = await login.start(id, signal, method.login === 'interactive' ? method.args : undefined);
  const cancel = async () => { await proc.stop().catch(() => {}); };
  if (signal.aborted) { await cancel(); await proc.exited; signal.throwIfAborted(); }
  let page: string | null = null, output = '';
  const done = (async () => {
    let shown: ReturnType<VmLogin['page']>;
    try { shown = login.page({ accountId: id, flowId, label: input.label || old?.label || id, page: () => page }); }
    catch { await cancel(); throw new Error('无法打开虚拟机登录页面'); }
    proc.child.stdin?.on('error', () => {});
    try {
      if (method.login === 'interactive') {
        await method.authorize({ proc, signal, show(url, details) {
          if (!signal.aborted) { page = url; waiting({ ...details, url: shown.url }); }
        } });
      } else {
        const read = (chunk: Buffer) => {
          if (page || signal.aborted || output.length >= 16384) return;
          output += chunk.toString().slice(0, 16384 - output.length);
          page = method.url(output) ?? null;
          if (page) waiting({ url: shown.url, authCode: 'optional' });
        };
        proc.child.stdout?.on('data', read);
        proc.child.stderr?.on('data', read);
        if ((await proc.exited).code !== 0) throw new Error();
      }
      signal.throwIfAborted();
      const hash = (await login.profile(id))?.identityHash;
      if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) throw new Error();
      return outcome(hash);
    } catch { await cancel(); throw new Error('虚拟机登录失败'); }
    finally { await shown.end().catch(() => {}); }
  })();
  if (method.login === 'interactive') return { done, cancel, submitAnswer: method.answer && (value => {
    const answer = value as { promptId?: string; value?: string };
    method.answer!(answer?.promptId ?? '', answer?.value ?? '');
  }) };
  return { done, cancel, submitCode(code) {
    if (!code.trim() || /[\r\n\0]/.test(code) || code.length > 2000 || !proc.child.stdin?.writable) throw new Error('授权码无效');
    proc.child.stdin.write(code.trim() + '\n');
  } };
}
