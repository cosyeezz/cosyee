import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setSourceRepo } from '../skillAssets.js';
import { IssueStore } from './issues.js';
import { PointRegistry } from './points.js';
import { replaceFrontmatterDescription, SkillOptStore } from './skillOpt.js';
import { isBuiltinTarget, setUserSkillConfigDir } from './targets.js';
import { runTriggerEval } from './triggerEval.js';
import { setUserAssetsRoot, syncUserAssets } from './userAssets.js';

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

describe('SkillOptStore 五阶段状态、锁、过期与写回', () => {
  let tmp: string;
  let dataHome: string;
  let changesDir: string;
  let userSkillsRoot: string;
  let issues: IssueStore;
  let store: SkillOptStore;
  let nowVal = 1_700_000_000_000;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-opt-'));
    dataHome = path.join(tmp, 'data');
    changesDir = path.join(dataHome, 'evolve', 'changes');
    userSkillsRoot = path.join(tmp, 'claude');

    const fakeRepo = path.join(tmp, 'repo');
    write(path.join(fakeRepo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    write(path.join(fakeRepo, 'server', 'src', 'evolve', 'assets', 'SKILL.md'), '---\nname: evolve\ndescription: evolve\n---\n# Evolve\n');
    write(
      path.join(fakeRepo, 'server', 'src', 'browser', 'assets', 'SKILL.md'),
      '---\nname: browser\ndescription: 控制内置浏览器执行页面操作。\n---\n\n# Browser\n\n使用浏览器。\n',
    );
    setSourceRepo(fakeRepo);
    setUserAssetsRoot(path.join(dataHome, 'assets'));
    syncUserAssets('browser');

    write(
      path.join(userSkillsRoot, 'skills', 'mytool', 'SKILL.md'),
      '---\nname: mytool\ndescription: 自装工具说明。\n---\n\n# MyTool\n\n运行工具。\n',
    );
    setUserSkillConfigDir(() => userSkillsRoot);

    issues = new IssueStore({
      points: new PointRegistry(),
      file: path.join(dataHome, 'evolve', 'issues.json'),
      config: () => ({ threshold: 3, archiveDays: 30, windowDays: 14, verifyDays: 7 }),
      now: () => nowVal,
      isBuiltinTarget,
      targetLabel: (t) => t,
      sourceMode: () => false,
      enabled: () => true,
    });
    store = new SkillOptStore({ dataHome, changesDir, issues, now: () => nowVal });
  });

  afterEach(() => {
    setSourceRepo(null);
    setUserAssetsRoot(null);
    setUserSkillConfigDir(null);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('初始视图含程序检查项与硬依赖锁；拒绝非 skill 或插件 skill', () => {
    const view = store.getView('skill:cosyee:browser');
    expect(view.view.struct).toBe('todo');
    expect(view.stages.struct.checks?.length).toBe(9);
    expect(view.locks.effect).toBeTruthy();
    expect(view.locks.improve).toBeTruthy();
    expect(() => store.getView('agent:research')).toThrow();
    expect(() => store.getView('skill:plugin:foo')).toThrow();
  });

  it('依赖锁随阶段状态解锁，文件内容改动后变为 stale', () => {
    // 1. 没做 cases 时 effect 被锁
    expect(() => store.markStarted('skill:cosyee:browser', 'effect', 's1', store.workDirOf('skill:cosyee:browser'))).toThrow(/准备用例/);

    // 2. 完成 cases 后解锁 effect
    store.recordResult({
      target: 'skill:cosyee:browser',
      stage: 'cases',
      status: 'pass',
      summary: '准备了 3 个用例',
      cases: [
        { id: 1, prompt: 'p1', expectations: ['e1'], source: 'official' },
        { id: 2, prompt: 'p2', expectations: ['e2'], source: 'official' },
        { id: 3, prompt: 'p3', expectations: ['e3'], source: 'official' },
      ],
    });
    const afterCases = store.getView('skill:cosyee:browser');
    expect(afterCases.view.cases).toBe('pass');
    expect(afterCases.locks.effect).toBeUndefined();
    expect(afterCases.locks.improve).toBeTruthy();

    // 3. struct 写回：程序检查重算并与模型项合并，解锁 improve
    const afterStruct = store.recordResult({
      target: 'skill:cosyee:browser',
      stage: 'struct',
      status: 'pass',
      summary: '结构检查通过',
      pattern: 'single',
      checks: [
        { id: 'fake_prog', rule: '假程序项会被忽略', by: 'program', ok: false, value: 'bad' },
        { id: 'third_person', rule: '第三人称', by: 'model', ok: true, value: '符合' },
      ],
    });
    expect(afterStruct.pattern).toBe('single');
    expect(afterStruct.locks.improve).toBeUndefined();
    const checks = afterStruct.stages.struct.checks!;
    expect(checks.filter((c) => c.by === 'program')).toHaveLength(9);
    expect(checks.some((c) => c.id === 'fake_prog')).toBe(false);
    expect(checks.find((c) => c.id === 'third_person')).toMatchObject({ by: 'model', ok: true });
    expect(checks.find((c) => c.id === 'min_cases')?.ok).toBe(true);

    // 4. 修改 SKILL.md 内容后，struct 和 cases 变为 stale
    const skillFile = path.join(dataHome, 'assets', 'browser', 'SKILL.md');
    fs.writeFileSync(skillFile, fs.readFileSync(skillFile, 'utf8') + '\n补充一行\n', 'utf8');
    const staleView = store.getView('skill:cosyee:browser');
    expect(staleView.view.struct).toBe('stale');
    expect(staleView.view.cases).toBe('stale');
    // stale 的 cases 仍允许启动 effect
    expect(staleView.locks.effect).toBeUndefined();
  });

  it('improve 写回自动填 before 并校验路径安全；人工 apply 写入用户层 / 自装原件并记 history', () => {
    // 非法路径被拒
    expect(() =>
      store.recordResult({
        target: 'skill:user:mytool',
        stage: 'improve',
        status: 'pass',
        summary: '坏路径',
        improve: { iteration: 1, files: [{ path: '../escape.md', after: 'x' }] },
      }),
    ).toThrow(/不安全/);

    // 自装 skill improve 写回并采用（人工批准，无需 proposalId）
    const orig = fs.readFileSync(path.join(userSkillsRoot, 'skills', 'mytool', 'SKILL.md'), 'utf8').replace(/\r\n/g, '\n');
    const updated = orig + '\n新增说明。\n';
    const v1 = store.recordResult({
      target: 'skill:user:mytool',
      stage: 'improve',
      status: 'pass',
      summary: '第 1 轮改进',
      improve: { iteration: 1, files: [{ path: 'SKILL.md', after: updated }], note: '补充说明' },
    });
    expect(v1.stages.improve.improve?.files[0]?.before).toBe(orig);
    expect(v1.stages.improve.improve?.decision).toBe('pending');

    const v2 = store.stageAction({ target: 'skill:user:mytool', stage: 'improve', action: 'apply' });
    expect(v2.stages.improve.improve?.decision).toBe('applied');
    expect(fs.readFileSync(path.join(userSkillsRoot, 'skills', 'mytool', 'SKILL.md'), 'utf8')).toBe(updated);
    expect(v2.history[0]?.text).toContain('已采用正文改动');
  });

  it('trigger 采用改动更新 SKILL.md frontmatter description；skip / reset / discard 正常工作', () => {
    store.recordResult({
      target: 'skill:cosyee:browser',
      stage: 'trigger',
      status: 'pass',
      summary: '优化触发描述',
      trigger: {
        queries: 4,
        train: 2,
        test: 2,
        runsPerQuery: 3,
        threshold: 0.5,
        baseScore: 0.5,
        bestScore: 1,
        descBefore: '控制内置浏览器执行页面操作。',
        descAfter: '网页打开、点击、填表、截图与抓取时使用。',
      },
    });
    const applied = store.stageAction({ target: 'skill:cosyee:browser', stage: 'trigger', action: 'apply' });
    expect(applied.stages.trigger.trigger?.decision).toBe('applied');
    const disk = fs.readFileSync(path.join(dataHome, 'assets', 'browser', 'SKILL.md'), 'utf8');
    expect(disk).toContain('网页打开、点击、填表、截图与抓取时使用。');

    const skipped = store.stageAction({ target: 'skill:cosyee:browser', stage: 'cases', action: 'skip' });
    expect(skipped.view.cases).toBe('skip');
    const reset = store.stageAction({ target: 'skill:cosyee:browser', stage: 'cases', action: 'reset' });
    expect(reset.view.cases).toBe('todo');
  });

  it('阶段会话空闲未写回结果时自动标记为 issue', () => {
    const work = store.workDirOf('skill:cosyee:browser');
    store.markStarted('skill:cosyee:browser', 'struct', 'sess-123', work);
    expect(store.getView('skill:cosyee:browser').view.struct).toBe('run');

    expect(store.onSessionIdle('sess-123')).toBe(true);
    const v = store.getView('skill:cosyee:browser');
    expect(v.view.struct).toBe('issue');
    expect(v.stages.struct.summary).toBe('阶段会话已结束，没有写回结果');
  });

  it('replaceFrontmatterDescription 替换多行与块标量 description', () => {
    const src = '---\nname: x\ndescription: >\n  old line 1\n  old line 2\nother: 1\n---\n\n# Body\n';
    const out = replaceFrontmatterDescription(src, 'new desc');
    expect(out).toBe('---\nname: x\ndescription: new desc\nother: 1\n---\n\n# Body\n');
  });

  it('runTriggerEval 计算命中率与总分并限制并发', async () => {
    let active = 0;
    let maxActive = 0;
    const res = await runTriggerEval(
      {
        target: 'skill:cosyee:browser',
        description: '测试候选描述',
        queries: [
          { query: '帮我打开网页截图', shouldTrigger: true },
          { query: '帮我算一下 1+1', shouldTrigger: false },
        ],
        runsPerQuery: 3,
        threshold: 0.5,
      },
      {
        oneShot: async (_sys, user) => {
          active++;
          maxActive = Math.max(maxActive, active);
          await new Promise((r) => setTimeout(r, 10));
          active--;
          return user.includes('打开网页') ? '{"skill": "cosyee:browser"}' : '{"skill": null}';
        },
        concurrency: 2,
      },
    );
    expect(maxActive).toBeLessThanOrEqual(2);
    expect(res.passed).toBe(2);
    expect(res.total).toBe(2);
    expect(res.results[0]).toMatchObject({ triggers: 3, runs: 3, rate: 1, pass: true });
    expect(res.results[1]).toMatchObject({ triggers: 0, runs: 3, rate: 0, pass: true });
  });
});
