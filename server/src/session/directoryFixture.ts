import { setTestRunning } from './sessionFixture.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { BUILTIN_PRICES, type StopInfo } from '@cosyee/shared';
import { onTestFinished, vi } from 'vitest';
import { stubFixtureHome } from '../../test-setup/fixture-home.js';
import { TestStores } from '../../test-setup/state-stores.js';
import { createHandler, type HttpDeps } from '../http.js';
import { projectsDir } from '../paths.js';
import { encodeCwd } from '../engine/shared/pathIds.js';
import { Pins } from '../pins.js';
import { testSessions, type TestSessions } from './sessionFixture.js';
import type { SessionDeps } from './index.js';
import { DotState } from '../state.js';
import { Trash } from '../trash.js';
import { StateStore } from '../workspaces.js';

export const cwd = path.resolve('/synthetic');
export const epoch = Date.UTC(2025, 0, 1);
export const engines = ['claude', 'agy', 'pi', 'codex', 'kirocli', 'codebuddy', 'dsh'] as const;
export function stop(state: StopInfo['state']): StopInfo {
  return { kind: 'interrupted', state, attempts: 1, at: epoch, reason: '中断' };
}

export function directoryFixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-directory-'));
  const stores = new TestStores();
  const opened = new Set<TestSessions>();
  let clock = epoch;
  stubFixtureHome(tmp);
  const store = stores.track(new StateStore(path.join(tmp, 'state.json')));
  const dots = new DotState(store);
  const pins = new Pins(store, {
    now: () => ++clock, hasStatus: id => dots.dot(id) !== null,
    isPeer: id => id === 'peer' || id === 'stage',
  });
  const trash = new Trash(store, dots, pins);
  onTestFinished(async () => {
    vi.restoreAllMocks();
    pins.dispose();
    for (const query of opened) query.transcripts.titles.close();
    await stores.close();
    vi.unstubAllEnvs();
    if (path.dirname(tmp) !== os.tmpdir() || !path.basename(tmp).startsWith('cosyee-directory-')) throw new Error(tmp);
    await fs.promises.rm(tmp, { recursive: true, force: true, maxRetries: 3 });
  });
  const roots = [projectsDir(), path.join(tmp, 'engine-projects')].map(root => path.join(root, encodeCwd(cwd)));
  for (const dir of roots) fs.mkdirSync(dir, { recursive: true });
  function write(id: string, index: number, entries: unknown[], mtime = epoch + 60_000) {
    const file = path.join(roots[index % 2]!, `${id}.jsonl`);
    fs.writeFileSync(file, entries.map(e => JSON.stringify(e)).join('\n') + '\n');
    fs.utimesSync(file, new Date(mtime), new Date(mtime));
    return file;
  }
  function open(extra: Partial<SessionDeps> = {}) {
    const sessions = testSessions(dots, {
      pins, trash, hasLiveRunner: id => id === 'new' && dots.isRunning(id),
      isDeleted: id => trash.isDeleted(id), pinKind: id => pins.kind(id),
      ...extra,
    });
    opened.add(sessions);
    const handler = createHandler({
      port: () => 4321, sessions, store, pins, trash,
      manager: { hasLiveRunner: (id: string) => id === 'new' && dots.isRunning(id) },
      pricing: { table: () => BUILTIN_PRICES },
    } as unknown as HttpDeps);
    async function request(route: string, expectedStatus = 200) {
      const url = `/api/${route}${route.includes('?') ? '&' : '?'}cwd=${encodeURIComponent(cwd)}`;
      const req = { method: 'GET', url, headers: { host: '127.0.0.1:4321' }, socket: { remoteAddress: '127.0.0.1' } };
      let status = 0, body = '';
      const res = { writeHead(code: number) { status = code; }, end(data: string) { body = data; } };
      await handler(req as IncomingMessage, res as unknown as ServerResponse);
      if (status !== expectedStatus) throw new Error(`${route}: ${status} ${body.slice(0, 200)}`);
      return body;
    }
    return {
      sessions, request,
      get: async (route: string, status?: number): Promise<unknown> => JSON.parse(await request(route, status)),
      close() { sessions.transcripts.titles.close(); opened.delete(sessions); },
    };
  }
  return { dots, pins, store, roots, write, open };
}

export function question(id: string, at = epoch) {
  return { type: 'user', uuid: id, parentUuid: null, timestamp: new Date(at).toISOString(), message: { role: 'user', content: `问题 ${id}` } };
}

export function mixedDirectory() {
  const f = directoryFixture();
  const { dots, pins, store, write, roots } = f;
  const accounts = new Map([['pi', { id: 'paused', disabled: true }]]);
  const query = f.open({
    engineOf: id => engines.find(engine => engine === id) ?? 'claude',
    accountOf: id => accounts.get(id)?.id ?? null,
    accountMissingOf: id => id === 'agy' || !!accounts.get(id)?.disabled,
    isDraft: id => id === 'draft',
    hiddenOf: id => id === 'stage' ? { target: 'skill:cosyee:browser', stage: 'struct' } : null,
    persistentOf: id => id === 'pi' ? 2 : 0,
    planOf: id => id === 'dsh' ? { origin: { kind: 'handoff', sessionId: 'claude' } } : null,
  });
  for (const [i, id] of [...engines, 'stage', 'removed', 'released'].entries()) {
    const at = epoch + (i + 1) * 1000;
    const entries: unknown[] = [question(id, at), { type: 'custom-title', customTitle: `旧 ${id}`, timestamp: new Date(epoch + 50_000).toISOString() }];
    if (id === 'claude') entries.push({
      type: 'assistant', uuid: 'reply', parentUuid: id, timestamp: new Date(at + 100).toISOString(),
      message: { role: 'assistant', id: 'msg', model: 'synthetic', usage: { input_tokens: 11, output_tokens: 5 }, content: [
        { type: 'text', text: '回复' }, { type: 'tool_use', id: 'tool', name: 'Agent', input: { description: '检查' } },
      ] },
    });
    write(id, i, entries);
  }
  const sub = path.join(roots[0]!, 'claude', 'subagents');
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, 'agent-a1.meta.json'), JSON.stringify({ toolUseId: 'tool' }));
  fs.writeFileSync(path.join(sub, 'agent-a1.jsonl'), JSON.stringify(question('child')) + '\n');
  fs.writeFileSync(path.join(roots[1]!, 'released.desktop-released.json'), '{}');
  store.state.deleted.removed = { cwd, title: '删除时标题', deletedAt: 2 };
  store.state.deleted.gone = { cwd, title: '文件已丢失', deletedAt: 3 };
  query.sessions.transcripts.titles.save('claude', cwd, '手工', 'manual');
  query.sessions.transcripts.titles.seed('agy', cwd, '待生成');
  setTestRunning(dots, 'claude', true);
  dots.setWaiting('agy', true);
  dots.setBackground('agy', 1);
  dots.setStop('codex', stop('stopped'));
  dots.setStop('kirocli', stop('compacting'));
  dots.setBackground('codebuddy', 1, 'delegate');
  setTestRunning(dots, 'new', true);
  dots.setAttention('draft', true);
  for (const id of ['new', 'draft', 'stage', 'peer']) pins.onStatus(id, cwd, true);
  for (const id of ['agy', 'missing', 'claude']) pins.pin(id, cwd);
  return { ...f, ...query };
}
