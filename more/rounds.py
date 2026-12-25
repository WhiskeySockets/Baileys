# rounds.py <out.jsonl> <script> <rounds> <runtimes> <variants> <arg lists, comma separated> [extra args]
# before1 and before2 are the same build: their difference is the noise limit. All six orders are used in turn.
import json,os,subprocess,sys,itertools
H=os.path.dirname(os.path.abspath(__file__)); out,script,rounds,rts,vars_,args=sys.argv[1:7]; extra=sys.argv[7:]
import power; power.note(out)
orders=list(itertools.permutations(['before1','before2','after']))
for r in range(int(rounds)):
    for rt in rts.split(','):
        for var in vars_.split(','):
            for a in args.split(','):
                order=orders[r%6]
                for side in order:
                    env=dict(os.environ,BAILEYS_CORE_FORCE_NOSIMD='1' if var=='nosimd' else '0')
                    p=subprocess.run([rt,f'{H}/{script}',side]+([a] if a!='-' else [])+extra,capture_output=True,text=True,env=env,cwd=H)
                    if p.returncode: sys.exit(p.stderr)
                    d=json.loads(p.stdout.strip().splitlines()[-1]); pr=d['proof']
                    assert pr['variant']==var and pr['isNew']==(side=='after'),(side,var,pr)
                    if rt=='node': assert pr['opened'][-1][1]==pr['onDisk'],pr
                    open(out,'a').write(json.dumps({'round':r,'rt':rt,'var':var,'arg':a,'side':side,'order':list(order),'load':os.getloadavg()[0],**d})+'\n')
