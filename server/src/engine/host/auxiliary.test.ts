import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { SubagentRoute } from '@cosyee/shared';
import { createMockFixture } from '../testing/mock-engine.js';
import { createEngineOneShot, runAuxiliaryText } from './auxiliary.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function tempCwd() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oneshot-aux-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function route(backend: string, group?: string): SubagentRoute {
  return { backend, ...(group !== undefined ? { group } : {}), model: 'small', effort: null } as unknown as SubagentRoute;
}

describe('host/auxiliary', () => {
  it('runAuxiliaryText 走 oneShot、保留显式 systemPrompt、validate 清洗与无工具会话', async () => {
    const f = createMockFixture();
    cleanups.push(() => f.dispose());
    const cwd = tempCwd();
    f.script([{ kind: 'text', text: '  <clean>标题</clean>  ' }, { kind: 'end' }]);
    const out = await runAuxiliaryText(
      { registry: f.registry, cwd },
      {
        route: route(f.type),
        systemPrompt: '你是标题模型',
        userMessage: '帮我起标题',
        validate: (raw) => raw.replace(/<\/?clean>/g, '').trim(),
      },
    );
    expect(out.text).toBe('标题');
    expect(out.step.backend).toBe(f.type);
    expect(out.accountId).toBe('first');
    const req = (await f.lastRequest())!;
    expect(req.tools).toEqual([]);
    expect(req.systemPrompt).toBe('你是标题模型');
    expect((req.messages[0]!.content[0] as { text: string }).text).toBe('帮我起标题');
  });

  it('createEngineOneShot 支持非 Claude 引擎类型并返回文本', async () => {
    const f = createMockFixture();
    cleanups.push(() => f.dispose());
    const cwd = tempCwd();
    f.script([{ kind: 'text', text: '{"skill":null}' }, { kind: 'end' }]);
    const fn = createEngineOneShot({ registry: f.registry, cwd, type: f.type }, 'small');
    await expect(fn('sys', 'user', new AbortController().signal)).resolves.toBe('{"skill":null}');
    expect((await f.lastRequest())?.systemPrompt).toBe('sys');
    expect((await f.lastRequest())?.tools).toEqual([]);
  });
});
