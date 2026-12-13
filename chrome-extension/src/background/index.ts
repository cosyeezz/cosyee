import { BOOKMARK_SCAN_INTERVAL_MINUTES, TABS_DEFAULT_PORT, TABS_SCAN_INTERVAL_MINUTES } from '@cosyee/shared';
import { api, ApiError, connection, pair } from '../lib/api';
import type { Action, ConnectionState, Operations, Request, Response } from '../lib/messages';
import { flush } from '../lib/queue';
import * as tabs from '../tabs';
import * as marks from '../bookmarks';

async function email() {
  return (await chrome.identity.getProfileUserInfo({ accountStatus: chrome.identity.AccountStatus.ANY })).email || null;
}

async function dispatch(m: Request): Promise<Operations[Action][1]> {
  const c = await connection();
  switch (m.type) {
    case 'connection': {
      let state: ConnectionState = 'unpaired';
      if (c) {
        try {
          await api(c).settings();
          state = 'connected';
          await flush(c.profileId, api(c));
        } catch (e) {
          if (!(e instanceof ApiError)) throw e;
          if (e.code === 'VAULT_DISABLED') state = 'vaultDisabled';
          else if (e.code === 'OFFLINE') state = 'offline';
          else if (e.code === 'UNPAIRED') state = 'unpaired';
          else throw e;
        }
      }
      return { state, port: c?.port ?? TABS_DEFAULT_PORT, pages: await chrome.permissions.contains(tabs.pages),
        minutes: (await chrome.storage.local.get('minutes')).minutes ?? null };
    }
    case 'pair': {
      const address = await email();
      const name = m.name?.trim();
      if (address) return pair(m.port, { code: m.code, email: address, name });
      if (!name) throw new Error('请填写名称');
      return pair(m.port, { code: m.code, name });
    }
    case 'requestPages': return chrome.permissions.request(tabs.pages);
    case 'profile': return { email: await email(), profileId: c?.profileId,
      settings: (await chrome.storage.local.get('settings')).settings };
    case 'debug':
      if (m.minutes !== null && (!Number.isFinite(m.minutes) || m.minutes <= 0)) throw new Error('分钟数无效');
      await chrome.storage.local.set({ minutes: m.minutes });
      return true;
    case 'stats': return { open: (await chrome.tabs.query({})).length,
      remote: c ? await api(c).stats({ scope: m.scope }).catch(() => null) : null };
    case 'bookmarks': return marks.status();
    case 'preview': return (await marks.preview(c && api(c)))!;
    case 'confirm': return marks.confirm();
    case 'undoBookmarks': await marks.undo(); return true;
    case 'backup': return marks.backup();
  }
  if (!c) throw new ApiError('UNPAIRED', '请先配对');
  switch (m.type) {
    case 'search': return api(c).items({ q: m.q, scope: m.scope });
    case 'idle': return tabs.upcoming(c);
    case 'archiveNow': return tabs.scan(c, m.ids);
    case 'restore':
      if (!/^https?:\/\//i.test(m.url)) throw new Error('网址无效');
      await chrome.tabs.create({ url: m.url });
      return api(c).restore({ id: m.id });
    case 'aiSearch': return api(c).ai({ q: m.q });
  }
}

// 同一 worker 内串行更新队列和撤销记录，避免定时任务与弹窗覆盖彼此。
let tail = Promise.resolve();
function run(task: () => Promise<unknown>) {
  tail = tail.then(task).then(() => {}, error => console.error(error));
}
chrome.runtime.onMessage.addListener((message: Request, sender, reply: (r: Response) => void) => {
  if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(''))) return;
  run(async () => {
    try {
      reply({ ok: true, data: await dispatch(message) });
    } catch (e) {
      reply({ ok: false, code: e instanceof ApiError ? e.code : 'ERROR',
        error: e instanceof Error ? e.message : String(e) });
    }
  });
  return true;
});
chrome.tabs.onActivated.addListener(({ tabId }) => {
  void chrome.storage.session.set({ ['active:' + tabId]: Date.now() });
});
chrome.tabs.onRemoved.addListener(id => { void chrome.storage.session.remove('active:' + id); });
chrome.bookmarks.onMoved.addListener((id, info) => {
  if (!marks.selfMove(id, info.parentId)) run(() => marks.userMoved(id, info.parentId));
});
chrome.notifications.onButtonClicked.addListener(key => run(async () =>
  tabs.notification(key, true, await connection())));
chrome.notifications.onClosed.addListener(key => run(() => tabs.notification(key, false)));

chrome.alarms.onAlarm.addListener(({ name }) => run(async () => {
  const c = await connection();
  if (name === 'tabs' && c) await tabs.scan(c);
  if (name === 'bookmarks') await marks.preview(c && api(c), true);
}));
async function ensureAlarms() {
  for (const [name, periodInMinutes] of Object.entries({
    tabs: TABS_SCAN_INTERVAL_MINUTES, bookmarks: BOOKMARK_SCAN_INTERVAL_MINUTES,
  })) {
    if (!(await chrome.alarms.get(name))) await chrome.alarms.create(name, { periodInMinutes });
  }
}
void ensureAlarms();
