import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cleanupPreviousChildren,
  cmdMatches,
  formatSpawnCmd,
  initChildRegistry,
  recordChild,
  removeOwnJournal,
  resetChildRegistry,
  type ChildRecord,
} from './childRegistry.js';
import type { ProcessInfo } from './cli/process.js';

function writeJournal(stateDir: string, ownerPid: number, ownerStartMs: number, records: ChildRecord[]): string {
  const dir = path.join(stateDir, 'children');
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `${ownerPid}-${ownerStartMs}.jsonl`);
  fs.writeFileSync(filePath, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  return filePath;
}

describe('childRegistry', () => {
  let tmpDir: string;

  beforeEach(() => {
    resetChildRegistry();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-child-reg-'));
  });

  afterEach(() => {
    resetChildRegistry();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('未初始化时 recordChild / removeOwnJournal / cleanupPreviousChildren 静默 no-op', async () => {
    expect(() => recordChild(12345, 'claude-main', 'claude --resume abc')).not.toThrow();
    expect(() => removeOwnJournal()).not.toThrow();
    const res = await cleanupPreviousChildren();
    expect(res).toEqual({ killed: 0, skipped: 0 });
  });

  it('recordChild 写入 JSONL 并截断超长 cmd，removeOwnJournal 删除本实例 journal', () => {
    const ownerPid = 70001;
    const ownerStartMs = 1_700_000_000_000;
    initChildRegistry(tmpDir, { ownerPid, ownerStartMs });

    const longCmd = 'claude ' + 'a'.repeat(800);
    recordChild(70002, 'claude-delegate', longCmd, { backend: 'claude', direct: true });

    const journalPath = path.join(tmpDir, 'children', `${ownerPid}-${ownerStartMs}.jsonl`);
    expect(fs.existsSync(journalPath)).toBe(true);

    const lines = fs.readFileSync(journalPath, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(1);
    const rec = JSON.parse(lines[0]!) as ChildRecord;
    expect(rec.ownerPid).toBe(ownerPid);
    expect(rec.ownerStartMs).toBe(ownerStartMs);
    expect(rec.pid).toBe(70002);
    expect(rec).toMatchObject({ kind: 'claude-delegate', backend: 'claude', direct: true });
    expect(rec.cmd.length).toBeLessThanOrEqual(500);

    removeOwnJournal();
    expect(fs.existsSync(journalPath)).toBe(false);
  });

  it('owner 存活且启动时间匹配时整份跳过且不删 journal', async () => {
    const now = 1_700_000_100_000;
    const ownerPid = 1001;
    const ownerStartMs = now - 60_000;
    const childPid = 2001;
    const journalPath = writeJournal(tmpDir, ownerPid, ownerStartMs, [
      {
        ownerPid,
        ownerStartMs,
        pid: childPid,
        recordedAt: now - 10_000,
        kind: 'codex',
        cmd: '/usr/bin/codex app-server --listen stdio://',
      },
    ]);

    const killed: number[] = [];
    const procs: ProcessInfo[] = [
      { pid: ownerPid, ppid: 1, cmd: 'node server.mjs', startedAt: ownerStartMs + 500 },
      { pid: childPid, ppid: ownerPid, cmd: '/usr/bin/codex app-server --listen stdio://', startedAt: now - 10_000 },
    ];

    initChildRegistry(tmpDir, { ownerPid: 9999, ownerStartMs: now });
    const res = await cleanupPreviousChildren({
      now: () => now,
      isPidAlive: (pid) => pid === ownerPid || pid === childPid,
      listProcesses: async () => procs,
      kill: (pid) => killed.push(pid),
    });

    expect(res).toEqual({ killed: 0, skipped: 1 });
    expect(killed).toEqual([]);
    expect(fs.existsSync(journalPath)).toBe(true);
  });

  it('owner PID 被复用（启动时间差 > 5s）时视为已死并清理匹配子进程', async () => {
    const now = 1_700_000_100_000;
    const ownerPid = 1002;
    const ownerStartMs = now - 120_000;
    const childPid = 2002;
    const childRecordedAt = now - 30_000;
    const journalPath = writeJournal(tmpDir, ownerPid, ownerStartMs, [
      {
        ownerPid,
        ownerStartMs,
        pid: childPid,
        recordedAt: childRecordedAt,
        kind: 'acp',
        cmd: 'C:\\tools\\agy.exe --acp --account acc-1',
      },
    ]);

    const killed: number[] = [];
    const procs: ProcessInfo[] = [
      // ownerPid 存活但启动时间比 ownerStartMs 晚 100 秒 → PID 复用
      { pid: ownerPid, ppid: 1, cmd: 'notepad.exe', startedAt: now - 20_000 },
      { pid: childPid, ppid: 1, cmd: '"C:\\tools\\agy.exe" --acp --account acc-1', startedAt: childRecordedAt - 800 },
    ];

    initChildRegistry(tmpDir, { ownerPid: 9999, ownerStartMs: now });
    const res = await cleanupPreviousChildren({
      now: () => now,
      isPidAlive: (pid) => pid === ownerPid || pid === childPid,
      listProcesses: async () => procs,
      kill: (pid) => killed.push(pid),
    });

    expect(res).toEqual({ killed: 1, skipped: 0 });
    expect(killed).toEqual([childPid]);
    expect(fs.existsSync(journalPath)).toBe(false);
  });

  it('子进程启动时间不匹配（差 > 5s）时不杀，并删除 journal', async () => {
    const now = 1_700_000_100_000;
    const ownerPid = 1003;
    const ownerStartMs = now - 60_000;
    const childPid = 2003;
    const childRecordedAt = now - 30_000;
    const journalPath = writeJournal(tmpDir, ownerPid, ownerStartMs, [
      {
        ownerPid,
        ownerStartMs,
        pid: childPid,
        recordedAt: childRecordedAt,
        kind: 'claude-main',
        cmd: 'claude --output-format stream-json --resume sess-1',
      },
    ]);

    const killed: number[] = [];
    const procs: ProcessInfo[] = [
      // 差 8 秒 > 5 秒容差
      { pid: childPid, ppid: 1, cmd: 'claude --output-format stream-json --resume sess-1', startedAt: childRecordedAt + 8000 },
    ];

    initChildRegistry(tmpDir, { ownerPid: 9999, ownerStartMs: now });
    const res = await cleanupPreviousChildren({
      now: () => now,
      isPidAlive: (pid) => pid === childPid,
      listProcesses: async () => procs,
      kill: (pid) => killed.push(pid),
    });

    expect(res).toEqual({ killed: 0, skipped: 1 });
    expect(killed).toEqual([]);
    expect(fs.existsSync(journalPath)).toBe(false);
  });

  it('子进程命令行不匹配时不杀，并删除 journal', async () => {
    const now = 1_700_000_100_000;
    const ownerPid = 1004;
    const ownerStartMs = now - 60_000;
    const childPid = 2004;
    const childRecordedAt = now - 10_000;
    const journalPath = writeJournal(tmpDir, ownerPid, ownerStartMs, [
      {
        ownerPid,
        ownerStartMs,
        pid: childPid,
        recordedAt: childRecordedAt,
        kind: 'pi',
        cmd: 'C:\\bin\\pi.exe --mode rpc --provider openai',
      },
    ]);

    const killed: number[] = [];
    const procs: ProcessInfo[] = [
      { pid: childPid, ppid: 1, cmd: 'C:\\Windows\\System32\\svchost.exe -k netsvcs', startedAt: childRecordedAt },
    ];

    initChildRegistry(tmpDir, { ownerPid: 9999, ownerStartMs: now });
    const res = await cleanupPreviousChildren({
      now: () => now,
      isPidAlive: (pid) => pid === childPid,
      listProcesses: async () => procs,
      kill: (pid) => killed.push(pid),
    });

    expect(res).toEqual({ killed: 0, skipped: 1 });
    expect(killed).toEqual([]);
    expect(fs.existsSync(journalPath)).toBe(false);
  });

  it('全部条件匹配时杀掉子进程并删除 journal（含 Windows cmd.exe 包装命令）', async () => {
    const now = 1_700_000_100_000;
    const ownerPid = 1005;
    const ownerStartMs = now - 60_000;
    const childPid = 2005;
    const childRecordedAt = now - 10_000;
    const cmd = formatSpawnCmd('cmd.exe', ['/d', '/s', '/c', '""C:\\tools\\claude.cmd" "--output-format" "stream-json""']);
    const journalPath = writeJournal(tmpDir, ownerPid, ownerStartMs, [
      {
        ownerPid,
        ownerStartMs,
        pid: childPid,
        recordedAt: childRecordedAt,
        kind: 'claude-delegate',
        cmd,
      },
    ]);

    const killed: number[] = [];
    const procs: ProcessInfo[] = [
      {
        pid: childPid,
        ppid: 1,
        cmd: 'C:\\Windows\\system32\\cmd.exe /d /s /c ""C:\\tools\\claude.cmd" "--output-format" "stream-json""',
        startedAt: childRecordedAt + 1200,
      },
    ];

    initChildRegistry(tmpDir, { ownerPid: 9999, ownerStartMs: now });
    const res = await cleanupPreviousChildren({
      now: () => now,
      isPidAlive: (pid) => pid === childPid,
      listProcesses: async () => procs,
      kill: (pid) => killed.push(pid),
    });

    expect(res).toEqual({ killed: 1, skipped: 0 });
    expect(killed).toEqual([childPid]);
    expect(fs.existsSync(journalPath)).toBe(false);
  });

  it('快照失败（返回空数组或抛异常）时不杀并删除 journal', async () => {
    const now = 1_700_000_100_000;
    const ownerPid = 1006;
    const ownerStartMs = now - 60_000;
    const childPid = 2006;
    const journalPath = writeJournal(tmpDir, ownerPid, ownerStartMs, [
      {
        ownerPid,
        ownerStartMs,
        pid: childPid,
        recordedAt: now - 10_000,
        kind: 'codex',
        cmd: 'codex app-server --listen stdio://',
      },
    ]);

    const killed: number[] = [];
    initChildRegistry(tmpDir, { ownerPid: 9999, ownerStartMs: now });
    const res = await cleanupPreviousChildren({
      now: () => now,
      isPidAlive: () => false,
      listProcesses: async () => [],
      kill: (pid) => killed.push(pid),
    });

    expect(res).toEqual({ killed: 0, skipped: 1 });
    expect(killed).toEqual([]);
    expect(fs.existsSync(journalPath)).toBe(false);

    // 抛异常同样不杀并删除 journal
    const journalPath2 = writeJournal(tmpDir, 1007, ownerStartMs, [
      {
        ownerPid: 1007,
        ownerStartMs,
        pid: 2007,
        recordedAt: now - 10_000,
        kind: 'codex',
        cmd: 'codex app-server --listen stdio://',
      },
    ]);
    const res2 = await cleanupPreviousChildren({
      now: () => now,
      isPidAlive: () => false,
      listProcesses: async () => {
        throw new Error('powershell timeout');
      },
      kill: (pid) => killed.push(pid),
    });

    expect(res2).toEqual({ killed: 0, skipped: 1 });
    expect(killed).toEqual([]);
    expect(fs.existsSync(journalPath2)).toBe(false);
  });

  it('损坏的 journal（解析失败）不杀并删除 journal', async () => {
    const dir = path.join(tmpDir, 'children');
    fs.mkdirSync(dir, { recursive: true });
    const brokenPath = path.join(dir, '1008-1700000000000.jsonl');
    fs.writeFileSync(brokenPath, 'not valid json\n{"pid": "bad"}\n', 'utf8');

    const killed: number[] = [];
    const listSpy = vi.fn(async () => [] as ProcessInfo[]);
    initChildRegistry(tmpDir, { ownerPid: 9999, ownerStartMs: 1_700_000_100_000 });
    const res = await cleanupPreviousChildren({
      now: () => 1_700_000_100_000,
      listProcesses: listSpy,
      kill: (pid) => killed.push(pid),
    });

    expect(res).toEqual({ killed: 0, skipped: 0 });
    expect(killed).toEqual([]);
    expect(listSpy).not.toHaveBeenCalled();
    expect(fs.existsSync(brokenPath)).toBe(false);
  });

  it('超过 7 天的过期 journal 直接删除且不查询进程快照', async () => {
    const now = Date.now();
    const eightDaysAgo = now - 8 * 24 * 60 * 60 * 1000;
    const journalPath = writeJournal(tmpDir, 1009, eightDaysAgo, [
      {
        ownerPid: 1009,
        ownerStartMs: eightDaysAgo,
        pid: 2009,
        recordedAt: eightDaysAgo,
        kind: 'claude-main',
        cmd: 'claude --output-format stream-json',
      },
    ]);
    const oldDate = new Date(eightDaysAgo);
    fs.utimesSync(journalPath, oldDate, oldDate);

    const killed: number[] = [];
    const listSpy = vi.fn(async () => [] as ProcessInfo[]);
    initChildRegistry(tmpDir, { ownerPid: 9999, ownerStartMs: now });
    const res = await cleanupPreviousChildren({
      now: () => now,
      listProcesses: listSpy,
      kill: (pid) => killed.push(pid),
    });

    expect(res).toEqual({ killed: 0, skipped: 0 });
    expect(killed).toEqual([]);
    expect(listSpy).not.toHaveBeenCalled();
    expect(fs.existsSync(journalPath)).toBe(false);
  });

  it('跳过本进程自己的 journal', async () => {
    const now = 1_700_000_100_000;
    initChildRegistry(tmpDir, { ownerPid: 8888, ownerStartMs: now });
    recordChild(8889, 'claude-main', 'claude --output-format stream-json');

    const ownPath = path.join(tmpDir, 'children', `8888-${now}.jsonl`);
    expect(fs.existsSync(ownPath)).toBe(true);

    const killed: number[] = [];
    const listSpy = vi.fn(async () => [] as ProcessInfo[]);
    const res = await cleanupPreviousChildren({
      now: () => now,
      listProcesses: listSpy,
      kill: (pid) => killed.push(pid),
    });

    expect(res).toEqual({ killed: 0, skipped: 0 });
    expect(killed).toEqual([]);
    expect(listSpy).not.toHaveBeenCalled();
    expect(fs.existsSync(ownPath)).toBe(true);
  });

  it('cmdMatches 保守匹配测试', () => {
    expect(cmdMatches('node.exe -e setInterval(() => {}, 60000)', '"C:\\Program Files\\nodejs\\node.exe" -e "setInterval(() => {}, 60000)"')).toBe(true);
    expect(cmdMatches('node.exe -e setInterval(() => {}, 60000)', '"C:\\Program Files\\nodejs\\node.exe" server.js')).toBe(false);
    expect(cmdMatches('cmd.exe', 'C:\\Windows\\System32\\cmd.exe')).toBe(false);
    expect(cmdMatches('', 'anything')).toBe(false);
  });
});
