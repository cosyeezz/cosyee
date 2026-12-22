import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { Retention } from './retention.ts'
import { openHistory, type HistoryOptions } from './history.ts'

// 测试运行器解析不了 node:sqlite 的静态导入。
const { DatabaseSync }=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')
export const minute=60_000,hour=3_600_000,day=86_400_000
export const base=Math.floor(1_800_000_000_000/day)*day+6*hour
export function temporary(){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cosyee-history-'))
  return {dir,file:path.join(dir,'data','observability.db')}
}
export function boot(file:string,started:number,options:Partial<HistoryOptions>={}){
  const history=openHistory({file,started,freeBytes:()=>2**40,...options})
  const memory=new Retention({},history.add)
  return {history,record:(at:number,value:number,name='experience.gap')=>
    memory.append([{kind:'metric',name,at,value}],at)}
}
export function inspect<T=Record<string,number|string|null>>(file:string,sql:string){
  const db=new DatabaseSync(file)
  try{return db.prepare(sql).all() as T[]}finally{db.close()}
}
export function execute(file:string,sql:string){
  const db=new DatabaseSync(file)
  try{db.exec(sql)}finally{db.close()}
}
