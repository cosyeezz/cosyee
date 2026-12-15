// 通用加密存储 vault 第二版 HTTP 路由处理（/api/vault/*），按方案第十、十八节实现
import { VAULT_MAX_ATTACHMENT_BYTES } from './attachments.js';
import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { HttpError } from '../workspaces.js';
import { VaultConflictError, type VaultItemPatch, type VaultPutItemOptions, type VaultTagPatch } from './db.js';
import { hasPinOtpInputWrite } from './pinOtp.js';
import { hasAccountGroupSecretWrite } from './accountGroup.js';
import { INTERNAL_TYPE_KEY, isInternalVaultItemId } from './loginSites.js';
import type { VaultService } from './service.js';
import type { VaultParamDef } from './types.js';

export type RequestAuthKind = 'session' | 'agent';

export type AuthedRequest = IncomingMessage & {
  authKind?: RequestAuthKind;
};

export interface VaultRouteHelpers {
  readJson(req: IncomingMessage, maxBytes?: number): Promise<Record<string, unknown>>;
  sendJson(res: ServerResponse, status: number, body: unknown): void;
}

/**
 * 校验敏感值操作（reveal 与写入 🔒 值）：
 * 要求 authKind === 'session'、不带 x-cosyee-agent-token 头、且 Sec-Fetch-Site 为 same-origin，否则 403。
 */
export function assertVaultSessionOnly(req: AuthedRequest, vault?: VaultService): void {
  if (req.authKind !== 'session') {
    throw new HttpError(403, '仅允许界面会话执行敏感值操作');
  }
  if (req.headers['x-cosyee-agent-token'] !== undefined) {
    throw new HttpError(403, '代理令牌不允许访问或写入敏感值');
  }
  const fetchSite = req.headers['sec-fetch-site'];
  const siteStr = Array.isArray(fetchSite) ? fetchSite[0] : fetchSite;
  if (typeof siteStr !== 'string' || siteStr.toLowerCase() !== 'same-origin') {
    throw new HttpError(403, '敏感值操作仅接受同源界面请求');
  }
  assertVaultUnlocked(req, vault);
}

export class VaultLockedError extends HttpError {
  readonly code = 'vault_locked';

  constructor() {
    super(403, '请先解锁隐私');
  }
}

export function assertVaultUnlocked(req: IncomingMessage, vault?: VaultService): void {
  const status = vault?.unlockStatus(req.headers['x-cosyee-vault-unlock']);
  if (status?.unavailable || (status?.masterSet && !status.unlocked)) throw new VaultLockedError();
}

function parseOptionalRev(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new HttpError(400, 'rev 参数无效');
  }
  return n;
}

