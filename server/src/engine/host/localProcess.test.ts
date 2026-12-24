import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { isolatedAccountsRoot } from '../../accounts/isolated.js';
import { claudeLaunch } from '../adapters/claude/cli.js';
import { EngineFault } from '../contract.js';
import { acpEnvironment, localSpawn } from './localProcess.js';

let prevHome: string | undefined;
let tmp: string | undefined;

afterEach(() => {
  if (prevHome === undefined) delete process.env.COSYEE_HOME;
  else process.env.COSYEE_HOME = prevHome;
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  tmp = undefined;
});

it('四家本机驱动只继承系统环境，覆盖和删除忽略变量名大小写', () => {
  const base = {
    Path: 'bin', TEMP: 'scratch', Home: 'old', USERPROFILE: 'old',
    cOsYeE_aGeNt_ToKeN: 'fake', CODEX_HOME: 'other', ANTHROPIC_BASE_URL: 'other',
    OPENAI_API_KEY: 'fake', AWS_SESSION_TOKEN: 'fake', PI_CODING_AGENT_DIR: 'other',
    Kiro_Api_Key: 'other', CODEBUDDY_CONFIG_DIR: 'other', AGY_HOME: 'other', DSH_HOME: 'other',
  };
  expect(acpEnvironment(base, { HOME: 'current', userprofile: undefined, KIRO_API_KEY: 'selected' }))
    .toEqual({ Path: 'bin', TEMP: 'scratch', HOME: 'current', KIRO_API_KEY: 'selected' });
  expect(base.Home).toBe('old');
  expect(base.Kiro_Api_Key).toBe('other');
});

it('localSpawn 的 claude 分支拒绝独立目录，直接抛 ACCOUNT_UNAVAILABLE 且不启动进程', () => {
  prevHome = process.env.COSYEE_HOME;
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-localproc-iso-'));
  process.env.COSYEE_HOME = tmp;
  const isoDir = path.join(isolatedAccountsRoot('claude'), 'iso1');
  fs.mkdirSync(isoDir, { recursive: true });

  const spawnFn = localSpawn(
    {
      accounts: {
        dirFor: (id: string) => (id === 'iso1' ? isoDir : undefined),
        listAsync: async () => ({ list: [], login: null }),
        activeId: () => '',
        subagentClaudeId: () => '',
        sessionAccountState: (id: string) => ({ id, missing: false }),
        resolveApi: () => null,
      },
      codexAccounts: { list: () => ({ list: [], login: null, installed: false }), accountFor: () => null },
      createAppTools: (() => ({})) as never,
    },
    () => undefined,
  );

  let caught: unknown;
  try {
    spawnFn('claude', ['--version'], {
      cwd: tmp,
      [claudeLaunch]: { account: { accountId: 'iso1', home: isoDir } },
    } as never);
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(EngineFault);
  expect((caught as EngineFault).code).toBe('ACCOUNT_UNAVAILABLE');
  expect((caught as EngineFault).message).toContain('这个账号只能在虚拟机里使用');
});

it('localSpawn 拒绝用独立目录启动本机 agy', () => {
  prevHome = process.env.COSYEE_HOME;
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-localproc-agy-'));
  process.env.COSYEE_HOME = tmp;
  const dir = path.join(isolatedAccountsRoot('agy'), 'aaaa1111');
  fs.mkdirSync(dir, { recursive: true });
  const spawnFn = localSpawn({ accounts: {}, codexAccounts: {}, createAppTools: () => ({}) } as never, () => undefined, undefined, 'agy');
  expect(() => spawnFn('agy', ['acp', '--gemini-dir', path.dirname(dir), '--app-data-dir', 'aaaa1111'], { cwd: tmp } as never))
    .toThrow('只能在虚拟机里使用');
});

it('localSpawn 拒绝用独立目录启动本机 kiro-cli，本机账号目录照常放行', () => {
  prevHome = process.env.COSYEE_HOME;
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-localproc-kiro-'));
  process.env.COSYEE_HOME = tmp;
  const dir = path.join(isolatedAccountsRoot('kirocli'), 'aaaa1111');
  fs.mkdirSync(dir, { recursive: true });
  const spawnFn = localSpawn({ accounts: {}, codexAccounts: {}, createAppTools: () => ({}) } as never, () => undefined, undefined, 'kirocli');
  const command = path.join(tmp, 'missing-kiro-cli');
  const run = (home: string) => spawnFn(command, ['whoami'], { cwd: tmp, env: { KIRO_HOME: home } } as never);
  expect(() => run(dir)).toThrow('只能在虚拟机里使用');
  // 程序不存在，只看有没有越过目录检查
  let proc: { on?: (event: string, cb: () => void) => void } | undefined;
  expect(() => { proc = run(path.join(tmp!, 'accounts', 'aaaa1111')) as never; }).not.toThrow('只能在虚拟机里使用');
  proc?.on?.('error', () => {});
});
