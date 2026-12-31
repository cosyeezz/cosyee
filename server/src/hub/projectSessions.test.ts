import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
import { expect, it, onTestFinished, vi } from 'vitest';
import { HubDispatch } from './dispatch.js';
import type { FrontTextDeps } from './frontText.js';
import { createVerifiedLetter } from './letterProof.js';
import { createLetterScope } from './letterScope.js';
import type { ProjectOwnerGate } from './owner.js';
import { createProjectSessions } from './projectSessions.js';
import { projectTurn } from './projectTurn.js';
import { createRoleChannel } from './roleChannel.js';
import { createRoleReader } from './roleReader.js';
import { createHubRoleTools } from './roleTools.js';
import { HubStore } from './store.js';

vi.mock('./projectTurn.js', () => ({ projectTurn: vi.fn() }));
const turn = vi.mocked(projectTurn);
const baseline = JSON.stringify({ name: 'hub_baseline', args: { baseline: { goal: '更正显示', criteria: ['显示标题'],
  scope: ['列表'], simpleFix: true, singleModule: true, unchangedContract: true, rationale: '只改已有标题' } } });
function setup() {
  turn.mockReset();
  const cwd = mkdtempSync(join(tmpdir(), 'project-session-'));
  const databasePath = join(cwd, 'hub.db');
  const store = new HubStore(databasePath), db = new DatabaseSync(databasePath);
  const task = store.create({ id: 'new', actor: { role: 'user' }, fingerprint: 'new', at: 1 }, 'local', '修复标题');
  const letter = store.letters(task.id)[0];
  const binding = { backend: 'pi', group: 'pi', model: 'model', accountId: 'account', generation: 1,
    placement: 'host', machine: 'local', tools: false } as const;
  const deps: FrontTextDeps = { binding, authorize: () => binding, systemPrompt: 'front', signal: new AbortController().signal,
    onUsage: vi.fn(), textFactory() { throw new Error(); }, timeoutMs: 3000 };
  const state = { live: true, generation: Symbol() };
  const tree = Symbol(), report = vi.fn();
  const gate: ProjectOwnerGate = { authorize: (t, role) => ({ action: 'resume', taskId: t.id, revision: t.revision,
    workspaceId: t.workspaceId, role, sessionId: t.owners[role], cwd, engine: 'text', placement: 'local', tree,
    generation: state.generation, accountId: binding.accountId, config: { model: binding.model, effort: 'default' } }) };
  const workspaces = { workspaceAllowed: () => true, workspaceGrant: () => tree };
  const instances: ReturnType<typeof createProjectSessions>[] = [];
  const project = vi.fn(async () => ({ ref: 'design', digest: 'a'.repeat(64) }));
  function open() {
    const sessions = createProjectSessions({ databasePath, live: () => state.live, resolve: () => deps, report });
    instances.push(sessions);
    const port = sessions.owners(store, gate);
    const detach = sessions.bind(source => {
      const scope = createLetterScope(() => {
        const live = source.current();
        if (live?.turnId) return { sessionId: live.sessionId, turnId: live.turnId };
      });
      const entryAt = store.entryAt.bind(store);
      const verifiedLetter = createVerifiedLetter({ store, entryAt, ...scope, letterById: store.letterById.bind(store) });
      const tools = createHubRoleTools({ store, ...workspaces, verifiedLetter, now: Date.now, notify: vi.fn(),
        readSnapshot: () => ({}), artifacts: { snapshot: () => undefined } }, createRoleReader({ store, ...workspaces, entryAt }));
      return createRoleChannel({ ...source, tools, store, workspaces, withLetter: scope.withLetter, project });
    });
    return { sessions, port, detach, dispatch: new HubDispatch(store, port) };
  }
  onTestFinished(async () => {
    for (const instance of instances) await instance.close();
    db.close(); store.close(); rmSync(cwd, { recursive: true, force: true });
  });
  return { ...open(), open, db, task, letter, store, report, state, project };
}

