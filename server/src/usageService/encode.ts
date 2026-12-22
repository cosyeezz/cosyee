import {labelText,modelName} from './model.ts'
import {fields,type UsageEvent} from './v1.ts'
// 一次遍历完成校验和规范化文本。只收普通数据；拿不准的一律返回 null，由 ledger 的通用路径判定。
const id=/^(?![sS][kK]-|[bB][eE][aA][rR][eE][rR])[\w.:/@+-]{1,160}$/,rawName=/^[a-zA-Z][\w.]{0,63}$/,max=Number.MAX_SAFE_INTEGER
const sortedOf=(s:string)=>s.split(' ').sort()
const top=new Set(sortedOf('v eventId requestId logicalId attempt revision occurredAt source identity provider grain execution status errorCode raw measures normalizer timings actual'))
const executionKeys=sortedOf('machine node engine account accountType purpose session parent task turn operation tool agent relatedSession configuredModel model effort tier region')
const executionSet=new Set(executionKeys),need=new Set(['machine','node','engine','account','accountType','purpose'])
const measureKeys=[...fields].sort(),measureSet=new Set<string>(fields)
const qualities=new Set(['reported','derived','allocated','estimated']),grains=new Set(['request','turn','reconciliation']),states=new Set(['sent','success','failed','cancelled','unknown'])
// 字段名和模型名种类很少，通过校验的只记名字，封顶后不再增加。
const rawSeen=new Set<string>(),modelSeen=new Map<string,string>()
const isRaw=(k:string)=>rawSeen.has(k)||rawName.test(k)&&(rawSeen.size<256&&rawSeen.add(k),true)
const modelText=(v:unknown)=>{
 let s=modelSeen.get(v as string)
 if(s===undefined&&modelName(v)){s=JSON.stringify(v) as string;if(modelSeen.size<256)modelSeen.set(v as string,s)}
 return s
}
const isId=(s:unknown):s is string=>typeof s==='string'&&id.test(s)
const isNum=(n:unknown):n is number=>typeof n==='number'&&n>=0&&n<=max
const isInt=(n:unknown):n is number=>Number.isSafeInteger(n)&&(n as number)>0
const spots=new Set(['provider','driver','host','ui']),scopes=new Set(['request','tool','turn'])
const msKeys=sortedOf('queued prepared sent response thinking token text last end received maxGap'),msSet=new Set(msKeys)
const plain=(o:unknown):o is Record<string,unknown>=>{if(!o||typeof o!=='object')return false;const p=Object.getPrototypeOf(o);return p===Object.prototype||p===null}

