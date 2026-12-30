import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createMatrixHarness,
  ENGINES,
  MODES,
  type CellObservation,
  type MatrixEngine,
  type MatrixMode,
  type RetryObservation,
} from './sessionMatrix.fixture.js';

type ExpectedCell = Omit<CellObservation, 'engine' | 'mode'>;

const HOME_KEY = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';

const CLAUDE_PREFIX = [
  '-p',
  '--input-format', 'stream-json',
  '--output-format', 'stream-json',
  '--verbose',
  '--include-partial-messages',
  '--forward-subagent-text',
  '--replay-user-messages',
  '--allow-dangerously-skip-permissions',
  '--permission-mode', 'bypassPermissions',
  '--permission-prompt-tool', 'stdio',
  '--strict-mcp-config',
];

const CLAUDE_ONESHOT_DISALLOWED =
  'EnterPlanMode,ExitPlanMode,Read,Glob,Grep,LS,LSP,NotebookRead,Edit,Write,NotebookEdit,MultiEdit,ApplyPatch,Bash,PowerShell,BashOutput,KillShell,AskUserQuestion,Agent,Task,SendMessage,TeamCreate,TeamDelete,WebSearch,WebFetch,TodoWrite,TaskCreate,TaskGet,TaskList,TaskUpdate,TaskStop,TaskOutput,Monitor';

const CODEX_DISABLED_FEATURES = [
  '-c', 'features.computer_use=false',
  '-c', 'features.multi_agent=false',
  '-c', 'features.goals=false',
  '-c', 'features.sleep_tool=false',
  '-c', 'features.plugins=false',
  '-c', 'features.apps=false',
  '-c', 'features.tool_suggest=false',
  '-c', 'features.image_generation=false',
  '-c', 'features.browser_use=false',
  '-c', 'features.multi_agent_v2=false',
  '-c', 'features.multi_agent_v2.max_concurrent_threads_per_session=1',
  '-c', 'agents.enabled=false',
  '-c', 'features.multi_agent_v2.disable_native_tools=true',
  '-c', 'skills.include_instructions=false',
  '-c', 'skills.bundled.enabled=false',
  '-c', 'tools.experimental_request_user_input.enabled=false',
];

const CODEX_BASE_ARGS = [
  '-c', 'cli_auth_credentials_store="file"',
  '-c', 'features.hooks=true',
  ...CODEX_DISABLED_FEATURES,
  '-c', 'hooks.PostToolUse=<HOOKS>',
  'app-server',
  '--listen', 'stdio://',
];

const CODEX_ONESHOT_ARGS = [
  '-c', 'cli_auth_credentials_store="file"',
  '-c', 'features.hooks=false',
  ...CODEX_DISABLED_FEATURES,
  '-c', 'features.shell_tool=false',
  '-c', 'features.view_image=false',
  '-c', 'web_search="disabled"',
  'app-server',
  '--listen', 'stdio://',
];

const AGY_CHAT_ARGS = [
  'acp',
  '--agent', 'policy-<HASH>',
  '--gemini-dir', '<ROOT>/accounts/agy',
  '--app-data-dir', 'acc-main',
  '--log-file', '<ROOT>/accounts/agy/acc-main/log/cosyee-acp-<UUID>.log',
];

const AGY_DELEGATE_ARGS = [
  'acp',
  '--dangerously-skip-permissions',
  '--agent', 'policy-<HASH>',
  '--gemini-dir', '<ROOT>/accounts/agy',
  '--app-data-dir', 'acc-delegate',
  '--log-file', '<ROOT>/accounts/agy/acc-delegate/log/cosyee-acp-<UUID>.log',
];

const PI_STANDARD_ARGS = [
  '--mode', 'rpc',
  '--session-dir', '<ACCOUNT_SESSIONS_DIR>',
  '--session', '<SESSION_FILE>',
  '--no-extensions',
  '--no-skills',
  '--no-themes',
  '--no-prompt-templates',
  '--no-approve',
  '-e', '<EXT:cosyee-pi.mjs>',
  '-e', '<EXT:cosyee-reload-models.mjs>',
  '--append-system-prompt', '<PROMPT_FILE>',
  '--no-mcp',
];

const PI_ONESHOT_ARGS = [
  ...PI_STANDARD_ARGS,
  '--exclude-tools', 'read,grep,find,ls,bash,powershell,edit,write,tool_search',
];

