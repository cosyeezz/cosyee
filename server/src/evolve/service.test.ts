import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { ServerMsg } from '@cosyee/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHandler, type HttpDeps } from '../http.js';
import { encodeCwd } from '../paths.js';
import { setSourceRepo } from '../skillAssets.js';
import { setWorkspaceSource } from './roots.js';
import { EvolveService, isWaitTool, skillTargetFromSummary } from './service.js';
import { setUserAssetsRoot, syncUserAssets } from './userAssets.js';

let tmp: string;
let repo: string;
let dataHome: string;
let now: number;
let broadcasts: ServerMsg[];
let service: EvolveService;

const write = (file: string, content: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};

const factoryFile = (dir: string, rel: string): string =>
  path.join(repo, 'server', 'src', dir, 'assets', ...rel.split('/'));

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'evolve-service-'));
  repo = path.join(tmp, 'repo');
  dataHome = path.join(tmp, 'data');
  now = 1_700_000_000_000;
  broadcasts = [];

  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  write(factoryFile('evolve', 'SKILL.md'), '# Evolve\n');
  write(factoryFile('browser', 'SKILL.md'), '# Browser\nInspect pages.\n');
  write(factoryFile('video', 'SKILL.md'), '# Video\nInspect video.\n');
  write(factoryFile('twofa', 'SKILL.md'), '# 2FA\nGet TOTP.\n');
  write(factoryFile('delegate', 'prompts/agents/research.md'), 'You investigate and report back.\n');
  write(factoryFile('delegate', 'prompts/guidance.md'), '<!-- section: main -->\nUse mcp__cosyee__delegate.\n');
  write(factoryFile('delegate', 'prompts/role.md'), 'Role.\n');
  write(factoryFile('delegate', 'prompts/system-notes.md'), 'Notes.\n');
  write(factoryFile('delegate', 'prompts/progress.md'), 'Progress.\n');
  write(factoryFile('delegate', 'tools.json'), '{}\n');
  write(
    factoryFile('delegate', 'config.json'),
    JSON.stringify({
      delegate: { warnAfterMs: 600_000, warnTokens: 500_000, maxJobMs: 7_200_000 },
      monitor: { slowCallMs: 30_000, severeCallMs: 60_000, shellSlowMs: 30_000, shellSevereMs: 60_000, repeatCount: 3 },
      issues: { threshold: 2, archiveDays: 30 },
    }),
  );

  setSourceRepo(repo);
  setUserAssetsRoot(path.join(dataHome, 'assets'));
  for (const d of ['browser', 'video', 'twofa', 'evolve', 'delegate']) syncUserAssets(d);

  service = new EvolveService({
    dataHome,
    sourceMode: () => true,
    sourceRepo: () => repo,
    broadcast: (m) => broadcasts.push(m),
    now: () => now,
  });
});

