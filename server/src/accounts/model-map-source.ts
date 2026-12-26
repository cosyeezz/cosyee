// 「模型映射来源」：账号的模型映射能从哪里取可选模型、怎么恢复自动/默认映射。
// 账号只要有匹配的来源，界面就显示同一个「模型映射」按钮和对话框，走同一组 /api/accounts/model-map 接口。
import type { ApiConfig } from './api-config.js';

export interface ModelMapSource {
  /** 仅内部区分（'kiro' | 'codebuddy'），不下发给界面做判断 */
  id: string;
  /** 显示给用户的来源名，如 'kiro.rs'、'CodeBuddy 网关' */
  label: string;
  /** true = 非自定义时后台会按来源自动更新映射（Kiro）；false = 只是默认映射（CodeBuddy） */
  autoUpdates: boolean;
  match(cfg: ApiConfig): boolean;
  /** 可选模型 id；拉不到抛 HttpError */
  list(accountId: string, signal?: AbortSignal): Promise<string[]>;
  /** 恢复自动 / 默认映射（调用前自定义标记已清掉） */
  restore(accountId: string): Promise<void>;
}
