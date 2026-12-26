import { describe, expect, it } from 'vitest';
import type { ServerMsg } from '@cosyee/shared';
import { STALE_PLAN_APPROVE_TEXT } from '../../claude/manager.js';
import { PLAN_APPROVED_NOTE } from '../../claude/notices.js';
import { CONFIG, SID, until } from './crashFixture.js';
import { planApprovalFixture } from './planApprovalFixture.js';

describe.each(['codex', 'pi', 'agy'] as const)('%s：重启后批准旧计划卡', engine => {
  it.each([['未加载', false], ['先 startProbe', true]] as const)('%s：退出计划模式且只续跑一次', async (_, preload) => {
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
      const runtime = () => n.dual.local.registry.peekLocal(SID)?.state();
      const got: ServerMsg[] = [];
      const client = { send: (m: ServerMsg) => got.push(m) };
      manager.addClient(client as never);
      manager.handle(client as never, { t: 'subscribe', sessionId: SID });
      expect(n.sessionStore.configOf(SID)?.permissionMode).toBe('plan');
      expect(runner()).toBeUndefined();
      if (preload) {
        await manager['startProbe'](SID, n.cwd);
        await until(() => n.errors.length || (f.starts.length === 2 && runner()?.status === 'idle'));
        expect(n.errors).toEqual([]);
        expect(runner()?.config.permissionMode).toBe('plan');
        expect(runtime()?.requests).toMatchObject([{ requestId: id, stale: true }]);
      }
      expect(manager['mergedPromptItems'](SID)).toMatchObject([{ id, kind: 'plan', stale: true }]);
      const mark = f.turns.length;
      const modeMark = f.switches.length;
      manager.handle(client as never, { t: 'prompt.reply', sessionId: SID, id, reqId: 'approve', reply: { kind: 'approve' } });
      const result = () => got.find(m => m.t === 'prompt.reply.result' && m.reqId === 'approve');
      await until(result);
      expect(result()).toMatchObject({ ok: true });
      await until(() => n.errors.length || (f.turns.length > mark && runner()?.status === 'idle'));
      expect(n.errors).toEqual([]);
      expect({ saved: n.sessionStore.configOf(SID)?.permissionMode ?? 'auto', running: runner()?.config.permissionMode,
        runtime: runtime()?.settings.permissionMode, switches: f.switches.slice(modeMark),
        turns: f.turns.slice(mark).map(({ planning, saved, running }) => ({ planning, saved, running })) }).toEqual({
        saved: 'auto', running: 'auto', runtime: 'auto', switches: preload ? [false] : [],
        turns: [{ planning: false, saved: 'auto', running: 'auto' }],
      });
      expect(n.store.get(SID)?.account.type).toBe(engine);
      expect(f.starts).toEqual([n.store.get(SID)?.native?.id, n.store.get(SID)?.native?.id]);
      expect(f.turns[mark]!.text).toContain(STALE_PLAN_APPROVE_TEXT);
      expect(f.turns[mark]!.text.split(PLAN_APPROVED_NOTE)).toHaveLength(2);
      expect(manager['mergedPromptItems'](SID)).toEqual([]);
      expect(runtime()?.requests).toEqual([]);
      expect(n.store.get(SID)?.requests ?? []).toEqual([]);
      expect(n.promptStore.read(SID)).toMatchObject({ prompts: [], notes: [] });
    } finally { await f.dispose(); }
  }, 45_000);
});
