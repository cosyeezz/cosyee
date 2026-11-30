// GET /api/sessions/:id/usage 与 Sessions.usage / readJsonlPoints / aggregatePoints 的单元测试。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  COSYEE_USAGE_SUBTYPE,
  MAX_CACHE_POINTS,
  type CachePoint,
  type SessionUsage,
} from '@cosyee/shared';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DelegateRecorder } from './delegate/record.js';
import { encodeCwd } from './paths.js';
import { startServer, type RunningServer } from './server.js';
import { Sessions, aggregatePoints, readJsonlPoints } from './sessions.js';
import { DotState } from './state.js';
import { StateStore } from './workspaces.js';

describe('aggregatePoints', () => {
  it('按模型分组并按总处理量降序；缺省模型记为 unknown；无 estimated / credits 时不设字段', () => {
    const pts: CachePoint[] = [
      { id: '1', turn: 0, input: 100, create: 200, read: 700, rate: 70, output: 50, model: 'claude-sonnet-4-5-20250929' },
      { id: '2', turn: 0, input: 500, create: 0, read: 2000, rate: 80, output: 300, model: 'claude-opus-5-5' },
      { id: '3', turn: 0, input: 50, create: 100, read: 300, rate: 66.7, output: 20, model: 'claude-sonnet-4-5-20250929' },
      { id: '4', turn: 0, input: 10, create: 0, read: 20, rate: 66.7, output: 5 },
    ];
    const side = aggregatePoints(pts);
    expect(side.total).toEqual({
      requests: 4,
      input: 660,
      create: 300,
      read: 3020,
      output: 375,
    });
    expect('estimated' in side.total).toBe(false);
    expect('credits' in side.total).toBe(false);

    expect(side.models.map((m) => m.model)).toEqual([
      'claude-opus-5-5',
      'claude-sonnet-4-5-20250929',
      'unknown',
    ]);
    expect(side.models[0]).toEqual({
      model: 'claude-opus-5-5',
      requests: 1,
      input: 500,
      create: 0,
      read: 2000,
      output: 300,
    });
    expect(side.models[1]).toEqual({
      model: 'claude-sonnet-4-5-20250929',
      requests: 2,
      input: 150,
      create: 300,
      read: 1000,
      output: 70,
    });
    expect(side.models[2]).toEqual({
      model: 'unknown',
      requests: 1,
      input: 10,
      create: 0,
      read: 20,
      output: 5,
    });
  });

  it('Kiro 只报 credits 的点只累加 credits 不计入 requests；estimated 正确计数', () => {
    const pts: CachePoint[] = [
      { id: 'agy:1', turn: 0, input: 1000, create: 0, read: 500, rate: 33.3, output: 100, model: 'gemini-4-neon', estimated: true },
      { id: 'agy:2', turn: 0, input: 200, create: 0, read: 800, rate: 80, output: 50, model: 'gemini-4-neon' },
      { id: 'kirocli:s:t1', turn: 0, input: 0, create: 0, read: 0, rate: 0, output: 0, credits: 0.1, model: 'auto' },
      { id: 'kirocli:s:t2', turn: 0, input: 0, create: 0, read: 0, rate: 0, output: 0, credits: 0.2, model: 'auto' },
    ];
    const side = aggregatePoints(pts);
    expect(side.total).toEqual({
      requests: 2,
      input: 1200,
      create: 0,
      read: 1300,
      output: 150,
      estimated: 1,
      credits: 0.3,
    });
    expect(side.models).toEqual([
      {
        model: 'gemini-4-neon',
        requests: 2,
        input: 1200,
        create: 0,
        read: 1300,
        output: 150,
        estimated: 1,
      },
      {
        model: 'auto',
        requests: 0,
        input: 0,
        create: 0,
        read: 0,
        output: 0,
        credits: 0.3,
      },
    ]);
    expect('credits' in side.models[0]!).toBe(false);
    expect('estimated' in side.models[1]!).toBe(false);
  });
});

