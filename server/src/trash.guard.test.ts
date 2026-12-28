import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { encodeCwd } from './engine/shared/pathIds.js';
import { Pins } from './pins.js';
import { SessionStore, UNREADABLE_BINDING_ERROR } from './session/store.js';
import { DotState, writeJsonAtomicSync } from './state.js';
import { Trash } from './trash.js';
import { StateStore } from './workspaces.js';

const root = '11111111-1111-4111-8111-111111111111';
const child = '22222222-2222-4222-8222-222222222222';
const locate = async () => null;

function setup() {
  const events: string[] = [];
  const store = {
    getSkillOptSession: vi.fn(),
    state: { deleted: { [root]: { cwd: 'test' }, [child]: { cwd: 'test' } } },
    sessionOriginOf: (id: string) => id === child ? { sessionId: root } : undefined,
    clearSessionState: (id: string) => events.push('clear:' + id),
  };
  const dots = { isRunning: vi.fn((_id: string) => false), viewed: vi.fn() };
  const guard = {
    remove: vi.fn((id: string) => { events.push('remove:' + id); }),
    release: vi.fn(() => { events.push('release'); }),
  };
  const prepare = vi.fn(async (_ids: readonly string[]) => guard);
  const trash = new Trash(store as never, dots as never, { clear: vi.fn() } as never, Date.now, undefined, prepare);
  return { trash, guard, prepare, events, dots, store };
}

it('refuses the entire group when its runtime owner cannot release it', async () => {
  const { trash, prepare, events } = setup();
  prepare.mockRejectedValueOnce(Error('busy'));
  await expect(trash.purge(child, locate)).rejects.toThrow('busy');
  expect(events).toEqual([]);
  await trash.purge(child, locate);
  expect(prepare).toHaveBeenCalledWith([root, child]);
  expect(events).toEqual(['remove:' + root, 'clear:' + root, 'remove:' + child, 'clear:' + child, 'release']);
});

it('checks every member again after waiting for the runtime', async () => {
  const { trash, guard, prepare, dots, events } = setup();
  prepare.mockImplementationOnce(async () => {
    dots.isRunning.mockImplementation(id => id === child);
    return guard;
  });
  await expect(trash.purge(child, locate)).rejects.toMatchObject({ status: 409 });
  expect(events).toEqual(['release']);
});

it('releases ownership if runtime removal fails before clearing metadata', async () => {
  const { trash, guard, events } = setup();
  guard.remove.mockImplementationOnce(() => { throw Error('remove failed'); });
  await expect(trash.purge(child, locate)).rejects.toThrow('remove failed');
  expect(events).toEqual(['release']);
  await trash.purge(child, locate);
  expect(guard.release).toHaveBeenCalledTimes(2);
});

it('does not leave the local purge lock behind if release throws', async () => {
  const { trash, guard } = setup();
  guard.release.mockImplementationOnce(() => { throw Error('release failed'); });
  await expect(trash.purge(child, locate)).rejects.toThrow('release failed');
  await trash.purge(child, locate);
  expect(guard.release).toHaveBeenCalledTimes(2);
});

const tempDirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    const tmpRoot = fs.realpathSync.native(os.tmpdir());
    const rel = path.relative(tmpRoot, dir);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel) && path.basename(dir).includes('cosyee-')) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

it('永久删除读第二个成员阶段失败时保留全部文件并释放锁', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-trash-stage-'));
  tempDirs.push(dir);
  vi.stubEnv('CLAUDE_CONFIG_DIR', dir);
  const project = path.join(dir, 'projects', 'test');
  fs.mkdirSync(project, { recursive: true });
  const file = (id: string) => path.join(project, `${id}.jsonl`);
  for (const id of [root, child]) fs.writeFileSync(file(id), 'keep');
  const { store, trash, guard } = setup();
  store.getSkillOptSession.mockReturnValueOnce(null).mockImplementationOnce(() => { throw Error('stage'); });
  const find = async (id: string) => ({ dir: project, file: file(id), mtimeMs: 0 });
  await expect(trash.purge(child, find)).rejects.toThrow('stage');
  expect(guard.release).toHaveBeenCalledOnce();
  expect([root, child].map(id => fs.existsSync(file(id)))).toEqual([true, true]);
  await trash.purge(child, find);
  expect(guard.release).toHaveBeenCalledTimes(2);
});

