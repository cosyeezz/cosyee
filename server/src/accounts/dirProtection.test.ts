import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { StateStore } from '../workspaces.js';
import { createManagerAdapterDeps } from './adapters/managers.js';
import { AgyAccounts } from './agy.js';
import { CodeBuddyAccounts } from './codebuddy.js';
import { CodexAccounts } from './codex.js';
import { AccountDatabase } from './database.js';
import { DshAccounts } from './dsh.js';
import { allocateStagingDir } from './loginStaging.js';
import { PiAccounts } from './pi.js';

const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); vi.unstubAllEnvs(); });

const managers = {
  agy: deps => new AgyAccounts({ ...deps, resolveAgy: () => null }),
  codex: (deps, root) => new CodexAccounts({ ...deps, accountsRoot: () => root, baseHome: () => path.join(root, 'default'), resolveCodex: () => null }),
  codebuddy: deps => new CodeBuddyAccounts({ ...deps, resolveCodeBuddy: () => null }),
  dsh: deps => new DshAccounts({ ...deps, resolveDsh: () => null }),
  pi: (deps, root) => new PiAccounts({ ...deps, accountsRoot: () => root, resolvePi: () => null }),
} satisfies Record<string, (deps: { store: StateStore; onChanged(): void; occupied(id: string): boolean }, root: string) => { init(): void; dispose(): void }>;

it.each(Object.keys(managers) as (keyof typeof managers)[])('%s 启动清理保留仍被占用的登录目录，只删空闲的', family => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-dir-protect-'));
  const root = path.join(tmp, 'accounts');
  vi.stubEnv('COSYEE_HOME', tmp);
  vi.stubEnv(`COSYEE_${family.toUpperCase()}_ACCOUNTS_DIR`, root);
  const db = new AccountDatabase({ file: ':memory:' });
  const store = Object.create(StateStore.prototype, { accountDb: { value: db }, isAccountDisabled: { value: () => false },
    state: { get: () => db.legacyFields() } }) as StateStore;
  const stage = () => allocateStagingDir({ root, family, flowId: 'flow', db });
  const kept = stage(), free = stage();
  const manager = managers[family]({ store, onChanged: () => {}, occupied: id => id === kept.id }, root);
  cleanup.push(() => {
    manager.dispose(); db.close();
    if (path.dirname(tmp) === os.tmpdir() && path.basename(tmp).startsWith('cosyee-dir-protect-')) fs.rmSync(tmp, { recursive: true, force: true });
  });
  manager.init();
  expect([fs.existsSync(kept.dir), fs.existsSync(free.dir)]).toEqual([true, false]);
});

it('登录失败清理问的是账号所属管理器，Claude、接口和 Kiro 共用同一份账号目录', () => {
  const asked: string[] = [];
  const manager = (name: string) => ({ isDirProtected: (id: string) => { asked.push(`${name}:${id}`); return true; } });
  const deps = createManagerAdapterDeps({ accounts: manager('accounts'), kiro: manager('kiro'), agy: manager('agy'), codex: manager('codex'),
    pi: manager('pi'), codebuddy: manager('codebuddy'), dsh: manager('dsh') } as never);
  for (const [kind, name] of Object.entries({ claude: 'accounts', api: 'accounts', kiro: 'accounts', agy: 'agy', codex: 'codex',
    pi: 'pi', codebuddy: 'codebuddy', dsh: 'dsh' })) {
    expect(deps[kind as keyof typeof deps].isDirProtected('sample01')).toBe(true);
    expect(asked.pop()).toBe(`${name}:sample01`);
  }
});
