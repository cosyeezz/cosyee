import {
  OPTIONAL_CAPS, REQUIRED_CAPS,
  type CapabilityDecl, type EgressInfo, type EngineDescriptor, type EngineModel, type OptionalCap, type RequiredCap,
} from '@cosyee/shared';
import { BrandIcon, type BrandKind } from '../ui/icons/BrandIcon';
import { Icon } from '../ui/icons/Icon';
import { Badge, Row, Stack, StatusDot, Text } from '../ui/kit';
import './engine.css';

// 仅按描述符中的本地图标资源名查表，不把任意字符串当 URL 或引擎类型。
const brandResources = new Map<string, BrandKind>([
  ['claude', 'claude'], ['api', 'api'], ['codex', 'codex'], ['pi', 'pi'], ['kiro', 'kiro'],
  ['agy', 'agy'], ['antigravity', 'agy'], ['codebuddy', 'codebuddy'], ['dsh', 'dsh'], ['kirocli', 'kiro'],
]);

export function EngineIcon({ icon, size = 14 }: { icon?: string; size?: number }) {
  const brand = icon && brandResources.get(icon);
  return brand ? <BrandIcon kind={brand} size={size} /> : <Icon name="tool-agent" size={size} />;
}

export function EngineIdentity({ engine, fallback }: { engine?: EngineDescriptor; fallback?: string }) {
  return (
    <span className="engine-identity">
      <EngineIcon icon={engine?.icon} />
      <span>{engine?.label || fallback || '未知引擎'}</span>
    </span>
  );
}

type KnownCap = RequiredCap | OptionalCap;
const labels: Record<KnownCap, string> = {
  session: '会话', queue: '排队', tools: '工具', skills: 'Skill', mcp: 'MCP', 'system-prompt': '系统提示词',
  models: '模型', accounts: '账号', usage: '用量', steer: '插话', rewind: '回退', fork: '分叉', compact: '压缩',
  images: '图片', ask: '提问', plan: '计划模式', effort: '思考强度', quota: '额度', login: '登录',
  subagents: '子代理', background: '后台任务',
};

export function canUse(caps: readonly CapabilityDecl[], id: KnownCap, model?: EngineModel): boolean {
  const cap = caps.find((item) => item.id === id);
  if (!cap || cap.disabledReason) return false;
  if (id === 'images' && model) return model.images === true;
  if (id === 'effort' && model) return model.efforts.length > 0;
  return true;
}

export function EngineCapabilities({ capabilities, model }: {
  capabilities: readonly CapabilityDecl[];
  model?: EngineModel;
}) {
  const disabled = [...REQUIRED_CAPS, ...OPTIONAL_CAPS].flatMap((id) => {
    const reason = capabilities.find((cap) => cap.id === id)?.disabledReason;
    return reason ? [<Text key={id} variant="caption">{labels[id]}暂不可用，{reason}</Text>] : [];
  });
  const required = REQUIRED_CAPS.filter((id) => canUse(capabilities, id));
  const optional = OPTIONAL_CAPS.filter((id) => canUse(capabilities, id, model));
  if (!required.length && !optional.length && !disabled.length) return null;
  return (
    <Stack gap="2" aria-label="引擎能力" className="engine-wrap">
      {optional.length > 0 && (
        <Row gap="1">{optional.map((id) => <Badge key={id}>{labels[id]}</Badge>)}</Row>
      )}
      {required.length > 0 && (
        <Text variant="caption" tone="muted">基础能力 · {required.map((id) => labels[id]).join('、')}</Text>
      )}
      {disabled}
    </Stack>
  );
}

const routes = {
  idle: ['待启动', 'muted'], applying: ['应用中', 'warn'], ok: ['正常', 'ok'],
  blocked: ['已阻断', 'danger'], fault: ['故障', 'danger'],
} as const;

export function EgressStatus({ egress }: { egress?: EgressInfo }) {
  if (!egress) return <Text variant="caption">出口状态未知</Text>;
  const [label, tone] = routes[egress.state];
  return (
    <Stack gap="1" role="status" className="engine-wrap">
      <Row gap="2" align="center">
        <StatusDot tone={tone} />
        <Text variant="caption">
          {egress.mode === 'direct' ? '直连' : `代理${egress.label ? ' · ' + egress.label : ''}`} · {label}
        </Text>
      </Row>
      {egress.reason && <Text variant="caption" tone="muted">{egress.reason}</Text>}
    </Stack>
  );
}
