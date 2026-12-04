#!/usr/bin/env bash
# Times Kopje's release-range upgrade on the benchmark store (packages/kopje/test/bench/migration-cost.ts).
#
#   scripts/kopje-bench-range.sh <head checkout> [<base checkout>]
#
# The range starts at the first migration the newest release does not carry: the highest kopje-v* tag on main's
# history (origin/main) that is also in the head's, so a tag pushed to a branch never shortens it. The head runs its
# range RUNS times (default 3) at each scale of SCALES (default "1 0.1" when unset; each a positive decimal, read as the
# number it is, so 1.0 is 1, and 1 must be among them); at scale 1 each head run is followed by a base run, so a slow
# machine shows in both. Wall time is advisory: its figures are some of the triggers of the screen on Cloudflare
# (packages/kopje/RELEASING.md), with the range's shape and changes since the last screen. The script fails only when a
# run fails (an error or one of the bench's assertions) or reports too little; it warns when the head's median at scale
# 1 is past the budget the runs report (UPGRADE_BUDGET_MS) or a step's median at scale 1 is above STEP_WARN_MS.
# KOPJE_BENCH_REPORT_ONLY turns off the budget check of a base that still has one. Each run also reports its foreign-key
# check ('store' or 'skipped'), a retry estimate (retryEstimateMs, reported, and warned about past the budget: see the
# bench's header), each step's time (steps) and the seed's rows written and database size (seed). A base that predates
# those fields counts as 'store' with no estimate ('-'); the head must report them.
#
# Printed, and written as Markdown to GITHUB_STEP_SUMMARY when it is set: the input digest of the head
# (packages/kopje/bench/migration-cpu/inputs.mjs); each checkout's runs and medians, with the head's seed figures; the
# head/base ratio of the scale-1 medians, with the runner's CPU model, warned about above HEAD_BASE_WARN (never a
# failure; none for a head-only run or a base without the range's first file); the head's five largest steps at each
# scale by median; and, when SCALES holds 1 and 0.1, each step's growth between them, its runs paired by (path, phase,
# name) as the bench's JSON gives them, with its median at 1, in the first of these classes that applies:
#   unpaired                         the step ran at one scale only;
#   insufficient timing resolution   its fastest run at 0.1 took under RESOLUTION_MS;
#   clear exceedance                 its fastest run at 1 over its slowest at 0.1 is above GROWTH, and that fastest run
#                                    took at least CLEAR_MS;
#   inconclusive                     its median at 1 over its median at 0.1 is above GROWTH;
#   within                           otherwise.
# A clear exceedance or an inconclusive step is warned about; neither fails. Ratios are printed to one decimal and
# compared unrounded. Fixtures: scripts/kopje-bench-range.test.mjs.
set -euo pipefail

head=$1
base=${2:-}
runs=${RUNS:-3}
summary=${GITHUB_STEP_SUMMARY:-/dev/null}
GROWTH=40
CLEAR_MS=1000
RESOLUTION_MS=50
HEAD_BASE_WARN=1.10
# Half of the 60 seconds of CPU the shipped wrangler.jsonc gives one Store invocation, each step being one.
STEP_WARN_MS=30000
ESC=$'\e'
logs=$(mktemp -d)
trap 'rm -rf "$logs"' EXIT

# SCALES (default "1 0.1" when unset), each a positive decimal written as the number it is, each once, and 1 among
# them: the budget, the step warning and the head/base ratio read the scale-1 runs, so a list without that scale is
# refused rather than left unread.
scales=()
for token in ${SCALES-1 0.1}; do
	if ! [[ $token =~ ^([0-9]+(\.[0-9]*)?|\.[0-9]+)$ ]] || ! awk -v s="$token" 'BEGIN { exit !(s + 0 > 0) }'; then
		echo "::error::SCALES holds '$token', which is not a positive decimal"
		exit 1
	fi
	value=$(awk -v s="$token" 'BEGIN { printf "%.10g", s + 0 }')
	case " ${scales[*]} " in
	*" $value "*)
		echo "::error::SCALES holds the scale $value twice"
		exit 1
		;;
	esac
	scales+=("$value")
done
case " ${scales[*]} " in
*" 1 "*) ;;
*)
	echo "::error::SCALES holds no scale 1 (it holds '${scales[*]}'): the budget reads the scale-1 runs"
	exit 1
	;;
esac

