import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { DEFAULT_PROMPT_COUNTDOWN, type Decision } from '@cosyee/shared';
import { DecisionStore, parseDecisionsMarkdown, renderDecisions } from './claude/decisionStore.js';
import { startServer } from './server.js';
import { sanitizePromptCountdown, StateStore } from './workspaces.js';
import { TestStores } from '../test-setup/state-stores.js';

type Json = Record<string, any>;

const SID = '11111111-2222-4333-8444-555555555555';

function makeTempDir(prefix = 'cosyee-intent-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

afterEach(() => {
  vi.useRealTimers();
});

describe('DecisionStore 与 renderDecisions', () => {
  it('追加、换行折空格、整份替换与原子落盘，允许清空', () => {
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

      // 允许清空
      expect(store.replaceAll(SID, '   \n  ', 400)).toEqual({ ok: true, count: 0, items: [] });
      expect(store.list(SID)).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('旧归档只读可看，整理不再产生新归档；永久删除时一并清理', () => {
    const dir = makeTempDir();
    try {
      const store = new DecisionStore(dir);
      const archiveFile = store.archivePath(SID);
      expect(store.archiveVersions(SID)).toEqual([]);
      fs.mkdirSync(path.dirname(archiveFile), { recursive: true });
      const old = '## 第 1 版 · 1970-01-01T00:00:02.000Z · 3 → 2\n- 甲\n- 乙\n- 丙\n';
      fs.writeFileSync(archiveFile, old);
      store.append(SID, '- 甲\n- 丁', 1000);
      expect(store.archiveVersions(SID)).toEqual([
        { version: 1, at: '1970-01-01T00:00:02.000Z', from: 3, to: 2, items: ['甲', '乙', '丙'] },
      ]);
      expect(store.archivedCount(SID)).toBe(2);
      expect(renderDecisions(store.list(SID), archiveFile)).toContain(
        `整理前的完整纪要已归档在 ${archiveFile}，确认缺信息时可读取。`,
      );
      expect(renderDecisions(store.list(SID))).not.toContain('整理前的完整纪要已归档');

      expect(store.replaceAll(SID, '- 己', 4000).ok).toBe(true);
      expect(fs.readFileSync(archiveFile, 'utf8')).toBe(old);

      store.delete(SID);
      expect(fs.existsSync(archiveFile)).toBe(false);
      expect(store.archivedCount(SID)).toBe(0);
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
      fs.mkdirSync(path.dirname(store.filePath(SID)), { recursive: true });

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

  it('旧 JSON 只读兼容（过滤被 replaces 指到的、沿用原 at），首次写入后带入新位置，旧 json 不动', () => {
    const dir = makeTempDir();
    try {
      const store = new DecisionStore(dir);
      const jsonFile = store.legacyJsonPath(SID);
      fs.mkdirSync(path.dirname(jsonFile), { recursive: true });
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

      // 首次写入：旧内容带入新位置，main 版本仍要读的旧文件保留
      const app = store.append(SID, '新增结论 4', 4000);
      expect(app.ok).toBe(true);
      expect(fs.existsSync(jsonFile)).toBe(true);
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

  it('条数和单条字数不设上限，空内容仍拒绝', () => {
    const dir = makeTempDir();
    try {
      const store = new DecisionStore(dir);
      expect(store.append(SID, '').ok).toBe(false);
      expect(store.append(SID, '\n  \n').ok).toBe(false);
      expect(fs.existsSync(store.filePath(SID))).toBe(false);
      const texts = Array.from({ length: 300 }, (_, i) => `结论 ${i + 1} ${'字'.repeat(1500)}`);
      expect(store.append(SID, texts.join('\n')).ok).toBe(true);
      expect(store.append(SID, '最后一条').ok).toBe(true);
      expect(store.list(SID).map((d) => d.text)).toEqual([...texts, '最后一条']);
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

      // 3b. 纪要归档接口：没有归档时为空；旧版归档可按版本读取，整理不产生新归档，非法 sessionId 拒绝
      const arch0 = await (await fetch(`${base}/api/sessions/${SID}/decisions/archive`)).json();
      expect(arch0).toEqual({ archivedCount: 0, versions: [] });
      const store = (srv.manager as any).decisionStore as DecisionStore;
      const detail = `${base}/api/sessions/${SID}/notes`;
      const { dir } = store.notes.prepare(SID, tmp);
      fs.writeFileSync(path.join(dir, '3.md'), '# 详情\n原文');
      expect(await (await fetch(`${detail}/3`)).json()).toEqual({ text: '# 详情\n原文' });
      expect(await (await fetch(`${detail}/4`)).json()).toEqual({ text: null });
      for (const n of ['0', '-1', '01', '1.2', '3.md', '1%2F3']) expect((await fetch(`${detail}/${n}`)).status).toBe(404);
      expect((await fetch(`${detail}/3`, { headers: { Origin: 'https://invalid.example' } })).status).toBe(403);
      fs.mkdirSync(path.dirname(store.archivePath(SID)), { recursive: true });
      fs.writeFileSync(store.archivePath(SID), '## 第 1 版 · 1970-01-01T00:00:02.000Z · 3 → 2\n- 旧 1\n- 旧 2\n- 旧 3\n');
      expect(store.append(SID, '- 旧 1\n- 旧 2', 1000).ok).toBe(true);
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
