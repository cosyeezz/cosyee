import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { EngineType, ResourcePolicy, SessionKind } from '@cosyee/shared';
import type { AdoptedSession, EngineAdapter, SessionParent } from '../contract.js';
import { fakeAdapter } from './fake-adapter.js';
import { RuntimeRegistry } from './index.js';
import type { Session } from './session.js';
import { createHostTestRegistry } from './testing.js';

const ALL_ENGINES: readonly EngineType[] = ['claude', 'codex', 'agy', 'pi', 'codebuddy', 'dsh', 'kirocli'];
const ALL_MODES: readonly SessionKind[] = ['chat', 'delegate', 'automation', 'oneshot'];

const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

interface CaseSpec {
  label: string;
  kind: SessionKind;
  ephemeral?: boolean;
  parent?: SessionParent;
  resources?: ResourcePolicy;
}

const CASES: readonly CaseSpec[] = [
  {
    label: 'chat',
    kind: 'chat',
    resources: { readOnly: false, tools: { disable: ['WebFetch'] } },
  },
  {
    label: 'chat + ephemeral',
    kind: 'chat',
    ephemeral: true,
    resources: { readOnly: true, tools: { disable: ['Bash'] } },
  },
  {
    label: 'delegate',
    kind: 'delegate',
    parent: { sessionId: 'parent-main-1', taskId: 'task-1' },
    resources: { readOnly: true, tools: { disable: ['WebSearch'] }, tuning: {} },
  },
  {
    label: 'automation',
    kind: 'automation',
    resources: { readOnly: false, tools: { disable: ['Edit'] } },
  },
  {
    label: 'oneshot',
    kind: 'oneshot',
    ephemeral: true,
    resources: { readOnly: true },
  },
];

function adapterFor(engine: EngineType, adopt?: EngineAdapter['adopt']): EngineAdapter {
  const { adapter } = fakeAdapter('local');
  return {
    ...adapter,
    type: engine,
    async accounts() {
      const list = await adapter.accounts();
      return list.map((item) => ({ ...item, ref: { ...item.ref, type: engine } }));
    },
    ...(adopt ? { adopt } : {}),
  };
}

describe('会话恢复后 SessionSpec 与新建逐字段一致', () => {
  it('adopt 认领恢复：七引擎四模式 + 聊天临时，与新建得到的 SessionSpec 逐字段相等', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'cosyee-spec-adopt-'));
    tempDirs.push(dir);
    const adoptedMap = new Map<string, AdoptedSession>();

    const openReg = createHostTestRegistry(
      ALL_ENGINES.map((engine) => adapterFor(engine)),
      { database: ':memory:', workRoot: dir },
    );
    const adoptReg = createHostTestRegistry(
      ALL_ENGINES.map((engine) => adapterFor(engine, async (id) => {
        const found = adoptedMap.get(id);
        return found && found.native.kind === engine ? found : null;
      })),
      { database: ':memory:', workRoot: dir },
    );
    try {

      for (const engine of ALL_ENGINES) {
        const eng = await openReg.get(engine);
        for (const c of CASES) {
          const sessionId = `${engine}-${c.label.replace(/\s+/g, '_')}`;
          const opened = (await eng.open({
            sessionId,
            cwd: dir,
            kind: c.kind,
            ephemeral: c.ephemeral,
            parent: c.parent,
            resources: c.resources,
          })) as Session;

          adoptedMap.set(sessionId, {
            native: { kind: engine, id: `native-${sessionId}` },
            accountId: opened.record.account.accountId,
            cwd: dir,
            kind: c.kind,
            parent: c.parent,
            model: opened.record.model,
            effort: opened.record.effort,
            ephemeral: opened.record.ephemeral,
            unattended: opened.record.unattended,
            resources: opened.record.resources,
          });

          const recovered = (await adoptReg.session(sessionId)) as Session;
          expect(recovered.spec, `${engine}/${c.label}`).toEqual(opened.spec);
        }
      }
    } finally {
      await openReg.dispose();
      await adoptReg.dispose();
    }
  });

  it('SQLite 重启恢复：七引擎持久化模式（chat/delegate/automation）重建 SessionSpec 逐字段相等', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'cosyee-spec-sqlite-'));
    tempDirs.push(dir);
    const db = path.join(dir, 'engine.sqlite');
    const saved = new Map<string, Session['spec']>();

    const first: RuntimeRegistry = createHostTestRegistry(
      ALL_ENGINES.map((engine) => adapterFor(engine)),
      { database: db, workRoot: dir },
    );
    try {
      for (const engine of ALL_ENGINES) {
        const eng = await first.get(engine);
        for (const c of CASES.filter((item) => !item.ephemeral && ALL_MODES.includes(item.kind))) {
          const sessionId = `sqlite-${engine}-${c.label}`;
          const opened = (await eng.open({
            sessionId,
            cwd: dir,
            kind: c.kind,
            parent: c.parent,
            resources: c.resources,
          })) as Session;
          saved.set(sessionId, structuredClone(opened.spec));
        }
      }
    } finally {
      await first.dispose();
    }

    const second: RuntimeRegistry = createHostTestRegistry(
      ALL_ENGINES.map((engine) => adapterFor(engine)),
      { database: db, workRoot: dir },
    );
    try {
      for (const [sessionId, expectedSpec] of saved) {
        const recovered = (await second.session(sessionId)) as Session;
        expect(recovered.spec, sessionId).toEqual(expectedSpec);
      }
    } finally {
      await second.dispose();
    }
  });
});
