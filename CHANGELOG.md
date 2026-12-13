# Changelog

## M1 — 2026-12-12
- Complete local owner-only app: three separate divisions (chicks/feed/meds),
  consolidated dashboard, shared-expense allocation with policy screen and
  warning banner until configured.
- Parties (customers/suppliers mirrored), items with division attributes,
  sales/purchases/returns/compensation/purchase-credit documents with
  device-scoped numbering, payments with optional invoice allocation,
  treasury accounts and transfers, direct/shared/recurring expenses.
- Weighted-average cost by deterministic replay, negative stock with warning
  and provisional cost, meds lot/expiry required on purchases with FEFO hint,
  feed price-change hint.
- Reports accordion (14 reports) with CSV (UTF-8 BOM) and print.
- Data protection: persistent-storage request, empty-write guard, rolling
  snapshots (7 daily + 5 pre-risky) in ptBackup, backup centre with checksum
  export/import and share, silent auto-recovery on completely empty DB,
  monthly period closing, audit log.
- Demo mode in separate ptDemo database with permanent banner.
- Design system: tokens, light/dark/auto, RTL logical properties, responsive
  phone/tablet/desktop, bottom nav + sheets, desktop sidebar, Back closes sheet.
- Service worker (pt-cache-v1) with offline shell and update toast; manifest
  with relative id/scope; Cairo font and generated icons.
- Sync/permission hooks in place (can(action, division), outbox appends,
  sync-ready base fields); backend and employees arrive in M2/M3.
