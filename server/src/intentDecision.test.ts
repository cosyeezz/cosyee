import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import {
  DEFAULT_PROMPT_COUNTDOWN,
  type Decision,
  type PendingPrompt,
  type PromptCountdownSettings,
} from '@cosyee/shared';
import { DecisionStore, MAX_DECISIONS_PER_SESSION, parseDecisionsMarkdown, renderDecisions } from './claude/decisionStore.js';
import { Runner } from './claude/runner.js';
import {
  CONFIRM_INTENT_TOOL,
  CosyeeMcp,
  MCP_SERVER,
  RECORD_DECISION_TOOL,
} from './delegate/mcp.js';
import { DelegateJobs } from './delegate/jobs.js';
import { startServer } from './server.js';
import { sanitizePromptCountdown, StateStore } from './workspaces.js';
import { TestStores } from '../test-setup/state-stores.js';

type Json = Record<string, any>;

const SID = '11111111-2222-4333-8444-555555555555';
const cfg = { model: 'haiku', effort: 'low' } as const;

function makeTempDir(prefix = 'cosyee-intent-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeRunner(opts: {
  stateDir?: string;
  countdown?: () => PromptCountdownSettings;
  now?: () => number;
} = {}) {
  const stateDir = opts.stateDir ?? makeTempDir();
  const decisionStore = new DecisionStore(stateDir);
  const log = {
    prompts: [] as PendingPrompt[][],
    decisions: [] as Decision[][],
    modes: [] as string[],
    planAutoApproved: [] as { promptId: string; toolUseId?: string }[],
  };
  const writes: Json[] = [];
  const r = new Runner({
    sessionId: SID,
    cwd: process.cwd(),
    isNew: true,
    config: { ...cfg },
    decisionStore,
    promptCountdown: opts.countdown,
    now: opts.now,
    hooks: {
      onEvent: () => {},
      onStatus: () => {},
      onSettings: () => {},
      onTurnEnd: () => {},
      onExit: () => {},
      onPrompts: (items) => log.prompts.push(items),
      onDecisions: (items) => log.decisions.push(items),
      onMode: (mode) => log.modes.push(mode),
      onPlanAutoApproved: (promptId, toolUseId) => log.planAutoApproved.push({ promptId, toolUseId }),
    },
  });
  const anyR = r as any;
  anyR.proc = {
    pid: undefined,
    stdin: {
      writable: true,
      destroyed: false,
      write: (s: string) => writes.push(JSON.parse(s)),
      end() {},
    },
  };
  anyR._status = 'running';
  anyR.mcp = new CosyeeMcp({
    jobs: new DelegateJobs(),
    ctx: () => {
      throw new Error('no backend');
    },
    extra: [
      {
        def: CONFIRM_INTENT_TOOL,
        call: (args, meta) => anyR.handleConfirmIntent(args ?? {}, meta),
      },
      {
        def: RECORD_DECISION_TOOL,
        call: async (args, meta) => anyR.handleRecordDecision(args ?? {}, meta),
      },
    ],
  });
  return { r, anyR, log, writes, decisionStore, stateDir };
}

function callMcpTool(r: Runner, requestId: string, name: string, args: Json, toolUseId?: string): void {
  r.handleMessage({
    type: 'control_request',
    request_id: requestId,
    request: {
      subtype: 'mcp_message',
      server_name: MCP_SERVER,
      message: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name,
          arguments: args,
          ...(toolUseId ? { _meta: { 'claudecode/toolUseId': toolUseId } } : {}),
        },
      },
    },
  });
}

