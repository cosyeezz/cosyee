import { describe, expect, it } from 'vitest';
import type { BrowserCallerInfo } from './caller.js';
import { checkTabPermission } from './permissions.js';

const TID = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

const USER: BrowserCallerInfo = { caller: 'main', kind: 'user', label: '用户' };
const SESS_A: BrowserCallerInfo = { caller: 'saaaaaaaaaaaaaa', kind: 'session', sessionId: 'sess-a', label: '会话 A' };
const SESS_B: BrowserCallerInfo = { caller: 'sbbbbbbbbbbbbbb', kind: 'session', sessionId: 'sess-b', label: '会话 B' };
const DEL_A1: BrowserCallerInfo = {
  caller: 'del-a1',
  kind: 'delegate',
  conversationId: 'conv-a1',
  parentCaller: SESS_A.caller,
  label: '调研子代理1',
};
const DEL_A2: BrowserCallerInfo = {
  caller: 'del-a2',
  kind: 'delegate',
  conversationId: 'conv-a2',
  parentCaller: SESS_A.caller,
  label: '调研子代理2',
};
const DEL_B1: BrowserCallerInfo = {
  caller: 'del-b1',
  kind: 'delegate',
  conversationId: 'conv-b1',
  parentCaller: SESS_B.caller,
  label: '会话B子代理',
};

describe('checkTabPermission 全权限矩阵', () => {
  it('view：所有调用方（用户、主会话、子代理）在暂停与非暂停下均可查看全部页签', () => {
    const actors = [USER, SESS_A, SESS_B, DEL_A1, DEL_B1];
    const owners = [USER, SESS_A, SESS_B, DEL_A1, DEL_B1];
    for (const actor of actors) {
      for (const tabOwner of owners) {
        for (const paused of [false, true]) {
          expect(checkTabPermission({ action: 'view', actor, tabOwner, paused, targetId: TID })).toEqual({ allowed: true });
        }
      }
    }
  });

  it('用户（面板）：对全部页签的 give/take 在暂停与非暂停下均放行', () => {
    const owners = [USER, SESS_A, SESS_B, DEL_A1];
    const targets = [USER, SESS_A, SESS_B, DEL_A1];
    for (const tabOwner of owners) {
      for (const paused of [false, true]) {
        expect(checkTabPermission({ action: 'take', actor: USER, tabOwner, paused, targetId: TID })).toEqual({ allowed: true });
        for (const target of targets) {
          expect(checkTabPermission({ action: 'give', actor: USER, tabOwner, target, paused, targetId: TID })).toEqual({ allowed: true });
        }
      }
    }
  });

  it('代理入口 main 只能分配用户页签，暂停时只能查看；面板仍可接管', () => {
    const actors = [USER, SESS_A, SESS_B, DEL_A1, DEL_A2, DEL_B1];
    for (const tabOwner of actors) {
      for (const paused of [false, true]) {
        for (const action of ['take', 'give', 'view'] as const) {
          for (const target of actors) {
            const input = { action, actor: USER, tabOwner, target, paused, targetId: TID };
            expect(checkTabPermission(input).allowed).toBe(true);
            const result = checkTabPermission({ ...input, viaAgent: true });
            expect(result.allowed).toBe(action === 'view' || (!paused && tabOwner === USER));
            if (!result.allowed && !paused) expect(result.reason).toContain(tabOwner.label);
          }
        }
      }
    }
  });

  it('暂停保护：页签被用户暂停时，主会话与子代理均不可 give 或 take', () => {
    const r1 = checkTabPermission({ action: 'give', actor: SESS_A, tabOwner: SESS_A, target: DEL_A1, paused: true, targetId: TID });
    expect(r1.allowed).toBe(false);
    if (!r1.allowed) expect(r1.reason).toContain('暂停');

    const r2 = checkTabPermission({ action: 'take', actor: SESS_A, tabOwner: USER, paused: true, targetId: TID });
    expect(r2.allowed).toBe(false);
    if (!r2.allowed) expect(r2.reason).toContain('暂停');

    const r3 = checkTabPermission({ action: 'give', actor: DEL_A1, tabOwner: DEL_A1, target: SESS_A, paused: true, targetId: TID });
    expect(r3.allowed).toBe(false);
    if (!r3.allowed) expect(r3.reason).toContain('暂停');
  });

  it('主会话：可对自己、用户、自己委派的子代理的页签 give/take', () => {
    for (const owner of [SESS_A, USER, DEL_A1]) {
      expect(checkTabPermission({ action: 'take', actor: SESS_A, tabOwner: owner, paused: false, targetId: TID })).toEqual({ allowed: true });
      for (const target of [USER, SESS_A, SESS_B, DEL_A1, DEL_A2]) {
        expect(checkTabPermission({ action: 'give', actor: SESS_A, tabOwner: owner, target, paused: false, targetId: TID })).toEqual({ allowed: true });
      }
    }
  });

  it('主会话：不可 give/take 其它主会话或其子代理的页签，报错含对方 label 与 give 命令', () => {
    const rTakeB = checkTabPermission({ action: 'take', actor: SESS_A, tabOwner: SESS_B, paused: false, targetId: TID });
    expect(rTakeB.allowed).toBe(false);
    if (!rTakeB.allowed) {
      expect(rTakeB.reason).toContain('会话 B');
      expect(rTakeB.reason).toContain(`cosyee-browser tabs give ${TID} sess-a`);
    }

    const rGiveDelB = checkTabPermission({ action: 'give', actor: SESS_A, tabOwner: DEL_B1, target: SESS_A, paused: false, targetId: TID });
    expect(rGiveDelB.allowed).toBe(false);
    if (!rGiveDelB.allowed) {
      expect(rGiveDelB.reason).toContain('会话B子代理');
      expect(rGiveDelB.reason).toContain(`cosyee-browser tabs give ${TID} sess-a`);
    }
  });

  it('子代理：只能 give 自己的页签给父会话或同父兄弟子代理；不能 give 给用户/无关会话/无关子代理', () => {
    expect(checkTabPermission({ action: 'give', actor: DEL_A1, tabOwner: DEL_A1, target: SESS_A, paused: false, targetId: TID })).toEqual({ allowed: true });
    expect(checkTabPermission({ action: 'give', actor: DEL_A1, tabOwner: DEL_A1, target: DEL_A2, paused: false, targetId: TID })).toEqual({ allowed: true });

    for (const badTarget of [USER, SESS_B, DEL_B1]) {
      const r = checkTabPermission({ action: 'give', actor: DEL_A1, tabOwner: DEL_A1, target: badTarget, paused: false, targetId: TID });
      expect(r.allowed).toBe(false);
    }
  });

  it('子代理：不能 give 他人页签，也不能 take 任何他人页签，报错含对方 label 与 give 命令', () => {
    for (const other of [USER, SESS_A, SESS_B, DEL_A2, DEL_B1]) {
      const rTake = checkTabPermission({ action: 'take', actor: DEL_A1, tabOwner: other, paused: false, targetId: TID });
      expect(rTake.allowed).toBe(false);
      if (!rTake.allowed) {
        expect(rTake.reason).toContain(other.label);
        expect(rTake.reason).toContain(`cosyee-browser tabs give ${TID} conv-a1`);
      }

      const rGive = checkTabPermission({ action: 'give', actor: DEL_A1, tabOwner: other, target: SESS_A, paused: false, targetId: TID });
      expect(rGive.allowed).toBe(false);
      if (!rGive.allowed) {
        expect(rGive.reason).toContain(other.label);
        expect(rGive.reason).toContain(`cosyee-browser tabs give ${TID}`);
      }
    }
  });
});
