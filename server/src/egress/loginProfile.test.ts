import { expect, it } from 'vitest';
import { loginProfileAccount, loginProfileId, loginProfileType } from './loginProfile.js';

it('四种登录身份能还原出账号，其他名称都不是登录身份', () => {
  for (const type of ['claude', 'agy', 'kirocli', 'codex'] as const) {
    expect(loginProfileAccount(loginProfileId(type, 'a-b_1'))).toEqual({ type, accountId: 'a-b_1' });
  }
  for (const id of ['login-pi-a', 'login-constructor-a', 'login-agy-', 'login-agy-a/b', 'x-login-agy-a', 'p1']) {
    expect(loginProfileAccount(id), id).toBeNull();
  }
  expect(loginProfileType('toString')).toBe(false);
});
