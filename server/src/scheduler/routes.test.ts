import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DelegateBackend } from '../delegate/backend.js';
import { SqliteSchedulerPersist } from './db.js';
import { Scheduler } from './engine.js';
import { specInput } from './fixtures.js';
import { scheduleRoutes, TOOLKIT_SCHEDULE_PREFIX, UI_SCHEDULE_PREFIX } from './routes.js';
import { ScheduleService } from './tasks.js';

const services: ScheduleService[] = [];
afterEach(() => {
  for (const service of services.splice(0)) try { service.close(); } catch { /* 已关闭 */ }
  vi.restoreAllMocks();
});

function setup() {
  const engine = new Scheduler();
  const sendNotice = vi.fn(async () => true);
  const service = new ScheduleService({
    db: new SqliteSchedulerPersist(':memory:'), engine,
    manager: { sendNotice } as never, vault: { revealParam: () => null },
    workspaces: { list: () => ({ list: [] }) } as never, peers: { selfName: () => 'me' },
    backendFor: () => ({ run: async () => ({}) }) as unknown as DelegateBackend,
    defaultClaudeAccount: () => 'acc', toolkitCommand: 'tk', broadcast: () => {},
  });
  services.push(service);
  service.start();
  return { service, engine };
}

type Call = { method?: string; path: string; body?: unknown; query?: string; toolkit?: boolean; sessionId?: string };
function call(service: ScheduleService | undefined, c: Call) {
  return scheduleRoutes({
    service, method: c.method ?? 'GET', path: c.path, query: new URLSearchParams(c.query ?? ''),
    body: async () => c.body, toolkit: c.toolkit, sessionId: c.sessionId,
  });
}
const spec = (extra: Record<string, unknown> = {}) =>
  specInput({ payload: { kind: 'remind', sessionId: 's1', text: 'hi' }, ...extra });
const errorOf = (r: { body: unknown }) => (r.body as { error: { code: string; message: string } }).error;

describe('前缀常量', () => {
  it('UI 与 toolkit 使用不同前缀', () => {
    expect(UI_SCHEDULE_PREFIX).toBe('/api/schedule');
    expect(TOOLKIT_SCHEDULE_PREFIX).toBe('/api/toolkit/agent/schedule');
  });
});

describe('scheduleRoutes 任务', () => {
  it('服务未接线返回 404', async () => {
    const r = await call(undefined, { path: '/tasks' });
    expect(r.status).toBe(404);
    expect(errorOf(r).code).toBe('not_found');
  });

  it('创建 → 列表 → 读取 → 更新 → 暂停/恢复 → 删除', async () => {
    const { service } = setup();
    const created = await call(service, { method: 'POST', path: '/tasks', body: { spec: spec() } });
    expect(created.status).toBe(200);
    const task = (created.body as { task: { id: string; spec: { name: string } } }).task;
    expect(task.id).toBeTruthy();

    const list = await call(service, { path: '/tasks' });
    expect(list).toMatchObject({ status: 200, body: { tasks: [{ id: task.id }] } });
    expect(await call(service, { path: '/tasks/' + task.id })).toMatchObject({ status: 200, body: { task: { id: task.id } } });

    const updated = await call(service, { method: 'PUT', path: '/tasks/' + task.id, body: { spec: spec({ name: '改名' }) } });
    expect(updated.body).toMatchObject({ task: { spec: { name: '改名' } } });

    const paused = await call(service, { method: 'POST', path: `/tasks/${task.id}/pause` });
    expect(paused.body).toMatchObject({ task: { spec: { enabled: false } } });
    const resumed = await call(service, { method: 'POST', path: `/tasks/${task.id}/resume` });
    expect(resumed.body).toMatchObject({ task: { spec: { enabled: true } } });

    expect(await call(service, { method: 'DELETE', path: '/tasks/' + task.id })).toEqual({ status: 200, body: { ok: true } });
    expect((await call(service, { path: '/tasks/' + task.id })).status).toBe(404);
  });

  it('非法 spec 返回 400 bad_spec；非法 cron 返回 400 bad_cron', async () => {
    const { service } = setup();
    const bad = await call(service, { method: 'POST', path: '/tasks', body: { spec: spec({ name: '' }) } });
    expect(bad.status).toBe(400);
    expect(errorOf(bad).code).toBe('bad_spec');
    const cron = await call(service, { method: 'POST', path: '/tasks', body: { spec: spec({ trigger: { type: 'cron', expr: 'x y' } }) } });
    expect(cron.status).toBe(400);
    expect(errorOf(cron).code).toBe('bad_cron');
    const notObject = await call(service, { method: 'POST', path: '/tasks', body: 'oops' });
    expect(notObject.status).toBe(400);
  });

  it('toolkit 调用把会话 ID 记为来源会话；UI 调用不记', async () => {
    const { service } = setup();
    const fromToolkit = await call(service, { method: 'POST', path: '/tasks', body: { spec: spec() }, toolkit: true, sessionId: 'sess9' });
    expect(fromToolkit.body).toMatchObject({ task: { spec: { originSessionId: 'sess9' } } });
    const fromUi = await call(service, { method: 'POST', path: '/tasks', body: { spec: spec() }, sessionId: 'sess9' });
    expect((fromUi.body as { task: { spec: { originSessionId?: string } } }).task.spec.originSessionId).toBeUndefined();
    const badOrigin = await call(service, { method: 'POST', path: '/tasks', body: { spec: spec() }, toolkit: true, sessionId: '../x' });
    expect(badOrigin.status).toBe(400);
    expect(errorOf(badOrigin).code).toBe('bad_id');
  });

  it('非法 ID 返回 400，不存在的任务返回 404，不支持的方法返回 404', async () => {
    const { service } = setup();
    expect(errorOf(await call(service, { path: '/tasks/bad id!' })).code).toBe('bad_id');
    expect(errorOf(await call(service, { path: '/tasks/%E0%A4%A' })).code).toBe('bad_id');
    expect((await call(service, { path: '/tasks/ghost' })).status).toBe(404);
    expect((await call(service, { method: 'PATCH', path: '/tasks' })).status).toBe(404);
    expect((await call(service, { path: '/nowhere' })).status).toBe(404);
  });

  it('立即运行与运行记录', async () => {
    const { service } = setup();
    const { task } = (await call(service, { method: 'POST', path: '/tasks', body: { spec: spec() } })).body as { task: { id: string } };
    const run = await call(service, { method: 'POST', path: `/tasks/${task.id}/run` });
    expect(run.status).toBe(200);
    await vi.waitFor(async () => {
      const runs = (await call(service, { path: `/tasks/${task.id}/runs` })).body as { runs: Array<{ id: string; status: string }> };
      expect(runs.runs[0]?.status).toBe('ok');
    });
    const runs = (await call(service, { path: `/tasks/${task.id}/runs`, query: 'limit=1' })).body as { runs: Array<{ id: string }> };
    expect(runs.runs).toHaveLength(1);
    expect(await call(service, { path: '/runs/' + runs.runs[0]!.id })).toMatchObject({ status: 200, body: { run: { id: runs.runs[0]!.id } } });
    expect((await call(service, { path: '/runs/ghost' })).status).toBe(404);
    const badLimit = await call(service, { path: `/tasks/${task.id}/runs`, query: 'limit=0' });
    expect(badLimit.status).toBe(400);
    expect(errorOf(badLimit).code).toBe('bad_limit');
  });

  it('智能体汇报：校验状态与摘要；未在运行的记录返回 409', async () => {
    const { service } = setup();
    const post = (body: unknown) => call(service, { method: 'POST', path: '/runs/r1/report', body });
    expect(errorOf(await post({ status: 'weird' })).code).toBe('bad_status');
    expect(errorOf(await post({ status: 'ok', summary: 5 })).code).toBe('bad_summary');
    const r = await post({ status: 'ok', summary: 'fine' });
    expect(r.status).toBe(409);
    expect(errorOf(r).code).toBe('not_running');
  });
});