# Reads a bench run's output line (JSON) on stdin and prints "<ms> <budget ms> <foreign-key check or -> <retry
# estimate ms or -> <seed rows written or -> <seed database size or ->", then one line per well-formed step: its
# identity (the JSON of [path, phase, name]), its ms, path, phase and name (JSON-escaped, | escaped for Markdown),
# separated by tabs. Exits non-zero when the line is not JSON or holds no time or budget.
# shellcheck disable=SC2016
PARSE='
const run = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
if (!Number.isInteger(run.ms) || !Number.isInteger(run.budgetMs)) process.exit(1);
const int = (v) => (Number.isInteger(v) ? v : "-");
const word = (v) => (typeof v === "string" && /^[a-z]+$/.test(v) ? v : "-");
console.log([run.ms, run.budgetMs, word(run.foreignKeyCheck), int(run.retryEstimateMs), int(run.seed?.rowsWritten),
  int(run.seed?.databaseSize)].join(" "));
for (const step of Array.isArray(run.steps) ? run.steps : []) {
  const { path, phase, name, ms } = step ?? {};
  if (word(path) === "-" || word(phase) === "-" || typeof name !== "string" || !Number.isInteger(ms)) continue;
  const shown = JSON.stringify(name).slice(1, -1).replaceAll("|", "\\|");
  console.log([JSON.stringify([path, phase, name]), ms, path, phase, shown].join("\t"));
}
'

migrations() {
	git -C "$1" ls-tree --name-only "$2" packages/kopje/migrations/ \
		| sed -n 's#^packages/kopje/migrations/\([0-9]\{4\}_[a-z0-9_]*\)\.sql$#\1#p'
}

tag=''
while IFS= read -r candidate; do
	if git -C "$head" merge-base --is-ancestor "$candidate" HEAD; then
		tag=$candidate
		break
	fi
done < <(git -C "$head" tag --list 'kopje-v*' --merged origin/main --sort=-v:refname)
if [ -z "$tag" ]; then
	echo "::error::no kopje-v* tag on main's history is in the head's"
	exit 1
fi
from=$(comm -13 <(migrations "$head" "$tag" | sort) <(migrations "$head" HEAD | sort) | head -n 1)
if [ -z "$from" ]; then
	echo "every migration is in $tag: nothing to measure" | tee -a "$summary"
	exit 0
fi

digest=$(cd "$head" && node packages/kopje/bench/migration-cpu/inputs.mjs HEAD)
range() { migrations "$1" HEAD | sort | awk -v from="$from" '$0 >= from' | paste -sd ' ' -; }
echo "head range: $(range "$head")"
echo "input digest: $digest"
if [ -n "$base" ]; then
	if migrations "$base" HEAD | grep -qx "$from"; then
		echo "base range: $(range "$base")"
	else
		echo "base has no $from: measuring the head only"
		base=''
	fi
fi

# One run of checkout $1 at scale $3, named $2 (head-<scale>-N or base-1-N): prints "<ms> <budget ms> <foreign-key
# check> <retry estimate ms or -> <seed rows written or -> <seed database size or ->", and appends a head run's steps to
# $logs/steps as PARSE prints them, after the scale and a tab. Fails, showing the run's output, when the run fails or
# reports no time, or a head run omits a field.
measure() {
	local log=$logs/$2.log line parsed ms budget check retry steps rows size
	if ! (cd "$1" && KOPJE_BENCH_SCALE=$3 KOPJE_BENCH_MIGRATION='' KOPJE_BENCH_FROM="$from" KOPJE_BENCH_REPORT_ONLY=1 \
		pnpm --filter kopje bench:migration) >"$log" 2>&1; then
		echo "::error::$2 failed" >&2
		cat "$log" >&2
		return 1
	fi
	# The JSON line, terminal escapes (colour, reset) removed.
	line=$(sed "s/${ESC}\[[0-9;]*[A-Za-z]//g" "$log" | grep -o '{"migrations":.*"ms":[0-9]*,"budgetMs":[0-9]*.*' \
		| tail -n 1 || true)
	parsed=$(node -e "$PARSE" <<<"$line" 2>/dev/null || true)
	if [ -z "$parsed" ]; then
		echo "::error::$2 reported no time" >&2
		cat "$log" >&2
		return 1
	fi
	read -r ms budget check retry rows size <<<"$parsed"
	steps=$(tail -n +2 <<<"$parsed")
	if [ "${2%%-*}" = head ]; then
		if [ "$check" = - ] || [ "$retry" = - ]; then
			echo "::error::$2 reported no foreignKeyCheck or retryEstimateMs" >&2
			cat "$log" >&2
			return 1
		fi
		if [ -z "$steps" ] || [ "$rows" = - ] || [ "$size" = - ]; then
			echo "::error::$2 reported no steps or seed" >&2
			cat "$log" >&2
			return 1
		fi
		awk -v scale="$3" '{ print scale "\t" $0 }' <<<"$steps" >>"$logs/steps"
	fi
	[ "$check" = - ] && check=store
	echo "$ms $budget $check $retry $rows $size"
}

