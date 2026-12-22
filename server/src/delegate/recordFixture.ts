import { DelegateRecorder as Recorder } from './record.js';

// Windows 删除临时目录前要先释放 SQLite 文件句柄。
export class DelegateRecorder extends Recorder {
  private static readonly opened = new Set<DelegateRecorder>();
  constructor(...args: ConstructorParameters<typeof Recorder>) {
    super(...args);
    DelegateRecorder.opened.add(this);
  }
  override async close(): Promise<void> {
    if (DelegateRecorder.opened.delete(this)) await super.close();
  }
  static async closeAll(): Promise<void> {
    await Promise.all([...this.opened].map(r => r.close()));
  }
}
export type { DelegateIdRecord, DelegateIndexEntry, PersistedJobs } from './record.js';
