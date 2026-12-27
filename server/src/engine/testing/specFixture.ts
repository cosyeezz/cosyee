import type { AccountRef, EngineType, SessionKind } from '@cosyee/shared';
import type { DriverStart, ResourceRequest } from '../contract.js';
import { buildSessionSpec, ENGINE_SPEC_PROFILES, type SessionSpec, type SessionSpecInput } from '../spec.js';

/** 仅扩展当前测试文件的映射表。CodeBuddy 四种模式沿用基础策略，不覆盖正式引擎。 */
export function installFixtureProfile(engine: string): void {
  if (Object.hasOwn(ENGINE_SPEC_PROFILES, engine)) return;
  Object.defineProperty(ENGINE_SPEC_PROFILES, engine, {
    value: structuredClone(ENGINE_SPEC_PROFILES.codebuddy), configurable: true,
  });
}

export function testSessionSpec(
  engine: EngineType,
  mode: SessionKind = 'chat',
  overrides: Partial<Omit<SessionSpecInput, 'engine' | 'mode' | 'cwd' | 'account'>> & {
    cwd?: string;
    account?: AccountRef;
  } = {},
): SessionSpec {
  return buildSessionSpec({
    engine,
    mode,
    cwd: overrides.cwd ?? '',
    account: overrides.account ?? { type: engine, machine: 'local', accountId: 'a' },
    ...overrides,
  });
}

export type LegacyDriverStartInput = Omit<DriverStart, 'spec'> & {
  kind?: SessionKind;
  unattended?: boolean;
  ephemeral?: boolean;
  spec?: SessionSpec;
};

/** 测试专用：把旧式启动入参（kind/unattended/ephemeral）转为带必填 SessionSpec 的 DriverStart。 */
export function testDriverStart(engine: EngineType, input: LegacyDriverStartInput): DriverStart {
  const { kind = 'chat', unattended, ephemeral, spec, ...rest } = input;
  const resolved = spec ?? buildSessionSpec({
    engine,
    mode: kind,
    sessionId: rest.sessionId,
    cwd: rest.cwd,
    account: { type: engine, machine: 'local', accountId: rest.account.accountId },
    model: rest.model,
    effort: rest.effort,
    unattended,
    ephemeral,
    parent: rest.parent,
    toolPolicy: rest.resources.tools,
    tuning: rest.resources.tuning,
  });
  return { ...rest, spec: resolved };
}

export type LegacyResourceRequestInput = Omit<ResourceRequest, 'spec'> & {
  kind?: SessionKind;
  unattended?: boolean;
  ephemeral?: boolean;
  spec?: SessionSpec;
};

/** 展开已有请求时没有会话种类，按它原来的属性还原，避免委派或自动任务被当成主会话。 */
function kindOf(spec?: SessionSpec): SessionKind {
  if (spec?.origin.source === 'peer') return 'delegate';
  if (spec?.origin.source !== 'host') return 'chat';
  return spec.persistence === 'ephemeral' ? 'oneshot' : 'automation';
}

/** 测试专用：按请求字段生成 SessionSpec；总是重算，展开已有请求再改字段时不会带着旧属性。 */
export function testResourceRequest(input: LegacyResourceRequestInput): ResourceRequest {
  const engine = input.type as EngineType;
  const spec = buildSessionSpec({
    engine,
    mode: input.kind ?? kindOf(input.spec),
    sessionId: input.sessionId,
    cwd: input.cwd,
    account: { type: engine, machine: 'local', accountId: input.accountId },
    unattended: input.unattended,
    ephemeral: input.ephemeral,
    toolPolicy: input.policy?.tools,
    readOnly: input.policy?.readOnly,
    tuning: input.policy?.tuning,
  });
  const { kind: _kind, unattended: _unattended, ephemeral: _ephemeral, ...request } = input;
  return { ...request, spec };
}
