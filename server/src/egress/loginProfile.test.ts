import { MAIN_ENGINES, isMainEngineId, supportsVm } from '@cosyee/shared';
import { expect, it } from 'vitest';
import { loginProfileAccount, loginProfileId, loginProfileType } from './loginProfile.js';

it('可进虚拟机的引擎都能从登录身份还原出账号，其他名称都不是登录身份', () => {
  for (const type of Object.keys(MAIN_ENGINES).filter(isMainEngineId).filter(supportsVm)) {
    expect(loginProfileAccount(loginProfileId(type, 'a-b_1'))).toEqual({ type, accountId: 'a-b_1' });
  }
  for (const id of ['login-unknown-a', 'login-constructor-a', 'login-agy-', 'login-agy-a/b', 'x-login-agy-a', 'p1']) {
    expect(loginProfileAccount(id), id).toBeNull();
  }
  expect(loginProfileType('toString')).toBe(false);
});
