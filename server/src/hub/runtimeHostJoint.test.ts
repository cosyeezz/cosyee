import { describe, expect, it } from 'vitest';
import { runtimeHostFixture } from './runtimeHostFixture.js';

type Host = ReturnType<typeof runtimeHostFixture>['host'];
const goal = '导出结果包含第二页';
const create = { clientId: 'create', text: goal, target: { kind: 'new', workspaceId: 'local' } };
const ask = { decision: { kind: 'behavior', question: '导出全部分页？', options: [
  { id: 'all', label: '全部', effect: '跨页查询' }, { id: 'one', label: '当前页', effect: '仅本页' },
] } };
const action = (h: Host, clientId: string, value: object, status = 200) => h.http('/action', { clientId, action: value }, status);
const approve = (h: Host, key: string, clientId = 'approve', status = 200) => action(h, clientId, { type: 'deliver', op: 'merge', key }, status);

async function baseline(h: Host, simple: boolean, text = goal) {
  await h.turn('analyst', 'hub_baseline', { baseline: { goal: text, criteria: [text], scope: simple ? ['列表'] : ['列表', '查询'],
    simpleFix: simple, singleModule: simple, unchangedContract: simple, rationale: simple ? '修正本地分页合并' : '新增跨页接口' },
    ...(h.task().pendingChecks && { decisionChecks: h.task().pendingChecks!.map(({ key }) => ({ key, replacement: null,
      reason: '修订需求已明确全部分页，不再有范围选择' })) }) });
  return (await h.http()).flow.find(e => e.kind === 'intent' && !e.settled)!.key;
}
async function confirm(h: Host, simple: boolean) {
  const key = await baseline(h, simple);
  await action(h, `confirm-${key}`, { type: 'intent', op: 'confirm', key });
  expect(h.task().phase).toBe(simple ? 'build' : 'design');
}
async function decide(h: Host) {
  await h.turn('architect', 'hub_ask', ask);
  const card = (await h.http()).flow.find(e => e.kind === 'decide' && !e.settled)!;
  const choice = { type: 'decide', key: card.key, optionId: 'all' };
  await action(h, 'choose', choice);
  await action(h, 'stale-choice', choice, 409);
  expect(h.task().decisions[0].answer).toBe('all');
}
async function review(h: Host, version: number, pass: boolean) {
  const wiring = pass ? ['列表 → 导出', '导出 → 查询'] : ['列表 → 导出'];
  const design = await h.proposal(wiring);
  await h.turn('architect', 'hub_propose', design);
  const proposal = h.task().proposal!;
  expect(proposal).toMatchObject({ version, ...design });
  await h.turn('analyst', 'hub_review', { proposal, pass, reason: pass ? '接线齐全' : '缺跨页查询' });
  expect(h.task().phase).toBe(pass ? 'build' : 'design');
  expect(h.task().reviewed).toEqual(pass ? proposal : undefined);
  return design;
}
async function deliver(h: Host, outcome: boolean | 'cache' = true) {
  const pass = outcome === true;
  const delivery = await h.measure(outcome);
  await h.turn('architect', 'hub_submit', { delivery });
  expect(h.task()).toMatchObject({ phase: 'acceptance', delivery });
  const reason = outcome === 'cache' ? '未触达查询' : pass ? '已见第二页' : '缺第二页';
  await h.turn('analyst', 'hub_accept', { version: delivery.version, pass, reason });
  expect(h.task().phase).toBe(pass ? 'delivery' : 'build');
  const cards = (await h.http()).flow.filter(e => e.kind === 'deliver' && !e.settled);
  expect(cards).toHaveLength(pass ? 1 : 0);
  return cards[0]?.key;
}
function owners(h: Host) {
  const ids = Object.values(h.task().owners).sort();
  expect(new Set(ids).size).toBe(2);
  const rows = h.ownership();
  expect(rows.map(r => r.session).sort()).toEqual(ids);
  for (const r of rows) {
    expect(r).toMatchObject({ account: 'default', generation: 'epoch-1', state: 'created', reservation: expect.any(String) });
    expect(h.runtime.store.get(String(r.session))).toMatchObject({ cwd: r.cwd, account: { type: 'claude', accountId: r.account } });
  }
  for (const table of ['hub_manager_drafts', 'hub_owner_ledger', 'hub_owners']) {
    expect(h.db.prepare(`SELECT count(*) n FROM ${table}`).get()?.n).toBe(2);
  }
  return rows;
}
function terminal(h: Host, revision: number) {
  const id = `hub:merge:1:${revision}`, hash = h.read(h.target);
  expect(hash).toMatch(/^[a-f0-9]{40}$/);
  expect(h.read(`refs/hub/merge/1/${revision}`)).toBe(hash);
  expect(h.git(['show', '-s', '--format=%P', hash])).toBe(`${h.base} ${h.read(h.source)}`);
  expect(h.task()).toMatchObject({ phase: 'merged', mergeCommit: hash, revision: revision + 1 });
  expect(h.store.history(1).filter(e => e.operation.actor.role === 'mergeHost')).toMatchObject([
    { operation: { id }, event: { type: 'merged', approvalRevision: revision, commit: hash } },
  ]);
  expect(h.db.prepare('SELECT operation,state,merge_commit FROM hub_merge_ledger').all())
    .toEqual([{ operation: id, state: 'merged', merge_commit: hash }]);
  expect(h.reports).toEqual([]);
  return hash;
}
function handled(h: Host) {
  const letters = h.store.letters(1);
  expect(letters.every(l => l.state === 'handled')).toBe(true);
  expect(h.store.history(1).flatMap(e => e.operation.handledLetterId ?? [])).toEqual(letters.map(l => l.id));
  for (const l of letters) expect(h.mailbox.messageState(l.sessionId, l.id)).toBe('confirmed');
  return letters.map(l => l.id);
}

