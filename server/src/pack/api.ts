// 管理包的 agent 接口：/api/<包>/agent/*，由 cosyee-<包> CLI 调用。
//   GET  doctor                 现状摘要
//   POST install {target}       发起安装 / 更新（子 skill、工具、依赖）
//   GET  job?id=&wait=<ms>      任务状态，wait 最多 30000
//   POST prepare {cmd}          运行命令前按需补装
//   GET  env                    运行命令用的环境变量
//   POST rebuild {sessionId,cwd} 仅 toolkit：触发本机客户端编译并排空重启（返回扁平结构）
import { errText } from '../components/common.js';
import type { RebuildInput, RebuildResult } from '../rebuild/index.js';
import { HttpError } from '../workspaces.js';
import { PACK_TARGET_RE, type PackManager } from './manager.js';

export type PackRebuildHandler = (input: RebuildInput) => Promise<RebuildResult>;

export interface PackAgentRequest {
  method: string;
  pathname: string;
  query: URLSearchParams;
  /** 读 JSON 请求体（只在需要时调用） */
  body: () => Promise<Record<string, unknown>>;
}

export interface PackAgentResponse {
  status: number;
  body:
    | { ok: true; data: unknown }
    | { ok: false; error: { code: string; message: string; hint?: string } }
    | RebuildResult;
}

const ROUTE_RE = /^\/api\/([a-z][a-z0-9-]*)\/agent\/(.*)$/;
const CMD_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,80}$/;
const JOB_ID_RE = /^[A-Za-z0-9-]{1,80}$/;
const MAX_WAIT_MS = 30_000;

const rebuildHandlers = new WeakMap<PackManager, PackRebuildHandler>();

/** 为指定的 PackManager（目前仅 toolkit）挂载 rebuild 编排处理器 */
export function registerPackRebuild(manager: PackManager, handler: PackRebuildHandler): void {
  rebuildHandlers.set(manager, handler);
}

const ok = (data: unknown): PackAgentResponse => ({ status: 200, body: { ok: true, data } });

const failure = (status: number, code: string, message: string, hint?: string): PackAgentResponse => ({
  status,
  body: { ok: false, error: { code, message, ...(hint ? { hint } : {}) } },
});

async function dispatch(
  m: PackManager,
  action: string,
  req: PackAgentRequest,
  rebuildOverride?: PackRebuildHandler,
): Promise<PackAgentResponse> {
  const route = `${req.method} ${action}`;
  const doctorHint = `用 cosyee-${m.def.id} doctor 查看可用目标`;
  if (route === 'GET doctor') return ok(m.doctor());
  if (route === 'GET env') return ok(m.runEnv());
  if (route === 'GET job') {
    const id = req.query.get('id') ?? '';
    if (!JOB_ID_RE.test(id)) return failure(400, 'BAD_REQUEST', '缺少或不合法的任务 id');
    const waitMs = Math.max(0, Math.min(MAX_WAIT_MS, Math.floor(Number(req.query.get('wait')) || 0)));
    const job = await m.wait(id, waitMs);
    if (!job) return failure(404, 'NOT_FOUND', '任务不存在', '服务重启后旧任务会丢失，重新发起安装即可');
    return ok({ job, detail: m.jobDetail(id) });
  }
  if (route === 'POST install') {
    const { target } = await req.body();
    if (typeof target !== 'string' || !PACK_TARGET_RE.test(target)) return failure(400, 'BAD_REQUEST', '缺少或不合法的安装目标', doctorHint);
    try {
      return ok({ job: m.install(target) });
    } catch (e) {
      if (e instanceof HttpError && e.status === 404) return failure(404, 'UNKNOWN_TARGET', e.message, doctorHint);
      throw e;
    }
  }
  if (route === 'POST prepare') {
    const { cmd } = await req.body();
    if (typeof cmd !== 'string' || !CMD_RE.test(cmd)) return failure(400, 'BAD_REQUEST', '缺少或不合法的命令名');
    return ok({ job: m.prepare(cmd) });
  }
  if (route === 'POST rebuild' && m.def.id === 'toolkit') {
    const handler = rebuildOverride ?? rebuildHandlers.get(m);
    if (!handler) {
      return {
        status: 503,
        body: { ok: false, stage: 'unavailable', message: '编译重启服务未启用。' },
      };
    }
    const raw = await req.body();
    const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId : undefined;
    const cwd = typeof raw.cwd === 'string' ? raw.cwd : undefined;
    const result = await handler({ sessionId, cwd });
    return { status: 200, body: result };
  }
  return failure(404, 'NOT_FOUND', '未找到');
}

/** 返回处理函数；路径不是 /api/<包>/agent/* 时返回 null */
export function packAgentRoutes(
  managers: Map<string, PackManager>,
  opts?: { rebuild?: PackRebuildHandler },
): (req: PackAgentRequest) => Promise<PackAgentResponse | null> {
  return async (req) => {
    const match = ROUTE_RE.exec(req.pathname);
    if (!match) return null;
    const m = managers.get(match[1]!);
    if (!m) return failure(503, 'INTERNAL', '这个管理包没有启用');
    try {
      return await dispatch(m, match[2]!, req, opts?.rebuild);
    } catch (e) {
      if (e instanceof HttpError) return failure(e.status, e.status === 403 ? 'TOOL_DISABLED' : 'BAD_REQUEST', e.message);
      return failure(500, 'INTERNAL', errText(e));
    }
  };
}
