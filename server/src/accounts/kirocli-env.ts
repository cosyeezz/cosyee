// Kiro CLI 子代理的账号来源：不另设账号，直接用 Cosyee 里的 Kiro 账号（claude 后端 group 'kiro' 那些），
// 凭据共用 kiro.rs 里的同一份；Kiro CLI 自己的会话 / 设置放在 <kirocliHomeRoot>/<账号 id>（KIRO_HOME）。
// 登录态：kiro.rs 里凭据 ok / quota = 已登录（quota 只是额度用完）；missing / disabled = 不可用；服务没在跑 = 未知。
// 旧版独立端口账号（isLegacyKiro）没有 kiro.rs 凭据，不可用。
// 虚拟机只用客体引用，不经 kiro.rs，宿主路径仅供会话读写。
import path from 'node:path';
import type { KiroCredentialState } from '@cosyee/shared';
import { kirocliHomeRoot } from '../paths.js';
import { isLegacyKiro, isVmKiro, readApiConfig } from './api-config.js';
import { isIsolatedDir } from './isolated.js';

import type { GuestAccount } from '../vm/accountProtocol.js';
export type KiroCandidate = { id: string; dir: string; label: string; disabled?: boolean; guest?: GuestAccount };
type KiroTarget = { dir: string; generation?: number; label?: string; guest?: GuestAccount };

interface AcpAccountRef {
  id: string;
  guest?: GuestAccount;
  /** 创建进程时的账号代次，旧进程的事件不能归到重登后的账号。 */
  generation?: number;
  /** 账号数据目录；null 表示 CLI 自己的默认目录 */
  dir: string | null;
  label?: string;
}

interface AcpAccountSource {
  activeAccount(): AcpAccountRef | null;
  accountFor(id: string): AcpAccountRef | null;
  /** null 表示登录状态未知 */
  isLoggedIn?(): boolean | null;
  isAccountLoggedIn?(id: string): boolean | null;
}

export interface KirocliAccountDeps {
  /** 全部 Kiro 账号；只有自动选择或旧调用方才需要枚举。 */
  listKiroAccounts(): KiroCandidate[];
  /** 精确查找当前允许执行的账号；停用、移除或正在登录时不返回目标。 */
  runtimeTarget?(id: string): { dir: string; generation: number; guest?: GuestAccount } | undefined;
  /** 该账号在 kiro.rs 里的凭据状态 */
  credentialState(accountId: string, dir: string): KiroCredentialState;
  /** KIRO_HOME 根目录；默认 kirocliHomeRoot() */
  root?: () => string;
  /** 读账号的 cosyee-api.json；默认 readApiConfig */
  readApi?: typeof readApiConfig;
  placeOf?(id: string): 'host' | 'vm' | null | undefined;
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

  /** 只供列表展示：原址仍是新版 Kiro 账号即可显示，不能凭此执行。 */
  displayHome(row: KiroCandidate): string | null {
    if (!SAFE_ID.test(row.id) || !row.dir || (this.deps.placeOf && !this.deps.placeOf(row.id))) return null;
    if (row.guest) return row.guest.engine === 'kiro' && row.guest.accountId === row.id ? row.dir : null;
    if (this.deps.placeOf?.(row.id) === 'vm' || isIsolatedDir(row.dir, 'kirocli')) return null;
    const api = (this.deps.readApi ?? readApiConfig)(row.dir);
    if (!api?.kiro || isLegacyKiro(api.kiro)) return null;
    return isVmKiro(api.kiro) ? path.resolve(row.dir) : kirocliHomeOf(row.id, this.root());
  }