function parseItemPatchBody(body: Record<string, unknown>): {
  patch: VaultItemPatch;
  opts: VaultPutItemOptions;
  hasSecretWrite: boolean;
} {
  const patch: VaultItemPatch = {};
  const opts: VaultPutItemOptions = {};
  let hasSecretWrite = false;

  // 支持简写 title / note 或 f: { title, note }
  const fObj: { title?: string; note?: string } = {};
  if (body.f && typeof body.f === 'object' && !Array.isArray(body.f)) {
    const f = body.f as Record<string, unknown>;
    if (typeof f.title === 'string') fObj.title = f.title;
    if (typeof f.note === 'string') fObj.note = f.note;
  }
  if (typeof body.title === 'string') fObj.title = body.title;
  if (typeof body.note === 'string') fObj.note = body.note;
  if (Object.keys(fObj).length > 0) patch.f = fObj;

  if (body.t && typeof body.t === 'object' && !Array.isArray(body.t)) {
    patch.t = body.t as Record<string, boolean | 0 | 1>;
  } else if (Array.isArray(body.types)) {
    const t: Record<string, 1> = {};
    for (const k of body.types) {
      if (typeof k === 'string' && k.trim()) t[k.trim()] = 1;
    }
    patch.t = t;
  }

  if (body.g && typeof body.g === 'object' && !Array.isArray(body.g)) {
    patch.g = body.g as Record<string, boolean | 0 | 1>;
  } else if (Array.isArray(body.tags)) {
    const g: Record<string, 1> = {};
    for (const k of body.tags) {
      if (typeof k === 'string' && k.trim()) g[k.trim()] = 1;
    }
    patch.g = g;
  }

  const rawParams =
    body.p && typeof body.p === 'object' && !Array.isArray(body.p)
      ? (body.p as Record<string, unknown>)
      : body.params && typeof body.params === 'object' && !Array.isArray(body.params)
        ? (body.params as Record<string, unknown>)
        : undefined;
  if (rawParams) patch.p = rawParams;

  const rawCustom =
    body.x && typeof body.x === 'object' && !Array.isArray(body.x)
      ? (body.x as Record<string, unknown>)
      : body.custom && typeof body.custom === 'object' && !Array.isArray(body.custom)
        ? (body.custom as Record<string, unknown>)
        : undefined;
  if (rawCustom) {
    const x: Record<string, { name: string; value?: string; sensitive?: boolean } | null> = {};
    for (const [xid, spec] of Object.entries(rawCustom)) {
      if (spec === null) {
        x[xid] = null;
      } else if (spec && typeof spec === 'object' && !Array.isArray(spec)) {
        const s = spec as Record<string, unknown>;
        if (typeof s.name !== 'string') throw new HttpError(400, `自定义字段 ${xid} 缺少 name`);
        const sensitive = Boolean(s.sensitive);
        if (sensitive && typeof s.value === 'string' && s.value.length > 0) {
          // 防止通过 custom.value 绕过 secrets 鉴权
          hasSecretWrite = true;
          opts.secrets = opts.secrets ?? {};
          opts.secrets[xid] = s.value;
          x[xid] = { name: s.name, sensitive: true };
        } else {
          x[xid] = {
            name: s.name,
            ...(typeof s.value === 'string' ? { value: s.value } : {}),
            ...(sensitive ? { sensitive: true } : {}),
          };
        }
      }
    }
    patch.x = x;
  }

  const rawUi =
    body.u && typeof body.u === 'object' && !Array.isArray(body.u)
      ? (body.u as Record<string, unknown>)
      : body.ui && typeof body.ui === 'object' && !Array.isArray(body.ui)
        ? (body.ui as Record<string, unknown>)
        : undefined;
  if (rawUi) {
    if (hasPinOtpInputWrite(rawUi) || hasAccountGroupSecretWrite(rawUi)) {
      hasSecretWrite = true;
    }
    patch.u = rawUi;
  }

  if (body.secrets && typeof body.secrets === 'object' && !Array.isArray(body.secrets)) {
    const secrets: Record<string, string | null> = opts.secrets ?? {};
    for (const [k, v] of Object.entries(body.secrets as Record<string, unknown>)) {
      if (v === null) {
        secrets[k] = null;
        hasSecretWrite = true;
      } else if (typeof v === 'string') {
        secrets[k] = v;
        hasSecretWrite = true;
      } else if (v !== undefined) {
        throw new HttpError(400, `敏感参数 ${k} 必须为字符串或 null`);
      }
    }
    if (Object.keys(secrets).length > 0) opts.secrets = secrets;
  }

  if (body.local && typeof body.local === 'object' && !Array.isArray(body.local)) {
    opts.local = body.local as Record<string, unknown>;
  }

  const rev = parseOptionalRev(body.rev ?? body.expectedRev);
  if (rev !== undefined) opts.expectedRev = rev;

  return { patch, opts, hasSecretWrite };
}

