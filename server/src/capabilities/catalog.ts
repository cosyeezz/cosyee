import fs from 'node:fs';
import path from 'node:path';
import {
  canonicalCosyeeToolName, engineTools, isLockedTool, isMainEngineId,
  type CapabilityDefinition, type CapabilityDriver, type CapabilityItem, type CapabilityLimit,
  type CapabilityMode, type CapabilityRoute, type EngineToolSnapshot, type SkillMode,
} from '@cosyee/shared';
import { adapterPolicy } from '../engine/adapters/declarations.js';
import { buildToolCatalog, eagerBridgeTool, hostBridgeTools } from '../engine/kit/catalog.js';
import { hostedName, hostedPermission } from '../engine/tools/hosted.js';
import { builtinSkills } from '../skillsDisk.js';
import { splitFrontmatter, frontmatterDescription } from './frontmatter.js';
import { capabilityId, compatibilityMode, digest, type Binding, type AccessRule } from './access.js';
import { loadShared, skillDocument, type SharedSkill, type SkillEnvironment } from './skills.js';
import { requireSafe } from './files.js';
import { modes } from './preferences.js';
import { resolveSkillMode } from './skillMode.js';

export interface Offered {
  name: string;
  description: string;
  inputSchema: unknown;
}
export interface Observation {
  kind: 'tool' | 'skill';
  name: string;
  provider?: string;
  description?: string;
  registered?: boolean | null;
  visible?: boolean | null;
  disabled?: boolean;
}
export interface SkillRef {
  name: string;
  root: string;
  body: string;
}
export type Definition = CapabilityDefinition & {
  route: CapabilityRoute;
  defaultMode: CapabilityMode;
  installation?: string;
  supported: CapabilityMode[];
  locked?: boolean;
  conflict?: boolean;
  document?: () => SkillRef;
  reference?: string;
};
export type CatalogItem = { definition: Definition; rule: AccessRule; item: CapabilityItem };
const unsupported: CapabilityDriver = {
  enumerate: false, register: false, withdraw: false, activate: false, nativeLoading: false, visibility: false,
};
const categoryRules: Array<[RegExp, string]> = [
  [/^cosyee:hello$/i, '项目知识'], [/^cosyee:sketch$/i, '绘图'],
  [/邮件|信箱|mail/i, '邮件'], [/表格|excel|office|文档|pdf|合同|幻灯/i, '办公文档'],
  [/read|grep|glob|^ls$|write|edit|file|目录|文件/i, '文件'],
  [/browser|web|浏览|网页/i, '浏览器'], [/vault|凭据|隐私/i, '隐私库'],
  [/delegate|session_send|委派/i, '协作'], [/plan|intent|decision|compaction|提问|规划/i, '会话'],
  [/toolkit|tool_search|capabilitysearch|工具/i, '工具'], [/video|多媒体|视频|image/i, '多媒体'],
  [/bash|shell|command|终端/i, '终端'], [/design|设计/i, '设计'],
];
function category(name: string, description: string) {
  return categoryRules.find(([r]) => r.test(name))?.[1]
    ?? categoryRules.find(([r]) => r.test(description))?.[1] ?? '其它';
}
export function hostName(name: string) {
  return hostedName(name) ?? (canonicalCosyeeToolName(name) === 'Skill' ? 'Skill' : undefined);
}
export function tool(scope: Binding, spec: Offered): Definition | undefined {
  const name = hostName(spec.name);
  if (!name) return;
  const origin = 'host', range = 'session', kind = 'tool', provider = 'cosyee';
  const id = capabilityId(scope, {name, origin, range, kind, provider});
  const locked = isLockedTool(name, scope.engine) || name === 'CapabilitySearch';
  const permission = hostedPermission(name) ?? 'read';
  const description = spec.description.slice(0, 2048);
  const version = digest([name, description, spec.inputSchema, permission]);
  const route = engineTools(scope.engine).route;
  // A frozen SDK directory is not a native deferred registry. Do not advertise unsupported modes.
  const supported: CapabilityMode[] = locked ? [] : route === 'native' ? [...modes] :
    ['resident', 'disabled'];
  return {id, origin, range, kind, name, provider, description, version, route, permission, locked,
    reference: canonicalCosyeeToolName(spec.name), category: category(name, description), supported,
    defaultMode: route !== 'native' || eagerBridgeTool(name) || name === 'CapabilitySearch' ? 'resident' : 'deferred'};
}
/** Static host declarations for the management page. Never handed to a dispatcher or registered as live tools. */
export function idleDeclarations(scope: Binding, vaultEnabled: boolean) {
  const engine = scope.engine;
  if (!isMainEngineId(engine) || adapterPolicy(engine)?.hideIdleTools) return [];
  const names = [...new Set(['mcp__cosyee__CapabilitySearch',...hostBridgeTools(engine, {vaultEnabled})])]
    .filter(id => engineTools(engine).route !== 'sdk' || id.startsWith('mcp__'));
  const meta = buildToolCatalog({engine,tools:names});
  return names.flatMap(name=>{
    const def=tool(scope,{name,description:meta[name]?.description ?? name,inputSchema:null});
    return def ? [def] : [];
  });
}
interface BuiltinCacheEntry {
  mtimeNs: bigint;
  ctimeNs: bigint;
  size: bigint;
  ino: bigint;
  value: { name: string; root: string; version: string; description: string; body: string };
}
const builtinCache = new Map<string, BuiltinCacheEntry>();
const BUILTIN_CACHE_MAX = 256;

