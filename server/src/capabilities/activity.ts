import type { CapabilityStage } from '@cosyee/shared';
import { EngineFault } from '../engine/contract.js';
import { Timeline, type AccessRule } from './access.js';

type End = Extract<CapabilityStage, 'success' | 'error' | 'timeout' | 'cancelled' | 'denied'>;
export class Operation {
  readonly signal: AbortSignal;
  private readonly revoke = new AbortController();
  private readonly correlation: string;
  private ended = false;
  private waitingForInput = false;
  private revoked = false;
  private cardEnd?: End;
  readonly manual: boolean;

  constructor(private readonly events: Timeline, readonly rule: AccessRule, parent: AbortSignal | undefined,
              private readonly release: (operation: Operation) => void) {
    this.signal = parent ? AbortSignal.any([this.revoke.signal, parent]) : this.revoke.signal;
    this.manual = rule.mode === 'manual';
    this.correlation = events.start('running', rule);
    this.signal.addEventListener('abort', this.requested, { once: true });
  }
  private requested = () => {
    this.events.note(this.correlation, 'cancel-requested',
      this.rule.permission === 'write' ? {sideEffectsPossible: true} : {});
  };
  waiting() {
    if (this.ended || this.waitingForInput || this.signal.aborted) return;
    this.waitingForInput = true;
    this.events.note(this.correlation, 'waiting');
  }
  resume() {
    if (!this.ended && this.waitingForInput && !this.signal.aborted) {
      this.waitingForInput = false;
      this.events.note(this.correlation, 'running');
    }
  }
  /** Only the trusted card callback can supply the outcome. Never parse the tool text. */
  answered(value: 'confirmed' | 'corrected' | 'timeout' | 'cancelled' | 'allow' | 'deny') {
    if (this.ended || !this.waitingForInput || this.cardEnd) return;
    this.cardEnd = value === 'deny' ? 'denied'
      : value === 'timeout' || value === 'cancelled' ? value : 'success';
  }
  cancel(reason: 'revoked' | 'stopped' = 'stopped') {
    if (this.ended || this.signal.aborted) return;
    this.revoked = reason === 'revoked';
    this.revoke.abort();
  }
  resolved(isError: boolean, withheld: boolean) {
    this.end(isError ? 'error' : this.cardEnd ?? 'success', withheld);
  }
  rejected(error: unknown) {
    const code = error instanceof EngineFault ? error.code : undefined;
    const outcome = this.revoked ? 'denied'
      : code === 'TIMEOUT' ? 'timeout'
      : this.signal.aborted || code === 'CANCELLED' ? 'cancelled' : 'error';
    this.end(outcome);
  }
  end(outcome: End, withheld = false) {
    if (this.ended) return;
    this.ended = true;
    this.signal.removeEventListener('abort', this.requested);
    this.release(this);
    this.events.note(this.correlation, outcome, {
      ...(this.rule.permission === 'write' && (outcome !== 'success' || this.signal.aborted || withheld) && {sideEffectsPossible:true}),
      ...(withheld && {resultWithheld:true}),
      ...(outcome === 'denied' && {reason: 'policy'}),
      ...(outcome === 'error' && {reason: 'failed'}),
      ...(outcome === 'cancelled' && {reason: 'interrupted'}),
    });
  }
}