function mcpResultOf(writes: Json[], requestId: string): Json | undefined {
  const w = writes.find((x) => x.type === 'control_response' && x.response?.request_id === requestId);
  return w?.response?.response?.mcp_response?.result;
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

afterEach(() => {
  vi.useRealTimers();
});

describe('DecisionStore 与 renderDecisions', () => {
  it('追加、换行折空格、整份替换与原子落盘；旧非空时拒绝清空', () => {
    const dir = makeTempDir();
    try {
      const store = new DecisionStore(dir);
      expect(store.list(SID)).toEqual([]);

      const r1 = store.append(SID, '采用方案 A', 100);
      expect(r1.ok).toBe(true);
      if (!r1.ok) return;
      expect(r1.count).toBe(1);
      expect(r1.added).toEqual([{ text: '采用方案 A', at: 100 }]);
      expect(fs.existsSync(store.filePath(SID))).toBe(true);
      expect(fs.readFileSync(store.filePath(SID), 'utf8')).toBe('- 采用方案 A\n');

      // 批量追加：纯多行（忽略空行）
      const r2 = store.append(SID, '改用方案 B\n\n  补充约定 C  \n', 200);
      expect(r2.ok).toBe(true);
      if (!r2.ok) return;
      expect(r2.count).toBe(2);
      expect(r2.items).toEqual([
        { text: '采用方案 A', at: 100 },
        { text: '改用方案 B', at: 200 },
        { text: '补充约定 C', at: 200 },
      ]);

      // 批量追加：带「- 」的多行（忽略空行）
      const r3 = store.append(SID, '- 第四条\n\n- 第五条', 250);
      expect(r3.ok).toBe(true);
      if (!r3.ok) return;
      expect(r3.count).toBe(2);
      expect(r3.added).toEqual([
        { text: '第四条', at: 250 },
        { text: '第五条', at: 250 },
      ]);

      // 新实例从磁盘 md 读回
      const store2 = new DecisionStore(dir);
      expect(store2.list(SID).map((x) => x.text)).toEqual([
        '采用方案 A',
        '改用方案 B',
        '补充约定 C',
        '第四条',
        '第五条',
      ]);

      // 整份替换：全部置为替换时刻
      const rep = store.replaceAll(SID, '- 最终采用方案 B\n- 跳过旧方案', 300);
      expect(rep.ok).toBe(true);
      if (!rep.ok) return;
      expect(rep.count).toBe(2);
      expect(rep.items).toEqual([
        { text: '最终采用方案 B', at: 300 },
        { text: '跳过旧方案', at: 300 },
      ]);

      // 新列表为空且旧列表非空：防误删拒绝，原纪要不变、不新增归档
      const archiveBefore = store.archiveVersions(SID);
      const clr = store.replaceAll(SID, '   \n  ', 400);
      expect(clr.ok).toBe(false);
      if (!clr.ok) expect(clr.error).toContain('整理后为空（原 2 条），删得过多，未替换');
      expect(store.list(SID).map((x) => x.text)).toEqual(['最终采用方案 B', '跳过旧方案']);
      expect(fs.existsSync(store.filePath(SID))).toBe(true);
      expect(store.archiveVersions(SID)).toEqual(archiveBefore);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('整理前自动归档旧版本：标题/条目可解析、内容未变与追加不归档、删除会话清理归档', () => {
    const dir = makeTempDir();
    try {
      const store = new DecisionStore(dir);
      const archiveFile = store.archivePath(SID);
      expect(archiveFile).toBe(path.resolve(dir, 'decisions', `${SID}.archive.md`));
      expect(store.archiveVersions(SID)).toEqual([]);
      expect(store.archivedCount(SID)).toBe(0);

      expect(store.append(SID, '- 甲\n- 乙\n- 丙', 1000).ok).toBe(true);
      const rep1 = store.replaceAll(SID, '- 甲\n- 丁', 2000);
      expect(rep1.ok).toBe(true);
      if (!rep1.ok) return;
      expect(fs.readFileSync(archiveFile, 'utf8')).toBe(
        '## 第 1 版 · 1970-01-01T00:00:02.000Z · 3 → 2\n- 甲\n- 乙\n- 丙\n',
      );
      expect(store.archiveVersions(SID)).toEqual([
        { version: 1, at: '1970-01-01T00:00:02.000Z', from: 3, to: 2, items: ['甲', '乙', '丙'] },
      ]);
      expect(store.archivedCount(SID)).toBe(2);
      const items1 = store.list(SID);
      expect(renderDecisions(items1, archiveFile)).toContain(
        `整理前的完整纪要已归档在 ${archiveFile}，确认缺信息时可读取。`,
      );
      expect(renderDecisions(items1)).not.toContain('整理前的完整纪要已归档');

      // 内容未变：即使时间不同也不归档
      expect(store.replaceAll(SID, '- 甲\n- 丁', 3000).ok).toBe(true);
      expect(store.archiveVersions(SID)).toHaveLength(1);

      // append 不归档
      expect(store.append(SID, '戊', 3500).ok).toBe(true);
      expect(store.archiveVersions(SID)).toHaveLength(1);
      expect(store.archivedCount(SID)).toBe(2);

      // 第二次变化：追加第 2 版，历版被移出条目的并集去重计数
      expect(store.replaceAll(SID, '- 甲\n- 己', 4000).ok).toBe(true);
      const versions = store.archiveVersions(SID);
      expect(versions).toHaveLength(2);
      expect(versions[1]).toEqual({
        version: 2,
        at: '1970-01-01T00:00:04.000Z',
        from: 3,
        to: 2,
        items: ['甲', '丁', '戊'],
      });
      expect(store.archivedCount(SID)).toBe(4);
      const raw = fs.readFileSync(archiveFile, 'utf8');
      expect(raw).toContain('- 乙\n- 丙\n\n## 第 2 版 · 1970-01-01T00:00:04.000Z · 3 → 2');

      store.delete(SID);
      expect(fs.existsSync(archiveFile)).toBe(false);
      expect(store.archiveVersions(SID)).toEqual([]);
      expect(store.archivedCount(SID)).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('防误删阈值：旧不少于 8 条时删超 3/4 拒绝；未超限或旧少于 8 条允许（含空列表边界）', () => {
    const dir = makeTempDir();
    try {
      const store = new DecisionStore(dir);
      // 旧为空时允许空列表（无变更）
      expect(store.replaceAll(SID, '', 10).ok).toBe(true);
      expect(store.archiveVersions(SID)).toEqual([]);

      // 8 -> 1 拒绝，原纪要不变且不产生归档
      const eight = Array.from({ length: 8 }, (_, i) => `- 条目 ${i + 1}`).join('\n');
      expect(store.append(SID, eight, 100).ok).toBe(true);
      const rej = store.replaceAll(SID, '- 只剩一条', 200);
      expect(rej.ok).toBe(false);
      if (!rej.ok) expect(rej.error).toContain('整理后只剩 1 条（原 8 条），删得过多，未替换');
      expect(store.list(SID)).toHaveLength(8);
      expect(fs.existsSync(store.archivePath(SID))).toBe(false);
      expect(store.archivedCount(SID)).toBe(0);

      // 8 -> 2 恰好保留 1/4：允许
      expect(store.replaceAll(SID, '- 条目 1\n- 条目 2', 300).ok).toBe(true);
      expect(store.archiveVersions(SID)).toHaveLength(1);
      expect(store.archivedCount(SID)).toBe(6);

      // 44 -> 10 拒绝；44 -> 11 恰好 1/4 允许
      const SID2 = '22222222-2222-4333-8444-555555555555';
      expect(store.append(SID2, Array.from({ length: 44 }, (_, i) => `- 项 ${i + 1}`).join('\n'), 100).ok).toBe(true);
      const rej44 = store.replaceAll(SID2, Array.from({ length: 10 }, (_, i) => `- 项 ${i + 1}`).join('\n'), 200);
      expect(rej44.ok).toBe(false);
      if (!rej44.ok) expect(rej44.error).toContain('整理后只剩 10 条（原 44 条），删得过多，未替换');
      expect(store.list(SID2)).toHaveLength(44);
      expect(fs.existsSync(store.archivePath(SID2))).toBe(false);
      expect(store.replaceAll(SID2, Array.from({ length: 11 }, (_, i) => `- 项 ${i + 1}`).join('\n'), 300).ok).toBe(true);
      expect(store.archiveVersions(SID2)).toHaveLength(1);
      expect(store.archivedCount(SID2)).toBe(33);

      // 少于 8 条时即使大幅删减也允许，但旧非空时仍不允许清空
      const SID3 = '33333333-2222-4333-8444-555555555555';
      expect(store.append(SID3, '- a\n- b\n- c\n- d\n- e\n- f\n- g', 100).ok).toBe(true);
      expect(store.replaceAll(SID3, '- a', 200).ok).toBe(true);
      expect(store.list(SID3).map((x) => x.text)).toEqual(['a']);
      expect(store.archiveVersions(SID3)).toHaveLength(1);
      const clr = store.replaceAll(SID3, '  \n', 300);
      expect(clr.ok).toBe(false);
      if (!clr.ok) expect(clr.error).toContain('整理后为空（原 1 条）');
      expect(store.archiveVersions(SID3)).toHaveLength(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('嵌套纪要保留在父项内，独立标题归下一条', () => {
    expect(parseDecisionsMarkdown([
      '- 31375031：保险箱核心……',
      '  - 接口：/api/vault/settings、unlock/status……',
      '  - 没设主密码时行为保持不变。',
      '  - 接线：',
      '    - server.ts:1482 给 VaultService 注入……',
      '    - http.ts 里所有 assertVaultSessionOnly 补传……',
      '  - 新风险：……',
      '【分阶段】',
      '- A 阶段……',
    ].join('\n'))).toEqual([
      '31375031：保险箱核心……；接口：/api/vault/settings、unlock/status……；没设主密码时行为保持不变。接线：server.ts:1482 给 VaultService 注入……；http.ts 里所有 assertVaultSessionOnly 补传……；新风险：……',
      '【分阶段】A 阶段……',
    ]);
  });

  it('按最小缩进分条，独立标题合并后可重读，丢弃末尾标题', () => {
    const items = parseDecisionsMarkdown(
      '  - 接线:\n    - 甲\n    - 乙\n  - 结论：\n  - 通过\n# 二期\n  - 延期\n风险：\n  - 无\n  - 【待定】\n  - ……',
    );
    expect(items).toEqual(['接线:甲；乙', '结论：通过', '【二期】延期', '风险：无']);
    expect(parseDecisionsMarkdown(items.map((item) => '- ' + item).join('\n'))).toEqual(items);
  });

  it('md 解析容错：非列表行并入上一条；完全无列表项时按非空行解析', () => {
    const dir = makeTempDir();
    try {
      const store = new DecisionStore(dir);
      fs.mkdirSync(store.dir, { recursive: true });

      fs.writeFileSync(
        store.filePath(SID),
        '- 第一条主句\n续行补充\n\n- 第二条\n  缩进续行\n',
        'utf8',
      );
      expect(store.list(SID).map((x) => x.text)).toEqual([
        '第一条主句 续行补充',
        '第二条 缩进续行',
      ]);

      // 完全无列表项时每个非空行算一条
      fs.writeFileSync(store.filePath(SID), '纯文本第一条\n\n  纯文本第二条  \n', 'utf8');
      expect(store.list(SID).map((x) => x.text)).toEqual(['纯文本第一条', '纯文本第二条']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('旧 JSON 只读兼容（过滤被 replaces 指到的、沿用原 at），首次写入后写 md 并删旧 json', () => {
    const dir = makeTempDir();
    try {
      const store = new DecisionStore(dir);
      fs.mkdirSync(store.dir, { recursive: true });
      const jsonFile = store.legacyJsonPath(SID);
      fs.writeFileSync(
        jsonFile,
        JSON.stringify({
          items: [
            { n: 1, at: 1000, decision: '旧结论 1', reason: 'r1', source: 'model' },
            { n: 2, at: 2000, decision: '保留结论 2', reason: 'r2', source: 'user' },
            { n: 3, at: 3000, decision: '取代 1 的结论 3', reason: 'r3', replaces: 1, source: 'model' },
          ],
        }),
        'utf8',
      );

      // 只读兼容，不删旧文件
      expect(store.list(SID)).toEqual([
        { text: '保留结论 2', at: 2000 },
        { text: '取代 1 的结论 3', at: 3000 },
      ]);
      expect(fs.existsSync(jsonFile)).toBe(true);
      expect(fs.existsSync(store.filePath(SID))).toBe(false);

      // 首次写入：写 md 并删旧 json
      const app = store.append(SID, '新增结论 4', 4000);
      expect(app.ok).toBe(true);
      expect(fs.existsSync(jsonFile)).toBe(false);
      expect(fs.existsSync(store.filePath(SID))).toBe(true);
      expect(store.list(SID).map((x) => x.text)).toEqual([
        '保留结论 2',
        '取代 1 的结论 3',
        '新增结论 4',
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('每会话上限 200 条与长度校验（整批校验，超限整批不写）', () => {
    const dir = makeTempDir();
    try {
      const store = new DecisionStore(dir);
      expect(store.append(SID, '').ok).toBe(false);
      expect(store.append(SID, '\n  \n').ok).toBe(false);
      // 整批里有一条超 1000 字：整批不写
      const badBatch = store.append(SID, `正常第一条\n${'a'.repeat(1001)}`);
      expect(badBatch.ok).toBe(false);
      expect(store.list(SID)).toEqual([]);
      expect(fs.existsSync(store.filePath(SID))).toBe(false);

      // 填到 199 条，再一次追加 2 条：总数 201 超上限，整批不写
      const seed = Array.from({ length: MAX_DECISIONS_PER_SESSION - 1 }, (_, i) => `结论 ${i + 1}`).join('\n');
      const rSeed = store.append(SID, seed);
      expect(rSeed.ok).toBe(true);
      const over = store.append(SID, '第200条\n第201条');
      expect(over.ok).toBe(false);
      if (!over.ok) expect(over.error).toBe(`纪要已达上限（${MAX_DECISIONS_PER_SESSION} 条）`);
      expect(store.list(SID)).toHaveLength(MAX_DECISIONS_PER_SESSION - 1);

      // 只追加 1 条恰好 200 条：成功
      expect(store.append(SID, '第200条').ok).toBe(true);
      expect(store.list(SID)).toHaveLength(MAX_DECISIONS_PER_SESSION);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('renderDecisions：自然语言列表格式精确', () => {
    expect(renderDecisions([])).toBe('');
    const items: Decision[] = [
      { text: '保留结论', at: 1 },
      { text: '新结论', at: 2 },
    ];
    expect(renderDecisions(items)).toBe(
      [
        '【纪要】（压缩前记录的信息；后面的与前面冲突时以后面为准）',
        '- 保留结论',
        '- 新结论',
      ].join('\n'),
    );
  });
});

describe('promptCountdown 设置', () => {
  it('校验范围 10-1800 及 0，持久化读写', async () => {
    expect(sanitizePromptCountdown(undefined)).toEqual(DEFAULT_PROMPT_COUNTDOWN);
    expect(sanitizePromptCountdown({ intentSeconds: 0, planSeconds: 1800 })).toEqual({ intentSeconds: 0, planSeconds: 1800 });
    expect(sanitizePromptCountdown({ intentSeconds: 9, planSeconds: 1801 })).toEqual(DEFAULT_PROMPT_COUNTDOWN);
    expect(sanitizePromptCountdown({ intentSeconds: 12.5, planSeconds: -1 })).toEqual(DEFAULT_PROMPT_COUNTDOWN);

    const dir = makeTempDir();
    const stores = new TestStores();
    try {
      const store = stores.track(new StateStore(path.join(dir, 'state.json')));
      expect(store.getPromptCountdown()).toEqual({ intentSeconds: 60, planSeconds: 180 });
      expect(store.setPromptCountdown({ intentSeconds: 30 })).toEqual({ intentSeconds: 30, planSeconds: 180 });
      await store.idle();
      const reloaded = stores.track(new StateStore(path.join(dir, 'state.json')));
      expect(reloaded.getPromptCountdown()).toEqual({ intentSeconds: 30, planSeconds: 180 });
    } finally {
      await stores.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Runner：confirm_intent / record_decision / 计划卡倒计时 / EnterPlanMode', () => {
  it('confirm_intent：用户确认返回 confirmed', async () => {
    const { r, log, writes, stateDir } = makeRunner({ countdown: () => ({ intentSeconds: 60, planSeconds: 180 }) });
    try {
      callMcpTool(r, 'mcp_1', 'confirm_intent', { understanding: '目标：做 A' }, 'tu_1');
      await flushMicrotasks();

      const last = log.prompts.at(-1);
      expect(last).toHaveLength(1);
      const p = last![0]!;
      expect(p.kind).toBe('intent');
      if (p.kind !== 'intent') return;
      expect(p.understanding).toBe('目标：做 A');
      expect(p.seconds).toBe(60);
      expect(p.deadline).toBeTypeOf('number');
      expect(p.held).toBe(false);

      expect(r.reply(p.id, { kind: 'intentConfirm' })).toBe(true);
      await flushMicrotasks();

      const res = mcpResultOf(writes, 'mcp_1');
      expect(res?.content?.[0]?.text).toBe('confirmed：用户确认，按以上理解执行。');
      expect(r.promptItems()).toEqual([]);
    } finally {
      r.shutdown();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('confirm_intent：用户纠正返回 corrected 且不再自动记决策', async () => {
    const { r, log, writes, decisionStore, stateDir } = makeRunner();
    try {
      callMcpTool(r, 'mcp_2', 'confirm_intent', { understanding: '原理解' });
      await flushMicrotasks();
      const p = log.prompts.at(-1)![0]!;
      const longText = '纠'.repeat(600);
      expect(r.reply(p.id, { kind: 'intentCorrect', text: longText })).toBe(true);
      await flushMicrotasks();

      const res = mcpResultOf(writes, 'mcp_2');
      expect(res?.content?.[0]?.text).toBe(`corrected：用户纠正如下，按纠正执行：\n${longText}`);

      expect(decisionStore.list(SID)).toEqual([]);
      expect(log.decisions).toHaveLength(0);
    } finally {
      r.shutdown();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('confirm_intent：倒计时超时自动 resolve timeout；hold 暂停后不超时，恢复后按剩余毫秒超时', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const { r, log, writes, stateDir } = makeRunner({ countdown: () => ({ intentSeconds: 10, planSeconds: 180 }) });
    try {
      callMcpTool(r, 'mcp_3', 'confirm_intent', { understanding: '理解内容' });
      await flushMicrotasks();
      const p = log.prompts.at(-1)![0]!;
      expect(p.kind === 'intent' && p.deadline).toBe(20_000);

      // 过了 4 秒，还剩 6 秒，暂停
      vi.advanceTimersByTime(4_000);
      expect(r.holdPrompt(p.id, true)).toBe(true);
      const heldPrompt = log.prompts.at(-1)![0]!;
      expect(heldPrompt.kind === 'intent' && heldPrompt.held).toBe(true);
      expect(heldPrompt.kind === 'intent' && heldPrompt.deadline).toBeNull();

      // 暂停状态下推进 30 秒也不超时
      vi.advanceTimersByTime(30_000);
      await flushMicrotasks();
      expect(mcpResultOf(writes, 'mcp_3')).toBeUndefined();

      // 恢复倒计时，新 deadline 应为 now + 6000
      expect(r.holdPrompt(p.id, false)).toBe(true);
      const resumed = log.prompts.at(-1)![0]!;
      expect(resumed.kind === 'intent' && resumed.held).toBe(false);
      expect(resumed.kind === 'intent' && resumed.deadline).toBe(Date.now() + 6_000);

      vi.advanceTimersByTime(5_999);
      await flushMicrotasks();
      expect(mcpResultOf(writes, 'mcp_3')).toBeUndefined();

      vi.advanceTimersByTime(1);
      await flushMicrotasks();
      expect(mcpResultOf(writes, 'mcp_3')?.content?.[0]?.text).toBe('timeout：倒计时结束用户未反馈，按以上理解执行。');
    } finally {
      r.shutdown();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('confirm_intent：interrupt 时清计时并 resolve cancelled', async () => {
    vi.useFakeTimers();
    const { r, log, writes, stateDir } = makeRunner({ countdown: () => ({ intentSeconds: 60, planSeconds: 180 }) });
    try {
      callMcpTool(r, 'mcp_4', 'confirm_intent', { understanding: '待中断' });
      await flushMicrotasks();
      expect(log.prompts.at(-1)).toHaveLength(1);

      r.interrupt();
      await flushMicrotasks();

      expect(mcpResultOf(writes, 'mcp_4')?.content?.[0]?.text).toBe('cancelled：本轮已中断。');
      expect(r.promptItems()).toEqual([]);
    } finally {
      r.shutdown();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('record_decision（text 单条/批量与 all 互斥校验、单次广播）与 onCompactHook 纪要重注入', async () => {
    const { r, log, writes, decisionStore, stateDir } = makeRunner();
    try {
      // 互斥校验：都不传 / 都传均报错
      callMcpTool(r, 'rd_none', 'record_decision', {});
      await flushMicrotasks();
      expect(mcpResultOf(writes, 'rd_none')?.isError).toBe(true);

      callMcpTool(r, 'rd_both', 'record_decision', { text: 'a', all: 'b' });
      await flushMicrotasks();
      expect(mcpResultOf(writes, 'rd_both')?.isError).toBe(true);

      // 单条 text
      callMcpTool(r, 'rd_1', 'record_decision', { text: '用 SQLite，单机免运维' });
      await flushMicrotasks();
      expect(mcpResultOf(writes, 'rd_1')?.content?.[0]?.text).toBe('已记录 1 条。接着写回复，不必提及记录。');
      expect(log.decisions).toHaveLength(1);

      // 批量 text（多行 + 空行）：一次追加、只广播一次
      callMcpTool(r, 'rd_batch', 'record_decision', { text: '- 规则 A\n\n- 规则 B\n- 规则 C' });
      await flushMicrotasks();
      expect(mcpResultOf(writes, 'rd_batch')?.content?.[0]?.text).toBe('已记录 3 条。接着写回复，不必提及记录。');
      expect(log.decisions).toHaveLength(2);
      expect(log.decisions.at(-1)?.map((x) => x.text)).toEqual([
        '用 SQLite，单机免运维',
        '规则 A',
        '规则 B',
        '规则 C',
      ]);

      callMcpTool(r, 'rd_2', 'record_decision', { all: '- 改用 Markdown 列表，更轻量\n- 保留旧 JSON 只读兼容' });
      await flushMicrotasks();
      expect(mcpResultOf(writes, 'rd_2')?.content?.[0]?.text).toBe('已整理为 2 条。');
      expect(log.decisions).toHaveLength(3);

      // 触发 compact hook
      r.handleMessage({
        type: 'control_request',
        request_id: 'cmp_1',
        request: { subtype: 'hook_callback', callback_id: 'delegate-compact' },
      });
      const cmpResp = writes.find((w) => w.type === 'control_response' && w.response?.request_id === 'cmp_1');
      const ctx = cmpResp?.response?.response?.hookSpecificOutput?.additionalContext as string;
      expect(ctx).toContain('【纪要】（压缩前记录的信息；后面的与前面冲突时以后面为准）');
      expect(ctx).not.toContain('用 SQLite');
      expect(ctx).toContain('- 改用 Markdown 列表，更轻量');
      expect(ctx).toContain('- 保留旧 JSON 只读兼容');
      expect(ctx).toContain(`整理前的完整纪要已归档在 ${decisionStore.archivePath(SID)}，确认缺信息时可读取。`);
      expect(decisionStore.archiveVersions(SID)).toHaveLength(1);
      expect(fs.readFileSync(decisionStore.archivePath(SID), 'utf8')).toContain('用 SQLite，单机免运维');
    } finally {
      r.shutdown();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('record_decision(all=…) 防误删拒绝作为工具错误返回，不广播且原纪要不动', async () => {
    const { r, log, writes, decisionStore, stateDir } = makeRunner();
    try {
      const seed = Array.from({ length: 8 }, (_, i) => `- 规则 ${i + 1}`).join('\n');
      expect(decisionStore.append(SID, seed, 100).ok).toBe(true);
      callMcpTool(r, 'rd_trim', 'record_decision', { all: '- 只剩一条' });
      await flushMicrotasks();
      const res = mcpResultOf(writes, 'rd_trim');
      expect(res?.isError).toBe(true);
      expect(res?.content?.[0]?.text).toContain('删得过多');
      expect(res?.content?.[0]?.text).toContain('整理后只剩 1 条（原 8 条）');
      expect(log.decisions).toHaveLength(0);
      expect(decisionStore.list(SID)).toHaveLength(8);
      expect(fs.existsSync(decisionStore.archivePath(SID))).toBe(false);
    } finally {
      r.shutdown();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('retimePrompt 重置意图卡、关闭计时后重新启动并超时', async () => {
    vi.useFakeTimers();
    const { r, writes, stateDir } = makeRunner({ countdown: () => ({ intentSeconds: 20, planSeconds: 0 }) });
    try {
      callMcpTool(r, 'retime', 'confirm_intent', { understanding: '测试' }, 'tu');
      await flushMicrotasks();
      const { id } = r.promptItems()[0]!;
      for (const seconds of [5, 2000, 1.5, 10.5]) expect(r.retimePrompt(id, seconds)).toBe(false);
      r.holdPrompt(id, true, true);
      expect(r.retimePrompt(id, 15)).toBe(true);
      expect(r.promptItems()[0]).toMatchObject({ seconds: 15, deadline: Date.now() + 15_000, paused: false, held: false });
      r.holdPrompt(id, true);
      r.holdPrompt(id, true, true);
      expect(r.retimePrompt(id, 12)).toBe(true);
      expect(r.promptItems()[0]).toMatchObject({ remainingMs: 12_000, deadline: null, held: true, paused: false });
      vi.advanceTimersByTime(20_000);
      r.holdPrompt(id, false);
      expect(r.retimePrompt(id, 0)).toBe(true);
      vi.advanceTimersByTime(20_000);
      expect(r.promptItems()[0]).toMatchObject({ seconds: 0, deadline: null, held: false, paused: false });
      expect(r.promptItems()[0]).not.toHaveProperty('remainingMs');
      expect(r.retimePrompt(id, 10)).toBe(true);
      vi.advanceTimersByTime(9999);
      expect(r.promptItems()).toHaveLength(1);
      vi.advanceTimersByTime(1);
      expect(r.retimePrompt(id, 10)).toBe(false);
      await flushMicrotasks();
      expect(mcpResultOf(writes, 'retime')?.content?.[0]?.text).toMatch(/^timeout/);
    } finally {
      r.shutdown();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('retimePrompt 让原本不计时的计划卡到点自动批准', () => {
    vi.useFakeTimers();
    const { r, log, writes, stateDir } = makeRunner({ countdown: () => ({ intentSeconds: 0, planSeconds: 0 }) });
    try {
      r.handleMessage({
        type: 'control_request',
        request_id: 'p',
        request: { subtype: 'can_use_tool', tool_name: 'ExitPlanMode', tool_use_id: 'tu', input: { plan: '步骤' } },
      });
      expect(r.retimePrompt('p', 10)).toBe(true);
      vi.advanceTimersByTime(9999);
      expect(log.planAutoApproved).toHaveLength(0);
      vi.advanceTimersByTime(1);
      expect(log.planAutoApproved).toEqual([{ promptId: 'p', toolUseId: 'tu' }]);
      expect(writes.find(w => w.response?.request_id === 'p')?.response?.response?.behavior).toBe('allow');
      expect(log.modes).toContain('auto');
    } finally {
      r.shutdown();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('计划卡倒计时：到点自动 approve，支持 hold 暂停/恢复', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(50_000);
    const { r, log, writes, stateDir } = makeRunner({ countdown: () => ({ intentSeconds: 60, planSeconds: 20 }) });
    try {
      r.handleMessage({
        type: 'control_request',
        request_id: 'plan_1',
        request: { subtype: 'can_use_tool', tool_name: 'ExitPlanMode', tool_use_id: 'tu_plan', input: { plan: '步骤1' } },
      });
      const p = log.prompts.at(-1)![0]!;
      expect(p.kind).toBe('plan');
      if (p.kind !== 'plan') return;
      expect(p.seconds).toBe(20);
      expect(p.deadline).toBe(70_000);
      expect(p.held).toBe(false);

      vi.advanceTimersByTime(5_000);
      expect(r.holdPrompt('plan_1', true)).toBe(true);
      vi.advanceTimersByTime(60_000);
      expect(writes.some((w) => w.type === 'control_response' && w.response?.request_id === 'plan_1')).toBe(false);

      expect(r.holdPrompt('plan_1', false)).toBe(true);
      vi.advanceTimersByTime(15_000);
      await flushMicrotasks();

      const resp = writes.find((w) => w.type === 'control_response' && w.response?.request_id === 'plan_1');
      expect(resp?.response?.response?.behavior).toBe('allow');
      expect(log.planAutoApproved).toEqual([{ promptId: 'plan_1', toolUseId: 'tu_plan' }]);
      expect(log.modes).toContain('auto');
      expect(r.promptItems()).toEqual([]);
    } finally {
      r.shutdown();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('无论是否通过 confirm_intent，EnterPlanMode 都直接放行并切 plan、不产生 prompts', async () => {
    const { r, anyR, log, writes, stateDir } = makeRunner();
    try {
      // 1. 未调用 confirm_intent：直接放行并切到 plan，不产生 prompts
      r.handleMessage({
        type: 'control_request',
        request_id: 'ep_1',
        request: { subtype: 'can_use_tool', tool_name: 'EnterPlanMode', input: { reason: '设计方案' } },
      });
      expect(r.promptItems()).toEqual([]);
      const resp1 = writes.find((w) => w.type === 'control_response' && w.response?.request_id === 'ep_1');
      expect(resp1?.response?.response?.behavior).toBe('allow');
      expect(anyR.applied.permissionMode).toBe('plan');
      expect(log.modes).toEqual(['plan']);

      // 2. 切回 auto 并通过 confirm_intent 后再次 EnterPlanMode：同样直接放行并切 plan
      anyR.applied.permissionMode = 'auto';
      callMcpTool(r, 'ci_1', 'confirm_intent', { understanding: '做功能 X' });
      await flushMicrotasks();
      const ciPrompt = r.promptItems().find((p) => p.kind === 'intent')!;
      r.reply(ciPrompt.id, { kind: 'intentConfirm' });
      await flushMicrotasks();

      r.handleMessage({
        type: 'control_request',
        request_id: 'ep_2',
        request: { subtype: 'can_use_tool', tool_name: 'EnterPlanMode', input: {} },
      });
      expect(r.promptItems()).toEqual([]);
      const resp2 = writes.find((w) => w.type === 'control_response' && w.response?.request_id === 'ep_2');
      expect(resp2?.response?.response?.behavior).toBe('allow');
      expect(anyR.applied.permissionMode).toBe('plan');
      expect(log.modes).toEqual(['plan', 'plan']);

      // 3. 切回 auto 并开始新用户轮（send）后再次 EnterPlanMode：依然直接放行并切 plan
      anyR.applied.permissionMode = 'auto';
      anyR._status = 'idle';
      r.send('下一轮新需求', cfg, '11111111-1111-4111-8111-111111111111');
      r.handleMessage({
        type: 'control_request',
        request_id: 'ep_3',
        request: { subtype: 'can_use_tool', tool_name: 'EnterPlanMode', input: {} },
      });
      expect(r.promptItems()).toEqual([]);
      const resp3 = writes.find((w) => w.type === 'control_response' && w.response?.request_id === 'ep_3');
      expect(resp3?.response?.response?.behavior).toBe('allow');
      expect(anyR.applied.permissionMode).toBe('plan');
      expect(log.modes).toEqual(['plan', 'plan', 'plan']);
    } finally {
      r.shutdown();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('holdPrompt：手动暂停（paused）与卡内 hold（cardHeld）独立互不覆盖，恢复从剩余时间继续', async () => {
    vi.useFakeTimers();
    const { r, log, writes, stateDir } = makeRunner({ countdown: () => ({ intentSeconds: 20, planSeconds: 180 }) });
    try {
      callMcpTool(r, 'mcp_hold', 'confirm_intent', { understanding: '测试暂停' }, 'tu_hold');
      await flushMicrotasks();

      const p0 = log.prompts.at(-1)![0]!;
      expect(p0.kind).toBe('intent');
      if (p0.kind !== 'intent') return;
      expect(p0.held).toBe(false);
      expect(p0.paused).toBeFalsy();

      // 走 5 秒后手动暂停
      vi.advanceTimersByTime(5_000);
      expect(r.holdPrompt(p0.id, true, true)).toBe(true);
      const pPaused = log.prompts.at(-1)![0]!;
      expect(pPaused.kind === 'intent' && pPaused.paused).toBe(true);
      expect(pPaused.kind === 'intent' && pPaused.held).toBe(true);
      expect(pPaused.kind === 'intent' && pPaused.deadline).toBeNull();
      expect(pPaused.kind === 'intent' && pPaused.remainingMs).toBeGreaterThanOrEqual(14_000);
      expect(pPaused.kind === 'intent' && pPaused.remainingMs).toBeLessThanOrEqual(15_500);

      // 非手动的 hold=false（如前端挂载重置或关闭选账号面板）不得清除手动暂停
      r.holdPrompt(p0.id, false, false);
      const pStillPaused = log.prompts.at(-1)![0]!;
      expect(pStillPaused.kind === 'intent' && pStillPaused.paused).toBe(true);
      expect(pStillPaused.kind === 'intent' && pStillPaused.held).toBe(true);

      // 长时间推进仍不会超时自动确认
      vi.advanceTimersByTime(60_000);
      await flushMicrotasks();
      expect(writes).toHaveLength(0);

      // 卡内 hold 与手动暂停叠加：先打开卡内 hold，再解除手动暂停，应仍保持 held 但 paused=false
      r.holdPrompt(p0.id, true, false);
      r.holdPrompt(p0.id, false, true);
      const pCardOnly = log.prompts.at(-1)![0]!;
      expect(pCardOnly.kind === 'intent' && pCardOnly.paused).toBe(false);
      expect(pCardOnly.kind === 'intent' && pCardOnly.held).toBe(true);

      // 释放卡内 hold → 从剩余 ~15s 继续倒计时
      r.holdPrompt(p0.id, false, false);
      const pResumed = log.prompts.at(-1)![0]!;
      expect(pResumed.kind === 'intent' && pResumed.paused).toBe(false);
      expect(pResumed.kind === 'intent' && pResumed.held).toBe(false);
      expect(pResumed.kind === 'intent' && typeof pResumed.deadline).toBe('number');

      // 推进 10s 尚未到点，再推进 6s 超时自动确认
      vi.advanceTimersByTime(10_000);
      await flushMicrotasks();
      expect(writes).toHaveLength(0);
      vi.advanceTimersByTime(6_000);
      await flushMicrotasks();
      expect(writes).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      r.shutdown();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

describe('HTTP REST 与 WS prompt.reply / prompt.hold', () => {
  it('REST /api/bootstrap、/api/prompt-countdown、/api/sessions/:id/decisions 与 WS 校验', async () => {
    const tmp = makeTempDir('cosyee-intent-http-');
    const web = path.join(tmp, 'web');
    fs.mkdirSync(web, { recursive: true });
    fs.writeFileSync(path.join(web, 'index.html'), '<html></html>');
    const prevEnv = process.env.CLAUDE_CONFIG_DIR;
    const prevHome = process.env.COSYEE_HOME;
    process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude');
    process.env.COSYEE_HOME = path.join(tmp, 'home');
    const srv = await startServer({ port: 0, webDist: web, stateFile: path.join(tmp, 'state.json') });
    const base = `http://127.0.0.1:${srv.port}`;

    try {
      // 1. Bootstrap 带 promptCountdown 默认值
      const boot = (await (await fetch(`${base}/api/bootstrap`)).json()) as Json;
      expect(boot.promptCountdown).toEqual(DEFAULT_PROMPT_COUNTDOWN);

      // 2. GET / POST /api/prompt-countdown + WS 广播
      const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`);
      const wsMsgs: Json[] = [];
      await new Promise<void>((resolve, reject) => {
        ws.on('open', () => resolve());
        ws.on('error', reject);
      });
      ws.on('message', (d) => wsMsgs.push(JSON.parse(String(d))));

      const pc1 = await (await fetch(`${base}/api/prompt-countdown`)).json();
      expect(pc1).toEqual({ intentSeconds: 60, planSeconds: 180 });

      const pc2 = await (
        await fetch(`${base}/api/prompt-countdown`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ intentSeconds: 45, planSeconds: 0 }),
        })
      ).json();
      expect(pc2).toEqual({ intentSeconds: 45, planSeconds: 0 });

      await new Promise((r) => setTimeout(r, 30));
      expect(wsMsgs.some((m) => m.t === 'promptCountdown' && m.value?.intentSeconds === 45 && m.value?.planSeconds === 0)).toBe(true);

      // 3. REST /api/sessions/:id/decisions 只留 GET，写接口均已移除
      const d0 = await (await fetch(`${base}/api/sessions/${SID}/decisions`)).json();
      expect(d0).toEqual({ items: [] });

      const postRes = await fetch(`${base}/api/sessions/${SID}/decisions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: '不允许' }),
      });
      expect(postRes.status).toBe(404);

      const putRes = await fetch(`${base}/api/sessions/${SID}/decisions/1`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: '不允许' }),
      });
      expect(putRes.status).toBe(404);

      const delRes = await fetch(`${base}/api/sessions/${SID}/decisions/1`, { method: 'DELETE' });
      expect(delRes.status).toBe(404);

      // 3b. 纪要归档接口：没有归档时为空；整理后可按版本读取，非法 sessionId 拒绝
      const arch0 = await (await fetch(`${base}/api/sessions/${SID}/decisions/archive`)).json();
      expect(arch0).toEqual({ archivedCount: 0, versions: [] });
      const store = (srv.manager as any).decisionStore as DecisionStore;
      expect(store.append(SID, '- 旧 1\n- 旧 2\n- 旧 3', 1000).ok).toBe(true);
      expect(store.replaceAll(SID, '- 旧 1\n- 新 2', 2000).ok).toBe(true);
      const arch = await (await fetch(`${base}/api/sessions/${SID}/decisions/archive`)).json();
      expect(arch).toEqual({
        archivedCount: 2,
        versions: [{ version: 1, at: '1970-01-01T00:00:02.000Z', from: 3, to: 2, items: ['旧 1', '旧 2', '旧 3'] }],
      });
      const badArch = await fetch(`${base}/api/sessions/${encodeURIComponent('../x')}/decisions/archive`);
      expect(badArch.status).toBe(400);

      // 4. WS prompt.reply 新 kind 校验（intentConfirm / intentCorrect 合法进入 stale；非法 text 报 error）
      wsMsgs.length = 0;
      ws.send(JSON.stringify({ t: 'prompt.reply', sessionId: SID, id: 'p1', reply: { kind: 'intentConfirm' }, reqId: 'r1' }));
      ws.send(JSON.stringify({ t: 'prompt.reply', sessionId: SID, id: 'p2', reply: { kind: 'intentCorrect', text: '改一下' }, reqId: 'r2' }));
      ws.send(JSON.stringify({ t: 'prompt.reply', sessionId: SID, id: 'p3', reply: { kind: 'intentCorrect', text: 123 }, reqId: 'r3' }));
      ws.send(JSON.stringify({ t: 'prompt.hold', sessionId: SID, id: 'p1', hold: 'yes' }));
      ws.send(JSON.stringify({ t: 'prompt.hold', sessionId: SID, id: 'p1', hold: true, manual: 'yes' }));

      await new Promise((r) => setTimeout(r, 50));
      expect(wsMsgs.some((m) => m.t === 'prompt.reply.result' && m.reqId === 'r1' && m.ok === false && m.reason === 'stale')).toBe(true);
      expect(wsMsgs.some((m) => m.t === 'prompt.reply.result' && m.reqId === 'r2' && m.ok === false && m.reason === 'stale')).toBe(true);
      expect(wsMsgs.some((m) => m.t === 'error' && m.message === 'text 不合法')).toBe(true);
      expect(wsMsgs.some((m) => m.t === 'error' && m.message === 'hold 不合法')).toBe(true);
      expect(wsMsgs.some((m) => m.t === 'error' && m.message === 'manual 不合法')).toBe(true);

      ws.close();
    } finally {
      await srv.stop();
      if (prevEnv === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevEnv;
      if (prevHome === undefined) delete process.env.COSYEE_HOME;
      else process.env.COSYEE_HOME = prevHome;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