/** 处理 /api/vault/* 路由（绝不进入 agent 令牌白名单） */
export async function handleVaultRoute(
  req: AuthedRequest,
  res: ServerResponse,
  method: string,
  p: string,
  q: URLSearchParams,
  vault: VaultService | undefined,
  helpers: VaultRouteHelpers,
): Promise<void> {
  if (!vault) throw new HttpError(404, '未找到');
  const { readJson, sendJson } = helpers;

  try {
    // 解锁管理只要求界面会话，避免要求先持有待签发的令牌。
    if (method === 'GET' && p === '/api/vault/unlock/status') {
      assertVaultSessionOnly(req);
      return sendJson(res, 200, vault.unlockStatus(req.headers['x-cosyee-vault-unlock']));
    }
    if (method === 'POST' && (p === '/api/vault/master/set' || p === '/api/vault/master/reset')) {
      assertVaultSessionOnly(req);
      const body = await readJson(req);
      await vault.setMaster(body.password, p.endsWith('/reset')
        ? { recoveryCode: body.recoveryCode } : { current: body.current });
      return sendJson(res, 200, { ok: true });
    }
    if (method === 'POST' && p === '/api/vault/unlock') {
      assertVaultSessionOnly(req);
      const body = await readJson(req);
      return sendJson(res, 200, await vault.unlock(body.password, body.autoLock));
    }
    if (method === 'POST' && p === '/api/vault/unlock/handoff') {
      assertVaultSessionOnly(req, vault);
      return sendJson(res, 200, vault.issueHandoff(req.headers['x-cosyee-vault-unlock']));
    }
    if (method === 'POST' && p === '/api/vault/unlock/redeem') {
      assertVaultSessionOnly(req);
      return sendJson(res, 200, vault.redeemHandoff((await readJson(req)).code));
    }
    if (method === 'POST' && p === '/api/vault/lock') {
      assertVaultSessionOnly(req);
      vault.lock();
      return sendJson(res, 200, { ok: true });
    }

    // ── 状态与设置 ──
    if (method === 'GET' && p === '/api/vault/settings') {
      return sendJson(res, 200, vault.getSettings());
    }
    if (method === 'POST' && p === '/api/vault/settings') {
      return sendJson(res, 200, vault.updateSettings(await readJson(req)));
    }
    if (method === 'GET' && p === '/api/vault/status') {
      return sendJson(res, 200, vault.getStatus());
    }
    if (method === 'POST' && p === '/api/vault/setup/begin') {
      return sendJson(res, 200, await vault.setupBegin());
    }
    if (method === 'POST' && p === '/api/vault/setup/confirm') {
      const body = await readJson(req);
      return sendJson(res, 200, await vault.setupConfirm(body.saved));
    }
    if (method === 'POST' && p === '/api/vault/join/recovery') {
      const body = await readJson(req);
      return sendJson(res, 200, await vault.joinWithRecovery(body.code));
    }
    if (method === 'POST' && p === '/api/vault/sync') {
      return sendJson(res, 200, await vault.syncNow());
    }
    if (method === 'GET' && p === '/api/vault/avatar') {
      const avatar = await vault.getAvatar();
      if (!avatar) throw new HttpError(404, '未找到头像');
      res.writeHead(200, {
        'content-type': avatar.contentType,
        'content-length': String(avatar.data.byteLength),
        'cache-control': 'private, max-age=3600',
      });
      res.end(avatar.data);
      return;
    }

    // 复制计数只记录使用次数，不返回条目内容。
    if (!(method === 'POST' && /^\/api\/vault\/items\/[^/]+\/use$/.test(p))) {
      assertVaultUnlocked(req, vault);
    }

    // ── 类型 ──
    if (method === 'GET' && p === '/api/vault/types') {
      return sendJson(res, 200, { types: vault.listTypes() });
    }
    if (method === 'POST' && p === '/api/vault/types') {
      const body = await readJson(req);
      if (typeof body.key !== 'string' || typeof body.label !== 'string') {
        throw new HttpError(400, '缺少类型 key 或 label');
      }
      const params = Array.isArray(body.params) ? (body.params as VaultParamDef[]) : [];
      const created = vault.putType({ key: body.key, label: body.label, params });
      return sendJson(res, 201, { type: created });
    }
    let m: RegExpExecArray | null;
    if (method === 'PATCH' && (m = /^\/api\/vault\/types\/([^/]+)$/.exec(p))) {
      const key = decodeURIComponent(m[1]!);
      const body = await readJson(req);
      if (body.key !== undefined && body.key !== key) {
        throw new HttpError(400, '不能修改类型 key');
      }
      if (body.deleteParams !== undefined || body.removeParams !== undefined) {
        throw new HttpError(400, '不能删除已有参数');
      }
      const updated = vault.patchType(key, {
        ...(typeof body.label === 'string' ? { label: body.label } : {}),
        ...(Array.isArray(body.addParams) ? { addParams: body.addParams as VaultParamDef[] } : {}),
        ...(body.renameParams && typeof body.renameParams === 'object' && !Array.isArray(body.renameParams)
          ? { renameParams: body.renameParams as Record<string, string> }
          : {}),
        ...(Array.isArray(body.order) ? { order: body.order as string[] } : {}),
      });
      return sendJson(res, 200, { type: updated });
    }

    // ── 条目 ──
    if (method === 'POST' && (m = /^\/api\/vault\/items\/([^/]+)\/use$/.exec(p))) {
      if (req.authKind === 'agent') throw new HttpError(403, '代理不能记录使用次数');
      const { delta = 1 } = await readJson(req);
      if (typeof delta !== 'number' || !Number.isInteger(delta) || delta < 1 || delta > 50) {
        throw new HttpError(400, 'delta 必须是 1 到 50 的整数');
      }
      const id = decodeURIComponent(m[1]!);
      if (!vault.getItem(id)) throw new HttpError(404, '条目不存在');
      vault.recordUsage(id, delta);
      return sendJson(res, 200, { ok: true });
    }
    if (method === 'POST' && (m = /^\/api\/vault\/items\/([^/]+)\/attachments$/.exec(p))) {
      assertVaultSessionOnly(req, vault);
      const parts: Buffer[] = [];
      let size = 0;
      if (Number(req.headers['content-length']) > VAULT_MAX_ATTACHMENT_BYTES) {
        throw new HttpError(413, '附件超过 8MB 上限');
      }
      for await (const part of req.iterator({ destroyOnReturn: false })) {
        size += part.length;
        if (size > VAULT_MAX_ATTACHMENT_BYTES) {
          req.resume();
          throw new HttpError(413, '附件超过 8MB 上限');
        }
        parts.push(part);
      }
      assertVaultUnlocked(req, vault);
      const ref = vault.addAttachment(decodeURIComponent(m[1]!), req.headers['content-type'], Buffer.concat(parts, size));
      return sendJson(res, 200, ref);
    }
    if (method === 'GET' && (m = /^\/api\/vault\/attachments\/([A-Za-z0-9_-]{1,128})$/.exec(p))) {
      assertVaultSessionOnly(req);
      const photo = vault.getAttachment(m[1]!);
      if (!photo) throw new HttpError(404, '未找到附件');
      res.writeHead(200, {
        'Content-Type': photo.mime,
        'Content-Length': photo.data.length,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(photo.data);
      return;
    }
    if (method === 'GET' && p === '/api/vault/items') {
      const source = q.get('source');
      if (source !== null && source !== 'manual' && source !== 'session' && source !== 'photo') {
        throw new HttpError(400, 'source 参数无效');
      }
      const items = vault.listItems({
        source: source ?? undefined,
        ...(q.has('pending') ? { pending: q.get('pending') === '1' } : {}),
        ...(q.get('type') ? { type: q.get('type')! } : {}),
        ...(q.get('tag') ? { tag: q.get('tag')! } : {}),
        ...(q.get('q') ? { q: q.get('q')! } : {}),
      });
      return sendJson(res, 200, { items });
    }
    if (method === 'POST' && p === '/api/vault/items') {
      const body = await readJson(req);
      const { patch, opts, hasSecretWrite } = parseItemPatchBody(body);
      if (hasSecretWrite) {
        assertVaultSessionOnly(req, vault);
      }
      const id = typeof body.id === 'string' && body.id.trim() ? body.id.trim() : crypto.randomUUID();
      if (isInternalVaultItemId(id) || patch.t?.[INTERNAL_TYPE_KEY]) {
        throw new HttpError(403, '受保护的内部条目不允许直接创建');
      }
      const item = vault.putItem(id, patch, opts);
      return sendJson(res, 201, { item });
    }
    if (method === 'POST' && (m = /^\/api\/vault\/items\/([^/]+)\/reveal$/.exec(p))) {
      assertVaultSessionOnly(req, vault);
      const id = decodeURIComponent(m[1]!);
      const body = await readJson(req);
      const key = typeof body.key === 'string' ? body.key.trim() : '';
      if (!key) throw new HttpError(400, '缺少参数键 key');
      const existing = vault.getItem(id);
      if (!existing) throw new HttpError(404, '未找到条目');
      const value = vault.revealParam(id, key);
      return sendJson(res, 200, { id, key, value });
    }
    if (method === 'GET' && p === '/api/vault/pin-otps') {
      return sendJson(res, 200, { pins: vault.listSyncedPinOtps() });
    }
    if (method === 'GET' && (m = /^\/api\/vault\/items\/([^/]+)\/pins\/([^/]+)\/code$/.exec(p))) {
      const id = decodeURIComponent(m[1]!);
      const pinId = decodeURIComponent(m[2]!);
      const result = vault.getPinOtpCode(id, pinId);
      if (!result) throw new HttpError(404, '未找到动态码固定项');
      return sendJson(res, 200, result);
    }
    if (method === 'GET' && (m = /^\/api\/vault\/items\/([^/]+)\/accounts\/([^/]+)\/code$/.exec(p))) {
      const id = decodeURIComponent(m[1]!);
      const rowId = decodeURIComponent(m[2]!);
      const result = vault.getAccountOtpCode(id, rowId);
      if (!result) throw new HttpError(404, '未找到账号动态码');
      return sendJson(res, 200, result);
    }
    if (method === 'POST' && (m = /^\/api\/vault\/items\/([^/]+)\/accounts\/([^/]+)\/reveal$/.exec(p))) {
      assertVaultSessionOnly(req, vault);
      const id = decodeURIComponent(m[1]!);
      const rowId = decodeURIComponent(m[2]!);
      if (!vault.getItem(id)) throw new HttpError(404, '未找到条目');
      const value = vault.revealAccountPassword(id, rowId);
      return sendJson(res, 200, { id, rowId, value });
    }
    if (method === 'GET' && (m = /^\/api\/vault\/items\/([^/]+)$/.exec(p))) {
      const id = decodeURIComponent(m[1]!);
      const item = vault.getItem(id);
      if (!item) throw new HttpError(404, '未找到条目');
      return sendJson(res, 200, { item });
    }
    if (method === 'PATCH' && (m = /^\/api\/vault\/items\/([^/]+)(?:\/(?:pin-otp|account-group))?$/.exec(p))) {
      const id = decodeURIComponent(m[1]!);
      if (isInternalVaultItemId(id)) throw new HttpError(403, '受保护的内部条目不允许直接编辑');
      const body = await readJson(req);
      const { patch, opts, hasSecretWrite } = parseItemPatchBody(body);
      if (patch.t?.[INTERNAL_TYPE_KEY]) throw new HttpError(403, '受保护的内部条目不允许直接编辑');
      if (hasSecretWrite) {
        assertVaultSessionOnly(req, vault);
      }
      const item = vault.putItem(id, patch, opts);
      return sendJson(res, 200, { item });
    }
    if (method === 'DELETE' && (m = /^\/api\/vault\/items\/([^/]+)$/.exec(p))) {
      const id = decodeURIComponent(m[1]!);
      if (isInternalVaultItemId(id)) throw new HttpError(403, '受保护的内部条目不允许直接删除');
      let expectedRev = parseOptionalRev(q.get('rev'));
      if (expectedRev === undefined) {
        try {
          const body = await readJson(req);
          expectedRev = parseOptionalRev(body.rev ?? body.expectedRev);
        } catch {
          // 无请求体时允许忽略
        }
      }
      const item = vault.deleteItem(id, expectedRev !== undefined ? { expectedRev } : {});
      return sendJson(res, 200, { ok: true, item });
    }

    // ── 标签/分组定义 ──
    if (method === 'GET' && p === '/api/vault/tags') {
      const kind = q.get('kind');
      const tags = vault.listTags(
        kind === 'tag' || kind === 'group' ? { kind } : {},
      );
      return sendJson(res, 200, { tags });
    }
    if (method === 'PUT' && (m = /^\/api\/vault\/tags\/(.+)$/.exec(p))) {
      const name = decodeURIComponent(m[1]!);
      const body = await readJson(req);
      const patch: VaultTagPatch = {};
      if (typeof body.id === 'string') patch.id = body.id;
      if (body.kind === 'tag' || body.kind === 'group') patch.kind = body.kind;
      if (typeof body.label === 'string') patch.label = body.label;
      if (body.parent === null || typeof body.parent === 'string') patch.parent = body.parent;
      if (body.color === null || typeof body.color === 'string') patch.color = body.color;
      if (typeof body.sort === 'number' && Number.isFinite(body.sort)) patch.sort = body.sort;
      const expectedRev = parseOptionalRev(body.rev ?? body.expectedRev);
      const tag = vault.putTag(name, patch, expectedRev !== undefined ? { expectedRev } : {});
      return sendJson(res, 200, { tag });
    }
    if (method === 'DELETE' && (m = /^\/api\/vault\/tags\/(.+)$/.exec(p))) {
      const name = decodeURIComponent(m[1]!);
      const expectedRev = parseOptionalRev(q.get('rev'));
      const tag = vault.deleteTag(name, expectedRev !== undefined ? { expectedRev } : {});
      return sendJson(res, 200, { ok: true, tag });
    }

    // ── 回收站与历史 ──
    if (method === 'GET' && p === '/api/vault/trash') {
      return sendJson(res, 200, { items: vault.listTrash() });
    }
    if (method === 'POST' && (m = /^\/api\/vault\/trash\/([^/]+)\/restore$/.exec(p))) {
      const id = decodeURIComponent(m[1]!);
      const item = vault.restoreItem(id);
      return sendJson(res, 200, { ok: true, item });
    }
    if (method === 'GET' && (m = /^\/api\/vault\/history\/([^/]+)$/.exec(p))) {
      const id = decodeURIComponent(m[1]!);
      return sendJson(res, 200, { items: vault.getHistory(id) });
    }
  } catch (e) {
    if (e instanceof VaultLockedError) {
      return sendJson(res, e.status, { error: e.message, code: e.code });
    }
    if (e instanceof VaultConflictError) {
      return sendJson(res, 409, { error: 'conflict', current: e.current });
    }
    if (e instanceof HttpError) {
      throw e;
    }
    if (e instanceof Error) {
      throw new HttpError(400, e.message);
    }
    throw e;
  }

  throw new HttpError(404, '未找到');
}
