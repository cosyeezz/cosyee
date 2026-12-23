import { piModelProbe } from '../adapters/pi/probe.js';
import { afterEach, expect, it, vi } from 'vitest';
import { piEnvironment } from './piLaunch.js';

const command = process.execPath;
const cwd = process.cwd();
const owner = (id: string) => id === 'sid' ? { accountId: 'pi-a', cwd } : undefined;
const site = (id: string) => id === 'pi-a' ? { dir: cwd, command, args: ['pi.js'] } : undefined;
const args = ['pi.js', '--mode', 'rpc'];
const env = { COSYEE_SESSION_ID: 'sid', COSYEE_PI_PIPE: 'pipe', PI_CODING_AGENT_DIR: cwd };

it('resolves Pi from live ownership without forwarding unrelated credentials', () => {
  const result = piEnvironment(site, owner, command, args, { cwd, env: { ...env, OPENAI_API_KEY: 'fake' } });
  expect(result).toMatchObject(env);
  expect(result).not.toHaveProperty('OPENAI_API_KEY');
  expect(result).not.toHaveProperty('CODEX_HOME');
});

it('核对归属后，子进程用发起会话、任务号和浏览器标识', () => {
  const identity = { COSYEE_TASK_ID: 'dlg_1', COSYEE_BROWSER_CALLER: 'dlg_1' };
  const result = piEnvironment(site, owner, command, args, { cwd, env: { ...env, ...identity, COSYEE_PI_PARENT_SESSION: 'parent' } });
  expect(result).toMatchObject({ ...identity, COSYEE_SESSION_ID: 'parent' });
  expect(result).not.toHaveProperty('COSYEE_PI_PARENT_SESSION');
});

afterEach(() => vi.unstubAllEnvs());
it('保留代理与用户目录，不带入服务端的密钥和内部变量', () => {
  const kept = { HTTPS_PROXY: 'http://127.0.0.1:1', NODE_USE_ENV_PROXY: '1', USERPROFILE: cwd, APPDATA: cwd };
  const dropped = { ANTHROPIC_API_KEY: 'fake', COSYEE_AGENT_TOKEN: 'fake', CODEX_HOME: cwd, COSYEE_PI_PROVIDER: 'old' };
  for (const [key, value] of Object.entries({ ...kept, ...dropped })) vi.stubEnv(key, value);
  const result = piEnvironment(site, owner, command, args, { cwd, env });
  expect(result).toMatchObject({ ...kept, ...env });
  for (const key of Object.keys(dropped)) expect(result).not.toHaveProperty(key);
});

it.each([{ COSYEE_SESSION_ID: 'old' }, { PI_CODING_AGENT_DIR: cwd + '-other' },
  { CODEX_HOME: cwd }, { COSYEE_PI_PIPE: '' }])('rejects stale or ambiguous Pi identity %o', extra => {
  expect(() => piEnvironment(site, owner, command, args, { cwd, env: { ...env, ...extra } })).toThrow();
});

it('rechecks account, executable and cwd at launch', () => {
  expect(() => piEnvironment(() => undefined, owner, command, args, { cwd, env })).toThrow();
  expect(() => piEnvironment(site, owner, command + 'x', args, { cwd, env })).toThrow();
  expect(() => piEnvironment(site, owner, command, args.slice(1), { cwd, env })).toThrow();
  expect(() => piEnvironment(site, owner, command, args, { cwd: cwd + 'x', env })).toThrow();
});

it('does not accept string markers, mixed probe ids or revoked accounts', () => {
  const launch = (values: typeof env) => piEnvironment(site, undefined, command, args, { cwd, env: values });
  const probe = { sessionId: 'sid', cwd, accountId: 'pi-a' };
  expect(() => launch(Object.assign({}, env, { piModelProbe: JSON.stringify(probe) }))).toThrow();
  for (const extra of [{ sessionId: 'wrong' }, { accountId: 'missing' }, { cwd: cwd + 'x' }]) {
    expect(() => launch({ ...env, [piModelProbe]: { ...probe, ...extra } } as typeof env)).toThrow();
  }
  const result = launch({ ...env, [piModelProbe]: probe } as typeof env);
  expect(Object.getOwnPropertySymbols(result)).toEqual([]);
});
