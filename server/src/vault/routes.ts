// 通用加密存储 vault HTTP 路由处理（/api/vault/*），契约见 shared/src/vault.ts
import type { IncomingMessage, ServerResponse } from 'node:http';
import { HttpError } from '../workspaces.js';
import { VaultConflictError } from './db.js';
import type { VaultService } from './service.js';

export interface VaultRouteHelpers {
  readJson(req: IncomingMessage, maxBytes?: number): Promise<Record<string, unknown>>;
  sendJson(res: ServerResponse, status: number, body: unknown): void;
}

/** 处理 /api/vault/* 路由（不进入 agent 令牌白名单） */
export async function handleVaultRoute(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  p: string,
  vault: VaultService | undefined,
  helpers: VaultRouteHelpers,
): Promise<void> {
  if (!vault) throw new HttpError(404, '未找到');
  const { readJson, sendJson } = helpers;

  try {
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
    if (method === 'GET' && p === '/api/vault/trash') {
      return sendJson(res, 200, { items: vault.listTrash() });
    }
    let m: RegExpExecArray | null;
    if (method === 'POST' && (m = /^\/api\/vault\/trash\/([^/]+)\/([^/]+)\/restore$/.exec(p))) {
      const cat = decodeURIComponent(m[1]!);
      const id = decodeURIComponent(m[2]!);
      const record = vault.restore(cat, id);
      return sendJson(res, 200, { ok: true, record });
    }
    if (method === 'GET' && (m = /^\/api\/vault\/history\/([^/]+)\/([^/]+)$/.exec(p))) {
      const cat = decodeURIComponent(m[1]!);
      const id = decodeURIComponent(m[2]!);
      return sendJson(res, 200, { items: vault.getHistory(cat, id) });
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
  } catch (e) {
    if (e instanceof VaultConflictError) {
      return sendJson(res, 409, { error: 'conflict', current: e.current });
    }
    throw e;
  }

  throw new HttpError(404, '未找到');
}
