import { afterEach, describe, expect, it, vi } from 'vitest';
import { codebuddyAcpSpawnEnv } from '../../accounts/codebuddy.js';
import { codebuddyVersionProbeEnv } from '../../delegate/codebuddy.js';
import { CodeBuddyCli } from '../../delegate/codebuddyCli.js';
import { resetProxyEnvForTest } from '../../proxy/env.js';
import { resetProxyRuntimeForTest, setProxyRuntime } from '../../proxy/runtime.js';
import { withDirectScope } from './directScope.js';
import { localSpawn } from './localProcess.js';
import type { LocalDualOptions } from './localTypes.js';

afterEach(() => {
  resetProxyRuntimeForTest();
  resetProxyEnvForTest();
});

const SAMPLE_BASE_ENV: NodeJS.ProcessEnv = {
  No_Proxy: '*',
  no_proxy: '.tencent.com',
  WorkBuddy_Proxy_Source: 'system',
  HTTPS_PROXY: 'http://old',
};

function makeLocalSpawn() {
  const opts = {
    accounts: {} as LocalDualOptions['accounts'],
    codexAccounts: {} as LocalDualOptions['codexAccounts'],
  } as LocalDualOptions;
  return localSpawn(opts, () => undefined, undefined, 'codebuddy');
}

async function captureSpawnEnv(spawnFn: ReturnType<typeof makeLocalSpawn>, extraEnv?: NodeJS.ProcessEnv): Promise<Record<string, string>> {
  const proc = spawnFn(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(process.env))'], {
    cwd: process.cwd(),
    env: extraEnv,
  });
  let out = '';
  proc.child.stdout?.on('data', (chunk: Buffer | string) => { out += chunk.toString(); });
  await proc.exited;
  return JSON.parse(out) as Record<string, string>;
}

