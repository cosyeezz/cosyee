import type { SkillSyncSelection } from '@cosyee/shared';
import type { DecisionVault } from '../decisionEngine/credentials.js';
import { DecisionService, type DecisionTransport, type SavedRegistry } from '../decisionEngine/service.js';
import { digest, scopeKey, Timeline, type Binding } from './access.js';
import { KeywordCache, type GenerateWords } from './discovery.js';
import { readState, requireSafe, saveState } from './files.js';
import { TrustedIngress } from './ingress.js';
import { GlobalSkillChoices, Preferences, type Destination } from './preferences.js';
import { CapabilitySession, type CapabilityHost } from './session.js';
import { SkillLibrary } from './skills.js';

export interface WordRoute extends Destination {
  /** Internal only, never part of the client projection. */
  account: string;
  generate: (metadata: Parameters<GenerateWords>[0], signal: AbortSignal) => Promise<string[]>;
}
export interface CapabilityOptions {
  state: string;
  transport?: DecisionTransport;
  vault?: DecisionVault;
  generation?: (engine: string, account: string) => number | undefined;
  succeeded?: (scope: Binding, model?: string | null) => void;
  routes?: (scope: Binding) => {auxiliary?: WordRoute; recent?: WordRoute};
}
export interface PolicyOwner {
  preferences: Preferences;
  words: KeywordCache;
}

/** Owned by one startServer instance. A policy is shared, but grants and receipts never are. */
export class CapabilityService {
  readonly decisions: DecisionService;
  readonly choices: GlobalSkillChoices;
  readonly ingress = new TrustedIngress();
  private readonly timelines = new Map<string, Timeline>();
  private readonly sessions = new Map<string, CapabilitySession>();
  private readonly owners = new Map<string, PolicyOwner>();
  private closed = false;
  private generating = 0;
  private readonly generatorAccounts = new Map<AbortController, string>();
  private pending: Array<() => void> = [];

