import { describe, expect, it } from 'vitest';
import type { ServerMsg } from '@cosyee/shared';
import { PLAN_APPROVED_NOTE } from '../shared/planReply.js';
import { CONFIG, SID, until } from './crashFixture.js';
import { planApprovalFixture } from './planApprovalFixture.js';

describe.each(['codex', 'pi', 'agy'] as const)('%s：重启后批准旧计划卡', engine => {
  it.each([['未加载', false], ['先 startProbe', true]] as const)('%s：保留旧卡，不切换也不续跑', async (_, preload) => {
    const f = planApprovalFixture(engine);
    try {
      const h = f.boot();
      h.send('你好', undefined, true);
      await until(() => h.errors.length || (f.turns.length && h.manager['runners'].get(SID)?.status === 'idle'));
      expect(h.errors).toEqual([]);
      const config = { ...CONFIG, permissionMode: 'plan' as const };
      h.sessionStore.setConfig(SID, config);
      f.script([{ kind: 'plan', plan: '待审批方案' }]);
      h.manager['sendInternal'](SID, h.cwd, '写方案', config, { isNew: false, mode: 'later', msgId: crypto.randomUUID() });
      await until(() => h.promptStore.read(SID).prompts.length === 1);
      const id = h.promptStore.read(SID).prompts[0]!.id;
      expect(f.turns.at(-1)).toMatchObject({ planning: true, saved: 'plan', running: 'plan' });
      expect(f.switches).toEqual([true]);
      expect(h.dual.local.registry.peekLocal(SID)?.state().settings.permissionMode).toBe('plan');
      h.promptStore.addNote(SID, PLAN_APPROVED_NOTE);
      await h.sessionStore.idle();
      const copy = f.crash();
      await h.close();

      const n = f.boot(copy);
      n.recover();
      const manager = n.manager;
      const runner = () => manager['runners'].get(SID);
      const got: ServerMsg[] = [];
      const client = { send: (m: ServerMsg) => got.push(m) };
      manager.addClient(client as never);
      manager.handle(client as never, { t: 'subscribe', sessionId: SID });
      expect(n.sessionStore.configOf(SID)?.permissionMode).toBe('plan');
      expect(runner()).toBeUndefined();
      const starts = f.starts.length;
      const before = n.promptStore.read(SID);
      const mark = f.turns.length;
      const modeMark = f.switches.length;
      const requests = structuredClone(n.store.get(SID)?.requests);
      if (preload) {
        expect(requests).toMatchObject([{ kind: 'plan', requestId: id }]);
        const probe = await manager['startProbe'](SID, n.cwd);
        await probe.whenClosed();
        expect(n.store.get(SID)?.requests).toEqual(requests);
        expect(got.some(m => m.t === 'status' && m.error?.includes('[CONFLICT] 旧计划已暂停'))).toBe(true);
        expect(n.errors).toEqual([]);
        expect(runner()).toBeUndefined();
      }
      expect(manager['mergedPromptItems'](SID)).toMatchObject([{ id, kind: 'plan', stale: true }]);
      manager.handle(client as never, { t: 'prompt.reply', sessionId: SID, id, reqId: 'approve', reply: { kind: 'approve' } });
      const result = () => got.find(m => m.t === 'prompt.reply.result' && m.reqId === 'approve');
      await until(result);
      expect(result()).toMatchObject({ ok: false, reason: 'stale' });
      expect(f.turns).toHaveLength(mark);
      expect(f.switches).toHaveLength(modeMark);
      expect(n.sessionStore.configOf(SID)?.permissionMode).toBe('plan');
      expect(f.starts).toHaveLength(starts);
      expect(runner()).toBeUndefined();
      expect(n.promptStore.read(SID)).toEqual(before);
      if (preload) expect(n.store.get(SID)?.requests).toEqual(requests);
      expect(manager['hasPendingPrompt'](SID)).toBe(true);
    } finally { await f.dispose(); }
  }, 45_000);
});