afterEach(async () => {
  await service.close();
  setUserAssetsRoot(null);
  setSourceRepo(null);
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('isWaitTool 与 skillTargetFromSummary', () => {
  it('排除主会话前台委派、交互等待、权限等待与后台 Bash', () => {
    expect(isWaitTool('mcp__cosyee__delegate', 'research something')).toBe(true);
    expect(isWaitTool('mcp__cosyee__delegate_send')).toBe(true);
    expect(isWaitTool('AskUserQuestion')).toBe(true);
    expect(isWaitTool('ExitPlanMode')).toBe(true);
    expect(isWaitTool('Monitor')).toBe(true);
    expect(isWaitTool('TaskStop')).toBe(true);
    expect(isWaitTool('PermissionRequest')).toBe(true);
    expect(isWaitTool('Bash', 'cmd [waiting_permission]')).toBe(true);
    expect(isWaitTool('Bash', 'npm run dev (run_in_background: true)')).toBe(true);
    expect(isWaitTool('run_command', 'npm run dev run_in_background')).toBe(true);
    expect(isWaitTool('PowerShell', 'npm run dev run_in_background')).toBe(true);

    expect(isWaitTool('Bash', 'grep -rn foo src/')).toBe(false);
    expect(isWaitTool('run_command', 'npm test')).toBe(false);
    expect(isWaitTool('Read', 'F:/Cosyee/README.md')).toBe(false);
    expect(isWaitTool('mcp__cosyee__report_issue')).toBe(false);
  });

  it('仅把 claude-plugin 下的内置 skill / 包装脚本归因到对应 skill，排除 evolve', () => {
    expect(skillTargetFromSummary('/home/u/.cosyee/claude-plugin/bin/cosyee-browser open https://a.com')).toBe('skill:cosyee:browser');
    expect(skillTargetFromSummary('node C:\\Users\\u\\.cosyee\\claude-plugin\\bin\\cosyee-2fa.mjs code')).toBe('skill:cosyee:2fa');
    expect(skillTargetFromSummary('python /x/claude-plugin/skills/video/scripts/extract.py')).toBe('skill:cosyee:video');
    expect(skillTargetFromSummary('/x/claude-plugin/skills/evolve/SKILL.md')).toBeNull();
    expect(skillTargetFromSummary('/x/claude-plugin/bin/cosyee-evolve list')).toBeNull();
    expect(skillTargetFromSummary('git status')).toBeNull();
  });
});

describe('EvolveService 信号升级、孤儿进程与推送', () => {
  it('delegate 的 slow / stuck / repeat_cmd / retry_loop 升级为内置 agent 问题，忽略未知 agent 和等待工具', () => {
    service.monitor.start({
      id: 'c1',
      sessionId: 's1',
      scope: 'delegate',
      jobId: 'j1',
      agent: 'research',
      backend: 'codex',
      tool: 'Bash',
      summary: 'grep -rn foo .',
      startedAt: now,
    });
    now += 35_000;
    service.monitor.tick();
    expect(service.issues.list()).toMatchObject([{ target: 'agent:research', kind: 'slow_call', severe: false }]);

    now += 35_000;
    service.monitor.tick();
    expect(service.issues.list().some((i) => i.target === 'agent:research' && i.kind === 'stuck' && i.severe)).toBe(true);
    service.monitor.end('c1', 'ok');

    // 等待工具即便超时也不升级
    service.monitor.start({
      id: 'w1',
      sessionId: 's1',
      scope: 'main',
      tool: 'AskUserQuestion',
      summary: 'confirm?',
      startedAt: now,
    });
    now += 120_000;
    service.monitor.tick();
    service.monitor.end('w1', 'ok');
    expect(service.issues.list().some((i) => i.title.includes('AskUserQuestion'))).toBe(false);

    // 未知自定义 agent 不升级
    service.monitor.start({
      id: 'u1',
      sessionId: 's1',
      scope: 'delegate',
      jobId: 'j2',
      agent: 'custom-agent',
      tool: 'Bash',
      summary: 'sleep 100',
      startedAt: now,
    });
    now += 120_000;
    service.monitor.end('u1', 'ok');
    expect(service.issues.list().some((i) => i.target === ('agent:custom-agent' as never))).toBe(false);

    // retry_loop 连续 3 次 → severe
    for (let i = 0; i < 3; i++) {
      service.monitor.start({
        id: `r${i}`,
        sessionId: 's1',
        scope: 'delegate',
        jobId: 'j3',
        agent: 'research',
        tool: 'Bash',
        summary: `cmd ${i}`,
        startedAt: now,
      });
      now += 100;
      service.monitor.end(`r${i}`, 'error', 'ENOENT: missing file');
    }
    expect(service.issues.list().find((i) => i.kind === 'retry_loop')).toMatchObject({
      target: 'agent:research',
      severe: true,
    });
  });

  it('main scope 信号仅归因到内置 skill，普通命令只留监控', () => {
    service.monitor.start({
      id: 'm1',
      sessionId: 's1',
      scope: 'main',
      tool: 'Bash',
      summary: '/home/u/.cosyee/claude-plugin/bin/cosyee-browser open https://example.com',
      startedAt: now,
    });
    now += 40_000;
    service.monitor.end('m1', 'ok');
    expect(service.issues.list()).toMatchObject([{ target: 'skill:cosyee:browser', kind: 'slow_call' }]);

    service.monitor.start({
      id: 'm2',
      sessionId: 's1',
      scope: 'main',
      tool: 'Bash',
      summary: 'npm run build',
      startedAt: now,
    });
    now += 80_000;
    service.monitor.end('m2', 'ok');
    expect(service.issues.list()).toHaveLength(1);
    expect(service.monitor.stats().slow.some((c) => c.id === 'm2')).toBe(true);
  });

  it('redelegated 归因到 delegate:guidance；reportOrphans 与 killOrphans 只杀记录过的 pid', () => {
    const prompt = 'Check all HTTP routes under server/src and report file and line numbers.';
    service.monitor.noteDelegateStart('s1', 'j1', prompt);
    service.monitor.jobEnd({ kind: 'job', jobId: 'j1', sessionId: 's1', agent: 'research', backend: 'codex', state: 'done', durationMs: 100, retries: 0 });
    service.monitor.noteDelegateStart('s1', 'j2', prompt);
    expect(service.issues.list().some((i) => i.target === 'delegate:guidance' && i.kind === 'redelegated')).toBe(true);

    service.reportOrphans(
      { jobId: 'j2', sessionId: 's1', at: now, procs: [{ pid: 4242, ppid: 1, cmd: 'sleep 999' }] },
      'research',
    );
    expect(service.issues.list().some((i) => i.target === 'agent:research' && i.kind === 'orphan' && i.severe)).toBe(true);
    expect(broadcasts.some((m) => m.t === 'evolve' && m.summary.due.includes('agent:research'))).toBe(true);

    const killedCalls: number[] = [];
    const killed = service.killOrphans([4242, 99999], (pid) => killedCalls.push(pid));
    expect(killed).toEqual([4242]);
    expect(killedCalls).toEqual([4242]);
    expect(service.monitor.orphans()).toEqual([]);
  });

  it('reportLongRun 记入规范化问题、附带最近 5 次调用与截断 prompt、同标题去重计数，关闭开关或非内置 agent 不报', () => {
    // 造 6 次已完成调用 + 1 次运行中调用，验证只取最近 5 次
    for (let i = 1; i <= 6; i++) {
      service.monitor.start({
        id: `lr-${i}`,
        sessionId: 's-lr',
        scope: 'delegate',
        jobId: 'job-lr-1',
        agent: 'research',
        backend: 'codex',
        tool: 'Read',
        summary: `file-${i}.ts`,
        startedAt: now + i * 100,
      });
      service.monitor.end(`lr-${i}`, 'ok', undefined, now + i * 100 + 50);
    }
    service.monitor.start({
      id: 'lr-7',
      sessionId: 's-lr',
      scope: 'delegate',
      jobId: 'job-lr-1',
      agent: 'research',
      backend: 'codex',
      tool: 'Bash',
      summary: 'npm test',
      startedAt: now + 700,
    });

    const longPrompt = 'A'.repeat(260);
    service.reportLongRun(
      {
        kind: 'long_context',
        sessionId: 's-lr',
        jobId: 'job-lr-1',
        backend: 'codex',
        contextTokens: 320_000,
        elapsedMs: 120_000,
        threshold: 300_000,
        description: '排查接口',
        prompt: longPrompt,
        at: now + 800,
      },
      'research',
    );
    // 同 agent 再次触发 long_context（不同 jobId）→ 同标题去重、count 累加为 2
    service.reportLongRun(
      {
        kind: 'long_context',
        sessionId: 's-lr',
        jobId: 'job-lr-2',
        backend: 'claude',
        contextTokens: 380_000,
        elapsedMs: 90_000,
        threshold: 300_000,
        description: '二次排查',
        prompt: 'short prompt',
        at: now + 900,
      },
      'research',
    );
    // 触发 long_job
    service.reportLongRun(
      {
        kind: 'long_job',
        sessionId: 's-lr',
        jobId: 'job-lr-1',
        backend: 'codex',
        elapsedMs: 1_260_000,
        threshold: 1_200_000,
        description: '排查接口',
        prompt: 'long running task',
        at: now + 1000,
      },
      'research',
    );
    // 非内置 agent → 忽略
    service.reportLongRun(
      {
        kind: 'long_job',
        sessionId: 's-lr',
        jobId: 'job-custom',
        backend: 'codex',
        elapsedMs: 1_200_000,
        threshold: 1_200_000,
        description: 'custom',
        prompt: 'custom',
        at: now + 1100,
      },
      'custom-agent',
    );

    const ctxIssue = service.issues.list().find((i) => i.kind === 'long_context')!;
    expect(ctxIssue).toMatchObject({
      target: 'agent:research',
      kind: 'long_context',
      layer: 'text',
      severe: false,
      title: '上下文超过 30 万 token',
      count: 2,
    });
    expect(ctxIssue.evidence).toHaveLength(2);
    expect(ctxIssue.evidence[0]).toMatchObject({ sessionId: 's-lr', jobId: 'job-lr-1' });
    expect(ctxIssue.evidence[0]!.calls?.map((c) => c.summary)).toEqual(['file-3.ts', 'file-4.ts', 'file-5.ts', 'file-6.ts', 'npm test']);
    expect(ctxIssue.evidence[0]!.note).toContain('backend=codex');
    expect(ctxIssue.evidence[0]!.note).toContain('320000 token');
    expect(ctxIssue.evidence[0]!.note).toContain('排查接口');
    expect(ctxIssue.evidence[0]!.note).toContain(`prompt: ${'A'.repeat(200)}`);
    expect(ctxIssue.evidence[0]!.note).not.toContain('A'.repeat(201));

    const jobIssue = service.issues.list().find((i) => i.kind === 'long_job')!;
    expect(jobIssue).toMatchObject({
      target: 'agent:research',
      kind: 'long_job',
      layer: 'text',
      title: '单次任务超过 20 分钟',
      count: 1,
    });
    expect(jobIssue.evidence[0]!.note).toContain('backend=codex');
    expect(jobIssue.evidence[0]!.note).toContain('21 分钟');

    // 关闭开关后不再记录
    service.setEnabled(false);
    service.reportLongRun(
      {
        kind: 'long_job',
        sessionId: 's-lr',
        jobId: 'job-off',
        backend: 'codex',
        elapsedMs: 1_200_000,
        threshold: 1_200_000,
        description: 'off',
        prompt: 'off',
        at: now + 1200,
      },
      'research',
    );
    expect(service.issues.list().find((i) => i.kind === 'long_job')!.count).toBe(1);
    expect(service.issues.list().some((i) => i.target === ('agent:custom-agent' as never))).toBe(false);
  });

  it('targetInfo 在 summary 中填充 chars 预算与 upstreamPending', () => {
    write(path.join(dataHome, 'assets', 'browser', 'SKILL.md'), '# Browser\nMine.\n');
    write(factoryFile('browser', 'SKILL.md'), '# Browser\nUpstream v2.\n');
    syncUserAssets('browser');

    service.reportIssue({ target: 'skill:cosyee:browser', kind: 'doc_mismatch', title: '文档过期' });
    const summary = service.issues.summary();
    expect(summary.sourceRepo).toBe(repo);
    const browserTarget = summary.targets.find((t) => t.target === 'skill:cosyee:browser')!;
    expect(browserTarget.chars).toBeDefined();
    expect(browserTarget.chars!.current).toBeGreaterThan(0);
    expect(browserTarget.upstreamPending).toEqual(['browser/SKILL.md']);
  });

  it('开关关闭时不记录监控与问题、不推送提醒，但已有数据仍保留可查看；重新开启后恢复记录', async () => {
    // 先记录一条已有问题与一条已有监控调用
    service.reportIssue({ target: 'agent:research', kind: 'doc_mismatch', title: '已有问题' });
    service.monitor.start({
      id: 'before_off',
      sessionId: 's_prev',
      scope: 'main',
      tool: 'Read',
      summary: 'a.ts',
      startedAt: now,
    });
    now += 100;
    service.monitor.end('before_off', 'ok');
    expect(service.issues.list()).toHaveLength(1);
    expect(service.monitor.stats().byTool).toHaveLength(1);

    const toggled: boolean[] = [];
    // 用带回调的新服务测试切换与持久化钩子
    const s2 = new EvolveService({
      dataHome,
      sourceMode: () => true,
      broadcast: (m) => broadcasts.push(m),
      now: () => now,
      onEnabledChange: (on) => toggled.push(on),
    });
    try {
      broadcasts.length = 0;
      expect(s2.enabled).toBe(true);
      expect(s2.issues.summary().enabled).toBe(true);

      // 关闭开关：回调触发并广播一次不带 trigger 的 summary
      expect(s2.setEnabled(false)).toBe(false);
      expect(toggled).toEqual([false]);
      expect(broadcasts).toHaveLength(1);
      expect(broadcasts[0]).toMatchObject({ t: 'evolve', summary: { enabled: false } });
      expect((broadcasts[0] as { summary: { trigger?: string } }).summary.trigger).toBeUndefined();

      broadcasts.length = 0;
      // 关闭后：monitor 不记录也不落盘、reportIssue 返回 null 且不新增问题、reportOrphans 忽略、不推送提醒
      s2.monitor.start({
        id: 'while_off',
        sessionId: 's_off',
        scope: 'delegate',
        jobId: 'j_off',
        agent: 'research',
        backend: 'codex',
        tool: 'Bash',
        summary: 'sleep 999',
        startedAt: now,
      });
      now += 120_000;
      s2.monitor.tick();
      s2.monitor.end('while_off', 'error', 'boom');
      s2.monitor.jobEnd({
        kind: 'job',
        jobId: 'j_off',
        sessionId: 's_off',
        agent: 'research',
        backend: 'codex',
        state: 'done',
        durationMs: 1000,
        retries: 0,
      });
      expect(fs.existsSync(path.join(dataHome, 'monitor', 's_off.jsonl'))).toBe(false);

      expect(s2.reportIssue({ target: 'agent:research', kind: 'other', title: '关闭期间上报', severe: true })).toBeNull();
      s2.reportOrphans(
        { jobId: 'j_off', sessionId: 's_off', at: now, procs: [{ pid: 7777, ppid: 1, cmd: 'sleep 1' }] },
        'research',
      );
      expect(s2.monitor.orphans()).toEqual([]);
      expect(broadcasts).toEqual([]);

      // 已有监控数据仍可查看
      expect(s2.monitor.stats().byTool.some((t) => t.key === 'Read')).toBe(true);

      // 重新开启后恢复记录并广播 enabled: true
      expect(s2.setEnabled(true)).toBe(true);
      expect(toggled).toEqual([false, true]);
      expect(broadcasts.at(-1)).toMatchObject({ t: 'evolve', summary: { enabled: true } });

      const added = s2.reportIssue({ target: 'agent:research', kind: 'other', title: '开启后上报' });
      expect(added).not.toBeNull();
      expect(added!.title).toBe('开启后上报');
    } finally {
      await s2.close();
    }
  });
});

describe('EvolveService 第 1 批新增信号', () => {
  it('timeout 信号归到调用所属对象，带来源 monitor', () => {
    service.monitor.start({ id: 't1', sessionId: 's1', scope: 'delegate', jobId: 'j1', agent: 'research', tool: 'Bash', summary: 'npm test', startedAt: now });
    now += 1000;
    service.monitor.end('t1', 'error', 'Command timed out after 120000ms');
    expect(service.issues.list()).toMatchObject([{ target: 'agent:research', kind: 'timeout', source: 'monitor', severe: false }]);
  });

  it('redelegated 先前任务是内置子代理时归到它，否则归委派指引', () => {
    const prompt = '查一下 server/src 里所有读取配置文件的位置，列出文件和行号';
    const end = (jobId: string, agent: string) =>
      service.monitor.jobEnd({ kind: 'job', jobId, sessionId: 's1', agent, backend: 'codex', state: 'done', durationMs: 1, retries: 0 });
    service.monitor.noteDelegateStart('s1', 'j1', prompt, 'research');
    end('j1', 'research');
    service.monitor.noteDelegateStart('s1', 'j2', prompt, 'implement');
    expect(service.issues.list()).toMatchObject([{ target: 'agent:research', kind: 'redelegated' }]);

    service.monitor.noteDelegateStart('s2', 'j3', prompt, 'custom-agent');
    end('j3', 'custom-agent');
    service.monitor.noteDelegateStart('s2', 'j4', prompt, 'research');
    // 非内置子代理不归到 agent:<名字>（测试环境里 delegate:guidance 没有出厂文件，不会入库）
    expect(service.issues.list().some((i) => i.target === ('agent:custom-agent' as never))).toBe(false);
  });

  it('silent 长时间无动作报为 stuck', () => {
    service.reportLongRun(
      { kind: 'silent', sessionId: 's1', jobId: 'j1', backend: 'codex', elapsedMs: 300_000, threshold: 300_000, description: 'x', prompt: 'p', at: now },
      'verify',
    );
    expect(service.issues.list()).toMatchObject([{ target: 'agent:verify', kind: 'stuck', title: '子代理长时间无动作', source: 'monitor' }]);
  });
});

describe('EvolveService 效果验证', () => {
  it('activity：agent 数任务、skill 数主会话归因调用、hello 暂记 0、其它不计', () => {
    const end = (jobId: string, agent: string, startedAt: number) =>
      service.monitor.jobEnd({ kind: 'job', jobId, sessionId: 's1', agent, backend: 'codex', state: 'done', durationMs: 10, retries: 0, startedAt });
    end('j1', 'research', now);
    end('j2', 'research', now + 100);
    end('j3', 'verify', now);
    service.monitor.start({ id: 'c1', sessionId: 's1', scope: 'main', tool: 'Bash', summary: '/x/claude-plugin/bin/cosyee-browser open a', startedAt: now });
    service.monitor.end('c1', 'ok', undefined, now + 5);
    expect(service.activity('agent:research', now, now + 50)).toBe(1);
    expect(service.activity('agent:research', now, now + 1000)).toBe(2);
    expect(service.activity('skill:cosyee:browser', now, now + 1000)).toBe(1);
    expect(service.activity('hello:ws' as never, now, now + 1000)).toBe(0);
    expect(service.activity('config:delegate', now, now + 1000)).toBeNull();
  });

  it('验证期内复发写进变更记录', () => {
    const iss = service.issues.report({ target: 'agent:research', kind: 'other', title: 'x' });
    const changeId = 'chg_1234567890abcdef';
    fs.mkdirSync(service.changesDir, { recursive: true });
    fs.writeFileSync(
      path.join(service.changesDir, `${changeId}.json`),
      JSON.stringify({ id: changeId, at: now, files: [], reasons: [], issueIds: [iss.id], verdict: 'pending' }),
    );
    service.issues.resolveMany([iss.id], changeId);
    now += 1000;
    service.issues.report({ target: 'agent:research', kind: 'other', title: 'x' });
    expect(service.listChanges()[0]).toMatchObject({ id: changeId, verdict: 'regressed', regressions: [{ issueId: iss.id, at: now }] });
  });
});

describe('HTTP 路由与鉴权', () => {
  let srv: http.Server;
  let port = 0;
  const AUTH_TOKEN = 'user-secret-token';
  const AGENT_TOKEN = 'agent-secret-token';

  beforeEach(async () => {
    const handler = createHandler({
      port: () => port,
      version: 'test',
      webDist: null,
      workspaces: {} as HttpDeps['workspaces'],
      sessions: {} as HttpDeps['sessions'],
      manager: {} as HttpDeps['manager'],
      account: { get: async () => null },
      usage: { get: async () => null },
      store: { state: {} } as HttpDeps['store'],
      previews: {} as HttpDeps['previews'],
      pins: {} as HttpDeps['pins'],
      trash: {} as HttpDeps['trash'],
      pricing: { table: () => ({ models: {}, fetchedAt: 0 } as never) },
      authToken: AUTH_TOKEN,
      agentToken: AGENT_TOKEN,
      evolve: service,
    });
    srv = http.createServer((req, res) => void handler(req, res));
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    port = (srv.address() as AddressInfo).port;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  });

  const api = async (
    method: string,
    p: string,
    opts: { body?: unknown; auth?: 'user' | 'agent' | 'none' } = {},
  ): Promise<{ status: number; json: any }> => {
    const headers: Record<string, string> = {};
    if (opts.auth === 'user') headers['x-cosyee-token'] = AUTH_TOKEN;
    if (opts.auth === 'agent') headers['x-cosyee-agent-token'] = AGENT_TOKEN;
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(`http://127.0.0.1:${port}${p}`, {
      method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    return { status: res.status, json: await res.json() };
  };

  it('agent token 可访问 report/list/apply/merge/revert，但不能访问 promote/kill/issues/changes/stats', async () => {
    // 1. report（agent token 允许；非内置对象返回 400）
    const badReport = await api('POST', '/api/evolve/report', {
      auth: 'agent',
      body: { target: 'skill:cosyee:evolve', kind: 'other', title: 'no' },
    });
    expect(badReport.status).toBe(400);

    const okReport = await api('POST', '/api/evolve/report', {
      auth: 'agent',
      body: { target: 'agent:research', kind: 'doc_mismatch', title: '提示不够清晰', evidence_note: 'observed in s1', sessionId: 's1' },
    });
    expect(okReport.status).toBe(200);
    expect(okReport.json.ok).toBe(true);
    expect(okReport.json.issue.layer).toBe('text');
    expect(okReport.json.issue.evidence[0]).toMatchObject({ sessionId: 's1', note: 'observed in s1' });
    const issueId = okReport.json.issue.id as string;

    // 2. list（agent token 允许）
    const listRes = await api('GET', '/api/evolve/list?target=agent:research', { auth: 'agent' });
    expect(listRes.status).toBe(200);
    expect(listRes.json.issues).toHaveLength(1);
    const researchFile = listRes.json.files[0];

    // 3. apply + revert（agent token 允许）
    const applyRes = await api('POST', '/api/evolve/apply', {
      auth: 'agent',
      body: {
        files: [
          {
            file: researchFile.file,
            before: researchFile.content,
            after: researchFile.content.replace('investigate', 'inspect'),
          },
        ],
        reasons: ['精简'],
        issueIds: [issueId],
      },
    });
    expect(applyRes.status).toBe(200);
    const changeId = applyRes.json.change.id as string;

    const revertRes = await api('POST', '/api/evolve/revert', { auth: 'agent', body: { changeId } });
    expect(revertRes.status).toBe(200);

    // 3.5 resolve（agent token 允许；参数或 commit 不合法返回 400；无 token 返回 403）
    expect((await api('POST', '/api/evolve/resolve', { auth: 'none', body: { ids: [issueId], commit: 'abcdef1' } })).status).toBe(403);
    expect((await api('POST', '/api/evolve/resolve', { auth: 'agent', body: { ids: [], commit: 'abcdef1' } })).status).toBe(400);
    expect((await api('POST', '/api/evolve/resolve', { auth: 'agent', body: { ids: [issueId], commit: 'bad' } })).status).toBe(400);
    const resolveRes = await api('POST', '/api/evolve/resolve', {
      auth: 'agent',
      body: { ids: [issueId], commit: '1234567abcdef' },
    });
    expect(resolveRes.status).toBe(200);
    expect(resolveRes.json).toMatchObject({
      ok: true,
      issues: [{ id: issueId, status: 'verifying', fixCommit: '1234567abcdef' }],
    });
    // 恢复为 open，不影响后续用例对 open 列表的断言
    service.issues.setStatus(issueId, 'open');

    // 4. 用户专属接口拒绝 agent token 与无 token
    for (const [m, url, body] of [
      ['GET', '/api/evolve/settings', undefined],
      ['POST', '/api/evolve/settings', { enabled: false }],
      ['POST', '/api/evolve/promote', { file: 'browser/SKILL.md' }],
      ['POST', '/api/monitor/kill', { pids: [12345] }],
      ['GET', '/api/evolve/issues', undefined],
      ['GET', '/api/evolve/changes', undefined],
      ['GET', '/api/evolve/memory', undefined],
      ['GET', '/api/monitor/stats', undefined],
    ] as const) {
      expect((await api(m, url, { auth: 'agent', body })).status).toBe(403);
      expect((await api(m, url, { auth: 'none', body })).status).toBe(403);
    }

    // 4.5 设置接口：GET / POST /api/evolve/settings 及关闭后 /api/evolve/report 不新增问题
    const getSet1 = await api('GET', '/api/evolve/settings', { auth: 'user' });
    expect(getSet1.status).toBe(200);
    expect(getSet1.json).toEqual({ enabled: true });

    const badSet = await api('POST', '/api/evolve/settings', { auth: 'user', body: { enabled: 'yes' } });
    expect(badSet.status).toBe(400);

    broadcasts.length = 0;
    const offSet = await api('POST', '/api/evolve/settings', { auth: 'user', body: { enabled: false } });
    expect(offSet.status).toBe(200);
    expect(offSet.json).toEqual({ ok: true, enabled: false });
    expect(broadcasts.at(-1)).toMatchObject({ t: 'evolve', summary: { enabled: false } });

    const ignoredReport = await api('POST', '/api/evolve/report', {
      auth: 'agent',
      body: { target: 'agent:research', kind: 'doc_mismatch', title: '关闭时不应落库' },
    });
    expect(ignoredReport.status).toBe(200);
    expect(ignoredReport.json).toEqual({ ok: true, ignored: true });
    expect(service.issues.list().some((i) => i.title === '关闭时不应落库')).toBe(false);

    const onSet = await api('POST', '/api/evolve/settings', { auth: 'user', body: { enabled: true } });
    expect(onSet.status).toBe(200);
    expect(onSet.json).toEqual({ ok: true, enabled: true });
    expect((await api('GET', '/api/evolve/settings', { auth: 'user' })).json).toEqual({ enabled: true });

    // 5. 用户 token 正常访问全部接口
    const issuesRes = await api('GET', '/api/evolve/issues?status=open', { auth: 'user' });
    expect(issuesRes.status).toBe(200);
    expect(issuesRes.json.issues).toHaveLength(1);

    const patchRes = await api('POST', `/api/evolve/issues/${issueId}`, {
      auth: 'user',
      body: { status: 'ignored', layer: 'code' },
    });
    expect(patchRes.status).toBe(200);
    expect(patchRes.json).toMatchObject({ status: 'ignored', layer: 'code' });

    const changesRes = await api('GET', '/api/evolve/changes', { auth: 'user' });
    expect(changesRes.status).toBe(200);
    expect(changesRes.json.changes).toHaveLength(1);

    const statsRes = await api('GET', '/api/monitor/stats', { auth: 'user' });
    expect(statsRes.status).toBe(200);
    expect(Array.isArray(statsRes.json.byTool)).toBe(true);

    // 未记录过的 PID 不会被杀
    const killRes = await api('POST', '/api/monitor/kill', { auth: 'user', body: { pids: [999999] } });
    expect(killRes.status).toBe(200);
    expect(killRes.json).toEqual({ ok: true, killed: [] });

    // merge（agent token 允许）+ promote（仅用户 token）
    write(path.join(dataHome, 'assets', 'browser', 'SKILL.md'), '# Browser\nMine.\n');
    write(factoryFile('browser', 'SKILL.md'), '# Browser\nUpstream.\n');
    syncUserAssets('browser');
    const mergeRes = await api('POST', '/api/evolve/merge', {
      auth: 'agent',
      body: { file: 'browser/SKILL.md', content: '# Browser\nMerged.\n' },
    });
    expect(mergeRes.status).toBe(200);

    const promoteRes = await api('POST', '/api/evolve/promote', {
      auth: 'user',
      body: { file: 'browser/SKILL.md' },
    });
    expect(promoteRes.status).toBe(200);
    expect(fs.readFileSync(factoryFile('browser', 'SKILL.md'), 'utf8')).toBe('# Browser\nMerged.\n');
  });

  it('POST /api/evolve/report 与 service.reportIssue 支持可选 layer 并校验枚举', async () => {
    const badLayer = await api('POST', '/api/evolve/report', {
      auth: 'agent',
      body: { target: 'agent:research', kind: 'other', title: '协议 bug', layer: 'invalid' },
    });
    expect(badLayer.status).toBe(400);

    const codeReport = await api('POST', '/api/evolve/report', {
      auth: 'agent',
      body: { target: 'tool:delegate', kind: 'other', title: '流式解析缺陷', layer: 'code' },
    });
    expect(codeReport.status).toBe(200);
    expect(codeReport.json.issue.layer).toBe('code');

    const direct = service.reportIssue({ target: 'agent:research', kind: 'other', title: '协议契约错误', layer: 'code' });
    expect(direct?.layer).toBe('code');
  });

  it('POST /api/evolve/triage 支持 agent token，校验非法请求返回 400 + details，并可通过 ?status=watching 查询', async () => {
    const a = service.reportIssue({ target: 'agent:research', kind: 'other', title: 'triage bug' })!;
    const b = service.reportIssue({ target: 'agent:research', kind: 'other', title: 'triage watch' })!;

    // 无 token → 403
    expect((await api('POST', '/api/evolve/triage', { auth: 'none', body: { codeIds: [a.id] } })).status).toBe(403);

    // 缺少有效参数 → 400
    expect((await api('POST', '/api/evolve/triage', { auth: 'agent', body: {} })).status).toBe(400);
    expect((await api('POST', '/api/evolve/triage', { auth: 'agent', body: { codeIds: [] } })).status).toBe(400);
    expect((await api('POST', '/api/evolve/triage', { auth: 'agent', body: { codeIds: [123] } })).status).toBe(400);

    // 重叠 / 不存在 → 400 + details，且不改原状态
    const badOverlap = await api('POST', '/api/evolve/triage', {
      auth: 'agent',
      body: { codeIds: [a.id], watchIds: [a.id, 'iss_none'] },
    });
    expect(badOverlap.status).toBe(400);
    expect(typeof badOverlap.json.error).toBe('string');
    expect(Array.isArray(badOverlap.json.details)).toBe(true);
    expect(badOverlap.json.details.join(' ')).toContain(a.id);
    expect(badOverlap.json.details.join(' ')).toContain('iss_none');
    expect(service.issues.get(a.id)).toMatchObject({ layer: 'text', status: 'open' });

    // 成功分流
    const okRes = await api('POST', '/api/evolve/triage', {
      auth: 'agent',
      body: { codeIds: [a.id], watchIds: [b.id] },
    });
    expect(okRes.status).toBe(200);
    expect(okRes.json).toMatchObject({
      ok: true,
      issues: [
        { id: a.id, layer: 'code', status: 'open' },
        { id: b.id, status: 'watching', watchBase: 1 },
      ],
    });

    // 再次对已 watching 的问题 triage → 400
    const nonOpen = await api('POST', '/api/evolve/triage', {
      auth: 'agent',
      body: { codeIds: [b.id] },
    });
    expect(nonOpen.status).toBe(400);
    expect(nonOpen.json.details?.join(' ')).toContain(b.id);

    // GET /api/evolve/issues?status=watching
    const watchingList = await api('GET', '/api/evolve/issues?status=watching', { auth: 'user' });
    expect(watchingList.status).toBe(200);
    expect(watchingList.json.issues).toMatchObject([{ id: b.id, status: 'watching' }]);
  });

  it('GET /api/evolve/memory 仅用户 token 可访问并返回记忆视图', async () => {
    const prevClaude = process.env.CLAUDE_CONFIG_DIR;
    const prevSub = process.env.COSYEE_SUBAGENT_ACCOUNTS_DIR;
    const claudeDir = path.join(tmp, 'claude-mem');
    const subDir = path.join(tmp, 'sub-mem');
    const wsPath = path.join(tmp, 'ws-mem');
    fs.mkdirSync(wsPath, { recursive: true });
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    process.env.COSYEE_SUBAGENT_ACCOUNTS_DIR = subDir;
    setWorkspaceSource(() => [{ path: wsPath, name: 'ws-mem' }]);

    const memDir = path.join(claudeDir, 'projects', encodeCwd(wsPath), 'memory');
    write(path.join(memDir, 'MEMORY.md'), '- [偏好](pref.md)\n');
    write(path.join(memDir, 'pref.md'), '---\nname: 偏好\ndescription: 中文回复\nmetadata:\n  type: user\n---\n\n用简洁中文\n');

    try {
      expect((await api('GET', '/api/evolve/memory', { auth: 'agent' })).status).toBe(403);
      expect((await api('GET', '/api/evolve/memory', { auth: 'none' })).status).toBe(403);

      const res = await api('GET', '/api/evolve/memory', { auth: 'user' });
      expect(res.status).toBe(200);
      expect(res.json.thresholds).toEqual({ count: 10, days: 14 });
      expect(res.json.workspaces).toHaveLength(1);
      expect(res.json.workspaces[0]).toMatchObject({
        wsKey: encodeCwd(wsPath),
        name: 'ws-mem',
        lastCuratedAt: null,
        unorganized: 1,
      });
      expect(res.json.workspaces[0].entries).toMatchObject([
        { account: 'main', file: 'pref.md', name: '偏好', type: 'user', indexed: true, unorganized: true },
      ]);
    } finally {
      setWorkspaceSource(null);
      if (prevClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevClaude;
      if (prevSub === undefined) delete process.env.COSYEE_SUBAGENT_ACCOUNTS_DIR;
      else process.env.COSYEE_SUBAGENT_ACCOUNTS_DIR = prevSub;
    }
  });

  it('POST /api/evolve/hello-event 接受 agent token、校验请求体并计入 hello 活动量；GET /api/evolve/metrics 返回指标', async () => {
    expect((await api('POST', '/api/evolve/hello-event', { auth: 'none', body: { wsKey: 'ws1', cmd: 'root' } })).status).toBe(403);
    const bad = await api('POST', '/api/evolve/hello-event', { auth: 'agent', body: { wsKey: 'ws1', cmd: 'bogus' } });
    expect(bad.status).toBe(400);
    const ok = await api('POST', '/api/evolve/hello-event', {
      auth: 'agent',
      body: { wsKey: 'ws1', cmd: 'read', sessionId: 's1', leaves: ['a.md'], paths: ['src/'], hit: true },
    });
    expect(ok.status).toBe(200);
    expect(ok.json).toEqual({ ok: true });
    expect(service.helloEvents.since(0)).toMatchObject([{ wsKey: 'ws1', cmd: 'read', sessionId: 's1', leaves: ['a.md'] }]);
    expect(service.activity('hello:ws1', 0, Date.now() + 1)).toBe(1);
    expect(service.activity('hello:other', 0, Date.now() + 1)).toBe(0);

    expect((await api('GET', '/api/evolve/metrics', { auth: 'agent' })).status).toBe(403);
    const m = await api('GET', '/api/evolve/metrics?force=1', { auth: 'user' });
    expect(m.status).toBe(200);
    expect(Array.isArray(m.json.hello)).toBe(true);
    expect(Array.isArray(m.json.agents)).toBe(true);
    expect(m.json.hello).toMatchObject([{ wsKey: 'ws1', helloOnlySample: true }]);
  });

  it('POST /api/evolve/replay-result 接受 agent token，结论写进变更，找不到变更返回 400', async () => {
    const replay = { questions: 1, withHello: { recall: 1, avgToolCalls: 2, avgTokens: 10 }, withoutHello: { recall: 0, avgToolCalls: 4, avgTokens: 20 } };
    expect((await api('POST', '/api/evolve/replay-result', { auth: 'none', body: { changeId: 'hello:ws1', replay } })).status).toBe(403);
    expect((await api('POST', '/api/evolve/replay-result', { auth: 'agent', body: { replay } })).status).toBe(400);
    const none = await api('POST', '/api/evolve/replay-result', { auth: 'agent', body: { changeId: 'hello:ws1', replay } });
    expect(none.status).toBe(400);
    expect(none.json.error).toContain('还没有未回退的变更');
    fs.mkdirSync(service.changesDir, { recursive: true });
    const chg = { id: 'chg_replay_0000000', at: 1, files: [{ file: '@hello/ws1/a.md', before: '', after: 'x' }], reasons: [], issueIds: [] };
    fs.writeFileSync(path.join(service.changesDir, `${chg.id}.json`), JSON.stringify(chg));
    const ok = await api('POST', '/api/evolve/replay-result', { auth: 'agent', body: { changeId: 'hello:ws1', replay } });
    expect(ok.status).toBe(200);
    expect(ok.json.change).toMatchObject({ id: chg.id, replay: { questions: 1 } });
    expect(service.listChanges()[0]!.replay?.withHello.recall).toBe(1);
  });
});

describe('EvolveService 子代理质量信号（reportJobResult）', () => {
  const base = {
    sessionId: 's1',
    jobId: 'j1',
    backend: 'codex',
    state: 'done' as const,
    files: [] as string[],
    response: '完成',
    cwd: '',
    readOnly: false,
    at: 1_700_000_000_000,
  };

  it('只读子代理改了文件记为严重越界；出错记 job_error，额度/限流/取消类不记；非内置子代理不记', () => {
    service.reportJobResult({ ...base, agent: 'research', readOnly: true, files: ['a.ts', 'b.ts'] });
    service.reportJobResult({ ...base, agent: 'implement', state: 'error', error: 'invalid_request_error: prompt is malformed' });
    service.reportJobResult({ ...base, agent: 'implement', state: 'error', error: 'Error: 429 Too Many Requests' });
    service.reportJobResult({ ...base, agent: 'implement', state: 'error', error: 'cancelled by user' });
    service.reportJobResult({ ...base, agent: 'custom-x', readOnly: true, files: ['a.ts'], state: 'error', error: 'boom' });
    const list = service.issues.list();
    expect(list).toHaveLength(2);
    expect(list.find((i) => i.kind === 'out_of_scope')).toMatchObject({
      target: 'agent:research',
      severe: true,
      title: '只读子代理改了文件',
      source: 'job',
    });
    expect(list.find((i) => i.kind === 'out_of_scope')!.evidence[0]).toMatchObject({ sessionId: 's1', jobId: 'j1' });
    expect(list.find((i) => i.kind === 'job_error')).toMatchObject({ target: 'agent:implement', source: 'job' });
    expect(list.find((i) => i.kind === 'job_error')!.title).toContain('任务出错');
  });

  it('问题反馈段：内置对象按原对象记，非内置或省略对象归到执行的子代理；开关关闭时不记', () => {
    const response = [
      '结论',
      '## 问题反馈',
      '- [skill:cosyee:browser] 说明里的 open 参数不存在',
      '- [some-third-party] 工具挡路',
      '- 指令要求的文件不存在',
    ].join('\n');
    service.reportJobResult({ ...base, agent: 'research', response });
    const list = service.issues.list();
    expect(list.map((i) => [i.target, i.kind, i.title])).toEqual(
      expect.arrayContaining([
        ['skill:cosyee:browser', 'other', '说明里的 open 参数不存在'],
        ['agent:research', 'other', '工具挡路'],
        ['agent:research', 'other', '指令要求的文件不存在'],
      ]),
    );
    expect(list.every((i) => i.source === 'job')).toBe(true);

    service.setEnabled(false);
    service.reportJobResult({ ...base, agent: 'research', response: '## 问题反馈\n- 新问题' });
    service.setEnabled(true);
    expect(service.issues.list().some((i) => i.title === '新问题')).toBe(false);
  });

  it('知识库不符段归到任务 cwd 所在工作区的 hello 对象；工作区未登记时不记', () => {
    const ws = path.join(tmp, 'ws-hello');
    fs.mkdirSync(ws, { recursive: true });
    const response = '## 知识库不符\n- a.md 写的入口已改名\n';
    service.reportJobResult({ ...base, agent: 'research', cwd: ws, response });
    expect(service.issues.list()).toEqual([]);
    setWorkspaceSource(() => [{ path: ws, name: 'ws-hello' }]);
    try {
      service.reportJobResult({ ...base, agent: 'research', cwd: ws, response });
      expect(service.issues.list()).toMatchObject([
        { target: `hello:${encodeCwd(ws)}`, kind: 'doc_mismatch', title: '知识库与代码不符: a.md 写的入口已改名', source: 'job' },
      ]);
    } finally {
      setWorkspaceSource(null);
    }
  });
});
