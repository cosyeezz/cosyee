import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import type { PromptSegment } from '@cosyee/shared';
import { assembleDelegatePrompt, assembleMainPrompt, joinPromptSegments } from './assemble.js';
import { mainPromptPreview } from './preview.js';
import { encodeDecision } from '../decisionEngine/protocol.js';
import { contextTail, factory, variables } from './phase3-factory.js';
import type { Boundary, Builtin, ExternalSource, Category, Change, PromptDeps, PromptRequest, Scope, TemplateKey } from './phase3-contract.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
const scopes: Scope[] = ['global','engine','model','project','session'];
const dynamic: Category[] = ['compact','handoff','message','notification','decision','auxiliary'];
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const lines = (...parts: string[]) => parts.filter(Boolean).join('\n\n');
const isBuiltin = (category: Category): category is Builtin => Object.hasOwn(factory, category);
const named = /^(common|custom):[a-zA-Z][\w-]{0,63}$/;
const expand = (text: string, values: Record<string,string>, common?: (key:Category) => string) =>
  text.replace(/{{([\w:-]+)}}/g, (_, name: string) => name.startsWith('common:') ? common!(name as Category) : values[name]);
const externalKinds: ExternalSource[] = ['backend','user','project','memory','mcp','skill'];
interface Snapshot { session:string; text:string; prefix:string; tail:string; versions:number[]; segments:PromptSegment[] }

function validate({ scope, category, id }: TemplateKey, { mode, text }: Change) {
  if (!scopes.includes(scope) || (!isBuiltin(category) && !named.test(category)) || !id || (scope === 'global' && id !== '*')) throw Error('Invalid template key');
  if ((scope === 'session' || scope === 'project') && mode !== 'append') throw Error('Append only');
  if (mode === 'inherit' || mode === 'disable') {
    if (text !== undefined) throw Error('Unexpected text');
    return;
  }
  if (!['replace','append'].includes(mode) || !text?.trim()) throw Error('Invalid template');
  const kind = category.startsWith('custom:') ? 'custom' : category;
  const rest = text.replace(/{{([\w:-]+)}}/g, (token, name: string) => {
    const key = named.test(name) && name.startsWith('common:') ? 'common:ID' : name;
    return Object.hasOwn(variables,key) && variables[key as keyof typeof variables].categories.includes(kind) ? '' : token;
  });
  if (/{{|}}/.test(rest)) throw Error('Invalid variable');
}

// 仅规范化对象键。数组可能含位置相关的 Schema，保留提供方的语义顺序。
function schemaText(value: unknown) {
  return JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k,v[k]])) : v);
}

type Layer = Change & { category: Category; scope: Scope; version: number };
interface Observation {
  versions: number[]; digest: string; prefixDigest: string; order: Category[];
  external: boolean; sources: ExternalSource[]; scope:'application-only'; configured: boolean; preview: false; assembled: true;
  delivered: null; confirmed: null; visible: null;
}

/** 仅离线夹具；默认不保存渲染正文。 */
export class PromptService {
  private readonly db = new DatabaseSync(':memory:');
  // null marks a revoked prefix. Only a successful safe boundary or explicit release clears it.
  private readonly active = new Map<string, { binding:string; revision?:string; layers:Layer[]; staticDigest:string } | null>();
  private readonly capture: boolean;
  private readonly defaults = new Map<Category,number>();
  constructor(private readonly deps: PromptDeps) {
    this.capture = !deps.host && deps.syntheticSnapshots === true;
    this.db.exec(`
      CREATE TABLE versions(version INTEGER PRIMARY KEY, category TEXT, mode TEXT, text TEXT NOT NULL, UNIQUE(category,mode,text));
      CREATE TABLE templates(scope TEXT, id TEXT, category TEXT, version INTEGER REFERENCES versions, PRIMARY KEY(scope,id,category));
      CREATE TABLE snapshot_parts(id INTEGER PRIMARY KEY, body TEXT NOT NULL UNIQUE);
      CREATE TABLE assemblies(seq INTEGER PRIMARY KEY, session TEXT, metadata TEXT,
        prefix_id INTEGER REFERENCES snapshot_parts, tail_id INTEGER REFERENCES snapshot_parts,
        segments_id INTEGER REFERENCES snapshot_parts);
      CREATE INDEX by_session ON assemblies(session,seq);
    `);
    for (const category of Object.keys(factory) as Builtin[]) this.defaults.set(category,this.intern(category,{ mode:'replace',text:factory[category] }));
  }

  close() { this.active.clear(); this.db.close(); }
  snapshot(session:string, seq:number): Snapshot | null {
    if (!this.capture) return null;
    const row = this.db.prepare(`SELECT p.body AS prefix,t.body AS tail,s.body AS segments,a.metadata
      FROM assemblies a JOIN snapshot_parts p ON p.id=a.prefix_id JOIN snapshot_parts t ON t.id=a.tail_id
      JOIN snapshot_parts s ON s.id=a.segments_id WHERE a.session=? AND a.seq=?`).get(session,seq);
    if (!row) return null;
    const prefix = JSON.parse(String(row.prefix)), tail = JSON.parse(String(row.tail));
    return { session,prefix,tail,text:lines(prefix,tail),segments:JSON.parse(String(row.segments)),
      versions:JSON.parse(String(row.metadata)).versions };
  }