  private target(id: string, candidate?: KiroCandidate): KiroTarget | undefined {
    if (!SAFE_ID.test(id) || candidate?.disabled) return undefined;
    if (this.deps.runtimeTarget) {
      const target = this.deps.runtimeTarget(id);
      if (!target?.dir || !Number.isSafeInteger(target.generation) || target.generation < 1
        || (candidate && candidate.dir !== target.dir)) return undefined;
      return { ...target, label: candidate?.label };
    }
    const row = candidate ?? this.deps.listKiroAccounts().find(a => a.id === id);
    return row?.dir && !row.disabled ? { dir: row.dir, label: row.label, guest: row.guest } : undefined;
  }

  /** 账号能不能用作 Kiro CLI 子代理：usable true / false / null（未知），reason 给界面 */
  check(accountId: string): KirocliAccountCheck {
    return this.checkTarget(accountId, this.target(accountId));
  }

  private checkTarget(id: string, target: KiroTarget | undefined): KirocliAccountCheck {
    if (!target) return { usable: false, reason: 'Kiro 账号不存在' };
    const place = this.deps.placeOf?.(id);
    if (this.deps.placeOf && !place) return { usable: false, reason: '请先选择运行位置' };
    if (target.guest) return place === 'vm' && target.guest.engine === 'kiro' && target.guest.accountId === id
      ? { usable: true, reason: null } : { usable: false, reason: '虚拟机账号需要重新登录' };
    if (isIsolatedDir(target.dir, 'kirocli')) return { usable: false, reason: place === 'vm' ? '虚拟机账号需要重新登录' : '这个账号只能在虚拟机里使用' };
    if (place === 'vm') return { usable: false, reason: '请重新添加账号，在虚拟机里登录' };
    const api = (this.deps.readApi ?? readApiConfig)(target.dir);
    if (!api?.kiro) return { usable: false, reason: '不是 Kiro 账号' };
    if (isVmKiro(api.kiro)) return { usable: false, reason: '这个账号只能在虚拟机里使用' };
    if (isLegacyKiro(api.kiro)) return { usable: false, reason: '旧版独立端口账号：重新登录后才能用于 Kiro CLI' };
    const st = this.deps.credentialState(id, target.dir);
    if (st === 'ok') return { usable: true, reason: null };
    if (st === 'quota') return { usable: true, reason: '本月额度已用完' };
    if (st === 'missing') return { usable: false, reason: 'kiro.rs 里没有这个账号的凭据' };
    if (st === 'disabled') return { usable: false, reason: '凭据已被 kiro.rs 停用' };
    return { usable: null, reason: null };
  }

  private ref(id: string, target: KiroTarget): AcpAccountRef | null {
    if (target.guest) return { id, dir: target.dir, generation: target.generation, label: target.label, guest: target.guest };
    const dir = isIsolatedDir(target.dir, 'kirocli') ? path.resolve(target.dir) : kirocliHomeOf(id, this.root());
    if (!dir) return null;
    const ref: AcpAccountRef = { id, dir };
    if (target.label !== undefined) ref.label = target.label;
    if (target.generation !== undefined) ref.generation = target.generation;
    return ref;
  }

  private active(): { ref: AcpAccountRef; usable: true | null } | null {
    let unknown: AcpAccountRef | null = null;
    for (const row of this.deps.listKiroAccounts()) {
      const target = this.target(row.id, row);
      if (!target) continue;
      const { usable } = this.checkTarget(row.id, target);
      if (usable === false) continue;
      const ref = this.ref(row.id, target);
      if (!ref) continue;
      if (usable) return { ref, usable };
      unknown ??= ref;
    }
    return unknown ? { ref: unknown, usable: null } : null;
  }

  activeAccount(): AcpAccountRef | null {
    return this.active()?.ref ?? null;
  }

  accountFor(id: string): AcpAccountRef | null {
    const target = this.target(id);
    return target && this.checkTarget(id, target).usable !== false ? this.ref(id, target) : null;
  }

  isLoggedIn(): boolean | null {
    const active = this.active();
    return active ? active.usable : false;
  }

  isAccountLoggedIn(id: string): boolean | null {
    return this.check(id).usable;
  }
}
