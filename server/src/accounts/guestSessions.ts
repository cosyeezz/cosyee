import path from 'node:path';
import { ACCOUNT_KIND_ENGINE, type MainEngineId } from '@cosyee/shared';
import { fault, type AccountSite } from '../engine/contract.js';
import { accountAuth, type GuestAccount } from '../vm/accountProtocol.js';
import { initialVmPlace, vmAccountRoot } from './isolated.js';

/** Host readers may only use this root for session data, never as a CLI home. */
function validate(ref: { engine: string; accountId: string }): asserts ref is GuestAccount {
  if (!Object.hasOwn(accountAuth, ref.engine)) throw fault('ACCOUNT_UNAVAILABLE', '未知账号引擎');
}
export function guestSessionRoot(ref: { engine: string; accountId: string }) {
  validate(ref);
  const { engine, accountId } = ref;
  const root = path.join(vmAccountRoot(engine), accountId);
  if (path.basename(root) !== accountId || !initialVmPlace(engine, root)) throw fault('ACCOUNT_UNAVAILABLE', '会话目录无效');
  return root;
}

export async function guestSessionMounts(ref: { engine: string; accountId: string }) {
  validate(ref);
  const { guestEngines } = await import('./guestEngines.js');
  const declaration = guestEngines[ref.engine];
  if (!declaration || declaration.engine !== ref.engine) throw fault('ACCOUNT_UNAVAILABLE', '虚拟机账号不可用');
  const root = guestSessionRoot(ref);
  return declaration.sessions.map(name => {
    if (!(ref.engine === 'codebuddy' && name === '.codebuddy/projects') && !/^[\w.-]+$/.test(name) || name === '.' || name === '..' || accountAuth[ref.engine].files.some(file =>
      file.split('/')[0]!.toLowerCase() === name.toLowerCase())) throw fault('ACCOUNT_UNAVAILABLE', '会话目录无效');
    return { host: path.join(root, name), guest: `${declaration.home}/${name}`, mode: 'rw' as const, create: true };
  });
}

export async function guestRuntimeSite(type: MainEngineId, id: string, source: GuestAccount, api: boolean, sandbox: boolean): Promise<AccountSite> {
  const { guestEngines } = await import('./guestEngines.js');
  const declaration = guestEngines[source.engine];
  if (!sandbox || !declaration || ACCOUNT_KIND_ENGINE[source.engine] !== type || source.accountId !== id)
    throw fault('ACCOUNT_UNAVAILABLE', '虚拟机账号不可用');
  const ref = { engine: source.engine, accountId: id };
  const site = declaration.site(ref, api);
  site.mounts.push(...await guestSessionMounts(ref));
  return site;
}
