// 顶部居中通知栈：邮件、登录掉线、代理直连等全局通知都 portal 进同一个容器，纵向排开不互相遮挡。
import './topNotices.css';

let host: HTMLElement | null = null;

export function topNoticeHost(): HTMLElement {
  if (host && host.isConnected) return host;
  host = document.createElement('div');
  host.className = 'cz-topstack';
  document.body.appendChild(host);
  return host;
}
