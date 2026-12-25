import json,sys,statistics as st
R=[json.loads(l) for f in sys.argv[1:] for l in open(f)]
print('load %.1f-%.1f'%(min(r['load'] for r in R),max(r['load'] for r in R)), 'wasm', sorted({(r['side'][:-1] if r['side'][-1].isdigit() else r['side'],r['var'],r['proof']['onDisk']) for r in R}))
print('| runtime | file | rows | operation | before | IQR | after | IQR | change | after later | after earlier | A/A | rounds | verdict |'); print('|'+' --- |'*14)
q=lambda v:'-' if len(v)<3 else '%.4g-%.4g'%tuple(st.quantiles(v,n=4)[i] for i in(0,2))
for key in sorted({(r['rt'],r['var'],r['arg']) for r in R},reverse=True):
    rows=[r for r in R if (r['rt'],r['var'],r['arg'])==key]; rounds={}
    for r in rows: rounds.setdefault(r['round'],{})[r['side']]=r
    for op in rows[0]['out']:
        b=[r['out'][op] for r in rows if r['side']!='after']; a=[r['out'][op] for r in rows if r['side']=='after']
        ab={0:[],1:[]}; aa={0:[],1:[]}
        for v in rounds.values():
            g=lambda s:v[s]['out'][op]; o=v['after']['order']
            for s in('before1','before2'): ab[o.index('after')>o.index(s)].append(100*(g('after')/g(s)-1))
            aa[o.index('before2')>o.index('before1')].append(100*(g('before2')/g('before1')-1))
        m=lambda v:st.median(v) if v else 0
        lim=max(abs(m(aa[0])),abs(m(aa[1]))); l,e=m(ab[1]),m(ab[0]); real=l*e>0 and min(abs(l),abs(e))>lim
        print(f"| {key[0]} | {key[1]} | {key[2]} | {op} | {m(b):.4g} | {q(b)} | {m(a):.4g} | {q(a)} | {100*(m(a)/m(b)-1):+.1f}% | {l:+.1f}% | {e:+.1f}% | {lim:.1f}% | {len(rounds)} | {('slower' if l>0 else 'faster') if real else 'same'} |")
