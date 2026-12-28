import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { noticeId } from '../session/coordinator/notice.js';
import { compactDetail, waitForPreviousServer } from './orchestrator.js';
import type { DrainBeginOptions, DrainReport } from '../session/coordinator/drain.js';
import { packAgentRoutes, registerPackRebuild } from '../pack/api.js';
import type { PackManager } from '../pack/manager.js';
import {
  RESTART_FILE_NAME,
  RESTART_TTL_MS,
  RebuildOrchestrator,
  isPathInside,
  mapBuildFailureStage,
  type RebuildDrain,
  type RebuildManager,
  type RestartRecord,
} from './index.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeFakeDrain(opts: { active?: boolean; beginResult?: Partial<DrainReport> } = {}) {
  let active = opts.active ?? false;
  let resolveBegin!: (report: DrainReport) => void;
  let pendingBegin: Promise<DrainReport> | null = null;
  const beginCalls: Array<{ reason: string; opts?: DrainBeginOptions }> = [];
  let cancelCalls = 0;

  const drain: RebuildDrain & {
    beginCalls: typeof beginCalls;
    get cancelCalls(): number;
    finishBegin(override?: Partial<DrainReport>): void;
  } = {
    get active() {
      return active;
    },
    beginCalls,
    get cancelCalls() {
      return cancelCalls;
    },
    begin(reason, o) {
      active = true;
      beginCalls.push({ reason, opts: o });
      pendingBegin = new Promise<DrainReport>((resolve) => {
        resolveBegin = resolve;
      });
      return pendingBegin;
    },
    cancel() {
      active = false;
      cancelCalls++;
    },
    finishBegin(override = {}) {
      resolveBegin({
        reason: 'rebuild',
        sessions: {},
        delegates: null,
        timedOut: false,
        durationMs: 10,
        ...opts.beginResult,
        ...override,
      });
    },
  };
  return drain;
}

function makeFakeManager(opts: {
  cwds?: Record<string, string>;
  pendingResumes?: string[];
} = {}) {
  const notices: Array<{ sessionId: string; text: string; fallbackCwd?: string }> = [];
  const pending = new Set(opts.pendingResumes ?? []);
  const manager: RebuildManager & { notices: typeof notices } = {
    notices,
    knownCwd: (id) => opts.cwds?.[id],
    coordinator: { recovery: { hasPendingResume: id => pending.has(id) }, async run(cmd, by) {
      if (cmd.type !== 'send') throw new Error('预期重启通知');
      expect(by).toEqual({ by: 'system', reason: 'restart' });
      notices.push({ sessionId: cmd.sessionId, text: cmd.message.text, fallbackCwd: cmd.fallbackCwd });
      return { status: 'done', accepted: { messageId: cmd.message.messageId, duplicate: false } };
    } },
  };
  return manager;
}

const tmpDirs: string[] = [];
function makeTmpDir(prefix = 'rebuild-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch { /* ignore */ }
  }
});

describe('isPathInside & mapBuildFailureStage', () => {
  it('supports case-insensitive comparison and rejects sibling/parent paths', () => {
    const root = makeTmpDir('repo-root-');
    const sub = path.join(root, 'server', 'src');
    fs.mkdirSync(sub, { recursive: true });
    const sibling = `${root}-other`;

    expect(isPathInside(root, root, true)).toBe(true);
    expect(isPathInside(sub, root, true)).toBe(true);
    expect(isPathInside(sub.toUpperCase(), root.toLowerCase(), true)).toBe(true);
    expect(isPathInside(sibling, root, true)).toBe(false);
    expect(isPathInside(path.dirname(root), root, true)).toBe(false);
  });

  it('maps step and error fallback accurately', () => {
    expect(mapBuildFailureStage('正在拉取更新', 'anything')).toBe('pull-failed');
    expect(mapBuildFailureStage('正在安装依赖', 'anything')).toBe('install-failed');
    expect(mapBuildFailureStage('正在编译', 'anything')).toBe('build-failed');
    expect(mapBuildFailureStage(null, 'git pull --ff-only 失败')).toBe('pull-failed');
    expect(mapBuildFailureStage(null, 'npm install 退出码 1')).toBe('install-failed');
    expect(mapBuildFailureStage(null, 'tsc error TS2322')).toBe('build-failed');
  });
});

