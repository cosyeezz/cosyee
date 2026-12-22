import assert from 'node:assert/strict';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, it, vi } from 'vitest';
import { UsageView } from './UsageView';
import { Denied, type Page, type Query } from './port';
import { synthetic, demoAccount, demoSession } from './synthetic';

let container: HTMLElement;
let root: Root;
beforeEach(() => {
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});
afterEach(() => {
  root.unmount();
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const text = () => container.textContent!;
const buttons = () => [...container.querySelectorAll('button')];
const click = async (label: string) => {
  const button = buttons().find(el => el.textContent === label && !el.disabled);
  assert(button, label);
  button.click();
  await new Promise(resolve => setTimeout(resolve, 0));
};
const wait = (label: string) => vi.waitFor(() => assert(text().includes(label), label + ': ' + text().slice(0, 240)), { interval: 10, timeout: 3000 });
function selected(label: string) {
  const tabs = container.querySelectorAll('.us-choices .ui-chip.is-selected[aria-pressed="true"]');
  assert.deepEqual([...tabs].map(el => el.textContent), [label]);
}

it('合成端口的范围、排名、撤权、取消、未知值和吞吐', async () => {
  const signal = new AbortController().signal;
  const q: Query = { filter: { ...demoSession, days: 180, descendants: true }, page: 1 };
  let access = true;
  const port = synthetic('normal', () => access);
  const page = await port.query(q, signal);
  assert.equal(page.children, 2);
  assert(page.detailCount! < page.totals.requests);
  assert.equal(page.totals.requests, page.tasks.reduce((sum, t) => sum + t.totals.requests, 0));
  assert.equal(page.own.requests, (await port.query({ ...q, filter: { ...q.filter, descendants: false } }, signal)).totals.requests);
  const id = page.rows[0].id;
  const sample = await port.detail(q, id, signal);
  assert.equal(sample.estimate, null);
  assert.equal(JSON.parse(await port.exportPage(q, signal)).rows.length, 10);
  await assert.rejects(port.detail({ ...q, page: 2 }, id, signal), Denied);
  access = false;
  for (const op of [port.query(q, signal), port.detail(q, id, signal), port.exportPage(q, signal)]) await assert.rejects(op, Denied);
  const large = await synthetic('large').query({ filter: { ...demoAccount, days: 180 }, page: 1 }, signal);
  assert(large.totals.requests > 40000 && large.rows.length === 10);
  const cancellation = new AbortController();
  const pending = synthetic('large').query(q, cancellation.signal);
  cancellation.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  const narrowed = await synthetic().query({ filter: { ...demoSession, days: 30, model: 'Atlas', task: 'T1', risk: true }, page: 1 }, signal);
  assert(narrowed.rows.length && narrowed.rows.every(r => r.warnings.length && r.session === 'S1' && r.model === 'Atlas' && r.task === 'T1'));
  const all: Query = { filter: { ...demoAccount, days: 7, allAccounts: true }, page: 1 };
  const demo = synthetic();
  const ranked = await demo.query(all, signal);
  assert.deepEqual(ranked.accounts.map(g => g.name), ['demo-a', 'demo-b']);
  assert.deepEqual(ranked.sessions.map(g => g.name), ['S1', 'D1', 'D2']);
  assert.equal(ranked.sessionlessRequests, 11);
  assert.equal(page.sessionlessRequests, 0);
  assert.equal(ranked.totals.input, null);
  const limited = await synthetic('normal', s => s.account === 'demo-a').query(all, signal);
  assert.deepEqual(limited.accounts.map(g => g.name), ['demo-a']);
  assert.equal(limited.sessionlessRequests, 10);
  assert.notEqual(limited.totals.input, null);
  const unknown: Query = { filter: { ...demoAccount, account: 'demo-b', engine: 'Orbit', purpose: '检索', days: 7 }, page: 1 };
  const single = await demo.query(unknown, signal);
  assert.equal(single.rows.length, 1);
  assert.equal(single.rows[0].id, 'local-6');
  const receipt = await demo.detail(unknown, 'local-6', signal);
  assert.equal(receipt.speed, null);
  const marks = Object.fromEntries(sample.timing);
  assert(marks['结束'] !== null && marks['发送'] !== null);
  assert.equal(sample.speedWindow!.ms, marks['结束'] - marks['发送']);
  const output = sample.measures.find(m => m.name === '输出')!.value;
  assert.notEqual(output, null);
  assert.equal(sample.speed, Math.round(output! * 1000 / sample.speedWindow!.ms));
  assert(receipt.measures.every(m => m.value === null && m.basis === '未知'));
  assert.equal(JSON.parse(await demo.exportPage(unknown, signal)).rows[0].output, null);
});

it('覆盖与请求状态中文化，条形图具名，明细按筛选天数且最多九十天', async () => {
  const demo = synthetic();
  const signal = new AbortController().signal;
  const q: Query = { filter: { ...demoAccount, days: 7 }, page: 1 };
  const page = await demo.query(q, signal);
  const receipt = await demo.detail(q, page.rows[0].id, signal);
  root.render(<UsageView entry={demoAccount} port={{ ...demo,
    query: async () => ({ ...page, utcDays: true, coverage: 'complete',
      rows: page.rows.map((row, i) => ({ ...row, status: i ? 'future' : 'success' })) }),
    detail: async () => ({ ...receipt, status: 'cancelled' }),
  }} />);
  await wait('覆盖状态 完整');
  assert(container.querySelector('[role="img"][aria-label*="本期请求数"]'));
  await click('请求明细'); await wait('近 7 天可查');
  assert.match(text(), / · 成功/); assert.match(text(), / · future/);
  await click('详情'); await wait(' · 已取消');
  await click('返回列表'); await click('180 天'); await click('应用筛选');
  await wait('近 90 天可查');
});

it('超过九十天只有汇总时先说明，应用后按所选天数查询', async () => {
  const demo = synthetic();
  const days: number[] = [];
  root.render(<UsageView entry={demoAccount} port={{ ...demo,
    query: (q, signal) => { days.push(q.filter.days); return demo.query(q, signal); } }} />);
  await wait('模型排名');
  const note = '请求明细只保留近 90 天';
  await click('90 天'); await vi.waitFor(() => assert(!text().includes(note)));
  await click('365 天'); await wait(note);
  await click('730 天'); await wait(note);
  await click('应用筛选');
  await vi.waitFor(() => assert.equal(days.at(-1), 730));
});

it('账号分页、单笔依据和本页下载', async () => {
  root.render(<UsageView port={synthetic()} entry={demoAccount} />);
  await wait('模型排名');
  selected('总览');
  assert.match(text(), /无独立会话：10 笔/);
  await click('请求明细'); await wait('下一页'); await click('下一页'); await wait('上一页2 / ');
  selected('请求明细');
  await click('详情'); await wait('原报 → 标准值');
  assert.match(text(), /非模型生成速度.*分母：发送 → 结束/);
  await click('返回列表'); await wait('上一页');
  let filename: string | undefined;
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { filename = this.download; });
  const revoke = vi.fn();
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = () => 'blob:test';
    static revokeObjectURL = revoke;
  });
  await click('导出本页脱敏 JSON'); await wait('已请求下载'); assert.equal(filename, 'usage-2.json');
  await vi.waitFor(() => assert.deepEqual(revoke.mock.calls, [['blob:test']]), { timeout: 3000 });
});

