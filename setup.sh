#!/bin/bash
# setup.sh <checkout of 20881cad0b> <checkout of b168c55edc>   both already built. Only needed without the ready-made sides/ folder.
set -eo pipefail; H=$(cd "$(dirname "$0")" && pwd)
[ "$(git -C "$1" rev-parse HEAD)" = 20881cad0b85142c96e24664fe4c14d264d9bd78 ] && [ "$(git -C "$2" rev-parse HEAD)" = b168c55edcaf5869d858e702cd773689147c4d9a ] || { echo "wrong revisions"; exit 1; }
for x in "before:$1" "after:$2"; do T=${x#*:}/packages; O=$H/sides/${x%%:*}/packages; [ -e $O ] && { echo "$O exists"; exit 1; }
	mkdir -p $O/core $O/libsignal/node_modules; cp -R "$T/core/dist" "$T/core/package.json" $O/core/; cp -R "$T/libsignal/dist" "$T/libsignal/package.json" $O/libsignal/; ln -s ../../core $O/libsignal/node_modules/baileys-core; done
cd $H; [ -f messages.bin ] || node -e 'import("./lib.mjs").then(async l => { const { ls } = await l.open("before"); await l.makeFixture(ls, 5100) })'
find . -type f ! -name SHA256SUMS ! -path './out/*' -print0 | sort -z | xargs -0 shasum -a 256 > SHA256SUMS
shasum -a 256 sides/*/packages/core/dist/wasm/simd.wasm
