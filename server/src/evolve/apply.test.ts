import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setSourceRepo } from '../skillAssets.js';
import {
  EvolveValidationError,
  applyChanges,
  listChanges,
  listForCli,
  mergeUpstream,
  promote,
  revertChange,
} from './apply.js';
import { IssueStore } from './issues.js';
import { builtinTargets, isBuiltinTarget, targetFiles, targetOfFile } from './targets.js';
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
    expect(ids).toContain('agent:ui-build');
    expect(ids).toContain('agent:ui-review');
    expect(ids).toContain('delegate:guidance');
    expect(ids).toContain('delegate:progress');
    expect(ids).toContain('tool:delegate');
    expect(ids).toContain('tool:report_issue');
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
    expect(targetOfFile('delegate/prompts/agents/ui-build.md')).toBe('agent:ui-build');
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
    expect(issues.get(iss.id)).toMatchObject({ status: 'resolved', changeId: change.id });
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

    // 合法覆盖（收紧 enum + 修改 report_issue 描述）
    const valid = JSON.stringify(
      {
        delegate_send: { properties: { mode: { enum: ['steer'] } } },
        report_issue: { description: 'Record a verified issue with a built-in skill, delegate agent, or own tool.' },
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
    expect(issues.get(iss.id)!.status).toBe('resolved');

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
