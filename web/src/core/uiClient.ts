// 本界面的随机编号：账号登录只允许发起它的界面继续，服务端按这个请求头核对。
function uiId() {
  const key = 'cz-manage-ui-client';
  try {
    const saved = localStorage.getItem(key);
    if (saved && /^[a-f0-9]{32}$/.test(saved)) return saved;
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
    localStorage.setItem(key, id);
    return id;
  } catch { throw new Error('请允许本地存储后再登录'); }
}

export const uiClientHeader = () => ({ 'x-cosyee-ui-client': uiId() });

/** 服务端给出的账号登录页地址；在内置浏览器里打开它同样要核对发起界面。 */
export const isLoginPage = (url: string) => /^(?:https?:\/\/[^/?#]+)?\/api\/manage\/logins\//.test(url);
