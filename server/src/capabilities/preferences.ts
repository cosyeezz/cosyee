import { randomUUID } from 'node:crypto';
import type {
  CapabilityMode, CapabilityOverview, CapabilityPreferences, CapabilitySettingsInput, SkillMode,
} from '@cosyee/shared';
import { digest, scopedCapabilityId } from './access.js';
import { cleanKeywords, type KeywordRow, type WordGrants } from './discovery.js';
import { readState, requireSafe, saveState } from './files.js';

export interface Destination {
  label: string;
  /** Sensitive account identities or URLs are never serialized into the consent displayed to the client. */
  stamp: string;
}
export interface Destinations {
  decision?: Destination;
  auxiliary?: Destination;
  recent?: Destination;
}
interface Stored {
  revision: string;
  modes: Record<string, CapabilityMode>;
  installations?: Record<string, string>;
  words: Record<string, KeywordRow>;
  budget: number;
  permissions: Partial<Record<keyof Destinations, string>>;
}
const defaultState = (): Stored => ({
  revision: randomUUID(), modes: {}, words: {}, budget: 512, permissions: {},
});
const keys = ['decision', 'auxiliary', 'recent'] as const;
export const modes: CapabilityMode[] = ['resident', 'deferred', 'manual', 'disabled'];
const validId = (id: string) => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id);
function verify(state: Stored) {
  requireSafe(state && typeof state.revision === 'string' && state.permissions
    && Number.isInteger(state.budget) && state.budget >= 0 && state.budget <= 4096);
  for (const [id, mode] of Object.entries(state.modes)) requireSafe(validId(id) && modes.includes(mode));
  for (const [id, installation] of Object.entries(state.installations ?? {})) requireSafe(validId(id) && validId(installation));
  for (const [id, entry] of Object.entries(state.words)) {
    requireSafe(validId(id) && entry && ['local', 'manual', 'recent', 'auxiliary'].includes(entry.source)
      && typeof entry.fingerprint === 'string' && Array.isArray(entry.values));
    entry.values = cleanKeywords(entry.values);
  }
  return state;
}

export function consent(key: string, targets: Destinations) {
  return digest([key, keys.map(k => targets[k]?.stamp)]);
}

type Choices = Record<string, Record<string, string>>;

/** The legacy control is global by name, but opting in is specific to a scoped installation.
 * Invalidation must also reach projects and accounts with no open sessions. */
export class GlobalSkillChoices {
  private readonly file = 'shared-choices.json';
  private data?: Choices;
  private epochs = new Map<string,string>();
  constructor(private readonly state: string) {
    try {
      const data = readState<Choices>(state, this.file, {});
      requireSafe(data && typeof data === 'object' && !Array.isArray(data));
      for (const [name, group] of Object.entries(data)) {
        requireSafe(validId(name) && group && typeof group === 'object' && !Array.isArray(group));
        for (const [id, installation] of Object.entries(group)) requireSafe(validId(id) && validId(installation));
      }
      this.data = data;
    } catch { /* No implicit global opt-ins on unreadable state. Never overwrite it as empty. */ }
  }
  get available() { return !!this.data; }
  revision(name: string) { return this.epochs.get(name); }
  follows(name: string, id: string, installation: string) {
    return this.data?.[digest(name)]?.[id] === installation;
  }
  /** Run before a switch. Never resurface an old opt-in after an off/manual interval. */
  revoke(modes: Record<string,SkillMode>, before: Record<string,SkillMode>) {
    if (!this.data) return;
    const next = {...this.data};
    const revoked: string[] = [];
    for (const [name, mode] of Object.entries(modes)) {
      if (mode === 'on' && before[name] === 'on') continue;
      const key = digest(name);
      if (next[key]) {
        delete next[key];
        revoked.push(name);
      }
    }
    if (revoked.length) this.commit(next, revoked);
  }
  confirm(targets: Map<string, {id:string; installation:string}>) {
    requireSafe(this.data);
    const next = {...this.data};
    for (const [name, {id, installation}] of targets) {
      requireSafe(validId(id) && validId(installation));
      const key = digest(name);
      next[key] = {...next[key], [id]:installation};
    }
    this.commit(next, targets.keys());
  }
  private commit(next: Choices, names: Iterable<string>) {
    saveState(this.state, this.file, next);
    this.data = next;
    for (const name of names) this.epochs.set(name, randomUUID());
  }
}

