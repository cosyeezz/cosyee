import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { removePrivateSettings, writePrivateSettings } from '../../claude/bin.js';
import { claudeLaunch } from '../adapters/claude/cli.js';
import { delegateLaunch } from '../adapters/claude/delegate.js';
import { localSpawn } from './localProcess.js';
import type { LocalDualContext, LocalDualOptions } from './localTypes.js';

describe('writePrivateSettings / removePrivateSettings 与新引擎 localSpawn 清理链路', () => {
  let tmpRoot: string;
  let cosyeeDir: string;
  let accountDir: string;
  let scriptPath: string;
  let holdScriptPath: string;
  let savedCosyeeHome: string | undefined;
  let savedCosyeeClaude: string | undefined;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-priv-settings-'));
    cosyeeDir = path.join(tmpRoot, 'cosyee-home');
    accountDir = path.join(tmpRoot, 'acc-1');
    fs.mkdirSync(cosyeeDir, { recursive: true });
    fs.mkdirSync(accountDir, { recursive: true });

    // 合成 CLI 脚本：把收到的 argv 与 --settings 文件内容原样写到 stdout 后立刻退出
    scriptPath = path.join(tmpRoot, 'echo-settings.cjs');
    fs.writeFileSync(scriptPath, [
      "const fs = require('node:fs');",
      'const argv = process.argv.slice(2);',
      "const idx = argv.indexOf('--settings');",
      'const settingsArg = idx >= 0 ? argv[idx + 1] : null;',
      'const fileExists = !!(settingsArg && fs.existsSync(settingsArg));',
      "const fileContent = fileExists ? fs.readFileSync(settingsArg, 'utf8') : null;",
      'process.stdout.write(JSON.stringify({ argv, settingsArg, fileExists, fileContent }));',
      'process.exit(0);',
    ].join('\n'), 'utf8');

    // 常驻合成 CLI 脚本：输出 --settings 路径后挂起等待外部停止/中止
    holdScriptPath = path.join(tmpRoot, 'hold-settings.cjs');
    fs.writeFileSync(holdScriptPath, [
      "const fs = require('node:fs');",
      'const argv = process.argv.slice(2);',
      "const idx = argv.indexOf('--settings');",
      'const settingsArg = idx >= 0 ? argv[idx + 1] : null;',
      'const fileExists = !!(settingsArg && fs.existsSync(settingsArg));',
      "process.stdout.write(JSON.stringify({ settingsArg, fileExists }) + '\\n');",
      'setInterval(() => {}, 60_000);',
    ].join('\n'), 'utf8');

    savedCosyeeHome = process.env.COSYEE_HOME;
    savedCosyeeClaude = process.env.COSYEE_CLAUDE;
    process.env.COSYEE_HOME = cosyeeDir;
  });

  afterEach(() => {
    if (savedCosyeeHome === undefined) delete process.env.COSYEE_HOME;
    else process.env.COSYEE_HOME = savedCosyeeHome;
    if (savedCosyeeClaude === undefined) delete process.env.COSYEE_CLAUDE;
    else process.env.COSYEE_CLAUDE = savedCosyeeClaude;
    expect(path.dirname(tmpRoot)).toBe(os.tmpdir());
    expect(path.basename(tmpRoot)).toMatch(/^cosyee-priv-settings-/);
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  function makeOptions(): LocalDualOptions {
    return {
      accounts: {
        dirFor: (id: string) => (id === 'acc1' ? accountDir : undefined),
        resolveApi: () => null,
      },
    } as unknown as LocalDualOptions;
  }

  function makeContext(sessionId: string, cwd: string, extraSecret: string): LocalDualContext {
    return {
      accountId: 'acc1',
      engine: 'claude',
      init: {
        sessionId,
        cwd,
        claudePath: process.execPath,
        config: { model: 'sonnet', effort: 'low' },
        flagSettings: () => ({
          permissions: { deny: ['Bash'] },
          env: { TEST_SECRET_KEY: extraSecret },
        }),
      },
    } as unknown as LocalDualContext;
  }

  function readStdout(child: { stdout: NodeJS.ReadableStream | null }): Promise<string> {
    return new Promise((resolve, reject) => {
      let buf = '';
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => { buf += chunk; });
      child.stdout?.on('end', () => resolve(buf));
      child.stdout?.on('error', reject);
    });
  }

  it('writePrivateSettings 写到隔离 run 目录（非 win32 为目录 0700、文件 0600），同名覆盖且 removePrivateSettings 清理干净', () => {
    const file = writePrivateSettings('session-direct', { env: { TOKEN: 'secret-1' } });
    const runDir = path.join(cosyeeDir, 'run');
    expect(path.dirname(file)).toBe(runDir);
    expect(fs.existsSync(file)).toBe(true);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ env: { TOKEN: 'secret-1' } });

    if (process.platform !== 'win32') {
      expect(fs.statSync(runDir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    }

    // 同名覆盖不应遗留 .tmp 临时文件
    const file2 = writePrivateSettings('session-direct', { env: { TOKEN: 'secret-2' } });
    expect(file2).toBe(file);
    expect(JSON.parse(fs.readFileSync(file2, 'utf8'))).toEqual({ env: { TOKEN: 'secret-2' } });
    expect(fs.readdirSync(runDir).filter(n => n.endsWith('.tmp'))).toEqual([]);

    removePrivateSettings(file);
    expect(fs.existsSync(file)).toBe(false);
    // 重复清理和空参均安全无异常
    expect(() => removePrivateSettings(file)).not.toThrow();
    expect(() => removePrivateSettings(null)).not.toThrow();
    expect(() => removePrivateSettings(undefined)).not.toThrow();
  });

  it('localSpawn 主会话路径：密钥写入私密 settings 文件不出现在 argv，子进程正常退出后自动清理', async () => {
    const sid = 'main-s1';
    const ctx = makeContext(sid, tmpRoot, 'sk-main-secret-xyz');
    const spawnFn = localSpawn(makeOptions(), (id) => (id === sid ? ctx : undefined));

    const proc = spawnFn(
      'claude',
      [scriptPath, '--settings', JSON.stringify({ permissions: { deny: ['Read'] } })],
      {
        cwd: tmpRoot,
        [claudeLaunch]: { sessionId: sid, account: { accountId: 'acc1', home: accountDir } },
      } as never,
    );

    const [out, exit] = await Promise.all([readStdout(proc.child), proc.exited]);
    expect(exit.code).toBe(0);

    const report = JSON.parse(out) as {
      argv: string[];
      settingsArg: string;
      fileExists: boolean;
      fileContent: string;
    };
    expect(report.argv.join(' ')).not.toContain('sk-main-secret-xyz');
    expect(report.settingsArg).toBe(path.join(cosyeeDir, 'run', `session-${sid}.json`));
    expect(report.fileExists).toBe(true);

    const parsed = JSON.parse(report.fileContent) as {
      env: { TEST_SECRET_KEY: string };
      permissions: { deny: string[] };
    };
    expect(parsed.env.TEST_SECRET_KEY).toBe('sk-main-secret-xyz');
    expect(parsed.permissions.deny).toEqual(expect.arrayContaining(['Bash', 'Read']));

    // 子进程退出后私密文件应已被移除
    expect(fs.existsSync(report.settingsArg)).toBe(false);
  });

  it('localSpawn 主会话路径：调用 stop() 强停子进程后仍清理私密 settings 文件', async () => {
    const sid = 'main-stop';
    const ctx = makeContext(sid, tmpRoot, 'sk-stop-secret');
    const spawnFn = localSpawn(makeOptions(), (id) => (id === sid ? ctx : undefined));

    const proc = spawnFn(
      'claude',
      [holdScriptPath, '--settings', JSON.stringify({ permissions: { deny: [] } })],
      {
        cwd: tmpRoot,
        [claudeLaunch]: { sessionId: sid, account: { accountId: 'acc1', home: accountDir } },
      } as never,
    );

    const firstLine = await new Promise<string>((resolve, reject) => {
      let buf = '';
      proc.child.stdout?.setEncoding('utf8');
      proc.child.stdout?.on('data', (chunk: string) => {
        buf += chunk;
        const nl = buf.indexOf('\n');
        if (nl >= 0) resolve(buf.slice(0, nl));
      });
      proc.child.stdout?.on('error', reject);
    });

    const info = JSON.parse(firstLine) as { settingsArg: string; fileExists: boolean };
    expect(info.fileExists).toBe(true);
    expect(fs.existsSync(info.settingsArg)).toBe(true);

    await proc.stop();
    expect(fs.existsSync(info.settingsArg)).toBe(false);
  });

  it('localSpawn 委派路径：通过 delegate-*.json 传配置，正常退出后清理且租约拒绝/启动失败不残留文件', async () => {
    process.env.COSYEE_CLAUDE = process.execPath;
    const spawnFn = localSpawn(makeOptions(), () => undefined);
    const runDir = path.join(cosyeeDir, 'run');

    // 1) 正常委派启动与退出
    let released = 0;
    const proc = delegateLaunch.run(
      {
        sessionId: 'del-s1',
        accountId: 'acc1',
        taskId: 'task-1',
        acquire: () => ({ release: () => { released += 1; } }),
      },
      () => spawnFn(
        'claude',
        [scriptPath, '--settings', JSON.stringify({ permissions: { deny: ['WebFetch'] } })],
        {
          cwd: tmpRoot,
          [claudeLaunch]: { sessionId: 'del-s1', account: { accountId: 'acc1', home: accountDir } },
        } as never,
      ),
    );

    const [out, exit] = await Promise.all([readStdout(proc.child), proc.exited]);
    expect(exit.code).toBe(0);
    expect(released).toBe(1);

    const report = JSON.parse(out) as { settingsArg: string; fileExists: boolean; fileContent: string };
    expect(path.basename(report.settingsArg)).toMatch(/^delegate-[0-9a-f-]+\.json$/);
    expect(report.fileExists).toBe(true);
    const parsed = JSON.parse(report.fileContent) as {
      autoCompactEnabled: boolean;
      autoMemoryEnabled: boolean;
      env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: string };
    };
    expect(parsed.autoCompactEnabled).toBe(true);
    expect(parsed.autoMemoryEnabled).toBe(false);
    expect(parsed.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1');
    expect(fs.existsSync(report.settingsArg)).toBe(false);

    // 2) 租约获取返回 null 时抛 ACCOUNT_UNAVAILABLE 且立即清理刚写的 delegate-*.json
    expect(() => delegateLaunch.run(
      {
        sessionId: 'del-lease-null',
        accountId: 'acc1',
        taskId: 'task-2',
        acquire: () => null,
      },
      () => spawnFn(
        'claude',
        [scriptPath, '--settings', JSON.stringify({ permissions: { deny: [] } })],
        {
          cwd: tmpRoot,
          [claudeLaunch]: { sessionId: 'del-lease-null', account: { accountId: 'acc1', home: accountDir } },
        } as never,
      ),
    )).toThrow('Claude 账号配置不可用');
    expect(fs.readdirSync(runDir)).toEqual([]);

    // 3) 可执行文件不存在导致 spawn 失败时抛 ENGINE_UNAVAILABLE 且清理刚写的 delegate-*.json
    process.env.COSYEE_CLAUDE = path.join(tmpRoot, 'definitely-missing-claude-bin.exe');
    let failReleased = 0;
    expect(() => delegateLaunch.run(
      {
        sessionId: 'del-enoent',
        accountId: 'acc1',
        taskId: 'task-3',
        acquire: () => ({ release: () => { failReleased += 1; } }),
      },
      () => spawnFn(
        'claude',
        ['--settings', JSON.stringify({ permissions: { deny: [] } })],
        {
          cwd: tmpRoot,
          [claudeLaunch]: { sessionId: 'del-enoent', account: { accountId: 'acc1', home: accountDir } },
        } as never,
      ),
    )).toThrow();
    expect(failReleased).toBe(1);
    expect(fs.readdirSync(runDir)).toEqual([]);
  });

  it('localSpawn 主会话路径：pluginDir 返回目录时传 --plugin-dir，返回 null 或未提供时不传', async () => {
    const pluginPath = path.join(tmpRoot, 'claude-plugin');
    const runCase = async (sid: string, pluginDir?: () => string | null) => {
      const ctx = {
        accountId: 'acc1',
        engine: 'claude',
        init: {
          sessionId: sid,
          cwd: tmpRoot,
          claudePath: process.execPath,
          config: { model: 'sonnet', effort: 'low' },
          ...(pluginDir ? { pluginDir } : {}),
        },
      } as unknown as LocalDualContext;
      const spawnFn = localSpawn(makeOptions(), (id) => (id === sid ? ctx : undefined));
      const proc = spawnFn(
        'claude',
        [scriptPath, '--settings', JSON.stringify({ permissions: { deny: [] } })],
        {
          cwd: tmpRoot,
          [claudeLaunch]: { sessionId: sid, account: { accountId: 'acc1', home: accountDir } },
        } as never,
      );
      const [out, exit] = await Promise.all([readStdout(proc.child), proc.exited]);
      expect(exit.code).toBe(0);
      return JSON.parse(out) as { argv: string[] };
    };

    const withPlugin = await runCase('plugin-on', () => pluginPath);
    const flagIdx = withPlugin.argv.indexOf('--plugin-dir');
    expect(flagIdx).toBeGreaterThanOrEqual(0);
    expect(withPlugin.argv[flagIdx + 1]).toBe(pluginPath);

    const withNull = await runCase('plugin-null', () => null);
    expect(withNull.argv).not.toContain('--plugin-dir');

    const withOmitted = await runCase('plugin-none');
    expect(withOmitted.argv).not.toContain('--plugin-dir');
  });
});
