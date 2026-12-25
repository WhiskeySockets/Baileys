#!/usr/bin/env bash
# Runs Baileys against the workspace protococktail. A failing type check is the only thing that makes
# a protococktail update a new major: other failures and `buf breaking` findings are reported.
# The Baileys API gate is not part of this: Baileys re-exports `proto`, so every new revision changes
# that surface, and a new revision is not a major on its own.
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

# The update workflow raises the major when `Baileys type check` is listed, so that name is used only
# when tsc reports type errors. A tsc that did not run gets another name.
type_check() {
	type_errors="$(pnpm --filter baileys exec tsc --noEmit -p . 2>&1)"
	local status=$?
	if [ -n "$type_errors" ]; then echo "$type_errors"; fi
	return $status
}
echo '::group::Baileys type check'
type_errors=''
cd "$root" || exit 1
if type_check; then
	echo '::endgroup::'
else
	echo '::endgroup::'
	name='tsc run'
	if grep -q 'error TS' <<< "$type_errors"; then name='Baileys type check'; fi
	echo "::error::$name failed"
	failed+=("$name")
fi

step 'Baileys build' pnpm --filter baileys build
step 'Baileys tests' pnpm --filter baileys test

if [ "${#failed[@]}" -gt 0 ]; then
	(IFS=,; echo "failed=${failed[*]}")
	exit 1
fi
echo 'failed='
