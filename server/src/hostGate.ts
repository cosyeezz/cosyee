import { DIRECT_NAMESPACE_ID } from '@cosyee/shared';
import type { EgressBindings } from './engine/contract.js';

/** 返回拒绝原因，直接给用户看；undefined 表示可以从本机联网。 */
export type HostGate = (type: string, accountId: string) => string | undefined;

const IN_VM = '这个账号在虚拟机里运行，不能从本机联网';
const BROWSER_BOUND = '这个浏览器身份选了节点，但现在是在本机运行。请到「虚拟机与网络」清除，或改回在虚拟机运行';
const UNKNOWN = '读不出这个账号的网络设置，已拒绝从本机联网';

/**
 * 本机替账号联网（查额度、测试、取模型、签到、登录）之前的唯一判断，与引擎启动用同一份绑定。
 * 每次都读实时配置；读不出时拒绝，不会落到本机网络。
 */
export function createHostGate(bindings: EgressBindings | undefined): HostGate {
  return (type, accountId) => {
    if (!bindings) return undefined;
    const ref = { machine: 'local', type, accountId };
    try {
      return bindings.namespaceOf(ref) === null ? undefined : bindings.info(ref).reason || IN_VM;
    } catch { return UNKNOWN; }
  };
}

/** 在本机或虚拟机里能不能运行。只用于自动挑选账号，具体原因由引擎给出。 */
export function createCanRun(bindings: EgressBindings | undefined): (type: string, accountId: string) => boolean {
  return (type, accountId) => {
    if (!bindings) return true;
    try { return bindings.namespaceOf({ machine: 'local', type, accountId }) !== ''; } catch { return false; }
  };
}

/**
 * 本机模式下浏览器身份能不能打开；绑定关系与虚拟机浏览器用同一份，登录用的身份跟随它的账号。
 * 网络配置读不出（problem）时不知道它绑没绑节点，一律拒绝。
 */
export function createBrowserGate(egress: { namespaceOf(profileId: string): string | null } | undefined, problem?: string): (profileId: string) => string | undefined {
  return profileId => {
    if (problem) return problem;
    if (!egress) return undefined;
    try {
      const id = egress.namespaceOf(profileId);
      return id === null || id === DIRECT_NAMESPACE_ID ? undefined : BROWSER_BOUND;
    } catch { return '读不出这个浏览器身份的网络设置，已拒绝打开'; }
  };
}
