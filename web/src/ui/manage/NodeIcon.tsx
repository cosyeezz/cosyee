import type { TopologyNode } from '@cosyee/shared';
import { NodeFlag } from '../evolve/topology/NodePicker';

export function NodeIcon({ node }: { node: TopologyNode }) {
  if (node.state === 'testing' && !node.exit?.country && !node.region) {
    return <span className="ntc-flag ui-skeleton" aria-label="识别中" />;
  }
  return <NodeFlag node={node} />;
}