describe('readJsonlPoints 与 Sessions.usage', () => {
  let tmp: string;
  let prevConfigDir: string | undefined;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-session-usage-'));
    prevConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude');
  });

  afterEach(() => {
    if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevConfigDir;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('同 message.id 跨行去重、取较大 output 与 at、跳过 isSidechain 和 <synthetic>，且不受 2000 点上限限制', async () => {
    const cwd = path.join(tmp, 'ws-main');
    fs.mkdirSync(cwd, { recursive: true });
    const projDir = path.join(tmp, 'claude', 'projects', encodeCwd(cwd));
    fs.mkdirSync(projDir, { recursive: true });
    const sid = '11111111-1111-4111-8111-111111111111';
    const file = path.join(projDir, `${sid}.jsonl`);

    const t1 = '2026-11-30T10:00:01.000Z';
    const t2 = '2026-11-30T10:00:05.000Z';
    const lines: string[] = [
      JSON.stringify({ type: 'user', cwd, timestamp: t1, message: { role: 'user', content: 'hi' } }),
      // 同 id 分两行：第二行 output 与 timestamp 更大
      JSON.stringify({
        type: 'assistant',
        timestamp: t1,
        message: {
          id: 'msg_dup',
          model: 'claude-opus-5-5',
          content: [{ type: 'tool_use', id: 'tu_1' }],
          usage: { input_tokens: 100, cache_creation_input_tokens: 200, cache_read_input_tokens: 700, output_tokens: 10 },
        },
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: t2,
        message: {
          id: 'msg_dup',
          model: 'claude-opus-5-5',
          content: [{ type: 'tool_use', id: 'tu_2' }],
          usage: { input_tokens: 100, cache_creation_input_tokens: 200, cache_read_input_tokens: 700, output_tokens: 80 },
        },
      }),
      // sidechain 消息：主会话应跳过
      JSON.stringify({
        type: 'assistant',
        isSidechain: true,
        timestamp: t2,
        message: {
          id: 'msg_side',
          model: 'claude-opus-5-5',
          usage: { input_tokens: 9999, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 999 },
        },
      }),
      // synthetic 消息：应跳过
      JSON.stringify({
        type: 'assistant',
        timestamp: t2,
        message: {
          id: 'msg_syn',
          model: '<synthetic>',
          usage: { input_tokens: 8888, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 888 },
        },
      }),
    ];

    // 再加 MAX_CACHE_POINTS + 10 条独立请求，验证不受 2000 点上限裁剪
    const extraCount = MAX_CACHE_POINTS + 10;
    for (let i = 0; i < extraCount; i++) {
      lines.push(
        JSON.stringify({
          type: 'assistant',
          timestamp: t2,
          message: {
            id: `msg_bulk_${i}`,
            model: 'claude-sonnet-4-5-20250929',
            usage: { input_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 9, output_tokens: 2 },
          },
        }),
      );
    }
    fs.writeFileSync(file, lines.join('\n') + '\n');

    const pts = await readJsonlPoints(file, { skipSidechain: true });
    expect(pts).toHaveLength(1 + extraCount);
    expect(pts[0]).toMatchObject({
      id: 'msg_dup',
      input: 100,
      create: 200,
      read: 700,
      output: 80,
      tools: ['tu_1', 'tu_2'],
      at: Date.parse(t2),
    });

    const sessions = new Sessions(new DotState(new StateStore(path.join(tmp, 'state.json'))));
    const u = await sessions.usage(sid, cwd);
    expect(u.main.total).toEqual({
      requests: 1 + extraCount,
      input: 100 + extraCount,
      create: 200,
      read: 700 + extraCount * 9,
      output: 80 + extraCount * 2,
    });
    expect(u.main.models[0]!.model).toBe('claude-sonnet-4-5-20250929');
    expect(u.main.models[1]!.model).toBe('claude-opus-5-5');
    expect(u.subs.total).toEqual({ requests: 0, input: 0, create: 0, read: 0, output: 0 });
    expect(u.subs.models).toEqual([]);
  });

  it('subs 汇总原生子代理（含 forkChain 与 isSidechain:true）+ 委派记录（含 estimated 与 Kiro credits，落盘读回保留 at）', async () => {
    const cwd = path.join(tmp, 'ws-subs');
    fs.mkdirSync(cwd, { recursive: true });
    const projDir = path.join(tmp, 'claude', 'projects', encodeCwd(cwd));
    const srcSid = '22222222-2222-4222-8222-222222222222';
    const forkSid = '33333333-3333-4333-8333-333333333333';
    const subDir = path.join(projDir, srcSid, 'subagents');
    fs.mkdirSync(subDir, { recursive: true });

    const tsMain = '2026-11-30T11:00:00.000Z';
    const tsSub = '2026-11-30T11:01:00.000Z';
    fs.writeFileSync(
      path.join(projDir, `${srcSid}.jsonl`),
      JSON.stringify({
        type: 'assistant',
        cwd,
        timestamp: tsMain,
        message: {
          id: 'm1',
          model: 'claude-opus-5-5',
          usage: { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 90, output_tokens: 20 },
        },
      }) + '\n',
    );
    fs.writeFileSync(
      path.join(projDir, `${forkSid}.jsonl`),
      JSON.stringify({
        type: 'assistant',
        cwd,
        timestamp: tsMain,
        message: {
          id: 'm1',
          model: 'claude-opus-5-5',
          usage: { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 90, output_tokens: 20 },
        },
      }) + '\n',
    );

    // 原生子代理（所有行都有 isSidechain: true）
    fs.writeFileSync(
      path.join(subDir, 'agent-a1.jsonl'),
      [
        JSON.stringify({
          type: 'assistant',
          isSidechain: true,
          timestamp: tsSub,
          message: {
            id: 'sub_m1',
            model: 'claude-haiku-5-5',
            usage: { input_tokens: 50, cache_creation_input_tokens: 100, cache_read_input_tokens: 350, output_tokens: 40 },
          },
        }),
      ].join('\n') + '\n',
    );

    // 委派记录落盘并读回（保留 at）
    const recDir = path.join(tmp, 'delegates');
    const recorder = new DelegateRecorder(recDir);
    const atAgy = 1_796_000_001_000;
    const atKiro = 1_796_000_002_000;
    recorder.write(forkSid, [
      {
        type: 'system',
        subtype: COSYEE_USAGE_SUBTYPE,
        parent_tool_use_id: 'toolu_agy',
        point: { id: 'agy:s:t:1', turn: 0, input: 400, create: 0, read: 600, rate: 60, output: 100, model: 'gemini-4-neon', estimated: true, at: atAgy },
      },
      {
        type: 'system',
        subtype: COSYEE_USAGE_SUBTYPE,
        parent_tool_use_id: 'toolu_kiro',
        point: { id: 'kirocli:s:t1', turn: 0, input: 0, create: 0, read: 0, rate: 0, output: 0, credits: 0.05, model: 'auto', at: atKiro },
      },
    ]);
    const delegateUsages = await recorder.listUsage(forkSid);
    expect(delegateUsages.find((r) => r.toolUseId === 'toolu_agy')?.points[0]?.at).toBe(atAgy);
    expect(delegateUsages.find((r) => r.toolUseId === 'toolu_kiro')?.points[0]?.at).toBe(atKiro);

    const sessions = new Sessions(new DotState(new StateStore(path.join(tmp, 'state.json'))), {
      isDeleted: () => false,
      pinKind: () => null,
      forkSrcOf: (id) => (id === forkSid ? srcSid : null),
      delegateUsages: (sid) => recorder.listUsage(sid),
    });

    const u = await sessions.usage(forkSid, cwd);
    expect(u.main.total).toEqual({ requests: 1, input: 10, create: 0, read: 90, output: 20 });
    expect(u.subs.total).toEqual({
      requests: 2,
      input: 450,
      create: 100,
      read: 950,
      output: 140,
      estimated: 1,
      credits: 0.05,
    });
    expect(u.subs.models.map((m) => m.model)).toEqual(['gemini-4-neon', 'claude-haiku-5-5', 'auto']);
  });
});

