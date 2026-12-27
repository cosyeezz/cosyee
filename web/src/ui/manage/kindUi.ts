import { PI_PROVIDERS, type AccountKind, type DelegateAccountGroup } from '@cosyee/shared';
import { CLI_OF } from './CliInstall';
import { kindTitle } from './logic';

interface KindUi {
  renameDefault: boolean;
  board?: 'none' | 'hostBalance' | 'chatgpt' | 'directBalance';
  blockExpiredTest?: boolean;
  showRenew?: boolean;
  resetProbe?: 'any' | 'hostOnly' | 'chatgpt';
  hostOnlyModelMap?: boolean;
  showHostCredential?: boolean;
  hostOnlyDelegate?: boolean;
  cliDelegate?: DelegateAccountGroup;
  install: (typeof CLI_OF)[keyof typeof CLI_OF] | 'enginePanel';
  showLoginBalance?: boolean;
  reloginProviders?: typeof PI_PROVIDERS;
  remoteLogin?: { preferred: string; warnOn: string; warning: string };
}

// 只补充能力声明之外的展示规则，不授予登录方式或动作。
export const KIND_UI: Record<AccountKind, KindUi> = {
  claude: {
    renameDefault: false, install: CLI_OF.claude,
    blockExpiredTest: true, showRenew: true, resetProbe: 'any',
  },
  api: { board: 'none', renameDefault: false, install: CLI_OF.api },
  kiro: {
    board: 'hostBalance', renameDefault: false, install: 'enginePanel', hostOnlyModelMap: true,
    showHostCredential: true, hostOnlyDelegate: true, cliDelegate: 'kirocli', showLoginBalance: true,
  },
  agy: { renameDefault: true, install: CLI_OF.agy, resetProbe: 'hostOnly' },
  codex: {
    board: 'chatgpt', renameDefault: false, install: CLI_OF.codex, resetProbe: 'chatgpt',
    remoteLogin: { preferred: 'deviceAuth', warnOn: 'chatgpt', warning: '远程访问时浏览器回调可能无法到达本机，建议使用设备码登录。' },
  },
  pi: { board: 'none', renameDefault: true, install: CLI_OF.pi, reloginProviders: PI_PROVIDERS },
  codebuddy: { renameDefault: true, install: CLI_OF.codebuddy },
  dsh: {
    board: 'directBalance', renameDefault: true, install: CLI_OF.dsh,
    remoteLogin: { preferred: 'apiKey', warnOn: 'account', warning: '远程访问时浏览器回调可能无法到达本机，建议使用 API Key。' },
  },
};

export const DELEGATE_UI: Record<DelegateAccountGroup, { title: string; badge?: string }> = {
  claude: { title: kindTitle('claude') },
  api: { title: kindTitle('api') },
  kiro: { title: kindTitle('kiro') },
  agy: { title: kindTitle('agy') },
  codex: { title: kindTitle('codex') },
  pi: { title: kindTitle('pi') },
  codebuddy: { title: kindTitle('codebuddy') },
  dsh: { title: kindTitle('dsh') },
  kirocli: { title: 'Kiro CLI', badge: 'Kiro CLI 默认' },
};
