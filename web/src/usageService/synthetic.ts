import { Denied, type Entry, type Group, type Page, type Query, type Row, type Totals, type UsagePort } from './port';

export type Scene = 'normal' | 'empty' | 'large' | 'error' | 'denied' | 'delayed';
export const demoAccount = { machine: 'node-a', account: 'demo-a' };
export const demoSession = { ...demoAccount, session: 'S1' };
const day = 86_400_000;
const empty = (): Totals => ({ requests: 0, input: 0, read: 0, write: 0, output: 0,
  reported: null, reportedCount: 0, estimate: null, credits: null, missing: 0, risks: 0 });

// One effective request per index. No event history or source payload is kept in the browser.
function fixture(i: number, time: number) {
  const slot = i % 5;
  const session = ['S1', 'D1', 'S1', 'D2', undefined][slot];
  const task = ['T1', 'T2', 'T1', 'T3', 'T4'][slot];
  const purpose = ['主对话', '检索', '主对话', '复核', '标题'][slot];
  const account = i % 7 === 6 ? 'demo-b' : 'demo-a';
  const model = ['Atlas', 'Reed', 'Atlas', 'Luna'][i % 4];
  const engine = i % 3 ? 'Demo' : 'Orbit';
  const unknown = i % 77 === 6;
  const plain = unknown ? null : 100 + i * 47 % 850, read = unknown ? null : i * 137 % 2000, write = unknown ? null : i % 3 * 100;
  const input = plain === null || read === null || write === null ? null : plain + read + write;
  const output = unknown ? null : 40 + i * 43 % 550;
  const price = model === 'Reed' ? 2 : 4;
  const estimate = i % 17 === 0 || plain === null || read === null || write === null || output === null
    ? null : plain * price + read + write * 5 + output * 12;
  const reported = i % 3 === 1 && estimate !== null ? estimate - 10 : null;
  const credits = i % 11 === 0 ? 2 : null;
  const status = i % 19 === 0 ? '失败' : i % 23 === 0 ? '取消' : '完成';
  const warnings = [unknown ? '用量未知' : '', i % 17 === 0 ? '缺价' : '', status !== '完成' ? status : '', i % 37 === 0 ? '迟到修正' : ''].filter(Boolean);
  return { i, time, session, task, engine, purpose, account, model, plain, read, write, input, output,
    price, estimate, reported, credits, status, warnings, durationMs: 1200 + i % 40 * 170 };
}
type Fixture = ReturnType<typeof fixture>;
function row(f: Fixture): Row {
  const { session, task, account, model, warnings, status, durationMs, estimate } = f;
  return { machine: 'node-a', account, session, task, engine: f.engine, purpose: f.purpose, model, warnings, status, durationMs, estimate,
    id: `local-${f.i}`, time: new Date(f.time).toISOString() };
}
function add(t: Totals, f: Fixture) {
  t.requests++;
  for (const key of ['input', 'read', 'write', 'output'] as const) {
    const current = t[key], value = f[key];
    t[key] = current === null || value === null ? null : current + value;
  }
  for (const key of ['reported', 'estimate', 'credits'] as const) {
    if (f[key] !== null) t[key] = (t[key] ?? 0) + f[key];
  }
  if (f.reported !== null) t.reportedCount++;
  if (f.warnings.includes('缺价')) t.missing++;
  if (f.warnings.length) t.risks++;
}
function group(list: Group[], name: string, f: Fixture) {
  let item = list.find(g => g.name === name);
  if (!item) { item = { name, totals: empty() }; list.push(item); }
  add(item.totals, f);
}

