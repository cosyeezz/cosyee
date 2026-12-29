import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HubStore } from './store.js';
import { HubError, type Actor, type Baseline, type Command, type Decision, type Delivery, type HubTask } from './contract.js';
import { canImplement, transition } from './rules.js';

const analyst: Actor = { role: 'analyst', sessionId: 'a' };
const architect: Actor = { role: 'architect', sessionId: 'b' };
const user: Actor = { role: 'user' };
const initial: HubTask = { id: 7, revision: 1, workspaceId: 'ws', original: '修正列表',
  owners: { analyst: 'a', architect: 'b' }, phase: 'analysis', updatedAt: 1,
  requirement: 0, contract: 0, submission: 0, decisions: [] };
const fix: Baseline = { goal: '列表排序', criteria: ['升序', '降序'], scope: ['列表'],
  simpleFix: true, singleModule: true, unchangedContract: true, rationale: '只改现有比较器' };
const full = { ...fix, singleModule: false, scope: ['查询', '列表'] };
const propose: Command = { type: 'propose', artifact: { ref: '设计', digest: 'v1' }, wiring: ['查询 → 列表'] };
const decision: Omit<Decision, 'key' | 'answer'> = { kind: 'cost', question: '是否扩容？', options: [
  { id: 'yes', label: '扩容', effect: '增费' }, { id: 'no', label: '不扩容', effect: '保留上限' }] };
function step(task: HubTask, actor: Actor, command: Command, to?: string) {
  const snapshot = structuredClone(task);
  const change = transition(task, actor, command, 99);
  expect(task).toEqual(snapshot);
  expect(change.task).toMatchObject({ owners: initial.owners, revision: task.revision + 1, updatedAt: 99 });
  if (to) expect(change.notices).toEqual([{ to, text: expect.any(String) }]);
  return change.task;
}
function reject(task: HubTask, actor: Actor, command: unknown, status?: number) {
  expect(() => transition(task, actor, command as Command, 100)).toThrow(status ? expect.objectContaining({ status }) : HubError);
}
function start(t = initial, baseline = fix) {
  const intent = step(t, analyst, { type: 'baseline', baseline });
  return step(intent, user, { type: 'intent', key: intent.intentKey! }, 'architect');
}
function review(t: HubTask, pass = true): Command {
  return { type: 'review', proposal: t.proposal!, pass, reason: pass ? '覆盖两个方向' : '缺查询接口' };
}
function reviewed(t: HubTask) {
  const proposed = step(t, architect, propose, 'analyst');
  return step(proposed, analyst, review(proposed), 'architect');
}
function delivery(t: HubTask): Delivery {
  return { version: t.submission + 1, requirement: t.requirement, contract: t.contract,
    commit: 'tip', base: 'base', summary: '修正排序', choices: [], risks: [],
    evidence: fix.criteria.map(criterion => ({ criterion, wiring: '按钮 → 列表', environment: '合成',
      method: '点击排序', result: 'pass', log: { ref: criterion, digest: 'log' } })) };
}
function accept(t: HubTask, pass = true): Command {
  return { type: 'accept', version: t.submission, pass, reason: pass ? '全部通过' : '缺降序实测' };
}
function report(t: HubTask) {
  const submitted = step(t, architect, { type: 'submit', delivery: delivery(t) }, 'analyst');
  return step(submitted, analyst, accept(submitted));
}

