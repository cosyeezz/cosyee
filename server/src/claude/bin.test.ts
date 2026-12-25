import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isolatedAccountsRoot } from '../accounts/isolated.js';
import { EngineFault } from '../engine/contract.js';
import { apiFlagEnv, claudeEnv, setBeforeClaudeEnv } from './bin.js';

describe('虚拟机独立目录总闸 (claudeEnv / apiFlagEnv)', () => {
  let prevHome: string | undefined;
  let tmp: string | undefined;

  afterEach(() => {
    setBeforeClaudeEnv(null);
    if (prevHome === undefined) delete process.env.COSYEE_HOME;
    else process.env.COSYEE_HOME = prevHome;
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
    tmp = undefined;
  });

  function setupIsolated() {
    prevHome = process.env.COSYEE_HOME;
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-bin-iso-'));
    process.env.COSYEE_HOME = tmp;
    const isoDir = path.join(isolatedAccountsRoot('claude'), 'iso1');
    fs.mkdirSync(isoDir, { recursive: true });
    fs.writeFileSync(path.join(isoDir, 'cosyee-api.json'), JSON.stringify({ baseUrl: 'http://127.0.0.1:9999', apiKey: 'sk-test', codebuddy: { accountId: 'cb1' } }));
    const localDir = path.join(tmp, 'accounts', 'local1');
    fs.mkdirSync(localDir, { recursive: true });
    return { isoDir, localDir };
  }

  it('claudeEnv 拒绝独立目录（含 apiDir / credDir），且在调钩子和读文件之前抛 ACCOUNT_UNAVAILABLE', () => {
    const { isoDir, localDir } = setupIsolated();
    fs.writeFileSync(path.join(localDir, 'cosyee-api.json'), JSON.stringify({ baseUrl: 'http://127.0.0.1:9999', apiKey: 'sk-local', codebuddy: { accountId: 'cb1' } }));
    const hook = vi.fn();
    setBeforeClaudeEnv(hook);

    for (const args of [[isoDir], [localDir, isoDir], [localDir, null, isoDir]] as const) {
      let caught: unknown;
      try {
        claudeEnv(...args);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(EngineFault);
      expect((caught as EngineFault).code).toBe('ACCOUNT_UNAVAILABLE');
      expect((caught as EngineFault).message).toContain('这个账号只能在虚拟机里使用');
    }
    expect(hook).not.toHaveBeenCalled();

    // 非独立目录照常执行并触发钩子
    const env = claudeEnv(localDir);
    expect(env.CLAUDE_CONFIG_DIR).toBe(localDir);
    expect(hook).toHaveBeenCalledTimes(1);
  });

  it('apiFlagEnv 拒绝独立目录，非独立目录照常工作', () => {
    const { isoDir, localDir } = setupIsolated();
    let caught: unknown;
    try {
      apiFlagEnv(isoDir);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(EngineFault);
    expect((caught as EngineFault).code).toBe('ACCOUNT_UNAVAILABLE');
    expect(apiFlagEnv(localDir)).toBeNull();
  });
});
