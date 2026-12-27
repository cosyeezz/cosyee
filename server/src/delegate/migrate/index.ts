// 委派会话跨账号迁移入口：把某后端会话从一个账号目录复制到同后端另一个账号目录，
// 换账号后用原 sessionId 续接，不新开会话。各后端的存储细节见同目录下对应文件。
import type { DelegateBackendId } from '@cosyee/shared';
import { migrateSession as agy } from '../../engine/host/migrateAgy.js';
import { migrateSession as claude } from './claude.js';
import { migrateSession as codebuddy } from './codebuddy.js';
import { migrateSession as codex } from '../../engine/host/migrateCodex.js';
import { migrateSession as dsh } from './dsh.js';
import { migrateSession as kirocli } from './kirocli.js';
import { migrateSession as pi } from './pi.js';

export interface MigrateOptions {
  taskId?: string;
  parentSessionId?: string;
  sessionId: string;
  cwd: string;
  fromAccountId: string;
  toAccountId: string;
}

export type MigrateResult = { ok: true; sessionId: string } | { ok: false; reason: string };

const MIGRATORS: Record<DelegateBackendId, (o: MigrateOptions) => Promise<MigrateResult>> = {
  claude,
  codex,
  pi,
  agy,
  codebuddy,
  dsh,
  kirocli,
};

/** 同后端跨账号迁移会话；同一账号直接返回原 id。出错不抛，返回 ok:false 与原因 */
export async function migrateSession(backend: DelegateBackendId, o: MigrateOptions): Promise<MigrateResult> {
  if (o.fromAccountId === o.toAccountId) return { ok: true, sessionId: o.sessionId };
  const fn = MIGRATORS[backend];
  if (!fn) return { ok: false, reason: `后端 ${backend} 不支持会话迁移` };
  try {
    return await fn(o);
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e) };
  }
}
