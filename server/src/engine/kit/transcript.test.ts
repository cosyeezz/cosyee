import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { testSessions, type TestSessions } from '../../session/sessionFixture.js';
import { DotState } from '../../state.js';
import { StateStore } from '../../workspaces.js';
import { TestStores } from '../../../test-setup/state-stores.js';
import { TranscriptStore } from './transcript.js';
import { encodeCwd } from '../shared/pathIds.js';

let tmp: string;
let sessions: TestSessions;
const stores = new TestStores();
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-kit-'));
  vi.stubEnv('COSYEE_HOME', tmp);
  vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(tmp, 'claude'));
  sessions = testSessions(new DotState(stores.track(new StateStore(path.join(tmp, 'state.json')))));
});
afterEach(async () => {
  sessions?.transcripts.titles.close();
  await stores.close();
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true });
});

it('顺序追加、标题不打断父链、跨实例续写、版本命中、分页和 fork 均使用独立目录', async () => {
  const id = randomUUID();
  const cwd = path.join(tmp, 'a b', '测试');
  const store = new TranscriptStore(id, cwd);
  expect(store.file).toBe(path.join(tmp, 'engine-projects', encodeCwd(cwd), id + '.jsonl'));
  await Promise.all([store.user('first'), store.inject('hidden'), store.title('标题')]);
  await new TranscriptStore(id, cwd).user('second');
  const rows = fs.readFileSync(store.file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  expect(rows[0].parentUuid).toBeNull();
  expect(rows[1]).toMatchObject({ parentUuid: rows[0].uuid, isMeta: true });
  expect(rows[3]).toMatchObject({ parentUuid: rows[1].uuid, sessionId: id, cwd });
  expect(sessions.locateSync(id)?.file).toBe(store.file);
  const history = await sessions.historyVersioned(id, cwd);
  expect(history.entries?.at(-1)?.customTitle).toBe('标题');
  expect((await sessions.historyVersioned(id, cwd, history.version)).unchanged).toBe(true);
  const page = await sessions.historyVersioned(id, cwd, null, { turns: 1 });
  expect(page.hasMore).toBe(true);
  expect(page.entries?.[0]?.message.content).toBe('second');
  const fork = await sessions.transcripts.fork(id, cwd);
  expect((await sessions.locate(fork.sessionId))?.dir).toBe(path.dirname(store.file));
  const copy = new TranscriptStore(fork.sessionId, cwd);
  expect(JSON.parse(fs.readFileSync(copy.file, 'utf8').split('\n')[0]).sessionId).toBe(fork.sessionId);
  expect((await sessions.historyVersioned(fork.sessionId, cwd)).entries?.[0]?.message.content).toBe('first');
  expect(fs.existsSync(path.join(tmp, 'claude', 'projects'))).toBe(false);
});

it('拒绝越界 id，cc 同 id 优先', async () => {
  expect(() => new TranscriptStore('../escape', tmp)).toThrow();
  const id = randomUUID();
  await new TranscriptStore(id, tmp).user('engine');
  const dir = path.join(tmp, 'claude', 'projects', encodeCwd(tmp));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, id + '.jsonl');
  fs.writeFileSync(file, '');
  expect((await sessions.locate(id, tmp))?.file).toBe(file);
  expect(sessions.locateSync(id, tmp)?.file).toBe(file);
});
