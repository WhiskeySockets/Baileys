#!/bin/bash
# run.sh [new output folder]   macOS, Node 24, pnpm, cargo, wasm-pack, wasm-opt, python3. Everything goes to the output folder, the answer to result.txt.
set -o pipefail; H=$(cd "$(dirname "$0")" && pwd); mkdir -p "${1:-$H/out}" || exit 1; O=$(cd "${1:-$H/out}" && pwd); R=$O/result.txt; B=$H/bench
[ -z "$(ls -A "$O")" ] || { echo "$O is not empty, give a new folder"; exit 1; }
unset CARGO_TARGET_DIR; export BAILEYS_CORE_SKIP_PREBUILT=1 SIDES=$O/src MESSAGES_FILE=$O/messages.bin PYTHONDONTWRITEBYTECODE=1
say() { echo "$@" | tee -a "$R"; }
stop() { say "STOPPED: $*"; exit 1; }
state() { say "$1: $(date '+%F %T'),$(uptime | sed 's/.*load/ load/'), $(vm_stat | grep Swapouts | tr -s ' '), $(pmset -g batt | head -1), $(pmset -g | grep lowpowermode | tr -s ' ')"; }
# fetch <folder> <repository> <commit>
fetch() { git init -q "$SIDES/$1" && git -C "$SIDES/$1" fetch -q --depth 1 "https://github.com/$2.git" $3 && git -C "$SIDES/$1" checkout -q --detach FETCH_HEAD && [ "$(git -C "$SIDES/$1" rev-parse HEAD)" = $3 ]; }
build() { (cd "$SIDES/$1" && pnpm install --frozen-lockfile && pnpm --filter baileys-core build && pnpm build) > "$O/build-$1.log" 2>&1; }
mem() { local out=$1 idle=$2; shift 2; (cd "$B" && python3 memory.py "$O/$out" $idle "$@") 2>> "$O/errors.log"; }

mkdir -p "$SIDES"
for c in git node pnpm cargo wasm-pack wasm-opt python3 vmmap; do command -v $c > /dev/null || stop "$c is missing"; done
node -v | grep -q '^v24\.' || stop "needs Node 24, found $(node -v)"
say "core 0.9.0 memory: $(node -v), $(sysctl -n machdep.cpu.brand_string), $(($(sysctl -n hw.memsize) / 1073741824)) GB, macOS $(sw_vers -productVersion), $(wasm-opt --version)"
NEW=b168c55edcaf5869d858e702cd773689147c4d9a
fetch before WhiskeySockets/Baileys 20881cad0b85142c96e24664fe4c14d264d9bd78 && fetch after WhiskeySockets/Baileys $NEW || stop "fetch failed"
for s in before after; do build $s || stop "build of $s failed, see build-$s.log"; done
say "$(cd "$SIDES" && shasum -a 256 */packages/core/dist/wasm/simd.wasm | cut -c1-16,65-)"
(cd "$B" && node -e 'import("./lib.mjs").then(async l => { const { ls } = await l.open("before"); await l.makeFixture(ls, 20100) })') || stop "messages failed"
state start
MARKS=100 mem check.jsonl 1 {before,after}/node/{simd,nosimd}/native && python3 "$B/check.py" "$O/check.jsonl" | tee -a "$R" || stop "check failed, see errors.log"

say; say "== 903: memory V8 needs to optimise each function"
MARKS=100,1000,5000 mem trace.jsonl 1 {before,after}/node/simd/{native,legacy}/--trace-wasm-compilation-times && python3 "$B/trace.py" "$O/trace.jsonl" | tee -a "$R" || stop "903 failed, see errors.log"
F=$(python3 "$B/trace.py" "$O/trace.jsonl" pick) || stop "no function numbers"; say "session functions of the new build: $F"

say; say "== 904: is it the optimising compiler?"
A=({before,after}/node/simd/{native,legacy}{,/--liftoff-only}); for f in ${F/,/ }; do A+=(after/node/simd/{native,legacy}/--wasm-tier-up-filter=$f); done
Z=(); for c in "${A[@]}"; do Z=("$c" "${Z[@]}"); done
export MARKS=100,1000,5000; VMMAP=1 mem why.jsonl 5 "${A[@]}" && mem why.jsonl 5 "${Z[@]}" || stop "904 failed, see errors.log"; unset MARKS
python3 "$B/report.py" "$O/why.jsonl" | tee -a "$R"; python3 "$B/decide.py" "$O/why.jsonl" | tee -a "$R"; ok=$?
state "after 904"
[ $ok = 0 ] || { say "897 and 910 not run: they are only needed if the explanation is confirmed. DONE"; exit 0; }

say; say "== 897: one-time or growing? 20,000 sessions, then 3 minutes idle"
mem long.jsonl 180 {before,after}/node/{simd,nosimd}/{native,legacy} && python3 "$B/report.py" "$O/long.jsonl" | tee -a "$R" || say "897 failed, see errors.log"

say; say "== 910: the new core with ML-KEM kept out of the session functions (names = unchanged code, kemrust = change in Rust only, kemout = also in wasm-opt)"
C=$SIDES/diag/packages/core
pack() { (cd "$C"; CARGO_PROFILE_RELEASE_STRIP=none RUSTFLAGS='-C target-feature=+simd128' wasm-pack build --target web --out-dir pkg --no-pack --no-opt); }
side() { local P=$SIDES/$1/packages; shift; mkdir -p "$C/dist/wasm" "$P/core" "$P/libsignal/node_modules"
	wasm-opt "$@" $FLAGS --enable-simd "$C/pkg/baileys_core_bg.wasm" -o "$C/dist/wasm/simd.wasm"; cp "$C/dist/wasm/simd.wasm" "$C/dist/wasm/nosimd.wasm"
	(cd "$C"; node scripts/build-ts.mjs); cp -R "$C/dist" "$C/package.json" "$P/core/"
	cp -R "$SIDES"/after/packages/libsignal/{dist,package.json} "$P/libsignal/"; ln -s ../../core "$P/libsignal/node_modules/baileys-core"; }
diag() { set -e; (cd "$SIDES/diag"; pnpm install --frozen-lockfile)
	FLAGS=$(node -e 'const s=require("fs").readFileSync(process.argv[1],"utf8");console.log([...s.match(/wasmOptFlags = \[([\s\S]*?)\]/)[1].matchAll(/\x27([^\x27]+)\x27/g)].map(m=>m[1]).filter(f=>f!=="--strip-debug").join(" "))' "$C/scripts/build-wasm.mjs"); echo "$FLAGS"
	pack; side names -g; python3 "$B/kem.py" "$SIDES/whatsapp-rust" "$C"; pack; side kemrust -g; side kemout -g '--no-inline=*kem*capsulate*'; }
fetch diag WhiskeySockets/Baileys $NEW && fetch whatsapp-rust oxidezap/whatsapp-rust 8574c261646cdfce780f0bb8a67dd592291852d2 || stop "910: fetch failed"
(diag) > "$O/build-diag.log" 2>&1; [ $? = 0 ] || stop "910: build failed, see build-diag.log"
export MARKS=100,1000,5000; mem kem.jsonl 5 {names,kemrust,kemout}/node/simd/{native,legacy} && mem kem.jsonl 5 {kemout,kemrust,names}/node/simd/{legacy,native} && python3 "$B/check.py" "$O/kem.jsonl" > "$O/kem-check.txt" && python3 "$B/report.py" "$O/kem.jsonl" | tee -a "$R" || say "910: memory failed, see errors.log"
state end; say DONE
