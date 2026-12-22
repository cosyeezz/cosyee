import { expect, it } from 'vitest';
import { discover, type SearchEntry } from './discovery.js';
import { LocalRanking } from './ranking.js';

function entry(id:string,name:string,category='天文'):SearchEntry {
  return {id,name,category,description:'',keywords:[],kind:'tool',mode:'deferred',use:'call',version:'one'};
}
const allowed=()=>true;

it('keeps the same top identity across catalog and query permutations for equivalent matches',()=>{
  const a=entry('north','星轨叠加');
  const b=entry('south','星轨叠加');
  const winners=new Set<string>();
  for(const rows of [[a,b],[b,a]]){
    const index=new LocalRanking(rows);
    for(const query of ['星轨 叠加','叠加 星轨']){
      const hits=index.search(query);
      expect(hits.map(h=>h.id).sort()).toEqual(['north','south']);
      winners.add(hits[0].id);
    }
  }
  expect(winners.size).toBe(1);
});

const stations=['松林','青峰','云海','石桥','白塔','南岭'];
const exposure='校准望远镜赤道仪极轴偏差';
const siblings=stations.map(site=>entry(site,site+exposure));
const neighbors=stations.flatMap(site=>[entry(site+'-sky',site+'测量夜空亮度'),entry(site+'-wind',site+'记录风速','气象')]);

it.each(['天文','气象'])('leaves room for a second intent in %s despite six close first matches',async category=>{
  const second=category==='天文'?'标注星座':'预报降雨';
  const rows=[...siblings,...neighbors,entry('second',second,category)];
  const {hits}=await discover(rows,`${exposure}，然后${second}`,{allowed,limit:5});
  expect(hits.length).toBeLessThanOrEqual(5);
  expect(hits.some(h=>stations.includes(h.id))).toBe(true);
  expect(hits.map(h=>h.id)).toContain('second');
});

it('prefers the requested operation and does not match a foreign object by a generic verb alone',()=>{
  const index=new LocalRanking([entry('a','查询星表'),entry('b','修订星表'),entry('c','查询星历')]);
  expect(index.search('修订星表')[0]?.id).toBe('b');
  expect(index.search('查询星表')[0]?.id).toBe('a');
  expect(index.search('查询陶瓷釉料')).toEqual([]);
});

it('keeps restricted rows out of decisions and hits after grants change with a warm index',async()=>{
  const rows=[4,1,5,0,3,2].map(i=>entry(String(i),`观测流星站点${i}`));
  const [manual,revoked,denied,visible,disabled,skill]=rows;
  manual.mode='manual';
  disabled.mode='disabled';
  skill.kind='skill';
  const grants=new Set([manual,revoked,visible,disabled,skill]);
  const options={type:'tool' as const,allowed:(row:SearchEntry)=>grants.has(row)};
  const query='观测流星';
  const cached=new LocalRanking([revoked,visible]);
  expect(cached.search(query).map(h=>h.id)).toContain(revoked.id);
  grants.delete(revoked);
  const requests:string[]=[];
  const remote=await discover(rows,query,{...options,decide:async(_,request)=>{
    requests.push(JSON.stringify(request));
    return {answers:request.questions.map(q=>({id:q.id,type:'binary' as const,value:true}))};
  }});
  expect(remote.method).toBe('decision');
  expect(requests.join('')).toContain(visible.name);
  for(const row of [manual,revoked,denied,disabled,skill])expect(requests.join('')).not.toContain(row.name);
  expect(remote.hits.map(h=>h.id)).toEqual([visible.id]);
  const local=await discover(rows,query,{...options,fallback:()=>cached});
  expect(local.hits.map(h=>h.id)).toEqual([visible.id]);
});