it.each([
  ['暂时读不出', 'EBUSY'],
  ['读得出但写不进', 'EACCES'],
] as const)('永久删除前绑定文件%s时什么都不删，恢复后重试成功', async (_name, code) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-trash-precheck-'));
  tempDirs.push(dir);
  const claudeDir = path.join(dir, 'claude');
  const homeDir = path.join(dir, 'home');
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  vi.stubEnv('CLAUDE_CONFIG_DIR', claudeDir);
  vi.stubEnv('COSYEE_HOME', homeDir);

  const cwd = path.join(dir, 'ws');
  const projDir = path.join(claudeDir, 'projects', encodeCwd(cwd));
  fs.mkdirSync(path.join(projDir, root), { recursive: true });
  const jsonlFile = path.join(projDir, `${root}.jsonl`);
  const sideFile = path.join(projDir, root, 'note.txt');
  fs.writeFileSync(jsonlFile, '{"type":"user"}\n', 'utf8');
  fs.writeFileSync(sideFile, 'keep-me', 'utf8');

  const enginesFile = path.join(homeDir, 'session-engines.json');
  const original = JSON.stringify({ [root]: { engine: 'codex', accountId: 'cx-1' } });
  fs.writeFileSync(enginesFile, original, 'utf8');

  let blocked = true;
  const state = new StateStore(path.join(homeDir, 'state.json'));
  const sessionStore = new SessionStore({
    state,
    enginesFile,
    readRetries: 0,
    log: () => {},
    fsOps: {
      readFileSync: (f) => {
        if (blocked && code === 'EBUSY' && f === enginesFile) throw Object.assign(new Error('locked'), { code });
        return fs.readFileSync(f);
      },
      writeJsonAtomicSync: (f, data, tag) => {
        if (blocked && code === 'EACCES' && f === enginesFile) throw Object.assign(new Error('write denied'), { code });
        writeJsonAtomicSync(f, data, tag);
      },
    },
  });
  const dots = new DotState(state);
  const pins = new Pins(state);
  const prepare = vi.fn(async () => ({ remove: vi.fn(), release: vi.fn() }));
  const trash = new Trash(state, dots, pins, Date.now, undefined, prepare, sessionStore);
  trash.softDelete(root, cwd, 'test');
  state.state.sessionConfigs[root] = { engine: 'codex', model: 'gpt-5', effort: 'low' };

  const realLocate = async () => ({ dir: projDir, file: jsonlFile, mtimeMs: Date.now() });
  await expect(trash.purge(root, realLocate)).rejects.toThrow(code === 'EBUSY' ? UNREADABLE_BINDING_ERROR : 'write denied');
  expect(prepare).not.toHaveBeenCalled();
  expect(fs.existsSync(jsonlFile)).toBe(true);
  expect(fs.existsSync(sideFile)).toBe(true);
  expect(trash.isDeleted(root)).toBe(true);
  expect(state.state.sessionConfigs[root]).toMatchObject({ model: 'gpt-5' });
  expect(fs.readFileSync(enginesFile, 'utf8')).toBe(original);

  blocked = false;
  await trash.purge(root, realLocate);
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(fs.existsSync(jsonlFile)).toBe(false);
  expect(fs.existsSync(sideFile)).toBe(false);
  expect(trash.isDeleted(root)).toBe(false);
  expect(sessionStore.hasEngineBinding(root)).toBe(false);
  state.closeAccounts();
});
