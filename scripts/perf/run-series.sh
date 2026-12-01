#!/usr/bin/env bash
# Repeated read-API baseline: REPS x (1, 5, 10 VU) via the unchanged run-baseline.mjs workload.
# Before EVERY run: full readiness check (scripts/perf/readiness.mjs --expect-bench-api; strict CPU
# rule, retried, never relaxed). A failed readiness check or stop condition ends the series (no
# forced runs). Each run gets an ID, its own log, readiness record and results file.
#
#   BENCH_SECRETS=... scripts/perf/run-series.sh <label> [REPS=3]
set -u
LABEL="$1"; REPS="${2:-3}"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
DIR="$ROOT/docs/perf/results/series-$LABEL-$STAMP"
[ -e "$DIR" ] && { echo "exists: $DIR"; exit 2; }
mkdir -p "$DIR"
LIST="$DIR/runs.txt"
echo "series $LABEL · reps $REPS · dir ${DIR#$ROOT/}"

for rep in $(seq 1 "$REPS"); do
  for vu in 1 5 10; do
    RUN_ID="r${rep}-${vu}vu"
    echo "=== $RUN_ID readiness $(date -u +%H:%M:%S)Z"
    node "$ROOT/scripts/perf/readiness.mjs" --expect-bench-api --cpu-attempts 6 --json "$DIR/readiness-$RUN_ID.json" > "$DIR/readiness-$RUN_ID.md" 2>&1
    rc=$?
    grep -E "^\| (CPU|Available RAM|Docker|Required ports)|READINESS" "$DIR/readiness-$RUN_ID.md"
    if [ $rc -ne 0 ]; then echo "$RUN_ID NOT STARTED: readiness failed"; echo "$RUN_ID|not-started|readiness-failed|" >> "$LIST"; exit 3; fi
    echo "=== $RUN_ID start $(date -u +%H:%M:%S)Z"
    node "$ROOT/scripts/perf/run-baseline.mjs" "$vu" > "$DIR/run-$RUN_ID.log" 2>&1; code=$?
    grep -E "req=|SKIPPED|STOP|stop condition|results:" "$DIR/run-$RUN_ID.log"
    file=$(sed -n 's/^results: //p' "$DIR/run-$RUN_ID.log")
    if [ $code -ne 0 ]; then echo "$RUN_ID|failed|exit-$code|$file" >> "$LIST"; echo "$RUN_ID run-baseline exit $code; series stopped"; exit 4; fi
    if grep -q "stop condition" "$DIR/run-$RUN_ID.log"; then echo "$RUN_ID|stopped|stop-condition|$file" >> "$LIST"; echo "$RUN_ID stop condition; series stopped"; exit 5; fi
    echo "$RUN_ID|completed|ok|$file" >> "$LIST"
  done
done
echo "SERIES COMPLETE · ${LIST#$ROOT/}"
