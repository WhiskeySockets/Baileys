# kem.py <whatsapp-rust> <packages/core>: keep ML-KEM out of the functions that call it, and build the core with that copy
import glob,os,re,sys
W,C=sys.argv[1:]; p=W+'/wacore/libsignal/src/engine/kem.rs'; s=open(p).read()
s=s.replace('#[cfg_attr(target_os = "espidf", inline(never))]\npub fn encapsulate(','#[inline(never)]\npub fn encapsulate(').replace('\npub fn decapsulate(','\n#[inline(never)]\npub fn decapsulate(',1)
assert s.count('#[inline(never)]')==2; open(p,'w').write(s)
names=['wacore-appstate','wacore-binary','wacore-derive','wacore-libsignal','wacore-noise','waproto']; at={}
for t in glob.glob(W+'/**/Cargo.toml',recursive=True):
    m=re.search(r'^name\s*=\s*"([^"]+)"',open(t).read(),re.M)
    if m and m[1] in names: at[m[1]]=os.path.dirname(t)
assert len(at)==6,at
open(C+'/Cargo.toml','a').write('\n[patch."https://github.com/oxidezap/whatsapp-rust.git"]\n'+''.join(f'{n} = {{ path = "{d}" }}\n' for n,d in at.items()))
