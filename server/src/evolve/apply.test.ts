import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EvolveChange, EvolveIssue } from '@cosyee/shared';
import { setSourceRepo } from '../skillAssets.js';
import { encodeCwd } from '../paths.js';
import {
  EvolveValidationError,
  applyChanges,
  listChanges,
  listForCli,
  mergeUpstream,
  promote,
  computeVerdict,
  readFileInfo,
  recordRegression,
  recordReplay,
  revertChange,
  updateChangeVerdicts,
} from './apply.js';
import { IssueStore } from './issues.js';
import { readCurated } from './memoryScan.js';
import {
  GLOBAL_LIMIT,
  HELLO_INDEX_LIMIT,
  HELLO_LEAF_LIMIT,
  memoryDirs,
  resolveEvolveFile,
  setWorkspaceSource,
  workspaceByKey,
} from './roots.js';
import { builtinTargets, isBuiltinTarget, targetFiles, targetLabel, targetOfFile } from './targets.js';
import { pendingUpstream, setUserAssetsRoot, syncUserAssets } from './userAssets.js';

let tmp: string;
let repo: string;
let assetsRoot: string;
let changesDir: string;
let issuesFile: string;
let issues: IssueStore;
let now: number;

const write = (file: string, content: string | Buffer): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};

const factoryFile = (dir: string, rel: string): string =>
  path.join(repo, 'server', 'src', dir, 'assets', ...rel.split('/'));

const userFile = (file: string): string => path.join(assetsRoot, ...file.split('/'));

const hasPython = (() => {
  const r = spawnSync('python', ['--version'], { stdio: 'ignore', windowsHide: true });
  if (!r.error && r.status === 0) return true;
  const r3 = spawnSync('python3', ['--version'], { stdio: 'ignore', windowsHide: true });
  return !r3.error && r3.status === 0;
})();

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'evolve-apply-'));
  repo = path.join(tmp, 'repo');
  assetsRoot = path.join(tmp, 'data', 'assets');
  changesDir = path.join(tmp, 'data', 'evolve', 'changes');
  issuesFile = path.join(tmp, 'data', 'evolve', 'issues.json');
  now = 1_700_000_000_000;

  // 最小假源码仓库
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  write(factoryFile('evolve', 'SKILL.md'), '# Evolve\nDo not optimize self.\n');
  write(factoryFile('browser', 'SKILL.md'), '# Browser\nUse browser wrapper to inspect pages.\n');
  write(factoryFile('browser', 'scripts/helper.mjs'), 'export const x = 1;\n');
  write(factoryFile('video', 'SKILL.md'), '# Video\nInspect videos safely.\n');
  write(factoryFile('video', 'scripts/parse.py'), 'def ok():\n    return 1\n');
  write(factoryFile('twofa', 'SKILL.md'), '# 2FA\nRead TOTP codes.\n');
  write(factoryFile('delegateProbe', 'SKILL.md'), '# Probe\nProbe startup cost.\n');
  write(
    factoryFile('delegate', 'prompts/agents/research.md'),
    'You investigate and report back; you change nothing.\nRead files directly when you know the path.\n',
  );
  write(factoryFile('delegate', 'prompts/guidance.md'), '<!-- section: main -->\nUse mcp__cosyee__delegate.\n');
  write(factoryFile('delegate', 'prompts/role.md'), 'You are a subagent.\n');
  write(factoryFile('delegate', 'prompts/system-notes.md'), 'Notes:\n- Keep replies concise.\n');
  write(factoryFile('delegate', 'prompts/progress.md'), 'Progress template.\n');
  write(factoryFile('delegate', 'tools.json'), '{}\n');
  write(
    factoryFile('delegate', 'config.json'),
    JSON.stringify(
      {
        delegate: { warnAfterMs: 600_000, warnTokens: 500_000, maxJobMs: 7_200_000 },
        monitor: { slowCallMs: 300_000, severeCallMs: 600_000, repeatCount: 3 },
        issues: { threshold: 5, archiveDays: 30 },
      },
      null,
      2,
    ) + '\n',
  );

  setSourceRepo(repo);
  setUserAssetsRoot(assetsRoot);
  for (const d of ['browser', 'video', 'twofa', 'delegateProbe', 'evolve', 'delegate']) syncUserAssets(d);

  issues = new IssueStore({
    file: issuesFile,
    config: () => ({ threshold: 5, archiveDays: 30 }),
    now: () => now,
    isBuiltinTarget,
  });
});

