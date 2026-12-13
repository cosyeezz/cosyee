import { setVaultUnlockToken, vaultUnlockToken } from './unlockToken';
import { ApiError } from '../api';
import type {
  VaultDraft, VaultDraftEdits, VaultHistoryItem, VaultItemFilter, VaultItemPatch, VaultItemView,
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
}

export class VaultLockedError extends Error {
  constructor() {
    super('请先解锁保险箱');
    this.name = 'VaultLockedError';
  }
}

export { vaultUnlockToken };

export function isVaultLockedError(e: unknown): boolean {
  return e instanceof VaultLockedError ||
    (e instanceof ApiError && e.status === 403 && e.data?.code === 'vault_locked');
}

async function request<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const sent = vaultUnlockToken();
  const response = await fetch('/api/vault/' + path, {
    method,
    headers: { 'content-type': 'application/json', 'x-cosyee-vault-unlock': sent },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (response.status === 403 && data?.code === 'vault_locked') {
    if (sent === vaultUnlockToken()) setVaultUnlockToken('');
    throw new VaultLockedError();
  }
  if (!response.ok) throw new ApiError(data?.error ?? 'HTTP ' + response.status, response.status, data);
  return data;
}

async function invalidate(path: string, body?: unknown) {
  try {
    await request(path, 'POST', body);
  } finally {
    setVaultUnlockToken('');
  }
}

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
  updateItem: async (id, patch) => (await request<ItemResponse>(itemPath(id), 'PATCH', patch)).item,
  recordUse: async (id, delta) => { await request(itemPath(id) + '/use', 'POST', { delta }); },
  deleteItem: async id => { await request(itemPath(id), 'DELETE'); },
  reveal: async (id, key) => (await request<{ value: string | null }>(itemPath(id) + '/reveal', 'POST', { key })).value,
  history: async id => (await request<{ items: VaultHistoryItem[] }>('history/' + encodeURIComponent(id))).items,
  listTags: async () => (await request<{ tags: VaultTagView[] }>('tags')).tags,
  listTypes: async () => (await request<{ types: VaultTypeView[] }>('types')).types,
  getSettings: () => request('settings'),
  saveSettings: patch => request('settings', 'POST', patch),
  unlockStatus: () => request('unlock/status'),
  async unlock(password) {
    const result = await request<{ token: string; expiresAt: number }>('unlock', 'POST', { password });
    setVaultUnlockToken(result.token);
    return result;
  },
  lock: () => invalidate('lock'),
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
    if (response.status === 403 && data?.code === 'vault_locked') {
      if (sent === vaultUnlockToken()) setVaultUnlockToken('');
      throw new VaultLockedError();
    }
    if (!response.ok) throw new ApiError(data?.error ?? 'HTTP ' + response.status, response.status, data);
    return data;
  },
  async photoBlob(attachmentId) {
    const response = await fetch('/api/vault/attachments/' + encodeURIComponent(attachmentId), {
      headers: { 'x-cosyee-vault-unlock': vaultUnlockToken() },
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new ApiError(data?.error ?? 'HTTP ' + response.status, response.status, data);
    }
    return response.blob();
  },
};
