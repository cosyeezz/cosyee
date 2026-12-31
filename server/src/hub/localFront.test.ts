import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createEngineRunnerFactory, type ObservedRunner } from '../engine/host/oneshotRunner.js';
import { createKit } from '../engine/host/oneshotTestKit.js';
import { frontTextSystemPrompt, type FrontTextBinding, type FrontTextDeps } from './frontText.js';
import { openLocalFront } from './localFront.js';

it('本机前台持久收件、隔离问答、拒绝派工，冷重开同号只读答复', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-local-'));
  const kit = createKit([{ type: 'codex', accounts: [{ id: 'target' }] }]);
  const binding: FrontTextBinding = { backend: 'codex', group: 'codex', model: 'small', accountId: 'target', generation: 2, machine: 'local', placement: 'host', tools: false };
  const deps: FrontTextDeps = {
    binding, systemPrompt: frontTextSystemPrompt, timeoutMs: 5000, signal: new AbortController().signal, onUsage: vi.fn(),
    authorize(runner) {
      if (runner && (runner as ObservedRunner).frontBinding?.model !== 'small') return;
      return binding;
    },
    textFactory: pin => createEngineRunnerFactory({ registry: kit.registry, cwd: dir, frontOnly: true,
      candidates: () => [pin], executionGeneration: () => 2 }),
  };
  kit.plan('codex', 'target', ctx => { ctx.assistant(JSON.stringify({ kind: 'answer', text: '隔离答复' })); ctx.ok(); });
  let enabled = false;
  const open = () => openLocalFront(join(dir, 'hub.sqlite'), () => enabled ? deps : undefined);
  let hub = open();
  const read = () => hub.handle('GET', '/api/hub', {});
  const send = (kind = 'auto') => hub.handle('POST', '/api/hub/send', { clientId: 'one', text: '请回答', target: kind === 'auto' ? { kind } : { kind, workspaceId: 'local' } });
  try {
    expect(read().status).toBe(200);
    expect(send().status).toBe(503);
    enabled = true;
    expect(send('new').status).toBe(403);
    expect(send().status).toBe(200);
    await vi.waitFor(() => expect(read().body).toMatchObject({ flow: [{ text: '请回答' }, { text: '隔离答复' }] }));
    expect(kit.starts[0].spec.resources).toMatchObject({ tools: { only: [] }, skills: [], mcp: [], cosyeeTools: [] });
    await hub.close();
    hub = open();
    await hub.recover();
    expect(send()).toEqual(read());
    expect(kit.counts.prompt).toBe(1);
    kit.plan('codex', 'target', ctx => { ctx.assistant(JSON.stringify({ kind: 'clarify', text: '需要进一步解释哪一点？' })); ctx.ok(); });
    expect(hub.handle('POST', '/api/hub/send', { clientId: 'two', text: '再解释一下', target: { kind: 'auto' } }).status).toBe(200);
    await vi.waitFor(() => expect(kit.prompts).toHaveLength(2));
    await vi.waitFor(() => expect(read().body).toMatchObject({ flow: [{}, {}, {}, { text: '需要进一步解释哪一点？' }] }));
    const parts = kit.prompts[1].content;
    expect(parts).toMatchObject([{ text: JSON.stringify({ history: [{ user: '请回答', reply: '隔离答复', kind: 'answer' }], message: '再解释一下' }) }]);
    async function follow(clientId: string, text: string) {
      const n = kit.prompts.length;
      kit.plan('codex', 'target', ctx => { ctx.assistant(JSON.stringify({ kind: 'answer', text: `回复${clientId}` })); ctx.ok(); });
      const request = { clientId, text, target: { kind: 'auto' } };
      expect(hub.handle('POST', '/api/hub/send', request).status).toBe(200);
      await vi.waitFor(() => expect(read().body).toMatchObject({ flow: expect.arrayContaining([expect.objectContaining({ text: `回复${clientId}` })]) }));
      expect(hub.handle('POST', '/api/hub/send', request)).toEqual(read());
      expect(kit.prompts).toHaveLength(n + 1);
      const [part] = kit.prompts[n].content as { text: string }[];
      return JSON.parse(part.text).history;
    }
    expect((await follow('3', '上一点')).at(-1)).toEqual({ kind: 'clarify', user: '再解释一下', reply: '需要进一步解释哪一点？' });
    for (let i = 4; i <= 9; i++) await follow(String(i), `问题${i}`);
    const last = await follow('10', '长'.repeat(6100));
    expect(last).toHaveLength(8);
    expect(last[0].kind).toBe('clarify');
    await follow('11', '文'.repeat(6100));
    expect(await follow('12', '继续')).toEqual([{ user: '文'.repeat(6100), reply: '回复11', kind: 'answer' }]);
  } finally {
    await hub.close(); await kit.dispose(); rmSync(dir, { recursive: true, force: true });
  }
});
