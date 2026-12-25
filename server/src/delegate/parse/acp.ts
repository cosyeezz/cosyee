// ACP 类委派的账号类型。

export interface AcpAccountRef {
  id: string;
  /** 创建进程时的账号代次，旧进程的事件不能归到重登后的账号。 */
  generation?: number;
  /** 账号数据目录；null 表示 CLI 自己的默认目录 */
  dir: string | null;
  label?: string;
}

export interface AcpAccountSource {
  /** 当前账号；一个账号都没有返回 null */
  activeAccount(): AcpAccountRef | null;
  accountFor(id: string): AcpAccountRef | null;
  /** 当前账号是否已登录（false = 未登录；true = 已登录；null = 未知） */
  isLoggedIn?(): boolean | null;
  /** 指定账号是否已登录（同上）；不传 = 未知 */
  isAccountLoggedIn?(id: string): boolean | null;
}
