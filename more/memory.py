# memory.py <out.jsonl> <idle seconds> <cell>...   cell: side/runtime/variant/format[/flags]. Active parts run one after the other, idle parts together.
import json,os,subprocess,sys,time
H=os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0,H)
from procstat import usage
out,idle,cells=sys.argv[1],int(sys.argv[2]),sys.argv[3:]
import power; power.note(out)
def spot(c):
    u=usage(c['p'].pid); return {'footprintMB':round(u['footprintMB'],1),'peakMB':round(u['peakFootprintMB'],1),'rssMB':round(u['rssMB'],1),'cpuMs':round(u['cpuMs'])}
live=[]
for cell in cells:
    side,rt,var,fmt,*flags=cell.split('/')
    env=dict(os.environ); env['BAILEYS_CORE_FORCE_NOSIMD']='1' if var=='nosimd' else '0'
    cmd=[rt]+(['--expose-gc'] if rt=='node' else [])+[f for f in ('/'.join(flags)).split(',') if f]+[H+'/memory.mjs',side,fmt]
    p=subprocess.Popen(cmd,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=sys.stderr,text=True,env=env,cwd=H)
    c={'cell':cell,'p':p,'marks':[],'load':os.getloadavg()[0],'t':time.time()}; live.append(c)
    other=[]
    while True:
        l=p.stdout.readline()
        if not l: raise SystemExit(f'{cell} ended early')
        if not l.startswith('{'): other.append(l); continue
        m=json.loads(l); m.update(spot(c)); c['marks'].append(m)
        if m['mark']=='idle': c['idleFrom']=time.time(); break
        p.stdin.write('\n'); p.stdin.flush()
    c['activeS']=round(time.time()-c['t'],1); c['trace']=other
for c in live:
    for s in sorted({min(60,idle),idle}):
        d=c['idleFrom']+s-time.time()
        if d>0: time.sleep(d)
        c['marks'].append({'mark':f'idle {s}s',**spot(c)})
    if os.environ.get('VMMAP'): c['vmmap']=subprocess.run(['vmmap','-summary',str(c['p'].pid)],capture_output=True,text=True).stdout
    c['p'].kill()
with open(out,'a') as f:
    for c in live: f.write(json.dumps({k:v for k,v in c.items() if k!='p'})+'\n')
