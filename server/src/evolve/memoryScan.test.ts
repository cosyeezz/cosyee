import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { encodeCwd } from '../engine/shared/pathIds.js';
import type { IssueReport } from './issues.js';
import {
  MEMORY_INBOX_COUNT_THRESHOLD,
  MEMORY_INBOX_STALE_DAYS,
  markCurated,
  scanMemoryInbox,
} from './memoryScan.js';
import { setWorkspaceSource } from './roots.js';
import { EvolveService } from './service.js';

const DAY_MS = 24 * 60 * 60_000;

let tmp: string;
let claudeHomeDir: string;
let subagentRootDir: string;
let stateFile: string;
let prevClaudeConfigDir: string | undefined;
let prevSubagentDir: string | undefined;

const writeWithMtime = (file: string, content: string, mtimeMs: number): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
  const sec = mtimeMs / 1000;
  fs.utimesSync(file, sec, sec);
};

const mainMemoryDir = (wsPath: string): string =>
  path.join(claudeHomeDir, 'projects', encodeCwd(wsPath), 'memory');

const subMemoryDir = (acct: string, wsPath: string): string =>
  path.join(subagentRootDir, acct, 'projects', encodeCwd(wsPath), 'memory');

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'evolve-memscan-'));
  claudeHomeDir = path.join(tmp, 'claude');
  subagentRootDir = path.join(tmp, 'subagents');
  stateFile = path.join(tmp, 'data', 'evolve', 'memory-state.json');

  prevClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
  prevSubagentDir = process.env.COSYEE_SUBAGENT_ACCOUNTS_DIR;
  process.env.CLAUDE_CONFIG_DIR = claudeHomeDir;
  process.env.COSYEE_SUBAGENT_ACCOUNTS_DIR = subagentRootDir;
});

