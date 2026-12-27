import type { AccountFacadeBaseDeps } from '../accounts/facade.js';
import { LoginTargets } from '../accounts/loginTargets.js';
import { fault } from '../engine/contract.js';
import type { TopologyService } from './topology.js';

type AccountNetwork = Pick<AccountFacadeBaseDeps,
  'loginTargets' | 'checkRoute' | 'readNetworkBinding' | 'setNetworkBinding' | 'clearNetworkBinding'>;

export function accountNetwork(topology: TopologyService | undefined): AccountNetwork {
  if (topology) {
    const { loginTargets, checkRoute, readNetworkBinding, setNetworkBinding, clearNetworkBinding } = topology;
    return { loginTargets, checkRoute, readNetworkBinding, setNetworkBinding, clearNetworkBinding };
  }
  const reason = '网络配置不可用';
  const reject = (): never => { throw fault('CONFLICT', reason); };
  return {
    // 只有虚拟机目标才触发出口登记。本机仍可独立登录。
    loginTargets: new LoginTargets(reject),
    checkRoute: route => route.place === 'host' ? { ok: true } : { ok: false, code: 'config-broken', reason },
    readNetworkBinding: () => ({ status: 'unreadable', reason }),
    setNetworkBinding: reject, clearNetworkBinding: reject,
  };
}
