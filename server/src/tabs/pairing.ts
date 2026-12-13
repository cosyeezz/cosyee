import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { TABS_PAIR_CODE_LENGTH, TABS_PAIR_CODE_TTL_MS, TABS_PAIR_MAX_ATTEMPTS } from '@cosyee/shared';
import { tokenOk } from '../security.js';

type Binding = { id: string; extensionId: string; profileId: string; hash: string; lastSeenAt: number | null };

export function digest(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

export class Pairings {
  private pending?: { code: string; expiresAt: number; remaining: number };
  private readonly file: string;
  private bindings: Binding[];

  constructor(home: string, private now = Date.now) {
    this.file = path.join(home, 'tabs', 'pairings.json');
    this.bindings = fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, 'utf8')) : [];
  }

  issue() {
    const code = String(randomInt(10 ** TABS_PAIR_CODE_LENGTH)).padStart(TABS_PAIR_CODE_LENGTH, '0');
    const expiresAt = this.now() + TABS_PAIR_CODE_TTL_MS;
    this.pending = { code, expiresAt, remaining: TABS_PAIR_MAX_ATTEMPTS };
    return { code, expiresAt };
  }

  consume(code: string) {
    const p = this.pending;
    if (!p || p.expiresAt <= this.now()) return false;
    const ok = tokenOk(code, p.code);
    if (ok || --p.remaining === 0) this.pending = undefined;
    return ok;
  }

  private save(next: Binding[]) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.' + randomUUID() + '.tmp';
    try {
      fs.writeFileSync(tmp, JSON.stringify(next), { mode: 0o600, flag: 'wx' });
      fs.renameSync(tmp, this.file);
      this.bindings = next;
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }

  bind(extensionId: string, profileId: string) {
    const token = randomBytes(32).toString('base64url');
    this.save([...this.bindings, { id: randomUUID(), extensionId, profileId, hash: digest(token), lastSeenAt: null }]);
    return { token, profileId };
  }

  /** extensionId 缺省表示请求没带 Origin（扩展后台的 GET），此时只校验令牌。 */
  authenticate(extensionId: string | undefined, token: unknown) {
    if (typeof token !== 'string' || !token) return;
    const hash = digest(token);
    const found = this.bindings.find(b => (extensionId === undefined || b.extensionId === extensionId) && tokenOk(hash, b.hash));
    if (!found) return;
    const now = this.now();
    if (!found.lastSeenAt || now - found.lastSeenAt >= 60_000) {
      this.save(this.bindings.map(b => b === found ? { ...b, lastSeenAt: now } : b));
    }
    return found.profileId;
  }

  list(profileId: string) {
    return this.bindings.filter(b => b.profileId === profileId)
      .map(({ id, extensionId, lastSeenAt }) => ({ id, extensionId, lastSeenAt }));
  }

  revoke(id: string) {
    this.save(this.bindings.filter(b => b.id !== id));
  }
}
