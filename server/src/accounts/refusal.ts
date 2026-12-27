import { HttpError } from '../workspaces.js';

/** 账号类型本身不支持的操作。文字固定，不含用户输入、凭据或底层报错，管理路由可原样返回；其余错误只给通用说明。 */
export class AccountRefusal extends HttpError {
  constructor(message: string) { super(400, message); }
}