const PI_BASE_ENV = [
  'COSYEE_BROWSER_CALLER',
  'COSYEE_PI_BOOT_ACTIVE_NATIVE',
  'COSYEE_PI_CANONICAL_TOOLS',
  'COSYEE_PI_PARENT_SESSION',
  'COSYEE_PI_PIPE',
  'COSYEE_PI_RELOAD_MARKER',
  'COSYEE_SESSION_ID',
  'PI_CODING_AGENT_DIR',
  'PI_SKIP_VERSION_CHECK',
  'PI_TELEMETRY',
];

const CODEBUDDY_STANDARD_ARGS = ['--acp', '--settings', '<CONFIG_FILE>', '--strict-mcp-config'];
const CODEBUDDY_ONESHOT_ARGS = ['--acp', '--settings', '<CONFIG_FILE>', '--strict-mcp-config', '--tools', ''];
const DSH_ARGS = ['--profile', 'acp', '--patch', '<CONFIG_FILE>'];
const KIRO_ARGS = ['acp', '--agent-engine', 'v3', '--auth-method', 'client'];

const QUOTA_NO_RETRY: RetryObservation = {
  spawns: 1,
  closed: false,
  reloaded: false,
  resent: false,
  promptTexts: ['trigger-retry-error'],
  injectedCount: 1,
  turnEndCount: 1,
  outcome: 'error',
  errorCode: 'QUOTA_EXCEEDED',
  errorRetryable: true,
};
const RATE_NO_RETRY: RetryObservation = {
  spawns: 1,
  closed: false,
  reloaded: false,
  resent: false,
  promptTexts: ['trigger-retry-error'],
  injectedCount: 1,
  turnEndCount: 1,
  outcome: 'error',
  errorCode: 'RATE_LIMITED',
  errorRetryable: true,
};
const AGY_INLINE_RETRY: RetryObservation = {
  spawns: 1,
  closed: false,
  reloaded: false,
  resent: true,
  promptTexts: ['trigger-retry-error', 'trigger-retry-error'],
  injectedCount: 1,
  turnEndCount: 1,
  outcome: 'ok',
  errorCode: null,
  errorRetryable: null,
};
const AGY_RELOAD_RETRY: RetryObservation = {
  spawns: 1,
  closed: true,
  reloaded: true,
  resent: true,
  promptTexts: ['trigger-retry-error', 'trigger-retry-error'],
  injectedCount: 1,
  turnEndCount: 1,
  outcome: 'ok',
  errorCode: null,
  errorRetryable: null,
};
const CODEBUDDY_REOPEN_RETRY: RetryObservation = {
  spawns: 2,
  closed: true,
  reloaded: true,
  resent: true,
  promptTexts: ['trigger-retry-error', 'trigger-retry-error'],
  injectedCount: 1,
  turnEndCount: 1,
  outcome: 'ok',
  errorCode: null,
  errorRetryable: null,
};
const EMPTY_CANCEL_NO_REOPEN: RetryObservation = {
  spawns: 1,
  closed: false,
  reloaded: false,
  resent: false,
  promptTexts: ['trigger-empty-cancel'],
  injectedCount: 1,
  turnEndCount: 1,
  outcome: 'interrupted',
  errorCode: null,
  errorRetryable: null,
};

/**
 * 7 引擎 × 4 会话模式（28 格）的正常轮次固定字面量预期表。
 * 所有预期均写死为字面量，不通过被测函数计算。
 */
