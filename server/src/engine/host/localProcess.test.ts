import { expect, it } from 'vitest';
import { acpEnvironment } from './localProcess.js';

it('四家本机驱动只继承系统环境，覆盖和删除忽略变量名大小写', () => {
  const base = {
    Path: 'bin', TEMP: 'scratch', Home: 'old', USERPROFILE: 'old',
    cOsYeE_aGeNt_ToKeN: 'fake', CODEX_HOME: 'other', ANTHROPIC_BASE_URL: 'other',
    OPENAI_API_KEY: 'fake', AWS_SESSION_TOKEN: 'fake', PI_CODING_AGENT_DIR: 'other',
    Kiro_Api_Key: 'other', CODEBUDDY_CONFIG_DIR: 'other', AGY_HOME: 'other', DSH_HOME: 'other',
  };
  expect(acpEnvironment(base, { HOME: 'current', userprofile: undefined, KIRO_API_KEY: 'selected' }))
    .toEqual({ Path: 'bin', TEMP: 'scratch', HOME: 'current', KIRO_API_KEY: 'selected' });
  expect(base.Home).toBe('old');
  expect(base.Kiro_Api_Key).toBe('other');
});
