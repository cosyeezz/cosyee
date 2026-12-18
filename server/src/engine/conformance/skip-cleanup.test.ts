import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect } from 'vitest';
import type { EngineAdapter } from '../contract.js';
import { fakeAdapter } from '../runtime/fake-adapter.js';
import { createHostTestRegistry } from '../runtime/testing.js';
import type { ConformanceFixture } from './fixture.js';
import { runEngineConformance } from './suite.js';

const roots: string[] = [];
let created = 0;
let disposed = 0;

runEngineConformance('动态跳过用例也释放夹具', async () => {
  const root = await mkdtemp(join(tmpdir(), 'conformance-skip-'));
  roots.push(root);
  const base = fakeAdapter();
  const adapter: EngineAdapter = {
    ...base.adapter,
    capabilities: base.adapter.capabilities.map((cap) =>
      cap.id === 'mcp' ? { ...cap, disabledReason: '测试动态跳过' } : cap),
  };
  const registry = createHostTestRegistry([adapter]);
  let unregister = registry.registrations.get(base.type)!;
  let done = false;
  created++;
  const fixture: ConformanceFixture = {
    registry, type: base.type, cwd: root, unavailableAccount: base.unavailableAccount,
    script: (steps) => base.script(steps),
    release: (id) => base.release(id),
    lastRequest: () => base.lastRequest(),
    setEgress: registry.setEgress,
    disposeEngine: () => unregister(),
    registerEngine() { unregister = registry.register(adapter); },
    async dispose() {
      if (done) return;
      done = true;
      disposed++;
      await registry.dispose();
      await rm(root, { recursive: true, force: true });
    },
  };
  return fixture;
});

// runEngineConformance 内的 afterAll 应先于本文件的 afterAll 释放被动态跳过的夹具。
afterAll(async () => {
  expect(created).toBeGreaterThan(0);
  expect(disposed).toBe(created);
  for (const root of roots) await expect(access(root)).rejects.toMatchObject({ code: 'ENOENT' });
});
