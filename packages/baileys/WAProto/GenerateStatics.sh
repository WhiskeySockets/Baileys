#!/bin/sh
# Deprecated: the protobuf bindings moved to the `protococktail` package (packages/proto).
# Generate them there with `pnpm --filter protococktail generate`, or extract a new revision with
# `pnpm --filter protococktail update`. See packages/proto/README.md.
echo "WAProto/GenerateStatics.sh is deprecated; running 'pnpm --filter protococktail generate' instead." >&2
cd "$(dirname "$0")/../../proto" 2>/dev/null || {
	echo "packages/proto not found. The bindings are published as the protococktail npm package." >&2
	exit 1
}
exec node scripts/generate.mjs
