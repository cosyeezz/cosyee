import { fileAccountSites } from './claudeAccounts.js';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { CompressionProgress } from '@cosyee/shared';
import type { RunnerInit, TurnEndInfo } from '../../claude/runnerTypes.js';
import { FakeClaude } from '../adapters/claude/fake.js';
import { createClaudeAdapter } from '../adapters/claude/index.js';
import { createConformanceDir } from '../conformance/fixture.js';
import { createHostTestRegistry } from '../runtime/testing.js';
import { createV2MainEngine } from './mainEngine.js';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});
const config = { model: 'sonnet', effort: 'default' } as const;

/** 真实 Claude 驱动、运行时和宿主，只有命令行是假的 */
async function open() {
  vi.stubEnv('COSYEE_CLAUDE', 'fake-claude');
  const dir = await createConformanceDir();
  cleanups.push(() => dir.cleanup());
  const cli = new FakeClaude(dir.cwd);
  const registry = createHostTestRegistry([createClaudeAdapter({ ...fileAccountSites(),
    machine: 'local', baseHome: dir.cwd, version: async () => '2.1.351',
    accounts: {
      listAsync: async () => ({ list: [{ id: 'default', label: 'default', name: null, plan: null, loggedIn: true,
        disabled: false, isDefault: true, active: true }] }),
      dirFor: id => id === 'default' ? null : undefined, activeId: () => 'default', subagentClaudeId: () => 'default',
      sessionAccountState: () => ({ id: 'default', missing: false }),
    },
  })], { machine: 'local', workRoot: dir.cwd, database: path.join(dir.cwd, 'cosyee.sqlite'), spawn: cli.spawn });
  cleanups.push(() => registry.dispose());
  const sessionId = randomUUID();
  registry.store.save({ sessionId, kind: 'chat', account: { type: 'claude', machine: 'local', accountId: 'default' },
    cwd: dir.cwd, model: 'sonnet', revision: 0, createdAt: 1, lastActiveAt: 1 });
  const ends: TurnEndInfo[] = [], shown: string[] = [], progress: CompressionProgress[] = [];
  const exits = vi.fn(), failed = vi.fn();
  const main = createV2MainEngine({
    engine: 'claude', accountId: 'default', nativeId: () => undefined,
    init: { sessionId, cwd: dir.cwd, config, decisions: {
      compactContext: ({ phase }: { phase: string }) => (phase === 'before' ? '整理提示' : '【纪要】选甲'), resetCycle() {},
    }, hooks: {
      onStatus() {}, onExit: exits, onSettings() {}, onTurnEnd: (info: TurnEndInfo) => ends.push(info),
      onEvent: (e: { type?: string; text?: string }) => { if (e?.type === 'cosyee_user') shown.push(e.text ?? ''); },
    } } as unknown as RunnerInit,
    open: () => registry.session(sessionId), onCompression: p => progress.push(p), onSendFailed: failed,
  });
  cleanups.push(async () => { main.shutdown(); await main.whenClosed().catch(() => {}); });
  return { cli, main, registry, sessionId, ends, shown, progress, exits, failed };
}

it('整理轮结束全文随原回合编号交给宿主', async () => {
  const h = await open();
  const text = '交接说明\n保留下一步';
  h.cli.scripts.push([{ kind: 'text', text: '过程' }, { kind: 'text', text }]);
  h.main.send('整理', config);
  await expect.poll(() => h.ends[0]).toMatchObject({ text, turnId: expect.any(String), ok: true });
});

it.each(['压缩中已暂存', '取消瞬间', '取消后'])('Claude 手动压缩被停止，%s发的消息只送一次，后续照常', async when => {
  const h = await open();
  h.main.send('第一句', config);
  await expect.poll(() => h.ends.length).toBe(1);
  h.cli.compactGate = 'compact';
  h.main.send('/compact', config);
  await expect.poll(() => h.progress.at(-1)?.phase).toBe('compact');
  await expect.poll(() => h.cli.processes.flatMap(p => p.stdin).some(f => JSON.stringify(f).includes('/compact'))).toBe(true);
  if (when === '压缩中已暂存') {
    h.main.send('太早', config, 'early', 'next');
    await expect.poll(() => h.main.queueItems()).toMatchObject([{ id: 'early', held: 'compact' }]);
  }
  h.main.interrupt();
  if (when === '取消瞬间') h.main.send('太早', config, 'early', 'next');
  if (when === '取消后') {
    await expect.poll(() => h.progress.at(-1)?.phase).not.toBe('compact');
    h.main.send('太早', config, 'early', 'next');
  }
  await expect.poll(() => h.shown, { timeout: 8000 }).toEqual(['第一句', '太早']);
  h.main.send('再发一条', config, 'later', 'next');
  await expect.poll(() => h.shown, { timeout: 8000 }).toEqual(['第一句', '太早', '再发一条']);
  await expect.poll(async () => (await h.registry.session(h.sessionId)).state()).toMatchObject({ turn: null, queue: [], status: 'idle' });
  expect(h.registry.store.receipts.hasPending(h.sessionId)).toBe(false);
  const asked = h.cli.requests.map(r => JSON.stringify(r.messages)).join('\n');
  for (const text of ['太早', '再发一条']) expect(asked.split(text)).toHaveLength(2);
  expect(h.exits).not.toHaveBeenCalled();
  expect(h.failed).not.toHaveBeenCalled();
});