const EXPECTED: Record<MatrixEngine, Record<MatrixMode, ExpectedCell>> = {
  claude: {
    chat: {
      defaultAccountId: 'acc-main',
      args: [
        ...CLAUDE_PREFIX,
        '--disallowedTools', 'EnterPlanMode,ExitPlanMode',
        '--disable-slash-commands',
        '--session-id', '<UUID>',
        '--model', 'sonnet',
        '--settings', '<SETTINGS_JSON>',
        '--mcp-config', '<MCP_CONFIG>',
      ],
      envKeys: ['CLAUDE_CODE_DISABLE_TERMINAL_TITLE', 'CLAUDE_CONFIG_DIR', 'MCP_TOOL_TIMEOUT'],
      markers: {
        permissionMode: 'bypassPermissions',
        allowDangerouslySkip: true,
        noSessionPersistence: false,
        settingSources: null,
        alwaysThinkingEnabled: null,
        settingsEnvKeys: [],
      },
      pooled: false,
      preTurnIdleDelayMs: 60_000,
      preTurnIdleStopped: true,
      idleDelaysMs: [1_800_000],
      idleEvictionStopped: true,
      ledgerCount: 0,
      ledgerLayer: null,
    },
    delegate: {
      defaultAccountId: 'acc-delegate',
      args: [
        ...CLAUDE_PREFIX,
        '--disallowedTools', 'EnterPlanMode,ExitPlanMode,AskUserQuestion',
        '--disable-slash-commands',
        '--session-id', '<UUID>',
        '--model', 'sonnet',
        '--setting-sources', 'project,local',
        '--settings', '<SETTINGS_JSON>',
        '--mcp-config', '<MCP_CONFIG>',
      ],
      envKeys: ['CLAUDE_CODE_DISABLE_TERMINAL_TITLE', 'CLAUDE_CONFIG_DIR', 'MCP_TOOL_TIMEOUT'],
      markers: {
        permissionMode: 'bypassPermissions',
        allowDangerouslySkip: true,
        noSessionPersistence: false,
        settingSources: 'project,local',
        alwaysThinkingEnabled: null,
        settingsEnvKeys: [],
      },
      pooled: false,
      preTurnIdleDelayMs: 60_000,
      preTurnIdleStopped: true,
      idleDelaysMs: [1_800_000],
      idleEvictionStopped: true,
      ledgerCount: 0,
      ledgerLayer: null,
    },
    automation: {
      defaultAccountId: 'acc-main',
      args: [
        ...CLAUDE_PREFIX,
        '--disallowedTools', 'EnterPlanMode,ExitPlanMode,AskUserQuestion',
        '--disable-slash-commands',
        '--session-id', '<UUID>',
        '--model', 'sonnet',
        '--settings', '<SETTINGS_JSON>',
        '--mcp-config', '<MCP_CONFIG>',
      ],
      envKeys: ['CLAUDE_CODE_DISABLE_TERMINAL_TITLE', 'CLAUDE_CONFIG_DIR', 'MCP_TOOL_TIMEOUT'],
      markers: {
        permissionMode: 'bypassPermissions',
        allowDangerouslySkip: true,
        noSessionPersistence: false,
        settingSources: null,
        alwaysThinkingEnabled: null,
        settingsEnvKeys: [],
      },
      pooled: false,
      preTurnIdleDelayMs: 60_000,
      preTurnIdleStopped: true,
      idleDelaysMs: [1_800_000],
      idleEvictionStopped: true,
      ledgerCount: 1,
      ledgerLayer: 'main',
    },
    oneshot: {
      defaultAccountId: 'acc-main',
      args: [
        ...CLAUDE_PREFIX,
        '--tools', '',
        '--disallowedTools', CLAUDE_ONESHOT_DISALLOWED,
        '--disable-slash-commands',
        '--no-session-persistence',
        '--model', 'sonnet',
        '--setting-sources', 'local',
        '--settings', '<SETTINGS_JSON>',
      ],
      envKeys: ['CLAUDE_CODE_DISABLE_TERMINAL_TITLE', 'CLAUDE_CONFIG_DIR'],
      markers: {
        permissionMode: 'bypassPermissions',
        allowDangerouslySkip: true,
        noSessionPersistence: true,
        settingSources: 'local',
        alwaysThinkingEnabled: false,
        settingsEnvKeys: [
          'CLAUDE_CODE_DISABLE_AUTO_MEMORY',
          'CLAUDE_CODE_DISABLE_CLAUDE_MDS',
          'MAX_THINKING_TOKENS',
        ],
      },
      pooled: false,
      preTurnIdleDelayMs: 60_000,
      preTurnIdleStopped: true,
      idleDelaysMs: [1_800_000],
      idleEvictionStopped: true,
      ledgerCount: 0,
      ledgerLayer: null,
    },
  },
  codex: {
    chat: {
      defaultAccountId: 'acc-main',
      args: CODEX_BASE_ARGS,
      envKeys: ['CODEX_HOME'],
      markers: {
        approvalPolicy: 'untrusted',
        ephemeral: false,
        sandbox: null,
        environments: null,
        shellToolDisabled: false,
        webSearchDisabled: false,
        threadEnvKeys: ['COSYEE_BROWSER_CALLER', 'COSYEE_SESSION_ID'],
        externalMcpApprovalMode: 'prompt',
      },
      pooled: false,
      preTurnIdleDelayMs: null,
      preTurnIdleStopped: false,
      idleDelaysMs: [],
      idleEvictionStopped: false,
      ledgerCount: 1,
      ledgerLayer: 'main',
    },
    delegate: {
      defaultAccountId: 'acc-delegate',
      args: CODEX_BASE_ARGS,
      envKeys: ['CODEX_HOME'],
      markers: {
        approvalPolicy: 'never',
        ephemeral: false,
        sandbox: null,
        environments: null,
        shellToolDisabled: false,
        webSearchDisabled: false,
        threadEnvKeys: ['COSYEE_BROWSER_CALLER', 'COSYEE_SESSION_ID', 'COSYEE_TASK_ID'],
        externalMcpApprovalMode: null,
      },
      pooled: true,
      preTurnIdleDelayMs: null,
      preTurnIdleStopped: false,
      idleDelaysMs: [600_000],
      idleEvictionStopped: true,
      ledgerCount: 0,
      ledgerLayer: null,
    },
    automation: {
      defaultAccountId: 'acc-main',
      args: CODEX_BASE_ARGS,
      envKeys: ['CODEX_HOME'],
      markers: {
        approvalPolicy: 'never',
        ephemeral: false,
        sandbox: null,
        environments: null,
        shellToolDisabled: false,
        webSearchDisabled: false,
        threadEnvKeys: ['COSYEE_BROWSER_CALLER', 'COSYEE_SESSION_ID'],
        externalMcpApprovalMode: null,
      },
      pooled: false,
      preTurnIdleDelayMs: null,
      preTurnIdleStopped: false,
      idleDelaysMs: [],
      idleEvictionStopped: false,
      ledgerCount: 1,
      ledgerLayer: 'delegate',
    },
    oneshot: {
      defaultAccountId: 'acc-main',
      args: CODEX_ONESHOT_ARGS,
      envKeys: ['CODEX_HOME'],
      markers: {
        approvalPolicy: 'never',
        ephemeral: true,
        sandbox: 'read-only',
        environments: [],
        shellToolDisabled: true,
        webSearchDisabled: true,
        threadEnvKeys: ['COSYEE_BROWSER_CALLER', 'COSYEE_SESSION_ID'],
        externalMcpApprovalMode: null,
      },
      pooled: true,
      preTurnIdleDelayMs: null,
      preTurnIdleStopped: false,
      idleDelaysMs: [600_000],
      idleEvictionStopped: true,
      ledgerCount: 0,
      ledgerLayer: null,
    },
  },
  agy: {
    chat: {
      defaultAccountId: 'acc-main',
      args: AGY_CHAT_ARGS,
      envKeys: ['AGY_CLI_FORCE_FILE_TOKEN_STORAGE', 'COSYEE_AGY_MAIN_HOOK', 'COSYEE_BROWSER_CALLER', 'COSYEE_SESSION_ID'],
      markers: { dangerouslySkipPermissions: false },
      pooled: false,
      preTurnIdleDelayMs: null,
      preTurnIdleStopped: false,
      idleDelaysMs: [],
      idleEvictionStopped: false,
      ledgerCount: 1,
      ledgerLayer: 'main',
    },
    delegate: {
      defaultAccountId: 'acc-delegate',
      args: AGY_DELEGATE_ARGS,
      envKeys: ['AGY_CLI_FORCE_FILE_TOKEN_STORAGE', 'COSYEE_AGY_MAIN_HOOK', 'COSYEE_BROWSER_CALLER', 'COSYEE_SESSION_ID', 'COSYEE_TASK_ID'],
      markers: { dangerouslySkipPermissions: true },
      pooled: false,
      preTurnIdleDelayMs: null,
      preTurnIdleStopped: false,
      idleDelaysMs: [300_000],
      idleEvictionStopped: true,
      ledgerCount: 0,
      ledgerLayer: null,
    },
    automation: {
      defaultAccountId: 'acc-main',
      args: AGY_CHAT_ARGS,
      envKeys: ['AGY_CLI_FORCE_FILE_TOKEN_STORAGE', 'COSYEE_AGY_MAIN_HOOK', 'COSYEE_BROWSER_CALLER', 'COSYEE_SESSION_ID'],
      markers: { dangerouslySkipPermissions: false },
      pooled: false,
      preTurnIdleDelayMs: null,
      preTurnIdleStopped: false,
      idleDelaysMs: [],
      idleEvictionStopped: false,
      ledgerCount: 1,
      ledgerLayer: 'delegate',
    },
    oneshot: {
      defaultAccountId: 'acc-main',
      args: AGY_CHAT_ARGS,
      envKeys: ['AGY_CLI_FORCE_FILE_TOKEN_STORAGE', 'COSYEE_AGY_MAIN_HOOK', 'COSYEE_BROWSER_CALLER', 'COSYEE_SESSION_ID'],
      markers: { dangerouslySkipPermissions: false },
      pooled: false,
      preTurnIdleDelayMs: null,
      preTurnIdleStopped: false,
      idleDelaysMs: [],
      idleEvictionStopped: false,
      ledgerCount: 0,
      ledgerLayer: null,
    },
  },
  pi: {
    chat: {
      defaultAccountId: 'acc-main',
      args: PI_STANDARD_ARGS,
      envKeys: PI_BASE_ENV,
      markers: {
        noApprove: true,
        excludeTools: null,
        bootActiveNative: ['read', 'bash', 'edit', 'write'],
      },
      pooled: false,
      preTurnIdleDelayMs: null,
      preTurnIdleStopped: false,
      idleDelaysMs: [],
      idleEvictionStopped: false,
      ledgerCount: 1,
      ledgerLayer: 'main',
    },
    delegate: {
      defaultAccountId: 'acc-main',
      args: PI_STANDARD_ARGS,
      envKeys: [...PI_BASE_ENV, 'COSYEE_TASK_ID'].sort(),
      markers: {
        noApprove: true,
        excludeTools: null,
        bootActiveNative: ['read', 'grep', 'find', 'ls', 'bash', 'edit', 'write', 'powershell'],
      },
      pooled: false,
      preTurnIdleDelayMs: null,
      preTurnIdleStopped: false,
      idleDelaysMs: [],
      idleEvictionStopped: false,
      ledgerCount: 0,
      ledgerLayer: null,
    },
    automation: {
      defaultAccountId: 'acc-main',
      args: PI_STANDARD_ARGS,
      envKeys: PI_BASE_ENV,
      markers: {
        noApprove: true,
        excludeTools: null,
        bootActiveNative: ['read', 'bash', 'edit', 'write'],
      },
      pooled: false,
      preTurnIdleDelayMs: null,
      preTurnIdleStopped: false,
      idleDelaysMs: [],
      idleEvictionStopped: false,
      ledgerCount: 1,
      ledgerLayer: 'delegate',
    },
    oneshot: {
      defaultAccountId: 'acc-main',
      args: PI_ONESHOT_ARGS,
      envKeys: PI_BASE_ENV,
      markers: {
        noApprove: true,
        excludeTools: 'read,grep,find,ls,bash,powershell,edit,write,tool_search',
        bootActiveNative: [],
      },
      pooled: false,
      preTurnIdleDelayMs: null,
      preTurnIdleStopped: false,
      idleDelaysMs: [],
      idleEvictionStopped: false,
      ledgerCount: 0,
      ledgerLayer: null,
    },
  },
  codebuddy: {
    chat: {
      defaultAccountId: 'acc-main',
      args: CODEBUDDY_STANDARD_ARGS,
      envKeys: ['CODEBUDDY_CONFIG_DIR', HOME_KEY].sort(),
      markers: { toolsFlag: null, setMode: 'fullAccess', permissionOutcome: 'selected' },
      pooled: false,
      preTurnIdleDelayMs: null,
      preTurnIdleStopped: false,
      idleDelaysMs: [],
      idleEvictionStopped: false,
      ledgerCount: 1,
      ledgerLayer: 'main',
    },
    delegate: {
      defaultAccountId: 'acc-main',
      args: CODEBUDDY_STANDARD_ARGS,
      envKeys: ['CODEBUDDY_CONFIG_DIR', 'COSYEE_BROWSER_CALLER', 'COSYEE_SESSION_ID', 'COSYEE_TASK_ID', HOME_KEY].sort(),
      markers: { toolsFlag: null, setMode: 'fullAccess', permissionOutcome: 'selected' },
      pooled: false,
      preTurnIdleDelayMs: null,
      preTurnIdleStopped: false,
      idleDelaysMs: [],
      idleEvictionStopped: false,
      ledgerCount: 0,
      ledgerLayer: null,
    },
    automation: {
      defaultAccountId: 'acc-main',
      args: CODEBUDDY_STANDARD_ARGS,
      envKeys: ['CODEBUDDY_CONFIG_DIR', 'COSYEE_BROWSER_CALLER', 'COSYEE_SESSION_ID', HOME_KEY].sort(),
      markers: { toolsFlag: null, setMode: 'fullAccess', permissionOutcome: 'selected' },
      pooled: false,
      preTurnIdleDelayMs: null,
      preTurnIdleStopped: false,
      idleDelaysMs: [],
      idleEvictionStopped: false,
      ledgerCount: 1,
      ledgerLayer: 'delegate',
    },
    oneshot: {
      defaultAccountId: 'acc-main',
      args: CODEBUDDY_ONESHOT_ARGS,
      envKeys: ['CODEBUDDY_CONFIG_DIR', HOME_KEY].sort(),
      markers: { toolsFlag: '', setMode: 'fullAccess', permissionOutcome: 'cancelled' },
      pooled: false,
      preTurnIdleDelayMs: null,
      preTurnIdleStopped: false,
      idleDelaysMs: [],
      idleEvictionStopped: false,
      ledgerCount: 0,
      ledgerLayer: null,
    },
  },
  dsh: {
    chat: {
      defaultAccountId: 'acc-main',
      args: DSH_ARGS,
      envKeys: ['DSH_AGENTS_HOME', 'DSH_HOME', 'DSH_PERMISSION_MODE', 'DSH_TELEMETRY_DISABLED'],
      markers: { permissionModeEnv: 'danger-full-access', permissionOutcome: 'selected' },
      pooled: false,
      preTurnIdleDelayMs: null,
      preTurnIdleStopped: false,
      idleDelaysMs: [],
      idleEvictionStopped: false,
      ledgerCount: 2,
      ledgerLayer: 'main',
    },
    delegate: {
      defaultAccountId: 'acc-main',
      args: DSH_ARGS,
      envKeys: [
        'COSYEE_BROWSER_CALLER', 'COSYEE_SESSION_ID', 'COSYEE_TASK_ID',
        'DSH_AGENTS_HOME', 'DSH_HOME', 'DSH_PERMISSION_MODE', 'DSH_TELEMETRY_DISABLED',
      ],
      markers: { permissionModeEnv: 'danger-full-access', permissionOutcome: 'selected' },
      pooled: false,
      preTurnIdleDelayMs: null,
      preTurnIdleStopped: false,
      idleDelaysMs: [],
      idleEvictionStopped: false,
      ledgerCount: 0,
      ledgerLayer: null,
    },
    automation: {
      defaultAccountId: 'acc-main',
      args: DSH_ARGS,
      envKeys: [
        'COSYEE_BROWSER_CALLER', 'COSYEE_SESSION_ID',
        'DSH_AGENTS_HOME', 'DSH_HOME', 'DSH_PERMISSION_MODE', 'DSH_TELEMETRY_DISABLED',
      ],
      markers: { permissionModeEnv: 'danger-full-access', permissionOutcome: 'selected' },
      pooled: false,
      preTurnIdleDelayMs: null,
      preTurnIdleStopped: false,
      idleDelaysMs: [],
      idleEvictionStopped: false,
      ledgerCount: 2,
      ledgerLayer: 'delegate',
    },
    oneshot: {
      defaultAccountId: 'acc-main',
      args: DSH_ARGS,
      envKeys: ['DSH_AGENTS_HOME', 'DSH_HOME', 'DSH_PERMISSION_MODE', 'DSH_TELEMETRY_DISABLED'],
      markers: { permissionModeEnv: 'danger-full-access', permissionOutcome: 'cancelled' },
      pooled: false,
      preTurnIdleDelayMs: null,
      preTurnIdleStopped: false,
      idleDelaysMs: [],
      idleEvictionStopped: false,
      ledgerCount: 0,
      ledgerLayer: null,
    },
  },
  kirocli: {
    chat: {
      defaultAccountId: 'acc-main',
      args: KIRO_ARGS,
      envKeys: [
        'KIRO_API_KEY', 'KIRO_DISABLE_SESSION_TITLE_LLM',
        'KIRO_FEATURE_UNIVERSAL_BACKGROUND_TOOL_ENABLED', 'KIRO_HOME', 'KIRO_TEST_DB_PATH',
      ],
      markers: { kiroAgentTools: '*', permissionOutcome: 'selected' },
      pooled: false,
      preTurnIdleDelayMs: null,
      preTurnIdleStopped: false,
      idleDelaysMs: [],
      idleEvictionStopped: false,
      ledgerCount: 1,
      ledgerLayer: 'main',
    },
    delegate: {
      defaultAccountId: 'acc-main',
      args: KIRO_ARGS,
      envKeys: [
        'COSYEE_BROWSER_CALLER', 'COSYEE_SESSION_ID', 'COSYEE_TASK_ID',
        'KIRO_API_KEY', 'KIRO_DISABLE_SESSION_TITLE_LLM',
        'KIRO_FEATURE_UNIVERSAL_BACKGROUND_TOOL_ENABLED', 'KIRO_HOME', 'KIRO_TEST_DB_PATH',
      ],
      markers: { kiroAgentTools: '*', permissionOutcome: 'selected' },
      pooled: false,
      preTurnIdleDelayMs: null,
      preTurnIdleStopped: false,
      idleDelaysMs: [],
      idleEvictionStopped: false,
      ledgerCount: 0,
      ledgerLayer: null,
    },
    automation: {
      defaultAccountId: 'acc-main',
      args: KIRO_ARGS,
      envKeys: [
        'COSYEE_BROWSER_CALLER', 'COSYEE_SESSION_ID',
        'KIRO_API_KEY', 'KIRO_DISABLE_SESSION_TITLE_LLM',
        'KIRO_FEATURE_UNIVERSAL_BACKGROUND_TOOL_ENABLED', 'KIRO_HOME', 'KIRO_TEST_DB_PATH',
      ],
      markers: { kiroAgentTools: '*', permissionOutcome: 'selected' },
      pooled: false,
      preTurnIdleDelayMs: null,
      preTurnIdleStopped: false,
      idleDelaysMs: [],
      idleEvictionStopped: false,
      ledgerCount: 1,
      ledgerLayer: 'delegate',
    },
    oneshot: {
      defaultAccountId: 'acc-main',
      args: KIRO_ARGS,
      envKeys: [
        'KIRO_API_KEY', 'KIRO_DISABLE_SESSION_TITLE_LLM',
        'KIRO_FEATURE_UNIVERSAL_BACKGROUND_TOOL_ENABLED', 'KIRO_HOME', 'KIRO_TEST_DB_PATH',
      ],
      markers: { kiroAgentTools: [], permissionOutcome: 'cancelled' },
      pooled: false,
      preTurnIdleDelayMs: null,
      preTurnIdleStopped: false,
      idleDelaysMs: [],
      idleEvictionStopped: false,
      ledgerCount: 0,
      ledgerLayer: null,
    },
  },
};