  private record(session:string, observation:Observation, prefix:string, tail:string, segments:PromptSegment[]) {
    const metadata = JSON.stringify(observation);
    if (!this.capture) return Number(this.db.prepare('INSERT INTO assemblies(session,metadata) VALUES(?,?)')
      .run(session,metadata).lastInsertRowid);
    // 分开复用稳定前缀、动态尾部和来源片段。全文由同一拼接函数还原，不再存一份。
    const insert = this.db.prepare('INSERT INTO snapshot_parts(body) VALUES(?) ON CONFLICT(body) DO NOTHING');
    const find = this.db.prepare('SELECT id FROM snapshot_parts WHERE body=?');
    const intern = (body:string) => {
      const result = insert.run(body);
      return result.changes ? result.lastInsertRowid : Number(find.get(body)!.id);
    };
    this.db.exec('BEGIN');
    try {
      const { lastInsertRowid } = this.db.prepare(`INSERT INTO assemblies(session,metadata,prefix_id,tail_id,segments_id)
        VALUES(?,?,?,?,?)`).run(session,metadata,intern(JSON.stringify(prefix)),intern(JSON.stringify(tail)),intern(JSON.stringify(segments)));
      this.db.exec('COMMIT');
      return Number(lastInsertRowid);
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  release(session: string) {
    if (this.deps.host && this.deps.host.release(session) !== true) throw Error('Release denied');
    this.active.delete(session);
  }

  private intern(category: Category, {mode,text = ''}: Change) {
    const row = this.db.prepare(`INSERT INTO versions(category,mode,text) VALUES(?,?,?)
      ON CONFLICT(category,mode,text) DO UPDATE SET mode=excluded.mode RETURNING version`).get(category,mode,text)!;
    return Number(row.version);
  }

  save(key: TemplateKey, change: Change) {
    validate(key,change);
    const version = this.intern(key.category,change);
    this.db.prepare('INSERT OR REPLACE INTO templates VALUES(?,?,?,?)').run(key.scope,key.id,key.category,version);
    return version;
  }

  private version(id: number) {
    const row = this.db.prepare('SELECT category,mode,text FROM versions WHERE version=?').get(id);
    if (!row) throw Error('Unknown version');
    return row as unknown as Change & { category: Category };
  }
  compare(a: number,b: number) { return { before:this.version(a), after:this.version(b) }; }
  restore(key: TemplateKey, version: number) {
    const { category,mode,text } = this.version(version);
    if (category !== key.category) throw Error('Wrong category');
    return this.save(key, { mode,text:text || undefined });
  }
  history(session: string, limit = 20) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw Error('Invalid limit');
    return this.db.prepare('SELECT seq,metadata FROM assemblies WHERE session=? ORDER BY seq DESC LIMIT ?').all(session,limit)
      .map(row => ({ seq:Number(row.seq), ...JSON.parse(String(row.metadata)) as Observation }));
  }

  private layers(r: PromptRequest) {
    const select = this.db.prepare('SELECT scope,category,version,mode,text FROM templates JOIN versions USING(category,version) WHERE scope=? AND id=?');
    return scopes.flatMap(scope => select.all(scope,scope === 'global' ? '*' : r[scope])) as unknown as Layer[];
  }

  private segments(r: PromptRequest): PromptSegment[] {
    if (r.role === 'sub') return assembleDelegatePrompt(r.options);
    if (r.bridge) {
      if (!this.deps.bridge) throw Error('Missing offline bridge');
      return this.deps.bridge(r.bridge);
    }
    const { planMode=false,intentTools=false,delegate=null,caveman=null,peer='',global='',report='' } = r.options ?? {};
    return assembleMainPrompt({ planMode,intentTools,delegate,caveman,peer,global,report });
  }

  preview(r: PromptRequest) { return this.render(r,null); }
  assemble(r: PromptRequest, boundary: Boundary = 'continue') {
    if (boundary === null) throw Error('Invalid boundary');
    return this.render(r,boundary);
  }

