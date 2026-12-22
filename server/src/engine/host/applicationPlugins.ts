import { existsSync } from 'node:fs';
import { join } from 'node:path';

/** Only the on-disk built-in plugin directory is shared within one server.
 * Account state, skill overrides and per-session prompts stay live. */
export class ApplicationPlugins {
  private ready?: { path: string; bin: string | null };

  constructor(
    private readonly browserBin: () => string | null,
    private readonly render: (incomplete: () => void) => string,
    private readonly onUse?: () => void,
  ) {}

  invalidate() { this.ready = undefined; }

  directory(refresh = false): string {
    this.onUse?.();
    return this.localDirectory(refresh);
  }

  /** Only prepare local files. Optional downloads stay on the on-demand path. */
  prepare(): void {
    this.localDirectory(false);
  }

  private localDirectory(refresh: boolean): string {
    const bin = this.browserBin();
    const cached = this.ready;
    if (!refresh && cached && cached.bin === bin && existsSync(join(cached.path, 'skills'))) return cached.path;
    this.invalidate();
    let complete = true;
    const path = this.render(() => { complete = false; });
    if (complete) this.ready = { path, bin };
    return path;
  }
}