// 标识符通过校验后只含不需要转义的字符，可以直接拼进 JSON 文本；request、owner 与 requestKey()、authority() 逐字相同。
export type Encoded={body:string,fingerprint:string,request:string,owner:string}
const opt=(s:string|undefined)=>s===undefined?'null':`"${s}"`
function money(a:unknown){
 if(!plain(a)||Object.keys(a).length!==2||typeof a.amount!=='string'||!/^\d{1,8}(\.\d{1,9})?$/.test(a.amount)||typeof a.currency!=='string'||!/^[A-Z]{3}$/.test(a.currency))return null
 return `"actual":{"amount":"${a.amount}","currency":"${a.currency}"},`
}
function clocks(list:unknown){
 if(!Array.isArray(list)||list.length>64)return null
 let out=''
 for(const t of list){
  if(!plain(t)||Object.keys(t).length!==3||!spots.has(t.at as string)||!scopes.has(t.scope as string)||!plain(t.ms))return null
  for(const k in t.ms)if(!msSet.has(k))return null
  let ms=''
  for(const k of msKeys){const v=t.ms[k];if(v===undefined)continue;if(!isNum(v))return null;ms+=`,"${k}":${v}`}
  out+=`,{"at":"${t.at}","ms":{${ms.slice(1)}},"scope":"${t.scope}"}`
 }
 return `"timings":[${out.slice(1)}],`
}
export function encode(e:UsageEvent):Encoded|null{
 if(!plain(e)||e.v!==1)return null
 for(const k in e)if(!top.has(k))return null
 const {eventId,requestId,logicalId,source,normalizer,errorCode,attempt,revision,occurredAt,execution:x,raw,measures,provider,identity}=e
 if(!isId(eventId)||!isId(requestId)||logicalId!==requestId&&!isId(logicalId)||!isId(source)||!isId(normalizer)||errorCode!==undefined&&!isId(errorCode))return null
 if(!isInt(attempt)||!isInt(revision)||!isInt(occurredAt)||occurredAt>8640000000000000||!grains.has(e.grain)||!states.has(e.status))return null
 if(!plain(x)||!plain(raw)||!plain(measures))return null
 let ex='',me='',ra=''
 for(const k in x)if(!executionSet.has(k))return null
 for(const k of executionKeys){
  const v=(x as any)[k]
  if(v===undefined){if(need.has(k))return null;continue}
  if(k==='model'||k==='configuredModel'){const s=modelText(v);if(s===undefined)return null;ex+=`,"${k}":${s}`}
  else if(k==='agent'){if(!labelText(v))return null;ex+=`,"agent":${JSON.stringify(v)}`}
  else{if(!isId(v))return null;ex+=`,"${k}":"${v}"`}
 }
 for(const k in measures)if(!measureSet.has(k))return null
 for(const k of measureKeys){
  const m=(measures as any)[k]
  if(m===undefined)continue
  if(!plain(m))return null
  for(const n in m)if(n!=='value'&&n!=='quality'&&n!=='rule')return null
  const {value,quality,rule}=m as any
  if(quality==='unknown'?value!==null:!qualities.has(quality)||!isNum(value))return null
  if('rule' in m&&!isId(rule))return null
  me+=`,"${k}":{"quality":"${quality}"${rule===undefined?'':`,"rule":"${rule}"`},"value":${value}}`
 }
 for(const k of Object.keys(raw).sort()){
  const v=raw[k]
  if(!isRaw(k)||!isNum(v))return null
  ra+=`,"${k}":${v}`
 }
 const remote=identity==='provider'
 let pr=''
 if(remote){
  if(!plain(provider)||Object.keys(provider).length!==2||!isId(provider.namespace)||!isId(provider.key))return null
  pr=`"provider":{"key":"${provider.key}","namespace":"${provider.namespace}"},`
 }else if(identity!=='local'||provider!==undefined)return null
 const paid=e.actual===undefined?'':money(e.actual),times=e.timings===undefined?'':clocks(e.timings)
 if(paid===null||times===null)return null
 const a=`{${paid}"attempt":${attempt},${errorCode===undefined?'':`"errorCode":"${errorCode}",`}`
 const b=`"execution":{${ex.slice(1)}},"grain":"${e.grain}","identity":"${identity}","logicalId":"${logicalId}","measures":{${me.slice(1)}},"normalizer":"${normalizer}","occurredAt":${occurredAt},${pr}"raw":{${ra.slice(1)}},`
 const r=`"requestId":"${requestId}",`,c=`"revision":${revision},`,s=`"source":"${source}",`,z=`"status":"${e.status}",${times}"v":1}`
 const who=`"${x.machine}","${x.accountType}","${x.account}"`
 return {request:remote?`["${e.grain}","provider","${provider!.namespace}","${provider!.key}"]`:`["${e.grain}","local",${who},"${requestId}"]`,
  owner:`["${source}",${occurredAt},${who},${opt(x.session)},"${x.node}","${x.engine}",${opt(x.task)},"${logicalId}",${attempt}]`,
  body:`${a}"eventId":"${eventId}",${b}${r}${c}${s}${z}`,fingerprint:remote?a+b+c+z:a+b+r+c+s+z}
}
