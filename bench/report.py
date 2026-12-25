# report.py <files>: footprint in MB of each process; "at rest" is after a garbage collection
import json,sys
rows=[json.loads(l) for f in sys.argv[1:] for l in open(f)]
have={m['mark'] for c in rows for m in c['marks']}
cols=[k for k in ['loaded','100 at rest','1000 at rest','5000','5000 at rest','20000 at rest','idle 60s','idle 180s'] if k in have]
print('| cell | '+' | '.join(cols)+' | peak | load |'); print('| --- '*(len(cols)+3)+'|')
for c in rows:
    m={x['mark']:x for x in c['marks']}
    print(f"| {c['cell']} | "+' | '.join(str(m[k]['footprintMB']) if k in m else '-' for k in cols)+f" | {max(x['peakMB'] for x in c['marks'])} | {c['load']:.0f} |")
