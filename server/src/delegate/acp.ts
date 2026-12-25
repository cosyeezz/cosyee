// ACP 后端统一入口与向后兼容层：
// - 通用实现位于 ./acpPool.ts（无任何 agy 依赖，新 ACP CLI 直接引用 ./acpPool.ts 或本文件）
// - Antigravity（agy）专属配置与 AgyBackend 位于 ./agyAcp.ts
// - 本文件保留原有全部导出名；new AcpPool(opts) 未传 flavor 时默认使用 agyAcpFlavor，保持现有调用零改动。
import {
  AcpPool as GenericAcpPool,
  type AcpFlavor,
  type AcpPoolBaseOptions,
} from './acpPool.js';
import { agyAcpFlavor } from './agyAcp.js';

export {
  AcpBackend,
  AcpRpcError,
  CRASH_RETRY_PREFIX,
  DEFAULT_ACP_ACCOUNT,
  defaultIsAuthError,
  defaultIsAuthStderr,
  defaultPermissionResult,
  type AcpBackendOptions,
  type AcpCachedModels,
  type AcpConfigureSessionContext,
  type AcpFlavor,
  type AcpLoadSessionParamsContext,
  type AcpModelsOptions,
  type AcpParsedModels,
  type AcpPoolBaseOptions,
  type AcpRunOptions,
  type AcpSessionParamsContext,
  type AcpSessionRpc,
  type AcpUsageAdapter,
} from './acpPool.js';
export { type AcpAccountRef, type AcpAccountSource } from './parse/acp.js';

export {
  AgyBackend,
  NO_AGY_ACCOUNT,
  agyAcpFlavor,
  notLoggedInMessage,
  sharedAcpPool,
  sharedAgyBackend,
  type AgyBackendOptions,
} from './agyAcp.js';

export interface AcpPoolOptions extends AcpPoolBaseOptions {
  /** ACP CLI 配置；不传时向后兼容默认使用 agyAcpFlavor */
  flavor?: AcpFlavor;
}

export class AcpPool extends GenericAcpPool {
  constructor(opts: AcpPoolOptions = {}) {
    super({ ...opts, flavor: opts.flavor ?? agyAcpFlavor });
  }
}
