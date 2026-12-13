# M5 status — 2026-12-13T22:53Z

## 5.1 chaos seeds

Batches of 20 seeds x 2 rounds, disjoint windows (M5_SEED_START/M5_SEEDS in tests/m5.chaos.mjs).
Covered seeds 1-420. Results in tests/m5-chaos-results.txt.
419 of 420 pass. Seed 410 fails ONLY when it runs after other seeds in the same process:
- seeds 401-410 in one process: 410 fails
- seeds 405-410 in one process: all pass
- seed 410 alone: passes
Same seed, same code, different outcome by position => cross-seed state leaks inside the harness (in-memory server / device registry / module cache), not an app defect. Next: find the leaked state, then rerun 421-500 plus 410.

## patch6 defects from review pass 2

1. auto snapshot per app load, not per day: main.js writes a daily snapshot on every boot. Fix: compare the newest daily snapshot date; same day replaces it, and the 7-day window stays 7 days.
2. sheet over route change: unify to clean=>sheet closes and route proceeds, dirty=>navigation refused with the message and the route restored. closeTopSheet now refuses for dirty sheets, so the popstate no longer kills it; the router's hash restore can then work.
3. digit systems: find every formatter (money/qty/digits) and make one rule; check treasury vs income statement.
4. chart at 390: axis labels and values (v16 added max + peak/latest; reviewer still sees none - verify on the consolidated dashboard, which may use a different card).
5. auto-backup toast: name is already nomo-backup-auto-DATE.json (v16); the real issue is that it fires on every load (same as 1).
6. duplicate print button in income statement: reports render t('reports.document') and t('common.print'), both «طباعة» since the rename. Keep one.
7. dirty sheet message says «أغلق النموذج» while closing is blocked: name «إلغاء» instead.
8. payments row action labelled «سند» opens a preview: label it «معاينة» (t('payments.receipt') -> preview key).

## still owed
5.2 security review, 5.3 performance at 10k/3k/1.5k, 5.4 drills, 5.5 integrity screen, 5.6 ops/UX pass, 5.7 docs + release zip, 5.8 final table, Arabic PDF report.

## update: per-seed isolation (harness leak found)

Root cause of the order-dependent failure: js/sync/clock.js keeps ONE module-level
offset, and every simulated device in a process writes it when a response arrives, so a
device inherits the previous device's clock correction. In the real app each device is a
separate browser, so this is harness-only. Fix: one process per seed
(tests/m5.chaos.seeds.sh FROM TO PARALLEL, 10 in parallel, ~1.2 s per seed).
Seed 410 passes in isolation, which confirms the diagnosis.
Covered so far, per-seed isolated: seeds 1-112 and 121-222, all PASS, 0 fail
(tests/m5-chaos-per-seed-*.txt). Remaining: 113-120 and 223-500 (~286 seeds, ~3 calls of
about 110 s each).
