export * from './protocol.ts';
export * from './subagentAccountPatch.ts';
export * from './sessionOrigins.ts';
export * from './view.ts';
export * from './models.ts';
export * from './localPath.ts';
export * from './files.ts';
export * from './pricing.ts';
export * from './runnable.ts';
export * from './browserRef.ts';
export * from './terminal.ts';
export * from './usage.ts';
export * from './ledger.ts';
export * from './backgroundTask.ts';
export * from './planHandoff.ts';
export * from './skillOrder.ts';
export * from './delegateTuning.ts';
export * from './contextUsage.ts';
export * from './evolve.ts';
export * from './tailnet.ts';
export * from './transfer.ts';
export * from './lockedTools.ts';
export * from './speechVoices.ts';
export * from './designBoard.ts';
export * from './peerHeader.ts';
export * from './activity.ts';
export * from './systemPrompt.ts';
export * from './translate.ts';
export * from './auxiliary.ts';
export * from './idleCompact.ts';
export * from './remote.ts';
export * from './android.ts';
export * from './mail.ts';
export * from './vault.ts';
export * from './address.ts';
export * from './keepLogin.ts';
export * from './schedule.ts';
export * from './proxy.ts';
export * from './tabs.ts';
export * from './agyFile.ts';
export * from './engine/contract.ts';
export * from './engine/setup.ts';
export * from './engine/tooling.ts';
export * from './engine/capabilities.ts';
export * from './engine/topology.ts';
export * from './engine/api.ts';

export type FeatureId = 'engineV2' | 'usageV2' | 'observability';
export type EnginePlacement = 'direct' | 'wsl2';
export interface FeatureState { saved: boolean; active: boolean; locked: boolean }
export interface FeatureSettings {
  features: Record<FeatureId, FeatureState> & {
    /** 新引擎运行位置；active 为 null 表示本次没有启用新引擎 */
    engineV2: FeatureState & { placement: { saved: EnginePlacement; active: EnginePlacement | null; /** 这次不能运行的原因，直接给用户看 */ problem?: string } };
  };
}
/** placement 只用于 engineV2，不传时保留已保存的位置 */
export interface FeatureUpdate { id: FeatureId; enabled: boolean; placement?: EnginePlacement }
export * from './engine/state.ts';
