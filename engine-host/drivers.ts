import type { DriverContext, EngineDriver } from '../server/src/engine/contract.ts';
import { createDriver as createClaudeDriver } from '../server/src/engine/adapters/claude/driver.ts';
import { createCodexDriver } from '../server/src/engine/adapters/codex/driver.ts';
import { createAgyDriver } from '../server/src/engine/adapters/agy/driver.ts';
import { createPiDriver } from '../server/src/engine/adapters/pi/driver.ts';
import { createAcpDriver } from '../server/src/engine/adapters/acp/driver.ts';

type Factory = (ctx: DriverContext) => Promise<EngineDriver>;

/** 引擎类型到现有驱动工厂的薄封装，供 host.ts 的 Map 和 bundleHost 共用。 */
export const drivers: Record<string, Factory> = {
  claude: async ctx => createClaudeDriver(ctx),
  codex: async ctx => createCodexDriver(ctx),
  agy: async ctx => createAgyDriver(ctx),
  pi: async ctx => createPiDriver({ ...ctx, spawn(command, args, options) {
    // 客体不经过直连宿主的 piLaunch；在客体启动边界消费驱动生成的来源标记。
    if (options?.env?.COSYEE_PI_PARENT_SESSION === undefined) return ctx.spawn(command, args, options);
    const { COSYEE_PI_PARENT_SESSION: origin, ...env } = options.env;
    env.COSYEE_SESSION_ID = origin || undefined;
    return ctx.spawn(command, args, { ...options, env });
  } }),
  codebuddy: async ctx => createAcpDriver('codebuddy', ctx),
  dsh: async ctx => createAcpDriver('dsh', ctx),
  kirocli: async ctx => createAcpDriver('kirocli', ctx),
};
