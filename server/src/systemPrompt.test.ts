import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DelegateRecorder } from './delegate/recordFixture.js';
import { assembleMainPrompt, joinPromptSegments } from './systemPrompt/assemble.js';
import { delegatePromptEvent, delegateSystemPromptView } from './systemPrompt/delegate.js';
import { mainSystemPromptView, scanShapes } from './systemPrompt/main.js';
import { splitSystemPrompt } from './systemPrompt/segments.js';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-sp-')); });
afterEach(async () => {
  await DelegateRecorder.closeAll();
  fs.rmSync(dir, { recursive: true, force: true });
});

const GLOBAL = '【用户偏好】\n- 回复用中文';
const APP_SEGS = assembleMainPrompt({
  decisionTool: false,
  delegate: null,
  global: GLOBAL,
  caveman: null,
  peer: '',
  report: '',
});
const FULL = [
  'You are Claude Code. Assist with authorized security testing only.',
  '# Harness\n - Text is shown as markdown.\n```\n# not a heading\n```',
  '# Memory\nYou have a persistent memory.',
  '# Brand New Section\nunknown text',
  joinPromptSegments(APP_SEGS),
].join('\n\n');

describe('splitSystemPrompt', () => {
  it('开场段、CLI 标题段与本应用追加段', () => {
    const segs = splitSystemPrompt(FULL, APP_SEGS);
    expect(segs.map((s) => s.id)).toEqual(['cli:intro', 'cli:harness', 'cli:memory', 'cli:brand-new-section', 'app:reply', 'app:delivery', 'app:work', 'user:global']);
    expect(segs.map((s) => s.source)).toEqual(['cli', 'cli', 'cli', 'cli', 'app', 'app', 'app', 'user']);
    expect(segs.map((s) => s.lang)).toEqual(['en', 'en', 'en', 'en', 'zh', 'zh', 'zh', 'zh']);
    for (const s of segs.filter((x) => x.lang === 'en')) expect(s.descZh).toBeTruthy();
    expect(segs.find((s) => s.id === 'cli:brand-new-section')!.descZh).toBe('暂无中文说明');
    expect(segs.find((s) => s.id === 'cli:harness')!.heading).toBe('# Harness');
    // 围栏里的「# 」不切段
    expect(segs.find((s) => s.id === 'cli:harness')!.text).toContain('# not a heading');
    expect(segs.find((s) => s.id === 'app:reply')!.descZh).toBeUndefined();
    expect(segs.find((s) => s.id === 'user:global')!.descZh).toBeUndefined();
    expect(segs.every((s) => s.channel === 'system')).toBe(true);
  });

  it('当前值与当时不同：精确查找失败的本应用段跳过，用户偏好按开头标志定位（兼容旧版「用户全局偏好：」）', () => {
    const segs = splitSystemPrompt(FULL, [
      { id: 'main:reply', title: '回复', text: 'changed', source: { kind: 'code', ref: 'x' }, editable: 'code' },
      { id: 'main:global', title: '用户偏好', text: '【用户偏好】\n- 别的', source: { kind: 'user', ref: 'hello/global.md' }, editable: 'direct' },
    ]);
    const ids = segs.map((s) => s.id);
    expect(ids).toContain('user:global');
    expect(ids).not.toContain('app:reply');
    expect(ids.slice(0, 3)).toEqual(['cli:intro', 'cli:harness', 'cli:memory']);

    const legacy = 'You are X.\n\n用户全局偏好：\n- 旧版偏好';
    const legacySegs = splitSystemPrompt(legacy, []);
    expect(legacySegs.map((s) => s.id)).toEqual(['cli:intro', 'user:global']);
  });
});

describe('mainSystemPromptView', () => {
  const shape = (hash: string, text: string, ts: string) =>
    JSON.stringify({ type: 'api-request-shape', shapeHash: hash, timestamp: ts, version: '1', shape: { system: [{ type: 'text', text }], tools: [hash] } });

  it('同一 hash 只取一次，相同系统文本只留一版；按 size+mtime 缓存', async () => {
    const f = path.join(dir, 's.jsonl');
    fs.writeFileSync(f, [
      JSON.stringify({ type: 'user', message: 'x' }),
      shape('h1', 'You are X.\n\n# Harness\nA', '2026-12-01T00:00:00.000Z'),
      shape('h1', 'You are X.\n\n# Harness\nA', '2026-12-01T00:01:00.000Z'),
      shape('h2', 'You are X.\n\n# Harness\nA', '2026-12-01T00:02:00.000Z'),
      shape('h3', 'You are X.\n\n# Harness\nB', '2026-12-01T00:03:00.000Z'),
    ].join('\n') + '\n');
    const v = await mainSystemPromptView(f, []);
    expect(v.status).toBe('recorded');
    expect(v.versions.map((x) => x.hash)).toEqual(['h1', 'h3']);
    expect(v.versions[0]!.at).toBe(Date.parse('2026-12-01T00:00:00.000Z'));
    expect(v.versions[0]!.segments.map((s) => s.id)).toEqual(['cli:intro', 'cli:harness']);
    expect(await scanShapes(f)).toBe(await scanShapes(f));
  });

  it('没有形状记录：按当前配置重拼本应用段', async () => {
    const f = path.join(dir, 'e.jsonl');
    fs.writeFileSync(f, JSON.stringify({ type: 'user' }) + '\n');
    const baseSegs = assembleMainPrompt({
      decisionTool: false,
      delegate: null,
      global: '',
      caveman: null,
      peer: '',
      report: '',
    });
    const v = await mainSystemPromptView(f, baseSegs);
    expect(v.status).toBe('reconstructed');
    expect(v.note).toBe('CLI 内置部分要等第一条消息发出后才能看到');
    expect(v.versions[0]!.segments.map((s) => s.id)).toEqual(['app:reply', 'app:delivery', 'app:work']);
    expect((await mainSystemPromptView(null, [])).versions).toEqual([]);
  });
});

