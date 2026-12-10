// 通用加密存储 vault 入口导出
export { VaultCategoryRegistry, defaultCategories, type VaultCategory } from './categories.js';
export {
  VAULT_KEY_BYTES,
  VaultCorruptError,
  VaultKidMismatchError,
  base32DecodeStrict,
  base32Encode,
  computeKid,
  computeNaturalKeyHmac,
  decodeRecoveryCode,
  decryptDbBody,
  decryptMailChange,
  decryptRemoteEnvelope,
  encodeRecoveryCode,
  encryptDbBody,
  encryptMailChange,
  encryptRemoteEnvelope,
  generateDataKey,
  generateEphemeralKeyPair,
  openKeyGrant,
  parseRemoteEnvelope,
  sealKeyGrant,
  type EphemeralKeyPair,
  type VaultKeyGrantPayload,
  type VaultMailEnvelope,
  type VaultRemoteEnvelope,
  type VaultRemotePlaintext,
} from './crypto.js';
export {
  SNAPSHOT_RETENTION_DAYS,
  TRASH_RETENTION_MS,
  VaultConflictError,
  VaultDb,
  type SyncFileRow,
  type VaultRecordView,
} from './db.js';
export { HlcClock, compareHlc, formatHlc, hlcMs, maxHlc, parseHlc, type ParsedHlc } from './hlc.js';
export {
  FileVaultKeystore,
  MemoryVaultKeystore,
  defaultDpapiRunner,
  type DpapiRunner,
  type FileKeystoreOptions,
  type VaultKeystore,
} from './keystore.js';
export {
  canonicalJson,
  cloneWireRecord,
  extractFields,
  isRecordDeleted,
  maxFieldHlc,
  mergeCategoryRecords,
  mergeCounters,
  mergeFields,
  mergeRecord,
  recordMaxHlc,
  sumCounter,
  wireRecordsEqual,
  type FieldEntry,
  type VaultWireRecord,
} from './merge.js';
export {
  KEY_REQUEST_INTERVAL_MS,
  KEY_REQUEST_MAX_DURATION_MS,
  MAIL_CHANGE_DEBOUNCE_MS,
  TailscaleWhoisVerifier,
  VaultPeerBridge,
  WHOIS_CACHE_TTL_MS,
  parseTailscaleJson,
  type TailscaleRunner,
  type TailscaleWhoisOptions,
  type VaultPeerBridgeHooks,
  type VaultPeerBridgeOptions,
  type VaultWhoisVerifier,
} from './peers.js';
export {
  VAULT_MAX_FILE_BYTES,
  VAULT_MAX_SHA_RETRIES,
  VAULT_REPO_NAME,
  VaultRemote,
  readVaultDecryptScriptContent,
  vaultReadmeContent,
  type RemoteSyncResult,
  type VaultRemoteOptions,
} from './remote.js';
export { handleVaultRoute, type VaultRouteHelpers } from './routes.js';
export {
  VaultService,
  type VaultChangeListener,
  type VaultChangeOrigin,
  type VaultEnabledHook,
  type VaultServiceOptions,
} from './service.js';
