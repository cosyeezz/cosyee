import type { DriverContext, EngineDriver } from '../server/src/engine/contract.ts';
import { createDriver as createClaudeDriver } from '../server/src/engine/adapters/claude/driver.ts';
import { createCodexDriver } from '../server/src/engine/adapters/codex/driver.ts';
import { createAgyDriver } from '../server/src/engine/adapters/agy/driver.ts';
import { createPiDriver } from '../server/src/engine/adapters/pi/driver.ts';
import { createAcpDriver } from '../server/src/engine/adapters/acp/driver.ts';
import { capabilityDriver } from '../server/src/engine/resources/capabilityDriver.ts';

type Factory = (ctx: DriverContext) => Promise<EngineDriver>;
const withCapabilities = (create: Factory): Factory => ctx => capabilityDriver(ctx, create);

/** 引擎类型到现有驱动工厂的薄封装，供 host.ts 的 Map 和 bundleHost 共用。 */
export const drivers: Record<string, Factory> = {
  claude: withCapabilities(createClaudeDriver),
  codex: withCapabilities(async ctx => createCodexDriver(ctx)),
  agy: withCapabilities(async ctx => createAgyDriver(ctx)),
  pi: withCapabilities(async ctx => createPiDriver({ ...ctx, spawn(command, args, options) {
    // 客体不经过直连宿主的 piLaunch；在客体启动边界消费驱动生成的来源标记。
    if (options?.env?.COSYEE_PI_PARENT_SESSION === undefined) return ctx.spawn(command, args, options);
    const { COSYEE_PI_PARENT_SESSION: origin, ...env } = options.env;
    env.COSYEE_SESSION_ID = origin || undefined;
    return ctx.spawn(command, args, { ...options, env });
  } })),
  codebuddy: withCapabilities(async ctx => createAcpDriver('codebuddy', ctx)),
  dsh: withCapabilities(async ctx => createAcpDriver('dsh', ctx)),
  kirocli: withCapabilities(async ctx => createAcpDriver('kirocli', ctx)),
};
