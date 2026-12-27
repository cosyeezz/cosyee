import { fileAccountSites } from '../host/claudeAccounts.js';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { vmAccountRoot } from '../../accounts/isolated.js';
import { encodeCwd } from '../shared/pathIds.js';
import type { EngineAdapter } from '../contract.js';
import { createClaudeAdapter, type ClaudeOptions } from './claude/index.js';
import { createCodexAdapter } from '../host/codexFamily.js';
import { createPiAdapter } from './pi/index.js';

const id = '33333333-3333-4333-8333-333333333333';
const cwd = join(tmpdir(), 'project');
const none = { list: () => ({ list: [] }) };
type Options<T extends (o: never) => unknown> = Parameters<T>[0];

const engines: [string, object, string, string, (home: string) => EngineAdapter][] = [
  ['claude', { type: 'system', subtype: 'compact_boundary' }, id, join('projects', encodeCwd(cwd), id + '.jsonl'),
    home => createClaudeAdapter({ ...fileAccountSites(), machine: 'local', baseHome: home, version: async () => '2.1.351', accounts: none } as unknown as ClaudeOptions)],
  ['thread', { type: 'compacted', payload: {} }, id, join('sessions', '2026', '12', '01', `rollout-2026-12-01T00-00-00-${id}.jsonl`),
    home => createCodexAdapter({ machine: 'local', accounts: { ...none, accountFor: () => ({ dir: home }) } } as Options<typeof createCodexAdapter>)],
  ['file', { type: 'compaction', summary: '略' }, 'one.jsonl', join('sessions', 'one.jsonl'),
    home => createPiAdapter({ machine: 'local', accounts: async () => [{ id: 'a', label: 'a', home, state: 'ready' }],
      install: async () => { throw Error('不安装'); } })],
];

it.each(engines)('%s：只认 since 之后的压缩记录，读不出来就抛错', async (kind, mark, nativeId, file, create) => {
  const home = mkdtempSync(join(tmpdir(), 'cosyee-compacted-'));
  const path = join(home, file);
  const query = (since: number) => create(home).compactedAfter!({ native: { kind, id: nativeId }, accountId: 'a', cwd, since });
  await expect(query(0)).rejects.toMatchObject({ code: expect.any(String) });
  mkdirSync(dirname(path), { recursive: true });
  const at = Date.parse('2026-12-01T00:00:00.000Z');
  const line = JSON.stringify({ ...mark, timestamp: new Date(at).toISOString() });
  // 正文里提到这个词不算。
  const quoted = JSON.stringify({ type: 'user', timestamp: '2026-12-02T00:00:00.000Z', text: JSON.stringify(mark) });
  writeFileSync(path, [quoted, line, ''].join('\n'));
  expect(await query(at)).toBe(true);
  expect(await query(at + 1)).toBe(false);
  writeFileSync(path, [quoted, line.slice(0, -5)].join('\n'));
  await expect(query(0)).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
});

it('虚拟机里的 Codex 会话从本机挂载目录读压缩记录', async () => {
  vi.stubEnv('COSYEE_HOME', mkdtempSync(join(tmpdir(), 'cosyee-compacted-')));
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const [kind, mark, nativeId, file, create] = engines[1];
  const home = join(vmAccountRoot('codex'), 'a');
  const path = join(home, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ ...mark, timestamp: '2026-12-01T00:00:00.000Z' }) + '\n');
  expect(await create(home).compactedAfter!({ native: { kind, id: nativeId }, accountId: 'a', cwd, since: 0 })).toBe(true);
});