afterEach(async () => {
  await issues.flush();
  setWorkspaceSource(null);
  setUserAssetsRoot(null);
  setSourceRepo(null);
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('targets 白名单与映射', () => {
  it('列出全部内置对象且排除 evolve 与校验器', () => {
    const all = builtinTargets();
    const ids = all.map((t) => t.target);
    expect(ids).toContain('skill:cosyee:browser');
    expect(ids).toContain('skill:cosyee:2fa');
    expect(ids).toContain('skill:cosyee:delegate-probe');
    expect(ids).toContain('skill:cosyee:ui-design');
    expect(ids).toContain('skill:cosyee:builtin-skill-creator');
    expect(ids).toContain('agent:research');
    expect(ids).toContain('agent:ui-review');
    expect(ids).toContain('delegate:guidance');
    expect(ids).toContain('delegate:progress');
    expect(ids).toContain('tool:delegate');
    expect(ids).not.toContain('tool:report_issue');
    expect(ids).toContain('config:delegate');
    expect(ids.some((id) => id.includes('evolve'))).toBe(false);

    expect(isBuiltinTarget('skill:cosyee:evolve')).toBe(false);
    expect(isBuiltinTarget('skill:cosyee:skill-evolve')).toBe(false);
    expect(isBuiltinTarget('skill:third:party')).toBe(false);
    expect(isBuiltinTarget('agent:custom')).toBe(false);
    expect(isBuiltinTarget('tool:Bash')).toBe(false);
  });

  it('targetOfFile 精确映射并拒绝 evolve、越权路径、二进制与未知文件', () => {
    write(userFile('browser/icon.bin'), Buffer.from([0, 1, 2, 3]));
    expect(targetOfFile('browser/SKILL.md')).toBe('skill:cosyee:browser');
    expect(targetOfFile('browser/icon.bin')).toBeNull();
    expect(targetOfFile('twofa/SKILL.md')).toBe('skill:cosyee:2fa');
    expect(targetOfFile('delegateProbe/SKILL.md')).toBe('skill:cosyee:delegate-probe');
    expect(targetOfFile('delegate/prompts/agents/research.md')).toBe('agent:research');
    expect(targetOfFile('delegate/prompts/agents/ui-review.md')).toBe('agent:ui-review');
    expect(targetOfFile('delegate/prompts/guidance.md')).toBe('delegate:guidance');
    expect(targetOfFile('delegate/prompts/role.md')).toBe('delegate:guidance');
    expect(targetOfFile('delegate/prompts/system-notes.md')).toBe('delegate:guidance');
    expect(targetOfFile('delegate/prompts/progress.md')).toBe('delegate:progress');
    expect(targetOfFile('delegate/tools.json')).toBe('tool:delegate');
    expect(targetOfFile('delegate/config.json')).toBe('config:delegate');

    expect(targetOfFile('evolve/SKILL.md')).toBeNull();
    expect(targetOfFile('delegate/prompts/agents/unknown.md')).toBeNull();
    expect(targetOfFile('delegate/unknown.md')).toBeNull();
    expect(targetOfFile('browser/../evolve/SKILL.md')).toBeNull();
    expect(targetOfFile('server/src/evolve/apply.ts')).toBeNull();
    expect(targetOfFile('.factory.json')).toBeNull();
    expect(targetFiles('skill:cosyee:browser')).toEqual(['browser/SKILL.md', 'browser/scripts/helper.mjs']);
  });
});

describe('listForCli', () => {
  it('返回未处理问题、目标文件预算信息与待合并出厂底稿', () => {
    issues.report({ target: 'agent:research', kind: 'slow_call', title: 'grep 过慢' });
    // 制造一个 browser 的出厂更新
    write(userFile('browser/SKILL.md'), '# Browser\nMy custom note.\n');
    write(factoryFile('browser', 'SKILL.md'), '# Browser\nUpdated upstream doc.\n');
    syncUserAssets('browser');

    const all = listForCli(issues);
    expect(all.issues).toHaveLength(1);
    expect(all.files.map((f) => f.file)).toEqual(['delegate/prompts/agents/research.md', 'browser/SKILL.md']);
    const browserInfo = all.files.find((f) => f.file === 'browser/SKILL.md')!;
    expect(browserInfo.upstream).toEqual({
      base: '# Browser\nUse browser wrapper to inspect pages.\n',
      next: '# Browser\nUpdated upstream doc.\n',
    });

    const filtered = listForCli(issues, 'agent:research');
    expect(filtered.issues).toHaveLength(1);
    expect(filtered.files.map((f) => f.file)).toEqual(['delegate/prompts/agents/research.md']);
    expect(() => listForCli(issues, 'skill:cosyee:evolve')).toThrow(EvolveValidationError);
  });
});

describe('applyChanges 校验与落盘', () => {
  it('合法 apply 原子写入文件、保存变更记录并把关联问题标为已解决', () => {
    const iss = issues.report({ target: 'agent:research', kind: 'slow_call', title: 'grep 太慢' });
    const file = 'delegate/prompts/agents/research.md';
    const before = fs.readFileSync(userFile(file), 'utf8');
    const after = before.replace('Read files directly', 'Read targeted files');

    const change = applyChanges(
      {
        files: [{ file, before, after }],
        reasons: ['避免全局扫描'],
        issueIds: [iss.id],
      },
      issues,
      { changesDir, now: () => now },
    );

    expect(change.id).toMatch(/^chg_[0-9a-f]{16}$/);
    expect(fs.readFileSync(userFile(file), 'utf8')).toBe(after);
    expect(issues.get(iss.id)).toMatchObject({ status: 'verifying', changeId: change.id });
    expect(change.verdict).toBe('pending');
    expect(listChanges(changesDir)).toEqual([change]);
  });

  it('超预算（字数或硬性规则数）被拒，文件不被修改', () => {
    const file = 'delegate/prompts/agents/research.md';
    const before = fs.readFileSync(userFile(file), 'utf8');
    const tooLong = `${before}${'x'.repeat(200)}\n`;

    expect(() =>
      applyChanges({ files: [{ file, before, after: tooLong }], reasons: ['长'], issueIds: [] }, issues, { changesDir }),
    ).toThrow(EvolveValidationError);
    expect(fs.readFileSync(userFile(file), 'utf8')).toBe(before);

    // 规则条数超过出厂 + 3 条（即便字数短）
    const manyRules = '必须 A\n不要 B\n禁止 C\n不得 D\n';
    expect(() =>
      applyChanges({ files: [{ file, before, after: manyRules }], reasons: ['规则多'], issueIds: [] }, issues, { changesDir }),
    ).toThrow(/硬性规则超出预算/);
    expect(fs.readFileSync(userFile(file), 'utf8')).toBe(before);
  });

  it('before 不一致被拒，且多文件原子校验失败时全部不写', () => {
    const f1 = 'browser/SKILL.md';
    const f2 = 'video/SKILL.md';
    const b1 = fs.readFileSync(userFile(f1), 'utf8');
    const b2 = fs.readFileSync(userFile(f2), 'utf8');

    expect(() =>
      applyChanges(
        {
          files: [
            { file: f1, before: b1, after: '# Browser\nUpdated.\n' },
            { file: f2, before: 'stale content', after: '# Video\nUpdated.\n' },
          ],
          reasons: ['test'],
          issueIds: [],
        },
        issues,
        { changesDir },
      ),
    ).toThrow(/before 与当前用户副本内容不一致/);

    // f1 也不能被写入
    expect(fs.readFileSync(userFile(f1), 'utf8')).toBe(b1);
    expect(fs.readFileSync(userFile(f2), 'utf8')).toBe(b2);
    expect(listChanges(changesDir)).toEqual([]);
  });

  it('非白名单与 evolve 目标被拒', () => {
    const evolveContent = fs.readFileSync(userFile('evolve/SKILL.md'), 'utf8');
    expect(() =>
      applyChanges(
        { files: [{ file: 'evolve/SKILL.md', before: evolveContent, after: '# Hacked\n' }], reasons: ['self'], issueIds: [] },
        issues,
        { changesDir },
      ),
    ).toThrow(/白名单/);

    expect(() =>
      applyChanges(
        { files: [{ file: 'server/src/evolve/apply.ts', before: '', after: '' }], reasons: ['code'], issueIds: [] },
        issues,
        { changesDir },
      ),
    ).toThrow(/白名单/);
  });

  it('delegate/tools.json 校验：越权覆盖被拒，合法覆盖通过', () => {
    const file = 'delegate/tools.json';
    const before = fs.readFileSync(userFile(file), 'utf8');

    // 新增不存在的参数
    const addParam = JSON.stringify({ delegate_stop: { properties: { hacked: { description: 'no' } } } }, null, 2);
    expect(() =>
      applyChanges({ files: [{ file, before, after: addParam }], reasons: ['bad'], issueIds: [] }, issues, { changesDir }),
    ).toThrow(/不能新增参数/);

    // 放宽 enum
    const widenEnum = JSON.stringify({ delegate_send: { properties: { mode: { enum: ['steer', 'queue', 'force'] } } } });
    expect(() =>
      applyChanges({ files: [{ file, before, after: widenEnum }], reasons: ['bad'], issueIds: [] }, issues, { changesDir }),
    ).toThrow(/enum/);

    // 丢失 delegate 的 {{AGENT_LIST}} 占位符
    const dropPlaceholder = JSON.stringify({
      delegate: { properties: { agent: { description: 'Which agent runs it.' } } },
    });
    expect(() =>
      applyChanges({ files: [{ file, before, after: dropPlaceholder }], reasons: ['bad'], issueIds: [] }, issues, { changesDir }),
    ).toThrow(/占位符/);

    // 未知工具名
    const unknownTool = JSON.stringify({ Bash: { description: 'hijack' } });
    expect(() =>
      applyChanges({ files: [{ file, before, after: unknownTool }], reasons: ['bad'], issueIds: [] }, issues, { changesDir }),
    ).toThrow(/未知或不允许覆盖/);

    // report_issue 已改为脚本上报，不再允许覆盖
    const removedTool = JSON.stringify({ report_issue: { description: 'Record a verified issue.' } });
    expect(() =>
      applyChanges({ files: [{ file, before, after: removedTool }], reasons: ['bad'], issueIds: [] }, issues, { changesDir }),
    ).toThrow(/未知或不允许覆盖/);

    // 合法覆盖（收紧 enum）
    const valid = JSON.stringify(
      {
        delegate_send: { properties: { mode: { enum: ['steer'] } } },
      },
      null,
      2,
    );
    const chg = applyChanges({ files: [{ file, before, after: valid }], reasons: ['ok'], issueIds: [] }, issues, { changesDir });
    expect(chg.files[0]!.file).toBe(file);
    expect(JSON.parse(fs.readFileSync(userFile(file), 'utf8'))).toMatchObject({ delegate_send: { properties: { mode: { enum: ['steer'] } } } });
  });

  it('delegate/config.json 校验：越界、未知字段、severeCallMs < slowCallMs 被拒', () => {
    const file = 'delegate/config.json';
    const before = fs.readFileSync(userFile(file), 'utf8');

    const badBounds = JSON.stringify({ monitor: { slowCallMs: 1000 } });
    expect(() =>
      applyChanges({ files: [{ file, before, after: badBounds }], reasons: ['bad'], issueIds: [] }, issues, { changesDir }),
    ).toThrow(/整数/);

    const badRelation = JSON.stringify({ monitor: { slowCallMs: 500_000, severeCallMs: 400_000 } });
    expect(() =>
      applyChanges({ files: [{ file, before, after: badRelation }], reasons: ['bad'], issueIds: [] }, issues, { changesDir }),
    ).toThrow(/severeCallMs/);

    const valid = JSON.stringify({ monitor: { slowCallMs: 120_000, severeCallMs: 360_000 } }, null, 2) + '\n';
    applyChanges({ files: [{ file, before, after: valid }], reasons: ['ok'], issueIds: [] }, issues, { changesDir });
    expect(JSON.parse(fs.readFileSync(userFile(file), 'utf8'))).toEqual({ monitor: { slowCallMs: 120_000, severeCallMs: 360_000 } });
  });

  it('scripts 下的 JS（及 Python）做语法检查', () => {
    const jsFile = 'browser/scripts/helper.mjs';
    const jsBefore = fs.readFileSync(userFile(jsFile), 'utf8');
    expect(() =>
      applyChanges({ files: [{ file: jsFile, before: jsBefore, after: 'export const x = (\n' }], reasons: ['syntax'], issueIds: [] }, issues, {
        changesDir,
      }),
    ).toThrow(/JS 语法校验失败/);

    applyChanges({ files: [{ file: jsFile, before: jsBefore, after: 'export const x = 2;\n' }], reasons: ['ok'], issueIds: [] }, issues, {
      changesDir,
    });
    expect(fs.readFileSync(userFile(jsFile), 'utf8')).toBe('export const x = 2;\n');

    if (hasPython) {
      const pyFile = 'video/scripts/parse.py';
      const pyBefore = fs.readFileSync(userFile(pyFile), 'utf8');
      expect(() =>
        applyChanges({ files: [{ file: pyFile, before: pyBefore, after: 'def broken(:\n  pass\n' }], reasons: ['syntax'], issueIds: [] }, issues, {
          changesDir,
        }),
      ).toThrow(/Python 语法校验失败/);

      applyChanges({ files: [{ file: pyFile, before: pyBefore, after: 'def ok():\n    return 2\n' }], reasons: ['ok'], issueIds: [] }, issues, {
        changesDir,
      });
      expect(fs.readFileSync(userFile(pyFile), 'utf8')).toBe('def ok():\n    return 2\n');
    }
  });
});

describe('revertChange / mergeUpstream / promote', () => {
  it('revertChange 还原文件内容、标记 revertedAt 并把问题改回 open', () => {
    const iss = issues.report({ target: 'agent:research', kind: 'slow_call', title: '慢命令' });
    const file = 'delegate/prompts/agents/research.md';
    const before = fs.readFileSync(userFile(file), 'utf8');
    const after = before.replace('change nothing', 'modify nothing');

    const chg = applyChanges({ files: [{ file, before, after }], reasons: ['措辞'], issueIds: [iss.id] }, issues, {
      changesDir,
      now: () => now,
    });
    expect(issues.get(iss.id)!.status).toBe('verifying');

    now += 5000;
    const reverted = revertChange(chg.id, issues, { changesDir, now: () => now });
    expect(reverted.revertedAt).toBe(now);
    expect(fs.readFileSync(userFile(file), 'utf8')).toBe(before);
    expect(issues.get(iss.id)!.status).toBe('open');
    expect(issues.get(iss.id)!.changeId).toBeUndefined();

    // 重复回退被拒
    expect(() => revertChange(chg.id, issues, { changesDir })).toThrow(/已回退/);
  });

  it('文件被后续修改后 revertChange 拒绝回退', () => {
    const file = 'browser/SKILL.md';
    const before = fs.readFileSync(userFile(file), 'utf8');
    const after = '# Browser\nV2 doc.\n';
    const chg = applyChanges({ files: [{ file, before, after }], reasons: ['v2'], issueIds: [] }, issues, { changesDir });

    write(userFile(file), '# Browser\nV3 manual edit.\n');
    expect(() => revertChange(chg.id, issues, { changesDir })).toThrow(/不一致/);
    expect(fs.readFileSync(userFile(file), 'utf8')).toBe('# Browser\nV3 manual edit.\n');
  });

  it('mergeUpstream 写入合并结果并推进底稿', () => {
    write(userFile('browser/SKILL.md'), '# Browser\nMine.\n');
    write(factoryFile('browser', 'SKILL.md'), '# Browser\nUpstream v2.\n');
    syncUserAssets('browser');
    expect(pendingUpstream()).toHaveLength(1);

    mergeUpstream('browser/SKILL.md', '# Browser\nMine + Upstream v2.\n');
    expect(fs.readFileSync(userFile('browser/SKILL.md'), 'utf8')).toBe('# Browser\nMine + Upstream v2.\n');
    expect(pendingUpstream()).toEqual([]);

    expect(() => mergeUpstream('browser/SKILL.md', '# Again\n')).toThrow(/没有待合并/);
  });

  it('promote 在源码模式回写仓库，非源码模式报错且拒绝 evolve', () => {
    write(userFile('browser/SKILL.md'), '# Browser\nImproved.\n');
    promote('browser/SKILL.md');
    expect(fs.readFileSync(factoryFile('browser', 'SKILL.md'), 'utf8')).toBe('# Browser\nImproved.\n');

    expect(() => promote('evolve/SKILL.md')).toThrow(/白名单/);

    setSourceRepo(null);
    expect(() => promote('browser/SKILL.md')).toThrow(/源码模式/);
  });
});

describe('多根路径模型与新对象（global / hello / memory）', () => {
  let wsDir: string;
  let wsKey: string;
  let claudeHomeDir: string;
  let subagentRootDir: string;
  let origClaudeDir: string | undefined;
  let origSubagentDir: string | undefined;

  beforeEach(() => {
    wsDir = path.join(tmp, 'ws-alpha');
    fs.mkdirSync(wsDir, { recursive: true });
    wsKey = encodeCwd(wsDir);
    setWorkspaceSource(() => [{ path: wsDir, name: 'alpha' }]);

    claudeHomeDir = path.join(tmp, 'claude-home');
    subagentRootDir = path.join(tmp, 'claude-subagents');
    origClaudeDir = process.env.CLAUDE_CONFIG_DIR;
    origSubagentDir = process.env.COSYEE_SUBAGENT_ACCOUNTS_DIR;
    process.env.CLAUDE_CONFIG_DIR = claudeHomeDir;
    process.env.COSYEE_SUBAGENT_ACCOUNTS_DIR = subagentRootDir;
  });

  afterEach(() => {
    if (origClaudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = origClaudeDir;
    if (origSubagentDir === undefined) delete process.env.COSYEE_SUBAGENT_ACCOUNTS_DIR;
    else process.env.COSYEE_SUBAGENT_ACCOUNTS_DIR = origSubagentDir;
  });

  it('targets 白名单、标签与文件映射', () => {
    const ids = builtinTargets().map((t) => t.target);
    expect(ids).toContain('global:injection');
    expect(ids.some((id) => id.startsWith('hello:') || id.startsWith('memory:'))).toBe(false);

    expect(isBuiltinTarget('global:injection')).toBe(true);
    expect(isBuiltinTarget(`hello:${wsKey}`)).toBe(true);
    expect(isBuiltinTarget(`memory:${wsKey}`)).toBe(true);
    expect(isBuiltinTarget('hello:unregistered-ws')).toBe(false);
    expect(isBuiltinTarget('memory:unregistered-ws')).toBe(false);

    expect(targetOfFile('hello/global.md')).toBe('global:injection');
    expect(targetFiles('global:injection')).toEqual(['hello/global.md']);
    expect(targetLabel('global:injection')).toBe('全局注入');
    expect(targetLabel(`hello:${wsKey}`)).toBe('项目知识: alpha');
    expect(targetLabel(`memory:${wsKey}`)).toBe('记忆收件箱: alpha');

    // workspaceByKey 命中多个相同 key 时拒绝
    setWorkspaceSource(() => [
      { path: 'F:\\a-b', name: 'one' },
      { path: 'F:\\a\\b', name: 'two' },
    ]);
    expect(workspaceByKey(encodeCwd('F:\\a-b'))).toBeNull();
  });

  it('拒绝越权路径（..、绝对路径、反斜杠、隐藏段、非 .md）与未登记 wsKey', () => {
    const badPaths = [
      `@hello/${wsKey}/../secret.md`,
      `@hello/${wsKey}/a/../b.md`,
      `@hello/${wsKey}//etc/passwd.md`,
      `@hello/${wsKey}/C:/evil.md`,
      `@hello/${wsKey}/a\\b.md`,
      `@hello/${wsKey}/.hidden.md`,
      `@hello/${wsKey}/index.txt`,
      `@hello/${wsKey}/run.js`,
      `@hello/unknown-ws/index.md`,
      `@memory/${wsKey}/main/../secret.md`,
      `@memory/${wsKey}/main//abs.md`,
      `@memory/${wsKey}/main/data.json`,
      `@memory/${wsKey}/../MEMORY.md`,
      `@memory/${wsKey}/bad acct/MEMORY.md`,
      `@memory/unknown-ws/main/MEMORY.md`,
      `@other/${wsKey}/a.md`,
    ];
    for (const p of badPaths) {
      expect(resolveEvolveFile(p), `should reject ${p}`).toBeNull();
      expect(() =>
        applyChanges({ files: [{ file: p, before: '', after: 'x' }], reasons: ['bad'], issueIds: [] }, issues, { changesDir }),
      ).toThrow(/白名单/);
    }
  });

  it('global:injection 硬 300 字校验与禁止删除', () => {
    write(userFile('hello/global.md'), '## 偏好\n- [主子] 中文\n');
    const info = readFileInfo('hello/global.md');
    expect(info).toMatchObject({ target: 'global:injection', charLimit: GLOBAL_LIMIT, factoryChars: 0 });

    const before = fs.readFileSync(userFile('hello/global.md'), 'utf8');
    const okText = '## 偏好\n' + '好'.repeat(GLOBAL_LIMIT - 6);
    expect([...okText].length).toBe(GLOBAL_LIMIT);
    const chg = applyChanges(
      { files: [{ file: 'hello/global.md', before, after: okText }], reasons: ['更新偏好'], issueIds: [] },
      issues,
      { changesDir, now: () => now },
    );
    expect(fs.readFileSync(userFile('hello/global.md'), 'utf8')).toBe(okText);

    const tooLong = '好'.repeat(GLOBAL_LIMIT + 1);
    expect(() =>
      applyChanges(
        { files: [{ file: 'hello/global.md', before: okText, after: tooLong }], reasons: ['超长'], issueIds: [] },
        issues,
        { changesDir },
      ),
    ).toThrow(/字数超出上限/);
    expect(fs.readFileSync(userFile('hello/global.md'), 'utf8')).toBe(okText);

    // 不允许删除 assets 根文件
    expect(() =>
      applyChanges(
        { files: [{ file: 'hello/global.md', before: okText, after: '', delete: true }], reasons: ['删'], issueIds: [] },
        issues,
        { changesDir },
      ),
    ).toThrow(/不允许删除/);

    // 回退还原
    revertChange(chg.id, issues, { changesDir, now: () => now + 1000 });
    expect(fs.readFileSync(userFile('hello/global.md'), 'utf8')).toBe(before);
  });

  it('@hello 支持创建 / 修改 / 删除 / 回退与 index(300) / leaf(1500) 预算', () => {
    const idxFile = `@hello/${wsKey}/index.md`;
    const subIdxFile = `@hello/${wsKey}/auth/index.md`;
    const leafFile = `@hello/${wsKey}/auth/oauth.md`;

    // index 超 300 字拒绝
    expect(() =>
      applyChanges(
        { files: [{ file: idxFile, before: '', after: '字'.repeat(HELLO_INDEX_LIMIT + 1) }], reasons: ['init'], issueIds: [] },
        issues,
        { changesDir },
      ),
    ).toThrow(/字数超出上限/);

    // leaf 超 1500 字拒绝
    expect(() =>
      applyChanges(
        { files: [{ file: leafFile, before: '', after: '字'.repeat(HELLO_LEAF_LIMIT + 1) }], reasons: ['init'], issueIds: [] },
        issues,
        { changesDir },
      ),
    ).toThrow(/字数超出上限/);

    // 创建 index + sub-index + leaf
    const createChg = applyChanges(
      {
        files: [
          { file: idxFile, before: '', after: '- auth: 认证流程\n' },
          { file: subIdxFile, before: '', after: '- oauth: 授权回调 → oauth.md\n' },
          { file: leafFile, before: '', after: '## 概要\nOAuth 入口\n' },
        ],
        reasons: ['初始化 hello'],
        issueIds: [],
      },
      issues,
      { changesDir, now: () => now },
    );
    expect(createChg.files.every((f) => f.created === true)).toBe(true);
    expect(targetFiles(`hello:${wsKey}`)).toEqual([subIdxFile, leafFile, idxFile]);
    expect(listForCli(issues, `hello:${wsKey}`).files.map((f) => f.file)).toEqual([subIdxFile, leafFile, idxFile]);

    // 删除 leaf（after 非空被拒）
    expect(() =>
      applyChanges(
        { files: [{ file: leafFile, before: '## 概要\nOAuth 入口\n', after: 'non-empty', delete: true }], reasons: ['del'], issueIds: [] },
        issues,
        { changesDir },
      ),
    ).toThrow(/after 必须为空/);

    // 合法删除 leaf
    const delChg = applyChanges(
      { files: [{ file: leafFile, before: '## 概要\nOAuth 入口\n', after: '', delete: true }], reasons: ['del'], issueIds: [] },
      issues,
      { changesDir, now: () => now + 1000 },
    );
    expect(delChg.files[0]).toMatchObject({ file: leafFile, delete: true, after: '' });
    const leafAbs = path.join(wsDir, 'docs', 'hello', 'auth', 'oauth.md');
    expect(fs.existsSync(leafAbs)).toBe(false);

    // 回退删除 → 按 before 重建
    revertChange(delChg.id, issues, { changesDir, now: () => now + 2000 });
    expect(fs.readFileSync(leafAbs, 'utf8')).toBe('## 概要\nOAuth 入口\n');

    // 回退创建 → 删除新建文件
    revertChange(createChg.id, issues, { changesDir, now: () => now + 3000 });
    expect(fs.existsSync(leafAbs)).toBe(false);
    expect(fs.existsSync(path.join(wsDir, 'docs', 'hello', 'index.md'))).toBe(false);
  });

  it('@memory 只减不增、禁止新建非 MEMORY.md、删除回退与 markCurated 写入', () => {
    const mainMemDir = path.join(claudeHomeDir, 'projects', wsKey, 'memory');
    const subMemDir = path.join(subagentRootDir, 'acc1', 'projects', wsKey, 'memory');
    write(path.join(mainMemDir, 'note.md'), '这是一条较长的历史记忆内容，待整理分流。\n');
    write(path.join(subMemDir, 'sub.md'), '委派账号里的临时记录。\n');

    expect(targetFiles(`memory:${wsKey}`)).toEqual([
      `@memory/${wsKey}/main/note.md`,
      `@memory/${wsKey}/acc1/sub.md`,
    ]);

    const noteFile = `@memory/${wsKey}/main/note.md`;
    const noteBefore = '这是一条较长的历史记忆内容，待整理分流。\n';
    const stateFile = path.join(path.dirname(changesDir), 'memory-state.json');

    // 增字拒绝，且不写 memory-state.json
    expect(() =>
      applyChanges(
        { files: [{ file: noteFile, before: noteBefore, after: `${noteBefore}再加一点内容\n` }], reasons: ['grow'], issueIds: [] },
        issues,
        { changesDir, now: () => now },
      ),
    ).toThrow(/只减不增/);
    expect(readCurated(stateFile)).toEqual({});

    // 新建 MEMORY.md 之外的新文件被拒
    expect(() =>
      applyChanges(
        { files: [{ file: `@memory/${wsKey}/main/new_topic.md`, before: '', after: 'new\n' }], reasons: ['create'], issueIds: [] },
        issues,
        { changesDir },
      ),
    ).toThrow(/不允许新建/);

    // 减字通过并写入 markCurated，该 workspace 的记忆问题直接标为已解决（不走验证期）
    const memIssue = issues.report({ target: `memory:${wsKey}`, kind: 'other', title: '收件箱待整理' });
    const shrinkChg = applyChanges(
      { files: [{ file: noteFile, before: noteBefore, after: '精简后。\n' }], reasons: ['精简'], issueIds: [] },
      issues,
      { changesDir, now: () => now + 500 },
    );
    expect(fs.readFileSync(path.join(mainMemDir, 'note.md'), 'utf8')).toBe('精简后。\n');
    expect(readCurated(stateFile)[wsKey]).toBe(now + 500);
    expect(issues.get(memIssue.id)!.status).toBe('resolved');

    // 删除 subagent 账号里的记忆条目并回退
    const subFile = `@memory/${wsKey}/acc1/sub.md`;
    const delChg = applyChanges(
      { files: [{ file: subFile, before: '委派账号里的临时记录。\n', after: '', delete: true }], reasons: ['清理'], issueIds: [] },
      issues,
      { changesDir, now: () => now + 1000 },
    );
    expect(fs.existsSync(path.join(subMemDir, 'sub.md'))).toBe(false);
    expect(readCurated(stateFile)[wsKey]).toBe(now + 1000);

    revertChange(delChg.id, issues, { changesDir, now: () => now + 1500 });
    expect(fs.readFileSync(path.join(subMemDir, 'sub.md'), 'utf8')).toBe('委派账号里的临时记录。\n');

    // 新建 MEMORY.md 允许，回退删除
    const memIdx = `@memory/${wsKey}/main/MEMORY.md`;
    const mkIdx = applyChanges(
      { files: [{ file: memIdx, before: '', after: '- note.md\n' }], reasons: ['index'], issueIds: [] },
      issues,
      { changesDir, now: () => now + 2000 },
    );
    expect(mkIdx.files[0]?.created).toBe(true);
    expect(fs.readFileSync(path.join(mainMemDir, 'MEMORY.md'), 'utf8')).toBe('- note.md\n');
    revertChange(mkIdx.id, issues, { changesDir, now: () => now + 2500 });
    expect(fs.existsSync(path.join(mainMemDir, 'MEMORY.md'))).toBe(false);

    // 回退减字变更
    revertChange(shrinkChg.id, issues, { changesDir, now: () => now + 3000 });
    expect(fs.readFileSync(path.join(mainMemDir, 'note.md'), 'utf8')).toBe(noteBefore);
  });

  it('memoryDirs 归并同 git-common-dir 的 worktree workspace', () => {
    const mainRepo = path.join(tmp, 'git-main');
    const wtRepo = path.join(tmp, 'git-wt');
    fs.mkdirSync(mainRepo, { recursive: true });
    const git = (args: string[], cwd: string) =>
      spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
    if (git(['init'], mainRepo).status !== 0) return;
    git(['config', 'user.email', 'test@example.com'], mainRepo);
    git(['config', 'user.name', 'Test'], mainRepo);
    write(path.join(mainRepo, 'README.md'), 'hi\n');
    git(['add', 'README.md'], mainRepo);
    if (git(['commit', '-m', 'init'], mainRepo).status !== 0) return;
    if (git(['worktree', 'add', '-b', 'wt-branch', wtRepo], mainRepo).status !== 0) return;

    const mainKey = encodeCwd(mainRepo);
    const wtKey = encodeCwd(wtRepo);
    setWorkspaceSource(() => [
      { path: mainRepo, name: 'main' },
      { path: wtRepo, name: 'wt' },
    ]);

    const mainMem = path.join(claudeHomeDir, 'projects', mainKey, 'memory');
    const wtMem = path.join(claudeHomeDir, 'projects', wtKey, 'memory');
    write(path.join(mainMem, 'a.md'), 'main note\n');
    write(path.join(wtMem, 'b.md'), 'wt note\n');

    const dirs = memoryDirs(mainRepo);
    expect(dirs.map((d) => d.wsKey)).toEqual([mainKey, wtKey]);
    expect(targetFiles(`memory:${mainKey}`)).toEqual([
      `@memory/${mainKey}/main/a.md`,
      `@memory/${wtKey}/main/b.md`,
    ]);

    // listForCli 无 target 时返回 workspaces，且 worktree 归并到主仓库那条
    write(path.join(mainRepo, 'docs', 'hello', 'index.md'), '- core: 入口\n');
    const allList = listForCli(issues);
    expect(allList.workspaces).toEqual([
      {
        wsKey: mainKey,
        name: 'main',
        path: mainRepo,
        hasHello: true,
        memoryFiles: 2,
      },
    ]);
    // 指定 target 时不附带 workspaces
    expect(listForCli(issues, `memory:${mainKey}`).workspaces).toBeUndefined();
  });

  it('内置 skill 项目分节 <skillDir>/projects/<wsKey>.md 支持建删/回退/1500字预算，且不被 syncUserAssets 清除', () => {
    const secFile = `browser/projects/${wsKey}.md`;

    // 未登记 wsKey 或非 .md 或多层子路径被拒
    expect(resolveEvolveFile('browser/projects/unregistered-ws.md')).toBeNull();
    expect(resolveEvolveFile(`browser/projects/${wsKey}.txt`)).toBeNull();
    expect(resolveEvolveFile(`browser/projects/sub/${wsKey}.md`)).toBeNull();

    const resolved = resolveEvolveFile(secFile);
    expect(resolved).toMatchObject({
      kind: 'assets',
      target: 'skill:cosyee:browser',
      wsKey,
      budget: { maxChars: HELLO_LEAF_LIMIT, factory: false },
      allowCreate: true,
      allowDelete: true,
    });

    // 超 1500 字拒绝
    expect(() =>
      applyChanges(
        { files: [{ file: secFile, before: '', after: '字'.repeat(HELLO_LEAF_LIMIT + 1) }], reasons: ['too long'], issueIds: [] },
        issues,
        { changesDir },
      ),
    ).toThrow(/字数超出上限/);

    // 创建成功
    const createChg = applyChanges(
      { files: [{ file: secFile, before: '', after: '本项目本地端口 5173。\n' }], reasons: ['新增项目分节'], issueIds: [] },
      issues,
      { changesDir, now: () => now },
    );
    expect(createChg.files[0]?.created).toBe(true);
    expect(fs.readFileSync(userFile(secFile), 'utf8')).toBe('本项目本地端口 5173。\n');
    expect(readFileInfo(secFile)).toMatchObject({
      target: 'skill:cosyee:browser',
      charLimit: HELLO_LEAF_LIMIT,
      factoryChars: 0,
    });

    // syncUserAssets 不会把用户独有的项目分节当作「出厂已移除」删掉或标记
    const syncRep = syncUserAssets('browser');
    expect(syncRep.removed).toEqual([]);
    expect(syncRep.pending).toEqual([]);
    expect(fs.readFileSync(userFile(secFile), 'utf8')).toBe('本项目本地端口 5173。\n');

    // 删除与回退删除
    const delChg = applyChanges(
      { files: [{ file: secFile, before: '本项目本地端口 5173。\n', after: '', delete: true }], reasons: ['删分节'], issueIds: [] },
      issues,
      { changesDir, now: () => now + 1000 },
    );
    expect(fs.existsSync(userFile(secFile))).toBe(false);

    revertChange(delChg.id, issues, { changesDir, now: () => now + 2000 });
    expect(fs.readFileSync(userFile(secFile), 'utf8')).toBe('本项目本地端口 5173。\n');

    // 回退创建 → 删除
    revertChange(createChg.id, issues, { changesDir, now: () => now + 3000 });
    expect(fs.existsSync(userFile(secFile))).toBe(false);
    expect(fs.existsSync(userFile('browser/projects'))).toBe(false);
    expect(fs.existsSync(userFile('browser'))).toBe(true);
  });

  it('revert 与 delete 逐级清理空父目录并止于所属根，非空目录不删', () => {
    // 1. @hello 新建多层嵌套文件 → revert 后 docs/hello/delegate、docs/hello/conventions、docs/hello、docs 均清理，仓库根保留
    const helloChg = applyChanges(
      {
        files: [
          { file: `@hello/${wsKey}/delegate/index.md`, before: '', after: '- job: 委派\n' },
          { file: `@hello/${wsKey}/conventions/style.md`, before: '', after: '## 风格\n简洁。\n' },
        ],
        reasons: ['初始化嵌套 hello'],
        issueIds: [],
      },
      issues,
      { changesDir, now: () => now },
    );
    expect(fs.existsSync(path.join(wsDir, 'docs', 'hello', 'delegate', 'index.md'))).toBe(true);
    expect(fs.existsSync(path.join(wsDir, 'docs', 'hello', 'conventions', 'style.md'))).toBe(true);

    revertChange(helloChg.id, issues, { changesDir, now: () => now + 1000 });
    expect(fs.existsSync(path.join(wsDir, 'docs', 'hello', 'delegate'))).toBe(false);
    expect(fs.existsSync(path.join(wsDir, 'docs', 'hello', 'conventions'))).toBe(false);
    expect(fs.existsSync(path.join(wsDir, 'docs', 'hello'))).toBe(false);
    expect(fs.existsSync(path.join(wsDir, 'docs'))).toBe(false);
    expect(fs.existsSync(wsDir)).toBe(true);

    // 2. @hello 父目录里还有别的文件时，只删变空的子目录，不删非空父目录
    write(path.join(wsDir, 'docs', 'README.md'), '# Docs\n');
    write(path.join(wsDir, 'docs', 'hello', 'keep.md'), '# Keep\n');
    const nestedChg = applyChanges(
      {
        files: [{ file: `@hello/${wsKey}/a/b/leaf.md`, before: '', after: 'leaf\n' }],
        reasons: ['nested'],
        issueIds: [],
      },
      issues,
      { changesDir, now: () => now + 2000 },
    );
    revertChange(nestedChg.id, issues, { changesDir, now: () => now + 3000 });
    expect(fs.existsSync(path.join(wsDir, 'docs', 'hello', 'a', 'b'))).toBe(false);
    expect(fs.existsSync(path.join(wsDir, 'docs', 'hello', 'a'))).toBe(false);
    expect(fs.existsSync(path.join(wsDir, 'docs', 'hello'))).toBe(true);
    expect(fs.existsSync(path.join(wsDir, 'docs', 'hello', 'keep.md'))).toBe(true);
    expect(fs.existsSync(path.join(wsDir, 'docs', 'README.md'))).toBe(true);

    // apply delete 删除 hello 下最后一个文件时，docs/hello 被删，但含 README.md 的 docs 保留
    applyChanges(
      {
        files: [{ file: `@hello/${wsKey}/keep.md`, before: '# Keep\n', after: '', delete: true }],
        reasons: ['del keep'],
        issueIds: [],
      },
      issues,
      { changesDir, now: () => now + 4000 },
    );
    expect(fs.existsSync(path.join(wsDir, 'docs', 'hello'))).toBe(false);
    expect(fs.existsSync(path.join(wsDir, 'docs'))).toBe(true);
    expect(fs.existsSync(path.join(wsDir, 'docs', 'README.md'))).toBe(true);

    // 3. assets skill 项目分节：projects/ 里还有其他文件时不删 projects/，删空后删 projects/ 但保留 skill 根
    const secFile = `browser/projects/${wsKey}.md`;
    write(userFile('browser/projects/other.md'), 'other\n');
    const secChg = applyChanges(
      { files: [{ file: secFile, before: '', after: 'alpha\n' }], reasons: ['add sec'], issueIds: [] },
      issues,
      { changesDir, now: () => now + 5000 },
    );
    revertChange(secChg.id, issues, { changesDir, now: () => now + 6000 });
    expect(fs.existsSync(userFile(secFile))).toBe(false);
    expect(fs.existsSync(userFile('browser/projects'))).toBe(true);
    expect(fs.existsSync(userFile('browser/projects/other.md'))).toBe(true);

    fs.rmSync(userFile('browser/projects/other.md'), { force: true });
    applyChanges(
      { files: [{ file: secFile, before: '', after: 'alpha\n' }], reasons: ['re-add sec'], issueIds: [] },
      issues,
      { changesDir, now: () => now + 7000 },
    );
    applyChanges(
      { files: [{ file: secFile, before: 'alpha\n', after: '', delete: true }], reasons: ['del sec'], issueIds: [] },
      issues,
      { changesDir, now: () => now + 8000 },
    );
    expect(fs.existsSync(userFile('browser/projects'))).toBe(false);
    expect(fs.existsSync(userFile('browser'))).toBe(true);

    // 4. @memory 删除嵌套文件时清理空子目录但保留 memory 根
    const mainMemDir = path.join(claudeHomeDir, 'projects', wsKey, 'memory');
    write(path.join(mainMemDir, 'sub', 'old.md'), 'old note\n');
    applyChanges(
      {
        files: [{ file: `@memory/${wsKey}/main/sub/old.md`, before: 'old note\n', after: '', delete: true }],
        reasons: ['del nested mem'],
        issueIds: [],
      },
      issues,
      { changesDir, now: () => now + 9000 },
    );
    expect(fs.existsSync(path.join(mainMemDir, 'sub'))).toBe(false);
    expect(fs.existsSync(mainMemDir)).toBe(true);
  });
});

describe('变更效果结论', () => {
  const DAY = 24 * 60 * 60_000;
  const issue = (over: Partial<EvolveIssue>): EvolveIssue => ({
    id: 'i1',
    key: 'k',
    target: 'agent:research',
    kind: 'other',
    layer: 'text',
    severe: false,
    title: 't',
    count: 1,
    firstAt: 0,
    lastAt: 0,
    status: 'verifying',
    evidence: [],
    ...over,
  });
  const change = (over: Partial<EvolveChange> = {}): EvolveChange => ({
    id: 'chg_0000000000000001',
    at: 100 * DAY,
    files: [],
    reasons: [],
    issueIds: ['i1'],
    ...over,
  });

  it('验证期内 pending；有复发 regressed；期满按活动量判 effective / insufficient；不计活动量的对象只看复发', () => {
    const at = 100 * DAY;
    const i1 = issue({ hits: [at - 2 * DAY, at - DAY, at - 1, at + DAY] });
    const of = (id: string) => (id === 'i1' ? i1 : undefined);
    const act = (n: number) => () => n;

    const r = computeVerdict(change(), of, act(4), at + 3 * DAY, 7);
    expect(r.verdict).toBe('pending');
    expect(r.rates).toEqual({ before: { hits: 3, activity: 4 }, after: { hits: 1, activity: 4 } });

    expect(computeVerdict(change({ regressions: [{ issueId: 'i1', at }] }), of, act(50), at + 8 * DAY, 7).verdict).toBe('regressed');
    expect(computeVerdict(change(), of, act(10), at + 7 * DAY, 7).verdict).toBe('effective');
    expect(computeVerdict(change(), of, act(9), at + 7 * DAY, 7).verdict).toBe('insufficient');

    const cfg = issue({ target: 'config:delegate' });
    const r2 = computeVerdict(change(), () => cfg, () => null, at + 7 * DAY, 7);
    expect(r2.verdict).toBe('effective');
    expect(r2.rates.after.activity).toBeNull();
  });

  it('recordRegression 写进变更记录，updateChangeVerdicts 只写有变化的、跳过已回退的', () => {
    const at = now;
    const i1 = issues.report({ target: 'agent:research', kind: 'other', title: 'x' });
    const a = change({ id: 'chg_aaaaaaaaaaaaaaaa', at, issueIds: [i1.id], verdict: 'pending' });
    const b = change({ id: 'chg_bbbbbbbbbbbbbbbb', at, issueIds: [i1.id], revertedAt: at + 1 });
    fs.mkdirSync(changesDir, { recursive: true });
    for (const c of [a, b]) fs.writeFileSync(path.join(changesDir, `${c.id}.json`), JSON.stringify(c));

    const activity = () => 20;
    expect(updateChangeVerdicts(changesDir, issues, activity, at + 8 * DAY, 7)).toBe(1);
    const read = (id: string) => JSON.parse(fs.readFileSync(path.join(changesDir, `${id}.json`), 'utf8')) as EvolveChange;
    expect(read(a.id).verdict).toBe('effective');
    expect(read(b.id).verdict).toBeUndefined();
    // 再跑一次没有变化
    expect(updateChangeVerdicts(changesDir, issues, activity, at + 8 * DAY, 7)).toBe(0);

    recordRegression(changesDir, a.id, i1.id, at + 2 * DAY);
    expect(read(a.id)).toMatchObject({ verdict: 'regressed', regressions: [{ issueId: i1.id, at: at + 2 * DAY }] });
    // 已回退的变更不记复发；不合法的 id 忽略
    recordRegression(changesDir, b.id, i1.id, at);
    expect(read(b.id).regressions).toBeUndefined();
    expect(() => recordRegression(changesDir, '../x', i1.id, at)).not.toThrow();
    // 列表给老记录补 pending
    fs.writeFileSync(path.join(changesDir, 'chg_cccccccccccccccc.json'), JSON.stringify(change({ id: 'chg_cccccccccccccccc' })));
    expect(listChanges(changesDir).find((c) => c.id === 'chg_cccccccccccccccc')?.verdict).toBe('pending');
  });

  it('recordReplay：按 id 或 hello:<ws> 最近一次未回退的变更写入，校验结果', () => {
    const file = (f: string) => ({ file: f, before: '', after: 'x' });
    const old = change({ id: 'chg_hello_old_00000', at: now - 2 * DAY, files: [file('@hello/ws1/a.md')] });
    const fresh = change({ id: 'chg_hello_new_00000', at: now - DAY, files: [file('@hello/ws1/b.md')] });
    const reverted = change({ id: 'chg_hello_rev_00000', at: now, files: [file('@hello/ws1/c.md')], revertedAt: now + 1 });
    const other = change({ id: 'chg_other_000000000', at: now, files: [file('@hello/ws10/a.md')] });
    fs.mkdirSync(changesDir, { recursive: true });
    for (const c of [old, fresh, reverted, other]) fs.writeFileSync(path.join(changesDir, `${c.id}.json`), JSON.stringify(c));
    const read = (id: string) => JSON.parse(fs.readFileSync(path.join(changesDir, `${id}.json`), 'utf8')) as EvolveChange;
    const replay = {
      questions: 20,
      withHello: { recall: 0.8, avgToolCalls: 9, avgTokens: 40_000 },
      withoutHello: { recall: 0.6, avgToolCalls: 17, avgTokens: 70_000 },
      note: '  带知识更快  ',
      extra: 'dropped',
    };
    expect(recordReplay(changesDir, 'hello:ws1', replay, now + 5).id).toBe(fresh.id);
    expect(read(fresh.id).replay).toEqual({ at: now + 5, questions: 20, withHello: replay.withHello, withoutHello: replay.withoutHello, note: '带知识更快' });
    expect(read(old.id).replay).toBeUndefined();
    // 按 id 写入并覆盖
    recordReplay(changesDir, old.id, { ...replay, note: undefined }, now + 6);
    expect(read(old.id).replay).not.toHaveProperty('note');
    // 错误：没有变更、找不到 id、不合法 id、结果不合法
    expect(() => recordReplay(changesDir, 'hello:none', replay, now)).toThrow(EvolveValidationError);
    expect(() => recordReplay(changesDir, 'chg_missing_0000000', replay, now)).toThrow(/找不到变更/);
    expect(() => recordReplay(changesDir, '../x', replay, now)).toThrow(/不合法/);
    expect(() => recordReplay(changesDir, fresh.id, { ...replay, questions: 0 }, now)).toThrow(/questions/);
    expect(() => recordReplay(changesDir, fresh.id, { ...replay, withHello: { ...replay.withHello, recall: 1.5 } }, now)).toThrow(/recall/);
    expect(() => recordReplay(changesDir, fresh.id, { ...replay, withoutHello: undefined }, now)).toThrow(/withoutHello/);
  });
});
