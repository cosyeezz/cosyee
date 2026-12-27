// 委派禁用名单的完整视图（默认 / 锁定 / 覆盖 / 生效），供探测 skill 读写覆盖时对照
import { tunedDenyList, type DelegateTuning, type DelegateTuningPolicy, type TunableDelegateBackend } from '@cosyee/shared';
import { AGY_DELEGATE_TOOLS, AGY_LOCKED_BLOCKED_TOOLS, agyDelegateEffectiveTools } from '../engine/adapters/agy/agents.js';
import { CODEBUDDY_DENIED_TOOLS, CODEBUDDY_LOCKED_DENIED_TOOLS, codeBuddyEffectiveDeniedTools } from '../engine/adapters/codebuddy/protocol.js';
import { CODEX_DELEGATE_DISABLED_FEATURES, CODEX_LOCKED_DISABLED_FEATURES, codexDisabledFeatures } from '../engine/adapters/codex/pool.js';
import { DSH_DISABLED_PLUGINS, DSH_LOCKED_DISABLED_PLUGINS, dshEffectiveDisabledPlugins } from '../engine/adapters/dsh/profile.js';
import { KIROCLI_EXCLUDED_TOOLS, KIROCLI_LOCKED_EXCLUDED_TOOLS, kiroEffectiveExcludedTools } from '../engine/adapters/kirocli/protocol.js';
import { NATIVE_SUBAGENT_TOOLS } from './mcp.js';
import { CLAUDE_DELEGATE_DISALLOWED_TOOLS } from '../engine/host/claudeDelegateProtocol.js';

interface BackendTuningInfo {
  /** deny = 名单里的被禁用；allow = 名单里的才可用（agy 子代理工具表） */
  kind: 'deny' | 'allow';
  /** 名单里是什么：工具名 / codex 功能开关名 / dsh 插件 id */
  unit: 'tool' | 'feature' | 'plugin';
  defaults: readonly string[];
  /** 安全底线：不可通过 allowed 放开的项 */
  locked: readonly string[];
  effective: (tuning: DelegateTuning) => string[];
}

function toPolicy(tuning: DelegateTuning, b: TunableDelegateBackend): DelegateTuningPolicy | undefined {
  const deny = tuning.extraDenied[b];
  const allow = tuning.allowed[b];
  if (!deny?.length && !allow?.length) return undefined;
  return { ...(deny?.length ? { deny } : {}), ...(allow?.length ? { allow } : {}) };
}

function claudeEffective(tuning: DelegateTuning): string[] {
  const locked = new Set<string>(NATIVE_SUBAGENT_TOOLS);
  const rawAllow = tuning.allowed.claude;
  const filtered: DelegateTuning = rawAllow?.length
    ? { ...tuning, allowed: { ...tuning.allowed, claude: rawAllow.filter((x) => !locked.has(x)) } }
    : tuning;
  return tunedDenyList(CLAUDE_DELEGATE_DISALLOWED_TOOLS, 'claude', filtered);
}

const DELEGATE_TUNING_DEFAULTS: Record<TunableDelegateBackend, BackendTuningInfo> = {
  claude: {
    kind: 'deny',
    unit: 'tool',
    defaults: CLAUDE_DELEGATE_DISALLOWED_TOOLS,
    locked: NATIVE_SUBAGENT_TOOLS,
    effective: claudeEffective,
  },
  codex: {
    kind: 'deny',
    unit: 'feature',
    defaults: CODEX_DELEGATE_DISABLED_FEATURES,
    locked: CODEX_LOCKED_DISABLED_FEATURES,
    effective: (t) => codexDisabledFeatures(toPolicy(t, 'codex')),
  },
  agy: {
    kind: 'allow',
    unit: 'tool',
    defaults: AGY_DELEGATE_TOOLS,
    locked: AGY_LOCKED_BLOCKED_TOOLS,
    effective: (t) => agyDelegateEffectiveTools(toPolicy(t, 'agy')),
  },
  codebuddy: {
    kind: 'deny',
    unit: 'tool',
    defaults: CODEBUDDY_DENIED_TOOLS,
    locked: CODEBUDDY_LOCKED_DENIED_TOOLS,
    effective: (t) => codeBuddyEffectiveDeniedTools(toPolicy(t, 'codebuddy')),
  },
  dsh: {
    kind: 'deny',
    unit: 'plugin',
    defaults: DSH_DISABLED_PLUGINS,
    locked: DSH_LOCKED_DISABLED_PLUGINS,
    effective: (t) => dshEffectiveDisabledPlugins(toPolicy(t, 'dsh')),
  },
  kirocli: {
    kind: 'deny',
    unit: 'tool',
    defaults: KIROCLI_EXCLUDED_TOOLS,
    locked: KIROCLI_LOCKED_EXCLUDED_TOOLS,
    effective: (t) => kiroEffectiveExcludedTools(toPolicy(t, 'kirocli')),
  },
};

export function delegateTuningView(tuning: DelegateTuning) {
  const backends = Object.fromEntries(
    (Object.entries(DELEGATE_TUNING_DEFAULTS) as [TunableDelegateBackend, BackendTuningInfo][]).map(([b, info]) => [
      b,
      {
        kind: info.kind,
        unit: info.unit,
        defaults: [...info.defaults],
        locked: [...info.locked],
        effective: info.effective(tuning),
      },
    ]),
  ) as Record<TunableDelegateBackend, {
    kind: 'deny' | 'allow';
    unit: 'tool' | 'feature' | 'plugin';
    defaults: string[];
    locked: string[];
    effective: string[];
  }>;
  return { tuning, backends };
}
