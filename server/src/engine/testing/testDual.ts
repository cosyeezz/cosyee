import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SessionStore } from '../../session/store.js';
import { StateStore } from '../../workspaces.js';
import { DualApplication } from '../host/application.js';
import type { LocalDualOptions } from '../host/localTypes.js';

type Options = Omit<LocalDualOptions, 'createAppTools'>;

/** 直接构造 Manager 的测试用的会话存储：在临时目录建独立实例，不碰正式数据。 */
export function testSessionStore(): SessionStore {
  const dir = path.join(os.tmpdir(), 'cosyee-test-session', randomUUID());
  fs.mkdirSync(dir, { recursive: true });
  return new SessionStore({ state: new StateStore(path.join(dir, 'state.json')), enginesFile: path.join(dir, 'session-engines.json') });
}

/** 直接构造 Manager 的测试用的引擎宿主：没有账号，用到时才在临时目录建库，不会启动 CLI。 */
export function testDual(options: Partial<Options> = {}): DualApplication {
  const database = options.database ?? path.join(os.tmpdir(), 'cosyee-test-dual', randomUUID(), 'engine.sqlite');
  return new DualApplication(() => ({
    accounts: {
      listAsync: async () => ({ list: [] }), dirFor: () => undefined, activeId: () => 'default',
      subagentClaudeId: () => 'default', sessionAccountState: () => ({ id: null, missing: false }), resolveApi: () => null,
    } as unknown as Options['accounts'],
    codexAccounts: { list: () => ({ list: [] }), accountFor: () => null } as unknown as Options['codexAccounts'],
    ...options, database,
  }), undefined, database);
}
