// 主窗口 preload（contextIsolation + sandbox）：只暴露平台信息、「打开设置窗口」、原生选文件和内置浏览器独立窗口。
import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('cosyeeDesktop', {
  platform: process.platform,
  restartProxy: (): Promise<boolean> => ipcRenderer.invoke('desktop:restart-proxy'),
  /** 打开「地址和端口」设置窗口（主进程会校验调用方是本站页面） */
  openSettings: (): void => {
    void ipcRenderer.invoke('desktop:open-settings');
  },
  /** 用 Electron 原生对话框选文件/文件夹（代替服务端的 osascript） */
  pick: (mode: string, title: string, startDir: string): Promise<string[]> => {
    return ipcRenderer.invoke('desktop:pick', mode, title, startDir);
  },
  /** 内置浏览器的独立窗口（主进程只接受主窗口发来的、本站 /?browser=1 的地址） */
  browserWindow: {
    open: async (url: string): Promise<void> => {
      await ipcRenderer.invoke('desktop:browser-window', 'open', url);
    },
    close: async (): Promise<void> => {
      await ipcRenderer.invoke('desktop:browser-window', 'close');
    },
  },
  /** 用系统默认浏览器打开外部 http/https 链接（主进程会校验调用方是本站页面且协议安全） */
  openExternal: async (url: string): Promise<void> => {
    await ipcRenderer.invoke('desktop:open-external', url);
  },
});
