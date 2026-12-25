// 应用外安装、卸载、替换 CLI 后，只看文件就能发现；全程不启动进程。
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DELEGATE_BACKEND_IDS } from '@cosyee/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearBinLookupCache } from '../../cli/process.js';
import { fakeAdapter } from '../runtime/fake-adapter.js';
import { createHostTestRegistry } from '../runtime/testing.js';
import { cliFiles, CliFileWatch } from './cliFiles.js';

const spawned = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async importOriginal => {
  const real = await importOriginal<typeof import('node:child_process')>();
  const guard = (name: string) => (...args: unknown[]) => { spawned(name, args[0]); throw Error('不应启动进程'); };
  return { ...real, ...Object.fromEntries(['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']
    .map(name => [name, guard(name)])) };
});

const exe = process.platform === 'win32' ? '.exe' : '';
let dir: string;
beforeEach(() => {
  spawned.mockClear();
  clearBinLookupCache();
  dir = mkdtempSync(path.join(tmpdir(), 'cosyee-clifiles-'));
  for (const key of ['APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'HOME', 'npm_config_prefix']) vi.stubEnv(key, dir);
  for (const key of ['CLAUDE', 'AGY', 'CODEX', 'CODEBUDDY', 'DSH', 'PI', 'KIROCLI']) vi.stubEnv(`COSYEE_${key}`, undefined);
  vi.stubEnv('CODEX_INSTALL_DIR', undefined);
  vi.stubEnv('PATH', path.join(dir, 'bin'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

/** 每个 CLI 的安装内容：相对路径 → 内容；第一项是决定版本的文件 */
const layout: Record<string, Record<string, string>> = {
  claude: { [`bin/claude${exe}`]: 'x' },
  agy: { [`bin/agy${exe}`]: 'x' },
  codex: { [`bin/codex${exe}`]: 'x' },
  codebuddy: { [`bin/codebuddy${exe}`]: 'x' },
  pi: { [`bin/pi${exe}`]: 'x' },
  kirocli: { [`bin/kiro-cli${exe}`]: 'x' },
  dsh: {
    'dsh/package.json': '{"name":"@deepseek-ai/dsh","version":"1.0.0"}',
    'dsh/lib/bin.js': 'x',
  },
};
const install = (id: string) => {
  for (const [file, text] of Object.entries(layout[id]!)) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), text);
  }
  if (id === 'dsh') vi.stubEnv('COSYEE_DSH', path.join(dir, 'dsh'));
};

describe.each(DELEGATE_BACKEND_IDS)('%s', id => {
  it('装上、替换、卸载各发现一次，没变化时不回调，也不启动 CLI', () => {
    const main = path.join(dir, Object.keys(layout[id]!)[0]!);
    const changed = vi.fn();
    const watch = new CliFileWatch(changed);
    watch.accept(id);
    watch.check(id);
    expect(cliFiles(id)).toEqual([]);
    expect(changed).not.toHaveBeenCalled();

    install(id);
    watch.check(id);
    watch.check(id);
    expect(cliFiles(id)).toContain(main);
    expect(changed.mock.calls).toEqual([[id]]);

    // 大小不同
    writeFileSync(main, `${layout[id]![Object.keys(layout[id]!)[0]!]} `);
    watch.check(id);
    watch.check(id);
    expect(changed).toHaveBeenCalledTimes(2);
    // 大小相同，只有修改时间不同
    const at = new Date(statSync(main).mtimeMs + 60_000);
    utimesSync(main, at, at);
    watch.check(id);
    expect(changed).toHaveBeenCalledTimes(3);

    rmSync(main);
    watch.check(id);
    watch.check(id);
    expect(changed).toHaveBeenCalledTimes(4);
    expect(spawned).not.toHaveBeenCalled();
  });
});

it('首次核对只记录；确认过的文件不再算变化；回调里再次查询不会重复触发', () => {
  let files = [path.join(dir, 'a')];
  writeFileSync(files[0]!, '1');
  const watch: CliFileWatch = new CliFileWatch(id => { changed(id); watch.check(id); }, () => files);
  const changed = vi.fn();
  watch.check('claude');
  expect(changed).not.toHaveBeenCalled();
  writeFileSync(files[0]!, '22');
  watch.accept('claude');
  watch.check('claude');
  expect(changed).not.toHaveBeenCalled();
  files = [];
  watch.check('claude');
  expect(changed).toHaveBeenCalledOnce();
});

it('打开会话的探测结果交给宿主；目录查询不清掉已探测到的能力限制', async () => {
  const f = fakeAdapter();
  const onProbe = vi.fn();
  const registry = createHostTestRegistry([{ ...f.adapter,
    async createDriver(ctx) {
      return { ...await f.adapter.createDriver(ctx),
        probe: async () => ({ available: true, cliVersion: '2.0.0', disabled: { effort: '版本过低' } }) };
    },
  }], { installed: () => ({ available: true }), onProbe });
  try {
    const engine = await registry.get(f.adapter.type);
    const effort = async () => (await engine.describe()).capabilities.find(c => c.id === 'effort')?.disabledReason;
    const before = await effort();
    expect(onProbe).not.toHaveBeenCalled();
    const session = await engine.open({ cwd: f.cwd });
    expect(onProbe).toHaveBeenCalledWith(f.adapter.type, expect.objectContaining({ cliVersion: '2.0.0' }));
    expect(before).not.toBe('版本过低');
    expect(await effort()).toBe('版本过低');
    expect(engine.has('effort')).toBe(false);
    await session.close();
  } finally { await registry.dispose(); }
});
