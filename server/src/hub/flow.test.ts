import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { HubAction } from '../../../web/src/ui/hub/types.js';
import { HubApi } from './api.js';
import type { Command, Delivery, Role } from './contract.js';
import { canImplement, transition } from './rules.js';
import { HubStore } from './store.js';
import { buildHubSnapshot, type HubSnapshot } from './view.js';

const workspace = { id: 'local', name: '本机', path: '/project', description: '', aliases: [], disabled: false, lastUsed: '' };

it.each([true, false])('从建单到批准只续接原负责人（简单修复：%s）', simple => {
  const dir = mkdtempSync(join(tmpdir(), 'cosyee-hub-flow-'));
  const db = join(dir, 'hub.sqlite');
  let store = new HubStore(db);
  let serial = 0;
  const now = () => 100_000;
  const open = () => new HubApi({ store, transition, now, notify: () => {},
    workspaceAllowed: id => id === workspace.id,
    readSnapshot: () => buildHubSnapshot(store.snapshot(), [workspace], now()),
  });
  let api = open();
  function request(path = '', body?: unknown) {
    const result = api.handle(body ? 'POST' : 'GET', `/api/hub${path}`, body);
    expect(result.status).toBe(200);
    return result.body as HubSnapshot;
  }
  const action = (clientId: string, action: HubAction) => request('/action', { clientId, action });
  function stale(action: HubAction) {
    const before = request();
    expect(api.handle('POST', '/api/hub/action', { clientId: `late-${++serial}`, action }).status).toBe(409);
    expect(request()).toEqual(before);
  }
  function reopen() {
    const before = request();
    store.close();
    store = new HubStore(db);
    api = open();
    expect(request()).toEqual(before);
  }
  try {
    const goal = simple ? '修复按钮错字' : '新增筛选导出';
    const send = { clientId: 'new', text: goal, target: { kind: 'new', workspaceId: workspace.id } };
    const created = request('/send', send);
    expect(created.items).toHaveLength(1);
    const id = created.items[0].id;
    expect(created.flow).toMatchObject([{ kind: 'user', text: goal }, { kind: 'front', receipts: [{ id }] }]);
    const task = () => store.get(id)!;
    const { owners } = task();
    expect(owners.analyst).not.toBe(owners.architect);
    const letters = () => store.letters(id);
    expect(letters()).toMatchObject([{ to: 'analyst', sessionId: owners.analyst, state: 'pending' }]);
    const first = letters()[0].id;
    expect(store.mark(first, 'pending', 'unknown')).toBe(true);
    expect(store.mark(first, 'unknown', 'accepted')).toBe(true);
    reopen();
    expect(request('/send', send)).toEqual(created);
    expect(letters()).toMatchObject([{ id: first, state: 'accepted' }]);
    const submit = (role: Role, command: Command) => api.submit(owners[role], `op-${++serial}`, id, task().revision, command);
    const allowed = () => canImplement(task(), { role: 'architect', sessionId: owners.architect });
    function handoff(to: Role) {
      expect(letters().at(-1)).toMatchObject({ to, sessionId: owners[to], revision: task().revision });
    }
    const baseline: Command = { type: 'baseline', baseline: { goal, criteria: [goal], scope: simple ? ['按钮'] : ['列表', '下载'],
      simpleFix: simple, singleModule: simple, unchangedContract: simple, rationale: simple ? '仅改文字' : '新增下载接口' } };
    const start = () => api.submit(owners.analyst, 'baseline', id, 1, baseline, first);
    const initial = start();
    expect(letters()[0].state).toBe('handled');
    function confirm() {
      const cards = request().flow.filter(e => e.kind === 'intent').filter(e => !e.settled);
      expect(cards).toMatchObject([{ itemId: id, goal }]);
      const intent = { type: 'intent', key: cards[0].key, op: 'confirm' } as const;
      const result = action(`confirm-${++serial}`, intent);
      expect(result.flow.find(e => e.key === intent.key)).toMatchObject({ settled: `${goal} · 已确认意图` });
      handoff('architect');
      stale(intent);
    }
    confirm();
    expect(allowed()).toBe(simple);
    const propose: Command = { type: 'propose', artifact: { ref: 'download', digest: 'v1' }, wiring: ['列表 → 下载'] };
    if (!simple) {
      for (const kind of ['behavior', 'data'] as const) {
        submit('analyst', { type: 'ask', decision: { kind, question: kind, options: [
          { id: 'yes', label: '开启', effect: '允许导出' }, { id: 'no', label: '关闭', effect: '禁止导出' },
        ] } });
      }
      const questions = request().flow.filter(e => e.kind === 'decide');
      expect(questions.map(q => q.question)).toEqual(['behavior', 'data']);
      for (const q of questions) {
        expect(q.settled).toBeUndefined();
        expect(q).not.toHaveProperty('seconds');
        expect(() => submit('architect', propose)).toThrowError(expect.objectContaining({ status: 409 }));
        const choice = { type: 'decide', key: q.key, optionId: q.options[0].id } as const;
        const answered = action(q.key, choice);
        expect(answered.flow.find(e => e.key === q.key)).toMatchObject({ settled: `${q.question} · 开启：允许导出` });
        stale(choice);
      }
      const old = submit('architect', propose).proposal!;
      handoff('analyst');
      submit('analyst', { type: 'review', proposal: old, pass: false, reason: '缺下载接口' });
      handoff('architect');
      const revised = submit('architect', { ...propose, artifact: { ref: 'download', digest: 'v2' } }).proposal!;
      expect(revised.version).toBe(old.version + 1);
      const review = { type: 'review', proposal: old, pass: true, reason: '接线完整' } as const;
      expect(() => submit('analyst', review)).toThrowError(expect.objectContaining({ status: 409 }));
      expect(allowed()).toBe(false);
      submit('analyst', { ...review, proposal: revised });
      handoff('architect');
    }
    function deliver(result: 'untested' | 'pass') {
      expect(allowed()).toBe(true);
      const { submission, requirement, contract } = task();
      const version = submission + 1;
      const delivery: Delivery = { version, requirement, contract, commit: `head-${version}`, base: 'main-1', summary: goal,
        risks: [], choices: [], evidence: [{ criterion: goal, wiring: simple ? '按钮' : '列表 → 下载', environment: '隔离',
          method: '点击按钮', result, log: { ref: `test-${version}`, digest: `log-${version}` } }] };
      submit('architect', { type: 'submit', delivery });
      handoff('analyst');
      expect(request().flow.filter(e => e.kind === 'deliver' && !e.settled)).toHaveLength(0);
      const accept = { type: 'accept', version, pass: true, reason: '逐点通过' } as const;
      if (result === 'untested') {
        expect(() => submit('analyst', accept)).toThrowError(expect.objectContaining({ status: 409 }));
        submit('analyst', { ...accept, pass: false, reason: '缺实测' });
        handoff('architect');
      } else submit('analyst', accept);
      return delivery;
    }
    function active() {
      const view = request();
      const cards = view.flow.filter(e => e.kind === 'deliver').filter(e => !e.settled);
      expect(cards).toMatchObject([{ itemId: id, unverified: [] }]);
      expect(cards[0].summary).toContain(task().delivery!.commit);
      expect(view.items[0].report?.verify).toContain(task().delivery!.evidence[0].log.ref);
      return cards[0].key;
    }
    if (!simple) deliver('untested');
    let final = deliver('pass');
    if (simple) {
      const key = active();
      action('revise', { type: 'deliver', key, op: 'revise', text: '再校对一次' });
      handoff('analyst');
      submit('analyst', baseline);
      confirm();
      final = deliver('pass');
      expect(active()).not.toBe(key);
      stale({ type: 'deliver', key, op: 'merge' });
    }
    const merge = { type: 'deliver', key: active(), op: 'merge' } as const;
    const approved = action('approve', merge);
    expect(approved.items[0].meta).toBe('已批准，等待合并');
    expect(approved.flow.find(e => e.key === merge.key)).toMatchObject({ settled: `交付 v${final.version} · 已批准合并` });
    const saved = letters();
    reopen();
    expect(start()).toEqual(initial);
    expect(request('/send', send)).toEqual(approved);
    expect(action('approve', merge)).toEqual(approved);
    stale(merge);
    expect(task()).toMatchObject({ phase: 'merging', approved: final, owners });
    expect(task().mergeCommit).toBeUndefined();
    expect(store.history(id).filter(e => e.task.phase === 'merging')).toHaveLength(1);
    expect(letters()).toEqual(saved);
  } finally {
    store.close();
    unlinkSync(db);
    rmdirSync(dir);
  }
});
