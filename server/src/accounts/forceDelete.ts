import { setTimeout as delay } from 'node:timers/promises';
import { ACCOUNT_KIND_ENGINE, familyForBackend, type AccountPurgeRequest, type AccountRef } from '@cosyee/shared';
import { HttpError } from '../workspaces.js';
import { accountUseCount, assertAccountAvailable } from './account-purge.js';
import type { AccountDatabase } from './database.js';
import { kindOfRecord } from './record-kind.js';

export interface ForceDeleteDeps {
  db: AccountDatabase;
  purgeAccount(req: AccountPurgeRequest): Promise<void>;
  /** 批量删机时逐项复核，避免删到确认后已迁走的账号。 */
  vmId?: string;
}

/** 整机清理可先同步检查全部账号；不写入，也不锁定检查结果。 */
export function preflightForceDeleteAccount(ref: AccountRef, { db, vmId }: Pick<ForceDeleteDeps, 'db' | 'vmId'>) {
  const family = familyForBackend(ref.type);
  if (!family || ref.machine !== 'local') throw new HttpError(400, '不是本机登记的账号');
  const key = { family, id: ref.accountId };
  const row = db.get(key);
  if (!row || ACCOUNT_KIND_ENGINE[kindOfRecord(row)] !== ref.type) throw new HttpError(404, '账号不存在');
  if (vmId !== undefined && (row.place !== 'vm' || row.vmId !== vmId)) throw new HttpError(409, '账号绑定已改变，请重新确认');
  assertAccountAvailable(db, key);
  if (accountUseCount(db, key, 'operation')) throw new HttpError(409, '账号仍在使用，请等待任务结束');
  if (key.id === 'default') {
    // 本机共享配置不属于应用。固定隐藏标记不随外部 CLI 换号自动解除。
    if (family !== 'claude' && family !== 'codex') throw new HttpError(400, '不支持的本机账号');
    return { localFamily: family } as const;
  }
  if (family === 'codebuddy' && db.hasCodeBuddyReference(key.id)) throw new HttpError(409, '请先清理关联的主账号');
  return { key, row };
}

/** 调用方先确认并停止相关任务。跳过默认选择保护，不跳过目录归属与占用检查。 */
export async function forceDeleteAccount(ref: AccountRef, { db, purgeAccount, vmId }: ForceDeleteDeps): Promise<void> {
  const checked = preflightForceDeleteAccount(ref, { db, vmId });
  if (checked.localFamily) {
    db.write([{ op: 'hideLocal', family: checked.localFamily, identity: 'removed:local' }]);
    return;
  }
  const { key, row } = checked;
  // remove 一并清 active、所有委派组和看板，并使旧采集代次失效。失败重试可直接接续 purge。
  if (row.removedAt === null) db.write([{ op: 'remove', key, at: Date.now() }]);
  // remove 通知采集器取消，等待已中止请求在 finally 释放租约；超时仍由 purge 拒绝占用。
  for (let i = 0; i < 40 && accountUseCount(db, key, 'collection'); i++) await delay(50);
  const removed = db.get(key);
  if (!removed || removed.removedAt === null || removed.dir !== row.dir || removed.vmId !== row.vmId
    || removed.generation !== row.generation + (row.removedAt === null ? 1 : 0)) {
    throw new HttpError(409, '清理期间账号已改变，请重新确认');
  }
  await purgeAccount({ ...key, confirm: 'purge' });
  if (vmId && removed.guest) for (const intent of db.guestIntents(vmId)) {
    if (intent.engine === removed.guest.engine && intent.accountId === key.id && intent.operation === 'purge') db.forgetGuest(intent.txId);
  }
}
