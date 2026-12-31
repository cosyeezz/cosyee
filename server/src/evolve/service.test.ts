import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { ServerMsg } from '@cosyee/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHandler, type HttpDeps } from '../http.js';
import { encodeCwd } from '../engine/shared/pathIds.js';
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
  vi.spyOn(os, 'homedir').mockReturnValue(tmp);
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
  write(factoryFile('delegate', 'prompts/guidance.md'), '<!-- section: main -->\nUse mcp__cosyee__AgentStart.\n');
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
  vi.restoreAllMocks();
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** 新上报格式：exec_issue（target / what / evidence） */
const execReport = (svc: { reportIssue: EvolveService['reportIssue'] }, target: string, what: string) =>
  svc.reportIssue({ point: 'exec_issue', fields: { target, what, evidence: '证据' } });

describe('isWaitTool 与 skillTargetFromSummary', () => {
  it('排除主会话前台委派、交互等待、权限等待与后台 Bash', () => {
    expect(isWaitTool('mcp__cosyee__AgentStart', 'research something')).toBe(true);
    expect(isWaitTool('mcp__cosyee__AgentAppend')).toBe(true);
    expect(isWaitTool('AskUserQuestion')).toBe(true);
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

  it('识别新旧内置资源根下的技能和包装脚本，排除 evolve', () => {
    expect(skillTargetFromSummary('/home/u/.cosyee/builtin/bin/cosyee-browser open')).toBe('skill:cosyee:browser');
    expect(skillTargetFromSummary('node C:\\data\\builtin\\skills\\video\\scripts\\extract.js')).toBe('skill:cosyee:video');
    expect(skillTargetFromSummary('/tmp/not-builtin/bin/cosyee-browser open')).toBeNull();
    expect(skillTargetFromSummary('/home/u/.cosyee/claude-plugin/bin/cosyee-browser open https://a.com')).toBe('skill:cosyee:browser');
    expect(skillTargetFromSummary('node "C:/a b/claude-plugin/bin/cosyee-browser.mjs" profiles')).toBe('skill:cosyee:browser');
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
    expect(service.issues.list()).toMatchObject([{ target: 'agent:research', kind: 'slow_call', point: 'sys.slow_call', severe: false }]);
    // 信号自带 monitor 调用：定位点直接取调用 id，并透传入库
    expect(service.issues.list()[0]!.anchor).toMatchObject({ sessionId: 's1', toolUseId: 'c1', source: 'monitor' });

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
    service.monitor.noteDelegateStart('s1', 'j2', prompt, undefined, 'dlg_2');
    const redelegated = service.issues.list().find((i) => i.target === 'delegate:guidance' && i.kind === 'redelegated');
    expect(redelegated).toBeTruthy();
    expect(redelegated!.anchor).toEqual({ sessionId: 's1', taskId: 'dlg_2', source: 'delegate' });

    service.reportOrphans(
      { jobId: 'j2', conversationId: 'dlg_2', sessionId: 's1', at: now, procs: [{ pid: 4242, ppid: 1, cmd: 'sleep 999' }] },
      'research',
    );
    expect(service.issues.list().some((i) => i.target === 'agent:research' && i.kind === 'orphan' && i.severe)).toBe(true);
    expect(service.issues.list().find((i) => i.kind === 'orphan')!.anchor).toEqual({ sessionId: 's1', taskId: 'dlg_2', source: 'delegate' });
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
        conversationId: 'dlg_lr1',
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
    expect(ctxIssue.anchor).toMatchObject({ source: 'delegate' });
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

    execReport(service, 'skill:cosyee:browser', '文档过期');
    const summary = service.issues.summary();
    expect(summary.sourceRepo).toBe(repo);
    const browserTarget = summary.targets.find((t) => t.target === 'skill:cosyee:browser')!;
    expect(browserTarget.chars).toBeDefined();
    expect(browserTarget.chars!.current).toBeGreaterThan(0);
    expect(browserTarget.upstreamPending).toEqual(['browser/SKILL.md']);
  });

  it('开关关闭时不记录监控与问题、不推送提醒，但已有数据仍保留可查看；重新开启后恢复记录', async () => {
    // 先记录一条已有问题与一条已有监控调用
    execReport(service, 'agent:research', '已有问题');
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

      expect(execReport(s2, 'agent:research', '关闭期间上报')).toBeNull();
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

      const added = execReport(s2, 'agent:research', '开启后上报');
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
    const iss = service.issues.report({ target: 'agent:research', point: 'exec_issue', title: 'x' });
    const changeId = 'chg_1234567890abcdef';
    fs.mkdirSync(service.changesDir, { recursive: true });
    fs.writeFileSync(
      path.join(service.changesDir, `${changeId}.json`),
      JSON.stringify({ id: changeId, at: now, files: [], reasons: [], issueIds: [iss.id], verdict: 'pending' }),
    );
    service.issues.resolveMany([iss.id], changeId);
    now += 1000;
    service.issues.report({ target: 'agent:research', point: 'exec_issue', title: 'x' });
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
      manager: { promptReceipt: (sid: string, mid: string) => sid === 's1' && mid === 'm1'
        ? { status: 'attempted', system: 'unknown' } : null } as unknown as HttpDeps['manager'],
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

  it('目录与消息回执仅对普通用户开放，跨会话不推断受理', async () => {
    const catalog = '/api/evolve/prompt-catalog';
    const receipt = '/api/evolve/prompt-receipt?sessionId=s1&messageId=m1';
    for (const url of [catalog, receipt]) {
      expect((await api('GET', url, { auth: 'agent' })).status).toBe(403);
      expect((await api('GET', url)).status).toBe(403);
    }
    const get = (url: string) => api('GET', url, { auth: 'user' });
    const { json } = await get(catalog);
    expect(json.units.find((u: { id: string }) => u.id === 'execution').entries[0]).toMatchObject({
      key: 'ultra', mode: 'ultra', editable: false,
    });
    expect((await get(receipt)).json).toEqual({ receipt: { status: 'attempted', system: 'unknown' } });
    expect((await get(receipt.replace('s1', 's2'))).json).toEqual({ receipt: null });
    expect((await get(receipt.replace('m1', ''))).status).toBe(400);
  });

  describe('出厂合并预览与提交', () => {
    const file = 'browser/SKILL.md';
    const preview = `/api/evolve/merge-preview?file=${encodeURIComponent(file)}`;
    const merge = '/api/evolve/merge';
    const userFile = () => path.join(dataHome, 'assets', file);
    const mine = '# Mine\nInspect pages.\n';
    const next = '# Browser\nUpgrade.\n';

    beforeEach(() => {
      write(userFile(), mine);
      write(factoryFile('browser', 'SKILL.md'), next);
      syncUserAssets('browser');
    });

    it('预览只读且不扩展代理白名单，显式提交后写历史并消除待合并状态', async () => {
      expect((await api('GET', preview)).status).toBe(403);
      expect((await api('GET', preview, { auth: 'agent' })).status).toBe(403);
      const res = await api('GET', preview, { auth: 'user' });
      const after = '# Mine\nUpgrade.\n';
      expect(res).toEqual({ status: 200, json: {
        revision: expect.any(String), base: '# Browser\nInspect pages.\n', user: mine, next,
        suggestion: { kind: 'merged', text: after },
      } });
      const body = { file, mode: 'auto', revision: res.json.revision };
      expect((await api('POST', merge, { body })).status).toBe(403);
      expect(fs.readFileSync(userFile(), 'utf8')).toBe(mine);
      expect(service.listChanges()).toEqual([]);
      expect(await api('POST', merge, { auth: 'user', body })).toEqual({ status: 200, json: { ok: true } });
      expect(fs.readFileSync(userFile(), 'utf8')).toBe(after);
      expect(service.listChanges()).toMatchObject([{ at: now, files: [{ file, before: mine, after }] }]);
      expect((await api('GET', preview, { auth: 'user' })).status).toBe(409);
      expect((await api('POST', merge, { auth: 'user', body })).status).toBe(409);
    });

    it('陈旧版本和冲突均返回 409，保留用户稿，可用新版本显式手动提交', async () => {
      const old = await api('GET', preview, { auth: 'user' });
      const user = '# Browser\nChanged.\n';
      write(userFile(), user);
      const manual = { file, mode: 'manual', content: 'resolved', revision: old.json.revision };
      expect((await api('POST', merge, { auth: 'user', body: manual })).status).toBe(409);
      const current = await api('GET', preview, { auth: 'user' });
      expect(current.json.suggestion).toEqual({ kind: 'pending', reason: 'conflict' });
      const revision = current.json.revision;
      expect((await api('POST', merge, { auth: 'agent', body: { file, mode: 'auto', revision } })).status).toBe(409);
      expect(await api('GET', preview, { auth: 'user' })).toEqual(current);
      expect(service.listChanges()).toEqual([]);
      expect((await api('POST', merge, { auth: 'agent', body: { ...manual, revision } })).status).toBe(200);
      expect(fs.readFileSync(userFile(), 'utf8')).toBe('resolved');
    });

    it('拒绝缺参、白名单外文件和混合请求，不能降级到旧正文提交', async () => {
      const auth = 'user';
      expect((await api('GET', '/api/evolve/merge-preview', { auth })).status).toBe(400);
      expect((await api('GET', '/api/evolve/merge-preview?file=evolve/SKILL.md', { auth })).status).toBe(400);
      const { revision } = service.previewUpstreamMerge(file);
      for (const body of [
        { file }, { file, mode: 'auto' }, { file, mode: 'manual', content: 'x' },
        { file, revision, content: 'x' }, { file, mode: 'other', revision, content: 'x' },
        { file, mode: 'auto', revision, content: 'x' }, { file, mode: 'manual', revision },
      ]) {
        expect((await api('POST', merge, { auth, body })).status).toBe(400);
      }
      expect(service.previewUpstreamMerge(file).revision).toBe(revision);
      expect(service.listChanges()).toEqual([]);
    });
  });

  it('agent token 可访问 report/list/apply/merge/revert，但不能访问 promote/kill/issues/changes/stats', async () => {
    // 1. report（agent token 允许；非内置对象返回 400）
    const badReport = await api('POST', '/api/evolve/report', {
      auth: 'agent',
      body: { point: 'exec_issue', fields: { target: 'skill:cosyee:evolve', what: 'no', evidence: 'e' } },
    });
    expect(badReport.status).toBe(400);

    const okReport = await api('POST', '/api/evolve/report', {
      auth: 'agent',
      body: { point: 'exec_issue', fields: { target: 'agent:research', what: '提示不够清晰', evidence: 'observed in s1' }, sessionId: 's1' },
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
      body: { point: 'exec_issue', fields: { target: 'agent:research', what: '关闭时不应落库', evidence: 'e' } },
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

  it('POST /api/evolve/report：旧 kind 被拒、sys.* 被拒、exec_issue 的 target 必须是已登记对象并列出可选项、按声明校验字段', async () => {
    const report = (body: Record<string, unknown>) => api('POST', '/api/evolve/report', { auth: 'agent', body });
    const ok = { point: 'exec_issue', fields: { target: 'agent:research', what: '协议 bug', evidence: 'cmd -> err' } };

    // 旧调用：带 kind 直接 400，并提示声明制与可选上报点
    const legacy = await report({ target: 'agent:research', kind: 'other', title: 'x' });
    expect(legacy.status).toBe(400);
    expect(legacy.json.error).toContain('上报点已改为声明制');
    expect(legacy.json.error).toContain('exec_issue');
    expect((await report({ ...ok, kind: 'other' })).status).toBe(400);

    // sys.* 只能服务端内部记录
    const sys = await report({ point: 'sys.slow_call', fields: {} });
    expect(sys.status).toBe(400);
    expect(sys.json.error).toContain('系统信号');
    expect((await report({ point: 'sys.nope', fields: {} })).status).toBe(400);

    // 未知点、缺字段、未知字段
    expect((await report({ point: 'nope.x', fields: {} })).json.error).toContain('可选');
    expect((await report({ point: 'exec_issue', fields: { target: 'agent:research', what: 'w' } })).json.error).toContain('evidence');
    expect((await report({ point: 'exec_issue', fields: { ...ok.fields, title: 't' } })).json.error).toContain('没有字段');
    expect((await report({ point: 'exec_issue', fields: { ...ok.fields, what: 'x'.repeat(301) } })).json.error).toContain('300');

    // target 填错：拒绝并列出可选项
    const badTarget = await report({ point: 'exec_issue', fields: { ...ok.fields, target: 'skill:cosyee:nope' } });
    expect(badTarget.status).toBe(400);
    expect(badTarget.json.error).toContain('不是已登记对象');
    expect(badTarget.json.error).toContain('agent:research');
    expect(badTarget.json.error).toContain('skill:cosyee:hello');
    expect((await report({ point: 'exec_issue', fields: { ...ok.fields, target: 'skill:cosyee:evolve' } })).status).toBe(400);

    // 正常上报：key = 对象|上报点|去重键（what），sessionId 透传进 anchor，并记一条命中事件
    const good = await report({ ...ok, sessionId: 's9', taskId: 't1' });
    expect(good.status).toBe(200);
    expect(good.json.issue).toMatchObject({
      point: 'exec_issue',
      kind: 'other',
      target: 'agent:research',
      title: '协议 bug',
      anchor: { sessionId: 's9', taskId: 't1' },
    });
    expect(good.json.issue.key).toBe('agent:research|exec_issue|协议 bug');
    expect(service.helloEvents.countsSince(0)['exec_issue']).toEqual({ hits: 1, uses: 0 });
    // 同一现象再报：累加而不是新增
    const again = await report(ok);
    expect(again.json.issue.count).toBe(2);

    // 可上报点列表不含 sys.*
    const pts = await api('GET', '/api/evolve/points', { auth: 'agent' });
    expect(pts.status).toBe(200);
    const ids = (pts.json.points as { id: string }[]).map((p) => p.id);
    expect(ids).toContain('exec_issue');
    expect(ids).toContain('hello.miss');
    expect(ids.some((i) => i.startsWith('sys.'))).toBe(false);
  });

  it('hello.miss：found 路径不存在被拒；通过时记到 hello:<工作区> 并按 query 去重', async () => {
    const ws = path.join(dataHome, 'ws-miss');
    write(path.join(ws, 'src', 'a.ts'), 'x');
    fs.mkdirSync(path.join(ws, 'docs', 'hello'), { recursive: true });
    setWorkspaceSource(() => [{ path: ws, name: 'ws-miss' }]);
    const key = encodeCwd(ws);
    const report = (fields: Record<string, string>) =>
      api('POST', '/api/evolve/report', { auth: 'agent', body: { point: 'hello.miss', fields, cwd: ws, sessionId: 's1' } });

    const bad = await report({ query: '支付回调', walked: 'pay/index', found: 'src/not-here.ts' });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toContain('路径不存在');
    expect((await report({ walked: 'x' })).json.error).toContain('query');

    const ok = await report({ query: '支付回调', walked: 'pay/index', found: 'src/a.ts' });
    expect(ok.status).toBe(200);
    expect(ok.json.issue).toMatchObject({ target: `hello:${key}`, point: 'hello.miss', kind: 'kb_miss', title: '知识库未命中：支付回调' });
    expect(ok.json.issue.key).toBe(`hello:${key}|hello.miss|支付回调`);
    const again = await report({ query: '支付回调' });
    expect(again.json.issue.count).toBe(2);
    setWorkspaceSource(null);
  });

  it('POST /api/evolve/triage 支持 agent token，校验非法请求返回 400 + details，并可通过 ?status=watching 查询', async () => {
    const a = execReport(service, 'agent:research', 'triage bug')!;
    const b = execReport(service, 'agent:research', 'triage watch')!;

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

describe('EvolveService 标签页冲突（reportTabConflict）', () => {
  const info = { session: 'cosyee', owner: 'cosyee-c-job1', caller: 'job1', targetId: 'T1', url: 'https://a.test/', title: 'A', at: 1_700_000_000_000 };

  it('记到 browser skill 的 sys.tab_conflict，证据带 caller / owner / 标签页；同一问题合并计数；开关关闭时不记', () => {
    service.reportTabConflict(info);
    service.reportTabConflict({ ...info, targetId: 'T2' });
    const list = service.issues.list();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ target: 'skill:cosyee:browser', point: 'sys.tab_conflict', kind: 'other', source: 'monitor', count: 2 });
    expect(list[0]!.evidence[0]!.note).toContain('caller=job1');
    expect(list[0]!.evidence[0]!.note).toContain('tab=T1');
    service.setEnabled(false);
    service.reportTabConflict(info);
    service.setEnabled(true);
    expect(service.issues.list()[0]!.count).toBe(2);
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
    toolCalls: 3,
    conversationId: 'dlg_1',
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
    for (const k of ['out_of_scope', 'job_error']) {
      expect(list.find((i) => i.kind === k)!.anchor).toEqual({ sessionId: 's1', taskId: 'dlg_1', source: 'delegate' });
    }
    // 取不到 conversationId 时只留 sessionId
    service.reportJobResult({ ...base, conversationId: undefined, agent: 'verify', readOnly: true, files: ['a.ts'] });
    expect(service.issues.list().find((i) => i.target === 'agent:verify')!.anchor).toEqual({ sessionId: 's1', source: 'delegate' });
    expect(list.find((i) => i.kind === 'job_error')!.title).toContain('任务出错');
  });

  it('只读子代理只改项目目录外的文件（临时目录、账号配置）不算越界；项目内的照记', () => {
    const cwd = path.join(tmp, 'proj');
    // 临时脚本与账号配置：verify 跑测试时允许
    service.reportJobResult({
      ...base,
      agent: 'verify',
      readOnly: true,
      cwd,
      files: [path.join(os.tmpdir(), 'dsh-compact-test', 'mock-llm.mjs'), path.join(tmp, '.cosyee', 'agy-accounts', 'config', 'hooks.json')],
    });
    expect(service.issues.list()).toEqual([]);
    // 项目目录内：照常上报，证据里只列项目内的文件
    service.reportJobResult({
      ...base,
      agent: 'verify',
      readOnly: true,
      cwd,
      files: [path.join(os.tmpdir(), 'x.mjs'), path.join(cwd, 'src', 'a.ts')],
    });
    const list = service.issues.list().filter((i) => i.point === 'sys.out_of_scope');
    expect(list).toHaveLength(1);
    expect(list[0]!.evidence[0]!.note).toContain(path.join(cwd, 'src', 'a.ts'));
    expect(list[0]!.evidence[0]!.note).not.toContain('x.mjs');
  });

  it('结果里的「## 问题反馈」「## 知识库不符」不再产生问题', () => {
    const response = ['结论', '## 问题反馈', '- [skill:cosyee:browser] 说明里的 open 参数不存在', '- 指令要求的文件不存在', '## 知识库不符', '- a.md 写的入口已改名'].join('\n');
    service.reportJobResult({ ...base, agent: 'research', response });
    expect(service.issues.list()).toEqual([]);
  });

  it('0 次工具调用正常结束记 sys.empty_job（target agent:<类型>，带 session / job）；有文本也算；出错、中止、有调用、非内置、开关关闭都不记', () => {
    service.reportJobResult({ ...base, agent: 'research', toolCalls: 0, response: '我直接回答了' });
    service.reportJobResult({ ...base, agent: 'research', toolCalls: 1 });
    service.reportJobResult({ ...base, agent: 'implement', toolCalls: 0, state: 'stopped' });
    service.reportJobResult({ ...base, agent: 'implement', toolCalls: 0, state: 'error', error: 'invalid_request_error: bad' });
    service.reportJobResult({ ...base, agent: 'custom-x', toolCalls: 0 });
    const list = service.issues.list().filter((i) => i.point === 'sys.empty_job');
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ target: 'agent:research', point: 'sys.empty_job', source: 'job' });
    expect(list[0]!.evidence[0]).toMatchObject({ sessionId: 's1', jobId: 'j1' });
    service.setEnabled(false);
    service.reportJobResult({ ...base, agent: 'verify', toolCalls: 0 });
    service.setEnabled(true);
    expect(service.issues.list().some((i) => i.target === 'agent:verify')).toBe(false);
  });
});

describe('reportIssue 定位点与 trace', () => {
  it('主会话上报：匹配 monitor 里进行中的上报命令，写入定位点；trace 能取回；匹配不到只留会话 id', () => {
    service.monitor.start({
      id: 'toolu_rep',
      sessionId: 's1',
      scope: 'main',
      tool: 'Bash',
      summary: 'cosyee-evolve report --point exec_issue --target tool:request_compaction --what "文档说明与实际不符" --evidence 证据',
      startedAt: now,
    });
    const issue = service.reportIssue({ point: 'exec_issue', fields: { target: 'tool:request_compaction', what: '文档说明与实际不符', evidence: '证据' }, sessionId: 's1' })!;
    expect(issue.anchor).toEqual({ sessionId: 's1', toolUseId: 'toolu_rep', source: 'monitor' });
    service.monitor.end('toolu_rep', 'ok');
    const t = service.traceIssue(issue.id)!;
    expect(t.anchored).toBe(true);
    expect(t.sections[0]!.lines.some((l) => l.anchor && l.text.includes('report --point exec_issue'))).toBe(true);
    const bare = service.reportIssue({ point: 'exec_issue', fields: { target: 'tool:request_compaction', what: '另一个没有命令记录的问题', evidence: '证据' }, sessionId: 's1' })!;
    expect(bare.anchor).toEqual({ sessionId: 's1' });
    expect(service.traceIssue(bare.id)!.anchored).toBe(false);
    expect(service.traceIssue('nope')).toBeNull();
  });
});

describe('纳入成长名单与自装 skill 页脚区块', () => {
  const mkSkill = (root: string, name: string) => {
    const d = path.join(root, name);
    write(path.join(d, 'SKILL.md'), `---\nname: ${name}\n---\n\n# ${name}\n`);
    return { name, dir: d };
  };

  it('growth 名单读写：出厂默认 hello，用户层整体覆盖；页脚只在纳入且开关开启时渲染', () => {
    const changes: number[] = [];
    const svc = new EvolveService({
      dataHome: path.join(tmp, 'data2'),
      sourceMode: () => true,
      sourceRepo: () => repo,
      broadcast: () => {},
      now: () => now,
      onGrowthChange: () => changes.push(1),
      userSkills: () => [],
    });
    try {
      expect(svc.growthIncluded()).toEqual(['skill:cosyee:hello']);
      const footer = svc.growthFooter('skill:cosyee:hello')!;
      expect(footer.startsWith('## 上报\n\n下列情况发生时运行对应命令上报一次。')).toBe(true);
      expect(footer).toContain('{{W}} miss --query');
      expect(svc.growthFooter('skill:cosyee:browser')).toBeUndefined();

      expect(svc.setGrowthIncluded('skill:cosyee:hello', false)).toEqual([]);
      expect(changes).toHaveLength(1);
      expect(svc.growthFooter('skill:cosyee:hello')).toBeUndefined();
      const file = path.join(tmp, 'data2', 'evolve', 'growth', 'config.json');
      expect(JSON.parse(fs.readFileSync(file, 'utf8')).included).toEqual([]);
      // 状态没变不写、不回调
      expect(svc.setGrowthIncluded('skill:cosyee:hello', false)).toEqual([]);
      expect(changes).toHaveLength(1);

      expect(() => svc.setGrowthIncluded('skill:cosyee:nope', true)).toThrow('不能纳入');
      expect(() => svc.setGrowthIncluded('skill:user:ghost', true)).toThrow('不能纳入');
      expect(svc.setGrowthIncluded('skill:cosyee:hello', true)).toEqual(['skill:cosyee:hello']);
      svc.setEnabled(false);
      expect(svc.growthFooter('skill:cosyee:hello')).toBeUndefined();
    } finally {
      void svc.close();
    }
  });

  it('自装 skill：纳入后写区块（内容为用户层声明渲染的「上报」一节），取消纳入或关开关时移除；重复同步不写盘', () => {
    const skillsRoot = path.join(tmp, 'claude', 'skills');
    const mine = mkSkill(skillsRoot, 'mine');
    const other = mkSkill(skillsRoot, 'other');
    const data = path.join(tmp, 'data3');
    write(
      path.join(data, 'evolve', 'growth', 'skill__user__mine', 'points.json'),
      JSON.stringify({
        points: [{ id: 'mine.miss', trigger: '没找到', fields: [{ name: 'q', required: true, validator: 'non_empty' }], dedupe: ['q'], footer: '没找到时：运行 `mine-cli miss`。' }],
      }),
    );
    const svc = new EvolveService({
      dataHome: data,
      sourceMode: () => true,
      sourceRepo: () => repo,
      broadcast: () => {},
      now: () => now,
      userSkills: () => [mine, other],
    });
    const md = (s: { dir: string }) => fs.readFileSync(path.join(s.dir, 'SKILL.md'), 'utf8');
    const origMine = md(mine);
    try {
      expect(svc.syncUserSkillBlocks()).toEqual([]);
      expect(svc.isGrowthCandidate('skill:user:mine')).toBe(true);
      svc.setGrowthIncluded('skill:user:mine', true);
      expect(svc.syncUserSkillBlocks()).toEqual([path.join(mine.dir, 'SKILL.md')]);
      expect(md(mine)).toBe(
        `${origMine}\n<!-- cosyee-evolve:begin -->\n## 上报\n\n下列情况发生时运行对应命令上报一次。上报不算修改文件，只读任务也要执行；没发生就不报。\n\n- 没找到时：运行 \`mine-cli miss\`。\n<!-- cosyee-evolve:end -->\n`,
      );
      expect(md(other)).not.toContain('cosyee-evolve:begin');
      expect(svc.syncUserSkillBlocks()).toEqual([]);

      svc.setEnabled(false);
      expect(svc.syncUserSkillBlocks()).toEqual([path.join(mine.dir, 'SKILL.md')]);
      expect(md(mine)).toBe(origMine);
      svc.setEnabled(true);
      svc.syncUserSkillBlocks();
      expect(md(mine)).toContain('cosyee-evolve:begin');

      svc.setGrowthIncluded('skill:user:mine', false);
      svc.syncUserSkillBlocks();
      expect(md(mine)).toBe(origMine);
    } finally {
      void svc.close();
    }
  });
});

describe('面板接口数据：skills / growth overview / promote growth', () => {
  const DAY = 86_400_000;
  const pad = (n: number) => String(n).padStart(2, '0');
  const dayName = (t: number) => {
    const d = new Date(t);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };
  let home: string;
  let prevHome: string | undefined;
  beforeEach(() => {
    home = path.join(tmp, 'cosyee-home');
    fs.mkdirSync(home, { recursive: true });
    prevHome = process.env.COSYEE_HOME;
    process.env.COSYEE_HOME = home;
  });
  afterEach(() => {
    if (prevHome === undefined) delete process.env.COSYEE_HOME;
    else process.env.COSYEE_HOME = prevHome;
  });

  it('listSkillRows：内置在前、自装在后，带纳入状态、可纳入与未处理问题数', () => {
    const d = path.join(tmp, '.agents', 'skills', 'mine');
    write(path.join(d, 'SKILL.md'), '---\nname: mine\n---\n\n# mine\n');
    const svc = new EvolveService({ dataHome, sourceMode: () => true, sourceRepo: () => repo, broadcast: () => {}, now: () => now });
    try {
      svc.issues.report({ target: 'skill:cosyee:browser', point: 'exec_issue', title: '浏览器问题' });
      const rows = svc.listSkillRows();
      const names = rows.map((r) => r.name);
      expect(rows.find((r) => r.target === 'skill:cosyee:hello')).toMatchObject({ kind: 'builtin', included: true, candidate: true });
      expect(rows.find((r) => r.target === 'skill:cosyee:browser')).toMatchObject({ kind: 'builtin', included: false, openIssues: 1 });
      expect(names).toContain('evolve');
      const firstUser = rows.findIndex((r) => r.kind === 'user');
      expect(firstUser).toBeGreaterThan(0);
      expect(rows.slice(firstUser)).toEqual([expect.objectContaining({ kind: 'user', target: 'skill:user:mine', candidate: true })]);
      const builtin = rows.filter((r) => r.kind === 'builtin').map((r) => r.name);
      expect(builtin).toEqual([...builtin].sort((a, b) => a.localeCompare(b)));
      expect(new Set(rows.map((r) => r.target)).size).toBe(rows.length);
    } finally {
      void svc.close();
    }
  });

  it('growthOverview：上报点 7/30 天命中与使用、trace 来源、经验库有效/过期与 top、知识库覆盖标记', () => {
    // 用户层声明：toolkit 一个点，纳入成长
    write(
      path.join(dataHome, 'evolve', 'growth', 'skill__cosyee__toolkit', 'points.json'),
      JSON.stringify({ points: [{ id: 'toolkit.gap', trigger: '工具缺口', fields: [{ name: 'q', required: true, validator: 'non_empty' }], dedupe: ['q'], footer: '缺口时上报。' }] }),
    );
    service.setGrowthIncluded('skill:cosyee:toolkit', true);
    // toolkit trace：窗口内 2 行（1 行 3 天前、1 行 20 天前）+ 40 天前 1 行
    const trace = (t: number, n: number) =>
      write(path.join(home, 'trace', 'toolkit', `${dayName(t)}.jsonl`), Array.from({ length: n }, () => JSON.stringify({ at: t, skill: 'toolkit', cmd: 'x', rc: 0, ms: 1 })).join('\n') + '\n');
    trace(now - 3 * DAY, 1);
    trace(now - 20 * DAY, 1);
    trace(now - 40 * DAY, 1);
    // 命中：1 次 3 天前、1 次 20 天前
    now -= 20 * DAY;
    service.reportIssue({ point: 'toolkit.gap', fields: { q: '旧缺口' } });
    now += 17 * DAY;
    service.reportIssue({ point: 'toolkit.gap', fields: { q: '新缺口' } });
    now += 3 * DAY;
    // hello 使用：1 次 hello 查询
    service.helloEvents.append({ wsKey: 'ws1', cmd: 'read', leaves: [], paths: [], hit: true });
    // 经验库：1 有效（score 3）、1 有效（score 1）、1 过期
    write(
      path.join(home, 'notes', 'toolkit', 'example.com.json'),
      JSON.stringify({
        object: 'example.com',
        items: [
          { id: 'a', type: 'tip', steps: ['先登录'], ok: 3, fail: 0, score: 3, verifiedAt: now - DAY },
          { id: 'b', type: 'tip', steps: ['再点击'], ok: 1, fail: 0, score: 1, verifiedAt: now - 2 * DAY },
          { id: 'c', type: 'tip', steps: ['旧的'], ok: 1, fail: 0, score: 1, verifiedAt: now - 61 * DAY },
        ],
      }),
    );
    // 知识库：用户层改了 hello 的 points.json（与出厂不同）
    write(path.join(dataHome, 'evolve', 'growth', 'skill__cosyee__hello', 'points.json'), '{"points":[]}');

    const ov = service.growthOverview();
    const gap = ov.points.find((p) => p.point === 'toolkit.gap')!;
    expect(gap).toMatchObject({ target: 'skill:cosyee:toolkit', hits7: 1, hits30: 2, uses7: 1, uses30: 2, usesFrom: 'trace', rate30: 1 });
    expect(ov.points.some((p) => p.point === 'exec_issue' || p.point.startsWith('sys.'))).toBe(false);
    const hello = ov.points.filter((p) => p.target === 'skill:cosyee:hello');
    for (const p of hello) expect(p.usesFrom).toBe('hello');
    const note = ov.notes.find((n) => n.object === 'example.com')!;
    expect(note).toMatchObject({ skill: 'toolkit', valid: 2, expired: 1 });
    expect(note.top.map((t) => t.score)).toEqual([3, 1]);
    expect(note.top[0]!.text).toContain('先登录');
    const k = ov.knowledge.find((e) => e.target === 'skill:cosyee:hello')!;
    expect(k.files.find((f) => f.name === 'points.json')).toMatchObject({ user: true, differs: true });
    expect(ov.sourceMode).toBe(true);
  });

  it('growthOverview：没有 trace 日志的对象 usesFrom=none、uses 为 0、rate30 为 null', () => {
    write(
      path.join(dataHome, 'evolve', 'growth', 'skill__cosyee__video', 'points.json'),
      JSON.stringify({ points: [{ id: 'video.gap', trigger: 't', fields: [{ name: 'q', required: true, validator: 'non_empty' }], dedupe: ['q'], footer: 'f' }] }),
    );
    service.setGrowthIncluded('skill:cosyee:video', true);
    const p = service.growthOverview().points.find((x) => x.point === 'video.gap')!;
    expect(p).toMatchObject({ uses7: 0, uses30: 0, usesFrom: 'none', rate30: null });
  });

  it('promoteGrowth：非法文件名、路径穿越、非源码模式拒绝；合法时写入出厂并重载声明', () => {
    const user = (rel: string, text: string) => write(path.join(dataHome, 'evolve', 'growth', ...rel.split('/')), text);
    const factory = (rel: string) => path.join(repo, 'server', 'src', 'evolve', 'growth', ...rel.split('/'));
    user('skill__cosyee__hello/points.json', '{"points":[]}');
    user('skill__cosyee__hello/other.json', '{}');
    expect(() => service.promoteGrowth('skill__cosyee__hello/other.json')).toThrow(/只能回写/);
    expect(() => service.promoteGrowth('skill__cosyee__hello/../points.json')).toThrow();
    expect(() => service.promoteGrowth('../skill__cosyee__hello/points.json')).toThrow();
    expect(() => service.promoteGrowth('..\\x\\points.json')).toThrow();
    expect(() => service.promoteGrowth('plain/points.json')).toThrow(/不是对象目录/);
    expect(() => service.promoteGrowth('skill__cosyee__hello')).toThrow();
    expect(() => service.promoteGrowth('skill__cosyee__browser/points.json')).toThrow(/没有这个文件/);

    let reloaded = 0;
    const svc2 = new EvolveService({ dataHome, sourceMode: () => true, sourceRepo: () => repo, broadcast: () => {}, now: () => now, onGrowthChange: () => reloaded++ });
    try {
      svc2.promoteGrowth('skill__cosyee__hello/points.json');
      expect(fs.readFileSync(factory('skill__cosyee__hello/points.json'), 'utf8')).toBe('{"points":[]}');
      expect(reloaded).toBe(1);
    } finally {
      void svc2.close();
    }

    const svc3 = new EvolveService({ dataHome, sourceMode: () => false, sourceRepo: () => null, broadcast: () => {}, now: () => now });
    try {
      setSourceRepo(null);
      expect(() => svc3.promoteGrowth('skill__cosyee__hello/points.json')).toThrow(/仅源码模式/);
    } finally {
      setSourceRepo(repo);
      void svc3.close();
    }
  });
});
