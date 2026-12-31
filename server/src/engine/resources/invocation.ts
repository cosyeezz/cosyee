import { AGENT_HOST_TOOL_NAMES } from '../shared/agentToolNames.js';
import type { HostServices, ResolvedResources } from '../contract.js';

// A binding follows the exact launch snapshot, not a reusable session id. Never serialized.
type BoundCall = (...args: [...Parameters<HostServices['callTool']>, rpcId?: unknown]) => ReturnType<HostServices['callTool']>;
const bindings = new WeakMap<ResolvedResources, BoundCall>();
const privatePolicies = new WeakMap<ResolvedResources, ResolvedResources['tools']>();
export function bindApprovalPolicy(snapshot: ResolvedResources, policy: ResolvedResources['tools']) {
  privatePolicies.set(snapshot, structuredClone(policy));
  return snapshot;
}
export function approvalPolicy(snapshot: ResolvedResources) {
  return privatePolicies.get(snapshot) ?? snapshot.tools;
}
const approvals = new WeakMap<ResolvedResources, ReadonlyMap<string,string>>();
export function approvalIdentity(snapshot: ResolvedResources, name: string) {
  return approvals.get(snapshot)?.get(name);
}
export function bindInvocation(snapshot: ResolvedResources, invoke: BoundCall, identities?: ReadonlyMap<string,string>, policy?: ResolvedResources['tools']) {
  if (policy) bindApprovalPolicy(snapshot, policy);
  if (identities) approvals.set(snapshot, new Map(identities));
  bindings.set(snapshot, invoke);
  return snapshot;
}
export function invokeCapability(snapshot: ResolvedResources, host: Pick<HostServices,'callTool'>, ...args: Parameters<BoundCall>) {
  const invoke = bindings.get(snapshot);
  const binding = snapshot.agentBinding;
  const entry = binding?.entries.find(e => e.logical === args[0].name);
  if (AGENT_HOST_TOOL_NAMES.some(name => name === args[0].name)) {
    if (!binding || !entry?.available || !entry.actual) return Promise.resolve({ isError: true, content: [{ type: 'text' as const, text: '工具未登记' }] });
    args[0] = { ...args[0], agentRegistration: { version: binding.version, actual: entry.actual } };
  }
  return invoke ? invoke(...args) : host.callTool(args[0], args[1]);
}
