import { isSafeId } from '../engine/shared/pathIds.js';
import { HttpError } from '../workspaces.js';
import { nextCronTimes } from './cron.js';
import { ScheduleError, object, requiredText } from './spec.js';
import type { ScheduleService } from './tasks.js';

export const UI_SCHEDULE_PREFIX = '/api/schedule';
export const TOOLKIT_SCHEDULE_PREFIX = '/api/toolkit/agent/schedule';

interface Request {
  service?: ScheduleService;
  method: string;
  path: string;
  query: URLSearchParams;
  body: () => Promise<unknown>;
  toolkit?: boolean;
  sessionId?: string;
}

function idOf(value: string): string {
  const decoded = decodeURIComponent(value);
  if (!isSafeId(decoded)) throw new ScheduleError(400, 'bad_id', 'ID 格式不合法');
  return decoded;
}

const missing = () => new ScheduleError(404, 'not_found', '定时任务接口或记录不存在');

export async function scheduleRoutes(request: Request): Promise<{ status: number; body: unknown }> {
  try {
    const body = await dispatch(request);
    return { status: 200, body };
  } catch (error) {
    if (error instanceof ScheduleError) return { status: error.status, body: { error: { code: error.code, message: error.message } } };
    if (error instanceof URIError) return { status: 400, body: { error: { code: 'bad_id', message: 'ID 编码不合法' } } };
    if (error instanceof HttpError) return { status: error.status, body: { error: { code: 'bad_request', message: error.message } } };
    throw error;
  }
}

async function dispatch(req: Request): Promise<unknown> {
  const { service, method, path, query } = req;
  if (!service) throw missing();
  const read = async () => object(await req.body(), '请求体');

  if (path === '/tasks') {
    if (method === 'GET') return { tasks: service.list() };
    if (method === 'POST') {
      const body = await read();
      const origin = req.toolkit ? req.sessionId ?? body.originSessionId : undefined;
      if (origin !== undefined && !isSafeId(origin)) throw new ScheduleError(400, 'bad_id', '来源会话 ID 格式不合法');
      return { task: service.create(body.spec, origin) };
    }
    throw missing();
  }

  const taskPath = /^\/tasks\/([^/]+)(?:\/(pause|resume|run|runs))?$/.exec(path);
  if (taskPath) {
    const id = idOf(taskPath[1]!);
    const action = taskPath[2];
    if (!action) {
      if (method === 'GET') return { task: service.get(id) };
      if (method === 'PUT') return { task: service.update(id, (await read()).spec) };
      if (method === 'DELETE') {
        service.remove(id);
        return { ok: true };
      }
    } else if (method === 'POST') {
      if (action === 'pause' || action === 'resume') return { task: service.toggle(id, action === 'resume') };
      if (action === 'run') return { task: service.runNow(id) };
    } else if (method === 'GET' && action === 'runs') {
      const limit = Number(query.get('limit') ?? 50);
      if (!Number.isSafeInteger(limit) || limit < 1) throw new ScheduleError(400, 'bad_limit', 'limit 必须是正整数');
      return { runs: service.runs(id, Math.min(limit, 50)) };
    }
    throw missing();
  }

  const runPath = /^\/runs\/([^/]+)(\/report)?$/.exec(path);
  if (runPath) {
    const runId = idOf(runPath[1]!);
    if (method === 'GET' && !runPath[2]) return { run: service.run(runId) };
    if (method === 'POST' && runPath[2]) {
      const { status, summary } = await read();
      if (status !== 'ok' && status !== 'fail' && status !== 'attention') {
        throw new ScheduleError(400, 'bad_status', '汇报状态必须为 ok、fail 或 attention');
      }
      if (summary !== undefined && typeof summary !== 'string') {
        throw new ScheduleError(400, 'bad_summary', '汇报摘要必须是字符串');
      }
      service.report(runId, { status, summary: summary?.slice(0, 500) });
      return { ok: true };
    }
    throw missing();
  }

  if (path === '/cron/preview' && method === 'POST') {
    const body = await read();
    const n = body.n ?? 5;
    if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1 || n > 50) {
      throw new ScheduleError(400, 'bad_limit', 'n 必须是 1 到 50 的整数');
    }
    try {
      return { times: nextCronTimes(requiredText(body.expr, 'cron 表达式'), Date.now(), n) };
    } catch {
      throw new ScheduleError(400, 'bad_cron', 'cron 表达式无法解析或没有下一次触发时间');
    }
  }

  const internal = () => service.engine.snapshot().filter((job) => job.group !== 'user');
  if (path === '/internal' && method === 'GET') return { jobs: internal() };
  const internalPath = /^\/internal\/([^/]+)\/(history|pause|resume|run)$/.exec(path);
  if (internalPath) {
    const id = decodeURIComponent(internalPath[1]!);
    const job = internal().find((item) => item.id === id);
    if (!job) throw missing();
    const action = internalPath[2];
    if (action === 'history' && method === 'GET') return { history: service.engine.history(id) };
    if (method === 'POST' && action !== 'history') {
      if (job.kind === 'observe') throw new ScheduleError(400, 'read_only', '观测任务只读');
      if (action === 'pause' && job.critical) throw new ScheduleError(400, 'critical', '关键任务不能暂停');
      if (action === 'pause') service.engine.pause(id);
      if (action === 'resume') service.engine.resume(id);
      if (action === 'run') void service.engine.runNow(id).catch((error) => console.error('[schedule]', error));
      return { ok: true };
    }
  }
  throw missing();
}
