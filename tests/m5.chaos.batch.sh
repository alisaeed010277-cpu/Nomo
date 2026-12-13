#!/bin/sh
# One batch of the 500-seed chaos run, appended to the results log.
# usage: sh tests/m5.chaos.batch.sh START COUNT ROUNDS
START=$1; COUNT=$2; ROUNDS=${3:-2}
OUT=$(M5_SEED_START=$START M5_SEEDS=$COUNT M5_ROUNDS=$ROUNDS node --test tests/m5.chaos.mjs 2>&1)
PASS=$(printf '%s' "$OUT" | grep -c '^# pass')
FAIL=$(printf '%s' "$OUT" | grep -c '^# fail')
PASSES=$(printf '%s' "$OUT" | sed -n 's/^# pass \([0-9]*\)/\1/p')
FAILS=$(printf '%s' "$OUT" | sed -n 's/^# fail \([0-9]*\)/\1/p')
echo "start=$START count=$COUNT rounds=$ROUNDS pass=$PASSES fail=$FAILS" >> tests/m5-chaos-results.txt
printf '%s\n' "$OUT" | grep -E "^not ok|seed [0-9]+ " | head -5 >> tests/m5-chaos-results.txt
echo "start=$START count=$COUNT rounds=$ROUNDS pass=$PASSES fail=$FAILS"
