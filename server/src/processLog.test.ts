import { afterEach, describe, expect, it } from 'vitest';
import { installProcessLog, logShutdownRequest, resetProcessLogForTest, startupLine } from './processLog.js';

describe('processLog', () => {
  afterEach(() => {
    resetProcessLogForTest();
    process.removeAllListeners('uncaughtExceptionMonitor');
  });

  it('启动记录带 ISO 时间、pid、版本', () => {
    const l = startupLine('1.2.3');
    expect(l).toMatch(/^\[\d{4}-\d{2}-\d{2}T[\d:.]+Z\] \[process\] 启动 pid=\d+/);
    expect(l).toContain('version=1.2.3');
  });

  it('安装后写启动行；异常监视器写堆栈且不吞异常；退出请求追加一行', () => {
    const out: string[] = [];
    const before = process.listenerCount('exit');
    installProcessLog({ version: 'x', write: (s) => out.push(s) });
    expect(out).toHaveLength(1);
    expect(process.listenerCount('exit')).toBe(before + 1);
    const uncaught = process.listenerCount('uncaughtException');
    (process as NodeJS.EventEmitter).emit('uncaughtExceptionMonitor', new Error('boom'), 'uncaughtException');
    expect(out[1]).toContain('未捕获异常');
    expect(out[1]).toContain('boom');
    expect(process.listenerCount('uncaughtException')).toBe(uncaught);
    logShutdownRequest('SIGTERM');
    expect(out[2]).toContain('收到退出请求：SIGTERM');
    // 重复安装无效
    installProcessLog({ write: (s) => out.push(s) });
    expect(out).toHaveLength(3);
  });
});
