// 节点图标：测出地区用国旗或地区代码，没测出用同样大小的服务器图标。
import type { TopologyNode } from '@cosyee/shared';
import { NodeFlag } from '../evolve/topology/NodePicker';
import { Icon } from '../icons/Icon';

export function NodeIcon({ node }: { node: TopologyNode }) {
  return (node.exit?.country ?? node.region)?.trim() ? <NodeFlag node={node} /> : <Icon name="node-server" size={21} />;
}
