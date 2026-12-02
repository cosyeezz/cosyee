import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EvolveService } from '../evolve/service.js';
import { setUserAssetsRoot } from '../evolve/userAssets.js';
import { BUILTIN_AGENTS } from './agents.js';
import { DelegateJobs } from './jobs.js';
import { CosyeeMcp, createReportIssueTool, REPORT_ISSUE_TOOL, REPORT_ISSUE_TOOL_NAME } from './mcp.js';

type Json = Record<string, any>;

let tmp: string;
let evolve: EvolveService;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-mcp-report-'));
  setUserAssetsRoot(path.join(tmp, 'assets'));
  evolve = new EvolveService({
    dataHome: tmp,
    sourceMode: () => false,
    broadcast: () => {},
  });
});

afterEach(async () => {
  await evolve.close();
  setUserAssetsRoot(null);
  fs.rmSync(tmp, { recursive: true, force: true });
});

function makeMcp(svc: EvolveService | null = evolve, sessionId = 'sess-1') {
  return new CosyeeMcp({
    jobs: new DelegateJobs(),
    agents: BUILTIN_AGENTS,
    ctx: () => {
      throw new Error('unused');
    },
    extra: [createReportIssueTool(svc ?? undefined, sessionId)],
  });
}

describe('report_issue MCP 工具', () => {
  it('不在 ALWAYS_LOAD（延迟加载），且工具描述中不含品牌名 Cosyee', async () => {
    expect(REPORT_ISSUE_TOOL_NAME).toBe('mcp__cosyee__report_issue');
    expect(REPORT_ISSUE_TOOL._meta).toBeUndefined();
    const mcp = makeMcp();
    const list = await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const tools: Json[] = list.result.tools;
    const def = tools.find((t) => t.name === 'report_issue');
    expect(def).toBeDefined();
    expect(def!._meta?.['anthropic/alwaysLoad']).toBeUndefined();
    expect(def!.description).not.toMatch(/Cosyee/);
    for (const prop of Object.values(def!.inputSchema.properties) as Json[]) {
      expect(String(prop.description ?? '')).not.toMatch(/Cosyee/);
    }
    expect(def!.inputSchema.properties.target.description).toContain('skill:cosyee:<name>');
    expect(def!.inputSchema.properties.target.description).toContain('agent:<name>');
    expect(def!.inputSchema.properties.target.description).toContain('delegate:guidance');
    expect(def!.inputSchema.properties.target.description).toContain('delegate:progress');
    expect(def!.inputSchema.properties.target.description).toContain('tool:<name>');
    expect(def!.inputSchema.properties.target.description).toContain('config:delegate');
    expect(def!.inputSchema.properties.layer.enum).toEqual(['text', 'schema', 'config', 'script', 'code']);
    expect(def!.inputSchema.properties.layer.description).toContain('code');
    expect(def!.inputSchema.required).not.toContain('layer');
  });

  it('经 tools.json 覆盖并在构造时冻结', async () => {
    const toolsJson = path.join(tmp, 'assets', 'delegate', 'tools.json');
    fs.mkdirSync(path.dirname(toolsJson), { recursive: true });
    fs.writeFileSync(toolsJson, JSON.stringify({ report_issue: { description: 'Record a verified built-in issue.' } }));

    const before = makeMcp();
    const list1 = await before.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(list1.result.tools.find((t: Json) => t.name === 'report_issue').description).toBe(
      'Record a verified built-in issue.',
    );

    // 运行期改写 tools.json（并推进 mtime）不影响已构造的实例
    fs.writeFileSync(toolsJson, JSON.stringify({ report_issue: { description: 'Updated later.' } }));
    const future = Date.now() / 1000 + 60;
    fs.utimesSync(toolsJson, future, future);
    const list1Again = await before.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    expect(list1Again.result.tools.find((t: Json) => t.name === 'report_issue').description).toBe(
      'Record a verified built-in issue.',
    );

    // 新实例读到更新
    const after = makeMcp();
    const list2 = await after.handle({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    expect(list2.result.tools.find((t: Json) => t.name === 'report_issue').description).toBe('Updated later.');
  });

  it('拒绝非内置对象与 evolve 自身，返回可用对象提示且不含品牌名', async () => {
    const mcp = makeMcp();
    for (const badTarget of ['skill:thirdparty:pdf', 'skill:cosyee:evolve', 'tool:Bash', 'agent:custom', '']) {
      const res = await mcp.handle({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'report_issue',
          arguments: { target: badTarget, kind: 'doc_mismatch', title: 'Something wrong' },
        },
      });
      expect(res.result.isError).toBe(true);
      const text: string = res.result.content[0].text;
      expect(text).toContain('Valid built-in targets');
      expect(text).toContain('skill:cosyee:browser');
      expect(text).toContain('agent:research');
      expect(text).toContain('agent:ui-build');
      expect(text).toContain('agent:ui-review');
      expect(text).toContain('delegate:guidance');
      expect(text).not.toMatch(/Cosyee/);
    }
    expect(evolve.issues.list()).toEqual([]);
  });

  it('内置对象成功落库并返回问题 id 与累计计数（服务模式与源码模式均可用）', async () => {
    for (const srcMode of [false, true]) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-mcp-mode-'));
      const svc = new EvolveService({ dataHome: dir, sourceMode: () => srcMode, broadcast: () => {} });
      try {
        const mcp = makeMcp(svc, 'sess-mode');
        const call = (args: Json) =>
          mcp.handle({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'report_issue', arguments: args },
          });

        const r1 = await call({
          target: 'skill:cosyee:browser',
          kind: 'doc_mismatch',
          title: 'Wrapper flag --raw missing',
          suggestion: 'Document --raw in SKILL.md',
          severe: true,
          evidence_note: 'Ran wrapper with --raw and failed',
        });
        expect(r1.result.isError).toBeUndefined();
        const stored = svc.issues.list('open');
        expect(stored).toHaveLength(1);
        expect(stored[0]).toMatchObject({
          target: 'skill:cosyee:browser',
          kind: 'doc_mismatch',
          title: 'Wrapper flag --raw missing',
          suggestion: 'Document --raw in SKILL.md',
          severe: true,
          count: 1,
        });
        expect(stored[0]!.evidence[0]).toMatchObject({
          sessionId: 'sess-mode',
          note: 'Ran wrapper with --raw and failed',
        });
        expect(r1.result.content[0].text).toContain(stored[0]!.id);
        expect(r1.result.content[0].text).toContain('count: 1');

        // 第二次上报同问题：去重计数变 2
        const r2 = await call({
          target: 'skill:cosyee:browser',
          kind: 'doc_mismatch',
          title: 'Wrapper flag --raw missing',
        });
        expect(r2.result.content[0].text).toContain(stored[0]!.id);
        expect(r2.result.content[0].text).toContain('count: 2');
        expect(svc.issues.get(stored[0]!.id)?.count).toBe(2);

        // 刷盘确认持久化到 issues.json
        await svc.issues.flush();
        const disk = JSON.parse(fs.readFileSync(path.join(dir, 'evolve', 'issues.json'), 'utf8'));
        expect(disk.issues).toHaveLength(1);
        expect(disk.issues[0].count).toBe(2);

        // 指定 layer: 'code' 可透传落库；非法 layer 返回错误
        const rCode = await call({
          target: 'tool:delegate',
          kind: 'other',
          title: 'Protocol bug in backend parser',
          layer: 'code',
        });
        expect(rCode.result.isError).toBeUndefined();
        expect(svc.issues.list('open').find((i) => i.title === 'Protocol bug in backend parser')?.layer).toBe('code');

        const rBadLayer = await call({
          target: 'tool:delegate',
          kind: 'other',
          title: 'Bad layer value',
          layer: 'unknown',
        });
        expect(rBadLayer.result.isError).toBe(true);
      } finally {
        await svc.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('未提供 evolve 服务时返回错误文本', async () => {
    const mcp = makeMcp(null);
    const res = await mcp.handle({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'report_issue',
        arguments: { target: 'agent:research', kind: 'other', title: 'test' },
      },
    });
    expect(res.result.isError).toBe(true);
  });
});
