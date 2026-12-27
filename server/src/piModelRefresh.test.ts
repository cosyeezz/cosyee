import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { PiAccounts } from './accounts/pi.js';
import { FakeCli } from './engine/adapters/acp/fake.js';
import { createPiDriver } from './engine/adapters/pi/driver.js';
import { piPlacement } from './engine/host/piPlacement.js';

it.each(['before', 'models', 'levels', 'sessions', 'settings', 'outside', 'normal'])('Pi 强刷 RPC 边界：%s', async (phase) => {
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

  const accountDir = phase === 'outside' ? other : dir;
  const row = { id: 'a', label: 'fake', loggedIn: true, disabled: false };
  const ref = { id: 'a', dir: accountDir, provider: 'test', label: 'fake' };
  const source = {
    list: () => ({ installed: true, list: [row] }),
    loggedIn: () => true,
    isLoggingIn: () => false,
    accountFor: () => ref,
  } as unknown as PiAccounts;
  const placed = piPlacement('local', () => source, async () => { throw Error('no guest'); });

  const swap = () => {
    fs.renameSync(dir, path.join(root, 'original'));
    fs.symlinkSync(other, dir, 'junction');
  };

  const f = new FakeCli('pi');
  const spawn = vi.fn((command: string, args: readonly string[], o?: any) => f.ctx.spawn(command, args, o));
  f.intercept = (m, child) => {
    if (phase === 'models' && m.type === 'get_available_models') {
      swap();
      child.reply(m, { models: [{ id: 'one', name: 'one', provider: 'test', contextWindow: 200000 }] });
      return true;
    }
    if (phase === 'levels' && m.type === 'get_available_thinking_levels') {
      swap();
      child.reply(m, { levels: ['off'] });
      return true;
    }
    if (phase === 'settings' && m.type === 'get_available_thinking_levels') {
      fs.linkSync(sentinel, path.join(dir, 'settings.json'));
      child.reply(m, { levels: ['off'] });
      return true;
    }
    return false;
  };
  const driver = createPiDriver({
    ...f.ctx,
    cli: { command: process.execPath, args: ['fake-pi'] },
    spawn,
    host: {
      ...f.ctx.host,
      call: (op, payload, o) => placed.piAdapter.hostCall!(op, payload, { accountId: 'a', ...(o?.sessionId ? { sessionId: o.sessionId } : {}) }),
    },
  });
  const read = vi.spyOn(fs, 'readFileSync');
  try {
    if (phase === 'before') swap();
    if (phase === 'sessions') fs.symlinkSync(other, path.join(dir, 'sessions'), 'junction');
    const result = driver.models({ accountId: 'a', home: accountDir, env: { COSYEE_PI_PROVIDER: 'test' } }, { fresh: true });
    if (phase === 'normal') {
      expect((await result).length).toBeGreaterThan(0);
      expect(fs.existsSync(path.join(dir, 'settings.json'))).toBe(true);
    } else {
      await expect(result).rejects.toThrow(/目录链接|文件链接|根目录/);
      if (['before', 'sessions', 'outside'].includes(phase)) expect(spawn).not.toHaveBeenCalled();
      if (phase === 'models') expect(read.mock.calls.some(([file]) => String(file) === path.join(dir, 'pi-capabilities.json'))).toBe(false);
    }
    expect(fs.readdirSync(other)).toEqual(['pi-capabilities.json']);
    expect(fs.readFileSync(sentinel, 'utf8')).toBe('{}');
  } finally {
    await driver.dispose();
    f.cleanup();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (fs.lstatSync(dir).isSymbolicLink()) fs.unlinkSync(dir);
    else if (phase === 'sessions' && fs.existsSync(path.join(dir, 'sessions'))) fs.unlinkSync(path.join(dir, 'sessions'));
    expect(path.dirname(tmp)).toBe(os.tmpdir());
    expect(path.basename(tmp)).toMatch(/^cosyee-pi-rpc-/);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