median() {
	sort -n | awk '{ v[NR] = $1 } END { print (NR % 2) ? v[(NR + 1) / 2] : int((v[NR / 2] + v[NR / 2 + 1]) / 2) }'
}

# The median of the arguments, or - when any is -.
median_of() {
	case " $* " in
	*' - '*) echo - ;;
	*) printf '%s\n' "$@" | median ;;
	esac
}

# The distinct foreign-key checks of the arguments.
checks_of() { printf '%s\n' "$@" | sort -u | paste -sd ' ' -; }

# A Markdown table row of the arguments.
row() { printf '| %s ' "$@"; printf '|'; }

: >"$logs/steps"
rows_table=()
budget='' head_median='' head_retry_median='' base_median=''
for scale in "${scales[@]}"; do
	head_ms=() head_check=() head_retry=() base_ms=() base_check=() base_retry=() seed_rows='' seed_size=''
	for i in $(seq "$runs"); do
		out=$(measure "$head" "head-$scale-$i" "$scale")
		read -r ms run_budget check retry rows size <<<"$out"
		# The budget the scale-1 runs report, which the warning below reads.
		if [ "$scale" = 1 ]; then budget=$run_budget; fi
		head_ms+=("$ms") head_check+=("$check") head_retry+=("$retry")
		seed_rows=${seed_rows:-$rows} seed_size=${seed_size:-$size}
		echo "head run $i at scale $scale: $ms ms, foreign keys $check, retry estimate $retry ms"
		if [ -n "$base" ] && [ "$scale" = 1 ]; then
			out=$(measure "$base" "base-$scale-$i" "$scale")
			read -r ms _ check retry _ _ <<<"$out"
			base_ms+=("$ms") base_check+=("$check") base_retry+=("$retry")
			echo "base run $i at scale $scale: $ms ms, foreign keys $check, retry estimate $retry ms"
		fi
	done
	median_ms=$(median_of "${head_ms[@]}")
	retry_median=$(median_of "${head_retry[@]}")
	rows_table+=("$(row head "$scale" "$(range "$head")" "$(checks_of "${head_check[@]}")" "${head_ms[*]}" \
		"$median_ms" "$retry_median" "$seed_rows" "$seed_size")")
	if [ "$scale" = 1 ]; then
		head_median=$median_ms head_retry_median=$retry_median
	fi
	if [ ${#base_ms[@]} -gt 0 ]; then
		base_median=$(median_of "${base_ms[@]}")
		rows_table+=("$(row base "$scale" "$(range "$base")" "$(checks_of "${base_check[@]}")" "${base_ms[*]}" \
			"$base_median" "$(median_of "${base_retry[@]}")" - -)")
	fi
done

cpus=$(nproc 2>/dev/null || sysctl -n hw.ncpu)
model=''
if [ -r /proc/cpuinfo ]; then model=$(sed -n 's/^model name[[:space:]]*: //p' /proc/cpuinfo | head -n 1); fi
ratio=''
if [ -n "$base_median" ] && [ -n "$head_median" ] && [ "$base_median" -gt 0 ]; then
	ratio=$(awk -v h="$head_median" -v b="$base_median" 'BEGIN { printf "%.2f", h / b }')
fi
{
	echo "### Kopje release-range upgrade"
	echo
	echo "From \`$from\` (the first migration after \`$tag\`), budget $budget ms, $runs runs each," \
		"on $cpus CPUs${model:+ ($model)}. Input digest \`$digest\`."
	echo
	echo "| Checkout | Scale | Migrations | Foreign keys | Runs (ms) | Median (ms) | Retry estimate median (ms) |" \
		"Seed rows written | Seed database size (bytes) |"
	echo "|---|---|---|---|---|---|---|---|---|"
	printf '%s\n' "${rows_table[@]}"
	if [ -n "$ratio" ]; then
		echo
		echo "Head/base ratio of the scale-1 medians: $ratio${model:+ ($model)}."
	fi
	echo
	# The head's steps: the five largest at each scale by median, a warning for each above STEP_WARN_MS at scale 1, and
	# the growth from 0.1 to 1.
	awk -F '\t' -v scales="${scales[*]}" -v growth="$GROWTH" -v clear="$CLEAR_MS" -v resolution="$RESOLUTION_MS" \
		-v stepwarn="$STEP_WARN_MS" '
		function sorted(list, out,    n, i, j, t) {
			n = split(list, out, " ")
			for (i = 2; i <= n; i++) { t = out[i] + 0; for (j = i - 1; j >= 1 && out[j] + 0 > t; j--) out[j + 1] = out[j]; out[j + 1] = t }
			return n
		}
		function med(list,    v, n) { n = sorted(list, v); return (n % 2) ? v[(n + 1) / 2] : (v[n / 2] + v[n / 2 + 1]) / 2 }
		function lo(list,    v) { sorted(list, v); return v[1] + 0 }
		function hi(list,    v, n) { n = sorted(list, v); return v[n] + 0 }
		function ratio(a, b) { return b > 0 ? sprintf("%.1f", a / b) : "-" }
		{
			key = $2
			if (!((key) in order)) { order[key] = ++keys; names[keys] = key; shown[keys] = $4 " | " $5 " | " $6; warned[keys] = $4 " " $5 " " $6 }
			ms[$1, key] = ms[$1, key] (ms[$1, key] == "" ? "" : " ") $3
		}
		END {
			n = split(scales, sc, " ")
			for (s = 1; s <= n; s++) {
				print "#### Largest steps at scale " sc[s]
				print ""
				print "| Path | Phase | Name | Runs (ms) | Median (ms) |"
				print "|---|---|---|---|---|"
				delete taken
				for (rank = 1; rank <= 5; rank++) {
					best = 0; bestm = -1
					for (k = 1; k <= keys; k++) {
						if ((k in taken) || ms[sc[s], names[k]] == "") continue
						m = med(ms[sc[s], names[k]])
						if (m > bestm) { bestm = m; best = k }
					}
					if (best == 0) break
					taken[best] = 1
					printf "| %s | %s | %s |\n", shown[best], ms[sc[s], names[best]], bestm ""
				}
				print ""
			}
			for (k = 1; k <= keys; k++) {
				if (ms["1", names[k]] == "") continue
				m = med(ms["1", names[k]])
				if (m > stepwarn) printf "::warning::%s took %s ms (median) at scale 1, above %s ms\n", warned[k], m "", stepwarn > "/dev/stderr"
			}
			if (scales !~ /(^| )0\.1( |$)/) exit
			print "#### Growth from scale 0.1 to 1"
			print ""
			print "| Path | Phase | Name | Runs at 0.1 (ms) | Runs at 1 (ms) | Median at 1 (ms) | Median ratio | Min/max ratio | Class |"
			print "|---|---|---|---|---|---|---|---|---|"
			for (k = 1; k <= keys; k++) {
				a = ms["0.1", names[k]]; b = ms["1", names[k]]
				m1 = (b == "" ? "-" : med(b) "")
				if (a == "" || b == "") {
					class = "unpaired"; mr = "-"; xr = "-"
				} else {
					mr = ratio(med(b), med(a)); xr = ratio(lo(b), hi(a))
					if (lo(a) < resolution) class = "insufficient timing resolution"
					else if (lo(b) / hi(a) > growth && lo(b) >= clear) class = "clear exceedance"
					else if (med(b) / med(a) > growth) class = "inconclusive"
					else class = "within"
				}
				printf "| %s | %s | %s | %s | %s | %s | %s |\n", shown[k], (a == "" ? "-" : a), (b == "" ? "-" : b), m1, mr, xr, class
				if (class == "clear exceedance" || class == "inconclusive") {
					printf "::warning::%s grew %s times (median) from scale 0.1 to 1: %s\n", warned[k], mr, class > "/dev/stderr"
				}
			}
		}' "$logs/steps"
} | tee -a "$summary"

if [ -n "$ratio" ] && awk -v h="$head_median" -v b="$base_median" -v w="$HEAD_BASE_WARN" \
	'BEGIN { exit !(h / b > w) }'; then
	echo "::warning::the head's scale-1 median is $ratio times the base's${model:+ on $model}"
fi
if [ -n "$head_retry_median" ] && [ "$head_retry_median" -gt "$budget" ]; then
	echo "::warning::the head's retry estimate ${head_retry_median} ms is past the ${budget} ms budget"
fi
if [ -n "$head_median" ] && [ "$head_median" -gt "$budget" ]; then
	echo "::warning::the release-range upgrade's median ${head_median} ms is past the ${budget} ms budget"
fi
