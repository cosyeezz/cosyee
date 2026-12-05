import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EvolveIssue } from '@cosyee/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { renderTrace, traceIssue, type TraceDeps } from './trace.js';

let tmp: string;
let deps: TraceDeps;
const T0 = Date.parse('2026-12-05T10:00:00');

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'evolve-trace-'));
  deps = { monitorDir: path.join(tmp, 'monitor'), delegatesDir: path.join(tmp, 'delegates'), traceDir: path.join(tmp, 'trace'), fullCommand: (_s, id) => (id === 'c7' ? 'cosyee-evolve report --point exec_issue --what FULL' : null) };
  fs.mkdirSync(deps.monitorDir, { recursive: true });
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

const issue = (extra: Partial<EvolveIssue> = {}): EvolveIssue =>
  ({ id: 'iss1', target: 'tool:delegate', point: 'exec_issue', kind: 'other', layer: 'text', severe: false, title: 't', count: 1, firstAt: T0, lastAt: T0 + 1000, status: 'open', evidence: [{ at: T0, sessionId: 's1' }], ...extra }) as EvolveIssue;

describe('traceIssue', () => {
  it('monitor 定位点：输出前后各 5 条与完整命令', () => {
    const rows = Array.from({ length: 15 }, (_, i) => JSON.stringify({ kind: 'call', id: `c${i}`, sessionId: 's1', scope: 'main', tool: 'Bash', summary: `cmd ${i}`, startedAt: T0 + i * 1000, status: 'ok', durationMs: 10 }));
    rows.push(JSON.stringify({ kind: 'job', jobId: 'j', sessionId: 's1' }));
    fs.writeFileSync(path.join(deps.monitorDir, 's1.jsonl'), rows.join('\n') + '\n');
    const t = traceIssue(issue({ anchor: { sessionId: 's1', toolUseId: 'c7', source: 'monitor' } }), deps);
    expect(t.anchored).toBe(true);
    expect(t.sections[0]!.lines).toHaveLength(11);
    expect(t.sections[0]!.lines.find((l) => l.anchor)!.text).toContain('cmd 7');
    expect(t.sections[0]!.lines[0]!.text).toContain('cmd 2');
    expect(t.sections[0]!.fullCommand).toContain('FULL');
    expect(renderTrace(t)).toContain('>>');
  });

  it('委派定位点：输出前后调用与结果摘要（截 500 字）', () => {
    const dir = path.join(deps.delegatesDir, 's1');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'jobs.json'), JSON.stringify({ jobs: [{ conversationId: 'conv1', toolUseId: 'tu1', description: 'd', agent: 'a', background: true, state: 'running', startedAt: T0 }] }));
    const lines: string[] = [];
    for (let i = 0; i < 4; i++) {
      lines.push(JSON.stringify({ timestamp: new Date(T0 + i * 1000).toISOString(), type: 'assistant', message: { content: [{ type: 'tool_use', id: `u${i}`, name: 'Bash', input: { command: `step ${i}` } }] } }));
      lines.push(JSON.stringify({ timestamp: new Date(T0 + i * 1000 + 100).toISOString(), type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: `u${i}`, content: i === 2 ? 'R'.repeat(2000) : `out ${i}` }] } }));
    }
    fs.writeFileSync(path.join(dir, 'tu1.jsonl'), lines.join('\n') + '\n');
    const t = traceIssue(issue({ anchor: { sessionId: 's1', taskId: 'conv1', toolUseId: 'u2', source: 'delegate' } }), deps);
    const sec = t.sections[0]!;
    expect(sec.lines).toHaveLength(4);
    const anchorLine = sec.lines.find((l) => l.anchor)!;
    expect(anchorLine.text).toContain('step 2');
    expect(anchorLine.text.length).toBeLessThan(1000);
    expect(sec.lines[0]!.text).toContain('out 0');
  });

  it('无定位点：显示「无定位点」并列出证据里的会话与时间', () => {
    const t = traceIssue(issue({ evidence: [{ at: T0, sessionId: 'sX', jobId: 'jX' }, { at: T0, sessionId: 'sX', jobId: 'jX' }] }), deps);
    expect(t.anchored).toBe(false);
    expect(t.evidence).toHaveLength(1);
    const text = renderTrace(t);
    expect(text).toContain('无定位点');
    expect(text).toContain('sX');
  });

  it('定位点指向的记录已不存在：给出说明而不是抛错', () => {
    const t = traceIssue(issue({ anchor: { sessionId: 's1', toolUseId: 'gone', source: 'monitor' } }), deps);
    expect(t.sections).toHaveLength(0);
    expect(t.notes[0]).toContain('gone');
  });

  it('委派类系统信号的定位点（有会话与任务、无 toolUseId）：不报错，按无定位点输出并说明', () => {
    const t = traceIssue(issue({ anchor: { sessionId: 's1', taskId: 'dlg_2', source: 'delegate' } }), deps);
    expect(t.anchored).toBe(false);
    expect(t.notes.join('')).toContain('任务 dlg_2');
    expect(() => renderTrace(t)).not.toThrow();
  });

  it('CLI 执行日志：按 sessionId / taskId + 时间窗口读取，文件不存在跳过', () => {
    const day = new Date(T0);
    const p = (n: number) => String(n).padStart(2, '0');
    const name = `${day.getFullYear()}-${p(day.getMonth() + 1)}-${p(day.getDate())}.jsonl`;
    fs.mkdirSync(path.join(deps.traceDir!, 'hello'), { recursive: true });
    fs.writeFileSync(
      path.join(deps.traceDir!, 'hello', name),
      [
        { at: T0 + 500, sessionId: 's1', taskId: 'conv1', cmd: 'cosyee-hello open a' },
        { at: T0 + 600, sessionId: 's1', taskId: 'other', cmd: 'cosyee-hello open b' },
        { at: T0 + 700_000, sessionId: 's1', taskId: 'conv1', cmd: 'too far' },
      ].map((r) => JSON.stringify(r)).join('\n') + '\n',
    );
    const t = traceIssue(issue({ anchor: { sessionId: 's1', taskId: 'conv1' } }), { ...deps, traceDir: deps.traceDir });
    const cli = t.sections.find((s) => s.title.startsWith('CLI'))!;
    expect(cli.lines).toHaveLength(1);
    expect(cli.lines[0]!.text).toContain('open a');
    // 目录不存在
    expect(traceIssue(issue({ anchor: { sessionId: 's1' } }), { ...deps, traceDir: path.join(tmp, 'nope') }).sections).toHaveLength(0);
  });
});
