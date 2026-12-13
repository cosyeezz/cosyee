import { TABS_CONTENT_LIMIT, TABS_HISTORY_DAYS, TABS_FREQUENT_VISITS, type TabsSettingsResponse,
  type TabsArchiveRequest } from '@cosyee/shared';
import { api, ApiError, type Connection } from '../lib/api';
import { batches, flush, saveBatch, type Batch } from '../lib/queue';
import { idleTab, site, day, type IdleTab } from './idle';

export const pages = { origins: ['<all_urls>'] };

async function visits(domain: string, now: number) {
  const startTime = now - TABS_HISTORY_DAYS * day;
  const hits = await chrome.history.search({ text: domain, startTime, maxResults: 10000 });
  let count = 0;
  for (const { url } of hits) {
    if (!url || !/^https?:/i.test(url) || site(url) !== domain) continue;
    const list = await chrome.history.getVisits({ url });
    count += list.filter(v => (v.visitTime ?? 0) >= startTime).length;
    if (count >= TABS_FREQUENT_VISITS) break;
  }
  return hits.length === 10000 ? Infinity : count;
}

async function candidates(c: Connection) {
  const cached = await chrome.storage.local.get(['settings', 'minutes']);
  let settings: TabsSettingsResponse | undefined = cached.settings;
  let online = true;
  try {
    settings = await api(c).settings();
    await flush(c.profileId, api(c));
  } catch (error) {
    if (!(error instanceof ApiError && ['OFFLINE', 'VAULT_DISABLED'].includes(error.code))) throw error;
    online = false;
  }
  const activated = await chrome.storage.session.get(null);
  const counts = new Map<string, number>();
  const now = Date.now();
  const result: IdleTab[] = [];
  for (const tab of await chrome.tabs.query({})) {
    const item = idleTab(tab, 0, now, activated['active:' + tab.id], settings, cached.minutes);
    if (!item) continue;
    const domain = site(item.url);
    if (!counts.has(domain)) counts.set(domain, await visits(domain, now));
    if (counts.get(domain)! < TABS_FREQUENT_VISITS) result.push(item);
  }
  return { online, result: result.sort((a, b) => a.dueAt - b.dueAt) };
}

export async function upcoming(c: Connection) {
  return (await candidates(c)).result;
}

async function content(item: IdleTab) {
  try {
    const [frame] = await chrome.scripting.executeScript({
      target: { tabId: item.id },
      func: (expected: string, limit: number) => location.href === expected ?
        document.body?.innerText.slice(0, limit) : undefined,
      args: [item.url, TABS_CONTENT_LIMIT],
    });
    return frame.result;
  } catch {
    return undefined;
  }
}

async function unchanged(item: IdleTab) {
  const tab = await chrome.tabs.get(item.id).catch(() => undefined);
  if (!tab || tab.url !== item.url) return false;
  const key = 'active:' + item.id;
  const activated = (await chrome.storage.session.get(key))[key];
  return idleTab(tab, 0, Date.now(), activated)?.lastActiveAt === item.lastActiveAt;
}

export async function scan(c: Connection, selected?: number[]) {
  const { online, result } = await candidates(c);
  const now = Date.now();
  const pending = result.filter(t => selected ? selected.includes(t.id) : t.dueAt <= now);
  if (!pending.length) return 0;
  const client = api(c);
  let allowed: Record<string, boolean> = {};
  if (online && await chrome.permissions.contains(pages)) {
    try {
      allowed = (await client.check({ urls: pending.map(t => t.url) })).allowed ?? {};
    } catch (error) {
      if (error instanceof ApiError && error.code === 'UNPAIRED') throw error;
    }
  }
  const items: TabsArchiveRequest['items'] = [];
  const tabs: IdleTab[] = [];
  for (const t of pending) {
    if (!await unchanged(t)) continue;
    const { url, title, lastActiveAt } = t;
    const text = allowed[url] === true ? await content(t) : undefined;
    items.push({ url, title, lastActiveAt, archivedAt: now, ...(text ? { content: text } : {}) });
    tabs.push(t);
  }
  if (!items.length) return 0;
  const batch: Batch = { profileId: c.profileId, items };
  if (online) {
    try {
      batch.ids = (await client.archive({ items })).ids;
    } catch (error) {
      if (!(error instanceof ApiError && ['OFFLINE', 'VAULT_DISABLED'].includes(error.code))) throw error;
    }
  }
  const key = crypto.randomUUID();
  await saveBatch(key, batch);
  const closed: number[] = [];
  for (const [i, t] of tabs.entries()) {
    if (await unchanged(t) && await chrome.tabs.remove(t.id).then(() => true, () => false)) closed.push(i);
  }
  batch.items = closed.map(i => items[i]);
  if (batch.ids) {
    const ids = batch.ids;
    batch.ids = closed.map(i => ids[i]).filter(Boolean);
  }
  await saveBatch(key, closed.length ? batch : undefined);
  if (closed.length) await chrome.notifications.create(key, {
    type: 'basic', title: 'Cosyee 标签归档', message: '已归档 ' + closed.length + ' 个标签',
    iconUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    buttons: [{ title: '撤销' }],
  });
  return closed.length;
}

export async function notification(key: string, undo: boolean, c?: Connection) {
  const batch = (await batches())[key];
  if (!batch || batch.undo) return;
  if (!undo) return saveBatch(key, { ...batch, dismissed: true });
  for (const item of batch.items) await chrome.tabs.create({ url: item.url, active: false });
  await saveBatch(key, batch.ids ? { ...batch, undo: true } : undefined);
  await chrome.notifications.clear(key);
  if (c?.profileId === batch.profileId && batch.ids) await flush(c.profileId, api(c));
}