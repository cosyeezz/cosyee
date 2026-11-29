// Kiro CLI 子代理的账号来源：不另设账号，直接用 Cosyee 里的 Kiro 账号（claude 后端 group 'kiro' 那些），
// 凭据共用 kiro.rs 里的同一份；Kiro CLI 自己的会话 / 设置放在 <kirocliHomeRoot>/<账号 id>（KIRO_HOME）。
// 登录态：kiro.rs 里凭据 ok / quota = 已登录（quota 只是额度用完）；missing / disabled = 不可用；服务没在跑 = 未知。
// 旧版独立端口账号（isLegacyKiro）没有 kiro.rs 凭据，不可用。
import path from 'node:path';
import type { KiroCredentialState } from '@cosyee/shared';
import type { AcpAccountRef, AcpAccountSource } from '../delegate/acpPool.js';
import { kirocliHomeRoot } from '../paths.js';
import { isLegacyKiro, readApiConfig } from './api-config.js';

export interface KirocliAccountDeps {
  /** 全部 Kiro 账号 */
  listKiroAccounts(): Array<{ id: string; dir: string; label: string }>;
  /** 该账号在 kiro.rs 里的凭据状态 */
  credentialState(accountId: string, dir: string): KiroCredentialState;
  /** KIRO_HOME 根目录；默认 kirocliHomeRoot() */
  root?: () => string;
  /** 读账号的 cosyee-api.json；默认 readApiConfig */
  readApi?: typeof readApiConfig;
}

const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** 账号的 KIRO_HOME（绝对路径）；id 不安全返回 null */
export function kirocliHomeOf(accountId: string, root: string = kirocliHomeRoot()): string | null {
  return SAFE_ID.test(accountId) ? path.join(path.resolve(root), accountId) : null;
}

/** null = 可用；否则是不可用原因 */
export type KirocliAccountCheck = { usable: boolean | null; reason: string | null };

export class KirocliAccountSource implements AcpAccountSource {
  private readonly deps: KirocliAccountDeps;

  constructor(deps: KirocliAccountDeps) {
    this.deps = deps;
  }

  private root(): string {
    return this.deps.root ? this.deps.root() : kirocliHomeRoot();
  }

  private entries(): Array<{ id: string; dir: string; label: string }> {
    const read = this.deps.readApi ?? readApiConfig;
    return this.deps.listKiroAccounts().filter((a) => {
      const api = read(a.dir);
      return Boolean(api?.kiro) && !isLegacyKiro(api!.kiro!) && SAFE_ID.test(a.id);
    });
  }

  /** 账号能不能用作 Kiro CLI 子代理：usable true / false / null（未知），reason 给界面 */
  check(accountId: string): KirocliAccountCheck {
    const a = this.deps.listKiroAccounts().find((x) => x.id === accountId);
    if (!a) return { usable: false, reason: 'Kiro 账号不存在' };
    const api = (this.deps.readApi ?? readApiConfig)(a.dir);
    if (!api?.kiro) return { usable: false, reason: '不是 Kiro 账号' };
    if (isLegacyKiro(api.kiro)) return { usable: false, reason: '旧版独立端口账号：重新登录后才能用于 Kiro CLI' };
    const st = this.deps.credentialState(a.id, a.dir);
    if (st === 'ok') return { usable: true, reason: null };
    if (st === 'quota') return { usable: true, reason: '本月额度已用完' };
    if (st === 'missing') return { usable: false, reason: 'kiro.rs 里没有这个账号的凭据' };
    if (st === 'disabled') return { usable: false, reason: '凭据已被 kiro.rs 停用' };
    return { usable: null, reason: null };
  }

  private ref(a: { id: string; label: string }): AcpAccountRef | null {
    const dir = kirocliHomeOf(a.id, this.root());
    return dir ? { id: a.id, dir, label: a.label } : null;
  }

  activeAccount(): AcpAccountRef | null {
    const list = this.entries();
    const ok = list.find((a) => this.check(a.id).usable === true) ?? list[0];
    return ok ? this.ref(ok) : null;
  }

  accountFor(id: string): AcpAccountRef | null {
    const a = this.entries().find((x) => x.id === id);
    return a ? this.ref(a) : null;
  }

  isLoggedIn(): boolean | null {
    const a = this.activeAccount();
    return a ? this.check(a.id).usable : false;
  }

  isAccountLoggedIn(id: string): boolean | null {
    return this.check(id).usable;
  }
}
