#!/usr/bin/env bash
# Runs the vitest suites a change can affect: Kopje's workerd suite (`kopje`) and its Node suite (`kopje-cli`).
#
#   scripts/test-affected.sh suites < paths   prints kopje= and kopje_code=<bool> for the changed paths
#   scripts/test-affected.sh [vitest args]    runs the affected suites
set -euo pipefail

suites() {
	local kopje=false kopje_code=false seen=false path
	while IFS= read -r path || [ -n "$path" ]; do
		[ -n "$path" ] || continue
		seen=true
		case $path in
			packages/kopje/*.md | deploy/*.md) kopje=true ;;
			*.md) ;;
			*) kopje=true kopje_code=true ;;
		esac
	done
	if [ "$seen" = false ]; then
		kopje=true kopje_code=true
	fi
	printf 'kopje=%s\nkopje_code=%s\n' "$kopje" "$kopje_code"
}

if [ "${1:-}" = suites ]; then
	suites
	exit 0
fi

if [ -z "${KOPJE:-}" ]; then
	if base=$(git merge-base origin/main HEAD 2>/dev/null); then
		result=$(git diff --no-renames --name-only "$base" | suites)
	else
		result=$(suites < /dev/null)
	fi
	KOPJE=$(sed -n 's/^kopje=//p' <<< "$result")
	KOPJE_CODE=$(sed -n 's/^kopje_code=//p' <<< "$result")
fi
KOPJE_CODE=${KOPJE_CODE:-$KOPJE}

projects=()
dirs=()
if [ "$KOPJE" = true ]; then
	if [ "$KOPJE_CODE" = true ]; then
		projects+=(--project kopje)
		[ -d packages/kopje/test ] && dirs+=(packages/kopje/test)
	fi
	projects+=(--project kopje-cli)
	[ -d packages/kopje/test-node ] && dirs+=(packages/kopje/test-node)
fi
echo "test-affected: kopje=$KOPJE kopje_code=$KOPJE_CODE" >&2
if [ ${#projects[@]} -eq 0 ]; then
	echo 'test-affected: no suite reads the changed paths' >&2
	exit 0
fi

file_count=0
if [ ${#dirs[@]} -gt 0 ]; then
	file_count=$(find "${dirs[@]}" -type f -name '*.test.ts' | wc -l | tr -d '[:space:]')
fi

args=()
while [ $# -gt 0 ]; do
	if [ "$1" = --shard ] && [ $# -ge 2 ] && [[ "$2" =~ ^([0-9]+)/([0-9]+)$ ]]; then
		idx=${BASH_REMATCH[1]}
		total=${BASH_REMATCH[2]}
		if [ "$file_count" -gt 0 ] && [ "$file_count" -lt "$total" ]; then
			if [ "$idx" -gt "$file_count" ]; then
				echo "test-affected: shard $idx/$total exceeds $file_count test file(s); skipping empty shard" >&2
				exit 0
			fi
			if [ "$file_count" -gt 1 ]; then
				args+=(--shard "$idx/$file_count")
			fi
		else
			args+=(--shard "$2")
		fi
		shift 2
		continue
	fi
	args+=("$1")
	shift
done

exec pnpm run test "${projects[@]}" ${args[@]+"${args[@]}"}
