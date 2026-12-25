# decide.py <why.jsonl>: does V8's optimising compiler, at work on the two session functions, explain the rise? Exit 0 only if yes for both row formats.
import json,sys
v={}
for l in open(sys.argv[1]):
    c=json.loads(l); s,_,_,fmt,*fl=c['cell'].split('/'); v.setdefault((s,fmt,'/'.join(fl)),[]).append(next(m['footprintMB'] for m in c['marks'] if m['mark']=='5000 at rest'))
at=lambda *k:sum(v[k])/len(v[k]); yes=[]
for fmt in ('native','legacy'):
    rise=at('after',fmt,'')-at('before',fmt,''); off=at('after',fmt,'--liftoff-only')-at('before',fmt,'--liftoff-only')
    only={k[2].split('=')[1]:at(*k)-at('after',fmt,'--liftoff-only') for k in v if k[0]=='after' and k[1]==fmt and 'filter' in k[2]}
    ok=rise>=15 and off<=rise/3 and sum(max(0,x) for x in only.values())>=rise/2; yes.append(ok)
    print(f"{fmt} rows, 5,000 sessions, at rest: rise {rise:+.1f} MB; without the optimising compiler {off:+.1f} MB; optimising only one function adds "+', '.join(f'#{i} {x:+.1f} MB' for i,x in only.items())+f"; runs {[v[(s,fmt,'')] for s in ('before','after')]} -> {'explained' if ok else 'rise below 15 MB' if rise<15 else 'not explained'}")
print('V8 EXPLANATION '+('CONFIRMED' if all(yes) else 'NOT CONFIRMED')); sys.exit(0 if all(yes) else 1)