it('会话自身与主子任务', async () => {
  root.render(<UsageView compact port={synthetic()} entry={demoSession} />);
  await wait('会话自身费用'); await wait('按表估算 · '); await click('查看详情'); await wait('模型排名');
  await click('主子任务'); await wait('范围内去重');
  buttons().find(el => !el.closest('form') && el.textContent === '包含子任务')!.click();
  await wait('子代理 2 个'); selected('主子任务');
});

it('账号排名、未知值、风险筛选与缺价', async () => {
  root.render(<UsageView port={synthetic()} entry={demoAccount} />);
  await wait('执行会话排名'); await wait('账号排名');
  container.querySelector('summary')!.click();
  await click('全部授权账号'); await click('应用筛选');
  await wait('累计输入未知'); assert.match(text(), /缓存命中未知/); assert.match(text(), /累计输出未知/);
  await click('恢复入口'); await wait('风险 8');
  for (const label of ['30 天', '仅风险', '应用筛选']) await click(label);
  await wait('取消风险筛选'); assert.match(text(), /近 30 天/);
  await click('恢复入口'); await wait('风险 8');
  buttons().find(el => el.textContent!.startsWith('风险 '))!.click(); await wait('取消风险筛选');
  await click('详情'); await wait('缺价，未计入估算');
  container.querySelector('summary')!.click();
  await click('恢复入口'); await wait('下一页'); await click('总览'); await wait('模型排名');
});

