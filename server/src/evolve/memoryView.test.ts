import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { encodeCwd } from '../engine/shared/pathIds.js';
import { MEMORY_INBOX_COUNT_THRESHOLD, MEMORY_INBOX_STALE_DAYS, markCurated } from './memoryScan.js';
import { buildMemoryView, extractMemoryLinks, parseMemoryFrontmatter } from './memoryView.js';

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
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'evolve-memview-'));
  claudeHomeDir = path.join(tmp, 'claude');
  subagentRootDir = path.join(tmp, 'subagents');
  stateFile = path.join(tmp, 'data', 'evolve', 'memory-state.json');

  prevClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
  prevSubagentDir = process.env.COSYEE_SUBAGENT_ACCOUNTS_DIR;
  process.env.CLAUDE_CONFIG_DIR = claudeHomeDir;
  process.env.COSYEE_SUBAGENT_ACCOUNTS_DIR = subagentRootDir;
});

afterEach(() => {
  if (prevClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = prevClaudeConfigDir;
  if (prevSubagentDir === undefined) delete process.env.COSYEE_SUBAGENT_ACCOUNTS_DIR;
  else process.env.COSYEE_SUBAGENT_ACCOUNTS_DIR = prevSubagentDir;
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('parseMemoryFrontmatter 与 extractMemoryLinks', () => {
  it('解析 metadata.type、顶层 type、带引号字段、CRLF 以及无 frontmatter', () => {
    const withMeta = [
      '---',
      'name: "用户偏好"',
      "description: '简洁输出'",
      'metadata:',
      '  type: feedback',
      '---',
      '',
      '不要写长篇大论。',
    ].join('\r\n');
    expect(parseMemoryFrontmatter(withMeta)).toEqual({
      name: '用户偏好',
      description: '简洁输出',
      type: 'feedback',
      body: '不要写长篇大论。',
    });

    const withTopType = '---\nname: 背景\ntype: project\n---\n正文内容\n';
    expect(parseMemoryFrontmatter(withTopType)).toEqual({
      name: '背景',
      description: '',
      type: 'project',
      body: '正文内容\n',
    });

    const noFm = '# 标题\n纯正文\n';
    expect(parseMemoryFrontmatter(noFm)).toEqual({
      name: '',
      description: '',
      type: '',
      body: noFm,
    });
  });

  it('从 MEMORY.md 提取相对 .md 链接，忽略外链/绝对路径并去掉 ./ 与锚点', () => {
    const md = [
      '- [A](./a.md)',
      '- [B](sub/b.md#sec "title")',
      '- [Dup](a.md)',
      '- [Web](https://example.com/a.md)',
      '- [Abs](/etc/a.md)',
      '- [Img](pic.png)',
    ].join('\n');
    expect(extractMemoryLinks(md)).toEqual(['a.md', 'sub/b.md']);
  });
});

describe('buildMemoryView', () => {
  it('解析 frontmatter、indexed / danglingLinks、unorganized 与空目录过滤', () => {
    const wsActive = path.join(tmp, 'ws-active');
    const wsEmpty = path.join(tmp, 'ws-empty');
    const wsNoMem = path.join(tmp, 'ws-no-mem');
    fs.mkdirSync(wsActive, { recursive: true });
    fs.mkdirSync(wsEmpty, { recursive: true });
    fs.mkdirSync(wsNoMem, { recursive: true });
    fs.mkdirSync(mainMemoryDir(wsEmpty), { recursive: true });

    const curatedAt = 1_700_000_000_000;
    markCurated(stateFile, encodeCwd(wsActive), curatedAt);

    const mainDir = mainMemoryDir(wsActive);
    const indexText = [
      '# Index',
      '- [已整理](old.md)',
      '- [嵌套](nested/fresh.md)',
      '- [悬空](missing.md)',
      '- [外链](https://example.com/nope.md)',
    ].join('\n');
    writeWithMtime(path.join(mainDir, 'MEMORY.md'), indexText, curatedAt + 1000);
    writeWithMtime(
      path.join(mainDir, 'old.md'),
      '---\nname: 旧记忆\ndescription: 描述\ntype: user\n---\n\n旧正文',
      curatedAt - 5000,
    );
    writeWithMtime(
      path.join(mainDir, 'nested', 'fresh.md'),
      '---\nname: 新记忆\nmetadata:\n  type: reference\n---\n\n新正文内容',
      curatedAt + 5000,
    );
    writeWithMtime(path.join(mainDir, 'unindexed.md'), '没有 frontmatter', curatedAt + 8000);

    // 委派账号目录：无 MEMORY.md
    writeWithMtime(path.join(subMemoryDir('acc1', wsActive), 'sub.md'), '委派记忆', curatedAt + 9000);

    const view = buildMemoryView({
      workspaces: () => [
        { path: wsActive, name: 'ws-active' },
        { path: wsEmpty, name: 'ws-empty' },
        { path: wsNoMem, name: 'ws-no-mem' },
      ],
      stateFile,
    });

    expect(view.thresholds).toEqual({
      count: MEMORY_INBOX_COUNT_THRESHOLD,
      days: MEMORY_INBOX_STALE_DAYS,
    });
    // wsNoMem 无 memory 目录被排除；wsEmpty 有空目录被保留
    expect(view.workspaces.map((w) => w.name)).toEqual(['ws-active', 'ws-empty']);

    const emptyWs = view.workspaces[1]!;
    expect(emptyWs).toMatchObject({
      wsKey: encodeCwd(wsEmpty),
      lastCuratedAt: null,
      unorganized: 0,
      entries: [],
    });
    expect(emptyWs.dirs).toEqual([
      { account: 'main', path: mainMemoryDir(wsEmpty), index: null, danglingLinks: [] },
    ]);

    const activeWs = view.workspaces[0]!;
    expect(activeWs.wsKey).toBe(encodeCwd(wsActive));
    expect(activeWs.lastCuratedAt).toBe(curatedAt);
    expect(activeWs.unorganized).toBe(3); // nested/fresh.md, unindexed.md, acc1/sub.md

    expect(activeWs.dirs).toEqual([
      { account: 'main', path: mainDir, index: indexText, danglingLinks: ['missing.md'] },
      { account: 'acc1', path: subMemoryDir('acc1', wsActive), index: null, danglingLinks: [] },
    ]);

    const byKey = new Map(activeWs.entries.map((e) => [`${e.account}:${e.file}`, e]));
    expect(byKey.get('main:old.md')).toMatchObject({
      name: '旧记忆',
      description: '描述',
      type: 'user',
      body: '旧正文',
      chars: 3,
      unorganized: false,
      indexed: true,
    });
    expect(byKey.get('main:nested/fresh.md')).toMatchObject({
      name: '新记忆',
      type: 'reference',
      body: '新正文内容',
      chars: 5,
      unorganized: true,
      indexed: true,
    });
    expect(byKey.get('main:unindexed.md')).toMatchObject({
      name: '',
      description: '',
      type: '',
      body: '没有 frontmatter',
      unorganized: true,
      indexed: false,
    });
    expect(byKey.get('acc1:sub.md')).toMatchObject({
      account: 'acc1',
      file: 'sub.md',
      body: '委派记忆',
      unorganized: true,
      indexed: false,
    });
  });

  it('同 git-common-dir 的 worktree 归并到主仓库并取最大 lastCuratedAt', () => {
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
    if (git(['worktree', 'add', '-b', 'wt-view', wtRepo], mainRepo).status !== 0) return;

    const t1 = 1_700_000_000_000;
    const t2 = t1 + 10_000;
    markCurated(stateFile, encodeCwd(mainRepo), t1);
    markCurated(stateFile, encodeCwd(wtRepo), t2);

    writeWithMtime(path.join(mainMemoryDir(mainRepo), 'm.md'), 'main note', t1 + 5000); // <= t2 → organized
    writeWithMtime(path.join(mainMemoryDir(wtRepo), 'w.md'), 'wt note', t2 + 5000); // > t2 → unorganized

    const view = buildMemoryView({
      workspaces: () => [
        { path: wtRepo, name: 'git-wt' },
        { path: mainRepo, name: 'git-main' },
      ],
      stateFile,
    });

    expect(view.workspaces).toHaveLength(1);
    const ws = view.workspaces[0]!;
    expect(ws.wsKey).toBe(encodeCwd(mainRepo));
    expect(ws.name).toBe('git-main');
    expect(ws.lastCuratedAt).toBe(t2);
    expect(ws.unorganized).toBe(1);
    expect(ws.entries.find((e) => e.file === 'm.md')?.unorganized).toBe(false);
    expect(ws.entries.find((e) => e.file === 'w.md')?.unorganized).toBe(true);
  });
});