describe('委派系统提示存档', () => {
  const SID = '11111111-1111-4111-8111-111111111111';
  const parts = (backend: string) => ({
    backend,
    agentName: 'research',
    agentPrompt: 'You are a research agent.',
    notes: 'System notes in English.',
    global: '用户偏好：\n- 用 npm',
    context: '# Environment\nWorkspace: F:/x',
    skills: [{ name: 'hello', body: '---\nname: hello\ndescription: 项目知识库\n---\nbody text' }],
  });

  it('事件写入、读回成视图，且不出现在过程渲染里', async () => {
    const rec = new DelegateRecorder(dir);
    rec.write(SID, [delegatePromptEvent('toolu_1', parts('codex'))]);
    expect(await rec.read(SID, 'toolu_1')).toBeNull();
    const ev = await new DelegateRecorder(dir).readPrompt(SID, 'toolu_1');
    const v = delegateSystemPromptView(ev ? [ev] : null);
    expect(v.status).toBe('assembled');
    expect(v.backend).toBe('codex');
    expect(v.note).toContain('codex 自带的系统提示不在其中');
    const segs = v.versions[0]!.segments;
    expect(segs.map((s) => s.id)).toEqual(['app:agent', 'app:notes', 'user:global', 'context:env', 'skill:hello']);
    expect(segs.map((s) => s.channel)).toEqual(['system', 'system', 'system', 'message', 'message']);
    expect(segs.find((s) => s.id === 'app:agent')!.descZh).toContain('调研');
    expect(segs.find((s) => s.id === 'context:env')!.descZh).toContain('git');
    expect(segs.find((s) => s.id === 'skill:hello')!.descZh).toBe('按名注入的 skill：hello。项目知识库');
    expect(v.versions[0]!.at).toBeGreaterThan(0);
  });

  it('旧记录含 role 字段仍能正常展示；codebuddy / dsh 走 message 通道；没有事件的旧记录 = none', () => {
    const legacy = delegatePromptEvent('t0', { ...parts('codex'), role: '旧角色说明' });
    const lv = delegateSystemPromptView([legacy]);
    expect(lv.versions[0]!.segments[0]!.id).toBe('app:role');

    const rec = delegatePromptEvent('t', parts('codebuddy'));
    const v = delegateSystemPromptView([rec]);
    expect(v.versions[0]!.segments.filter((s) => s.id.startsWith('app:')).every((s) => s.channel === 'message')).toBe(true);

    const agyRec = delegatePromptEvent('t-agy', parts('agy'));
    const agyV = delegateSystemPromptView([agyRec]);
    expect(agyV.note).toContain('Antigravity 通过 ACP _meta.antigravity.systemPrompt.append 传入');
    expect(agyV.versions[0]!.segments.filter((s) => s.id.startsWith('app:')).every((s) => s.channel === 'system')).toBe(true);

    const none = delegateSystemPromptView(null);
    expect(none).toMatchObject({ status: 'none', note: '这次委派发生在记录功能上线之前', versions: [] });
  });
});

describe('全文与段起点', () => {
  it('每段 start 指向全文里该段原文', async () => {
    const { splitSystemPrompt } = await import('./systemPrompt/segments.js');
    const full = 'You are X.\n\n# Harness\n - a\n\n# Memory\nm\n\n【用户偏好】\n- 中文';
    const segs = splitSystemPrompt(full, [
      { id: 'main:global', title: '用户偏好', text: '【用户偏好】\n- 中文', source: { kind: 'user', ref: 'hello/global.md' }, editable: 'direct' },
    ]);
    for (const s of segs) expect(full.slice(s.start, s.start + s.text.length)).toBe(s.text);
    expect(segs.map((s) => s.id)).toEqual(['cli:intro', 'cli:harness', 'cli:memory', 'user:global']);
  });
});
