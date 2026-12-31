import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createHubRuntimeHost } from './hub/runtimeHost.js';

vi.mock('./server.js', () => ({ startServer: vi.fn() }));

it('隔离试用接受无合并端的运行宿主，拒绝缺失身份回查或带合并属性的宿主', async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'cosyee-trial-'));
  const dataRoot = join(dir, 'data'), workspace = join(dir, 'workspace');
  const previousPort = Object.getOwnPropertyDescriptor(process, 'parentPort');
  try {
    mkdirSync(dataRoot); mkdirSync(workspace);
    vi.stubEnv('COSYEE_HOME', dataRoot);
    vi.stubEnv('COSYEE_DESKTOP_DEV', '0');
    Object.defineProperty(process, 'parentPort', { configurable: true, value: { on: vi.fn() } });
    const { trialOptions } = await import('./desktop-entry.js');
    const msg = { type: 'init' as const, token: 'a'.repeat(32), host: '127.0.0.1', port: 0, webDist: '',
      packaged: true, regularUserData: join(dir, 'regular'), trial: { enabled: true, engine: 'claude', dataRoot, workspace } };
    const execution = { original: () => undefined, current: () => undefined, grant: () => undefined,
      child: () => undefined, resource: () => undefined, perform: () => null };
    const assignments = { execution, invocation: () => undefined, permits: () => false,
      inspect: () => 'unknown' as const, async submit() {} };
    const prepareTask = vi.fn(async () => false);
    const host = createHubRuntimeHost({ databasePath: join(dataRoot, 'hub.db'), assignments, prepareTask, report() {},
      gate: { authorize: () => undefined }, runners: () => ({ resolve: () => ({ kind: 'denied' }) }),
      authority: { grants: () => [], inspect: () => undefined, registered: () => undefined, isolatedFrom: () => false },
      front: { answer: async () => 'unknown', inspect: async () => 'unknown' },
      evidence: { ...execution, git: join(dir, 'git'), grantFor: () => undefined, probe: () => undefined },
    });
    expect(host.assignments).toBe(assignments);
    expect(host.prepareTask).toBe(prepareTask);
    expect(prepareTask).not.toHaveBeenCalled();
    expect('mergeGit' in host).toBe(false);
    expect(trialOptions(msg, () => host).hub).toBe(host);
    expect(() => trialOptions(msg)).toThrow('宿主未就绪');
    for (const extra of [{ mergeGit: undefined }, { executionHost: undefined }, { executionHost: { resolve: true } }]) {
      expect(() => trialOptions(msg, () => ({ ...host, ...extra }) as typeof host)).toThrow('宿主配置无效');
    }
  } finally {
    if (previousPort) Object.defineProperty(process, 'parentPort', previousPort);
    else Reflect.deleteProperty(process, 'parentPort');
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});
