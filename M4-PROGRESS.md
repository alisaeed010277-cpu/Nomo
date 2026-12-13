# M4 progress (working notes, not shipped)

Done and verified in a real browser (Chrome, 390 + 1440):
- `js/docs/amount-words.js` amount in words (unit-tested by hand)
- `js/docs/files.js` ASCII file names
- `js/docs/pdf.js` PDF 1.4 writer with JPEG pages (pdfinfo/pdftoppm verified)
- `js/docs/renderer.js` layout engine; `rect`/`line` now accept an explicit `y`
  (the bug that painted every info box at the same y and hid the number/date)
- `js/docs/documents.js` invoice plan (sale/purchase/returns), receipt plan,
  statement plan (pagination verified: 60 movements = 3 pages)
- `js/docs/canvas.js`, `preview.js` (preview + PDF/share/print/WhatsApp/Excel actions),
  `logo.js` (downscale to <150 KB)
- `js/docs/xlsx.js` new: ZIP STORE + CRC32, RTL sheet, frozen header, autoFilter,
  typed cells (text/number/date), Arial 12, money + date formats, totals row.
  Verified: unzip + openpyxl reads it; downloaded from the app in the browser.
- Settings «بيانات الشركة» card with the fields, logo upload and live header preview.
- Customer/supplier «كشف حساب» opens the statement document; «تنزيل Excel» in the preview.
- `buildSummaryPlan` «ملخص اليوم» per division: one row per division, totals box, signatures.
  «الصافي» is computed by the plan as sales − purchases − expenses and the formula is
  printed on the page; a net passed by the caller is ignored.
- `buildLinesPlan`: any 3.8 report as a document (label/amount rows, or columns).
- «ملخص اليوم» button on the dashboard header -> the report as a document
  (1 page, 7 lines, treasury 770,000.00 in demo data, verified at 390 and 1440).
- Invoice balance lines: `documentBalance(ctx, document, party)` recomputes the party
  ledger without the document and its payments, so previous + (total − paidNow) = current.
  Proven on all 513 demo documents in a real browser: 0 mismatches.
- Tests: `tests/m4.docs.py` (invoice + preview), `tests/m4.statement.py` (statement + xlsx).

Done since the last note:
- Users admin: GET/POST/PATCH /admin/users, 5-user limit, last-active-user guard, PIN reset
  with mustChangePin (also returned by /auth/login), audit rows, and the screen (add,
  disable/enable, reset PIN, devices per user, revoke). 6 Worker tests + browser pass.
- The Worker now creates the tables it needs itself (`ensureSchema`, CREATE TABLE IF NOT
  EXISTS, cached per D1 binding) before the first write that needs them. Proven on a
  database built from the M2 schema only, both in node:sqlite tests and in the browser.
  schema.sql stays in sync for fresh installs but nothing depends on running it by hand.
- confirmSheet ignored `onConfirm`, so exit-demo, unlink-device and revoke-device did
  nothing after confirming. Fixed in one place.
- Login timing side channel: an unknown username cost 10x the hashing of a known one.
  Both paths now use the same configured cost.
- Creator name printed on documents («أنشأها: …») and in the audit report, from a local
  id→name map the users screen keeps in settings.private.userNames.
- Every 3.8 report has a «مستند» button that builds the same lines as a document.

Since the last note:
- Statement: overdue box («المتأخرات» + أقدم تأخير) and a pending-cheques table, verified on a
  real party with 123,914.38 overdue / 32 days.
- Excel: title block (company, title, period, generated), zebra rows, 13pt bold header,
  frozen pane under the title block, auto-filter on the header, landscape fit-to-width,
  docProps/core.xml. Statement and every report export it.
- Page footer now «صفحة X من Y» (was «X / Y»), as the brief asks.
- tests/m4.docs.test.mjs (9 tests): pagination (1 and 80 lines, header repeats, page
  numbers), long Arabic notes stay on the page, amount words, ASCII names, statement
  numbers identical in the page and the workbook, zip determinism/CRC, «ملخص اليوم» net.
  Found and fixed: the dual was missing from amount words (250 → «جنيهان وخمسون قرشاً»),
  statementFileName called with the wrong arguments, and asciiSlug collapsing every Arabic
  name to «doc» (two parties shared one file name).
- tests/m4.snapshots.test.mjs + tests/snapshots/ (6 documents, tolerance 2 units on every
  text line): invoice 1 line, invoice 60 lines (3 pages), receipt, statement, summary, report.

Still to do:
1. Cheques received/issued today and the top-alerts line on «ملخص اليوم» (4.3e).
2. Extra Excel exports the brief lists: customer/supplier lists with balances, items with
   stock and value, cheques list, invoice lists (4.5).
3. Logo downscale/re-encode test in the browser (needs a canvas), and the A4 print view
   checked in a real print dialog.
4. Final zip + sha256 and the Arabic PDF report (requirement→evidence→result table and the
   "what I could not verify" list). README and CHANGELOG are done.
5. Re-run the four-width sweep after the last code changes (it passed once at 168 screens).

Deploy order to state in the report: worker.js first (Cloudflare), then the app files.
