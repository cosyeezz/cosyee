import type * as T from '@cosyee/shared';
import type { Plan, Node } from '../bookmarks/plan';
import type { status } from '../bookmarks';
import type { IdleTab } from '../tabs/idle';

export type ConnectionState = 'unpaired' | 'connected' | 'offline' | 'vaultDisabled';
export interface Operations {
  /** 探测连接并尝试补交，返回端口、页面权限和本地调试值。 */
  connection: [void, { state: ConnectionState; port: number; pages: boolean; minutes: number | null }];
  /** 保留配对码前导零。未登录 Chrome 必须传名称，成功返回 profileId。 */
  pair: [{ port: number; code: string; name?: string }, string];
  /** 在按钮点击回调中直接调用 send，返回是否授权读取页面。 */
  requestPages: [void, boolean];
  /** Chrome 邮箱及最近一次同步的设置（含可见用户），未配对也能查邮箱。 */
  profile: [void, { email: string | null; profileId?: string; settings?: T.TabsSettingsResponse }];
  /** 搜索归档，scope 缺省 self，可传 all 或 profileId。 */
  search: [T.TabsItemsQuery, T.TabsItemsResponse];
  /** 本地打开数与指定范围服务端统计，无法连接时 remote 为 null。 */
  stats: [T.TabsStatsQuery, { open: number; remote: T.TabsStatsResponse | null }];
  /** 所有符合条件的后台标签，按预计归档时间 dueAt（毫秒）升序，含未到期。 */
  idle: [void, IdleTab[]];
  /** 对选中的标签跳过等待时间，仍检查其他条件，返回实际关闭数。 */
  archiveNow: [{ ids: number[] }, number];
  /** 打开条目网址并通知服务端恢复。 */
  restore: [Pick<T.TabsItem, 'id' | 'url'>, T.TabsRestoreResponse];
  /** 新建 AI 搜索会话，返回 sessionId。 */
  aiSearch: [T.TabsAiSearchRequest, T.TabsAiSearchResponse];
  /** started 表示已确认过首次整理，preview.pause 表示大量降级待确认。 */
  bookmarks: [void, Awaited<ReturnType<typeof status>>];
  /** 首次先备份，再生成或刷新预览，不移动书签。 */
  preview: [void, Plan];
  /** 执行当前预览，包含用户明确同意的大量降级。 */
  confirm: [void, Plan];
  /** 倒序撤销最近一次整理。 */
  undoBookmarks: [void, true];
  /** 返回首次整理前的完整树，由页面 JSON.stringify 后下载。 */
  backup: [void, Node[]];
  /** 正数覆盖闲置分钟数，null 清除本地覆盖，禁用站点仍不归档。 */
  debug: [{ minutes: number | null }, true];
}
export type Action = keyof Operations;
export type Request<K extends Action = Action> = {
  [A in K]: { type: A } & (Operations[A][0] extends void ? {} : Operations[A][0])
}[K];
export type Response<K extends Action = Action> =
  | { ok: true; data: Operations[K][1] }
  | { ok: false; code: string; error: string };

/** 成功解包 data，失败抛出带 code 的 Error。 */
export async function send<K extends Action>(message: Request<K> & { type: K }): Promise<Operations[K][1]> {
  if (message.type === 'requestPages') return chrome.permissions.request({ origins: ['<all_urls>'] });
  const result: Response<K> = await chrome.runtime.sendMessage(message);
  if (!result.ok) throw Object.assign(new Error(result.error), { code: result.code });
  return result.data;
}