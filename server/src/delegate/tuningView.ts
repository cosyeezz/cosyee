// 委派禁用名单的完整视图（默认 / 覆盖 / 生效），供探测 skill 读写覆盖时对照
import { tunedAllowList, tunedDenyList, type DelegateTuning, type TunableDelegateBackend } from '@cosyee/shared';
import { AGY_DELEGATE_AGENT_TOOLS } from '../accounts/agy-env.js';
import { CODEBUDDY_DENIED_TOOLS } from '../accounts/codebuddy-env.js';
import { CLAUDE_DELEGATE_DISALLOWED_TOOLS } from './claudeBackend.js';
import { CODEX_DELEGATE_DISABLED_FEATURES } from './codexAppServer.js';
import { DSH_DISABLED_PLUGINS } from './dshPatch.js';
import { KIROCLI_EXCLUDED_TOOLS } from './kirocliAcp.js';

interface BackendTuningInfo {
  /** deny = 名单里的被禁用；allow = 名单里的才可用（agy 子代理工具表） */
  kind: 'deny' | 'allow';
  /** 名单里是什么：工具名 / codex 功能开关名 / dsh 插件 id */
  unit: 'tool' | 'feature' | 'plugin';
  defaults: readonly string[];
}

export const DELEGATE_TUNING_DEFAULTS: Record<TunableDelegateBackend, BackendTuningInfo> = {
  claude: { kind: 'deny', unit: 'tool', defaults: CLAUDE_DELEGATE_DISALLOWED_TOOLS },
  codex: { kind: 'deny', unit: 'feature', defaults: CODEX_DELEGATE_DISABLED_FEATURES },
  agy: { kind: 'allow', unit: 'tool', defaults: AGY_DELEGATE_AGENT_TOOLS },
  codebuddy: { kind: 'deny', unit: 'tool', defaults: CODEBUDDY_DENIED_TOOLS },
  dsh: { kind: 'deny', unit: 'plugin', defaults: DSH_DISABLED_PLUGINS },
  kirocli: { kind: 'deny', unit: 'tool', defaults: KIROCLI_EXCLUDED_TOOLS },
};

export function delegateTuningView(tuning: DelegateTuning) {
  const backends = Object.fromEntries(
    (Object.entries(DELEGATE_TUNING_DEFAULTS) as [TunableDelegateBackend, BackendTuningInfo][]).map(([b, info]) => [
      b,
      {
        kind: info.kind,
        unit: info.unit,
        defaults: [...info.defaults],
        effective: info.kind === 'deny' ? tunedDenyList(info.defaults, b, tuning) : tunedAllowList(info.defaults, b, tuning),
      },
    ]),
  );
  return { tuning, backends };
}
