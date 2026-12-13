import type { IncomingMessage, ServerResponse } from 'node:http';
import { TABS_ERROR_STATUS, TABS_EXT_PREFIX, type TabsArchiveRequest, type TabsClassifyBookmarksRequest } from '@cosyee/shared';
import { requireValid, strings, TabsError, type TabsService } from './service.js';
import { webUrl } from './domain.js';

type Body = Record<string, unknown>;
type Extension = { extensionId?: string; profileId?: string };
const time = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER;

export async function handleTabsRoute(tabs: TabsService, req: IncomingMessage, res: ServerResponse, url: URL,
  readJson: (req: IncomingMessage, limit?: number) => Promise<Body>,
  sendJson: (res: ServerResponse, status: number, value: unknown) => void, ext?: Extension) {
  try {
    if (!tabs.vault.isEnabled()) throw new TabsError('VAULT_DISABLED');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    const body = req.method === 'POST' ? await readJson(req, 8 * 1024 * 1024) : {};
    const value = ext ? await extension(tabs, ext, req.method + ' ' + url.pathname.slice(TABS_EXT_PREFIX.length), url.searchParams, body)
      : web(tabs, req.method, url.pathname, body);
    sendJson(res, 200, value);
  } catch (e) {
    if (!(e instanceof TabsError)) throw e;
    sendJson(res, TABS_ERROR_STATUS[e.code], { code: e.code, error: e.message });
  }
}

function web(tabs: TabsService, method: string | undefined, path: string, body: Body) {
  if (method === 'POST' && path === '/api/tabs/pair-code') return tabs.pairings.issue();
  if (method === 'GET' && path === '/api/tabs/profiles') return { profiles: tabs.profiles() };
  const update = /^\/api\/tabs\/profiles\/([^/]+)$/.exec(path);
  if (method === 'POST' && update) return { profile: tabs.update(update[1], body) };
  const revoke = /^\/api\/tabs\/pairings\/([^/]+)$/.exec(path);
  if (method === 'DELETE' && revoke) {
    tabs.pairings.revoke(revoke[1]);
    return { ok: true };
  }
  throw new TabsError('NOT_FOUND');
}

async function extension(tabs: TabsService, ext: Extension, route: string, query: URLSearchParams, body: Body) {
  if (route === 'POST pair') {
    const email = typeof body.email === 'string' ? body.email.trim() : null;
    const name = typeof body.name === 'string' && body.name.trim() || email;
    requireValid(name && typeof body.code === 'string');
    if (!ext.extensionId) throw new TabsError('FORBIDDEN');
    return tabs.pair(ext.extensionId, body.code, name, email || null);
  }
  const id = ext.profileId;
  if (!id) throw new TabsError('FORBIDDEN');
  const scope = query.get('scope') ?? 'self';
  switch (route) {
    case 'GET settings': return tabs.settings(id);
    case 'POST check':
      requireValid(strings(body.urls));
      return tabs.check(id, body.urls);
    case 'POST archive':
      requireValid(Array.isArray(body.items) && body.items.every(x => x && typeof x.url === 'string' && webUrl(x.url)
        && typeof x.title === 'string' && time(x.archivedAt) && time(x.lastActiveAt)
        && (x.content === undefined || typeof x.content === 'string')));
      // Chrome 的 tab.lastAccessed 带小数毫秒，统一取整后入库。
      return tabs.archive(id, (body.items as TabsArchiveRequest['items']).map(x =>
        ({ ...x, archivedAt: Math.floor(x.archivedAt), lastActiveAt: Math.floor(x.lastActiveAt) })));
    case 'POST restore':
      requireValid(typeof body.id === 'string');
      return tabs.remove(id, [body.id], true);
    case 'POST undo-archive':
      requireValid(strings(body.ids));
      return tabs.remove(id, body.ids, false);
    case 'GET items': return tabs.items(id, scope, query.get('q') ?? '');
    case 'GET stats': return tabs.items(id, scope).stats;
    case 'POST ai-search':
      requireValid(typeof body.q === 'string' && body.q.trim());
      return tabs.search(id, body.q);
    case 'POST classify-bookmarks':
      requireValid(strings(body.categories) && Array.isArray(body.items)
        && body.items.every(x => x && strings([x.id, x.title, x.url])));
      return tabs.ai.classify({ items: body.items as TabsClassifyBookmarksRequest['items'], categories: body.categories });
    case 'POST heartbeat': return { ok: true };
    default: throw new TabsError('NOT_FOUND');
  }
}