describe('RebuildOrchestrator.handle', () => {
  it('returns not-source-repo when sourceRepo is null', async () => {
    const stateDir = makeTmpDir('state-');
    const orch = new RebuildOrchestrator({
      sourceRepo: null,
      stateDir,
      drain: makeFakeDrain(),
      manager: makeFakeManager(),
      pollIntervalMs: 0,
    });
    const res = await orch.handle({ sessionId: 's1', cwd: stateDir });
    expect(res.ok).toBe(false);
    expect(res.stage).toBe('not-source-repo');
    expect(res.message).toContain('不是从源码目录运行');
    expect(res.message).not.toMatch(/cosyee/i);
  });

  it('returns not-source-repo when cwd is outside sourceRepo and includes guidance', async () => {
    const repo = makeTmpDir('repo-');
    const other = makeTmpDir('other-');
    const stateDir = makeTmpDir('state-');
    const orch = new RebuildOrchestrator({
      sourceRepo: repo,
      stateDir,
      drain: makeFakeDrain(),
      manager: makeFakeManager(),
      pollIntervalMs: 0,
    });
    const res = await orch.handle({ sessionId: 's1', cwd: other });
    expect(res.ok).toBe(false);
    expect(res.stage).toBe('not-source-repo');
    expect(res.message).toContain(repo);
    expect(res.message).toContain('推送到远端');
    expect(res.message).toContain('拉取');
    expect(res.message).not.toMatch(/cosyee/i);
  });

  it('returns busy when drain is already active or rebuild is in flight', async () => {
    const repo = makeTmpDir('repo-');
    const stateDir = makeTmpDir('state-');
    const orch = new RebuildOrchestrator({
      sourceRepo: repo,
      stateDir,
      drain: makeFakeDrain({ active: true }),
      manager: makeFakeManager(),
      pollIntervalMs: 0,
    });
    const res = await orch.handle({ sessionId: 's1', cwd: repo });
    expect(res.ok).toBe(false);
    expect(res.stage).toBe('busy');
    expect(res.message).not.toMatch(/cosyee/i);
  });

  it('returns unavailable when client status endpoint is unreachable', async () => {
    const repo = makeTmpDir('repo-');
    const stateDir = makeTmpDir('state-');
    const fakeFetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1:7879'));
    const orch = new RebuildOrchestrator({
      sourceRepo: repo,
      stateDir,
      client: { fetch: fakeFetch },
      drain: makeFakeDrain(),
      manager: makeFakeManager(),
      pollIntervalMs: 0,
    });
    const res = await orch.handle({ sessionId: 's1', cwd: repo });
    expect(res.ok).toBe(false);
    expect(res.stage).toBe('unavailable');
    expect(res.message).toContain('本机客户端未运行或管理端口不可用');
    expect(res.message).not.toMatch(/cosyee/i);
  });

  it('returns busy with client error when POST build-staged responds 409', async () => {
    const repo = makeTmpDir('repo-');
    const stateDir = makeTmpDir('state-');
    const fakeFetch = vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith('/manage/v1/status')) return jsonResponse({ running: true, busy: false, job: null });
      if (url.endsWith('/manage/v1/build-staged')) {
        return jsonResponse({ error: '正在执行另一个安装任务', kind: 'busy' }, 409);
      }
      throw new Error(`unexpected url: ${url}`);
    });
    const orch = new RebuildOrchestrator({
      sourceRepo: repo,
      stateDir,
      client: { fetch: fakeFetch },
      drain: makeFakeDrain(),
      manager: makeFakeManager(),
      pollIntervalMs: 0,
    });
    const res = await orch.handle({ sessionId: 's1', cwd: repo });
    expect(res.ok).toBe(false);
    expect(res.stage).toBe('busy');
    expect(res.message).toContain('正在执行另一个安装任务');
  });

  it.each([
    { step: '正在拉取更新', error: 'git pull 失败', expected: 'pull-failed' },
    { step: '正在安装依赖', error: 'npm ci 失败', expected: 'install-failed' },
    { step: '正在编译', error: 'esbuild 编译失败', expected: 'build-failed' },
  ] as const)('maps failed build-staged ($step) to $expected with last 40 log lines', async ({ step, error, expected }) => {
    const repo = makeTmpDir('repo-');
    const stateDir = makeTmpDir('state-');
    const manyLines = Array.from({ length: 55 }, (_, i) => `log-line-${i + 1}`);
    let logCalls = 0;
    const fakeFetch = vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith('/manage/v1/status')) {
        return jsonResponse({
          running: true,
          busy: false,
          job: { kind: 'build-staged', state: 'done', error: null, startedAt: 1000 },
        });
      }
      if (url.endsWith('/manage/v1/build-staged')) {
        return jsonResponse({ started: true });
      }
      if (url.includes('/manage/v1/log')) {
        logCalls++;
        // 第 1 次返回旧任务（startedAt: 1000），验证不会误读
        if (logCalls === 1) {
          return jsonResponse({
            lines: manyLines.slice(0, 20),
            next: 20,
            job: { kind: 'build-staged', state: 'done', error: null, startedAt: 1000 },
          });
        }
        return jsonResponse({
          lines: manyLines.slice(20),
          next: 55,
          job: { kind: 'build-staged', state: 'failed', step, error, startedAt: 20000 },
        });
      }
      throw new Error(`unexpected url: ${url}`);
    });

    const orch = new RebuildOrchestrator({
      sourceRepo: repo,
      stateDir,
      client: { fetch: fakeFetch },
      drain: makeFakeDrain(),
      manager: makeFakeManager(),
      now: () => 20000,
      pollIntervalMs: 0,
    });
    const res = await orch.handle({ sessionId: 's1', cwd: repo });
    expect(res.ok).toBe(false);
    expect(res.stage).toBe(expected);
    expect(res.message).toContain(error);
    expect(res.message).toContain('log-line-55');
    expect(res.message).toContain('log-line-16');
    expect(res.message).not.toContain('log-line-15\n');
    expect(logCalls).toBe(2);
  });

  it('success path: writes restart.json, responds draining before drain.begin, then POSTs restart-staged with JSON and no Origin', async () => {
    const repo = makeTmpDir('repo-');
    const stateDir = makeTmpDir('state-');
    const scheduled: Array<() => void> = [];
    const requests: Array<{ url: string; method?: string; headers: Record<string, string>; body?: unknown }> = [];

    const fakeFetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = String(input);
      const headers: Record<string, string> = {};
      if (init?.headers && typeof init.headers === 'object' && !Array.isArray(init.headers)) {
        for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
          headers[k.toLowerCase()] = v;
        }
      }
      requests.push({ url, method: init?.method, headers, body: init?.body });
      if (url.endsWith('/manage/v1/status')) return jsonResponse({ running: true, busy: false, job: null });
      if (url.endsWith('/manage/v1/build-staged')) return jsonResponse({ started: true });
      if (url.includes('/manage/v1/log')) {
        return jsonResponse({
          lines: ['build ok'],
          next: 1,
          job: { kind: 'build-staged', state: 'done', error: null, startedAt: 50000 },
        });
      }
      if (url.endsWith('/manage/v1/restart-staged')) return jsonResponse({ started: true });
      throw new Error(`unexpected url: ${url}`);
    });

    const drain = makeFakeDrain();
    const manager = makeFakeManager();
    const orch = new RebuildOrchestrator({
      sourceRepo: repo,
      stateDir,
      client: { fetch: fakeFetch },
      drain,
      manager,
      buildId: 'build-v1',
      now: () => 50000,
      pollIntervalMs: 0,
      schedule: (fn) => scheduled.push(fn),
    });

    const res = await orch.handle({ sessionId: 'sess-1', cwd: repo });
    expect(res).toEqual({
      ok: true,
      stage: 'draining',
      message: '编译成功，开始排空并切换到新版本。',
    });

    // 返回 draining 响应时，尚未开始排空
    expect(drain.beginCalls).toHaveLength(0);
    expect(scheduled).toHaveLength(1);

    // restart.json 已落盘
    const saved = JSON.parse(fs.readFileSync(path.join(stateDir, RESTART_FILE_NAME), 'utf8')) as RestartRecord;
    expect(saved.initiator).toBe('sess-1');
    expect(saved.cwd).toBe(repo);
    expect(saved.fromBuild).toBe('build-v1');
    expect(saved.startedAt).toBe(50000);
    expect(typeof saved.id).toBe('string');

    // 响应写出后执行异步排空
    scheduled[0]!();
    expect(drain.beginCalls).toHaveLength(1);
    expect(drain.beginCalls[0]).toEqual({ reason: 'rebuild', opts: { initiator: 'sess-1' } });
    expect(requests.some((r) => r.url.endsWith('/manage/v1/restart-staged'))).toBe(false);

    // 排空完成后才发起 POST restart-staged
    drain.finishBegin();
    await new Promise((r) => setImmediate(r));

    const buildReq = requests.find((r) => r.url.endsWith('/manage/v1/build-staged'))!;
    const restartReq = requests.find((r) => r.url.endsWith('/manage/v1/restart-staged'))!;
    expect(buildReq).toBeDefined();
    expect(restartReq).toBeDefined();
    for (const req of [buildReq, restartReq]) {
      expect(req.method).toBe('POST');
      expect(req.headers['content-type']).toBe('application/json');
      expect(req.headers['origin']).toBeUndefined();
      expect(req.body).toBe('{}');
    }
    expect(drain.cancelCalls).toBe(0);
    expect(manager.notices).toHaveLength(0);
  });

  it('cancels drain, deletes restart.json, and notifies initiator when POST restart-staged fails', async () => {
    const repo = makeTmpDir('repo-');
    const stateDir = makeTmpDir('state-');
    const scheduled: Array<() => void> = [];
    const fakeFetch = vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith('/manage/v1/status')) return jsonResponse({ running: true, busy: false, job: null });
      if (url.endsWith('/manage/v1/build-staged')) return jsonResponse({ started: true });
      if (url.includes('/manage/v1/log')) {
        return jsonResponse({
          lines: [],
          next: 0,
          job: { kind: 'build-staged', state: 'done', error: null, startedAt: 60000 },
        });
      }
      if (url.endsWith('/manage/v1/restart-staged')) {
        return jsonResponse({ error: '没有已编译的新版本可供切换', kind: 'conflict' }, 409);
      }
      throw new Error(`unexpected url: ${url}`);
    });

    const drain = makeFakeDrain();
    const manager = makeFakeManager();
    const orch = new RebuildOrchestrator({
      sourceRepo: repo,
      stateDir,
      client: { fetch: fakeFetch },
      drain,
      manager,
      buildId: 'build-v1',
      now: () => 60000,
      pollIntervalMs: 0,
      schedule: (fn) => scheduled.push(fn),
    });

    const res = await orch.handle({ sessionId: 'sess-fail', cwd: repo });
    expect(res.ok).toBe(true);
    expect(res.stage).toBe('draining');

    scheduled[0]!();
    drain.finishBegin();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    expect(drain.cancelCalls).toBe(1);
    expect(fs.existsSync(path.join(stateDir, RESTART_FILE_NAME))).toBe(false);
    expect(manager.notices).toHaveLength(1);
    expect(manager.notices[0]!.sessionId).toBe('sess-fail');
    expect(manager.notices[0]!.text).toContain('没有已编译的新版本可供切换');
    expect(manager.notices[0]!.text).not.toMatch(/cosyee/i);
  });
});

