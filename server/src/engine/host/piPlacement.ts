import type { PiAccounts } from '../../accounts/pi.js';
import { ensurePiAgentDir, ensurePiCompactionSettings } from '../../accounts/pi-env.js';
import { ensurePiCustomCapabilities, PiModelManagementError, plainPiAccountDir } from '../../accounts/pi-status.js';
import { piAccountsRoot } from '../../paths.js';
import { resolvePiInfo } from '../../delegate/pi.js';
import { createPiAdapter, type PiCompactionModel } from '../adapters/pi/index.js';
import { hasPiHistory } from '../adapters/acp/migrate.js';
import { EngineFault, fault, type GuestInstall } from '../contract.js';
import { isTesting } from '../runtime/diagnostic.js';
import { resolveNodeBin } from '../runtime/nodeBin.js';
import { legacyDelegate } from './delegateBackend.js';

function rethrowPiFault(e: unknown): never {
  if (e instanceof EngineFault) throw e;
  const msg = e instanceof Error ? e.message : String(e);
  throw fault(e instanceof PiModelManagementError ? 'ENGINE_UNAVAILABLE' : 'INVALID_ARGUMENT', msg, { cause: e });
}

function locate() {
  const info = resolvePiInfo();
  if (info?.cliJs) return { command: resolveNodeBin(), args: [info.cliJs] };
  if (info?.rawPath) return { command: info.rawPath };
}

export function piPlacement(machine: string, source: () => PiAccounts | null,
  install: () => Promise<GuestInstall>, blocked?: (id: string) => unknown,
  isVmAccount?: (id: string) => boolean) {
  const listeners = new Set<() => void>();
  const cachedCompactionModels = new Map<string, { dir: string; models: readonly PiCompactionModel[] }>();
  const latestTicket = new Map<string, number>();
  let seq = 0;

  function eligible(accounts: PiAccounts, snapshot: ReturnType<PiAccounts['list']>,
    entry: ReturnType<PiAccounts['list']>['list'][number]) {
    const { id } = entry;
    const login = snapshot.login;
    if ((!snapshot.installed && !isVmAccount?.(id)) || (entry.disabled && !isTesting('pi', id)) || !entry.loggedIn ||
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
    async prepare(id, opts) {
      const dir = current(id)?.dir;
      if (!dir) return;
      const ticket = ++seq;
      latestTicket.set(id, ticket);
      const refresh = opts?.refresh === true;
      const root = piAccountsRoot();
      try {
        if (refresh) plainPiAccountDir(dir, root, true);
        ensurePiAgentDir(dir);
        const cached = cachedCompactionModels.get(id);
        if (cached && cached.dir === dir) ensurePiCompactionSettings(dir, cached.models);
        // 这次请求从本机发出，绑了节点的账号不能走
        if (!blocked?.(id)) await ensurePiCustomCapabilities(dir, refresh, root);
      } catch (e) {
        rethrowPiFault(e);
      }
      return { ticket };
    },
    checkDir(id) {
      const dir = current(id)?.dir;
      if (!dir) return;
      try { plainPiAccountDir(dir, piAccountsRoot(), true); }
      catch (e) { rethrowPiFault(e); }
    },
    noteModels(id, { ticket, refresh, models }) {
      const dir = current(id)?.dir;
      if (!dir || !models.length) return;
      if (refresh) {
        try { plainPiAccountDir(dir, piAccountsRoot(), true); }
        catch (e) { rethrowPiFault(e); }
      }
      const latest = latestTicket.get(id) ?? 0;
      if (ticket !== undefined && ticket < latest) return;
      if (ticket !== undefined) latestTicket.set(id, ticket);
      ensurePiCompactionSettings(dir, models);
      cachedCompactionModels.set(id, { dir, models });
    },
    noteAuth(id, payload) {
      const accounts = source();
      if (!accounts?.accountFor(id)) return;
      if (payload.ok) accounts.noteAuthOk(id);
      else accounts.noteAuthError(id, payload.message);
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
          state: entry.disabled ? 'disabled' as const : 'ready' as const, isDefault: entry.delegateDefault === true }];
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
