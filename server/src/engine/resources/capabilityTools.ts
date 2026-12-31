import { ToolRoutes } from '../../capabilities/toolRoutes.js';
import type { CapabilityToolSpec } from '../contract.js';

export { McpToolSession } from '../../capabilities/mcpToolSession.js';

export function bindTools(specs: readonly CapabilityToolSpec[]) {
  const routes = new ToolRoutes<CapabilityToolSpec>();
  for (const spec of specs) routes.add(spec, spec);
  return routes;
}

/** Project once before the resource snapshot is hashed and handed to drivers. */
export function capabilityTools(specs: readonly CapabilityToolSpec[]): CapabilityToolSpec[] {
  const routes = bindTools(specs);
  return routes.list(() => true).map(definition => ({...definition,
    category: routes.resolve(definition.name, () => true)!.category}));
}
