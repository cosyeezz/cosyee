// Codex 委派共用的账号类型定义。

// ───────────── 账号来源 ─────────────

export interface CodexAccountRef {
  id: string;
  generation?: number;
  /** CODEX_HOME 目录；null = 沿用宿主环境（委派账号都带独立目录，含默认账号） */
  dir: string | null;
  label?: string;
}

/** 组件 / 账号模块需要实现的最小接口 */
export interface CodexAccountSource {
  /** 当前活跃账号 */
  active(): CodexAccountRef;
  /** 按 id 取账号（续接会话 / 委派路线用）；账号已移除返回 null */
  accountFor(id: string): CodexAccountRef | null;
  /** 当前活跃账号是否已登录：false = 明确未登录；true = 已登录；'unknown' = 未知 / 探测中 */
  activeLoggedIn(): boolean | 'unknown';
  /** 指定账号是否已登录（不起进程不联网）；账号不存在返回 null */
  loggedIn?(id: string): boolean | 'unknown' | null;
}
