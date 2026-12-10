import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Manager } from '../claude/manager.js';
import { setSourceRepo } from '../skillAssets.js';
import { EvolveValidationError } from './apply.js';
import { IssueStore } from './issues.js';
import { PointRegistry } from './points.js';
import {
  AUTO_RECHECK_STRUCT_NOTE,
  computeSkillHash,
  computeSkillHashes,
  deriveSkillOptView,
  replaceFrontmatterDescription,
  SkillOptStore,
} from './skillOpt.js';
import { isBuiltinTarget, setUserSkillConfigDir } from './targets.js';
import { runTriggerEval, TRIGGER_PASS_BAR } from './triggerEval.js';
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
    expect(view.stages.struct.checks?.length).toBe(10);
    expect(view.locks.effect).toBeTruthy();
    expect(view.locks.improve).toBeTruthy();
    expect(() => store.getView('agent:research')).toThrow();
    expect(() => store.getView('skill:plugin:foo')).toThrow();
  });

  it('可见清单选最近非隐藏缓存，排除关闭、仅手动和短名重叠的 skill', async () => {
    const manager = Object.create(Manager.prototype) as Manager;
    const skills = ['cosyee:browser', 'mytool', 'manual', 'plugin:overlap', 'off'].map(name => ({ name, mode: 'on' }));
    const cwd = dataHome;
    const external = ['mytool', 'manual', 'plugin:overlap', 'off'].map(name => ({
      name, dir: path.join(userSkillsRoot, 'skills', 'mytool'), source: 'userSettings',
    }));
    Object.assign(manager, {
      cwdOf: new Map(['hidden', 'new', 'old'].map(id => [id, cwd])),
      contextCache: new Map(['old', 'new', 'hidden'].map(id => [id, { skills }])),
      sessions: { get: async (id: string) => ({ id, cwd, lastActiveAt: id === 'hidden' ? 3 : id === 'new' ? 2 : 1, hidden: id === 'hidden' }) },
      scanDiskSkills: () => external, scanSyncedSkills: () => new Map(),
      skillModes: () => ({ manual: 'user-invocable-only', off: 'off' }), activeOverlapBases: () => new Set(['overlap']),
    });
    const result = await manager.listModelVisibleSkills();
    expect(result).toMatchObject({ source: 'session', sessionId: 'new', catalog: [
      { name: 'cosyee:browser', target: 'skill:cosyee:browser' }, { name: 'mytool', target: 'skill:user:mytool' },
    ] });
    Object.assign(manager, { contextCache: new Map() });
    expect(await manager.listModelVisibleSkills()).toMatchObject({ source: 'default', catalog: expect.arrayContaining([{ name: 'cosyee:browser',
      target: 'skill:cosyee:browser', description: '控制内置浏览器执行页面操作。' }]) });
  });

  it('程序失败强制 issue，同时解锁 improve；pattern 仅作提议', () => {
    const target = 'skill:cosyee:browser';
    const file = path.join(dataHome, 'assets', 'browser', 'SKILL.md');
    fs.writeFileSync(file, '---\nname: browser\ndescription: ok\n---\n' + 'a'.repeat(5100));
    const result = store.recordResult({ target, stage: 'struct', status: 'pass', summary: '检查', pattern: 'domain' });
    expect(result.stages.struct.checks?.find(c => c.id === 'body_chars')).toMatchObject({ ok: 'warn' });
    expect(result.stages.struct.status).toBe('issue');
    expect(result.locks.improve).toBeUndefined();
  });

  it('trigger stolen 校验并持久化', () => {
    const input = { target: 'skill:cosyee:browser', stage: 'trigger', status: 'pass', summary: '触发统计' } as const;
    const stats = { queries: 1, train: 0, test: 1, runsPerQuery: 3, threshold: 0.5 };
    const row = { query: '查看网页', by: 'search', count: 2, runs: 3 };
    expect(() => store.recordResult({ ...input, trigger: { ...stats, stolen: Array(51).fill(row) } })).toThrow(/stolen/);
    expect(() => store.recordResult({ ...input, trigger: { ...stats, stolen: [{ ...row, runs: NaN }] } })).toThrow(/stolen/);
    store.recordResult({ ...input, trigger: { ...stats, stolen: [row] } });
    expect(store.getView(input.target).stages.trigger.trigger?.stolen).toEqual([row]);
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
    expect(checks.filter((c) => c.by === 'program')).toHaveLength(10);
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

  it('improve keep=true 自动写入、hash 不过期且支持撤销；文件再修改后撤销报 409', () => {
    // 非法路径被拒
    expect(() =>
      store.recordResult({
        target: 'skill:user:mytool',
        stage: 'improve',
        status: 'pass',
        summary: '坏路径',
        improve: { iteration: 1, keep: true, files: [{ path: '../escape.md', after: 'x' }] },
      }),
    ).toThrow(/不安全/);

    // 自装 skill improve 写回 keep=true：自动写入磁盘、记录 changeId、hash 重算不过期
    const skillPath = path.join(userSkillsRoot, 'skills', 'mytool', 'SKILL.md');
    const orig = fs.readFileSync(skillPath, 'utf8').replace(/\r\n/g, '\n');
    const updated = orig + '\n新增说明。\n';
    const v1 = store.recordResult({
      target: 'skill:user:mytool',
      stage: 'improve',
      status: 'pass',
      summary: '第 1 轮改进',
      improve: { iteration: 1, keep: true, files: [{ path: 'SKILL.md', after: updated }], note: '补充说明' },
    });
    expect(v1.stages.improve.improve?.files[0]?.before).toBe(orig);
    expect(v1.stages.improve.improve?.decision).toBe('applied');
    expect(v1.stages.improve.improve?.changeId).toBeTruthy();
    expect(v1.view.improve).toBe('pass'); // hash 已重算，不会立刻 stale
    expect(fs.readFileSync(skillPath, 'utf8')).toBe(updated);
    expect(v1.history[0]?.text).toContain('已自动采用正文改动');

    // 撤销还原文件并重算 hash
    const v2 = store.stageAction({ target: 'skill:user:mytool', stage: 'improve', action: 'revert' });
    expect(v2.stages.improve.improve?.decision).toBe('reverted');
    expect(v2.view.improve).toBe('pass');
    expect(fs.readFileSync(skillPath, 'utf8')).toBe(orig);
    expect(v2.history[0]?.text).toContain('已撤销');

    // 再次自动写入后，外部修改文件 → 撤销应抛 status=409
    const updated2 = orig + '\n第二轮说明。\n';
    store.recordResult({
      target: 'skill:user:mytool',
      stage: 'improve',
      status: 'pass',
      summary: '第 2 轮改进',
      improve: { iteration: 2, keep: true, files: [{ path: 'SKILL.md', after: updated2 }] },
    });
    fs.writeFileSync(skillPath, updated2 + '\n人工又改了一行\n', 'utf8');
    try {
      store.stageAction({ target: 'skill:user:mytool', stage: 'improve', action: 'revert' });
      expect.unreachable('应当抛出 409 冲突错误');
    } catch (e) {
      expect(e).toBeInstanceOf(EvolveValidationError);
      expect((e as EvolveValidationError).status).toBe(409);
      expect((e as Error).message).toContain('已被再次修改');
    }
  });

  it('improve keep=false 不写盘；留出集缺失 400、未通过不写盘；cases/effect 留出集校验；evolve 自身保持 pending', () => {
    // cases 校验：重复 id / 非法 split 返回 400
    expect(() =>
      store.recordResult({
        target: 'skill:cosyee:browser',
        stage: 'cases',
        status: 'pass',
        summary: '重复 id',
        cases: [
          { id: 1, prompt: 'a', expectations: ['e'], source: 'official', split: 'dev' },
          { id: 1, prompt: 'b', expectations: ['e'], source: 'official', split: 'holdout' },
        ],
      }),
    ).toThrow(/重复/);
    expect(() =>
      store.recordResult({
        target: 'skill:cosyee:browser',
        stage: 'cases',
        status: 'pass',
        summary: '非法 split',
        cases: [{ id: 1, prompt: 'a', expectations: ['e'], source: 'official', split: 'test' as 'dev' }],
      }),
    ).toThrow(/split/);

    // 写入带 holdout 的 cases
    store.recordResult({
      target: 'skill:cosyee:browser',
      stage: 'cases',
      status: 'pass',
      summary: '开发 2 / 留出 1',
      cases: [
        { id: 1, prompt: 'dev1', expectations: ['e1'], source: 'official', split: 'dev' },
        { id: 2, prompt: 'dev2', expectations: ['e2'], source: 'official', split: 'dev' },
        { id: 3, prompt: 'hold1', expectations: ['e3'], source: 'official', split: 'holdout' },
      ],
    });

    // effect 引用 holdout 用例 → 400
    expect(() =>
      store.recordResult({
        target: 'skill:cosyee:browser',
        stage: 'effect',
        status: 'pass',
        summary: '误用了留出集',
        effect: { runsPerCase: 3, runs: [{ caseId: 3, withPass: 1, basePass: 0, total: 1 }] },
      }),
    ).toThrow(/留出集/);

    const browserPath = path.join(dataHome, 'assets', 'browser', 'SKILL.md');
    const orig = fs.readFileSync(browserPath, 'utf8').replace(/\r\n/g, '\n');

    // 存在留出集但 keep=true 缺 holdout → 400
    expect(() =>
      store.recordResult({
        target: 'skill:cosyee:browser',
        stage: 'improve',
        status: 'pass',
        summary: '缺 holdout',
        improve: { iteration: 1, keep: true, files: [{ path: 'SKILL.md', after: orig + '\nx\n' }] },
      }),
    ).toThrow(/留出集/);

    // holdout.passed=false → 不写盘，decision=discarded
    const vFail = store.recordResult({
      target: 'skill:cosyee:browser',
      stage: 'improve',
      status: 'issue',
      summary: '留出集未过',
      improve: {
        iteration: 1,
        keep: true,
        files: [{ path: 'SKILL.md', after: orig + '\nx\n' }],
        holdout: { pass: 0, total: 1, baselinePass: 1, passed: false },
      },
    });
    expect(vFail.stages.improve.improve?.decision).toBe('discarded');
    expect(vFail.history[0]?.text).toContain('留出集');
    expect(fs.readFileSync(browserPath, 'utf8').replace(/\r\n/g, '\n')).toBe(orig);

    // keep=false → 不写盘，记录 reason
    const vNoKeep = store.recordResult({
      target: 'skill:cosyee:browser',
      stage: 'improve',
      status: 'pass',
      summary: '不保留',
      improve: {
        iteration: 2,
        keep: false,
        reason: '体积增长超 10% 且无失败用例支撑',
        files: [{ path: 'SKILL.md', after: orig + '\ny\n' }],
      },
    });
    expect(vNoKeep.stages.improve.improve?.decision).toBe('discarded');
    expect(vNoKeep.stages.improve.improve?.reason).toBe('体积增长超 10% 且无失败用例支撑');
    expect(vNoKeep.history[0]?.text).toContain('体积增长超 10%');
    expect(fs.readFileSync(browserPath, 'utf8').replace(/\r\n/g, '\n')).toBe(orig);

    // cosyee:evolve 自身 keep=true 保持 pending，不自动写盘
    const vSelf = store.recordResult({
      target: 'skill:cosyee:evolve',
      stage: 'improve',
      status: 'pass',
      summary: 'evolve 自身改进',
      improve: { iteration: 1, keep: true, files: [{ path: 'SKILL.md', after: '---\nname: evolve\ndescription: evolve\n---\n# Updated\n' }] },
    });
    expect(vSelf.stages.improve.improve?.decision).toBe('pending');
    expect(vSelf.history[0]?.text).toContain('不支持自动写入');
  });

  it('trigger 按 0.8 门槛定状态，keep=true 自动写入且可撤销；skip / reset 正常工作', () => {
    const browserPath = path.join(dataHome, 'assets', 'browser', 'SKILL.md');
    const orig = fs.readFileSync(browserPath, 'utf8');

    // 未达 0.8 门槛 → 自动判定为 issue，keep=false 不写盘
    const low = store.recordResult({
      target: 'skill:cosyee:browser',
      stage: 'trigger',
      status: 'pass',
      summary: '触发率偏低',
      trigger: {
        queries: 10,
        train: 6,
        test: 4,
        runsPerQuery: 3,
        threshold: 0.5,
        baseScore: 0.5,
        bestScore: 0.75,
        keep: false,
        reason: '未达到 80% 门槛',
      },
    });
    expect(low.view.trigger).toBe('issue');
    expect(low.stages.trigger.trigger?.passed).toBe(false);
    expect(low.stages.trigger.trigger?.passBar).toBe(TRIGGER_PASS_BAR);
    expect(low.stages.trigger.trigger?.decision).toBe('discarded');
    expect(fs.readFileSync(browserPath, 'utf8')).toBe(orig);

    // keep=true 但新 description 未达门槛 / 不优于原版 → 服务端拒绝写入；写回体的 passBar、decision、changeId 不被采信
    const blocked = store.recordResult({
      target: 'skill:cosyee:browser',
      stage: 'trigger',
      status: 'pass',
      summary: '模型想保留',
      trigger: {
        queries: 10,
        train: 6,
        test: 4,
        runsPerQuery: 3,
        threshold: 0.5,
        passBar: 0.5,
        baseScore: 0.5,
        bestScore: 0.75,
        descAfter: '新描述',
        keep: true,
        decision: 'applied',
        changeId: 'fake-change',
      },
    });
    expect(blocked.view.trigger).toBe('issue');
    expect(blocked.stages.trigger.trigger?.passBar).toBe(TRIGGER_PASS_BAR);
    expect(blocked.stages.trigger.trigger?.decision).toBe('discarded');
    expect(blocked.stages.trigger.trigger?.changeId).toBeUndefined();
    expect(blocked.stages.trigger.trigger?.reason).toContain('未达门槛');
    expect(fs.readFileSync(browserPath, 'utf8')).toBe(orig);
    const notBetter = store.recordResult({
      target: 'skill:cosyee:browser',
      stage: 'trigger',
      status: 'pass',
      summary: '持平',
      trigger: { queries: 4, train: 2, test: 2, runsPerQuery: 3, threshold: 0.5, baseScore: 0.9, bestScore: 0.9, descAfter: '新描述', keep: true },
    });
    expect(notBetter.stages.trigger.trigger?.decision).toBe('discarded');
    expect(notBetter.stages.trigger.trigger?.reason).toContain('未高于原版');
    expect(fs.readFileSync(browserPath, 'utf8')).toBe(orig);

    // 达标且 keep=true → 自动写入 description，hash 不过期，可撤销
    const applied = store.recordResult({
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
        keep: true,
      },
    });
    expect(applied.view.trigger).toBe('pass');
    expect(applied.stages.trigger.trigger?.passed).toBe(true);
    expect(applied.stages.trigger.trigger?.decision).toBe('applied');
    expect(applied.stages.trigger.trigger?.changeId).toBeTruthy();
    const disk = fs.readFileSync(browserPath, 'utf8');
    expect(disk).toContain('网页打开、点击、填表、截图与抓取时使用。');

    const reverted = store.stageAction({ target: 'skill:cosyee:browser', stage: 'trigger', action: 'revert' });
    expect(reverted.stages.trigger.trigger?.decision).toBe('reverted');
    expect(reverted.view.trigger).toBe('pass');
    expect(fs.readFileSync(browserPath, 'utf8')).toBe(orig);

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
    expect(res.accuracy).toBe(1);
    expect(res.passBar).toBe(0.8);
    expect(res.meetsBar).toBe(true);
    expect(res.results[0]).toMatchObject({ picked: { 'cosyee:browser': 3 }, triggers: 3, runs: 3, rate: 1, pass: true });
    expect(res.results[1]).toMatchObject({ picked: { '(无)': 3 }, triggers: 0, runs: 3, rate: 0, pass: true });
  });

  it('双维 hash：只改 description 时 improve/effect/cases 不 stale，struct/trigger stale；改子技能文件全 stale', () => {
    const target = 'skill:cosyee:browser';
    const browserDir = path.join(dataHome, 'assets', 'browser');
    const skillFile = path.join(browserDir, 'SKILL.md');
    write(path.join(browserDir, 'mobile', 'references', 'x.md'), '# Mobile Ref\n旧内容\n');

    // 完成全部 5 个阶段（先录 cases 再录 struct，保证 min_cases 程序项通过）
    nowVal += 1000;
    store.recordResult({
      target,
      stage: 'cases',
      status: 'pass',
      summary: '用例完成',
      cases: [
        { id: 1, prompt: 'p1', expectations: ['e1'], source: 'official', split: 'dev' },
        { id: 2, prompt: 'p2', expectations: ['e2'], source: 'official', split: 'dev' },
        { id: 3, prompt: 'p3', expectations: ['e3'], source: 'official', split: 'dev' },
      ],
    });
    nowVal += 1000;
    store.recordResult({
      target,
      stage: 'struct',
      status: 'pass',
      summary: '结构通过',
      checks: [{ id: 'desc_fit', rule: '描述与正文契合', by: 'model', ok: true, value: '契合' }],
    });
    nowVal += 1000;
    store.recordResult({
      target,
      stage: 'effect',
      status: 'pass',
      summary: '效果评估完成',
      effect: { runsPerCase: 1, runs: [{ caseId: 1, withPass: 1, basePass: 0, total: 1 }] },
    });
    nowVal += 1000;
    store.recordResult({
      target,
      stage: 'improve',
      status: 'pass',
      summary: '不保留',
      improve: { iteration: 1, keep: false, files: [{ path: 'SKILL.md', after: fs.readFileSync(skillFile, 'utf8') }] },
    });
    nowVal += 1000;
    store.recordResult({
      target,
      stage: 'trigger',
      status: 'pass',
      summary: '触发达标',
      trigger: { queries: 4, train: 2, test: 2, runsPerQuery: 3, threshold: 0.5, baseScore: 0.9, keep: false },
    });

    // 只改 description：cases/effect/improve 不 stale；struct/trigger 变 stale，且 struct 模型项带 stale: true
    const origMd = fs.readFileSync(skillFile, 'utf8');
    fs.writeFileSync(skillFile, replaceFrontmatterDescription(origMd, '仅修改后的新描述文本。'), 'utf8');
    const afterDesc = store.getView(target);
    expect(afterDesc.view.cases).toBe('pass');
    expect(afterDesc.view.effect).toBe('pass');
    expect(afterDesc.view.improve).toBe('pass');
    expect(afterDesc.view.struct).toBe('stale');
    expect(afterDesc.view.trigger).toBe('stale');
    const modelCheck = afterDesc.stages.struct.checks?.find((c) => c.id === 'desc_fit');
    expect(modelCheck?.stale).toBe(true);
    expect(afterDesc.stages.struct.checks?.filter((c) => c.by === 'program').every((c) => !c.stale)).toBe(true);

    // 还原 description 后恢复非 stale，再修改子技能文件 mobile/references/x.md → 全部 5 阶段 stale
    fs.writeFileSync(skillFile, origMd, 'utf8');
    expect(store.getView(target).view.struct).toBe('pass');
    write(path.join(browserDir, 'mobile', 'references', 'x.md'), '# Mobile Ref\n新内容\n');
    const afterSub = store.getView(target);
    expect(afterSub.view).toEqual({
      struct: 'stale',
      cases: 'stale',
      effect: 'stale',
      improve: 'stale',
      trigger: 'stale',
    });
  });

  it('旧记录只有 hash（无 bodyHash）时退回整体 hash 比较', () => {
    const oldFiles = { 'SKILL.md': '---\nname: x\ndescription: old\n---\n# Body\n' };
    const newFiles = { 'SKILL.md': '---\nname: x\ndescription: new\n---\n# Body\n' };
    const oldHash = computeSkillHash(oldFiles);
    const state = {
      target: 'skill:cosyee:browser',
      stages: {
        struct: { status: 'pass' as const, hash: oldHash },
        cases: { status: 'pass' as const, hash: oldHash },
        effect: { status: 'pass' as const, hash: oldHash },
        improve: { status: 'pass' as const, hash: oldHash },
        trigger: { status: 'pass' as const, hash: oldHash },
      },
      history: [],
    };
    // 相同内容不 stale
    const same = deriveSkillOptView(state, computeSkillHashes(oldFiles));
    expect(same.view.cases).toBe('pass');
    expect(same.view.improve).toBe('pass');
    // 改 description 时因为旧记录没有 bodyHash，退回整体 hash 比较，全部 stale
    const changed = deriveSkillOptView(state, computeSkillHashes(newFiles));
    expect(changed.view.cases).toBe('stale');
    expect(changed.view.improve).toBe('stale');
    expect(changed.view.struct).toBe('stale');
  });

  it('staleBy 计算、effect 重跑保存 prevEffect 与 trigger 自动复检回调', async () => {
    const target = 'skill:user:mytool';
    const skillPath = path.join(userSkillsRoot, 'skills', 'mytool', 'SKILL.md');
    const orig = fs.readFileSync(skillPath, 'utf8').replace(/\r\n/g, '\n');

    // 1. struct → cases → effect
    nowVal += 1000;
    store.recordResult({
      target,
      stage: 'struct',
      status: 'pass',
      summary: '结构检查通过',
      checks: [{ id: 'desc_fit', rule: '描述与正文契合', by: 'model', ok: false, value: '旧问题' }],
    });
    nowVal += 1000;
    store.recordResult({
      target,
      stage: 'cases',
      status: 'pass',
      summary: '用例完成',
      cases: [{ id: 1, prompt: 'p1', expectations: ['e1'], source: 'official', split: 'dev' }],
    });
    nowVal += 1000;
    const eff1 = { runsPerCase: 3, runs: [{ caseId: 1, withPass: 1, basePass: 1, total: 3 }] };
    store.recordResult({ target, stage: 'effect', status: 'issue', summary: '首次评估', effect: eff1 });

    // 2. improve 自动应用正文改动 → cases / effect / struct 变 stale，staleBy 指向 improve
    nowVal += 1000;
    const vImp = store.recordResult({
      target,
      stage: 'improve',
      status: 'pass',
      summary: '改进正文',
      improve: { iteration: 1, keep: true, files: [{ path: 'SKILL.md', after: orig + '\n新规则。\n' }] },
    });
    expect(vImp.view.cases).toBe('stale');
    expect(vImp.view.effect).toBe('stale');
    expect(vImp.view.struct).toBe('stale');
    expect(vImp.staleBy).toEqual({ struct: 'improve', cases: 'improve', effect: 'improve' });

    // 3. trigger 自动应用 description 改动 → improve 仍为 pass（bodyHash 未变），struct staleBy 更新为 trigger
    nowVal += 1000;
    const vTrig = store.recordResult({
      target,
      stage: 'trigger',
      status: 'pass',
      summary: '触发达标',
      trigger: {
        queries: 4,
        train: 2,
        test: 2,
        runsPerQuery: 3,
        threshold: 0.5,
        baseScore: 0.5,
        bestScore: 1,
        descBefore: '自装工具说明。',
        descAfter: '运行自装工具处理常见任务时使用。',
        keep: true,
      },
    });
    expect(vTrig.view.improve).toBe('pass');
    expect(vTrig.view.trigger).toBe('pass');
    expect(vTrig.view.struct).toBe('stale');
    expect(vTrig.staleBy).toEqual({ struct: 'trigger', cases: 'improve', effect: 'improve' });

    // 4. trigger 写回后满足条件调用自动复检回调，并记入历史；struct 写回不会触发
    const calls: { target: string; stage: 'struct'; note: string }[] = [];
    const triggered = await store.maybeAutoRecheckStruct(target, 'trigger', vTrig, async (req) => {
      calls.push(req);
      store.markStarted(req.target, req.stage, 'auto-struct-1', store.workDirOf(req.target));
    });
    expect(triggered).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({ target, stage: 'struct', note: AUTO_RECHECK_STRUCT_NOTE });
    const afterAuto = store.getView(target);
    expect(afterAuto.view.struct).toBe('run');
    expect(afterAuto.history[0]).toMatchObject({ stage: 'struct', text: '本轮结束，已自动发起结构复检' });

    // struct 已在 run 时不再重复触发；struct 写回自身也不触发
    const triggeredAgain = await store.maybeAutoRecheckStruct(target, 'trigger', afterAuto, async (req) => {
      calls.push(req);
    });
    expect(triggeredAgain).toBe(false);
    const vStructDone = store.recordResult({ target, stage: 'struct', status: 'pass', summary: '复检通过' });
    const fromStruct = await store.maybeAutoRecheckStruct(target, 'struct', vStructDone, async (req) => {
      calls.push(req);
    });
    expect(fromStruct).toBe(false);
    expect(calls).toHaveLength(1);

    // 回调抛错时只记日志返回 false，不抛出
    fs.writeFileSync(skillPath, replaceFrontmatterDescription(fs.readFileSync(skillPath, 'utf8'), '再改描述'), 'utf8');
    const vStaleAgain = store.getView(target);
    expect(vStaleAgain.view.struct).toBe('stale');
    const failedAuto = await store.maybeAutoRecheckStruct(target, 'trigger', vStaleAgain, async () => {
      throw new Error('模拟启动失败');
    });
    expect(failedAuto).toBe(false);

    // 5. effect 重跑（bodyHash 与首次不同）保存 prevEffect；同 bodyHash 再跑不覆盖 prevEffect
    nowVal += 1000;
    const eff2 = { runsPerCase: 3, runs: [{ caseId: 1, withPass: 3, basePass: 1, total: 3 }] };
    const vEff2 = store.recordResult({ target, stage: 'effect', status: 'pass', summary: '复评通过', effect: eff2 });
    expect(vEff2.stages.effect.prevEffect).toEqual(eff1);
    expect(vEff2.stages.effect.effect).toEqual(eff2);

    nowVal += 1000;
    const eff3 = { runsPerCase: 3, runs: [{ caseId: 1, withPass: 2, basePass: 1, total: 3 }] };
    const vEff3 = store.recordResult({ target, stage: 'effect', status: 'pass', summary: '同版本再评', effect: eff3 });
    expect(vEff3.stages.effect.prevEffect).toEqual(eff1);
    expect(vEff3.stages.effect.effect).toEqual(eff3);
  });

  it('adoptContinuedSession：切换活跃跟踪与阶段会话指针，原会话空闲不误标 issue，新会话空闲才标', () => {
    const target = 'skill:cosyee:browser';
    store.markStarted(target, 'struct', 'sess-a', '/dir/a');
    expect(store.adoptContinuedSession('sess-a', 'sess-b', { target, stage: 'struct' }, '/dir/b')).toBe(true);

    // 原会话被中断回空闲时不误标 issue
    expect(store.onSessionIdle('sess-a')).toBe(false);
    const mid = store.getView(target);
    expect(mid.view.struct).toBe('run');
    expect(mid.stages.struct.sessionId).toBe('sess-b');
    expect(mid.stages.struct.sessionCwd).toBe('/dir/b');

    // 新会话未写回结果即空闲时才标 issue
    expect(store.onSessionIdle('sess-b')).toBe(true);
    expect(store.getView(target).view.struct).toBe('issue');
  });
});
