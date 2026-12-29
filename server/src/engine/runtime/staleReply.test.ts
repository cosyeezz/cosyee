import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { EngineMessage } from '@cosyee/shared';
import type { DriverEvent } from '../contract.js';
import { fixture } from './fake-adapter.js';

const msg = (messageId: string): EngineMessage => ({ messageId, content: [{ type: 'text', text: messageId }] });

it('计划请求在途、失联及重开后均不接受答复，不关闭、不续跑', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cosyee-stale-reply-'));
  const database = join(root, 'test.sqlite');
  let sessionId = '';
  try {
    const f = fixture(true, { database });
    try {
      const s = await (await f.registry.get(f.type)).open({ cwd: f.cwd });
      sessionId = s.sessionId;
      const { driver } = await f.registry.placement.driver((await s.info()).account);
      const start = driver.start;
      let exit!: (event: DriverEvent) => void;
      driver.start = async (spec, emit) => { exit = emit; return start(spec, emit); };
      f.script([{ kind: 'plan', plan: '待审批计划' }]);
      await s.send(msg('start'));
      const [live] = s.state().requests;
      expect((await s.reply(live.requestId, { kind: 'approve' })).ok).toBe(false);
      expect((await s.reply(live.requestId, { kind: 'revise', feedback: '修改' })).ok).toBe(false);
      expect(s.state().requests).toEqual([live]);
      expect(s.state().turn).toBeTruthy();
      exit({ kind: 'exit', data: { reason: 'crashed' } });
      expect(s.state().requests[0]?.stale).toBe(true);
    } finally {
      await f.dispose();
    }

    const g = fixture(true, { database });
    try {
      const resumed = await g.registry.session(sessionId);
      const [r] = resumed.state().requests;
      expect(r).toMatchObject({ stale: true, plan: '待审批计划' });
      const before = resumed.store.get(sessionId)?.requests;
      for (const reply of [{ kind: 'approve' }, { kind: 'revise', feedback: '修改' },
        { kind: 'skip' }, { kind: 'answer', answers: {} }] as const) {
        expect((await resumed.reply(r.requestId, reply)).ok).toBe(false);
      }
      await expect(resumed.send(msg('new'))).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(g.requests).toEqual([]);
      expect(resumed.state().requests).toEqual([r]);
      expect(resumed.store.get(sessionId)?.requests).toEqual(before);
    } finally {
      await g.dispose();
    }
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
