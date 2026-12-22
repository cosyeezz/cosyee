import { readFileSync } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
import { search, type SearchQuery } from './search.ts';

const { file, query } = workerData as { file: string; query: SearchQuery };
const text = readFileSync(file, 'utf8');
// 读完再开始计时，时限只算查找
parentPort!.postMessage({ ready: true });
parentPort!.postMessage({ result: search(text, query) });
