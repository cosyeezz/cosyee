import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { PiBackend } from './delegate/piBackend.js';

it.each(['before', 'models', 'levels', 'sessions', 'settings', 'outside', 'normal'])('Pi 强刷 RPC 边界：%s', async phase => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-pi-rpc-'));
  const root = path.join(tmp, 'root');
  const dir = path.join(root, 'account');
  const other = path.join(tmp, 'outside');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(other);
  const sentinel = path.join(other, 'pi-capabilities.json');
  fs.writeFileSync(sentinel, '{}');
  vi.stubEnv('COSYEE_PI_ACCOUNTS_DIR', root);
  vi.stubEnv('COSYEE_HOME', tmp);
  const acct = { id: 'a', dir: phase === 'outside' ? other : dir, provider: 'prov', label: 'fake' };
  const be = new PiBackend({
    resolve: () => ({ rawPath: 'fake', cliJs: '/fake/cli.js', pkgRoot: null, installKind: 'npm' }),
    accounts: { active: () => acct, accountFor: () => acct, loggedIn: () => true },
    spawn: () => { throw Error('unexpected spawn'); },
  } as never);
  const swap = () => {
    fs.renameSync(dir, path.join(root, 'original'));
    fs.symlinkSync(other, dir, 'junction');
  };
  vi.spyOn(be as any, 'finishProc').mockImplementation(() => {});
  const spawn = vi.spyOn(be as any, 'spawnRpc').mockReturnValue({ async request(name: string) {
    if ((phase === 'models' && name === 'get_state') || (phase === 'levels' && name === 'get_available_thinking_levels')) swap();
    if (phase === 'settings' && name === 'get_available_thinking_levels') fs.linkSync(sentinel, path.join(dir, 'settings.json'));
    const model = { id: 'm', name: 'm', provider: 'prov', contextWindow: 200000 };
    return { success: true, data: { models: [model], model, levels: ['off'] } };
  } });
  const read = vi.spyOn(fs, 'readFileSync');
  try {
    if (phase === 'before') swap();
    if (phase === 'sessions') fs.symlinkSync(other, path.join(dir, 'sessions'), 'junction');
    const result = be.models({ cwd: tmp, refresh: true, accountId: 'a' });
    if (phase === 'normal') {
      expect((await result).models).toHaveLength(1);
      expect(fs.existsSync(path.join(dir, 'settings.json'))).toBe(true);
    } else {
      await expect(result).rejects.toThrow(/目录链接|文件链接|根目录/);
      if (['before', 'sessions', 'outside'].includes(phase)) expect(spawn).not.toHaveBeenCalled();
      if (phase === 'models') expect(read.mock.calls.some(([file]) => String(file) === path.join(dir, 'pi-capabilities.json'))).toBe(false);
    }
    expect(fs.readdirSync(other)).toEqual(['pi-capabilities.json']);
    expect(fs.readFileSync(sentinel, 'utf8')).toBe('{}');
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (fs.lstatSync(dir).isSymbolicLink()) fs.unlinkSync(dir);
    else if (phase === 'sessions') fs.unlinkSync(path.join(dir, 'sessions'));
    expect(path.dirname(tmp)).toBe(os.tmpdir());
    expect(path.basename(tmp)).toMatch(/^cosyee-pi-rpc-/);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
