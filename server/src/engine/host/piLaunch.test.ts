import { piModelProbe } from '../adapters/pi/probe.js';
import { expect, it } from 'vitest';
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