/** A single owner is shared by all sessions of this exact engine, account and project. */
export class Preferences {
  private data: Stored;
  private readonly file: string;
  constructor(private readonly state: string, readonly key: string) {
    requireSafe(validId(key));
    this.file = 'policies-' + key + '.json';
    this.data = verify(readState(this.state, this.file, defaultState()));
  }
  get revision() { return this.data.revision; }
  mode(id: string, installation?: string) {
    const value = this.data.modes[id];
    if (installation && (value === 'resident' || value === 'deferred')
      && this.data.installations?.[id] !== installation) return undefined;
    return value;
  }
  values() { return structuredClone(this.data.words); }
  wordGrants(resolve: () => Destinations): WordGrants {
    const {auxiliary,recent}=this.data.permissions;
    if(!auxiliary&&!recent)return {};
    const targets=resolve();
    return {
      ...(auxiliary && targets.auxiliary?.stamp===auxiliary && {auxiliary}),
      ...(recent && targets.recent?.stamp===recent && {recent}),
    };
  }
  view(destinations: Destinations) {
    const { budget: summaryBudget, permissions } = this.data;
    const valid = (k: keyof Destinations) => !!destinations[k] && permissions[k] === destinations[k]?.stamp;
    const settings: CapabilityPreferences = {
      summaryBudget, allowDecision: valid('decision'), allowAuxiliary: valid('auxiliary'), allowRecent: valid('recent'),
    };
    const labels: CapabilityOverview['destinations'] = {};
    for (const k of keys) if (destinations[k]) labels[k] = destinations[k]?.label;
    return { settings, consentVersion: consent(this.key, destinations), destinations: labels };
  }
  private commit(next: Stored, background = false) {
    if (!background) next.revision = randomUUID();
    saveState(this.state, this.file, next);
    this.data = next;
  }
  configure(input: CapabilitySettingsInput, targets: Destinations) {
    const value = input.summaryBudget;
    requireSafe(Number.isInteger(value) && value >= 0 && value <= 4096
      && input.consentVersion === consent(this.key, targets));
    const permissions: Stored['permissions'] = {};
    for (const [k, enabled] of [['decision', input.allowDecision], ['auxiliary', input.allowAuxiliary],
      ['recent', input.allowRecent]] as const) {
      requireSafe(typeof enabled === 'boolean');
      if (enabled) {
        const destination = targets[k];
        requireSafe(destination);
        permissions[k] = destination.stamp;
      }
    }
    this.commit({ ...this.data, budget: value, permissions });
  }
  update(id: string, mode?: CapabilityMode | null, words?: KeywordRow | null, background = false, installation?: string) {
    if (background) requireSafe(mode === undefined && this.data.words[id]?.source !== 'manual' && words?.source !== 'manual');
    requireSafe(validId(id) && (mode === undefined || mode === null || modes.includes(mode)));
    const next = { ...this.data, modes: { ...this.data.modes }, words: { ...this.data.words } };
    if (mode !== undefined) {
      next.installations = { ...this.data.installations };
      if (installation && (mode === 'resident' || mode === 'deferred')) {
        requireSafe(validId(installation));
        next.installations[id] = installation;
      } else delete next.installations[id];
    }
    if (mode === null) delete next.modes[id];
    else if (mode !== undefined) next.modes[id] = mode;
    if (words === null) delete next.words[id];
    else if (words) next.words[id] = words;
    this.commit(next,background);
  }
}