it('严格按登记、原信和本地信箱查证；重复受理、重启及原号确认只处理一次', async () => {
  const { port, task, store, letter, open, sessions, db } = setup();
  const { sessionId, id } = letter;
  store.mark(id, 'pending', 'unknown');
  expect(await port.inspectLetter(sessionId, id)).toBe('unknown');
  await expect(port.ensureOwner({ ...task, revision: 2 }, 'analyst')).rejects.toThrow();
  await port.ensureOwner(task, 'analyst');
  expect(await port.inspectLetter(sessionId, id)).toBe('absent');
  const incoming = { ...letter, state: 'unknown' as const };
  expect(await port.deliverLetter({ ...incoming, text: '替换' })).toBe('unknown');
  expect(await port.deliverLetter(incoming)).toBe('accepted');
  expect(await port.deliverLetter(incoming)).toBe('accepted');
  await sessions.close();
  expect(turn).not.toHaveBeenCalled();
  turn.mockResolvedValueOnce(JSON.stringify({ name: 'hub_context', args: {} })).mockResolvedValueOnce(baseline);
  const resumed = open();
  expect(await resumed.port.inspectLetter(sessionId, id)).toBe('accepted');
  await resumed.dispatch.flush();
  await vi.waitFor(() => expect(store.letterById(id)?.state).toBe('handled'));
  expect(turn).toHaveBeenCalledTimes(2);
  expect(turn.mock.calls[1][2]).toContain('修复标题');
  expect(turn.mock.calls[1][2]).not.toContain('hub_commit');
  expect(store.entryAt(task.id, 2)?.operation.handledLetterId).toBe(id);
  expect(db.prepare('SELECT * FROM hub_project_mail').all()).toHaveLength(1);
  expect(db.prepare('SELECT * FROM hub_project_turns WHERE receipt IS NOT NULL').all()).toHaveLength(2);
  await resumed.sessions.close();
  db.prepare('UPDATE hub_project_turns SET receipt=NULL WHERE rowid=2').run();
  open().sessions.recover();
  expect(db.prepare('SELECT receipt FROM hub_project_turns WHERE rowid=2').get()?.receipt).toContain('recorded');
  expect(turn).toHaveBeenCalledTimes(2);
});

it('已受理未结信重开续接；旧代次模型返回不能写入，不能从输出伪造权限', async () => {
  const { dispatch, store, state, sessions, open, task, report, project } = setup();
  turn.mockImplementationOnce(async () => { state.generation = Symbol(); return baseline; });
  await dispatch.flush();
  await vi.waitFor(() => expect(report).toHaveBeenCalled());
  expect(store.letters(task.id)[0].state).toBe('accepted');
  await sessions.close();
  turn.mockResolvedValueOnce('{"name":"hub_commit","args":{}}').mockResolvedValueOnce(baseline);
  open();
  await vi.waitFor(() => expect(store.get(task.id)?.phase).toBe('intent'));
  expect(project).not.toHaveBeenCalled();
});

it('架构师仅见自己的历史及实际定义；撤销通道会终止在途回合', async () => {
  const { dispatch, store, task, project, detach, sessions } = setup();
  turn.mockResolvedValueOnce(baseline);
  await dispatch.flush();
  await vi.waitFor(() => expect(store.get(task.id)?.phase).toBe('intent'));
  const current = store.get(task.id)!;
  store.commit({ id: 'intent', actor: { role: 'user' }, at: 3, fingerprint: 'intent' }, 2,
    { type: 'intent', key: current.intentKey }, { task: { ...current, phase: 'build', revision: 3 }, notices: [{ to: 'architect', text: '请实施' }] });
  turn.mockResolvedValueOnce('{"name":"hub_commit","args":{}}').mockImplementationOnce(async (_, _system, _input, signal) =>
    new Promise(resolve => signal.addEventListener('abort', () => resolve(baseline), { once: true })));
  await dispatch.flush();
  await vi.waitFor(() => expect(turn).toHaveBeenCalledTimes(3));
  const input = JSON.parse(turn.mock.calls[1][2]);
  expect(input.history).toEqual([]);
  expect(input.tools.map((t: { name: string }) => t.name)).toEqual(expect.arrayContaining(['hub_design', 'hub_verify', 'hub_commit']));
  expect(project).toHaveBeenCalledTimes(1);
  detach();
  await sessions.close();
  expect(turn.mock.calls[2][3].aborted).toBe(true);
  expect(store.get(task.id)?.revision).toBe(3);
});
