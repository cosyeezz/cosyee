// 草稿换引擎：绑定已改、设置还没写就崩溃，重新打开后按新引擎的默认设置真正发出去
import { afterEach, expect, it, vi } from 'vitest';
import type { SessionConfig } from '@cosyee/shared';
import { crashFixture, SID } from './crashFixture.js';

let f: ReturnType<typeof crashFixture> | undefined;
afterEach(async () => { await f?.dispose(); f = undefined; vi.restoreAllMocks(); });

it.each([['claude', 'codex'], ['codex', 'claude']] as const)('草稿从 %s 换到 %s 中途重启后能发送，不带旧引擎的设置', async (from, to) => {
  f = crashFixture(to);
  const h = f.boot();
  const old = { engine: from, model: from === 'claude' ? 'opus' : 'gpt-5', effort: 'medium' } as SessionConfig;
  h.sessionStore.bind(SID, { engine: from, accountId: 'a' });
  h.sessionStore.setConfig(SID, old);
  await h.state.idle();
  if (from === 'codex') {
    h.manager['drafts'].add(SID);
    h.manager['revertedDrafts'].add(SID);
  }
  h.manager.validateSessionConfig(SID, { engine: to, model: 'sonnet', effort: 'low' } as SessionConfig, true);
  const mid = f.crash();
  await h.close();

  const n = f.boot(mid);
  Object.assign(n.manager, {
    sessionDefaults: () => ({ model: 'sonnet', effort: 'low' }),
    engineDefaults: () => ({ model: 'sonnet', effort: 'low' }),
  });
  expect(n.sessionStore.binding(SID).engine).toBe(to);
  expect(n.state.state.sessionConfigs[SID]?.model).toBe(old.model);
  expect(n.sessionStore.configOf(SID)).toBeNull();
  const config = n.manager['defaultFallbackConfig'](SID);
  expect(config).toMatchObject({ model: 'sonnet', effort: 'low' });
  expect(config.engine ?? 'claude').toBe(to);

  n.manager['sendInternal'](SID, n.cwd, '重启后发送', config, { msgId: crypto.randomUUID(), mode: 'later', isNew: true });
  await vi.waitFor(() => expect(f!.received()).toEqual(['重启后发送']), { timeout: 15_000, interval: 30 });
  expect(n.errors).toEqual([]);
  expect(n.sessionStore.binding(SID).engine).toBe(to);
}, 40_000);
