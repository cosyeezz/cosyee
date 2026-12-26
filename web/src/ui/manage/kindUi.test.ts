import { expect, it } from 'vitest';
import { familyOfKind, PI_PROVIDERS, type AccountRow, type ManagedAccountView } from '@cosyee/shared';
import { DEFAULT_CAPABILITIES } from '../../dev/manage/mock';
import { accountFacts } from './accountFacts';
import { DELEGATE_UI, KIND_UI } from './kindUi';
import { kindTitle } from './logic';

it.each([
  // 类型、默认可改名、过期可测、续期、本机探测、虚拟机探测、虚拟机映射、安装入口
  ['claude', false, false, true,  true,  true,  true,  'claude'],
  ['api',    false, true,  false, false, false, true,  'claude'],
  ['kiro',   false, true,  false, false, false, false, 'enginePanel'],
  ['agy',    true,  true,  false, true,  false, true,  'agy'],
  ['codex',  false, true,  false, true,  true,  true,  'codex'],
  ['pi',     true,  true,  false, false, false, true,  'pi'],
  ['codebuddy', true, true, false, false, false, true, 'codebuddy'],
  ['dsh',    true,  true,  false, false, false, true,  'dsh'],
] as const)('%s 账号行与登录规则', (kind, rename, expired, renew, hostProbe, vmProbe, vmMap, install) => {
  const ui = KIND_UI[kind];
  const account: ManagedAccountView = {
    id: 'default', label: '', kind, family: familyOfKind(kind), place: 'host', loggedIn: true,
    disabled: false, isDefault: true, delegateDefaults: [], route: null, displayGroup: null,
    maxRuns: null, shown: true, movedTo: null, reloginProblem: null,
    capabilities: { ...DEFAULT_CAPABILITIES[kind], supportsQuota: false, actions: [
      { name: 'reset-probe', label: '探测' }, { name: 'reset-probe-enabled', label: '开关' }, { name: 'model-map', label: '映射' },
    ] },
  };
  const facts = (place: 'host' | 'vm', authMode = 'chatgpt', expiresAt?: number) => accountFacts(
    { ...account, place }, { isDefault: true, family: account.family, authMode, login: { expiresAt } } as AccountRow,
  );
  const probeWithoutChat = { claude: true, api: false, kiro: false, agy: true, codex: false, pi: false, codebuddy: false, dsh: false }[kind];
  expect(facts('host', 'apiKey').actions.some(a => a.name === 'reset-probe')).toBe(probeWithoutChat);
  expect(accountFacts(account).actions.some(a => a.name === 'reset-probe')).toBe(probeWithoutChat);
  const expiredRow = facts('host', 'chatgpt', 1);
  expect(expiredRow.canRename).toBe(rename);
  expect(expiredRow.canTest).toBe(expired);
  for (const [place, probe, map] of [['host', hostProbe, true], ['vm', vmProbe, vmMap]] as const) {
    expect(facts(place).actions.map(a => a.name)).toEqual([
      ...(probe ? ['reset-probe', 'reset-probe-enabled'] : []), ...(map ? ['model-map'] : []),
    ]);
  }
  expect(!!ui.showRenew).toBe(renew);
  expect(typeof ui.install === 'string' ? ui.install : ui.install.id).toBe(install);
  expect(DELEGATE_UI[kind]).toEqual({ title: kindTitle(kind) });
  const extras = {
    kiro: { hostOnlyDelegate: true, cliDelegate: 'kirocli', showHostCredential: true, showLoginBalance: true },
    codex: { remote: ['deviceAuth', 'chatgpt'], note: 'deviceAuth' },
    dsh: { remote: ['apiKey', 'account'] },
    pi: { providers: PI_PROVIDERS },
    claude: {}, api: {}, agy: {}, codebuddy: {},
  };
  expect({
    hostOnlyDelegate: ui.hostOnlyDelegate, cliDelegate: ui.cliDelegate,
    showHostCredential: ui.showHostCredential, showLoginBalance: ui.showLoginBalance,
    providers: ui.reloginProviders, note: ui.methodNote?.method,
    remote: ui.remoteLogin && [ui.remoteLogin.preferred, ui.remoteLogin.warnOn],
  }).toEqual(extras[kind]);
});

it('独立的命令行委派名称', () => {
  expect(DELEGATE_UI.kirocli).toEqual({ title: 'Kiro CLI', badge: 'Kiro CLI 默认' });
});
