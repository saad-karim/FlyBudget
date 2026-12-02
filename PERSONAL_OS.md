# Personal OS monthly review extension

This branch adds a server-mode-only aggregate read for a manual, synthetic
Personal OS integration. It adds no financial institution writes or new financial
ledger. Do not deploy this prototype with real data before reviewing scope,
source availability, retention and operational controls.

## Development home

[saad-karim/FlyBudget](https://github.com/saad-karim/FlyBudget) is the primary
repository for our Personal OS version. Develop on its `main` branch; `origin`
points to this fork and `upstream` points to `dtymoszenko/FlyBudget` for reviewed
upstream updates. Preserve upstream attribution and license notices. The app's
source and issue links point to our fork.

## Configuration

- `FLYBUDGET_REVIEW_TOKEN`: a separate random base64url secret, 32–256 characters.
  Never use an owner password, desktop cookie/token or bank credential.
- `FLYBUDGET_REVIEW_ACCOUNT_IDS`: comma-separated approved account IDs, maximum
  100, with no duplicates. Missing/invalid configuration disables the namespace.
- Server mode is required. The ordinary host/origin guards and security headers
  still apply. Other app routes keep their existing authentication requirements.

`GET /api/personal-os/monthly-review?month=YYYY-MM` requires
`Authorization: Bearer <review token>`. Only the exact GET route is available.
The response is non-cacheable and contains contract version 1, the month, USD
currency, generation timestamp, configured account count, integer-minor-unit
income/expenses/net, uncategorized count, net spending by category and quality
flags. No account labels, transactions, balances or provider secrets are exposed.

Accounts must exist, be open and use USD with an explicitly USD budget currency.
The caller cannot expand account scope. Reads share the app's existing report
calculations and use a consistent SQLite transaction. Category labels are user
content; consumers must validate them before terminal or markup rendering.

The review always discloses unverified coverage and unknown source freshness;
generation time is not bank freshness. Unlinked transfers may affect totals.
Refunds follow the app's existing netting semantics, so positive category
spending may sum differently from net expenses. No reserve, safe surplus or FI
recommendation is produced. Startup sync and auto-create behavior of FlyBudget
is unchanged: use only a fresh synthetic database without connected banks,
rate-download opt-in or auto-create schedules for testing.

## Verification

```sh
npm ci --prefix server --ignore-scripts
npm test --prefix server
(cd server && npx tsc --noEmit)
```

The new `personalOs.test.ts` uses migrated in-memory SQLite and the actual
account/category/import/transfer routes with a synthetic owner session. It loads
the existing client CSV parser directly from this checkout. The ordinary server
suite skips the optional cross-repository consumer test. To include it:

```sh
PERSONAL_OS_REVIEW_CLI=/absolute/path/to/personal-os/scripts/financial-review.ts \
DENO_BIN=/absolute/path/to/deno \
npm test --prefix server -- src/routes/personalOs.test.ts
```

That test runs the real Deno CLI against a loopback synthetic HTTP fixture and
checks exact totals, withheld surplus/FI output, credential redaction and
unchanged financial-row counts. It creates no external provider connection.

The extension is server-only and intentionally absent from the browser demo.
Original app report behavior is retained via `services/reportTotals.ts`, shared
with the review. No database migration is required.

FlyBudget remains AGPL-3.0-only. Retain its notices. Before serving a modified
version to remote users, ensure the fork provides the corresponding source for
the running revision. No production release or deployment is authorized by the
monthly review prototype.
