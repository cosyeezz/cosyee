"""Offline, synthetic profile steps JSONL only. stdout: summaries; optional new file: per-member evidence."""
import sys, json, math, bisect
from collections import Counter


def stats(xs):
    xs = sorted(xs)
    return [round(xs[math.ceil(len(xs)*q)-1], 4) for q in (.5,.95,.99,1)]


def histogram(xs):
    bins = [0]*6
    fine = Counter()
    for x in xs:
        bins[bisect.bisect_right([1,3,5,7,9], x)] += 1
        fine[math.floor(x*10)] += 1
    return dict(count=bins, percent=[100*n/len(xs) for n in bins], tenths=dict(sorted(fine.items())), quantiles=stats(xs))


def analyze(a, out):
    tag = a['trace']
    limit = 3 if tag.startswith('1:') else 5
    req = a['requests']
    assert len(req) == 5000
    writes = [e for e in a['events'] if e['session'] and e['writer']]
    copies = [(b['copyStart'], b['copyStart']+b['copy']) for b in a['backupStages']]
    ticks = a['ticks']
    seen = set()
    rows = []
    for i,e in enumerate(writes):
        if not e.get('members'):
            continue
        assert e['origin'] == a['origin']
        assert e['scheduled'] <= e['wake'] <= e['run'] <= e['entered'] <= e['locked'] <= e['commitStart'] <= e['commitStart']+e['commit'] <= e['done'] <= e['reply']
        for seq,queued in e['members']:
            assert seq not in seen
            seen.add(seq)
            r = req[seq]
            start,mid,end = r['before'],r['middle'],r['after']
            assert start <= mid <= queued <= e['run'] <= e['reply'] <= end
            prev = []
            j = i-1
            while j >= 0 and writes[j]['reply'] > queued:
                prev.append(writes[j])
                j -= 1
            prior = sum(max(0,p['commitStart']+p['commit']-max(queued,p['commitStart'])) for p in prev if p.get('members'))
            maint = sum(max(0,p['done']-max(queued,p['entered'])) for p in prev if not p.get('members'))
            cp = sum(max(0,p['cpEnd']-max(queued,p['cpStart'])) for p in [e,*prev])
            copy = any(lo < end and hi > start for lo,hi in copies)
            k = bisect.bisect_left(ticks,[start])
            drift = 0
            while k < len(ticks) and ticks[k][0] < end:
                drift = max(drift,min(end,ticks[k][1])-ticks[k][0]); k += 1
            row = dict(ms=end-start,write=end-mid,read=mid-start,queue=e['run']-queued,prior=prior,maint=maint,commit=e['commit'],cp=cp,copy=copy,
                       immediate=max(0,e['wake']-max(queued,e['scheduled'])),reply=end-e['done'],drift=drift,send=e['entered']-e['run'])
            rows.append(row)
            if out:
                print(json.dumps(dict(tag=tag,seq=seq,batch=i,queued=queued,**r,**row)),file=out)
    assert seen == set(range(5000))
    slow = [r for r in rows if r['ms'] > limit]
    flags = Counter()
    for r in slow:
        flags['own>=3'] += r['commit'] >= 3
        flags['prior>=2.5'] += r['prior'] >= 2.5
        flags['either'] += r['commit'] >= 3 or r['prior'] >= 2.5
        flags['maintenance'] += r['maint'] > 0
        flags['checkpoint'] += r['cp'] > 0
        flags['copy'] += r['copy']
        for key in ('immediate','reply','drift','send','read'):
            flags[key] += r[key] >= 1
    result = dict(tag=tag,interaction=histogram([r['ms'] for r in rows]),write=histogram([r['write'] for r in rows]),
                  above5=sum(r['ms']>5 for r in rows),limit=limit,slow=len(slow),flags=flags,
                  slowStats={k:stats([r[k] for r in slow]) for k in rows[0] if k!='copy' and slow},
                  longest=max(rows,key=lambda r:r['ms']),batchCount=sum(bool(e.get('members')) for e in writes))
    print(json.dumps(result))


if __name__ == '__main__':
    out = open(sys.argv[2],'x') if len(sys.argv)>2 else None
    with open(sys.argv[1]) as log:
        for line in log:
            if line.startswith('{"trace":'):
                analyze(json.loads(line),out)
    if out:
        out.close()