describe('管家真实宿主联合验收（离线、无监听）', { timeout: 90000 }, () => {
  it('A：认证与工作空间门禁、前台问答、单模块合入和冷重开', async () => {
    const fixture = runtimeHostFixture();
    const h = fixture.host;
    for (const token of [null, 'wrong']) await h.http('/send', create, 403, token);
    await h.http('/send', { ...create, target: { kind: 'new', workspaceId: 'other' } }, 403);
    await h.http('/send', { clientId: 'qa', text: '列表能筛选吗？', target: { kind: 'auto' } });
    const answer = await h.http();
    expect(answer.items).toEqual([]);
    expect(answer.flow).toContainEqual(expect.objectContaining({ kind: 'front', text: '列表支持筛选' }));
    expect(h.drafts).not.toHaveBeenCalled();
    await h.http('/send', create);
    await confirm(h, true);
    const key = await deliver(h);
    const original = owners(h), revision = h.task().revision + 1;
    expect(h.drafts).toHaveBeenCalledTimes(2);
    await approve(h, key);
    const hash = terminal(h, revision), ids = handled(h);
    expect(h.starts).toEqual(ids);
    expect(h.applied).toEqual([`hub:merge:1:${revision}`]);
    const next = await fixture.restart();
    await next.http('/send', create);
    await approve(next, key);
    expect(owners(next)).toEqual(original);
    expect(handled(next)).toEqual(ids);
    expect(terminal(next, revision)).toBe(hash);
    expect(next.accepted).not.toHaveBeenCalled();
    expect(next.drafts).not.toHaveBeenCalled();
    expect([...next.starts, ...next.applied]).toEqual([]);
  });

  it('B：澄清纠正、必要决定、原人复审与退修、旧卡拒绝及批准重试', async () => {
    const h = runtimeHostFixture().host;
    await h.http('/send', { clientId: 'vague', text: '改一下', target: { kind: 'auto' } });
    const front = await h.http();
    expect(front.items).toEqual([]);
    expect(front.flow).toContainEqual(expect.objectContaining({ kind: 'front', text: '要改哪个模块？' }));
    await h.http('/send', create);
    const ids = h.task().owners;
    const old = await baseline(h, false, '仅导出当前页');
    await action(h, 'correct', { type: 'intent', key: old, op: 'correct', text: goal });
    await action(h, 'expired', { type: 'intent', key: old, op: 'confirm' }, 409);
    await confirm(h, false);
    await decide(h);
    await review(h, 1, false);
    await review(h, 2, true);
    await deliver(h, false);
    expect(h.store.letters(1).at(-1)).toMatchObject({ sessionId: ids.architect, text: expect.stringContaining('缺第二页') });
    const previous = await deliver(h);
    await action(h, 'revise', { type: 'deliver', op: 'revise', key: previous, text: '明确导出全部分页' });
    await confirm(h, false);
    await review(h, 3, true);
    const key = await deliver(h), pending = h.task();
    expect(key).not.toBe(previous);
    await approve(h, previous, 'old', 409);
    expect(h.task()).toEqual(pending);
    expect(h.read(h.target)).toBe(h.base);
    await approve(h, key);
    await approve(h, key);
    expect(h.applied).toEqual([`hub:merge:1:${pending.revision + 1}`]);
    terminal(h, pending.revision + 1);
    expect(h.task().owners).toEqual(ids);
    owners(h);
    expect(h.starts).toEqual(handled(h));
  });

  it.each(['revoke', 'rotate'] as const)('C：在途 %s 立即拒绝旧主回合且不写账', async mode => {
    const h = runtimeHostFixture().host;
    await h.http('/send', create);
    const history = h.store.history(1), rows = h.ownership();
    await h.turn('analyst', 'hub_ask', ask, mode);
    expect(h.store.history(1)).toEqual(history);
    expect(h.ownership()).toEqual(rows);
    expect(h.db.prepare('SELECT count(*) n FROM hub_artifacts').get()?.n).toBe(0);
    if (mode === 'revoke') expect((await h.http()).items).toEqual([]);
  });

  it('C：新增决定撤销旧复审，设计和实测登记均不可沿用', async () => {
    const h = runtimeHostFixture().host;
    await h.http('/send', create);
    await confirm(h, false);
    const design = await review(h, 1, true);
    const run = await h.measure(true);
    const refs = [design.artifact.ref, run.evidence[0].log.ref];
    for (const ref of refs) expect(h.snapshot()!.lookup(ref)).toBeDefined();
    await decide(h);
    expect(h.task().reviewed).toBeUndefined();
    for (const ref of refs) expect(h.snapshot()!.lookup(ref)).toBeUndefined();
    await h.turn('architect', 'hub_propose', design, 'invalid');
    expect(h.task().phase).toBe('design');
  });

  it('接线探针：缓存命中虽退出 0 但缺查询，退修后实际走通两段接线', async () => {
    const h = runtimeHostFixture().host;
    await h.http('/send', create);
    await confirm(h, false);
    await review(h, 1, true);
    await deliver(h, 'cache');
    expect(h.store.letters(1).at(-1)).toMatchObject({ to: 'architect', text: expect.stringContaining('未触达查询') });
    expect(h.read(h.target)).toBe(h.base);
    await deliver(h);
    const evidence = h.task().delivery!.evidence[0];
    expect(h.snapshot()?.lookup(evidence.log.ref)).toMatchObject({ result: 'pass', covers: ['列表 → 导出', '导出 → 查询'] });
    expect(h.starts).toEqual(handled(h));
  });

  it('冷接管：原信已受理未结信，重开只消费原信一次，不重建、不重投', async () => {
    const fixture = runtimeHostFixture(), first = fixture.host;
    await first.http('/send', create);
    const original = first.task(), id = original.owners.analyst;
    const [letter] = first.store.letters(1);
    await first.mailbox.whenIdle(id);
    expect(letter).toMatchObject({ state: 'accepted', sessionId: id, revision: original.revision });
    expect(first.mailbox.messageState(id, letter.id)).toBe('pending');
    expect(first.accepted).toHaveBeenCalledTimes(1);
    expect(first.starts).toEqual([]);
    const rows = first.ownership();
    expect(rows).toMatchObject([{ session: id, state: 'created' }]);
    const next = await fixture.restart();
    await next.hub.recover();
    expect(next.task()).toEqual(original);
    expect(next.ownership()).toEqual(rows);
    expect(next.store.letters(1)).toEqual([letter]);
    expect(next.mailbox.messageState(id, letter.id)).toBe('pending');
    expect(next.runtime.peekLocal(id)).toBeUndefined();
    expect(next.standby(id)).toMatchObject({ action: 'resume', sessionId: id, role: 'analyst', accountId: rows[0].account });
    await baseline(next, true);
    await next.hub.recover();
    expect(next.starts).toEqual([letter.id]);
    expect(handled(next)).toEqual([letter.id]);
    expect(next.task()).toMatchObject({ owners: original.owners, revision: original.revision + 1, phase: 'intent' });
    expect(next.ownership()).toEqual(rows);
    expect(next.drafts).not.toHaveBeenCalled();
    expect(next.accepted).not.toHaveBeenCalled();
    expect(next.reports).toEqual([]);
  });

  it('D：裸仓引用已推进、回执丢失；冷开仅对账原号，补一次终证', async () => {
    const fixture = runtimeHostFixture(), h = fixture.host;
    await h.http('/send', create);
    await confirm(h, true);
    const key = await deliver(h), revision = h.task().revision + 1;
    const id = `hub:merge:1:${revision}`;
    h.flags.outage = true;
    await approve(h, key);
    const hash = h.read(h.target);
    expect(hash).not.toBe(h.base);
    expect(h.read(`refs/hub/merge/1/${revision}`)).toBe(hash);
    expect(h.applied).toEqual([id]);
    expect(h.task()).toMatchObject({ phase: 'merging', revision });
    expect(h.task().mergeCommit).toBeUndefined();
    expect(h.db.prepare('SELECT operation,state FROM hub_merge_ledger').all()).toEqual([{ operation: id, state: 'unknown' }]);
    const original = owners(h);
    const next = await fixture.restart();
    await next.hub.recover();
    await approve(next, key);
    expect(next.reconciled).toEqual([id]);
    expect(next.applied).toEqual([]);
    expect(terminal(next, revision)).toBe(hash);
    expect(owners(next)).toEqual(original);
    expect(next.accepted).not.toHaveBeenCalled();
  });
});
