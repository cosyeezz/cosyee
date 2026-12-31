import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { adapterPolicy } from '../engine/adapters/declarations.js';
import { parsePackSkill } from '../pack/subSkill.js';
import {
  engineTools, skillBase,
  type CapabilityEdit, type CapabilityKind, type CapabilityMatches, type CapabilityMode, type CapabilityOverview, type CapabilityQuery,
  type CapabilitySettingsInput, type EngineToolSnapshot, type SkillMode, type SkillPolicyView,
} from '@cosyee/shared';
import { renderSkillBlock, SKILL_BODY_MAX, TASK_SKILL_NOTE } from '../engine/shared/skillMention.js';
import { accessTo, capabilityId, CapabilityGrant, digest, explicitMentions, scopeKey, type AccessRule, type Binding, type Timeline } from './access.js';
import { Operation } from './activity.js';
import {
  facts, hostName, idleDeclarations, observed, skills, tool, type CatalogItem, type Definition, type Observation, type Offered, type SkillRef,
} from './catalog.js';
import { cleanKeywords, discover, discoverySummary, localWords, type Generators, type SearchEntry } from './discovery.js';
import { requireSafe } from './files.js';
import { LocalRanking } from './ranking.js';
import { referenceTarget } from './skillReference.js';
import { observations } from './local.js';
import type { CapabilityService, PolicyOwner } from './service.js';
import { activeOverlapBases, BUILTIN_OVERLAP_SKILLS } from './skillMode.js';
import type { NativeSkillSource, SkillEnvironment } from './skills.js';

const OVERLAP_BUILTIN_NAMES: ReadonlySet<string> = new Set(
  Object.keys(BUILTIN_OVERLAP_SKILLS).map(n => n.normalize('NFC').toLowerCase()),
);

export interface CapabilityHost {
  current(): Binding;
  home: string;
  /** Set only by the real host when the static management catalog is available. */
  inventory?: { vault: boolean };
  modes(): Readonly<Record<string, SkillMode>>;
  allowed(kind: CapabilityKind, name: string): boolean;
  active(): boolean;
  plugin?(): string | undefined;
  native(): NativeSkillSource[];
  status?(): EngineToolSnapshot | undefined;
  policyChanged?(): void;
  observations?(): Observation[];
}
// Field lengths are independent. A 2048-character public description is valid
// even when the same item also has a name. Scan joined fields for split secrets.
function usableText(...fields: string[]) {
  const s = fields.join(' ');
  return fields.every(v=>v.length <= 2048) && !/[\x00-\x08\x0b\x0c\x0e-\x1f]|(?:[A-Z]:[\\/]|\/(?:home|Users|etc)\/)|https?:\/\/|[\w.+-]+@[\w.-]+\.\w+|Bearer\s+\S+|(?:api[ _-]?key|token|password|secret|密码|密钥)\s*[:=]|(?:sk-|gh[pousr]_)[a-z0-9_-]{12,}|-----BEGIN /i.test(s);
}
function usage(def: Definition, engine: string) {
  if (def.kind === 'skill') {
    if (adapterPolicy(engine)?.startupSkills === 'fixed') return '按启动清单读取技能，遵循现有读取权限';
    return 'Skill({skill:' + JSON.stringify(def.name) + '})';
  }
  // The private registration reference is not a model-facing tool name.
  const id = def.name;
  if (engineTools(engine).route === 'native') return '使用原生工具 ' + id + '。未列出时用 tool_search 激活';
  return '按当前工具清单及权限调用 ' + id;
}
const isIndexable = (r: AccessRule, scope: Binding) => !accessTo(r, 'search', scope);
const textMode = (mode: CapabilityMode): SkillMode => mode === 'resident' ? 'on'
  : mode === 'disabled' ? 'off' : 'user-invocable-only';

/** Per-session facade. Reads do not start an engine, register a tool or authorize an invocation. */
export class CapabilitySession {
  readonly key: string;
  private readonly events: Timeline;
  private readonly tools = new Map<string, Definition>();
  private readonly calls = new Set<Operation>();
  private readonly listeners = new Set<() => void>();
  private generation = new AbortController();
  private grant?: CapabilityGrant;
  private readonly delivered = new Set<string>();
  private readonly loaded = new Map<string,string>();
  private closed = false;
  private offered?: Set<string>;
  private readonly startedSkills = new Set<string>();
  private plugin?: string;
  private observedTools: string[] = [];
  private observedSkills: string[] = [];
  private report?: import('@cosyee/shared').ContextUsage;

