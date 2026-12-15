import { clearVaultUnlock, setVaultUnlockToken, vaultRevision, vaultUnlockToken } from './unlockToken';
import type { VaultAutoLock } from '@cosyee/shared';
export { isVaultLockedError, VaultLockedError } from '../api';
import { ApiError, checkVaultLock } from '../api';
import type {
  SyncedPinOtp, VaultDraft, VaultDraftEdits, VaultHistoryItem, VaultItemFilter, VaultItemPatch, VaultItemView,
  VaultOrganizeInput, VaultSettings, VaultSettingsPatch, VaultTagView, VaultTypeView,
} from './memoTypes';

export interface VaultMemoClient {
  listItems(filter?: VaultItemFilter): Promise<VaultItemView[]>;
  getItem(id: string): Promise<VaultItemView>;
  createItem(patch: VaultItemPatch): Promise<VaultItemView>;
  updateItem(id: string, patch: VaultItemPatch): Promise<VaultItemView>;
  recordUse(id: string, delta: number): Promise<void>;
  deleteItem(id: string): Promise<void>;
  reveal(id: string, key: string): Promise<string | null>;
  history(id: string): Promise<VaultHistoryItem[]>;
  listTags(): Promise<VaultTagView[]>;
  listTypes(): Promise<VaultTypeView[]>;
  getSettings(): Promise<VaultSettings>;
  saveSettings(patch: VaultSettingsPatch): Promise<VaultSettings>;
  unlockStatus(): Promise<{ masterSet: boolean; unlocked: boolean; expiresAt?: number }>;
  unlock(password: string): Promise<{ token: string; expiresAt: number }>;
  lock(): Promise<void>;
  setMaster(input: { password: string; current?: string }): Promise<void>;
  resetMaster(input: { recoveryCode: string; password: string }): Promise<void>;
  organize(input: VaultOrganizeInput): Promise<VaultDraft>;
  commitDraft(draftId: string, edits: VaultDraftEdits): Promise<{ id: string }>;
  aiSearch(input: { q: string; type?: string }): Promise<{ ids: string[]; fallback: boolean }>;
  /** 回复会话里的补填密码卡片；values 为 null 表示取消。需要解锁 */
  replySecret(sessionId: string, cardId: string, values: Record<string, string> | null): Promise<void>;
  /** 上传条目照片（原图，≤8 MB），引用写入 u.photo */
  uploadPhoto(itemId: string, file: Blob): Promise<{ id: string; mime: string; size: number }>;
  /** 取回解密后的照片 */
  photoBlob(attachmentId: string): Promise<Blob>;
  /** 获取固定项动态验证码当前码 */
  pinCode?(itemId: string, id: string): Promise<{ code: string; period: number }>;
  /** 获取账号分组单行动态验证码当前码 */
  accountOtpCode?(itemId: string, rowId: string): Promise<{ code: string; period: number }>;
  /** 解封账号分组单行密码（仅同源已解锁界面会话） */
  revealAccountPassword?(itemId: string, rowId: string): Promise<string | null>;
  /** 列出同步到 2FA 的固定项动态验证码 */
  listPinOtps?(): Promise<SyncedPinOtp[]>;
}

export { vaultUnlockToken };

function fail(response: Response, data: Record<string, unknown>, sent: string): never {
  const error = new ApiError(String(data?.error ?? 'HTTP ' + response.status), response.status, data);
  checkVaultLock(error, sent);
  throw error;
}

async function request<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const sent = vaultUnlockToken();
  const response = await fetch('/api/vault/' + path, {
    method,
    headers: { 'content-type': 'application/json', 'x-cosyee-vault-unlock': sent },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) fail(response, data, sent);
  return data;
}

async function invalidate(path: string, body?: unknown) {
  const pending = request(path, 'POST', body);
  clearVaultUnlock();
  await pending;
}

async function authorize(path: string, body: unknown) {
  const revision = vaultRevision();
  const result = await request<{ token: string; expiresAt: number }>(path, 'POST', body);
  if (revision !== vaultRevision()) throw new DOMException('隐私已上锁', 'AbortError');
  setVaultUnlockToken(result.token);
  return result;
}