function builtin(dir: string, name: string) {
  const file = path.join(dir, 'SKILL.md');
  const stat = fs.statSync(file, { bigint: true });
  requireSafe(stat.isFile() && stat.size <= 2n * 1024n * 1024n);
  const key = `${file}\0${name}`;
  const cached = builtinCache.get(key);
  if (
    cached &&
    cached.mtimeNs === stat.mtimeNs &&
    cached.ctimeNs === stat.ctimeNs &&
    cached.size === stat.size &&
    cached.ino === stat.ino
  ) {
    return cached.value;
  }
  const raw = fs.readFileSync(file, 'utf8');
  const {head, body} = splitFrontmatter(raw);
  const root = dir.replaceAll('\\', '/');
  const value = {name, root, version: digest(raw), description: frontmatterDescription(head) ?? '',
    body: body.replace(/\$\{(?:CLAUDE_)?SKILL_DIR\}/g, () => root)};
  if (builtinCache.size >= BUILTIN_CACHE_MAX) builtinCache.clear();
  builtinCache.set(key, {mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs, size: stat.size, ino: stat.ino, value});
  return value;
}
const NO_OVERLAP: ReadonlySet<string> = new Set();

function skill(scope: Binding, row: SharedSkill | {name: string; version: string; description: string; dir: string},
               existing: Readonly<Record<string, SkillMode>>): Definition {
  const {name, description, version, dir} = row;
  const kind = 'skill';
  const range = 'range' in row ? row.range : 'builtin';
  const origin = range === 'builtin' ? 'builtin' : 'shared';
  const provider = origin === 'builtin' ? 'cosyee' : 'agents';
  const id = capabilityId(scope, {name, kind, range, origin, provider});
  // 目录层保留技能自身的全局/用户默认模式，不把内置重叠隐藏固化进 defaultMode；
  // 重叠隐藏由 CapabilitySession 按本会话实际生效的内置技能动态计算。
  const mode = resolveSkillMode({
    name,
    origin,
    userOverrides: existing,
    overlapHidden: NO_OVERLAP,
    onDisk: true,
  });
  const document = () => {
    if ('range' in row) return skillDocument(row, dir);
    const latest = builtin(dir, name);
    requireSafe(latest.version === version);
    return {name, body: latest.body, root: latest.root};
  };
  return {id, name, description, kind, range, origin, provider, version, permission: 'read',
    route: 'document', supported: adapterPolicy(scope.engine)?.startupSkills === 'fixed' ? ['resident','manual','disabled'] : [...modes],
    defaultMode: compatibilityMode(mode),
    ...('range' in row && {installation:row.installation}),
    category: category(name, description), document};
}
export function skills(scope: Binding, env: SkillEnvironment, plugin: string | undefined,
                       existing: Readonly<Record<string, SkillMode>>, only?: ReadonlySet<string>) {
  const result: Definition[] = [];
  if (plugin) {
    for (const row of builtinSkills(plugin)) {
      if (only && !only.has(row.name.normalize('NFC').toLowerCase())) continue;
      try {
        const {version, description} = builtin(row.dir, row.name);
        result.push(skill(scope, {...row, version, description}, existing));
      } catch { /* missing generated asset */ }
    }
  }
  for (const row of loadShared(env,only)) result.push(skill(scope, row, existing));
  const byName = new Map<string, Definition[]>();
  for (const d of result) {
    const key = d.name.normalize('NFC').toLowerCase();
    const group = byName.get(key) ?? [];
    group.push(d);
    byName.set(key, group);
  }
  for (const group of byName.values()) if (group.length > 1) for (const item of group) item.conflict = true;
  return result;
}
export function observed(scope: Binding, source: Observation): Definition {
  const {name, kind, provider} = source;
  const origin = provider ? 'mcp' : 'native', range = 'session';
  const description = source.description?.slice(0, 2048) ?? '';
  const id = capabilityId(scope, {name, kind, provider, origin, range});
  return {id, name, kind, provider, origin, range, version: digest([id, description]), description,
    category: category(name, description), route: 'unmanaged', supported: [], locked: true,
    permission: 'write', defaultMode: source.disabled ? 'disabled' : 'resident'};
}
export function facts(scope: Binding, def: Definition, status: EngineToolSnapshot | undefined,
                      source: Observation | undefined, rule: AccessRule, reason?: CapabilityLimit,
                      offered?: ReadonlySet<string>): CapabilityItem['facts'] {
  const {route, name} = def;
  const host = def.origin === 'host';
  const doc = route === 'document';
  const live = host ? status?.tools.find(t => t.source === 'cosyee' && t.name === name) : undefined;
  const driver: CapabilityDriver = {
    ...unsupported,
    enumerate: host || doc || !!source,
    register: host && (route === 'sdk' || route === 'native'),
    withdraw: route === 'native' && status?.driver.update === 'active-set',
    activate: route === 'native' && status?.driver.discovery === 'native',
    visibility: host ? status?.driver.visibility === 'reported' : source?.visible != null,
  };
  // A live snapshot that lost its receipt must not inherit a positive report
  // from a previous connection or an older context sample.
  const registered = live ? live.registered : source?.registered ?? null;
  const visible = live ? live.visible : source?.visible ?? null;
  const blocked = host && (registered === false || (!!offered && !offered.has(name)) || live?.enabled === false);
  const allowed = rule.allowed && rule.mode !== 'disabled' && !rule.conflict && !(rule.plan && rule.permission === 'write');
  const base = {driver, route, registered, visible, allowed, searchable:false};
  if (route === 'unmanaged') return {...base, callable:null, reason:'uncontrolled'};
  if (reason || blocked) return {...base, callable:false, reason:reason ?? (live?.blockedByPlan ? 'plan' : 'restart')};
  base.searchable = rule.mode !== 'manual' && name !== 'CapabilitySearch' && name !== 'Skill';
  if (doc) return {...base, callable:adapterPolicy(scope.engine)?.startupSkills === 'fixed' ? null : true};
  return {...base, callable:registered === true && live?.enabled && (route !== 'native' || visible === true) ? true : null,
    ...(registered !== true || visible === null ? {reason:'unconfirmed' as const} : {})};
}