  constructor(private readonly options: CapabilityOptions) {
    this.choices = new GlobalSkillChoices(options.state);
    const file = 'decision-services.json';
    try {
      const saved = readState<SavedRegistry | undefined>(options.state, file, undefined);
      this.decisions = new DecisionService(options.transport, value => saveState(options.state, file, value), saved, false, options.vault);
    } catch {
      // A corrupt optional registry must not break chat startup, send a request or be overwritten as empty.
      this.decisions = new DecisionService(undefined, undefined, undefined, true, options.vault);
    }
  }
  get state() { return this.options.state; }
  timeline(scope: Binding) {
    const key = digest([scopeKey(scope), scope.session]);
    let log = this.timelines.get(key);
    if (!log) {
      if (this.timelines.size >= 128) this.timelines.delete(this.timelines.keys().next().value!);
      log = new Timeline();
      this.timelines.set(key, log);
    }
    return log;
  }
  succeeded(session: CapabilitySession, model?: string | null) {
    if (this.closed) return;
    try {
      session.assertCurrent();
      this.options.succeeded?.(session.binding,model);
    } catch { /* A retired caller or an unavailable model must not affect a completed turn. */ }
  }
  destinations(scope: Binding) {
    const routes = this.options.routes?.(scope);
    return { decision: this.decisions.destination(), auxiliary: routes?.auxiliary, recent: routes?.recent };
  }
  /** Bound background work across projects. Revoked work checks its destination again after queuing. */
  async generate<T>(account: string, job: AbortController, signal: AbortSignal, run: () => Promise<T>) {
    this.generatorAccounts.set(job, account);
    try { return await this.enqueue(run,signal); }
    finally { this.generatorAccounts.delete(job); }
  }
  private async enqueue<T>(run: () => Promise<T>, signal: AbortSignal) {
    signal.throwIfAborted();
    requireSafe(!this.closed && this.pending.length < 1024);
    if (this.generating >= 2) {
      await new Promise<void>((resolve, reject) => {
        const start = () => { signal.removeEventListener('abort', cancel); resolve(); };
        const cancel = () => {
          const i = this.pending.indexOf(start);
          if (i >= 0) this.pending.splice(i, 1);
          reject(new Error('取消'));
        };
        signal.addEventListener('abort', cancel, { once: true });
        this.pending.push(start);
      });
    } else this.generating++;
    try {
      signal.throwIfAborted();
      requireSafe(!this.closed);
      return await run();
    } finally {
      const next = this.pending.shift();
      if (next) next();
      else this.generating--;
    }
  }
  private policy(scope: Binding) {
    const key = scopeKey(scope);
    let owner = this.owners.get(key);
    if (!owner) {
      const preferences = new Preferences(this.state, key);
      const words = new KeywordCache(preferences.values(), (id, value) => preferences.update(id, undefined, value ?? null, true));
      owner = { preferences, words };
      this.owners.set(key, owner);
    }
    return owner;
  }
  private identify(raw: Binding): Binding {
    if (!this.options.generation) return {...raw};
    const generation = this.options.generation(raw.engine,raw.account);
    requireSafe(generation !== undefined && Number.isSafeInteger(generation) && generation > 0);
    return {...raw,generation};
  }
  open(host: CapabilityHost) {
    requireSafe(!this.closed);
    const scope = this.identify(host.current());
    requireSafe(typeof scope.session === 'string' && !!scope.session);
    const previous = this.sessions.get(scope.session);
    if (previous) {
      previous.close();
      if (scopeKey(scope) !== scopeKey(previous.binding)) this.ingress.clear(scope.session);
    }
    const session = new CapabilitySession(this, this.policy(scope), host, scope);
    this.sessions.set(scope.session, session);
    return session;
  }
  get(id: string) {
    const session = this.sessions.get(id);
    if (session && this.options.generation) {
      const {engine,account,generation} = session.binding;
      if (generation !== this.options.generation(engine,account)) {
        this.forget(id);
        return;
      }
    }
    return session;
  }
  forgetAccounts(matches: (id: string) => boolean) {
    // A generator can use a separately authorized account, unrelated to the chat owner.
    for (const [job,account] of this.generatorAccounts) if (matches(account)) job.abort();
    for (const [id, session] of [...this.sessions]) if (matches(session.binding.account)) this.forget(id);
    this.ingress.clearAccounts(matches);
  }
  retire(session: CapabilitySession) {
    const id = session.binding.session;
    if (this.sessions.get(id) === session) this.sessions.delete(id);
    if (![...this.sessions.values()].some(other => other.key === session.key)) {
      this.owners.get(session.key)?.words.invalidate();
      this.owners.delete(session.key);
    }
  }
  accept(id: string, message: string, text: string, initial?: Binding) {
    if (this.closed || !/[@/]/.test(text)) return;
    const binding = this.get(id)?.binding ?? (initial && this.identify(initial));
    if (binding?.session !== id) return;
    this.ingress.accept(id, message, text, scopeKey(binding), binding.account);
  }
  reset() {
    for (const session of [...this.sessions.values()]) session.close();
    this.ingress.clear();
  }
  forget(id: string) {
    this.sessions.get(id)?.close();
    this.ingress.clear(id);
  }
  invalidate(key?: string, revokedId?: string) {
    for (const [id, owner] of this.owners) if (!key || key === id) owner.words.invalidate();
    for (const session of this.sessions.values()) {
      if (!key || session.key === key) session.refresh(revokedId);
    }
  }
  native(session: CapabilitySession) {
    return new SkillLibrary(session.environment()).scan();
  }
  synchronize(session: CapabilitySession, rows: SkillSyncSelection[]) {
    const global = new Set<string>(), here = new Set<string>();
    const results = new SkillLibrary(session.environment()).sync(rows, (range, name) => {
      if (range === 'global') global.add(name);
      here.add(name);
    });
    // A mixed batch must not send project names or invalidate grants in unrelated projects.
    if (here.size) for (const active of this.sessions.values()) {
      if (active.binding.environment !== session.binding.environment) continue;
      const names = active.binding.project === session.binding.project ? here : global;
      if (names.size) active.refreshSkills(names);
    }
    return results;
  }
  refreshSkills(names: ReadonlySet<string>, project:string | null, environment='local') {
    for (const active of this.sessions.values()) {
      if (active.binding.environment !== environment) continue;
      if (!project || active.binding.project === project) active.refreshSkills(names);
    }
  }
  close() {
    this.closed = true;
    for (const session of [...this.sessions.values()]) session.close();
    this.ingress.clear();
    for (const owner of this.owners.values()) owner.words.invalidate();
    this.owners.clear();
    this.timelines.clear();
    this.decisions.close();
  }
}