export const vaultUnlockClient = {
  status: () => request<{
    masterSet: boolean; unlocked: boolean; expiresAt?: number; autoLock: VaultAutoLock; unavailable?: boolean;
  }>('unlock/status'),
  unlock: (password: string, autoLock?: VaultAutoLock) => authorize('unlock', { password, autoLock }),
  handoff: () => request<{ code: string }>('unlock/handoff', 'POST'),
  redeem: (code: string) => authorize('unlock/redeem', { code }),
  lock: () => invalidate('lock'),
};

const itemPath = (id: string) => 'items/' + encodeURIComponent(id);
type ItemResponse = { item: VaultItemView };

export const defaultVaultMemoClient: VaultMemoClient = {
  async listItems(filter = {}) {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(filter)) {
      if (value !== undefined) query.set(key, typeof value === 'boolean' ? String(Number(value)) : value);
    }
    return (await request<{ items: VaultItemView[] }>('items' + (query.size ? '?' + query : ''))).items;
  },
  getItem: async id => (await request<ItemResponse>(itemPath(id))).item,
  createItem: async patch => (await request<ItemResponse>('items', 'POST', patch)).item,
  async updateItem(id, patch) {
    // 旧服务的通用 PATCH 会原样保存未知的 otp.input / accounts 敏感字段。独立路径让旧服务拒绝此写入。
    const uiEntries = Object.entries(patch.u ?? {});
    const accountGroup = uiEntries.some(([key]) => key.startsWith('accounts.'));
    const otp = uiEntries.some(([key, value]) =>
      key.startsWith('pins.') && value && typeof value === 'object' && 'otp' in value);
    const suffix = accountGroup ? '/account-group' : otp ? '/pin-otp' : '';
    return (await request<ItemResponse>(itemPath(id) + suffix, 'PATCH', patch)).item;
  },
  recordUse: async (id, delta) => { await request(itemPath(id) + '/use', 'POST', { delta }); },
  deleteItem: async id => { await request(itemPath(id), 'DELETE'); },
  reveal: async (id, key) => (await request<{ value: string | null }>(itemPath(id) + '/reveal', 'POST', { key })).value,
  history: async id => (await request<{ items: VaultHistoryItem[] }>('history/' + encodeURIComponent(id))).items,
  listTags: async () => (await request<{ tags: VaultTagView[] }>('tags')).tags,
  listTypes: async () => (await request<{ types: VaultTypeView[] }>('types')).types,
  getSettings: () => request('settings'),
  saveSettings: patch => request('settings', 'POST', patch),
  unlockStatus: vaultUnlockClient.status,
  unlock: vaultUnlockClient.unlock,
  lock: vaultUnlockClient.lock,
  setMaster: input => invalidate('master/set', input),
  resetMaster: input => invalidate('master/reset', input),
  organize: input => request('ai/organize', 'POST', input),
  commitDraft: (id, edits) => request('ai/organize/' + encodeURIComponent(id) + '/commit', 'POST', edits),
  aiSearch: input => request('ai/search', 'POST', input),
  replySecret: async (sessionId, id, values) => {
    await request('secret-requests/' + encodeURIComponent(id) + '/reply?sessionId=' + encodeURIComponent(sessionId), 'POST', { values });
  },
  async uploadPhoto(itemId, file) {
    const sent = vaultUnlockToken();
    const response = await fetch('/api/vault/' + itemPath(itemId) + '/attachments', {
      method: 'POST',
      headers: { 'content-type': file.type || 'image/jpeg', 'x-cosyee-vault-unlock': sent },
      body: file,
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) fail(response, data, sent);
    return data;
  },
  async photoBlob(attachmentId) {
    const sent = vaultUnlockToken();
    const response = await fetch('/api/vault/attachments/' + encodeURIComponent(attachmentId), {
      headers: { 'x-cosyee-vault-unlock': sent },
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      fail(response, data, sent);
    }
    return response.blob();
  },
  pinCode: (itemId, id) => request<{ code: string; period: number }>(itemPath(itemId) + '/pins/' + encodeURIComponent(id) + '/code'),
  accountOtpCode: (itemId, rowId) => request<{ code: string; period: number }>(itemPath(itemId) + '/accounts/' + encodeURIComponent(rowId) + '/code'),
  revealAccountPassword: async (itemId, rowId) => (await request<{ value: string | null }>(itemPath(itemId) + '/accounts/' + encodeURIComponent(rowId) + '/reveal', 'POST', {})).value,
  listPinOtps: async () => (await request<{ pins: SyncedPinOtp[] }>('pin-otps')).pins,
};