describe('RebuildOrchestrator startup recovery', () => {
  function writeRecord(stateDir: string, rec: RestartRecord): void {
    fs.writeFileSync(path.join(stateDir, RESTART_FILE_NAME), JSON.stringify(rec), 'utf8');
  }

  describe('waiting for a previous server during a staged switch', () => {
    const port = 7878;
    const url = 'http://127.0.0.1:7878';
    const pid = process.pid + 1;

    afterEach(() => {
      vi.restoreAllMocks();
      vi.useRealTimers();
    });

    function fixture() {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      const probe = vi.spyOn(process, 'kill').mockReturnValue(true);
      const stateDir = makeTmpDir('cosyee-restart-');
      const record = { id: 'r', startedAt: Date.now(), fromBuild: 'old' };
      const agentApi = path.join(stateDir, 'agent-api.json');
      fs.writeFileSync(agentApi, JSON.stringify({ url, pid }));
      return { stateDir, agentApi, probe, record };
    }

    it('waits through shutdown, never signals the old process and leaves the record for prepareStartup', async () => {
      const { stateDir, probe, record } = fixture();
      writeRecord(stateDir, record);
      const ready = vi.fn();
      const waiting = waitForPreviousServer(stateDir, port, 10_000).then(ready);
      await vi.advanceTimersByTimeAsync(7_900);
      expect(ready).not.toHaveBeenCalled();
      probe.mockImplementation(() => { throw new Error('ESRCH'); });
      await vi.advanceTimersByTimeAsync(100);
      await waiting;
      expect(ready).toHaveBeenCalledOnce();
      expect(probe).toHaveBeenCalled();
      expect(probe.mock.calls.every(([target, signal]) => target === pid && signal === 0)).toBe(true);
      expect(JSON.parse(fs.readFileSync(path.join(stateDir, RESTART_FILE_NAME), 'utf8'))).toEqual(record);
      await waitForPreviousServer(stateDir, port, 10_000); // 已退出的旧进程不延迟启动
      expect(vi.getTimerCount()).toBe(0);
    });

    it('skips ordinary startup, stale or malformed records, other ports and the current process', async () => {
      const { stateDir, agentApi, probe, record } = fixture();
      const start = () => waitForPreviousServer(stateDir, port, 10_000);
      await start();
      fs.writeFileSync(path.join(stateDir, RESTART_FILE_NAME), '{');
      await start();
      writeRecord(stateDir, { ...record, startedAt: Date.now() - RESTART_TTL_MS - 1 });
      await start();
      writeRecord(stateDir, record);
      await waitForPreviousServer(stateDir, port + 1, 10_000);
      for (const value of ['{', JSON.stringify({ url }), JSON.stringify({ url, pid: 0 }), JSON.stringify({ url, pid: process.pid })]) {
        fs.writeFileSync(agentApi, value);
        await start();
      }
      expect(probe).not.toHaveBeenCalled();
    });

    it('keeps normal startup diagnostics reachable if the recorded pid has been reused', async () => {
      const { stateDir, record } = fixture();
      writeRecord(stateDir, record);
      const waiting = waitForPreviousServer(stateDir, port, 10_000);
      await vi.advanceTimersByTimeAsync(10_000);
      await waiting;
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it('reports success when buildId changed, attaches to resumeExtras, and deletes restart.json', async () => {
    const stateDir = makeTmpDir('state-');
    writeRecord(stateDir, {
      id: 'r1',
      initiator: 'sess-1',
      cwd: stateDir,
      startedAt: 100_000,
      fromBuild: 'build-v1',
    });
    const manager = makeFakeManager({ pendingResumes: ['sess-1'] });
    const orch = new RebuildOrchestrator({
      sourceRepo: stateDir,
      stateDir,
      manager,
      buildId: 'build-v2',
      now: () => 105_000,
    });

    await orch.prepareStartup();
    expect(fs.existsSync(path.join(stateDir, RESTART_FILE_NAME))).toBe(false);

    // 非发起会话无文案
    expect(orch.resumeExtras('other')).toEqual([]);
    // 发起会话拿到成功文案（一次性）
    expect(orch.resumeExtras('sess-1')).toEqual(['编译重启成功，已运行新版本。']);
    expect(orch.resumeExtras('sess-1')).toEqual([]);

    // 已通过 resumeExtras 消费，不重复补发
    await orch.deliverStartupNoticeIfNotResuming();
    expect(manager.notices).toHaveLength(0);
  });

  it('sends internal notice when initiator has no inflight resume', async () => {
    const stateDir = makeTmpDir('state-');
    writeRecord(stateDir, {
      id: 'r2',
      initiator: 'sess-idle',
      cwd: stateDir,
      startedAt: 100_000,
      fromBuild: 'build-v1',
    });
    const manager = makeFakeManager({ pendingResumes: [] });
    const orch = new RebuildOrchestrator({
      sourceRepo: stateDir,
      stateDir,
      manager,
      buildId: 'build-v2',
      now: () => 105_000,
    });

    const run = vi.spyOn(manager.coordinator, 'run');
    await orch.prepareStartup();
    await orch.deliverStartupNoticeIfNotResuming();
    expect(run.mock.calls[0]?.[0]).toMatchObject({ message: { messageId: noticeId('restart:r2') } });
    expect(manager.notices).toHaveLength(1);
    expect(manager.notices[0]).toEqual({
      sessionId: 'sess-idle',
      text: '编译重启成功，已运行新版本。',
      fallbackCwd: stateDir,
    });
  });

  it('reports rollback with job.error from status when buildId is unchanged', async () => {
    const stateDir = makeTmpDir('state-');
    writeRecord(stateDir, {
      id: 'r3',
      initiator: 'sess-rb',
      cwd: stateDir,
      startedAt: 100_000,
      fromBuild: 'build-v1',
    });
    const fakeFetch = vi.fn<typeof globalThis.fetch>(async (input) => {
      if (String(input).endsWith('/manage/v1/status')) {
        return jsonResponse({
          running: true,
          job: { kind: 'restart-staged', state: 'failed', error: '新版本启动失败，已回退到上一版：SyntaxError: bad token' },
        });
      }
      throw new Error('unexpected');
    });

    const orch = new RebuildOrchestrator({
      sourceRepo: stateDir,
      stateDir,
      client: { fetch: fakeFetch },
      manager: makeFakeManager({ pendingResumes: ['sess-rb'] }),
      buildId: 'build-v1',
      now: () => 105_000,
    });

    await orch.prepareStartup();
    expect(fs.existsSync(path.join(stateDir, RESTART_FILE_NAME))).toBe(false);
    const extras = orch.resumeExtras('sess-rb');
    expect(extras).toHaveLength(1);
    expect(extras[0]).toContain('新版本启动失败，已回退到上一版');
    expect(extras[0]).toContain('SyntaxError: bad token');
    expect(extras[0]).not.toMatch(/cosyee/i);
  });

  it('extracts rollback reason from client log when restart-staged job is still running', async () => {
    const stateDir = makeTmpDir('state-');
    writeRecord(stateDir, {
      id: 'r4',
      initiator: 'sess-rb2',
      cwd: stateDir,
      startedAt: 100_000,
      fromBuild: 'build-v1',
    });
    const fakeFetch = vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith('/manage/v1/status')) {
        return jsonResponse({
          running: true,
          job: { kind: 'restart-staged', state: 'running', error: null },
        });
      }
      if (url.includes('/manage/v1/log')) {
        return jsonResponse({
          lines: ['正在切换并启动服务', '新版本启动失败：端口监听前进程退出（exit 1）', '正在回退到上一版…'],
          next: 3,
          job: { kind: 'restart-staged', state: 'running', error: null },
        });
      }
      throw new Error(`unexpected: ${url}`);
    });

    const orch = new RebuildOrchestrator({
      sourceRepo: stateDir,
      stateDir,
      client: { fetch: fakeFetch },
      manager: makeFakeManager({ pendingResumes: ['sess-rb2'] }),
      buildId: 'build-v1',
      now: () => 105_000,
    });

    await orch.prepareStartup();
    const extras = orch.resumeExtras('sess-rb2');
    expect(extras).toHaveLength(1);
    expect(extras[0]).toContain('新版本启动失败，已回退到上一版');
    expect(extras[0]).toContain('端口监听前进程退出（exit 1）');
  });

  it('falls back to generic rollback message when client is unreachable', async () => {
    const stateDir = makeTmpDir('state-');
    writeRecord(stateDir, {
      id: 'r5',
      initiator: 'sess-rb3',
      cwd: stateDir,
      startedAt: 100_000,
      fromBuild: 'build-v1',
    });
    const fakeFetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(new Error('ECONNREFUSED'));
    const orch = new RebuildOrchestrator({
      sourceRepo: stateDir,
      stateDir,
      client: { fetch: fakeFetch },
      manager: makeFakeManager({ pendingResumes: ['sess-rb3'] }),
      buildId: 'build-v1',
      now: () => 105_000,
    });

    await orch.prepareStartup();
    expect(orch.resumeExtras('sess-rb3')).toEqual(['新版本启动失败，已回退到上一版（原因见客户端日志）。']);
  });

  it('ignores and deletes expired restart.json (> 30 minutes)', async () => {
    const stateDir = makeTmpDir('state-');
    writeRecord(stateDir, {
      id: 'r-old',
      initiator: 'sess-old',
      cwd: stateDir,
      startedAt: 100_000,
      fromBuild: 'build-v1',
    });
    const manager = makeFakeManager();
    const orch = new RebuildOrchestrator({
      sourceRepo: stateDir,
      stateDir,
      manager,
      buildId: 'build-v2',
      now: () => 100_000 + RESTART_TTL_MS + 1,
    });

    await orch.prepareStartup();
    expect(fs.existsSync(path.join(stateDir, RESTART_FILE_NAME))).toBe(false);
    expect(orch.resumeExtras('sess-old')).toEqual([]);
    await orch.deliverStartupNoticeIfNotResuming();
    expect(manager.notices).toHaveLength(0);
  });
});

describe('packAgentRoutes POST rebuild', () => {
  function fakePackManager(id: 'toolkit' | 'offices'): PackManager {
    return { def: { id, name: id, skills: [], deps: [] } } as unknown as PackManager;
  }

  it('returns flat response compatible with pack/cli.ts parser and only enables toolkit pack', async () => {
    const toolkit = fakePackManager('toolkit');
    const offices = fakePackManager('offices');
    const handler = vi.fn(async (input: { sessionId?: string; cwd?: string }) => ({
      ok: true,
      stage: 'draining' as const,
      message: `ok:${input.sessionId}:${input.cwd}`,
    }));
    registerPackRebuild(toolkit, handler);

    const routes = packAgentRoutes(new Map([['toolkit', toolkit], ['offices', offices]]));

    // offices 不支持 rebuild → 404
    const officesRes = await routes({
      method: 'POST',
      pathname: '/api/offices/agent/rebuild',
      query: new URLSearchParams(),
      body: async () => ({ sessionId: 's1', cwd: '/tmp' }),
    });
    expect(officesRes?.status).toBe(404);

    // toolkit 返回扁平结构（无 data 信封）
    const toolkitRes = await routes({
      method: 'POST',
      pathname: '/api/toolkit/agent/rebuild',
      query: new URLSearchParams(),
      body: async () => ({ sessionId: 's1', cwd: '/repo' }),
    });
    expect(toolkitRes?.status).toBe(200);
    expect(toolkitRes?.body).toEqual({
      ok: true,
      stage: 'draining',
      message: 'ok:s1:/repo',
    });
    expect('data' in (toolkitRes!.body as Record<string, unknown>)).toBe(false);

    // 按 server/src/pack/cli.ts:443-452 的解析契约校验
    const data = toolkitRes!.body as Record<string, unknown>;
    const recognizedByCli =
      data &&
      typeof data === 'object' &&
      typeof data.ok === 'boolean' &&
      typeof data.message === 'string';
    expect(recognizedByCli).toBe(true);
    expect(data.ok && data.stage === 'draining').toBe(true);
  });
});

describe('compactDetail', () => {
  it('去掉定位符行、截断压缩代码长行、只留末尾', () => {
    const long = 'x'.repeat(5000);
    const raw = `服务端退出了（exit code: 1）：\nfile:///a/server.mjs:1066\n${long}\n${' '.repeat(3000)}^\n\nError: 启动即崩溃\n    at file:///a/server.mjs:1066:8388`;
    const out = compactDetail(raw);
    expect(out).toContain('Error: 启动即崩溃');
    expect(out).toContain('…（截断）');
    expect(out).not.toMatch(/ {100}/);
    expect(out.length).toBeLessThan(800);
    const many = Array.from({ length: 60 }, (_, i) => `line${i}`).join('\n');
    const t = compactDetail(many).split('\n');
    expect(t[0]).toBe('…');
    expect(t.at(-1)).toBe('line59');
  });
});
