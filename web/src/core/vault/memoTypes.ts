export type { VaultHistoryItem, VaultSettings, VaultSettingsPatch } from '@cosyee/shared';

export type VaultParamKind = 'text' | 'longtext' | 'url' | 'date' | 'number' | 'secret' | 'otp-seed';

export interface VaultParamDef {
  /** 参数键，如 'username'，创建后不可改、不可删 */
  key: string;
  /** 显示名称 */
  label: string;
  kind: VaultParamKind;
  /** 🔒：字段级加密，只有程序内部入口能解密 */
  sensitive?: boolean;
  /** 多值（值为数组） */
  multi?: boolean;
}

export interface VaultTypeDef {
  /** 类型键，如 'login'，创建后不可改 */
  key: string;
  /** 显示名称，如 '账号密码' */
  label: string;
  params: VaultParamDef[];
  /** 搜索别名（只在内置定义里，如 otp 带 '2FA'、'TOTP'、'两步验证'） */
  aliases?: string[];
  /** 是否内置类型 */
  builtin?: boolean;
}

export interface VaultCustomFieldView {
  name: string;
  /** 非敏感自定义字段返回明文；敏感自定义字段不返回此键 */
  value?: string;
  sensitive: boolean;
  /** 敏感自定义字段仅返回是否有值 */
  has?: boolean;
}

export interface VaultPin {
  id: string;
  label: string;
  text: string;
  at: number;
  otp?: { sync: boolean; period: number };
}

export interface SyncedPinOtp {
  itemId: string;
  id: string;
  label: string;
  period: number;
  title: string;
}

export interface VaultItemView {
  id: string;
  rev: number;
  title: string;
  note: string;
  types: string[];
  tags: string[];
  params: Record<string, unknown>;
  custom: Record<string, VaultCustomFieldView>;
  ui: Record<string, unknown>;
  uses: number;
  local: Record<string, unknown>;
  del: string | null;
  mergedInto: string | null;
  createdHlc: string;
  updatedHlc: string;
}

export interface VaultTypeView extends VaultTypeDef {
  builtin: boolean;
  rev: number;
  updated: string;
}

export interface VaultTagView {
  name: string;
  id: string;
  kind: 'tag' | 'group';
  label: string;
  parent: string | null;
  color: string | null;
  sort: number;
  rev: number;
  updated: string;
  del: string | null;
}

export interface VaultItemPatch {
  id?: string;
  rev?: number;
  expectedRev?: number;
  title?: string;
  note?: string;
  types?: string[];
  tags?: string[];
  params?: Record<string, unknown>;
  secrets?: Record<string, string | null>;
  ui?: Record<string, unknown>;
  local?: Record<string, unknown>;
  custom?: VaultItemPatch['x'];
  f?: { title?: string; note?: string };
  t?: Record<string, boolean | 0 | 1>;
  g?: Record<string, boolean | 0 | 1>;
  p?: Record<string, unknown>;
  x?: Record<string, { name: string; value?: string; sensitive?: boolean } | null>;
  u?: Record<string, unknown>;
}

export interface VaultItemFilter {
  source?: 'session' | 'manual' | 'photo';
  pending?: boolean;
  type?: string;
  tag?: string;
  q?: string;
}

export interface VaultOrganizeInput {
  text?: string;
  image?: { mimeType: string; data: string };
  source: NonNullable<VaultItemFilter['source']>;
}

type DraftFields = Pick<VaultItemView, 'title' | 'tags' | 'types' | 'note' | 'params'>;

export interface VaultDraft extends DraftFields {
  draftId: string;
  secretSlots: { key?: string; name?: string; placeholder: string }[];
}

export interface VaultDraftEdits extends DraftFields {
  extraSecrets?: { name: string; value: string }[];
}
