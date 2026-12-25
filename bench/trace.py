# trace.py <trace.jsonl> [pick]: memory V8 needs to optimise each WASM function. `pick` prints the numbers of the two session functions of the new build.
import json,re,sys
R=re.compile(r'#(\d+)\b.*?using TurboFan, took (\d+) ms and (\d+) / (\d+) max/total bytes; bodysize (\d+) codesize (\d+)'); all_={}
for l in open(sys.argv[1]):
    c=json.loads(l); f=all_.setdefault('/'.join(c['cell'].split('/')[:4]),{})
    for line in c['trace']:
        m=R.search(line)
        if not m: continue
        i,ms,mx,tot,body,code=map(int,m.groups())
        if mx>f.get(i,(0,))[0]: f[i]=(mx,tot,ms,body,code)
if sys.argv[2:]:
    f=all_.get('after/node/simd/native',{}); near=lambda size:min(f,key=lambda i:abs(f[i][3]-size))
    a,b=(near(54540),near(35183)) if f else (100,102); print(f'{a},{b}' if a!=b else '100,102')
else:
    for cell,f in all_.items():
        print(f"{cell}: {len(f)} functions optimised, {sum(x[1] for x in f.values())/1048576:.0f} MB in total")
        for i,(mx,tot,ms,body,code) in sorted(f.items(),key=lambda x:-x[1][0])[:6]: print(f"  #{i}: up to {mx/1048576:.1f} MB at once, {tot/1048576:.1f} MB in total, {ms} ms, body {body}, code {code}")
