// 登录对话框长登录链接调试页：http://127.0.0.1:5173/?dev=account-longurl&dlg=kiro
// 复用 account 调试页，只把 Kiro 登录返回的链接换成带长 query 的地址（>120 字符），看单行省略。
import type { AccountLogin } from '@cosyee/shared';
import { api } from '../core/api';
import AccountDev from './account';

const LONG_URL =
  'https://view.awsapps.com/start/#/device?user_code=ABCD-1234&client_id=arn%3Aaws%3Asso%3A%3A123456789012%3Aapplication%2Fssoins-7223a8b6c0d1e2f3%2Fapl-0a1b2c3d4e5f6789&redirect_uri=http%3A%2F%2F127.0.0.1%3A49152%2Foauth%2Fcallback&state=f3c9a1e2-7b6d-4c58-9e0f-2a3b4c5d6e7f';

const login: AccountLogin = { loginId: 'k-L1', status: 'waiting', userCode: 'ABCD-1234', url: LONG_URL, accountId: null, error: null };
const a = api as unknown as Record<string, unknown>;
a.kiroLogin = () => new Promise<AccountLogin>((r) => setTimeout(() => r({ ...login }), 200));
a.kiroLoginStatus = () => new Promise<AccountLogin>((r) => setTimeout(() => r({ ...login }), 200));

export default AccountDev;