/**
 * 7 引擎 × 4 会话模式（28 格）的异常重试重开固定字面量预期表（独立于正常轮次实测）。
 */
const EXPECTED_RETRY: Record<MatrixEngine, Record<MatrixMode, RetryObservation>> = {
  claude: { chat: QUOTA_NO_RETRY, delegate: QUOTA_NO_RETRY, automation: QUOTA_NO_RETRY, oneshot: QUOTA_NO_RETRY },
  codex: { chat: QUOTA_NO_RETRY, delegate: QUOTA_NO_RETRY, automation: QUOTA_NO_RETRY, oneshot: QUOTA_NO_RETRY },
  agy: {
    chat: AGY_INLINE_RETRY,
    delegate: AGY_RELOAD_RETRY,
    automation: AGY_INLINE_RETRY,
    oneshot: AGY_INLINE_RETRY,
  },
  pi: { chat: RATE_NO_RETRY, delegate: RATE_NO_RETRY, automation: RATE_NO_RETRY, oneshot: RATE_NO_RETRY },
  codebuddy: {
    chat: CODEBUDDY_REOPEN_RETRY,
    delegate: CODEBUDDY_REOPEN_RETRY,
    automation: CODEBUDDY_REOPEN_RETRY,
    oneshot: CODEBUDDY_REOPEN_RETRY,
  },
  dsh: { chat: RATE_NO_RETRY, delegate: RATE_NO_RETRY, automation: RATE_NO_RETRY, oneshot: RATE_NO_RETRY },
  kirocli: { chat: RATE_NO_RETRY, delegate: RATE_NO_RETRY, automation: RATE_NO_RETRY, oneshot: RATE_NO_RETRY },
};

