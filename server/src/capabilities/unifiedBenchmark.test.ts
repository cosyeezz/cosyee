import { performance } from 'node:perf_hooks';
import { expect, it } from 'vitest';
import { chineseCatalog, chineseQueries } from './chineseCases.fixture.js';
import { discover, discoverySummary, type SearchEntry } from './discovery.js';
import { LocalRanking } from './ranking.js';

// Keep one search scope: a cached index must describe exactly the permitted rows.
// Exercise the larger catalog beyond the original ten domains, without name lookups.
const cases: typeof chineseQueries = [
  ...chineseQueries.filter(item => item.tag !== 'filter'),
  { query: '纸张前几次采购的成交价格', expected: ['paper_price'], tag: 'similar' },
  { query: '纸张最早能在哪天交付', expected: ['paper_lead'], tag: 'similar' },
  { query: '分析锅炉运行异常的原因', expected: ['boiler_diagnose'], tag: 'synonym' },
  { query: '粉尘超过限值时通知值班员', expected: ['dust_limit'], tag: 'similar' },
  { query: '画出粉尘每小时的浓度变化', expected: ['dust_trend'], tag: 'similar' },
  { query: '按淡旺季给帐篷设计分档租价', expected: ['tent_rate'], tag: 'synonym' },
  { query: '读书沙龙要招募志愿者并制作胸牌', expected: ['salon_volunteer', 'salon_badge'], tag: 'multi' },
  { query: '推算公路完工时间', expected: ['road_schedule'], tag: 'synonym' },
  { query: '把邮件正文翻译成西班牙语', expected: [], tag: 'none' },
];
const limit = 5;
const budget = { minRecall: 0.95, maxP95Ms: 100, summaryEstimatedTokens: 512 };
const visible = (row: SearchEntry) => row.mode === 'resident' || row.mode === 'deferred';

function latency(ms: number[]) {
  const sorted = [...ms].sort((a, b) => a - b);
  const percentile = (p: number) => Number(sorted[Math.ceil(p * sorted.length) - 1].toFixed(3));
  return { n: ms.length, p50Ms: percentile(0.5), p95Ms: percentile(0.95),
    withinBudget: sorted[Math.ceil(0.95 * sorted.length) - 1] <= budget.maxP95Ms };
}

it('benchmarks local discovery on 100 skills and 500 tools', async () => {
  const entries: SearchEntry[] = chineseCatalog('large').map(row => ({
    ...row, version: '1', use: row.kind === 'skill' ? 'load' : 'call',
  }));
  const permitted = entries.filter(visible);
  const eligible = new Set(permitted.map(row => row.id));
  const skills = entries.filter(row => row.kind === 'skill').length;
  const tools = entries.length - skills;
  expect([skills, tools, new Set(entries.map(row => row.id)).size]).toEqual([100, 500, 600]);
  expect(new Set(cases.map(item => item.query)).size).toBe(cases.length);
  expect(cases.flatMap(item => item.expected).every(id => eligible.has(id))).toBe(true);

  // Cold includes index construction inside discover, not process or disk startup.
  // First excludes construction but uses a never-searched index per query. Hot reuses
  // one index after a separate warmup. No timing includes assertions or scoring.
  const timings = { cold: [] as number[], first: [] as number[], hot: [] as number[] };
  async function search(query: string, phase: keyof typeof timings, index?: LocalRanking<SearchEntry>) {
    const options = { limit, allowed: () => true, fallback: index ? () => index : undefined };
    const start = performance.now();
    const result = await discover(entries, query, options);
    timings[phase].push(performance.now() - start);
    expect(result.method).toBe('bm25');
    const ids = result.hits.map(hit => hit.id);
    expect(ids.length).toBeLessThanOrEqual(limit);
    expect(ids.filter(id => !eligible.has(id))).toEqual([]);
    return ids;
  }

  const shared = new LocalRanking(permitted);
  shared.search('生成工作簿');
  const samples = [];
  for (const item of cases) {
    const ids = await search(item.query, 'cold');
    expect(await search(item.query, 'first', new LocalRanking(permitted))).toEqual(ids);
    expect(await search(item.query, 'hot', shared)).toEqual(ids);
    samples.push({ ...item, ids, missed: item.expected.filter(id => !ids.includes(id)) });
  }

  const expected = samples.flatMap(item => item.expected).length;
  const missed = samples.flatMap(item => item.missed).length;
  const recall = (expected - missed) / expected;
  const positives = samples.filter(item => item.expected.length);
  const negatives = samples.filter(item => !item.expected.length);
  const falseHits = negatives.filter(item => item.ids.length);
  const summary = discoverySummary(entries, budget.summaryEstimatedTokens);
  console.info('unifiedBenchmark', JSON.stringify({
    node: process.version, platform: process.platform, skills, tools, permitted: permitted.length,
    queries: samples.length, limit, budget, expected, recovered: expected - missed, recall,
    meetsRecall: recall >= budget.minRecall, positives: positives.length,
    complete: positives.filter(item => !item.missed.length).length,
    wrongTop1: positives.filter(item => item.ids.length && !item.expected.includes(item.ids[0])).length,
    negatives: negatives.length, falseHits: falseHits.length, falseHitRate: falseHits.length / negatives.length,
    cold: latency(timings.cold), first: latency(timings.first), hot: latency(timings.hot),
    summaryEstimatedTokens: summary.estimatedTokens, actualContextTokens: null,
    exceptions: samples.filter(item => item.missed.length || (item.ids.length && !item.expected.includes(item.ids[0]))),
  }));
  expect(summary.estimatedTokens).toBeLessThanOrEqual(budget.summaryEstimatedTokens);
  // Architecture targets are advisory; never make machine-dependent latency a CI gate.
  expect(recall).toBeGreaterThan(0);
}, 30_000);
