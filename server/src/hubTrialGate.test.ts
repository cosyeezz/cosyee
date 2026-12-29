import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { engineEnv } from './engine/runtime/process.js';
import { snippetEnv } from './exec.js';
import { parseTrial, stripTrialEnv, validateTrial } from '../../shared/src/hubTrialGate.js';

let tmp: string;
let root: string;
let workspace: string;
let userData: string;
const authToken = 'ab'.repeat(16);
const desktop = () => ({ dev: false, packaged: true, userData });
const config = () => ({ enabled: true, host: '127.0.0.1', authToken, dataRoot: root, workspace, engine: 'claude' });
const parse = (patch: Record<string, unknown>) => parseTrial(JSON.stringify({ ...config(), ...patch }), desktop());

beforeEach(() => {
  tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hub-gate-')));
  [root, workspace, userData] = ['data', 'work', 'regular'].map(name => {
    const dir = path.join(tmp, name);
    fs.mkdirSync(dir);
    return dir;
  });
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

it('正式桌面仅传单工作空间和单引擎，不在试用描述中复制凭据', () => {
  const { trial } = parse({});
  expect(trial).toEqual({ enabled: true, dataRoot: root, workspace, engine: 'claude' });
  expect(validateTrial(trial, { ...desktop(), host: '127.0.0.1', authToken })).toEqual(trial);
  for (const patch of [{ dev: true }, { packaged: false }]) {
    expect(() => parseTrial(JSON.stringify(config()), { ...desktop(), ...patch })).toThrow();
  }
  for (const text of ['', 'null', '{}', 'true', '[1]']) expect(() => parseTrial(text, desktop())).toThrow();
});

it('缺项、错误凭据、开放监听、多路径、多引擎或推送能力均拒绝', () => {
  for (const patch of [
    ...Object.keys(config()).map(key => ({ [key]: undefined })),
    { enabled: 'true' }, { enabled: false }, { host: 'localhost' }, { host: '0.0.0.0' },
    { authToken: 'a'.repeat(31) }, { authToken: 'x'.repeat(32) }, { workspace: [workspace, root] },
    { workspaces: [workspace] }, { workspace: '.' }, { engine: ['claude', 'codex'] }, { engine: '' },
    { mergeGit: true }, { dataRoot: 'relative' }, { dataRoot: path.join(tmp, 'missing') },
  ]) expect(() => parse(patch)).toThrow();
});

it('生产目录、父子目录、链接祖先、旧数据和工作空间重叠均拒绝', () => {
  const link = path.join(tmp, 'alias');
  const nested = path.join(userData, 'nested');
  fs.mkdirSync(nested);
  fs.symlinkSync(userData, link, 'junction');
  for (const dataRoot of [userData, nested, path.join(link, 'nested'), workspace, path.join(os.homedir(), '.cosyee')]) {
    expect(() => parse({ dataRoot })).toThrow();
  }
  expect(() => parseTrial(JSON.stringify(config()), { ...desktop(), userData: path.join(root, 'future') })).toThrow();
  const alias = path.join(tmp, 'alias-root');
  fs.symlinkSync(root, alias, 'junction');
  const future = path.join(alias, 'future');
  expect(() => parseTrial(JSON.stringify(config()), { ...desktop(), userData: future })).toThrow();
  fs.writeFileSync(path.join(root, 'state.json'), '{}');
  expect(() => parse({})).toThrow();
});

it('独立和桌面服务首个入口依赖在启动前清除试用配置', async () => {
  vi.stubEnv('COSYEE_HUB_TRIAL', 'test-only');
  try {
    await import('./stripTrialEnv.js');
    expect(process.env.COSYEE_HUB_TRIAL).toBeUndefined();
  } finally { vi.unstubAllEnvs(); }
});

it('引擎与片段环境最终合并后不能继承或重新注入试用配置', () => {
  vi.stubEnv('COSYEE_HUB_TRIAL', 'test-only');
  try {
    for (const build of [engineEnv, snippetEnv]) {
      expect(build().COSYEE_HUB_TRIAL).toBeUndefined();
      const env = build({ COSYEE_HUB_TRIAL: 'override', cosyee_hub_trial: 'alias', KEEP: 'ok' });
      expect(env.COSYEE_HUB_TRIAL).toBeUndefined();
      expect(env.cosyee_hub_trial).toBeUndefined();
      expect(env.KEEP).toBe('ok');
    }
    expect(process.env.COSYEE_HUB_TRIAL).toBe('test-only');
  } finally { vi.unstubAllEnvs(); }
});

it('子进程清除试用变量和大小写变体，不剥离开发标记', () => {
  const env = { COSYEE_HUB_TRIAL: 'x', cosyee_hub_trial_token: 'x', COSYEE_TRIAL_ROOT: 'x', COSYEE_DESKTOP_DEV: '1' };
  stripTrialEnv(env);
  expect(env).toEqual({ COSYEE_DESKTOP_DEV: '1' });
});