for (const [scene, expected] of [['delayed', '统计滞后'], ['empty', '没有请求'], ['large', '模型排名'], ['error', '暂不可用'], ['denied', '无权查看']] as const) {
  it(expected, async () => {
    root.render(<UsageView port={synthetic(scene)} entry={demoAccount} />);
    await wait(expected);
  });
}

it('可空桥接、多币种与吞吐窗口', async () => {
  const demo = synthetic('normal', s => s.account === 'demo-a');
  const signal = new AbortController().signal;
  const limited = await demo.query({ filter: { ...demoAccount, days: 7, allAccounts: true }, page: 1 }, signal);
  const q: Query = { filter: { ...demoSession, days: 180, descendants: true }, page: 1 };
  const sample = await demo.detail(q, (await demo.query(q, signal)).rows[0].id, signal);
  const bridge: Page = { ...limited, sessions: limited.sessions.slice(0, 1), sessionlessRequests: undefined, coverage: 'partial', utcDays: true, updated: null, delayMs: null,
    backlog: null, archiveBacklog: null, detailCount: null, hasNext: false,
    totals: { ...limited.totals, reported: null, amounts: [{ kind: 'actual', currency: 'EUR', nano: '1123456789', count: 1 }] } };
  let observed = sample;
  root.render(<UsageView entry={demoAccount} port={{ ...demo, query: async () => bridge, detail: async () => observed }} />);
  await wait('EUR 1.123456789');
  assert.match(container.textContent!, /延迟 未知 ms · 待处理 未知/);
  assert.match(container.textContent!, /覆盖不完整/);
  assert.doesNotMatch(container.textContent!, /无独立会话：/);
  await click('请求明细'); await wait('第 1 页');
  assert(buttons().find(el => el.textContent === '下一页')!.disabled);
  for (const [at, values, speed, expected] of [
    ['provider', { token: 100, thinking: 150, text: 310, last: 1100 }, 120, '120 token/s · 分母：首 Token → 末次输出'],
    ['host', { thinking: 200, text: 310, last: 700 }, 240, '240 token/s · 分母：首思考 → 末次输出'],
    ['host', { text: 100, thinking: 200, last: 600 }, 240, '240 token/s · 分母：首正文 → 末次输出'],
    ['host', { text: 100 }, 240, '未知 · 分母：未知'],
    ['host', { text: 100, last: 600 }, 12, '未知 · 分母：未知'],
  ] as const) {
    observed = { ...sample, speedWindow: undefined, speed, observation: `${at} · request · ms`,
      timing: Object.entries(values).map(([key, value]) => [`1 ${at}/request/${key}`, value]),
      measures: [{ ...sample.measures[0], name: 'output', value: 120 }] };
    await click('详情'); await wait(expected); await click('返回列表'); await wait('第 1 页');
  }
});
