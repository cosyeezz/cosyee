import { describe, expect, it, vi } from 'vitest';
import { createPiAdapter } from './components/pi.js';
import type { PiInfo } from './delegate/pi.js';
import { PI_NPM_LATEST_URL, PiCli, type PiCliOptions } from './delegate/piCli.js';
import { HttpError } from './workspaces.js';

const NPM_INFO: PiInfo = { rawPath: '/g/pi', cliJs: '/g/node_modules/@earendil-works/pi-coding-agent/dist/cli.js', pkgRoot: '/g/node_modules/@earendil-works/pi-coding-agent', installKind: 'npm' };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function make(o: Partial<PiCliOptions> & { info?: PiInfo | null; version?: string | null } = {}) {
  let info = o.info === undefined ? NPM_INFO : o.info;
  let version = o.version === undefined ? '1.4.0' : o.version;
  const runCommand = vi.fn(async (_cmd: string, _args: string[], opts: any) => {
    opts.onLine?.('added 1 package token=sk-secret-should-hide');
    info = NPM_INFO;
    version = '1.7.0';
    return { code: 0, stdout: '', stderr: '' };
  });
  const fetch = vi.fn(async (url: string) => {
    expect(url).toBe(PI_NPM_LATEST_URL);
    return jsonResponse({ version: '1.7.0' });
  });
  const onUpdated = vi.fn();
  const onChanged = vi.fn();
  const cli = new PiCli({
    resolvePi: () => info,
    env: () => ({ PATH: '/bin' }),
    runCommand: runCommand as any,
    fetch: fetch as any,
    findNpm: () => '/abs/npm',
    version: () => version,
    processes: () => 2,
    platform: 'linux',
    onUpdated,
    onChanged,
    ...o,
  });
  return { cli, runCommand, fetch, onUpdated, onChanged };
}

describe('PiCli', () => {
  it('status：版本读自包，检查后给出可升级', async () => {
    const { cli } = make();
    const s0 = await cli.status();
    expect(s0).toMatchObject({ installed: true, custom: false, installKind: 'npm', version: '1.4.0', latest: null, updateAvailable: false, processes: 2, busy: 2, job: null });
    const s1 = await cli.check();
    expect(s1).toMatchObject({ latest: '1.7.0', updateAvailable: true, checkError: null });
    expect(s1.checkedAt).toBeGreaterThan(0);
  });

  it('check：网络失败 / 版本号无效 记错误', async () => {
    const bad = make({ fetch: vi.fn(async () => { throw new Error('offline'); }) as any });
    expect((await bad.cli.check()).checkError).toMatch(/^检查最新版本失败/);
    const weird = make({ fetch: vi.fn(async () => jsonResponse({ version: 'latest' })) as any });
    expect((await weird.cli.check()).checkError).toBe('官方版本信息版本号格式无效');
  });

  it('restoreCheck 只在没检查过时生效', async () => {
    const { cli } = make();
    cli.restoreCheck('1.5.0', 100);
    expect((await cli.status()).latest).toBe('1.5.0');
    cli.restoreCheck('1.6.0', 200);
    expect((await cli.status()).latest).toBe('1.5.0');
  });

  it('升级：用 npm 绝对路径 install -g，完成后回调；日志脱敏', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const base = make();
    const inner = base.runCommand.getMockImplementation()!;
    base.runCommand.mockImplementation(async (cmd, args, opts) => {
      await gate;
      return inner(cmd, args, opts);
    });
    const { cli, runCommand, onUpdated, onChanged } = base;
    const s = await cli.update();
    expect(s.job).toEqual({ kind: 'update', state: 'running', error: null });
    await expect(cli.update()).rejects.toMatchObject({ status: 409 });
    release();
    await cli.waitForJob();
    expect(runCommand).toHaveBeenCalledWith('/abs/npm', ['install', '-g', '@earendil-works/pi-coding-agent@latest'], expect.anything());
    expect((await cli.status()).job).toBeNull();
    expect((await cli.status()).version).toBe('1.7.0');
    expect(onUpdated).toHaveBeenCalledTimes(1);
    expect(onChanged).toHaveBeenCalled();
    const { lines } = cli.log();
    expect(lines[0]).toBe('开始升级 Pi…');
    expect(lines.join('\n')).not.toContain('sk-secret-should-hide');
    expect(lines.at(-1)).toBe('完成，当前版本：1.7.0');
  });

  it('没装时安装', async () => {
    const { cli } = make({ info: null });
    expect((await cli.status()).installed).toBe(false);
    expect((await cli.update()).job?.kind).toBe('install');
    await cli.waitForJob();
    expect((await cli.status()).installed).toBe(true);
  });

  it('自定义程序 / 非 npm 安装不支持自动升级', async () => {
    const custom = make({ env: () => ({ COSYEE_PI: '/x/pi' }) });
    expect((await custom.cli.status()).custom).toBe(true);
    await expect(custom.cli.update()).rejects.toBeInstanceOf(HttpError);
    const other = make({ info: { ...NPM_INFO, installKind: 'other' } });
    await expect(other.cli.update()).rejects.toThrow('不是通过 npm 安装的');
  });

  it('npm 找不到 / 退出码非零：任务失败带原因', async () => {
    const noNpm = make({ findNpm: () => null });
    await noNpm.cli.update();
    await noNpm.cli.waitForJob();
    expect((await noNpm.cli.status()).job).toMatchObject({ state: 'failed', error: expect.stringContaining('找不到 npm') });
    const fail = make({ runCommand: vi.fn(async () => ({ code: 1, stdout: '', stderr: 'npm ERR! EACCES\n' })) as any });
    await fail.cli.update();
    await fail.cli.waitForJob();
    expect((await fail.cli.status()).job?.error).toBe('升级失败（退出码 1）: npm ERR! EACCES');
    expect(fail.onUpdated).not.toHaveBeenCalled();
  });

  it('组件适配器：info / check / update / log', async () => {
    const { cli } = make();
    const a = createPiAdapter(cli);
    expect(a.id).toBe('pi');
    expect(a.installable).toBe(true);
    expect(await a.info()).toMatchObject({ installed: true, version: '1.4.0', busy: 2 });
    await a.check();
    expect((await a.info()).updateAvailable).toBe(true);
    await a.update();
    expect((await a.info()).version).toBe('1.7.0');
    expect(a.log!(0).lines.length).toBeGreaterThan(0);

    const fail = make({ runCommand: vi.fn(async () => ({ code: 2, stdout: '', stderr: 'boom' })) as any });
    await expect(createPiAdapter(fail.cli).update()).rejects.toThrow('升级失败（退出码 2）: boom');
    const offline = make({ fetch: vi.fn(async () => { throw new Error('offline'); }) as any });
    await expect(createPiAdapter(offline.cli).check()).rejects.toThrow('检查最新版本失败');
  });
});
