import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AuxiliaryTranslateConfig, SubagentRoute } from '@cosyee/shared';
import { createMockFixture } from '../testing/mock-engine.js';
import { TranslateEngine } from '../../translate/engine.js';
import { createEngineRunnerFactory } from './oneshotRunner.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function tempCwd() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oneshot-runner-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function route(backend: string, group?: string): SubagentRoute {
  return { backend, ...(group !== undefined ? { group } : {}), model: 'small', effort: null } as unknown as SubagentRoute;
}

function tick(ms = 5) { return new Promise((resolve) => setTimeout(resolve, ms)); }
async function waitFor(check: () => boolean, ms = 1000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await tick();
  }
  throw new Error('等待超时');
}

describe('host/oneshotRunner', () => {
  it('创建 ephemeral 会话、warm 后运行一次，文本与工具策略符合预期', async () => {
    const f = createMockFixture();
    cleanups.push(() => f.dispose());
    const cwd = tempCwd();
    const factory = createEngineRunnerFactory({ registry: f.registry, cwd });
    const runner = factory.create({ backend: f.type, model: 'small', effort: null });
    expect(runner.oneShot).toBe(true);
    await runner.ready;
    expect(runner.accountId).toBe('first');
    f.script([{ kind: 'text', text: 'hello' }, { kind: 'end' }]);
    const deltas: string[] = [];
    const out = await runner.run({
      lang: 'zh', text: '原文', signal: new AbortController().signal, onDelta: (d) => deltas.push(d),
    });
    expect(out.text).toBe('hello');
    expect(deltas.join('')).toBe('hello');
    const req = (await f.lastRequest())!;
    expect(req.tools).toEqual([]);
    expect(req.model).toBe('small');
    expect(req.systemPrompt).toContain('翻译引擎');
    expect((req.messages[0]!.content[0] as { text: string }).text).toContain('原文');
    await expect(runner.run({
      lang: 'zh', text: 'again', signal: new AbortController().signal, onDelta: () => {},
    })).rejects.toThrow('翻译进程只能用一次');
  });

  it('TranslateEngine 待命预热命中，用完后补位到 ready', async () => {
    const f = createMockFixture();
    cleanups.push(() => f.dispose());
    const cwd = tempCwd();
    const factory = createEngineRunnerFactory({ registry: f.registry, cwd });
    const engine = new TranslateEngine({ factory, log: () => {} });
    cleanups.push(() => engine.dispose());
    const cfg = { route: route(f.type), warm: true, target: 'zh', alt: 'en' } as unknown as AuxiliaryTranslateConfig;
    engine.applyConfig(cfg);
    await waitFor(() => engine.state().status === 'ready');
    f.script([{ kind: 'text', text: '第一次' }, { kind: 'end' }]);
    const first = await engine.translate({
      lang: 'zh', text: 'a', signal: new AbortController().signal, onDelta: () => {},
    });
    expect(first.text).toBe('第一次');
    await waitFor(() => engine.state().status === 'ready');
    f.script([{ kind: 'text', text: '第二次' }, { kind: 'end' }]);
    const second = await engine.translate({
      lang: 'zh', text: 'b', signal: new AbortController().signal, onDelta: () => {},
    });
    expect(second.text).toBe('第二次');
  });
});