describe('CodeBuddy 网关域名规则与新引擎启动环境', () => {
  it('登录/探测环境（codebuddyAcpSpawnEnv）与版本探测环境（codebuddyVersionProbeEnv）在代理开/直连开/代理关三种状态下符合规则', () => {
    for (const build of [codebuddyAcpSpawnEnv, codebuddyVersionProbeEnv]) {
      // 1. 代理开：走本地网关，只保留默认本地域名例外，剔除用户域名与 WORKBUDDY_PROXY_SOURCE
      setProxyRuntime({ mode: 'kernel', gatewayPort: 3128, directDomains: ['localhost', '.local', '.ts.net', 'tencent.com'], directBackends: [] });
      const onEnv = build({ ...SAMPLE_BASE_ENV });
      expect(onEnv.HTTPS_PROXY).toBe('http://127.0.0.1:3128');
      expect(onEnv.NO_PROXY).toBe(onEnv.no_proxy);
      expect(onEnv.NO_PROXY?.split(',')).toEqual(expect.arrayContaining(['localhost', '.local', '.ts.net']));
      expect(onEnv.NO_PROXY).not.toContain('tencent.com');
      expect(onEnv.WorkBuddy_Proxy_Source).toBeUndefined();
      expect(onEnv.No_Proxy).toBeUndefined();

      // 2. 直连开：登录/版本探测非委派直连，仍遵循网关域名规则
      setProxyRuntime({ mode: 'kernel', gatewayPort: 3128, directDomains: ['localhost', '.local', '.ts.net', 'tencent.com'], directBackends: ['codebuddy'] });
      const directEnv = build({ ...SAMPLE_BASE_ENV });
      expect(directEnv.HTTPS_PROXY).toBe('http://127.0.0.1:3128');
      expect(directEnv.NO_PROXY).not.toContain('tencent.com');
      expect(directEnv.WorkBuddy_Proxy_Source).toBeUndefined();

      // 3. 代理关：不改写原环境
      setProxyRuntime({ mode: 'off', gatewayPort: null, directBackends: [] });
      const offEnv = build({ ...SAMPLE_BASE_ENV });
      expect(offEnv.HTTPS_PROXY).toBe('http://old');
      expect(offEnv.WorkBuddy_Proxy_Source).toBe('system');
    }
  });

  it('CodeBuddyCli 版本探测（runCommand）在代理开/直连开/代理关三种状态下应用网关域名规则', async () => {
    const seenEnvs: NodeJS.ProcessEnv[] = [];
    const runCommand = vi.fn(async (_cmd: string, _args: string[], opts: { env?: NodeJS.ProcessEnv }) => {
      seenEnvs.push({ ...opts.env });
      return { code: 0, stdout: '2.187.0\n', stderr: '' };
    });

    const cases: Array<{ name: string; rt: Parameters<typeof setProxyRuntime>[0] }> = [
      { name: '代理开', rt: { mode: 'kernel', gatewayPort: 3128, directDomains: ['localhost', '.local', '.ts.net', 'tencent.com'], directBackends: [] } },
      { name: '直连开', rt: { mode: 'kernel', gatewayPort: 3128, directDomains: ['localhost', '.local', '.ts.net', 'tencent.com'], directBackends: ['codebuddy'] } },
      { name: '代理关', rt: { mode: 'off', gatewayPort: null, directBackends: [] } },
    ];

    for (const c of cases) {
      setProxyRuntime(c.rt);
      const cli = new CodeBuddyCli({
        resolveCodeBuddy: () => ({ execPath: '/fake/codebuddy', rawPath: '/fake/codebuddy', installKind: 'standalone' }),
        statFile: () => ({ mtimeMs: 1, size: 100 }),
        env: () => ({ ...SAMPLE_BASE_ENV }),
        runCommand,
      });
      try {
        await cli.status();
        await vi.waitFor(() => expect(cli.cachedVersion()).toBe('2.187.0'));
      } finally {
        cli.dispose();
      }
    }

    expect(seenEnvs).toHaveLength(3);
    // 代理开
    expect(seenEnvs[0].HTTPS_PROXY).toBe('http://127.0.0.1:3128');
    expect(seenEnvs[0].NO_PROXY).not.toContain('tencent.com');
    expect(seenEnvs[0].WorkBuddy_Proxy_Source).toBeUndefined();
    // 直连开（版本探测仍走网关规则）
    expect(seenEnvs[1].HTTPS_PROXY).toBe('http://127.0.0.1:3128');
    expect(seenEnvs[1].NO_PROXY).not.toContain('tencent.com');
    // 代理关
    expect(seenEnvs[2].HTTPS_PROXY).toBe('http://old');
    expect(seenEnvs[2].WorkBuddy_Proxy_Source).toBe('system');
  });

  it('新引擎 localSpawn（账号测试/委派）在代理开/直连开/代理关三种状态下的启动环境', async () => {
    const spawnFn = makeLocalSpawn();

    // 1. 代理开：只绕过默认本地域名，剥离用户域名与 WORKBUDDY_PROXY_SOURCE
    setProxyRuntime({ mode: 'kernel', gatewayPort: 3128, directDomains: ['localhost', '.local', '.ts.net', 'tencent.com'], directBackends: [] });
    const envOn = await captureSpawnEnv(spawnFn, SAMPLE_BASE_ENV);
    const noProxyOn = envOn.NO_PROXY ?? envOn.no_proxy ?? '';
    expect(envOn.HTTPS_PROXY ?? envOn.https_proxy).toBe('http://127.0.0.1:3128');
    expect(noProxyOn.split(',')).toEqual(expect.arrayContaining(['localhost', '.local', '.ts.net']));
    expect(noProxyOn).not.toContain('tencent.com');
    expect(envOn.WorkBuddy_Proxy_Source ?? envOn.WORKBUDDY_PROXY_SOURCE).toBeUndefined();
    expect(envOn.No_Proxy).toBeUndefined();

    // 2. 直连开（委派/一次性测试上下文 + directBackends 含 codebuddy）：不继承任何代理环境
    setProxyRuntime({ mode: 'kernel', gatewayPort: 3128, directDomains: ['localhost', '.local', '.ts.net', 'tencent.com'], directBackends: ['codebuddy'] });
    const envDirect = await withDirectScope({ origin: 'delegate' }, () => captureSpawnEnv(spawnFn, SAMPLE_BASE_ENV));
    const proxyKeys = Object.keys(envDirect).filter((k) => /_proxy$|^JAVA_TOOL_OPTIONS$|^GIT_SSH_COMMAND$/i.test(k));
    expect(proxyKeys).toEqual([]);

    // 3. 代理关：不注入 127.0.0.1 代理地址
    setProxyRuntime({ mode: 'off', gatewayPort: null, directBackends: [] });
    const envOff = await captureSpawnEnv(spawnFn, { WorkBuddy_Proxy_Source: 'system' });
    expect(envOff.HTTPS_PROXY ?? '').not.toContain('127.0.0.1:3128');
    expect(envOff.WorkBuddy_Proxy_Source).toBe('system');
  });

  it('网关未就绪时阻断新引擎 CodeBuddy 启动，就绪后直连委派不继承代理环境（迁自 acpFlavor.test.ts）', async () => {
    const spawnFn = makeLocalSpawn();
    for (const directBackends of [[], ['codebuddy' as const]]) {
      setProxyRuntime({ mode: 'kernel', gatewayPort: null, directBackends });
      expect(() => spawnFn(process.execPath, ['-e', 'process.exit(0)'], { cwd: process.cwd() })).toThrow('代理未就绪');
    }
    setProxyRuntime({ mode: 'kernel', gatewayPort: 3128, directBackends: ['codebuddy'] });
    const env = await withDirectScope({ origin: 'delegate' }, () => captureSpawnEnv(spawnFn, { No_Proxy: '*', HTTPS_PROXY: 'http://old' }));
    expect(Object.keys(env).filter((k) => /_proxy$|^JAVA_TOOL_OPTIONS$|^GIT_SSH_COMMAND$/i.test(k))).toEqual([]);
  });

  it('新引擎 CodeBuddy 启动后切换网关会回收旧进程（迁自 acpFlavor.test.ts）', async () => {
    const spawnFn = makeLocalSpawn();
    setProxyRuntime({ mode: 'kernel', gatewayPort: 3128, directDomains: ['localhost', '.local', '.ts.net', 'tencent.com'], directBackends: [] });
    const proc = spawnFn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { cwd: process.cwd() });
    try {
      // 切换网关端口触发 watchProxyChild 回收旧进程
      setProxyRuntime({ gatewayPort: null });
      const exited = await Promise.race([
        proc.exited.then(() => true),
        new Promise<boolean>((r) => setTimeout(() => r(false), 5000)),
      ]);
      expect(exited).toBe(true);
    } finally {
      await proc.stop();
    }
  });
});
