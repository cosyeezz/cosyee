// 工具箱「文件传输」（Taildrop）接口 /api/transfer/* 的数据结构，前后端共用。

/** 可以发送的节点（tailscale file cp --targets） */
export interface TransferTarget {
  /** Tailscale IP，发送时用它指定目标 */
  ip: string;
  name: string;
  online: boolean;
  /** 离线时的「上次在线」说明，原样来自 tailscale（如 `last seen 19h13m0s ago`） */
  detail: string;
}

export interface TransferRecord {
  id: string;
  dir: 'in' | 'out';
  name: string;
  /** 字节数；发送失败时是已发出的字节数 */
  size: number;
  /** 发送：目标节点名；接收：Taildrop 不提供发送方，为 null */
  peer: string | null;
  /** 接收后落地的完整路径（重名时 tailscale 会自动改名） */
  path: string | null;
  at: string;
  ok: boolean;
  error?: string;
}

export interface TransferState {
  /** 接收目录（默认 ~/Downloads/Cosyee） */
  receiveDir: string;
  /** 后台是否自动接收 */
  autoReceive: boolean;
  /** 接收循环当前状态：running 正常；off 已关闭；unavailable 本机没有可用的 tailscale；error 出错重试中 */
  receiver: 'running' | 'off' | 'unavailable' | 'error';
  receiverError: string | null;
  /** 当前请求是否来自服务所在机器（只有本机能打开接收目录、修改目录） */
  local: boolean;
  history: TransferRecord[];
}
