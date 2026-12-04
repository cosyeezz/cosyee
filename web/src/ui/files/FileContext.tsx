// 本地文件预览的上下文：会话里的路径链接 / 工具行 / 头部路径通过它打开预览、在文件管理器显示、打开终端。
// 没有 Provider（例如 dev 页面、单元测试里单独渲染组件）时 useFiles() 返回 null，各处退化为不可点击的纯文本。
import { createContext, useContext } from 'react';
import type { ExecResult } from '@cosyee/shared';

export interface FileOpenRequest {
  /** 路径：绝对路径 / 相对会话工作目录 / `~/`（已解码，原样的文件系统路径） */
  path: string;
  line?: number;
}

export interface ImageOpenRequest {
  /** 同组全部图片路径 */
  paths: string[];
  /** 当前要打开的序号（0 起） */
  index: number;
  /** 与 paths 一一对应的图片地址；不给则按 rawUrl(path) 取（粘贴的图片、MCP 返回的 data: 图片、网络图片要给） */
  srcs?: string[];
  /** paths 只是显示名、不是本地文件（MCP 返回的图片、网络图片）：不提供下载 / 在文件管理器中显示 / 在预览中打开 */
  virtual?: boolean;
}

export interface FilesApi {
  /** 当前会话的工作目录：相对路径据此解析出完整路径（只用于展示，真正的授权在服务端） */
  cwd: string;
  /** 当前会话 id：附件标签的预览信息（大小 / 缩略图）按它向服务端请求 */
  session?: string;
  /** 打开预览浮窗；opener 是触发它的元素，关闭后焦点还给它 */
  open: (req: FileOpenRequest, opener?: HTMLElement | null) => void;
  /**
   * 在文件管理器中显示 / 在此处打开终端。远程连接时两者都没有：窗口会弹在服务端机器的桌面上，
   * 远程设备看不到，对应按钮直接隐藏。
   */
  reveal?: (path: string) => void;
  terminal?: (path: string) => void;
  /** 用系统默认应用打开；远程连接时没有 */
  openLocal?: (path: string) => void;
  /** 下载地址；只有远程连接才有，本机用 openLocal */
  downloadUrl?: (path: string) => string;
  /** 图片原始内容地址（<img src>）：会话里的图片链接据此显示缩略图；没有时不显示 */
  rawUrl?: (path: string) => string;
  /** 打开图片查看器（灯箱）；有 rawUrl 时点击缩略图或 Markdown 图片链接走这里 */
  openImage?: (req: ImageOpenRequest, opener?: HTMLElement | null) => void;
  /** 服务端平台（决定哪些代码块语言能运行，例如 cmd 只在 Windows 上） */
  platform?: string;
  /** 在会话工作目录里运行代码块（远程连接也有：输出回显在页面上）；不限时，输出逐块交给 onOutput，signal 中止即停止 */
  exec?: (lang: string, code: string, onOutput: (stream: 'stdout' | 'stderr', data: string) => void, signal: AbortSignal) => Promise<ExecResult>;
}

export const FilesContext = createContext<FilesApi | null>(null);

export const useFiles = (): FilesApi | null => useContext(FilesContext);