describe('scheduleRoutes cron/preview', () => {
  it('合法表达式返回 n 个递增的未来时间', async () => {
    const { service } = setup();
    const r = await call(service, { method: 'POST', path: '/cron/preview', body: { expr: '*/10 * * * *', n: 3 } });
    expect(r.status).toBe(200);
    const times = (r.body as { times: number[] }).times;
    expect(times).toHaveLength(3);
    expect(times[0]!).toBeGreaterThan(Date.now());
    expect(times[1]! - times[0]!).toBe(600_000);
  });

  it('默认返回 5 个', async () => {
    const { service } = setup();
    const r = await call(service, { method: 'POST', path: '/cron/preview', body: { expr: '0 * * * *' } });
    expect((r.body as { times: number[] }).times).toHaveLength(5);
  });

  it('非法表达式返回 400 且 code 为 bad_cron', async () => {
    const { service } = setup();
    for (const expr of ['not a cron', '61 * * * *', '* * *']) {
      const r = await call(service, { method: 'POST', path: '/cron/preview', body: { expr } });
      expect(r.status).toBe(400);
      expect(errorOf(r).code).toBe('bad_cron');
    }
  });

  it('缺少 expr 或 n 越界返回 400', async () => {
    const { service } = setup();
    expect((await call(service, { method: 'POST', path: '/cron/preview', body: {} })).status).toBe(400);
    const r = await call(service, { method: 'POST', path: '/cron/preview', body: { expr: '* * * * *', n: 51 } });
    expect(r.status).toBe(400);
    expect(errorOf(r).code).toBe('bad_limit');
  });
});

describe('scheduleRoutes internal', () => {
  function withJobs() {
    const ctx = setup();
    ctx.engine.register({ id: 'sys.a', owner: 'sys', title: 'A', group: 'infra', lane: 'memory', schedule: { kind: 'interval', everyMs: 60_000 }, run: () => {} });
    ctx.engine.register({ id: 'sys.crit', owner: 'sys', title: 'C', group: 'infra', lane: 'memory', critical: true, schedule: { kind: 'interval', everyMs: 60_000 }, run: () => {} });
    return ctx;
  }

  it('列出内部任务，不含用户任务', async () => {
    const { service } = withJobs();
    await call(service, { method: 'POST', path: '/tasks', body: { spec: spec() } });
    const jobs = ((await call(service, { path: '/internal' })).body as { jobs: Array<{ id: string }> }).jobs;
    expect(jobs.map((j) => j.id).sort()).toEqual(['sys.a', 'sys.crit']);
  });

  it('暂停/恢复/历史；关键任务不能暂停；未知任务 404', async () => {
    const { service, engine } = withJobs();
    expect(await call(service, { method: 'POST', path: '/internal/sys.a/pause' })).toEqual({ status: 200, body: { ok: true } });
    expect(engine.snapshot().find((j) => j.id === 'sys.a')?.paused).toBe(true);
    await call(service, { method: 'POST', path: '/internal/sys.a/resume' });
    expect(engine.snapshot().find((j) => j.id === 'sys.a')?.paused).toBe(false);
    expect(await call(service, { path: '/internal/sys.a/history' })).toMatchObject({ status: 200, body: { history: [] } });
    const critical = await call(service, { method: 'POST', path: '/internal/sys.crit/pause' });
    expect(critical.status).toBe(400);
    expect(errorOf(critical).code).toBe('critical');
    expect((await call(service, { method: 'POST', path: '/internal/ghost/pause' })).status).toBe(404);
  });
});
