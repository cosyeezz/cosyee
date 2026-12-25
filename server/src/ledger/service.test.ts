import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BUILTIN_PRICES, type LedgerSummary, type LedgerWindowDetail, type LedgerWindowList } from '@cosyee/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { type RunningServer, startServer } from '../server.js';
import { buildAccountUsageSegments } from './service.js';
import { FIVE_HOURS_MS, ledger as globalLedger, type LedgerRequest } from './sink.js';

describe('buildAccountUsageSegments', () => {
  const main = (backend: LedgerRequest['backend'], at: number): LedgerRequest => ({
    backend, id: String(at), at, account: 'default', accountKind: 'subscription',
    session: 's1', layer: 'main', agent: null, toolUseId: null, model: null, effort: null,
    input: 10, create5m: 0, create1h: 0, read: 0, output: 5, reasoning: 0,
    fast: false, usGeo: false, estimated: false,
  });

  it.each(['claude', 'codex', 'agy', 'pi'] as const)('%s 主会话连续计入用量，排除同后端和跨后端委派', (backend) => {
    const segments = buildAccountUsageSegments([
      main(backend, 1),
      { ...main(backend, 2), layer: 'delegate' },
      { ...main('codebuddy', 3), layer: 'delegate', account: 'other' },
      main(backend, 4),
    ], [{ sessionId: 's1', at: 1, from: 'old', to: 'default', forced: false }], BUILTIN_PRICES);
    expect(segments).toMatchObject([
      { account: 'default', from: 1, to: null, tokens: 30, switch: { forced: false } },
    ]);
  });

  it('不同后端的同名账号分段统计', () => {
    expect(buildAccountUsageSegments([main('agy', 1), main('pi', 2)], [], BUILTIN_PRICES)).toMatchObject([
      { account: 'default', from: 1, to: 2, tokens: 15 },
      { account: 'default', from: 2, to: null, tokens: 15 },
    ]);
  });
});

describe('HTTP /api/ledger 路由', () => {
  let srv: RunningServer | null = null;
  let tmp: string | null = null;

  afterEach(async () => {
    if (srv) {
      await srv.stop();
      srv = null;
    }
    if (tmp) {
      fs.rmSync(tmp, { recursive: true, force: true });
      tmp = null;
    }
  });

  it('GET /api/ledger/windows 与 GET /api/ledger/windows/:id 正常返回与校验', async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-ledger-http-'));
    srv = await startServer({
      port: 0,
      webDist: null,
      stateFile: path.join(tmp, 'state.json'),
      pricing: { table: () => BUILTIN_PRICES },
      cliModels: false,
    });
    const base = `http://127.0.0.1:${srv.port}`;

    // 通过全局 sink 写入一条快照与请求（确保都在 [start, end) 窗口内）
    const now = Date.now();
    const end = now + FIVE_HOURS_MS - 60_000;
    globalLedger.snapshot({
      backend: 'agy',
      account: 'a1',
      accountKind: 'subscription',
      kind: 'weekly',
      group: 'Claude · GPT',
      at: now - 10_000,
      percent: 12,
      resetsAt: end,
      windowMs: FIVE_HOURS_MS,
      source: 'event',
    });
    globalLedger.record({
      backend: 'agy',
      id: 'agy_1',
      at: now - 5_000,
      account: 'a1',
      accountKind: 'subscription',
      session: null,
      layer: 'delegate',
      agent: 'reviewer',
      toolUseId: 'tu_1',
      model: 'gpt-5.4',
      effort: null,
      input: 10_000,
      create5m: 0,
      create1h: 0,
      read: 0,
      output: 2_000,
      reasoning: 500,
      fast: false,
      usGeo: false,
      estimated: true,
    });

    const listRes = await fetch(`${base}/api/ledger/windows?backend=agy`);
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as LedgerWindowList;
    expect(listBody.enabled).toBe(true);
    expect(listBody.windows).toHaveLength(1);
    const winId = listBody.windows[0]!.id;

    const detailRes = await fetch(`${base}/api/ledger/windows/${encodeURIComponent(winId)}`);
    expect(detailRes.status).toBe(200);
    const detailBody = (await detailRes.json()) as LedgerWindowDetail;
    expect(detailBody.id).toBe(winId);
    expect(detailBody.group).toBe('Claude · GPT');
    expect(detailBody.rows).toHaveLength(1);
    expect(detailBody.rows[0]!.agent).toBe('reviewer');

    // 不存在的 id 返回 404；非法查询参数返回 400
    expect((await fetch(`${base}/api/ledger/windows/${encodeURIComponent('agy|a1|weekly||123')}`)).status).toBe(404);
    expect((await fetch(`${base}/api/ledger/windows?backend=invalid`)).status).toBe(400);
    expect((await fetch(`${base}/api/ledger/windows?kind=invalid`)).status).toBe(400);

    // GET /api/ledger/summary 缺省 7d、支持 1d/30d、非法 range 返回 400
    const sumDefaultRes = await fetch(`${base}/api/ledger/summary`);
    expect(sumDefaultRes.status).toBe(200);
    const sumDefault = (await sumDefaultRes.json()) as LedgerSummary;
    expect(sumDefault.enabled).toBe(true);
    expect(sumDefault.range).toBe('7d');
    expect(sumDefault.daily).toHaveLength(7);
    expect(sumDefault.totals.requests).toBeGreaterThanOrEqual(1);

    const sum1dRes = await fetch(`${base}/api/ledger/summary?range=1d`);
    expect(sum1dRes.status).toBe(200);
    const sum1d = (await sum1dRes.json()) as LedgerSummary;
    expect(sum1d.range).toBe('1d');
    expect(sum1d.daily).toHaveLength(1);

    const sum30dRes = await fetch(`${base}/api/ledger/summary?range=30d`);
    expect(sum30dRes.status).toBe(200);
    const sum30d = (await sum30dRes.json()) as LedgerSummary;
    expect(sum30d.range).toBe('30d');
    expect(sum30d.daily).toHaveLength(30);

    expect((await fetch(`${base}/api/ledger/summary?range=invalid`)).status).toBe(400);
  });
});