export function synthetic(scene: Scene = 'normal', allowed: (scope: Entry) => boolean = () => true,
  now = Date.now(), sampleLimit?: 56 | 112): UsagePort {
  if (sampleLimit !== undefined && scene === 'large') throw new Error('Large scene forbidden in static mode');
  // Preserve a complete seven-day window and its comparison, at four or eight fixtures per day.
  const count = scene === 'empty' ? 0 : scene === 'large' ? 100_000 : sampleLimit === 56 ? 1440 : 2880;
  const limit = sampleLimit === undefined ? count : Math.min(count, sampleLimit);
  const delayed = scene === 'delayed';
  const snapshot = `${scene}:${now}`;
  const delayMs = delayed ? 8900 : 420;
  const pause = () => new Promise<void>(resolve => setTimeout(resolve, 0));
  function check(q: Query, signal: AbortSignal) {
    signal.throwIfAborted();
    const { machine, account, session } = q.filter;
    if (scene === 'denied' || machine !== 'node-a' || !['demo-a', 'demo-b'].includes(account)
      || (session && !['S1', 'D1', 'D2'].includes(session)) || !allowed({ machine, account, session })) throw new Denied();
    if (scene === 'error' || (q.snapshot !== undefined && q.snapshot !== snapshot)
      || !Number.isSafeInteger(q.page) || q.page < 1) throw new Error('Unavailable');
  }
  async function scan(q: Query, signal: AbortSignal) {
    check(q, signal);
    const { filter, page } = q;
    const { days, session } = filter;
    if (sampleLimit !== undefined && days !== 7) throw new Error('Static samples cover seven days only');
    const buckets = Math.min(days === 1 ? 6 : days, 7);
    const trend = Array.from({ length: buckets }, (_, k) => ({
      label: new Date(now - (buckets - k) * days * day / buckets).toISOString().slice(days === 1 ? 11 : 5, days === 1 ? 16 : 10),
      current: empty(), previous: empty(),
    }));
    const result: Page & { detailCount: number; sessionlessRequests: number } = { sessionlessRequests: 0, snapshot, updated: new Date(now).toISOString(), delayMs,
      backlog: delayed ? 125 : 0, archiveBacklog: delayed ? 16 : 0, totals: empty(), previous: empty(),
      trend, accounts: [], sessions: [], models: [], purposes: [], tasks: [], children: 0, own: empty(), rows: [], detailCount: 0, pageSize: 10 };
    const selected: Fixture[] = [];
    const children = new Set<string>();
    // Descending time, stable local ID. Yield between chunks and stop as soon as the comparison window ends.
    for (let i = 0; i < limit; i++) {
      const age = (i + 0.5) * 360 / count;
      if (age >= 2 * days) break;
      if (i && i % 2048 === 0) { await pause(); check(q, signal); }
      const f = fixture(i, now - Math.round(age * day));
      const child = f.session === 'D1' || f.session === 'D2';
      if ((!filter.allAccounts && f.account !== filter.account) || (session && f.session !== session && !(filter.descendants && session === 'S1' && child))
        || (filter.engine && filter.engine !== f.engine) || (filter.purpose && filter.purpose !== f.purpose)
        || (filter.model && filter.model !== f.model) || (filter.task && filter.task !== f.task)
        || (filter.risk && !f.warnings.length) || !allowed({ machine: filter.machine, account: f.account, session: f.session })) continue;
      const bucket = trend[buckets - 1 - Math.floor((age % days) * buckets / days)];
      if (age >= days) { add(result.previous, f); add(bucket.previous, f); continue; }
      add(bucket.current, f); add(result.totals, f);
      if (session ? session === f.session : !child) add(result.own, f);
      if (child) children.add(f.session!);
      group(result.accounts, f.account, f);
      if (f.session) group(result.sessions, f.session, f);
      else result.sessionlessRequests++;
      group(result.models, f.model, f); group(result.purposes, f.purpose, f);
      let task = result.tasks.find(t => t.name === f.task);
      if (!task) {
        task = { name: f.task, session: f.session ?? '无独立会话', parent: child ? 'S1' : undefined, models: [], totals: empty() };
        result.tasks.push(task);
      }
      add(task.totals, f); group(task.models, f.model, f);
      if (age < 90 && Math.floor(result.detailCount++ / result.pageSize) === page - 1) selected.push(f);
    }
    for (const groups of [result.accounts, result.sessions]) groups.sort((a, b) => b.totals.requests - a.totals.requests);
    result.children = children.size;
    result.rows = selected.map(row);
    check(q, signal);
    return { result, selected };
  }
  return {
    async query(q, signal) { return (await scan(q, signal)).result; },
    async exportPage(q, signal) {
      const { selected } = await scan(q, signal);
      check(q, signal);
      // Deliberate whitelist: no source identifiers, text, raw frames or exception details.
      return JSON.stringify({ version: 1, currency: 'micro-USD', rows: selected.map(f => ({
        ...row(f), input: f.input, read: f.read, write: f.write, output: f.output, reported: f.reported, credits: f.credits,
      })) }, null, 2);
    },
    async detail(q, id, signal) {
      const f = (await scan(q, signal)).selected.find(item => row(item).id === id);
      check(q, signal);
      if (!f) throw new Denied();
      const r = row(f), end = f.durationMs, sent = 60;
      const speedWindow = { from: '发送', to: '结束', ms: end - sent };
      return { ...r, reported: f.reported, normalization: 'demo/v1 · 请求级 · 推理包含于输出',
        identity: [['逻辑调用', `call-${f.i}`], ['尝试', '1'], ['事件', `event-${f.i}`], ['提供方键', `demo:ref-${f.i}`],
          ['轮次 / 操作', `R${f.i} / ${f.purpose}`], ['引擎 / 配置 → 实际', `${f.engine} / Auto → ${f.model}`], ['推理 / 服务', '中 / 标准']],
        measures: [
          { name: '总输入', rawKey: 'input', raw: f.input, value: f.input, unit: 'token', basis: f.input === null ? '未知' : '实报', rule: '含读写' },
          { name: '普通输入', rawKey: '—', raw: null, value: f.plain, unit: 'token', basis: f.plain === null ? '未知' : '精确推导', rule: '输入 − 读 − 写' },
          { name: '缓存读', rawKey: 'cached', raw: f.read, value: f.read, unit: 'token', basis: f.read === null ? '未知' : '实报', rule: '输入子项' },
          { name: '写入 5 分钟', rawKey: 'write5m', raw: f.write, value: f.write, unit: 'token', basis: f.write === null ? '未知' : '实报', rule: '输入子项' },
          { name: '未命中', rawKey: '—', raw: null, value: f.input === null || f.read === null ? null : f.input - f.read, unit: 'token', basis: f.input === null ? '未知' : '精确推导', rule: '输入 − 读' },
          { name: '输出', rawKey: 'output', raw: f.output, value: f.output, unit: 'token', basis: f.output === null ? '未知' : '实报', rule: '含推理' },
          { name: '推理', rawKey: 'reasoning', raw: f.output === null ? null : 20, value: f.output === null ? null : 20, unit: 'token', basis: f.output === null ? '未知' : '实报', rule: '不另收费' },
          { name: '多模态', rawKey: '—', raw: null, value: null, unit: 'token', basis: '未知', rule: '未提供' },
          { name: '积分', rawKey: 'credits', raw: f.credits, value: f.credits, unit: '分', basis: f.credits === null ? '未知' : '实报', rule: '独立记录' },
        ],
        priceVersion: f.warnings.includes('缺价') ? null : 'demo-usd/v1 · 全球标准 · 请求时有效',
        formula: f.input === null ? '用量未知，无法估算' : f.estimate === null ? null : `普通 ${f.plain}×${f.price} + 读 ${f.read}×1 + 写 ${f.write}×5 + 输出 ${f.output}×12 = ${f.estimate} 微美元`,
        observation: '宿主 · 相对排队起点（ms） · 首正文非供应商首 Token',
        timing: [['排队', 0], ['准备', 25], ['发送', sent], ['首响应', 180], ['首思考', 235], ['首 Token', null], ['首正文', 310],
          ['末次输出', end - 20], ['结束', end], ['收到计量', end + 20], ['提交', end + 50], ['可见', end + 50 + delayMs],
          ['最大流式间隔', 130], ['工具耗时', null], ['轮次耗时', null]],
        speedWindow, speed: f.output === null ? null : Math.round(f.output * 1000 / speedWindow.ms) };
    },
  };
}
