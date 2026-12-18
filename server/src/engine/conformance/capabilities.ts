import { REQUIRED_CAPS, type CapabilityDecl } from '@cosyee/shared';

/** 只有已声明且带 disabledReason 的能力才算停用；未声明或已启用的能力不跳过用例。 */
export function capabilitySkipNote(
  declarations: ReadonlyMap<string, CapabilityDecl>, ...ids: string[]
): string | undefined {
  for (const id of ids) {
    const reason = declarations.get(id)?.disabledReason;
    if (reason) return `${id} 不可用：${reason}`;
  }
  return undefined;
}

export function skipUnsupportedCapability(
  ctx: { skip(note?: string): void },
  declarations: ReadonlyMap<string, CapabilityDecl>, ...ids: string[]
): boolean {
  const note = capabilitySkipNote(declarations, ...ids);
  if (!note) return false;
  ctx.skip(note);
  return true;
}

/** 必备能力只要求声明项存在，带 disabledReason 也算已声明。 */
export function missingRequiredCapabilities(capabilities: readonly CapabilityDecl[]): string[] {
  const declared = new Set(capabilities.map((item) => item.id));
  return REQUIRED_CAPS.filter((id) => !declared.has(id));
}
