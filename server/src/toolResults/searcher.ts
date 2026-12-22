// 每次查找开一个线程，超时或取消就终止它。
import { Worker } from 'node:worker_threads';
import type { SearchQuery, SearchResult } from './search.ts';

const START_MS = 10_000;

export class SearchTimeout extends Error {}

export function runSearch(file: string, query: SearchQuery, timeoutMs: number, signal?: AbortSignal): Promise<SearchResult> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('aborted'));
    const bundled = import.meta.url.endsWith('.mjs');
    const worker = new Worker(new URL(bundled ? './tool-results-worker.mjs' : './search.worker.ts', import.meta.url),
      { workerData: { file, query } });
    let timer = setTimeout(() => finish(() => reject(new Error('查找线程没有启动'))), START_MS);
    const abort = () => finish(() => reject(new Error('aborted')));
    let done = false;
    function finish(settle: () => void) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      void worker.terminate().catch(() => {});
      settle();
    }
    signal?.addEventListener('abort', abort, { once: true });
    worker.on('error', error => finish(() => reject(error)));
    worker.on('exit', () => finish(() => reject(new Error('查找线程提前退出'))));
    worker.on('message', (message: { ready?: true; result?: SearchResult }) => {
      if (message.result) return finish(() => resolve(message.result!));
      clearTimeout(timer);
      timer = setTimeout(() => finish(() => reject(new SearchTimeout())), timeoutMs);
    });
  });
}
