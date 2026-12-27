import { apiSettingsEnv, applyApiEnv, readApiConfigAsync, withEffectiveModels, type ApiConfig, type ApiGroupMaps } from '../../accounts/api-config.js';
import { isIsolatedDir } from '../../accounts/isolated.js';
import { baseClaudeHome, subagentAccountDir } from '../../paths.js';
import { AccountSites as Sites, type AccountOptions, type SiteApi } from '../adapters/claude/accounts.js';

type Resolve = (id: string, dir: string | null) => ApiConfig | null;

function siteApi(api: ApiConfig | null): SiteApi | null {
  if (!api) return null;
  return {
    codebuddy: api.codebuddy, kiro: !!api.kiro,
    apply(env, unset, baseUrl) {
      if (baseUrl) api.baseUrl = baseUrl;
      for (const key of Object.keys(apiSettingsEnv(api))) unset.add(key);
      applyApiEnv(env, api);
    },
  };
}

export function claudeDirectories() {
  return { baseHome: baseClaudeHome(), subagentAccountDir, isIsolatedDir: (dir: string) => isIsolatedDir(dir, 'claude') };
}

export function fileAccountSites() {
  return {
    ...claudeDirectories(),
    async resolveApi(_id: string, dir: string | null, groups?: ApiGroupMaps) {
      return siteApi(withEffectiveModels(await readApiConfigAsync(dir), groups ?? {}));
    },
  };
}

export function managedApi(resolve: Resolve): AccountOptions['resolveApi'] {
  return (id, dir) => siteApi(resolve(id, dir));
}

export class AccountSites extends Sites {
  constructor(o: Omit<AccountOptions, 'resolveApi' | 'subagentAccountDir' | 'isIsolatedDir'> & { resolveApi: Resolve }) {
    super({ ...claudeDirectories(), ...o, resolveApi: managedApi(o.resolveApi) });
  }
}
