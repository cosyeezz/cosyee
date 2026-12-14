/** Chrome 扩展、网页与服务端共用。时间戳均为 Unix 毫秒。 */
export const TABS_EXT_TOKEN_HEADER = 'x-cosyee-ext-token';
export const TABS_EXT_PREFIX = '/api/tabs/ext/';
export const TABS_DEFAULT_PORT = 7878;
export const TABS_PAIR_CODE_LENGTH = 6;
export const TABS_PAIR_CODE_TTL_MS = 10 * 60_000;
export const TABS_PAIR_MAX_ATTEMPTS = 5;
export const TABS_SCAN_INTERVAL_MINUTES = 30;
export const TABS_DEFAULT_THRESHOLD_DAYS = 7;
export const TABS_MIN_THRESHOLD_DAYS = 3;
export const TABS_RELAXED_THRESHOLD_DAYS = 14;
export const TABS_RESTORE_WINDOW_DAYS = 7;
export const TABS_RESTORE_COUNT = 2;
export const TABS_TIGHTEN_AFTER_DAYS = 30;
export const TABS_HISTORY_DAYS = 30;
export const TABS_FREQUENT_VISITS = 5;
export const TABS_CONTENT_LIMIT = 4000;
export const TABS_AI_SEARCH_LIMIT = 300;
export const BOOKMARK_BAR_KEEP = 10;
export const BOOKMARK_PROTECTION_DAYS = 7;
export const BOOKMARK_PROMOTION_CLICK_GAP = 2;
export const BOOKMARK_CATEGORY_LIMIT = 12;
export const BOOKMARK_SCAN_INTERVAL_MINUTES = 24 * 60;

export const TABS_ERROR_STATUS = {
  VAULT_DISABLED: 409,
  INVALID_REQUEST: 400,
  INVALID_PAIR_CODE: 403,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  AI_UNAVAILABLE: 503,
} as const;
export type TabsErrorCode = keyof typeof TABS_ERROR_STATUS;
export interface TabsErrorResponse { code: TabsErrorCode; error: string }

export type TabsProfileId = string;
export type TabsScope = 'self' | 'all' | TabsProfileId;
/** 站点 → 闲置天数。null 表示不自动归档，缺省站点使用默认值。 */
export type TabsSiteThresholds = Record<string, number | null>;

export interface TabsVisibleProfile {
  id: TabsProfileId;
  name: string;
}

export interface TabsProfile extends TabsVisibleProfile {
  email: string | null;
  shareTo: TabsProfileId[];
  siteThresholds: TabsSiteThresholds;
  excludedSites: string[];
  pairings: { id: string; extensionId: string; lastSeenAt: number | null }[];
}

// /api/tabs/ext/ 下除 pair 外均需扩展令牌。profile 由令牌确定。

/** POST pair，未登录 Chrome 时提供名称。配对码保留前导零。 */
export type TabsPairRequest = { code: string } & (
  | { email: string; name?: string }
  | { email?: null; name: string }
);
export interface TabsPairResponse { token: string; profileId: TabsProfileId }

/** GET settings */
export interface TabsSettingsResponse {
  profileId: TabsProfileId;
  siteThresholds: TabsSiteThresholds;
  defaultThresholdDays: number;
  debugThresholdMinutes?: number | null;
  excludedSites: string[];
  visibleProfiles: TabsVisibleProfile[];
}

/** POST check，仅显式返回 true 的网址允许读取正文。 */
export interface TabsCheckRequest { urls: string[] }
export interface TabsCheckResponse { allowed: Record<string, boolean> }

export interface TabsArchiveInput {
  url: string;
  title: string;
  archivedAt: number;
  lastActiveAt: number;
}

/** POST archive，content 仅临时用于摘要和标签，不入库、不进离线队列。 */
export interface TabsArchiveRequest {
  items: (TabsArchiveInput & { content?: string })[];
}
export interface TabsArchiveResponse { ids: string[] }

export interface TabsItem extends TabsArchiveInput {
  id: string;
  profileId: TabsProfileId;
  labels: string[];
  summary: string;
}

/** POST restore */
export interface TabsRestoreRequest { id: string }
export interface TabsRestoreResponse { ok: true }

/** POST undo-archive，传入该批 archive 返回的条目 ID。 */
export interface TabsUndoArchiveRequest { ids: string[] }
export interface TabsUndoArchiveResponse { ok: true }

/** GET items，scope 默认 self。 */
export interface TabsItemsQuery { q?: string; scope?: TabsScope }
export interface TabsItemsResponse { items: TabsItem[]; stats: TabsStatsResponse }

/** GET stats，打开中的标签数由扩展本地统计。 */
export interface TabsStatsQuery { scope?: TabsScope }
export interface TabsStatsResponse { archived: number; addedThisWeek: number }

/** POST ai-search */
export interface TabsAiSearchRequest { q: string }
export interface TabsAiSearchResponse { sessionId: string }

/** POST classify-bookmarks */
export interface TabsClassifyBookmarksRequest {
  items: { id: string; title: string; url: string }[];
  categories: string[];
}
export interface TabsClassifyBookmarksResponse { categoryById: Record<string, string> }

/** POST heartbeat，无请求体。 */
export interface TabsHeartbeatResponse { ok: true }

// 以下 /api/tabs/ 接口使用网页会话鉴权。

/** POST pair-code，无请求体。 */
export interface TabsPairCodeResponse { code: string; expiresAt: number }

/** GET profiles */
export interface TabsProfilesResponse { profiles: TabsProfile[] }

/** POST profiles/:id */
export interface TabsUpdateProfileParams { id: TabsProfileId }
export type TabsUpdateProfileRequest = Partial<Pick<TabsProfile,
  'name' | 'shareTo' | 'siteThresholds' | 'excludedSites'
>>;
export interface TabsUpdateProfileResponse { profile: TabsProfile }

/** DELETE pairings/:id */
export interface TabsDeletePairingParams { id: string }
export interface TabsDeletePairingResponse { ok: true }

// 工具箱「Chrome 扩展」：把随服务端包分发的扩展装到 <COSYEE_HOME>/chrome-extension，网页会话鉴权，不要求保险箱启用。

/** GET /api/tabs/extension */
export interface TabsExtStatus {
  /** 随包分发的扩展；缺失（源码模式没构建 / 包里没带）时为 null */
  bundled: { hash: string; version: string } | null;
  /** 已装到本机目录的版本；没装过为 null */
  installed: { hash: string; installedAt: number } | null;
  /** 安装目录（绝对路径） */
  dir: string;
  /** 已安装且与随包版本一致 */
  upToDate: boolean;
  /** 请求来自 Cosyee 所在电脑：只有这时才能安装和打开文件夹 */
  local: boolean;
}

/** POST /api/tabs/extension/install、POST /api/tabs/extension/open，无请求体，都返回最新状态。 */
export type TabsExtActionResponse = TabsExtStatus;
