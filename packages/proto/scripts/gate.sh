#!/usr/bin/env bash
# Runs Baileys against the workspace protococktail. A failing step is the only thing that makes a
# protococktail update a new major: `buf breaking` findings alone are reported, not enforced.
#
#   packages/proto/scripts/gate.sh [--work-dir <dir>]
#
# Exits 0 when every step passed and 1 otherwise, after running all of them, and prints
# `failed=<step,step>` so the caller can report what broke.
set -uo pipefail

root="$(cd "$(dirname "$0")/../../.." && pwd)"
work_dir="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/protococktail-gate"
if [ "${1:-}" = "--work-dir" ]; then work_dir="$2"; fi

failed=()
step() {
	local name="$1"
	shift
	echo "::group::$name"
	if (cd "$root" && "$@"); then
		echo "::endgroup::"
	else
		echo "::endgroup::"
		echo "::error::$name failed"
		failed+=("$name")
	fi
}

step 'protococktail tests' pnpm --filter protococktail test
step 'Baileys type check' pnpm --filter baileys exec tsc --noEmit -p .
step 'Baileys build' pnpm --filter baileys build
step 'Baileys tests' pnpm --filter baileys test
step 'Baileys API gate (pinned baseline)' node packages/baileys/scripts/api-gate/check.mjs --work-dir "$work_dir/pinned"
step 'Baileys API gate (baileys@latest)' node packages/baileys/scripts/api-gate/check.mjs --work-dir "$work_dir/latest" --baseline baileys@latest

if [ "${#failed[@]}" -gt 0 ]; then
	(IFS=,; echo "failed=${failed[*]}")
	exit 1
fi
echo 'failed='
