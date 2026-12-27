import { AccountMenu, type AccountMenuProps } from './AccountMenu';
import { useManageRequest } from '../manage/open';
import ManagePanel from '../manage/ManagePanel';

/** 与 MainApp 的单一挂载点共用请求监听，不让菜单测试自己接管打开事件。 */
export function ManageHost({ hidden = false }: { hidden?: boolean }) {
  const [request, close] = useManageRequest();
  return !hidden && request && <ManagePanel key={request.seq} {...request.target} onClose={close} />;
}

export function MenuWithHost(props: AccountMenuProps) {
  return <><AccountMenu {...props} /><ManageHost /></>;
}
