import { fault, type DriverAccount, type DriverContext, type DriverEvent, type DriverStart,
  type EngineDriver, type ResolvedResources } from '../../contract.js';
import { buildSessionSpec, resolveDriverSpec } from '../../spec.js';
import { execute, resolveCli, warn, watchProcess } from './cli.js';
import { ClaudeSession, type ClaudeIdleOptions } from './session.js';

const empty: ResolvedResources = { revision: '', tools: { only: [] }, skills: [], mcp: [], cosyeeTools: [] };

/** engine-host 与宿主使用同一个入口。每个驱动只定位一次。 */
export async function createDriver(ctx: DriverContext, idle?: ClaudeIdleOptions): Promise<EngineDriver> {
  return createClaudeDriver(ctx.cli ? ctx : { ...ctx, cli: await resolveCli(ctx.platform) }, idle);
}

// 宿主为每个账号各建一个 driver，但同一机器上的 Claude 账号共享 projects。
// 这里只存占用中的原生 ID，不跨进程，也不让一次 release 接管其它 driver 的会话。
const writers = new Set<string>();

export function createClaudeDriver(ctx: DriverContext, idle?: ClaudeIdleOptions): EngineDriver {
  const sessions = new Map<ClaudeSession, { ready: Promise<ClaudeSession>; released: boolean }>();
  const probes = new Set<() => Promise<void>>();
  let disposed = false;
  async function start(spec: DriverStart, emit: (event: DriverEvent) => void) {
    if (disposed) throw fault('ENGINE_UNAVAILABLE', 'Claude 驱动已释放');
    const sessionSpec = resolveDriverSpec('claude', spec);
    const key = sessionSpec.persistence === 'ephemeral' ? undefined : JSON.stringify([ctx.machine, spec.native?.id ?? spec.sessionId]);
    if (key && writers.has(key)) throw fault('CONFLICT', 'Claude 原生会话仍有写入者');
    let opened = false, reported = false;
    const report = () => {
      if (reported) return;
      reported = true;
      warn(ctx, 'Claude 事件监听失败');
    };
    const forget = () => {
      if (sessions.delete(session) && key) writers.delete(key);
    };
    const session = new ClaudeSession(ctx, { ...spec }, event => {
      if (event.kind === 'exit') {
        forget();
        if (!opened) return;
      }
      try {
        const result: unknown = emit(event);
        if (result && typeof (result as PromiseLike<unknown>).then === 'function') void Promise.resolve(result).catch(report);
      } catch { report(); }
    }, idle);
    if (key) writers.add(key);
    const pending = { ready: session.open(), released: false };
    sessions.set(session, pending);
    try {
      await pending.ready;
      opened = true;
      if (pending.released || !sessions.has(session)) {
        await session.closeAfterFailure();
        throw fault('ENGINE_UNAVAILABLE', 'Claude 驱动已释放');
      }
      return session;
    } catch (e) {
      if (!session.launched) forget();
      throw e;
    }
  }

  async function release(accountId?: string) {
    await Promise.all([...sessions].map(async ([session, pending]) => {
      if (accountId !== undefined && accountId !== session.spec.account.accountId) return;
      pending.released = true;
      await pending.ready.catch(() => {});
      if (session.launched) await session.close();
    }));
  }

  async function inspect<T>(account: DriverAccount, fn: (s: ClaudeSession) => Promise<T>,
    cwd = ctx.workDir, resources = empty) {
    const sessionId = crypto.randomUUID();
    const spec = buildSessionSpec({
      engine: 'claude',
      mode: 'oneshot',
      sessionId,
      cwd,
      account: { type: 'claude', machine: ctx.machine, accountId: account.accountId },
      ephemeral: true,
      unattended: false,
      toolPolicy: resources.tools,
    });
    const session = await start({ account, cwd, resources, systemPrompt: '', kind: 'oneshot',
      sessionId, ephemeral: true, unattended: false, spec }, () => {});
    let result: T;
    try { result = await fn(session); }
    catch (error) {
      await session.closeAfterFailure();
      throw error;
    }
    await session.close();
    return result;
  }

  return {
    async probe() {
      if (disposed) throw fault('ENGINE_UNAVAILABLE', 'Claude 驱动已释放');
      try {
        const proc = execute(ctx, ['--version'], ctx.workDir);
        let out = '';
        const ignore = () => {};
        const data = (chunk: Buffer) => { if (out.length < 512) out += String(chunk).slice(0, 512); };
        const owner = watchProcess(ctx, proc, () => {
          probes.delete(stop);
          owner.detach(() => proc.child.off('error', ignore));
          owner.detach(() => proc.child.stdout?.off('data', data));
        }, ignore);
        const stop = () => owner.stop(0);
        probes.add(stop);
        try {
          proc.child.on('error', ignore);
          owner.listen();
          proc.child.stdout?.on('data', data);
          proc.child.stderr?.resume();
          proc.child.stdin?.end();
        } catch (error) {
          owner.report('Claude 版本探测初始化失败');
          throw error;
        }
        let timer: NodeJS.Timeout | undefined;
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            void stop().catch(error => {
              owner.report('Claude 版本探测停止失败');
              reject(error);
            });
          }, 10_000);
        });
        try {
          const { code } = await Promise.race([proc.exited, timeout]);
          if (code === 0) return { available: true, cliVersion: out.match(/\d+\.\d+\.\d+/)?.[0] ?? ctx.cli?.version };
        } finally { clearTimeout(timer); }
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
      await Promise.all([release(), ...[...probes].map(stop => stop())]);
    },
  };
}
