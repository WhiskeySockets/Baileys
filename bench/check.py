# check.py <out>: every process ran the WASM file of its own checkout
import hashlib,json,os,sys
first={'before':'8f1887468fa887e6','after':'0d985cfd6270781e'}
for l in open(sys.argv[1]):
    c=json.loads(l); s,_,var,*_=c['cell'].split('/'); p=next(m['proof'] for m in c['marks'] if m['mark']=='loaded')
    h=hashlib.sha256(open(f"{os.environ['SIDES']}/{s}/packages/core/dist/wasm/{var}.wasm",'rb').read()).hexdigest()[:16]
    assert p['variant']==var and p['onDisk']==h and p['isNew']==(s!='before') and p['opened'] and all(o[1]==h for o in p['opened']),(c['cell'],p)
    print(c['cell'],h,'' if var!='simd' or first.get(s)==h else '(another file than in the first build)')
