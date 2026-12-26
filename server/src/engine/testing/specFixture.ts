import type { AccountRef, EngineType, SessionKind } from '@cosyee/shared';
import type { DriverStart, ResourceRequest } from '../contract.js';
import { buildSessionSpec, type SessionSpec, type SessionSpecInput } from '../spec.js';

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
  spec?: SessionSpec;
};

/** 测试专用：给旧式 ResourceRequest 补全必填的 SessionSpec。 */
export function testResourceRequest(input: LegacyResourceRequestInput): ResourceRequest {
  if (input.spec) return { ...input, spec: input.spec };
  const engine = input.type as EngineType;
  const spec = buildSessionSpec({
    engine,
    mode: input.kind,
    sessionId: input.sessionId,
    cwd: input.cwd,
    account: { type: engine, machine: 'local', accountId: input.accountId },
    unattended: input.unattended,
    ephemeral: input.ephemeral,
    toolPolicy: input.policy?.tools,
    readOnly: input.policy?.readOnly,
    tuning: input.policy?.tuning,
  });
  return { ...input, spec };
}
