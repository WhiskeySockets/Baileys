#!/bin/bash
# run.sh check | trace | memory | report     macOS, Node 24, python3. No build and no install needed.
set -eo pipefail; cd "$(dirname "$0")"; mkdir -p out
export MESSAGES_FILE=$PWD/messages.bin
shasum -a 256 -c SHA256SUMS --quiet; node -v | grep -q '^v24\.' || { echo "needs Node 24, found $(node -v)"; exit 1; }
case $1 in
check) rm -f out/check.jsonl*; MARKS=100 python3 memory.py out/check.jsonl 1 {before,after}/node/simd/{native,legacy} after/node/simd/native/--liftoff-only; python3 report.py out/check.jsonl
	python3 - <<'P'
import json
import hashlib
mine={'before':'8f1887468fa887e6','after':'0d985cfd6270781e'}
for l in open('out/check.jsonl'):
    c=json.loads(l); s=c['cell'].split('/')[0]; p=next(m['proof'] for m in c['marks'] if m['mark']=='loaded')
    h=hashlib.sha256(open(f'sides/{s}/packages/core/dist/wasm/simd.wasm','rb').read()).hexdigest()[:16]
    assert (p['variant'],p['onDisk'],p['isNew'])==('simd',h,s=='after') and p['opened'] and all(o[1]==h for o in p['opened']),(c['cell'],p)
    print(s,h,'same file as in the first build' if h==mine[s] else 'differs from the first build, please report')
print('check ok: each side runs its own WASM file')
P
	;;
trace) MARKS=100,1000,5000 python3 memory.py out/why-trace.jsonl 1 {before,after}/node/simd/{native,legacy}/--trace-wasm-compilation-times ;;
memory) MARKS=100,1000,5000 VMMAP=1 python3 memory.py out/why.jsonl 5 {before,after}/node/simd/{native,legacy}{,/--liftoff-only} after/node/simd/{native,legacy}/--wasm-tier-up-filter={100,102} ;;
report) python3 report.py out/why.jsonl ;;
*) echo "usage: run.sh check|trace|memory|report"; exit 1 ;;
esac
{ date; node -v; sysctl -n machdep.cpu.brand_string hw.memsize; sw_vers -productVersion; } > out/environment.txt
