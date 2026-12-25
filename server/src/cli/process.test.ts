import { describe, expect, it } from 'vitest';
import { collectDescendants, parseEtime, parsePsOutput, parseWinProcessJson, type ProcessInfo } from './process.js';

describe('parseWinProcessJson', () => {
  it('解析数组、单对象、BOM 与 null CommandLine', () => {
    const arr = parseWinProcessJson(
      '\uFEFF[{"ProcessId":100,"ParentProcessId":1,"CommandLine":"node server.js"},{"ProcessId":200,"ParentProcessId":100,"CommandLine":null}]',
    );
    expect(arr).toEqual([
      { pid: 100, ppid: 1, cmd: 'node server.js' },
      { pid: 200, ppid: 100, cmd: '' },
    ]);

    // PowerShell ConvertTo-Json 只有一条时输出对象而非数组
    const single = parseWinProcessJson('{"ProcessId":42,"ParentProcessId":1,"CommandLine":"sleep 300"}');
    expect(single).toEqual([{ pid: 42, ppid: 1, cmd: 'sleep 300' }]);
  });

  it('空串、坏 JSON 与非法 pid 返回安全结果', () => {
    expect(parseWinProcessJson('')).toEqual([]);
    expect(parseWinProcessJson('   ')).toEqual([]);
    expect(parseWinProcessJson('not-json')).toEqual([]);
    expect(
      parseWinProcessJson(
        JSON.stringify([
          { ProcessId: 0, ParentProcessId: 0, CommandLine: 'idle' },
          { ProcessId: -1, ParentProcessId: 1, CommandLine: 'bad' },
          { ProcessId: 10, ParentProcessId: 0, CommandLine: '  ok  ' },
        ]),
      ),
    ).toEqual([{ pid: 10, ppid: 0, cmd: 'ok' }]);
  });
});

describe('parsePsOutput', () => {
  it('解析 ps -A -o pid=,ppid=,command= 输出，保留命令行空格', () => {
    const raw = [
      '    1     0 /sbin/init',
      '  100     1 /usr/bin/node /app/worker.js --flag "a b"',
      '  200   100 bash -c sleep 400',
      '  201   200',
      'not a valid line',
      '',
    ].join('\n');
    expect(parsePsOutput(raw)).toEqual([
      { pid: 1, ppid: 0, cmd: '/sbin/init' },
      { pid: 100, ppid: 1, cmd: '/usr/bin/node /app/worker.js --flag "a b"' },
      { pid: 200, ppid: 100, cmd: 'bash -c sleep 400' },
      { pid: 201, ppid: 200, cmd: '' },
    ]);
  });
});

describe('collectDescendants', () => {
  it('递归收集多级子孙进程，排除根进程本身与无关分支', () => {
    const procs: ProcessInfo[] = [
      { pid: 1, ppid: 0, cmd: 'init' },
      { pid: 10, ppid: 1, cmd: 'backend' },
      { pid: 20, ppid: 10, cmd: 'sh -c ...' },
      { pid: 30, ppid: 20, cmd: 'sleep 400' },
      { pid: 31, ppid: 20, cmd: 'grep -r foo .' },
      { pid: 40, ppid: 30, cmd: 'sub-child' },
      { pid: 99, ppid: 1, cmd: 'other-service' },
      { pid: 100, ppid: 99, cmd: 'other-child' },
    ];
    expect(collectDescendants(10, procs).map((p) => p.pid)).toEqual([20, 30, 31, 40]);
    expect(collectDescendants(999, procs)).toEqual([]);
    expect(collectDescendants(0, procs)).toEqual([]);
  });

  it('存在自环或循环父子关系时不会死循环', () => {
    const procs: ProcessInfo[] = [
      { pid: 10, ppid: 10, cmd: 'self' },
      { pid: 20, ppid: 10, cmd: 'a' },
      { pid: 30, ppid: 20, cmd: 'b' },
      { pid: 20, ppid: 30, cmd: 'cycle' },
    ];
    expect(collectDescendants(10, procs).map((p) => p.pid)).toEqual([20, 30]);
  });
});

describe('进程启动时间', () => {
  it('parseEtime 解析 [[dd-]hh:]mm:ss', () => {
    expect(parseEtime('00:05')).toBe(5_000);
    expect(parseEtime('01:02:03')).toBe((3600 + 120 + 3) * 1000);
    expect(parseEtime('2-00:00:01')).toBe((2 * 86400 + 1) * 1000);
    expect(parseEtime('sleep')).toBeNull();
  });
  it('parsePsOutput 带 etime 列时算出 startedAt 并去掉该列', () => {
    const now = 1_000_000_000;
    expect(parsePsOutput('  10  1 00:30 sleep 600\n  11 10 node x.js', now)).toEqual([
      { pid: 10, ppid: 1, cmd: 'sleep 600', startedAt: now - 30_000 },
      { pid: 11, ppid: 10, cmd: 'node x.js' },
    ]);
  });
  it('parseWinProcessJson 读 StartMs', () => {
    expect(parseWinProcessJson('[{"ProcessId":5,"ParentProcessId":1,"CommandLine":"a","StartMs":1700000000000},{"ProcessId":6,"ParentProcessId":1,"CommandLine":"b","StartMs":null}]')).toEqual([
      { pid: 5, ppid: 1, cmd: 'a', startedAt: 1700000000000 },
      { pid: 6, ppid: 1, cmd: 'b' },
    ]);
  });
});
