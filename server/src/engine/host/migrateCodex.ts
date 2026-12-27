import { migrateSession as migrate } from '../adapters/codex/migrate.js';
import { codexAccountsRoot } from '../../paths.js';

type Request = Omit<Parameters<typeof migrate>[0], 'root'>;

export function migrateSession(o: Request) {
  return migrate({ ...o, root: codexAccountsRoot() });
}
