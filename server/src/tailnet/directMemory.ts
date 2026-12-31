import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DirectExperience } from '@cosyee/shared';
import { writeJsonAtomicSync } from '../state.js';

type Candidate = DirectExperience & { port: number; reverse: boolean };
type Rule = Candidate & { scope: string; streak: number };
type RecordInput = Pick<Rule, 'scope' | 'peer' | 'title' | 'port' | 'reverse'> & { manual?: boolean };

const LIMIT = 200;
const PAUSE_AFTER = 3;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const nonempty = (value: string) => typeof value === 'string' && !!value.trim();
const count = (n: number) => Number.isSafeInteger(n) && n >= 0;

function valid(input: RecordInput): boolean {
  return nonempty(input.scope) && nonempty(input.peer) && input.peer.length <= 256
    && nonempty(input.title) && input.title.length <= 512
    && Number.isInteger(input.port) && input.port >= 10240 && input.port <= 65535
    && typeof input.reverse === 'boolean' && (input.manual === undefined || typeof input.manual === 'boolean');
}

function ruleId(owner: string, scope: string, port: number, reverse: boolean, manual: boolean): string {
  return hash(JSON.stringify([owner, scope, port, reverse, manual]));
}

function summary(r: Rule): DirectExperience {
  const { id, peer, title, enabled, successes, failures, updatedAt, manual } = r;
  return { id, peer, title, enabled, successes, failures, updatedAt, manual };
}

export class DirectMemory {
  private readonly owner: string;
  private readonly file: string;

  constructor(dataHome: string, owner: string) {
    this.owner = nonempty(owner) ? hash(owner) : '';
    this.file = path.join(dataHome, 'tailnet', 'direct-experiences', `${this.owner}.json`);
  }

  private read(): Rule[] {
    if (!this.owner) return [];
    try {
      if (fs.statSync(this.file).size > 2 * 1024 * 1024) return [];
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (data?.version !== 1 || !Array.isArray(data.rules) || data.rules.length > LIMIT) return [];
      const rules = new Map<string, Rule>();
      for (const r of data.rules as Rule[]) {
        if (!r || !valid(r) || !/^[a-f0-9]{64}$/.test(r.scope) || typeof r.manual !== 'boolean'
          || typeof r.enabled !== 'boolean' || !count(r.successes) || !r.successes || !count(r.failures)
          || !count(r.updatedAt) || !count(r.streak) || r.streak > r.failures
          || r.id !== ruleId(this.owner, r.scope, r.port, r.reverse, r.manual)) continue;
        if ((rules.get(r.id)?.updatedAt ?? -1) >= r.updatedAt) continue;
        rules.set(r.id, { ...summary(r), port: r.port, reverse: r.reverse, scope: r.scope, streak: r.streak });
      }
      return [...rules.values()].sort((a, b) => b.updatedAt - a.updatedAt);
    } catch (err) {
      if (err instanceof SyntaxError || (err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
  }

  private save(rules: Rule[]): void {
    writeJsonAtomicSync(this.file, { version: 1, rules: rules.slice(0, LIMIT) }, 'direct');
  }

  list(): DirectExperience[] {
    return this.read().map(summary);
  }

  manage(action: 'enable' | 'disable' | 'delete' | 'clear', id?: string): void {
    if (!this.owner) return;
    if (action === 'clear') {
      fs.rmSync(this.file, { force: true });
      return;
    }
    const rules = this.read();
    const rule = rules.find(r => r.id === id);
    if (!rule) return;
    if (action === 'delete') return this.save(rules.filter(r => r !== rule));
    if (action !== 'enable' && action !== 'disable') return;
    rule.enabled = action === 'enable';
    if (rule.enabled) rule.streak = 0;
    this.save(rules);
  }

  match(scope: string): Candidate[] {
    if (!nonempty(scope)) return [];
    const key = hash(scope);
    return this.read().filter(r => r.scope === key && r.enabled && !r.manual && r.streak < PAUSE_AFTER)
      .map(r => ({ ...summary(r), port: r.port, reverse: r.reverse }));
  }

  // 只由宿主在验收成功后调用。显示名不参与去重，复验不能覆盖用户停用选择。
  record(input: RecordInput): void {
    if (!this.owner || !input || !valid(input)) return;
    const { peer, title, port, reverse, manual = false } = input;
    const scope = hash(input.scope);
    const id = ruleId(this.owner, scope, port, reverse, manual);
    const rules = this.read();
    const prev = rules.find(r => r.id === id);
    const rule = { id, scope, peer, title, port, reverse, manual, enabled: prev?.enabled ?? !manual,
      successes: (prev?.successes ?? 0) + 1, failures: prev?.failures ?? 0, streak: 0, updatedAt: Date.now() };
    this.save([rule, ...rules.filter(r => r !== prev)]);
  }

  outcome(id: string, success: boolean): void {
    const rules = this.read();
    const rule = rules.find(r => r.id === id);
    if (!rule || rule.manual || !rule.enabled || typeof success !== 'boolean') return;
    if (success) {
      rule.successes++;
      rule.streak = 0;
    } else {
      rule.failures++;
      if (++rule.streak >= PAUSE_AFTER) rule.enabled = false;
    }
    rule.updatedAt = Date.now();
    this.save([rule, ...rules.filter(r => r !== rule)]);
  }
}