  initObserved(kind: CapabilityKind, names: string[]) {
    if (kind === 'skill') {
      const before = new Set(this.observedSkills);
      const current = new Set(names);
      this.observedSkills = [...current];
      const changed = new Set(names.filter(n=>!before.has(n)));
      for (const name of before) if (!current.has(name)) changed.add(name);
      if (changed.size) this.refreshSkills(changed);
    } else this.observedTools = [...names];
  }
  contextObserved(context: import('@cosyee/shared').ContextUsage) { this.report = context; }

  constructor(private readonly service: CapabilityService, private readonly owner: PolicyOwner,
              private readonly host: CapabilityHost, readonly binding: Binding) {
    this.key = scopeKey(binding);
    this.events = service.timeline(binding);
    Object.freeze(binding);
  }
  assertCurrent() {
    requireSafe(!this.closed && this.service.get(this.binding.session) === this);
    const live = this.host.current();
    // service.get has already rechecked the live account generation. The host checks its runner and directory.
    requireSafe(scopeKey({...live,generation:live.generation ?? this.binding.generation}) === this.key
      && live.session === this.binding.session);
  }
  activity() { this.assertCurrent(); return this.events.rows(); }
  environment(includeNative = true): SkillEnvironment {
    this.assertCurrent();
    return {home: this.host.home, project: this.binding.project, state: this.service.state,
      environment: this.binding.environment, authority:digest([this.key,this.binding.session]),
      ...(includeNative && {native:this.host.native()})};
  }
  private definitions(only?: ReadonlySet<string>) {
    if (only?.size === 0) return [];
    const docs = skills(this.binding, this.environment(false), this.plugin ?? this.host.plugin?.(), this.host.modes(), only);
    // A name-only CLI observation is not proof of an identical document. Keep its receipt separate.
    const native = new Set(this.observedSkills.filter(n=>!this.startedSkills.has(n)).map(n=>n.normalize('NFC').toLowerCase()));
    for (const doc of docs) {
      if (doc.origin === 'shared' && native.has(doc.name.normalize('NFC').toLowerCase())) doc.conflict = true;
    }
    return docs;
  }
  private readonly presentation = randomUUID();
  private selection(d: Definition) {
    if (!d.installation || d.conflict || d.origin !== 'shared') return;
    return digest([this.presentation, d.id, d.version, d.installation, this.owner.preferences.revision,
      this.service.choices.revision(d.name), d.defaultMode]);
  }
  private manualDefault(def: Definition) {
    return def.defaultMode === 'resident' && def.origin === 'shared'
      && (!def.installation || !this.service.choices.follows(def.name,def.id,def.installation));
  }
  /** A name-only global switch carries no authority to enroll an unrelated shared document. */
  prepareGlobalSelection(modes: Record<string, SkillMode>, targets: Record<string,string>) {
    this.assertCurrent();
    const entries = Object.entries(targets);
    requireSafe(this.service.choices.available && entries.length && entries.length <= 500);
    const docs = new Map(this.definitions().map(d=>[d.name,d]));
    const confirmed = new Map<string,{id:string; installation:string}>();
    for (const [name, token] of entries) {
      const d = docs.get(name);
      requireSafe(d?.installation && Object.hasOwn(modes,name) && modes[name] === 'on'
        && typeof token === 'string' && this.selection(d) === token);
      confirmed.set(name,{id:d.id,installation:d.installation});
    }
    return () => this.service.choices.confirm(confirmed);
  }
  /** 本会话当前生效的重叠隐藏基名集合（唯一算法在能力会话，管理页直接引用） */
  overlapHidden(): ReadonlySet<string> {
    return this.sessionOverlapHidden();
  }
  /** 按本会话实际生效的内置技能模式现算重叠隐藏集合（先合并会话策略再算一次） */
  private sessionOverlapHidden(docs?: readonly Definition[]): Set<string> {
    const userOverrides = this.host.modes();
    const policyOverrides: Record<string, SkillMode> = {};
    const currentDocs = docs ?? this.definitions(OVERLAP_BUILTIN_NAMES);
    const byName = new Map(currentDocs.map(d => [d.name, d]));
    for (const name of Object.keys(BUILTIN_OVERLAP_SKILLS)) {
      const def = byName.get(name);
      if (def?.origin === 'builtin') {
        const pref = this.owner.preferences.mode(def.id);
        if (pref) policyOverrides[name] = textMode(pref);
      }
      if (!this.host.allowed('skill', name) || userOverrides[name] === 'off') policyOverrides[name] = 'off';
    }
    return activeOverlapBases({ policyOverrides, userOverrides });
  }
  private rule(def: Definition, overlapHidden?: ReadonlySet<string>): AccessRule {
    const {name, kind, origin, id, version, route, permission, conflict} = def;
    const requested = def.locked ? undefined : this.owner.preferences.mode(id, def.installation);
    const mode = requested && def.supported.includes(requested) ? requested
      : this.manualDefault(def) ? 'manual' : def.defaultMode;
    const overlapped = kind === 'skill' && origin !== 'builtin'
      && (overlapHidden ?? this.sessionOverlapHidden()).has(skillBase(name));
    const allowed = this.host.allowed(kind, name)
      && !overlapped
      && !(origin === 'shared' && def.defaultMode === 'disabled' && mode !== 'disabled')
      && !(origin === 'builtin' && this.host.modes()[name] === 'off');
    return {id, kind, name, permission, mode, version, conflict, route, allowed};
  }
  private readonly local = new Map<string,{version:string; values:string[]}>();
  private readonly indices = new Map<string,{key:string; index:LocalRanking<SearchEntry>}>();
  private localKeywords(definition: Definition) {
    const {id,version} = definition;
    const cached = this.local.get(id);
    if (cached?.version === version) return cached.values.slice();
    const values = localWords(definition);
    this.local.set(id,{version,values});
    return values.slice();
  }
  private policyView(d: Definition, rule: AccessRule): SkillPolicyView {
    const override = this.owner.preferences.mode(d.id,d.installation);
    const global = textMode(d.defaultMode);
    const block = global === 'off' ? 'global' : rule.conflict ? 'collision' : !rule.allowed ? 'policy' : undefined;
    const selection = this.selection(d);
    return {global,mode:block ? 'disabled' : rule.mode,...(block && {block}),...(override && {override}),
      ...(selection && {selection}),
      ...(this.manualDefault(d) && {manualDefault:true as const})};
  }
  /** Never call view() for context or preview. These reads cannot enable background generation. */
  skillPolicies(collect?: (row: {name:string; description:string; source:'userSettings'|'projectSettings'}) => void) {
    const policies = new Map<string, SkillPolicyView>();
    const docs = this.definitions();
    const overlapHidden = this.sessionOverlapHidden(docs);
    for (const d of docs) {
      policies.set(d.name, this.policyView(d,this.rule(d, overlapHidden)));
      if (collect && d.origin === 'shared' && !d.conflict) {
        collect({name:d.name, description:d.description, source:d.range === 'global' ? 'userSettings' : 'projectSettings'});
      }
    }
    return policies;
  }
  private localRanking(type: string, entries: SearchEntry[]) {
    const key = digest(entries.map(r=>[r.id,r.version,r.mode,r.keywords,r.category]));
    const cached = this.indices.get(type);
    if (cached?.key === key) return cached.index;
    const index = new LocalRanking(entries);
    this.indices.set(type,{key,index});
    return index;
  }
  private build(only?: ReadonlySet<string>) {
    this.assertCurrent();
    const observedById = new Map<string,Observation>();
    const idle = this.host.inventory && !this.host.active() && !this.offered && !this.tools.size;
    const knownTools = idle ? idleDeclarations(this.binding, this.host.inventory!.vault) : this.tools.values();
    const definitions = [...knownTools, ...this.definitions(only)];
    const known = new Set(definitions.map(d => d.id));
    const receipts = observations(this.report,this.observedTools,this.observedSkills);
    for (const row of [...receipts,...this.host.observations?.() ?? []]) {
      if (row.kind === 'skill' && (this.startedSkills.has(row.name) ||
          definitions.some(d=>d.origin==='builtin' && d.name===row.name))) continue;
      if (typeof row.name !== 'string' || !row.name || row.name.length > 256) continue;
      const host = row.kind === 'tool' && !row.provider && hostName(row.name);
      const def = (host && this.tools.get(host)) || observed(this.binding, row);
      if (!known.has(def.id)) {
        definitions.push(def);
        known.add(def.id);
      }
      observedById.set(def.id,row);
    }
    if (!only) for (const id of this.local.keys()) if (!known.has(id)) this.local.delete(id);
    const snapshot = this.host.status?.();
    const overlapHidden = only ? this.sessionOverlapHidden() : this.sessionOverlapHidden(definitions);
    const grants = this.owner.preferences.wordGrants(() => this.service.destinations(this.binding));
    return definitions.map((definition): CatalogItem => {
      const {id, name, kind, origin, range, description, category, permission, version, provider, locked, supported} = definition;
      const rule = this.rule(definition, overlapHidden);
      const reason = accessTo(rule, kind === 'skill' ? 'load' : 'execute', this.binding, this.grant);
      const status = facts(this.binding, definition, snapshot, observedById.get(id), rule, reason, this.offered);
      if (idle && definition.origin === 'host') {
        status.searchable = false;
        status.callable = status.allowed ? null : false;
        status.registered = null;
        status.visible = null;
        status.reason = reason ?? 'unconfirmed';
      }
      if (!this.host.active() && definition.route === 'document' && status.callable === true) {
        status.callable = null;
        status.reason = 'unconfirmed';
      }
      const words = this.owner.words.peek(definition,grants);
      const keywords = words?.values ?? this.localKeywords(definition);
      const skillPolicy = definition.route === 'document' ? this.policyView(definition,rule) : undefined;
      return {definition, rule, item: {id, name, kind, origin, range, description, category, permission, version,
        provider, mode:skillPolicy?.mode ?? rule.mode, ...(skillPolicy && {skillPolicy}),
        locked, supportedModes:supported, facts:status, keywords,
        keywordSource:words?.source ?? 'local'}};
    });
  }
  private entries(rows: CatalogItem[]): SearchEntry[] {
    return rows.filter(({item}) => item.facts.searchable).map(({item,definition}) => ({
        id:item.id, name:item.name, description:item.description, category:item.category, provider:item.provider,
        version:item.version, keywords:item.keywords, kind:item.kind, mode:item.mode, use:usage(definition,this.binding.engine),
      }));
  }
  private preferences() {
    return this.owner.preferences.view(this.service.destinations(this.binding));
  }
  private revision(rows: CatalogItem[]) {
    return digest([this.key, this.owner.preferences.revision, rows.map(({rule,definition}) => [rule.id,rule.version,rule.mode,rule.allowed,rule.conflict,definition.defaultMode])]);
  }
  currentRevision() { return this.revision(this.build()); }
  view(): CapabilityOverview {
    const rows = this.build();
    const config = this.preferences();
    const summary = discoverySummary(this.entries(rows), config.settings.summaryBudget);
    const limitations = ['实际可见性以本会话驱动回执为准。调整策略不能删除历史中已经注入的内容。'];
    if (!this.host.active()) limitations.push('当前没有运行中的会话进程。宿主工具仅列静态定义，启动后重新核对注册和权限。');
    const policy = adapterPolicy(this.binding.engine);
    if (policy?.startupSkills === 'fixed' && this.startedSkills.size) {
      limitations.push('启动清单需重开会话后更新。驱动处理常驻技能时，中文点名和通用目录占位符可能无法展开。');
    }
    if (policy?.capabilityNote) limitations.push(policy.capabilityNote);
    if (rows.some(x=>x.definition.origin === 'shared' && x.definition.conflict)) {
      limitations.push('共享目录或原生报告中存在同名技能。请核对来源，宿主不会再次加载有歧义的正文。');
    }
    if (rows.some(x=>x.definition.route === 'unmanaged')) limitations.push('原生及外部 MCP 仅列观察到的条目，无法通过此目录接管。');
    if (engineTools(this.binding.engine).route === 'native' && !this.host.status?.()?.driver) limitations.push('正在等待 Pi 工具回执。');
    this.scheduleWords(rows);
    return {...config, revision:this.revision(rows), items:rows.map(r=>r.item), summary, limitations, events:this.events.rows()};
  }
  summary() {
    // Source grouping is useful in the management view, not in the model's index.
    const entries = this.entries(this.build()).map(({provider: _provider, ...entry}) => entry);
    return discoverySummary(entries, this.owner.preferences.view({}).settings.summaryBudget).text;
  }
  edit(input: CapabilityEdit) {
    const rows = this.build();
    const row = rows.find(({rule}) => rule.id === input.id);
    requireSafe(row && input.revision === this.revision(rows) && (input.mode !== undefined || input.keywords !== undefined));
    const {definition} = row;
    if (input.mode !== undefined) {
      requireSafe(!definition.locked && (input.mode === null
        ? definition.route === 'document'
        : definition.supported.includes(input.mode)));
      if (row.item.skillPolicy?.block) requireSafe(input.mode === 'disabled' || input.mode === null);
    }
    const words = input.keywords;
    requireSafe(words === undefined || words === null || (Array.isArray(words) && words.length <= 12
      && words.every(w=>typeof w === 'string' && w.trim() && w.length <= 40)));
    this.owner.preferences.update(input.id, input.mode, words === undefined ? undefined : words === null ? null :
      {source:'manual', values:cleanKeywords(words), fingerprint:''},false,definition.installation);
    if (words !== undefined) this.owner.words.reload(input.id, this.owner.preferences.values()[input.id]);
    this.service.invalidate(this.key, input.mode !== undefined ? input.id : undefined);
    return this.view();
  }
  configure(input: CapabilitySettingsInput) {
    requireSafe(input.revision === this.revision(this.build()));
    this.owner.preferences.configure(input,this.service.destinations(this.binding));
    this.service.invalidate(this.key);
    return this.view();
  }
  private readonly indexing = new Map<string,AbortSignal>();
  private scheduleWords(rows: CatalogItem[]) {
    const routes = this.service.destinations(this.binding);
    const grants = this.owner.preferences.wordGrants(() => routes);
    if (!grants.auxiliary && !grants.recent) return;
    const signal = this.generation.signal;
    // Two workers per view, with a second, process-wide limit in the service. An open
    // management panel must not attach a listener or launch a process for every item.
    const pending = rows.filter(({item,definition:d}) =>
      item.facts.searchable && usableText(d.name,d.description)
      && !this.owner.words.peek(d,grants) && this.indexing.get(d.id) !== signal);
    for (const {definition:d} of pending) this.indexing.set(d.id,signal);
    const next = pending.values();
    const work = async () => {
      for (const {definition:d} of next) {
        try {
          if (signal.aborted) continue;
          const sources: Generators = {};
          const job = new AbortController();
          const live = AbortSignal.any([signal,job.signal]);
          for (const key of ['auxiliary','recent'] as const) {
            const target = routes[key];
            if (!target || grants[key] !== target.stamp) continue;
            sources[key] = metadata => this.service.generate(target.account,job,live,async () => {
              this.assertCurrent();
              const current = d.kind === 'skill' ? this.definitions().find(x=>x.id === d.id) : this.tools.get(d.name);
              requireSafe(current && current.version === d.version && isIndexable(this.rule(current),this.binding)
                && !this.owner.words.peek(current,grants));
              const allowed = this.owner.preferences.wordGrants(() => this.service.destinations(this.binding));
              requireSafe(allowed[key] === target.stamp);
              return target.generate({name:metadata.name, description:metadata.description},live);
            });
          }
          await this.owner.words.get(d,sources,live,grants);
        } catch { /* The local index remains usable even when a write or a request failed. */ }
        finally { if (this.indexing.get(d.id) === signal) this.indexing.delete(d.id); }
      }
    };
    if (pending.length) void work();
    if (pending.length > 1) void work();
  }