const NON_CODEBUDDY_ACP_CASES = (['dsh', 'kirocli'] as const).flatMap(
  engine => MODES.map(mode => [engine, mode] as const),
);

describe('7 引擎 × 4 会话模式现状矩阵（11a 固定现状）', () => {
  const cleanups: (() => Promise<void>)[] = [];

  // 外层环境已设超时时产品不会覆盖，先清掉，结果才不随运行环境变。
  beforeEach(() => { vi.stubEnv('MCP_TOOL_TIMEOUT', undefined); });

  it.each(ENGINES)('%s：等环境可撤回，就绪后 CLI 只按入队顺序收到剩余两条', async engine => {
    const harness = await createMatrixHarness(true);
    cleanups.push(() => harness.dispose());
    expect(await harness.runEnvQueue(engine)).toEqual({
      held: ['env', 'env', 'env'], cancelled: true, before: [], after: ['first', 'second'], ends: 2, pending: false,
    });
  }, 15000);

  afterEach(async () => {
    vi.unstubAllEnvs();
    while (cleanups.length) await cleanups.pop()!();
  });

  const cases = ENGINES.flatMap(engine => MODES.map(mode => [engine, mode] as const));

  it.each(cases)('%s × %s：启动参数、环境变量名、权限/模式标记、进程池与实际空闲回收、默认账号与记账归属', async (engine, mode) => {
    const harness = await createMatrixHarness();
    cleanups.push(() => harness.dispose());

    const observed = await harness.runCell(engine, mode);
    const expected = EXPECTED[engine][mode];

    expect(observed.defaultAccountId).toBe(expected.defaultAccountId);
    expect(observed.args).toEqual(expected.args);
    expect(observed.envKeys).toEqual(expected.envKeys);
    expect(observed.markers).toEqual(expected.markers);
    expect(observed.pooled).toBe(expected.pooled);
    expect(observed.preTurnIdleDelayMs).toBe(expected.preTurnIdleDelayMs);
    expect(observed.preTurnIdleStopped).toBe(expected.preTurnIdleStopped);
    expect(observed.idleDelaysMs).toEqual(expected.idleDelaysMs);
    expect(observed.idleEvictionStopped).toBe(expected.idleEvictionStopped);
    expect(observed.ledgerCount).toBe(expected.ledgerCount);
    expect(observed.ledgerLayer).toBe(expected.ledgerLayer);
  });

  it.each(cases)('%s × %s：异常重试重开实测（进程启动/关闭/重载/原消息重发/真实结束结果）', async (engine, mode) => {
    const harness = await createMatrixHarness();
    cleanups.push(() => harness.dispose());

    const observed = await harness.runRetry(engine, mode);
    expect(observed).toEqual(EXPECTED_RETRY[engine][mode]);
  });

  it.each(NON_CODEBUDDY_ACP_CASES)('%s × %s：空输出取消不重开（守卫 CodeBuddy 特判不扩散）', async (engine, mode) => {
    const harness = await createMatrixHarness();
    cleanups.push(() => harness.dispose());

    const observed = await harness.runRetry(engine, mode, 'empty-cancel');
    expect(observed).toEqual(EMPTY_CANCEL_NO_REOPEN);
  });

  it('codex：delegate 同组复用进程池，与 oneshot 及同配置 probe 按用途分池隔离', async () => {
    const harness = await createMatrixHarness();
    cleanups.push(() => harness.dispose());

    const poolCheck = await harness.checkCodexPoolIsolation();
    expect(poolCheck).toEqual({
      samePoolDelegate: true,
      crossPoolDelegateVsOneshot: false,
      crossPoolProbeVsOneshot: false,
    });
  });
});
