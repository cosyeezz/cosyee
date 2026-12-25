import type { PiAccounts } from '../../accounts/pi.js';
import { ensurePiCustomCapabilities } from '../../accounts/pi-status.js';
import { resolvePiInfo } from '../../delegate/pi.js';
import { createPiAdapter } from '../adapters/pi/index.js';
import { hasPiHistory } from '../adapters/acp/migrate.js';
import type { GuestInstall } from '../contract.js';
import { legacyDelegate } from './delegateBackend.js';

function locate() {
  const info = resolvePiInfo();
  if (info?.cliJs) return { command: process.execPath, args: [info.cliJs] };
  if (info?.rawPath) return { command: info.rawPath };
}

export function piPlacement(machine: string, source: () => PiAccounts | null,
  install: () => Promise<GuestInstall>, blocked?: (id: string) => unknown) {
  const listeners = new Set<() => void>();
  function eligible(accounts: PiAccounts, snapshot: ReturnType<PiAccounts['list']>,
    entry: ReturnType<PiAccounts['list']>['list'][number]) {
    const { id } = entry;
    const login = snapshot.login;
    if (!snapshot.installed || entry.disabled || !entry.loggedIn ||
        (login?.accountId === id && (login.status === 'starting' || login.status === 'waiting')) ||
        accounts.loggedIn(id) !== true) return;
    const ref = accounts.accountFor(id);
    if (ref?.id === id && ref.dir) return ref;
  }

  function current(id: string) {
    const accounts = source();
    if (!accounts) return;
    const snapshot = accounts.list();
    const entry = snapshot.list.find(row => row.id === id);
    return entry && eligible(accounts, snapshot, entry);
  }
  const piAdapter = createPiAdapter({
    machine, install, locate: async () => locate(),
    // 旧委派用 --session-id 落在账号自己的 sessions 下，按同一编号续接即可。
    async legacy(id) {
      const row = legacyDelegate('pi', id);
      const home = row && current(row.accountId)?.dir;
      if (!home || !await hasPiHistory(home, id)) return null;
      return { kind: row.kind, accountId: row.accountId, cwd: row.cwd, native: { kind: 'uuid', id } };
    },
    async prepare(id) {
      // 这次请求从本机发出，绑了节点的账号不能走
      const dir = current(id)?.dir;
      if (dir && !blocked?.(id)) await ensurePiCustomCapabilities(dir);
    },
    watchAccounts(cb) { listeners.add(cb); return () => { listeners.delete(cb); }; },
    async accounts() {
      const accounts = source();
      if (!accounts) return [];
      const snapshot = accounts.list();
      return snapshot.list.flatMap(entry => {
        const ref = eligible(accounts, snapshot, entry);
        if (!ref) return [];
        return [{ id: ref.id, label: entry.label, home: ref.dir, provider: ref.provider,
          state: 'ready' as const, isDefault: entry.delegateDefault === true }];
      });
    },
  });
  return {
    piAdapter,
    changed() { for (const cb of listeners) cb(); },
    piLaunch(id: string) {
      const ref = current(id);
      const cli = ref && locate();
      return ref && cli ? { ...cli, dir: ref.dir, provider: ref.provider } : undefined;
    },
  };
}
