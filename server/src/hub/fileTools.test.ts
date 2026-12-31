import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { createFileTools } from './fileTools.js';
import type { HubTask } from './contract.js';

it('同一文件分析员只能读，架构师仅按当前许可和原版本写入，撤权不触碰文件', () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'hub-tools-')));
  try {
    const task: HubTask = { id: 1, revision: 1, workspaceId: 'w', original: '修复排序', updatedAt: 1,
      owners: { analyst: 'a', architect: 'b' }, phase: 'build', requirement: 1, contract: 0, submission: 0, decisions: [],
      baseline: { goal: '排序', criteria: ['升序'], scope: ['列表'], simpleFix: true, singleModule: true, unchangedContract: true, rationale: '比较器' } };
    const tree = { taskId: 1, workspaceId: 'w', path: root, workspace: Symbol(), identity: Symbol() };
    const tools = createFileTools({ get: () => task }, { registeredTree: () => tree }, {
      scope: () => [{ path: 'a.ts', writable: true }], exclusive: () => true });
    const file = 'a.ts';
    writeFileSync(join(root, file), 'before');
    const call = { taskId: 1, revision: 1, authorizedMain: true, sessionId: 'a', operationId: 'r' };
    expect(tools.definitions(task, 'a').map(t => t.name)).toEqual(['hub_read_file']);
    const read = tools.execute(call, 'hub_read_file', { file }, () => true);
    if (!('version' in read)) throw Error();
    const input = { file, text: 'after', expectedVersion: read.version };
    const write = (valid = true) => tools.execute(call, 'hub_replace_file', input, () => valid);
    expect(() => write()).toThrow();
    call.sessionId = 'b';
    expect(() => write(false)).toThrow();
    expect(() => tools.execute(call, 'hub_read_file', { file: 'b.ts' }, () => true)).toThrow();
    expect(write()).toEqual({ status: 'written' });
    expect(() => write()).toThrow();
    expect(readFileSync(join(root, file), 'utf8')).toBe('after');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
