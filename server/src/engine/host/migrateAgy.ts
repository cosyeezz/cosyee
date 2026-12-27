import { migrateSession as migrate } from '../adapters/agy/migrate.js';
import { agyAccountsRoot } from '../../paths.js';

type Request = Omit<Parameters<typeof migrate>[0], 'root'> & { root?: string };

export function migrateSession(o: Request) {
  return migrate({ ...o, root: o.root ?? agyAccountsRoot() });
}
