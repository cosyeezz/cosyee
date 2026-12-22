import {vi} from 'vitest'

// Only the storage worker receives the SQLite fixture. Keep inherited preloads intact.
vi.mock('node:worker_threads',async importOriginal=>{
 const threads=await importOriginal<typeof import('node:worker_threads')>()
 return {...threads,Worker:class extends threads.Worker{
  constructor(url:URL,options:import('node:worker_threads').WorkerOptions){
   const preload=new URL('./sqlite.fixture.ts',import.meta.url)
   super(url,{...options,execArgv:[...process.execArgv,'--import',preload.href]})
  }
 }}
})
