/** Electron 桌面版 preload 注入的 API（浏览器里访问时不存在） */
interface CosyeeDesktop {
  platform: string;
  openSettings(): void;
  restartProxy?(): Promise<boolean>;
  /** 用 Electron 原生 dialog.showOpenDialog 选文件/文件夹 */
  pick(mode: string, title: string, startDir: string): Promise<string[]>;
  /** 内置浏览器的独立窗口（ui/browser/popout.ts）；旧版桌面端没有 */
  browserWindow?: CosyeeBrowserWindow;
  /** 通用面板独立窗口（ui/popout/popout.ts）；旧版桌面端没有 */
  panelWindow?: CosyeePanelWindow;
  /** 用系统默认浏览器打开外部链接（ui/browser/links.ts）；旧版桌面端没有 */
  openExternal?(url: string): Promise<void>;
}

/** 内置浏览器独立窗口的原生操作：Electron preload 的 cosyeeDesktop.browserWindow / Tauri titlebar.js 的 __cosyeeBrowserWindow */
interface CosyeeBrowserWindow {
  open(url: string): Promise<void>;
  close(): Promise<void>;
}

/** 通用面板独立窗口的原生操作：Tauri titlebar.js 的 __cosyeePanelWindow（预留 cosyeeDesktop.panelWindow） */
interface CosyeePanelWindowOptions {
  query?: Record<string, string>;
  title?: string;
  width?: number;
  height?: number;
  minWidth?: number;
  minHeight?: number;
}

interface CosyeePanelWindow {
  open(name: string, opts?: CosyeePanelWindowOptions): Promise<void>;
  close(name: string): Promise<void>;
}

interface CosyeeNative {
  keepScreenOn?(on: boolean): void;
}

/** 桌面客户端远程服务器页面把「远程连接」请求转发到本机 127.0.0.1:7878 的桥（titlebar.js 注入） */
interface CosyeeLocalRemoteReply {
  status: number;
  body: string;
}

interface CosyeeLocalRemoteBridge {
  request(method: string, path: string, body?: string): Promise<CosyeeLocalRemoteReply>;
}

/** 桌面客户端标题栏注入的工具箱注册接口（titlebar.js） */
interface CosyeeToolboxToolDesc {
  id: string;
  label: string;
  /** 完整 <svg> 外层 HTML，currentColor 着色 */
  icon: string;
  onSelect: () => void;
  defaultTopbar?: boolean;
}

interface CosyeeToolboxLayoutInit {
  topbar: string[];
  menu: string[];
}

interface CosyeeToolboxState {
  active?: boolean;
  dot?: 'warn' | 'info' | null;
}

interface CosyeeToolboxBridge {
  version: number;
  register(tools: CosyeeToolboxToolDesc[], opts?: { initialLayout?: CosyeeToolboxLayoutInit }): void;
  setState(id: string, state: CosyeeToolboxState): void;
  setOpen?(open: boolean): void;
}

interface Window {
  cosyeeDesktop?: CosyeeDesktop;
  CosyeeNative?: CosyeeNative;
  __cosyeeBrowserWindow?: CosyeeBrowserWindow;
  __cosyeePanelWindow?: CosyeePanelWindow;
  __cosyeeOpenExternal?: (url: string) => Promise<unknown>;
  __cosyeeLocalRemote?: CosyeeLocalRemoteBridge;
  __cosyeeToolbox?: CosyeeToolboxBridge;
}
