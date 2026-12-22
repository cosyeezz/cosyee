import type {DataStore,Step,Result} from './core.ts'

// A single producer keeps ownership of fragment order. The repository includes
// binding, context version, and previous sequence predicates in every plan.
export interface StreamPlan {
 begin():Step[]
 append(text:string,from:number,to:number,final:boolean):Step[]
}
export class StreamBuffer {
 private store:DataStore
 private plan:StreamPlan
 private id:string
 private text=''
 private from=0
 private seq=0
 private state:'new'|'active'|'writing'|'stopped'|'done'='new'
 constructor(store:DataStore,id:string,plan:StreamPlan){
  if(!id||id.length>256)throw Error('invalid stream')
  this.store=store;this.id=id;this.plan=plan
 }
 async begin(){
  if(this.state!=='new')throw Error('already started')
  this.state='writing'
  return this.commit('start',this.plan.begin(),false)
 }
 accept(seq:number,fragment:string){
  if(this.state!=='active')return 'blocked'
  if(seq!==this.seq+1)return 'conflict'
  if(fragment.length>32768||this.text.length+fragment.length>32768)return 'overloaded'
  this.seq=seq;this.text+=fragment
  return 'buffered'
 }
 async flush(final=false){
  if(this.state!=='active')throw Error('not active')
  if(!final&&this.from===this.seq)throw Error('empty flush')
  this.state='writing'
  return this.commit([this.from,this.seq,Number(final)].join(':'),this.plan.append(this.text,this.from,this.seq,final),final)
 }
 private async commit(key:string,steps:Step[],final:boolean):Promise<Result>{
  if(!steps.some(s=>s.expect===1)){this.state='stopped';throw Error('missing version fence')}
  const r=await this.store.write(steps,{id:'stream:'+this.id+':'+key,priority:1,durability:'full'})
  if(r.status==='committed'||r.status==='duplicate'){
   this.from=this.seq;this.text='';this.state=final?'done':'active'
  }else this.state='stopped'
  return r
 }
}