  private render(r: PromptRequest, boundary: Boundary | null) {
    if (boundary !== null && !['continue','compact','handoff','rebuild'].includes(boundary))
      throw Error('Invalid boundary');
    const host = this.deps.host;
    let grant: ReturnType<PromptDeps['authorize']>;
    try {
      grant = host && host.permit(r,boundary) !== true ? null : this.deps.authorize(r);
      if (!grant) throw Error('Access denied');
    } catch (error) {
      if (this.active.has(r.session)) this.active.set(r.session,null);
      throw error;
    }
    const isolated = r.use === 'decision' || r.use === 'auxiliary';
    if (r.use && !dynamic.includes(r.use) && !(named.test(r.use) && r.use.startsWith('custom:'))) throw Error('Invalid use');
    const binding = JSON.stringify([r.role,r.engine,r.model,r.project]);
    const active = !isolated && boundary === 'continue' ? this.active.get(r.session) : undefined;
    if (host && !isolated && boundary === 'continue' && active === undefined)
      throw Error('Missing binding requires safe boundary');
    if (active === null) throw Error('Revoked prefix requires safe boundary');
    if (active && binding !== active.binding) throw Error('Binding change requires safe boundary');
    const previous = active?.revision === grant.revision ? active : undefined;
    const current = this.layers(r);
    const pinned = previous?.layers ?? current;
    const raw = isolated ? [] : this.segments(r);
    // 旧预览的工具清单不是授权事实，不能直接输出。
    const segments = !isolated && !boundary && r.role === 'main' ? mainPromptPreview({ appPromptParts: () => raw,toolOverrides: () => ({}) },r.session).segments : raw;
    const versions = new Set<number>();
    let configured = false;
    const order: Category[] = [];
    const local: string[] = [];
    const vars = { session:r.session,time:r.time ?? '',state:r.state ?? '' };
    const part = (category: Category, content = '', name = '', layers = dynamic.includes(category) || category.startsWith('custom:') ? current : pinned): string => {
      const values = { ...vars,content,name,task:r.auxiliary?.task ?? '' };
      const common = (key:Category):string => part(key,'','',layers);
      let text = isBuiltin(category) ? expand(factory[category],values) : '';
      order.push(category);
      const initial = this.defaults.get(category);
      if (initial) versions.add(initial);
      else if (!layers.some(l => l.category === category)) throw Error('Unknown template');
      for (const layer of layers) {
        if (layer.category !== category) continue;
        configured = true;
        versions.add(layer.version);
        if (layer.mode === 'inherit') continue;
        const value = expand(layer.text ?? '',values,common);
        if (layer.scope === 'session' || layer.scope === 'project') local.push(value);
        else if (layer.mode === 'append') text = lines(text,value);
        else text = layer.mode === 'disable' ? '' : value;
      }
      return text;
    };
    let prefix: string, tail: string, staticDigest = '';
    if (r.use === 'decision' || r.use === 'auxiliary') {
      // 单独构造业务请求，不带会话、工具、技能或历史。仅复用协议校验，不连接服务。
      prefix = lines(part(r.use),...local);
      if (!prefix) throw Error('Disabled model template');
      if (r.use === 'decision') {
        if (!r.decision) throw Error('Missing decision');
        const payload = encodeDecision({ id:'fixture',label:'fixture',protocol:'compatible',url:'',auth:'none',model:r.model,
          timeoutMs:1,threshold:0,configured:false },r.decision);
        tail = JSON.stringify(payload);
      } else {
        if (!r.auxiliary || !['translate','title','keywords'].includes(r.auxiliary.task)) throw Error('Missing auxiliary task');
        tail = r.auxiliary.content;
      }
    } else {
      const body = joinPromptSegments(segments.filter(s => !s.id.endsWith(':peer')));
      // 只固定同代授权下的静态正文；工具、技能仍逐次按当前授权生成。
      if (boundary) staticDigest = hash(body);
      if (previous && previous.staticDigest !== staticDigest) throw Error('Static change requires safe boundary');
      const blocks = [part('base'),part(r.role,body)];
      for (const tool of [...grant.tools].sort((a,b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
        blocks.push(part('tool',tool.description,tool.name),part('parameter',schemaText(tool.inputSchema),tool.name));
      }
      if (grant.skills?.length && !(r.role === 'main' && r.bridge)) blocks.push(part('skill',[...new Set(grant.skills)].sort().join('\n')));
      prefix = lines(...blocks);
      const demand = r.use ? part(r.use) : '';
      tail = lines(...local,joinPromptSegments(segments.filter(s => s.id.endsWith(':peer'))),expand(contextTail,vars),demand);
    }
    const text = lines(prefix,tail);
    const sources = [...new Set([...(grant.sources ?? []),...segments.map(s => s.source.kind)])]
      .filter((source):source is ExternalSource => externalKinds.includes(source as ExternalSource));
    let seq: number | undefined;
    if (boundary) {
      const metadata: Observation = { versions:[...versions],digest:hash(text),prefixDigest:hash(prefix),order,
        sources,external:sources.length > 0,scope:'application-only',configured,
        preview:false,assembled:true,delivered:null,confirmed:null,visible:null };
      seq = this.record(r.session,metadata,prefix,tail,segments);
      if (!isolated && !previous) this.active.set(r.session,{ binding,revision:grant.revision,layers:pinned,staticDigest });
    }
    return { seq,prefix,tail,text,segments,sources,preview:!boundary,versions:[...versions] };
  }
}
