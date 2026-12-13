#!/bin/sh
# One process per seed: the sync clock is a module-level offset, so devices (and seeds)
# in one process share it. A process per seed is the isolation the real app gets for free.
# usage: sh tests/m5.chaos.seeds.sh FROM TO [PARALLEL]
FROM=$1; TO=$2; PAR=${3:-8}
OUT=tests/m5-chaos-per-seed-$FROM-$TO.txt; : > $OUT
run() {
  s=$1
  out=$(M5_SEED_START=$s M5_SEEDS=1 M5_ROUNDS=2 node --test tests/m5.chaos.mjs 2>&1)
  if printf '%s' "$out" | grep -q '^# fail 0'; then echo "seed $s PASS" >> $OUT; else echo "seed $s FAIL $(printf '%s' "$out" | grep -m1 'failing seeds' || echo unknown)" >> $OUT; fi
}
i=$FROM
while [ "$i" -le "$TO" ]; do
  n=0
  while [ "$n" -lt "$PAR" ] && [ "$i" -le "$TO" ]; do
    run "$i" &
    i=$((i+1)); n=$((n+1))
  done
  wait
done
grep -c PASS $OUT | sed 's/^/pass=/'
grep FAIL $OUT | head -5