  async search(input: CapabilityQuery, parent?: AbortSignal,
               activate?: (names:string[]) => Promise<void>): Promise<CapabilityMatches> {
    this.assertCurrent();
    requireSafe(input && typeof input.query === 'string' && !!input.query.trim() && input.query.length <= 1024
      && ['tool','skill','all'].includes(input.type ?? 'all')
      && (input.limit === undefined || Number.isSafeInteger(input.limit) && input.limit > 0));
    const id = this.events.start('search');
    const signal = parent ? AbortSignal.any([parent, this.generation.signal]) : this.generation.signal;
    const cancel = () => this.events.note(id,'cancel-requested');
    signal.addEventListener('abort', cancel, {once:true});
    try {
      signal.throwIfAborted();
      const rows = this.build(), entries = this.entries(rows);
      const byId = new Map(rows.map(r => [r.rule.id, r.definition]));
      const overlapHidden = this.sessionOverlapHidden(rows.map(r => r.definition));
      this.scheduleWords(rows);
      const safe = usableText(input.query) && entries.every(r =>
        (input.type && input.type !== 'all' && r.kind !== input.type)
        || usableText(r.name,r.description,r.category,...r.keywords));
      const external = safe && this.preferences().settings.allowDecision;
      const result = await discover(entries,input.query,{
        signal, type:input.type, limit:input.limit,
        fallback: eligible => this.localRanking(input.type ?? 'all',eligible),
        allowed: r => {
          const d = byId.get(r.id);
          return !!d && !signal.aborted && d.version === r.version && isIndexable(this.rule(d, overlapHidden),this.binding);
        },
        ...(external && {decide: (business, request, abort) => {
          this.assertCurrent();
          // Recheck the exact instructions after discovery has normalized and grouped metadata.
          requireSafe(request.questions.every(q=>usableText(q.instructions ?? '')));
          return this.service.decisions.decide(business, request, this.preferences().settings.allowDecision, abort);
        }}),
      });
      signal.throwIfAborted();
      this.assertCurrent();
      if (result.hits.length) {
        const current = this.hitVersions(result.hits);
        result.hits = result.hits.filter(r=>current.get(r.id) === byId.get(r.id)?.version);
        if (result.hits.length) this.events.note(id,'hit',{count:result.hits.length});
        const names = activate && this.activations(result.hits);
        if (activate && names?.length) {
          const check = this.guardHits(result.hits,current);
          signal.throwIfAborted();
          await activate(names);
          signal.throwIfAborted();
          check();
        }
      }
      this.events.note(id,'success',{count:result.hits.length});
      if (result.method === 'bm25' && this.preferences().settings.allowDecision
          && entries.some(r=>!input.type || input.type==='all' || r.kind===input.type)) {
        return {...result, fallback: safe ? 'unavailable' : 'private'};
      }
      return result;
    } catch {
      this.events.note(id,signal.aborted?'cancelled':'error',{reason:signal.aborted?'interrupted':'failed'});
      throw Error('能力检索已中止');
    } finally { signal.removeEventListener('abort',cancel); }
  }
  /** The existing tools/list boot pass is the sole source of eligible host definitions. */
  offer(specs: readonly Offered[], pluginDir?: string) {
    this.assertCurrent();
    const incoming = new Map<string,Definition>();
    for (const spec of specs) {
      const d = tool(this.binding,spec);
      if (!d) continue;
      requireSafe(!incoming.has(d.name));
      incoming.set(d.name,d);
    }
    for (const [name,before] of this.tools) if (incoming.get(name)?.version !== before.version) {
      this.grant?.forget(before.id);
      for (const op of this.calls) if (op.rule.id === before.id) op.cancel('revoked');
    }
    this.tools.clear();
    for (const [name,d] of incoming) this.tools.set(name,d);
    if (pluginDir) this.plugin = pluginDir;
  }
  boot(names: readonly string[], residentSkills: readonly string[] = []) {
    this.assertCurrent();
    this.offered = new Set(names.map(n => hostName(n) ?? n));
    this.startedSkills.clear();
    for (const name of residentSkills) this.startedSkills.add(name);
  }
  toolMode(name: string) {
    this.assertCurrent();
    const def = this.tools.get(hostName(name) ?? '');
    return def && this.rule(def).mode;
  }
  private authorizedTool(name: string) {
    this.assertCurrent();
    const def = this.tools.get(hostName(name) ?? '');
    if (!def || this.offered && !this.offered.has(def.name)) return;
    const rule = this.rule(def);
    if (!accessTo(rule,'execute',this.binding,this.grant)) return rule;
  }
  permitsTool(name: string) {
    try { return !!this.authorizedTool(name); } catch { return false; }
  }
  requestedModes() {
    this.assertCurrent();
    const modes = new Map<string,CapabilityMode>();
    for (const def of this.tools.values()) {
      const rule = this.rule(def);
      const mode = rule.mode === 'manual'
        ? this.grant?.permits(rule,this.binding) ? 'resident' : 'disabled'
        : rule.mode;
      modes.set(def.reference!,mode);
    }
    return Object.fromEntries(modes);
  }
  /** Re-read each selected document and any homonyms from both scopes. The
   * earlier discovery pass does not authorize a later disclosure or activation. */
  private hitVersions(hits: CapabilityMatches['hits']) {
    const names = new Set(hits.filter(r=>r.kind==='skill').map(r=>r.name.normalize('NFC').toLowerCase()));
    return new Map(this.entries(this.build(names)).map(r=>[r.id,r.version]));
  }
  guardHits(hits: CapabilityMatches['hits'], before = this.hitVersions(hits)) {
    const signal = this.generation.signal;
    const check = (current: Map<string,string>) => {
      signal.throwIfAborted();
      requireSafe(hits.every(hit=>before.has(hit.id) && before.get(hit.id)===current.get(hit.id)));
    };
    check(before);
    return () => check(this.hitVersions(hits));
  }
  activations(hits: CapabilityMatches['hits']) {
    this.assertCurrent();
    if (engineTools(this.binding.engine).route !== 'native') return [];
    const defs = new Map([...this.tools.values()].map(d=>[d.id,d]));
    return hits.flatMap(hit=>{
      const d = defs.get(hit.id);
      return d && this.rule(d).mode === 'deferred' && this.permitsTool(d.name) ? [d.reference!] : [];
    }).slice(0,3);
  }
  blockedTools() {
    return [...this.tools.values()].filter(d => !this.permitsTool(d.name)).map(d=>d.reference!);
  }
  beginTool(name: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const rule = this.authorizedTool(name);
    if (!rule || rule.mode === 'manual' && [...this.calls].some(op=>op.rule.id===rule.id)) {
      const definition = this.tools.get(hostName(name) ?? '');
      const reason = definition && accessTo(this.rule(definition),'execute',this.binding,this.grant);
      this.events.start('denied',definition,rule ? 'duplicate' : reason ?? (definition ? 'restart' : 'missing'));
      throw Error('工具未获授权');
    }
    const current = this.grant;
    const op = new Operation(this.events,rule,signal,done => {
      this.calls.delete(done);
      if (done.manual) {
        current?.forget(rule.id);
        this.notify();
      }
    });
    this.calls.add(op);
    return op;
  }
  async invoke<T extends {isError?: boolean}>(name: string, signal: AbortSignal | undefined,
          execute: (signal: AbortSignal, op: Operation) => Promise<T>) {
    const op = this.beginTool(name,signal);
    try {
      op.signal.throwIfAborted();
      const result = await execute(op.signal,op);
      let now: AccessRule | undefined;
      try { now = this.authorizedTool(name); } catch { /* session or account was retired */ }
      const withheld = !now || now.version !== op.rule.version || op.signal.aborted;
      // A cancellation request cannot undo an executor result. Preserve the observed
      // outcome and withhold the payload if the caller no longer has access.
      op.resolved(!!result.isError,withheld);
      if (withheld) throw Error('调用结果已拦截，操作可能已生效，请勿自动重试');
      return result;
    } catch (e) {
      op.rejected(e);
      throw e;
    }
  }
  effectiveSkills(original: Record<string,SkillMode>) {
    const result = {...original};
    for (const [name,policy] of this.skillPolicies()) result[name] = textMode(policy.mode);
    return result;
  }
  delegateVersion(name: string, cwd: string) {
    try {
      const pack = parsePackSkill(name);
      const docs = this.definitions();
      const entry = docs.find(d=>d.name === (pack ? 'cosyee:' + pack.pack : name));
      if (!entry) return;
      const rule = this.rule(entry, this.sessionOverlapHidden(docs));
      if (!isIndexable(rule,this.binding)) return;
      if (entry.origin === 'shared' && path.relative(this.binding.project,cwd) !== '') return;
      return digest([this.key, entry.id, entry.version, rule.mode]);
    } catch { return; }
  }
  private deliver(def: Definition, grant?: CapabilityGrant, overlapHidden?: ReadonlySet<string>): SkillRef {
    const rule = this.rule(def, overlapHidden);
    const reason = accessTo(rule,'load',this.binding,grant);
    if (!def.document || reason || this.delivered.has(def.id)) {
      this.events.start('denied',rule,reason ?? (def.document ? 'duplicate' : 'missing'));
      throw Error('技能未启用、已经交付或需要用户点名');
    }
    if (grant && rule.mode === 'manual') requireSafe(grant.claim(rule,this.binding));
    const id = this.events.start('load',rule);
    try {
      const doc = def.document();
      requireSafe(doc.root && doc.name === def.name && doc.body.length <= SKILL_BODY_MAX);
      this.delivered.add(def.id);
      this.events.note(id,'success');
      return doc;
    } catch {
      this.events.note(id,'error',{reason:'stale'});
      throw Error('技能已变化或执行环境无法读取');
    }
  }
  load(reference: string) {
    this.assertCurrent();
    const docs = this.definitions();
    const choices = docs.filter(d => d.id === reference || d.name === reference);
    if (choices.length !== 1) {
      this.events.start('denied',undefined,choices.length ? 'collision' : 'missing');
      throw Error('技能未启用、已经交付或需要用户点名');
    }
    // A driver cannot claim an unconsumed user mention by supplying a name, path or id.
    const def = choices[0];
    const doc = this.deliver(def, undefined, this.sessionOverlapHidden(docs));
    this.loaded.set(def.id, digest([def.version, def.installation, doc.root]));
    return doc;
  }
  /** Internal only. Never serialize the result. Read must supply the actual execution
   * site (not the catalog environment) and run its normal path approval and sandbox. */
  resolveSkillReference(site: string, name: string, relative: string) {
    try {
      this.assertCurrent();
      requireSafe(site === 'local' && this.binding.environment === 'local' && this.host.allowed('tool','Read'));
      requireSafe(typeof name === 'string' && typeof relative === 'string' && relative.length <= 140);
      const docs = this.definitions();
      const choices = docs.filter(d => d.name === name);
      const def = choices[0];
      requireSafe(choices.length === 1 && def.document && !def.conflict && this.delivered.has(def.id)
        && this.loaded.has(def.id) && !accessTo(this.rule(def,this.sessionOverlapHidden(docs)),'load',this.binding));
      const doc = def.document();
      requireSafe(doc.name === name && this.loaded.get(def.id) === digest([def.version, def.installation, doc.root]));
      return referenceTarget(doc, relative);
    } catch { throw Error('技能参考文件不可用'); }
  }
  expand(text: string, messageId?: string, steer = false) {
    this.assertCurrent();
    const mark = this.service.ingress.take(this.binding.session,this.key,text,messageId,steer);
    if (!mark) return text;
    const selected = explicitMentions(text);
    if (!selected.size) return text;
    const docs = this.definitions();
    const overlapHidden = this.sessionOverlapHidden(docs);
    const rules = [...docs,...this.tools.values()].map(d=>this.rule(d, overlapHidden));
    const token = new CapabilityGrant(this.binding,rules,'user',text);
    // A queued or steered message cannot lend a tool authorization to the currently executing turn.
    if (!mark.busy) {
      this.grant?.close();
      this.grant = token;
      this.delivered.clear();
      this.loaded.clear();
    }
    const content = [];
    const startup = adapterPolicy(this.binding.engine)?.startupSkills;
    const native = engineTools(this.binding.engine).route === 'native';
    try {
      for (const def of docs) {
        const rule = this.rule(def, overlapHidden);
        if (!token.permits(rule,this.binding) || this.delivered.has(def.id)) continue;
        // The frozen driver already expands its startup set. Never append the same skill twice.
        if (this.startedSkills.has(def.name) && (startup === 'fixed'
            || (startup === 'slash' && /^\/([^\s/]+)(?:\s|$)/.exec(text)?.[1] === def.name))) {
          this.delivered.add(def.id);
          continue;
        }
        if (mark.busy && !native) continue;
        const doc = this.deliver(def,token,overlapHidden);
        content.push({name:doc.name, body:doc.body, dir:doc.root});
      }
      if (this.tools.size && [...this.tools.values()].some(d=>token.permits(this.rule(d, overlapHidden),this.binding))) this.notify();
      return content.length ? text+'\n\n'+renderSkillBlock(content,TASK_SKILL_NOTE) : text;
    } finally { if (mark.busy) token.close(); }
  }
  endTurn() {
    const had = !!this.grant;
    this.grant?.close();
    this.grant = undefined;
    this.delivered.clear();
    this.loaded.clear();
    for (const op of this.calls) if (op.manual) op.cancel();
    if (had) this.notify();
  }
  onRefresh(cb: () => void) {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }
  private notify() {
    for (const cb of this.listeners) {
      try { cb(); } catch { /* Receipt is unknown until the next driver acknowledgement. */ }
    }
  }
  refreshSkills(names: ReadonlySet<string>) {
    this.loaded.clear();
    this.indices.clear();
    this.generation.abort();
    this.generation = new AbortController();
    for (const name of names) {
      for (const range of ['global','project'] as const) {
        const id = capabilityId(this.binding,{name,kind:'skill',range,origin:'shared',provider:'agents'});
        this.owner.words.invalidate(id);
        this.grant?.forget(id);
      }
    }
    this.notify();
    this.changedPolicy();
  }
  private changedPolicy() {
    try { this.host.policyChanged?.(); } catch { /* best effort. The execution guard always reads live policy. */ }
  }
  refresh(revokedId?: string) {
    this.loaded.clear();
    this.indices.clear();
    this.generation.abort();
    this.generation = new AbortController();
    if (revokedId) this.grant?.forget(revokedId);
    // A one-turn grant cannot revive when a temporarily revoked privilege is restored.
    if (this.grant) for (const d of this.tools.values()) {
      if (!this.permitsTool(d.name)) this.grant.forget(d.id);
    }
    for (const op of this.calls) {
      if (!this.permitsTool(op.rule.name)) op.cancel('revoked');
    }
    this.notify();
    this.changedPolicy();
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.listeners.clear();
    this.indices.clear();
    this.local.clear();
    this.endTurn();
    this.generation.abort();
    for (const op of this.calls) op.cancel();
    this.service.retire(this);
  }
}