afterEach(() => {
  setWorkspaceSource(null);
  if (prevClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = prevClaudeConfigDir;
  if (prevSubagentDir === undefined) delete process.env.COSYEE_SUBAGENT_ACCOUNTS_DIR;
  else process.env.COSYEE_SUBAGENT_ACCOUNTS_DIR = prevSubagentDir;
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('scanMemoryInbox', () => {
  it('从未整理过时 ≥1 条即上报，且排除 MEMORY.md', () => {
    const ws = path.join(tmp, 'ws-plain');
    fs.mkdirSync(ws, { recursive: true });
    const now = 1_700_000_000_000;

    // 只有 MEMORY.md 时不上报
    writeWithMtime(path.join(mainMemoryDir(ws), 'MEMORY.md'), '- index\n', now - 1000);
    const reports: IssueReport[] = [];
    scanMemoryInbox({
      workspaces: () => [{ path: ws, name: 'ws-plain' }],
      stateFile,
      now: () => now,
      report: (r) => reports.push(r),
    });
    expect(reports).toEqual([]);

    // 新增一条普通 .md 后触发上报，且不把 MEMORY.md 算进去
    writeWithMtime(path.join(mainMemoryDir(ws), 'pref.md'), '简洁中文\n', now - 500);
    scanMemoryInbox({
      workspaces: () => [{ path: ws, name: 'ws-plain' }],
      stateFile,
      now: () => now,
      report: (r) => reports.push(r),
    });

    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      target: `memory:${encodeCwd(ws)}`,
      point: 'sys.memory_backlog',
      layer: 'text',
      severe: false,
      title: '记忆收件箱有 1 条未整理',
      suggestion: '运行 /cosyee:evolve 整理分流',
    });
    expect(reports[0]!.evidence?.note).toContain('pref.md');
    expect(reports[0]!.evidence?.note).not.toContain('MEMORY.md');
  });

  it('阈值 10 条：距上次整理不足 14 天时，9 条不上报、10 条上报', () => {
    const ws = path.join(tmp, 'ws-count');
    fs.mkdirSync(ws, { recursive: true });
    const curatedAt = 1_700_000_000_000;
    const now = curatedAt + DAY_MS;
    markCurated(stateFile, encodeCwd(ws), curatedAt);

    for (let i = 1; i < MEMORY_INBOX_COUNT_THRESHOLD; i++) {
      writeWithMtime(path.join(mainMemoryDir(ws), `item-${String(i).padStart(2, '0')}.md`), 'note\n', curatedAt + i * 1000);
    }

    const reports: IssueReport[] = [];
    scanMemoryInbox({
      workspaces: () => [{ path: ws, name: 'ws-count' }],
      stateFile,
      now: () => now,
      report: (r) => reports.push(r),
    });
    expect(reports).toEqual([]);

    // 补到 10 条 → 上报
    writeWithMtime(
      path.join(mainMemoryDir(ws), `item-${String(MEMORY_INBOX_COUNT_THRESHOLD).padStart(2, '0')}.md`),
      'note\n',
      curatedAt + 20_000,
    );
    scanMemoryInbox({
      workspaces: () => [{ path: ws, name: 'ws-count' }],
      stateFile,
      now: () => now,
      report: (r) => reports.push(r),
    });

    expect(reports).toHaveLength(1);
    expect(reports[0]!.title).toBe(`记忆收件箱有 ${MEMORY_INBOX_COUNT_THRESHOLD} 条未整理`);
    expect(reports[0]!.evidence?.note).toContain('item-01.md');
    expect(reports[0]!.evidence?.note).toContain(`共 ${MEMORY_INBOX_COUNT_THRESHOLD} 条`);
  });

  it('阈值 14 天：距上次整理满 14 天且 ≥1 条未整理时上报，不足 14 天不上报，0 条不上报', () => {
    const ws = path.join(tmp, 'ws-stale');
    fs.mkdirSync(ws, { recursive: true });
    const curatedAt = 1_700_000_000_000;
    markCurated(stateFile, encodeCwd(ws), curatedAt);

    // 只有旧文件（mtime <= curatedAt）：即使超过 14 天也不上报
    writeWithMtime(path.join(mainMemoryDir(ws), 'old-before.md'), 'old\n', curatedAt - 10_000);
    writeWithMtime(path.join(mainMemoryDir(ws), 'old-equal.md'), 'old\n', curatedAt);

    const reports: IssueReport[] = [];
    scanMemoryInbox({
      workspaces: () => [{ path: ws, name: 'ws-stale' }],
      stateFile,
      now: () => curatedAt + MEMORY_INBOX_STALE_DAYS * DAY_MS,
      report: (r) => reports.push(r),
    });
    expect(reports).toEqual([]);

    // 写入 1 条新文件（mtime > curatedAt）
    writeWithMtime(path.join(mainMemoryDir(ws), 'fresh.md'), 'new\n', curatedAt + 5_000);

    // 13 天（不足 14 天）→ 不上报
    scanMemoryInbox({
      workspaces: () => [{ path: ws, name: 'ws-stale' }],
      stateFile,
      now: () => curatedAt + (MEMORY_INBOX_STALE_DAYS - 1) * DAY_MS,
      report: (r) => reports.push(r),
    });
    expect(reports).toEqual([]);

    // 满 14 天 → 上报，且只计 fresh.md（不计 old-before.md / old-equal.md）
    scanMemoryInbox({
      workspaces: () => [{ path: ws, name: 'ws-stale' }],
      stateFile,
      now: () => curatedAt + MEMORY_INBOX_STALE_DAYS * DAY_MS,
      report: (r) => reports.push(r),
    });
    expect(reports).toHaveLength(1);
    expect(reports[0]!.title).toBe('记忆收件箱有 1 条未整理');
    expect(reports[0]!.evidence?.note).toContain('fresh.md');
    expect(reports[0]!.evidence?.note).not.toContain('old-before.md');
    expect(reports[0]!.evidence?.note).not.toContain('old-equal.md');
  });

  it('委派账号目录条目与主账号合并计数', () => {
    const ws = path.join(tmp, 'ws-sub');
    fs.mkdirSync(ws, { recursive: true });
    const curatedAt = 1_700_000_000_000;
    const now = curatedAt + DAY_MS;
    markCurated(stateFile, encodeCwd(ws), curatedAt);

    // 主账号 6 条 + 委派账号 acc1 4 条 = 10 条
    for (let i = 1; i <= 6; i++) {
      writeWithMtime(path.join(mainMemoryDir(ws), `m${i}.md`), 'main\n', curatedAt + i * 1000);
    }
    for (let i = 1; i <= 4; i++) {
      writeWithMtime(path.join(subMemoryDir('acc1', ws), `s${i}.md`), 'sub\n', curatedAt + i * 1000);
    }
    // 委派账号的 MEMORY.md 也不计
    writeWithMtime(path.join(subMemoryDir('acc1', ws), 'MEMORY.md'), '- idx\n', curatedAt + 9999);

    const reports: IssueReport[] = [];
    scanMemoryInbox({
      workspaces: () => [{ path: ws, name: 'ws-sub' }],
      stateFile,
      now: () => now,
      report: (r) => reports.push(r),
    });

    expect(reports).toHaveLength(1);
    expect(reports[0]!.target).toBe(`memory:${encodeCwd(ws)}`);
    expect(reports[0]!.title).toBe('记忆收件箱有 10 条未整理');
    expect(reports[0]!.evidence?.note).toContain('acc1/s1.md');
  });

  it('同 git-common-dir 的 worktree 归并为一个问题并使用主仓库 wsKey', () => {
    const mainRepo = path.join(tmp, 'git-main');
    const wtRepo = path.join(tmp, 'git-wt');
    fs.mkdirSync(mainRepo, { recursive: true });
    const git = (args: string[], cwd: string) =>
      spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
    if (git(['init'], mainRepo).status !== 0) return;
    git(['config', 'user.email', 'test@example.com'], mainRepo);
    git(['config', 'user.name', 'Test'], mainRepo);
    fs.writeFileSync(path.join(mainRepo, 'README.md'), 'hi\n');
    git(['add', 'README.md'], mainRepo);
    if (git(['commit', '-m', 'init'], mainRepo).status !== 0) return;
    if (git(['worktree', 'add', '-b', 'wt-scan', wtRepo], mainRepo).status !== 0) return;

    const curatedAt = 1_700_000_000_000;
    const now = curatedAt + DAY_MS;
    markCurated(stateFile, encodeCwd(mainRepo), curatedAt);

    // 主仓库 6 条 + worktree 4 条 = 10 条
    for (let i = 1; i <= 6; i++) {
      writeWithMtime(path.join(mainMemoryDir(mainRepo), `main-${i}.md`), 'main\n', curatedAt + i * 1000);
    }
    for (let i = 1; i <= 4; i++) {
      writeWithMtime(path.join(mainMemoryDir(wtRepo), `wt-${i}.md`), 'wt\n', curatedAt + i * 1000);
    }

    const reports: IssueReport[] = [];
    // 故意把 worktree 排在主仓库前面，验证仍取主仓库的 wsKey
    scanMemoryInbox({
      workspaces: () => [
        { path: wtRepo, name: 'git-wt' },
        { path: mainRepo, name: 'git-main' },
      ],
      stateFile,
      now: () => now,
      report: (r) => reports.push(r),
    });

    expect(reports).toHaveLength(1);
    expect(reports[0]!.target).toBe(`memory:${encodeCwd(mainRepo)}`);
    expect(reports[0]!.title).toBe('记忆收件箱有 10 条未整理');
  });

  it('EvolveService 仅在 enabled 时启动扫描，并在构造时立即执行一次', async () => {
    const ws = path.join(tmp, 'ws-svc');
    fs.mkdirSync(ws, { recursive: true });
    const now = 1_700_000_000_000;
    writeWithMtime(path.join(mainMemoryDir(ws), 'note.md'), 'hello\n', now - 1000);
    setWorkspaceSource(() => [{ path: ws, name: 'ws-svc' }]);

    const dataOff = path.join(tmp, 'data-off');
    const svcOff = new EvolveService({
      dataHome: dataOff,
      sourceMode: () => false,
      broadcast: () => {},
      now: () => now,
      initialEnabled: false,
    });
    try {
      expect(svcOff.issues.list()).toEqual([]);
    } finally {
      await svcOff.close();
    }

    const dataOn = path.join(tmp, 'data-on');
    const svcOn = new EvolveService({
      dataHome: dataOn,
      sourceMode: () => false,
      broadcast: () => {},
      now: () => now,
      initialEnabled: true,
    });
    try {
      const list = svcOn.issues.list();
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({
        target: `memory:${encodeCwd(ws)}`,
        point: 'sys.memory_backlog',
        layer: 'text',
        severe: false,
        title: '记忆收件箱有 1 条未整理',
      });
    } finally {
      await svcOn.close();
    }
  });
});
