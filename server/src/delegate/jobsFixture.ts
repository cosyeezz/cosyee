import { DelegateJobs as Jobs, type DelegateJobsOptions } from './jobs.js';
export * from './jobs.js';

/** 不测试 SQLite 的用例显式注入单会话存储替身。传入真实端口时不覆盖。 */
export class DelegateJobs extends Jobs {
  constructor(o: DelegateJobsOptions = {}) {
    const ids = o.ids;
    super({ ...o, ids: {
      owns: () => true,
      createId: (id, rec) => ids?.saveId(id, rec),
      saveId: async () => {}, readId: async () => null,
      ...ids,
    } });
  }
}
