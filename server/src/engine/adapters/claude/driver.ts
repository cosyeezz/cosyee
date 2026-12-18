import { fault, type DriverAccount, type DriverContext, type DriverEvent, type DriverStart,
  type EngineDriver, type ResolvedResources } from '../../contract.js';
import { execute, resolveCli } from './cli.js';
import { ClaudeSession, type ClaudeIdleOptions } from './session.js';

const empty: ResolvedResources = { revision: '', tools: { only: [] }, skills: [], mcp: [], cosyeeTools: [] };

/** engine-host 与宿主使用同一个入口。每个驱动只定位一次。 */
export async function createDriver(ctx: DriverContext, idle?: ClaudeIdleOptions): Promise<EngineDriver> {
  return createClaudeDriver(ctx.cli ? ctx : { ...ctx, cli: await resolveCli(ctx.platform) }, idle);
}

export function createClaudeDriver(ctx: DriverContext, idle?: ClaudeIdleOptions): EngineDriver {
  const sessions = new Map<ClaudeSession, { ready: Promise<ClaudeSession>; released: boolean }>();
  const probes = new Set<ReturnType<typeof execute>>();
  let disposed = false;
  async function start(spec: DriverStart, emit: (event: DriverEvent) => void) {
    if (disposed) throw fault('ENGINE_UNAVAILABLE', 'Claude 驱动已释放');
    const session = new ClaudeSession(ctx, { ...spec }, event => {
      if (event.kind === 'exit') sessions.delete(session);
      emit(event);
    }, idle);
    const pending = { ready: session.open(), released: false };
    sessions.set(session, pending);
    try {
      await pending.ready;
      if (pending.released || !sessions.has(session)) {
        await session.close();
        throw fault('ENGINE_UNAVAILABLE', 'Claude 驱动已释放');
      }
      return session;
    } catch (e) {
      sessions.delete(session);
      throw e;
    }
  }

  async function release(accountId?: string) {
    await Promise.all([...sessions].map(async ([session, pending]) => {
      if (accountId !== undefined && accountId !== session.spec.account.accountId) return;
      pending.released = true;
      // open 失败时已完成自己的清理，成功时再等进程退出。
      if (await pending.ready.catch(() => null)) await session.close();
    }));
  }

  async function inspect<T>(account: DriverAccount, fn: (s: ClaudeSession) => Promise<T>,
    cwd = ctx.workDir, resources = empty) {
    const session = await start({ account, cwd, resources, systemPrompt: '', kind: 'oneshot',
      sessionId: crypto.randomUUID(), ephemeral: true, unattended: false }, () => {});
    try {
      return await fn(session);
    } finally {
      await session.close();
    }
  }

  return {
    async probe() {
      if (disposed) throw fault('ENGINE_UNAVAILABLE', 'Claude 驱动已释放');
      try {
        const proc = execute(ctx, ['--version'], ctx.workDir);
        probes.add(proc);
        let out = '';
        proc.child.on('error', () => {});
        proc.child.stdout?.on('data', chunk => { if (out.length < 512) out += String(chunk).slice(0, 512); });
        proc.child.stderr?.resume();
        proc.child.stdin?.end();
        const timer = setTimeout(() => { void proc.stop({ graceMs: 0 }).catch(() => {}); }, 10_000);
        try {
          const { code } = await proc.exited;
          if (code === 0) return { available: true, cliVersion: out.match(/\d+\.\d+\.\d+/)?.[0] ?? ctx.cli?.version };
        } finally {
          clearTimeout(timer);
          probes.delete(proc);
        }
      } catch { /* 版本读取失败时不泄露路径或命令行 */ }
      return { available: false, reason: '找不到可用的 Claude CLI' };
    },
    start,
    models: account => inspect(account, async s => {
      if (!s.models.length) throw fault('MODEL_UNAVAILABLE', 'Claude 未返回可用模型');
      return s.models;
    }),
    quota: account => inspect(account, s => s.quota()),
    inventory: (account, o) => inspect(account, s => s.inventory(), o.cwd, o.resources),
    release,
    async dispose() {
      disposed = true;
      await Promise.all([release(), ...[...probes].map(p => p.stop({ graceMs: 0 }))]);
    },
  };
}