describe('HTTP GET /api/sessions/:id/usage', () => {
  let tmp: string;
  let srv: RunningServer;
  let base: string;
  let prevEnv: string | undefined;
  let prevHome: string | undefined;
  let prevHost: string | undefined;
  let cwd: string;
  const SID = '44444444-4444-4444-8444-444444444444';

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-http-usage-'));
    const web = path.join(tmp, 'web');
    fs.mkdirSync(web, { recursive: true });
    fs.writeFileSync(path.join(web, 'index.html'), '<html></html>');
    cwd = path.join(tmp, 'ws');
    fs.mkdirSync(cwd, { recursive: true });

    prevEnv = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude');
    prevHome = process.env.COSYEE_HOME;
    process.env.COSYEE_HOME = path.join(tmp, 'home');
    prevHost = process.env.COSYEE_HOST;
    delete process.env.COSYEE_HOST;

    const projDir = path.join(tmp, 'claude', 'projects', encodeCwd(cwd));
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(
      path.join(projDir, `${SID}.jsonl`),
      [
        JSON.stringify({ type: 'user', cwd, timestamp: '2026-11-30T12:00:00.000Z', message: { role: 'user', content: 'hello' } }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-11-30T12:00:02.000Z',
          message: {
            id: 'msg_http_1',
            model: 'claude-opus-5-5',
            usage: { input_tokens: 120, cache_creation_input_tokens: 300, cache_read_input_tokens: 1580, output_tokens: 90 },
          },
        }),
      ].join('\n') + '\n',
    );

    srv = await startServer({ port: 0, webDist: web, stateFile: path.join(tmp, 'state.json') });
    base = `http://127.0.0.1:${srv.port}`;
  });

  afterAll(async () => {
    await srv.stop();
    if (prevEnv === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevEnv;
    if (prevHome === undefined) delete process.env.COSYEE_HOME;
    else process.env.COSYEE_HOME = prevHome;
    if (prevHost === undefined) delete process.env.COSYEE_HOST;
    else process.env.COSYEE_HOST = prevHost;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('缺少 cwd 返回 400', async () => {
    const res = await fetch(`${base}/api/sessions/${SID}/usage`);
    expect(res.status).toBe(400);
  });

  it('会话不存在返回 404', async () => {
    const res = await fetch(`${base}/api/sessions/99999999-9999-4999-8999-999999999999/usage?cwd=${encodeURIComponent(cwd)}`);
    expect(res.status).toBe(404);
  });

  it('合法请求返回 200 与完整 SessionUsage', async () => {
    const res = await fetch(`${base}/api/sessions/${SID}/usage?cwd=${encodeURIComponent(cwd)}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionUsage;
    expect(body.main).toEqual({
      total: { requests: 1, input: 120, create: 300, read: 1580, output: 90 },
      models: [{ model: 'claude-opus-5-5', requests: 1, input: 120, create: 300, read: 1580, output: 90 }],
    });
    expect(body.subs).toEqual({
      total: { requests: 0, input: 0, create: 0, read: 0, output: 0 },
      models: [],
    });
    expect(typeof body.at).toBe('number');
  });
});