describe('两主会话交接', () => {
  it('简单修复只省提审，用户确认只生成对应版本的合并授权', () => {
    const build = start();
    expect(canImplement(build, architect)).toBe(true);
    expect(canImplement(build, analyst)).toBe(false);
    const ready = report(build);
    const merge = { type: 'deliver', key: ready.deliveryKey!, op: 'merge' } as const;
    reject(ready, architect, merge, 403);
    const done = step(ready, user, merge);
    expect(done.phase).toBe('merging');
    expect(done.approved).toEqual(ready.delivery);
    expect(done.mergeCommit).toBeUndefined();
    reject(done, user, merge, 409);
    expect(step(ready, user, { ...merge, op: 'abandon' }).phase).toBe('abandoned');
  });
  it('完整路径逐版复审，退回原架构师，过期和篡改的回执无效', () => {
    const design = start(initial, full);
    expect(canImplement(design, architect)).toBe(false);
    reject(design, architect, { type: 'submit', delivery: delivery(design) }, 409);
    const first = step(design, architect, propose, 'analyst');
    reject(first, architect, review(first), 403);
    reject(first, { ...analyst, sessionId: 'other' }, review(first), 403);
    const back = step(first, analyst, review(first, false), 'architect');
    const second = step(back, architect, propose);
    reject(second, analyst, review(first), 409);
    reject(second, analyst, { ...review(second), pass: 'false' }, 400);
    reject(second, analyst, { ...review(second), proposal: { ...second.proposal, wiring: ['另一路'] } }, 409);
    const build = step(second, analyst, review(second));
    expect(canImplement(build, architect)).toBe(true);
    expect(canImplement({ ...build, reviewed: first.proposal }, architect)).toBe(false);
    const renewed = step(build, architect, propose);
    expect(canImplement(renewed, architect)).toBe(false);
    const revised = step(renewed, analyst, review(renewed));
    reject(revised, architect, { type: 'submit', delivery: delivery(build) }, 409);
    expect(report(revised).phase).toBe('delivery');
  });
  it('扩大范围强制完整路径；补充、纠正、旧意图不能恢复许可', () => {
    const expanded = step(start(), architect, { type: 'expand', reason: '涉及查询层' }, 'analyst');
    const design = start(expanded);
    expect(design.phase).toBe('design');
    const changed = step(reviewed(design), user, { type: 'supplement', text: '保留多列' }, 'analyst');
    expect(canImplement(changed, architect)).toBe(false);
    const intent = step(changed, analyst, { type: 'baseline', baseline: fix });
    const confirm = { type: 'intent', key: intent.intentKey! } as const;
    reject(intent, analyst, confirm, 403);
    const corrected = step(intent, user, { ...confirm, correction: '增加筛选' }, 'analyst');
    reject(step(corrected, analyst, { type: 'baseline', baseline: full }), user, confirm, 409);
  });
  it('取消扩容后旧卡失效，重提同一基线不能跳过未答问题的适用性复核', () => {
    const waiting = step(start(), architect, { type: 'ask', decision });
    const key = waiting.decisions[0].key;
    const changed = step(waiting, user, { type: 'supplement', text: '取消扩容' }, 'analyst');
    expect(changed.decisions).toEqual([]);
    const late = { type: 'decide', key, optionId: 'yes' } as const;
    reject(changed, user, late, 409);
    const again = step(changed, user, { type: 'supplement', text: '只改排序' });
    const baseline = { type: 'baseline', baseline: fix } as const;
    reject(again, analyst, baseline, 409);
    reject(again, analyst, { ...baseline, decisionChecks: [{ key, reason: ' ' }] }, 400);
    reject(again, analyst, { ...baseline, decisionChecks: [{ key: 'other', reason: '取消' }] }, 409);
    reject(again, analyst, { ...baseline, decisionChecks: [{ key, reason: '漏填适用性' }] }, 400);
    const checked = { ...baseline, decisionChecks: [{ key, reason: '用户取消扩容，排序无需增费', replacement: null }] };
    const intent = step(again, analyst, checked);
    reject(intent, analyst, baseline, 409);
    const build = step(intent, user, { type: 'intent', key: intent.intentKey! });
    reject(build, user, late, 409);
    expect(canImplement(build, architect)).toBe(true);
  });
  it('意图阶段同义重提不换版，换验收点不能带走未答卡或旧答', () => {
    const intent = step(initial, analyst, { type: 'baseline', baseline: fix });
    const waiting = step(intent, analyst, { type: 'ask', decision });
    const key = waiting.decisions[0].key;
    const changed = { type: 'baseline', baseline: { ...fix, criteria: ['按金额升序'] } } as const;
    reject(waiting, analyst, changed, 409);
    const answered = step(waiting, user, { type: 'decide', key, optionId: 'yes' });
    const same = step(answered, analyst, { type: 'baseline', baseline: structuredClone(fix) });
    expect(same.requirement).toBe(intent.requirement);
    expect(same.decisions).toEqual(answered.decisions);
    reject(same, analyst, changed, 409);
    const corrected = step(same, user, { type: 'intent', key: same.intentKey!, correction: '改按金额排序' });
    expect(corrected.decisions).toEqual([]);
    reject(corrected, analyst, changed, 409);
  });
  it('旧答不能授权新基线；重新提问必须绑定同类新卡，重提不能冲掉新卡', () => {
    const waiting = step(initial, analyst, { type: 'ask', decision });
    const key = waiting.decisions[0].key;
    const answered = step(waiting, user, { type: 'decide', key, optionId: 'yes' });
    const changed = step(start(answered), user, { type: 'supplement', text: '改扩容额度' });
    const other = step(changed, analyst, { type: 'ask', decision: { ...decision, kind: 'data' } });
    const check = (replacement: string) => ({ type: 'baseline' as const, baseline: fix,
      decisionChecks: [{ key, replacement, reason: '仍需用户确认新费用' }] });
    reject(other, analyst, check(other.decisions[0].key), 409);
    const fresh = step(changed, analyst, { type: 'ask', decision });
    const replacement = fresh.decisions[0].key;
    expect(replacement).not.toBe(key);
    reject(fresh, analyst, check(key), 409);
    const intent = step(step(fresh, analyst, check(replacement)), analyst, check(replacement));
    const build = step(intent, user, { type: 'intent', key: intent.intentKey! });
    expect(canImplement(build, architect)).toBe(false);
    expect(canImplement(step(build, user, { type: 'decide', key: replacement, optionId: 'no' }), architect)).toBe(true);
  });
  it('扩围重开任务库后仍强制完整路径，旧提审迟到不能放行', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cosyee-rules-'));
    const file = join(dir, 'hub.sqlite');
    let store = new HubStore(file);
    try {
      let task = store.create({ actor: user, id: 'create', fingerprint: 'create', at: 1 }, 'ws', '排序');
      const { id, owners } = task;
      const a: Actor = { role: 'analyst', sessionId: owners.analyst };
      const b: Actor = { role: 'architect', sessionId: owners.architect };
      function apply(actor: Actor, command: Command) {
        const at = task.revision + 1;
        const op = { actor, id: `op-${at}`, fingerprint: `fp-${at}`, at };
        task = store.commit(op, task.revision, command, transition(task, actor, command, at));
        return task;
      }
      function reopen() {
        store.close();
        store = new HubStore(file);
        task = store.get(id)!;
      }
      function simpleBaseline() {
        const intent = apply(a, { type: 'baseline', baseline: fix });
        apply(user, { type: 'intent', key: intent.intentKey! });
      }
      simpleBaseline();
      apply(b, { type: 'expand', reason: '查询也受影响' });
      reopen();
      simpleBaseline();
      expect(task.phase).toBe('design');
      const old = apply(b, propose);
      apply(a, { type: 'expand', reason: '增加导出' });
      reopen();
      simpleBaseline();
      const latest = apply(b, propose);
      reopen();
      reject(task, a, review(old), 409);
      expect(canImplement(task, b)).toBe(false);
      expect(canImplement(apply(a, review(latest)), b)).toBe(true);
    } finally {
      store.close();
      unlinkSync(file);
      rmdirSync(dir);
    }
  });
  it('五类决定逐项由用户回答，最后一项未答仍不得实施', () => {
    let t = start();
    for (const kind of ['cost', 'data', 'behavior', 'reduction', 'conflict'] as const) {
      t = step(t, architect, { type: 'ask', decision: { ...decision, kind } });
    }
    for (const { key } of t.decisions) {
      expect(canImplement(t, architect)).toBe(false);
      reject(t, architect, { type: 'submit', delivery: delivery(t) }, 409);
      const answer = { type: 'decide', key, optionId: 'no' } as const;
      reject(t, analyst, answer, 403);
      reject(t, user, { ...answer, optionId: 'unknown' }, 400);
      t = step(t, user, answer);
      reject(t, user, answer, 409);
    }
    expect(canImplement(t, architect)).toBe(true);
  });
  it('复审后新增决定使回执失效，回答不能代替复审', () => {
    const build = reviewed(start(initial, full));
    const waiting = step(build, architect, { type: 'ask', decision });
    expect(canImplement(waiting, architect)).toBe(false);
    reject(waiting, architect, propose, 409);
    const answered = step(waiting, user, { type: 'decide', key: waiting.decisions[0].key, optionId: 'yes' });
    expect(canImplement(answered, architect)).toBe(false);
    const revision = step(answered, architect, propose);
    reject(revision, analyst, review(build), 409);
    expect(canImplement(step(revision, analyst, review(revision)), architect)).toBe(true);
  });
  it('拒绝夹带其他指令字段或矛盾的通过声明', () => {
    const build = start();
    reject(build, architect, { ...propose, pass: true }, 400);
    reject(build, architect, { type: 'submit', delivery: { ...delivery(build), issues: ['阻断'] } }, 400);
    reject(build, user, { type: 'constructor' }, 400);
    const ready = report(build);
    reject(ready, user, { type: 'deliver', key: ready.deliveryKey, op: 'merge', text: '修改' }, 400);
  });
  it('运行时拒绝伪造身份、预填答案、错误类型与空材料', () => {
    const t = start();
    expect(canImplement(t, { role: 'architect', sessionId: 'a' })).toBe(false);
    reject(t, { role: 'user', sessionId: 'b' } as Actor, { type: 'supplement', text: '改' }, 403);
    for (const invalid of [{ kind: 'other' }, { answer: 'yes' }, { key: 'custom' }, { options: [] },
      { options: [decision.options[0], decision.options[0]] }, { options: [null, null] }]) {
      reject(t, architect, { type: 'ask', decision: { ...decision, ...invalid } }, 400);
    }
    for (const invalid of [{ rationale: ' ' }, { simpleFix: 'false' }, { criteria: ['x', 'x'] }]) {
      reject(initial, analyst, { type: 'baseline', baseline: { ...fix, ...invalid } }, 400);
    }
    reject(t, architect, { ...propose, wiring: [] }, 400);
    reject(t, architect, { ...propose, artifact: { ref: 'a', digest: ' ' } }, 400);
    const d = delivery(t);
    const [first, last] = d.evidence;
    for (const evidence of [[], [first], [first, first], [first, null], [first, { ...last, method: ' ' }],
      [first, { ...last, log: {} }], [first, { ...last, result: 'ok' }]]) {
      reject(t, architect, { type: 'submit', delivery: { ...d, evidence } }, 400);
    }
  });
  it.each(['fail', 'untested'] as const)('%s 可交回不可通过，原架构师修复后重新验收', result => {
    const t = start();
    const d = delivery(t);
    d.evidence[1].result = result;
    const submitted = step(t, architect, { type: 'submit', delivery: d });
    reject(submitted, analyst, accept(submitted), 409);
    reject(submitted, analyst, { ...accept(submitted), pass: 'false' }, 400);
    const back = step(submitted, analyst, accept(submitted, false), 'architect');
    reject(back, architect, { type: 'submit', delivery: d }, 409);
    const fixed = step(back, architect, { type: 'submit', delivery: delivery(back) });
    reject(fixed, analyst, accept(submitted), 409);
    expect(step(fixed, analyst, accept(fixed)).phase).toBe('delivery');
  });
  it('修改重审，旧卡及交付后变动的提交、基线、证据不能确认', () => {
    const ready = report(reviewed(start(initial, full)));
    const old = { type: 'deliver', key: ready.deliveryKey!, op: 'merge' } as const;
    for (const patch of [{ commit: 'new' }, { base: 'new' }, { evidence: [] }]) {
      reject({ ...ready, delivery: { ...ready.delivery!, ...patch } }, user, old, 409);
    }
    const first = ready.delivery!.evidence[0];
    for (const patch of [{ log: { ...first.log, digest: 'changed' } }, { wiring: '新入口 → 列表' }, { method: '键盘排序' }]) {
      const changed = structuredClone(ready);
      Object.assign(changed.delivery!.evidence[0], patch);
      reject(changed, user, old, 409);
    }
    const revised = step(ready, user, { ...old, op: 'revise', text: '改默认排序' }, 'analyst');
    const next = report(reviewed(start(revised, full)));
    reject(next, user, old, 409);
    expect(step(next, user, { ...old, key: next.deliveryKey! }).approved).toEqual(next.delivery);
  });
});
