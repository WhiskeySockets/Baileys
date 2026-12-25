# count.py <out> <rounds> <runtimes> <variants>
import json,os,random,subprocess,sys
from procstat import usage
out,rounds,rts,vs=sys.argv[1:5]; script=(sys.argv+['count.mjs'])[5]; import power; power.note(out); rnd=random.Random(9)
for r in range(int(rounds)):
    for rt in rts.split(','):
        for var in vs.split(','):
            for fmt in(('-',) if script=='appcount.mjs' else ('native','legacy')):
                sides=['before1','before2','after']; rnd.shuffle(sides)
                for side in sides:
                    p=subprocess.Popen([rt,script,side,fmt],stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True,env=dict(os.environ,BAILEYS_CORE_FORCE_NOSIMD='1' if var=='nosimd' else '0'))
                    pr=json.loads(p.stdout.readline()); assert pr['variant']==var and pr['isNew']==(side=='after'); p.stdin.write('\n'); p.stdin.flush(); v={}
                    while True:
                        l=p.stdout.readline().strip()
                        if not l: break
                        u=usage(p.pid)
                        if l!='end': n,name=l.split(' ',1); at=u
                        else: v.setdefault(name,[]).append((u['instructions']-at['instructions'])/int(n))
                        p.stdin.write('\n'); p.stdin.flush()
                    assert p.wait()==0
                    open(out,'a').write(json.dumps({'round':r,'rt':rt,'var':var,'arg':fmt,'side':side,'order':sides,'load':os.getloadavg()[0],'proof':pr,'out':{k:sorted(x)[2]/1000 for k,x in v.items()}})+'\n')
