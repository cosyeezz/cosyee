import { randomUUID } from 'node:crypto';
import {
  DEFAULT_PROMPT_COUNTDOWN, type EngineRequest, type PendingPrompt, type PromptCountdownSettings,
  type PromptReply, type ReplyResult,
} from '@cosyee/shared';
import { fault, type EngineSession } from '../contract.js';

type IntentResult = { outcome: 'confirmed' | 'timeout' | 'cancelled' } | { outcome: 'corrected'; text: string };
type Compact = Extract<PendingPrompt, { kind: 'compact' }>;
type Choice = Extract<PromptReply, { kind: 'compactChoice' }>['choice'];
type Entry = {
  prompt: PendingPrompt;
  timer?: ReturnType<typeof setTimeout>;
  held?: boolean;
  remaining?: number;
  intent?: (result: IntentResult) => void;
  compact?: (choice?: Choice) => void;
  replying?: boolean;
};

export interface CardOptions {
  countdown?: () => PromptCountdownSettings;
  onError?: (e: unknown) => void;
}

/** 一个会话只有一组计时器。浏览器断线不暂停倒计时，重放也不会再启动一组。 */
export class SessionCards {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly session: EngineSession, private readonly changed: () => void,
    private readonly options: CardOptions = {},
  ) {}

  list() {
    return Array.from(this.entries.values(), (entry) => ({ ...entry.prompt }));
  }

  private get countdown() {
    return this.options.countdown?.() ?? DEFAULT_PROMPT_COUNTDOWN;
  }

  sync(requests: EngineRequest[]) {
    const ids = new Set(requests.filter(r => r.kind === 'question').map(r => r.requestId));
    for (const [id, entry] of this.entries) {
      if (!entry.intent && !entry.compact && !ids.has(id)) this.drop(id);
    }
    for (const { requestId: id, ...request } of requests) {
      if (request.kind !== 'question') continue;
      const previous = this.entries.get(id);
      if (previous?.intent || previous?.compact) throw fault('CONFLICT', '卡片编号重复');
      if (previous?.prompt.kind === request.kind && !!previous.prompt.stale === !!request.stale) {
        previous.prompt = { ...previous.prompt, ...request, id } as PendingPrompt;
        continue;
      }
      this.drop(id);
      const entry: Entry = { prompt: { ...request, id } };
      this.entries.set(id, entry);
    }
    this.changed();
  }

  intent(understanding: string, toolUseId?: string): Promise<IntentResult> {
    if (!understanding.trim()) throw fault('INVALID_ARGUMENT', '意图不能为空');
    const id = randomUUID();
    return new Promise((intent) => {
      const seconds = this.countdown.intentSeconds;
      const entry: Entry = { intent, prompt: {
        kind: 'intent', id, toolUseId, understanding: understanding.trim(), at: Date.now(),
        seconds, deadline: null, held: false,
      } };
      this.entries.set(id, entry);
      this.reset(entry, seconds);
      this.changed();
    });
  }

  compact(prompt: Compact): Promise<Choice | undefined> {
    if (this.entries.has(prompt.id)) throw fault('CONFLICT', '卡片编号重复');
    return new Promise((compact) => {
      const entry: Entry = { prompt: { ...prompt }, compact };
      this.entries.set(prompt.id, entry);
      this.reset(entry, prompt.seconds);
      this.changed();
    });
  }

  private reset(entry: Entry, seconds: number) {
    const p = entry.prompt;
    if (p.kind !== 'intent' && p.kind !== 'compact') return;
    p.seconds = seconds;
    if (p.kind !== 'compact') p.paused = false;
    entry.remaining = seconds * 1000;
    this.arm(entry);
  }

  private arm(entry: Entry) {
    const p = entry.prompt;
    if (p.kind !== 'intent' && p.kind !== 'compact') return;
    clearTimeout(entry.timer);
    entry.timer = undefined;
    p.held = !!p.seconds && (!!entry.held || (p.kind !== 'compact' && !!p.paused));
    p.deadline = null;
    if (p.kind !== 'compact') p.remainingMs = p.held ? entry.remaining : undefined;
    if (p.held || !p.seconds) return;
    const ms = entry.remaining ?? 0;
    p.deadline = Date.now() + ms;
    entry.timer = setTimeout(() => {
      if (this.entries.get(p.id) !== entry || p.held || entry.replying) return;
      this.drop(p.id);
      entry.intent?.({ outcome: 'timeout' });
      entry.compact?.('check');
      this.changed();
    }, ms);
    entry.timer.unref?.();
  }

  hold(id: string, hold: boolean, manual = false) {
    const entry = this.entries.get(id);
    const p = entry?.prompt;
    if (!entry || !p || (p.kind !== 'intent' && p.kind !== 'compact') || !p.seconds || entry.replying) return false;
    if (p.deadline != null) entry.remaining = Math.max(0, p.deadline - Date.now());
    if (manual && p.kind !== 'compact') p.paused = hold;
    else entry.held = hold;
    this.arm(entry);
    this.changed();
    return true;
  }

  retime(id: string, seconds: number) {
    const entry = this.entries.get(id);
    if (!entry || entry.replying || entry.prompt.kind !== 'intent') return false;
    if (!Number.isInteger(seconds) || (seconds !== 0 && (seconds < 10 || seconds > 1800))) return false;
    this.reset(entry, seconds);
    this.changed();
    return true;
  }

  accepts(id: string, reply: PromptReply) {
    const entry = this.entries.get(id);
    if (!entry || entry.replying) return false;
    switch (entry.prompt.kind) {
      case 'question': return reply.kind === 'skip' || (reply.kind === 'answer' && !!reply.answers
        && typeof reply.answers === 'object' && !Array.isArray(reply.answers)
        && Object.values(reply.answers).every(v => typeof v === 'string'));
      case 'intent': return reply.kind === 'intentConfirm' || (reply.kind === 'intentCorrect' && typeof reply.text === 'string');
      case 'compact': return reply.kind === 'compactChoice' && ['check', 'direct', 'handoff'].includes(reply.choice);
      default: return false;
    }
  }

  async reply(id: string, reply: PromptReply): Promise<ReplyResult> {
    const entry = this.entries.get(id);
    if (!entry || entry.replying) return { ok: false, reason: 'stale' };
    const invalid = { ok: false, reason: 'invalid' };
    if (entry.intent) {
      if (reply.kind === 'intentConfirm') entry.intent({ outcome: 'confirmed' });
      else if (reply.kind === 'intentCorrect' && typeof reply.text === 'string') {
        entry.intent({ outcome: 'corrected', text: reply.text });
      } else return invalid;
    } else if (entry.compact) {
      if (reply.kind !== 'compactChoice' || !['check', 'direct', 'handoff'].includes(reply.choice)) return invalid;
      entry.compact(reply.choice);
    } else {
      if (entry.prompt.kind !== 'question' || (reply.kind !== 'skip' && reply.kind !== 'answer')
          || !this.accepts(id, reply)) return invalid;
      entry.replying = true;
      try {
        return await this.session.reply(id, reply);
      } finally {
        entry.replying = false;
        if (this.entries.get(id) === entry && !this.session.state().requests.some((r) => r.requestId === id)) {
          this.drop(id);
          this.changed();
        }
      }
    }
    this.drop(id);
    this.changed();
    return { ok: true };
  }

  private drop(id: string) {
    clearTimeout(this.entries.get(id)?.timer);
    this.entries.delete(id);
  }

  cancelIntent(id: string) {
    const entry = this.entries.get(id);
    if (!entry?.intent) return false;
    this.drop(id);
    entry.intent({ outcome: 'cancelled' });
    this.changed();
    return true;
  }

  cancel() {
    for (const [id, entry] of this.entries) {
      this.drop(id);
      entry.intent?.({ outcome: 'cancelled' });
      entry.compact?.();
    }
    this.changed();
  }
}
