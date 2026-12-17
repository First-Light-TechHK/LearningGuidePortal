# Production reporting regression

On every push and pull request, `Reporting production HTTP` builds Next on Node 22
and runs the student, course and order endpoints over loopback. Use a clean checkout,
PostgreSQL 16 binaries and an environment without database settings.

```sh
npm ci
sha=$(git rev-parse HEAD)
BUILD_COMMIT="$sha" npm run build
node tests/production-reporting/run.cjs "$PG16_BIN" "$sha"
```

The runner validates the build SHA, Next build ID and source digest. It starts a new
private PostgreSQL cluster with a random role, password and port, runs the product
schema initializer and seeds synthetic accounts, course identifiers and events. It
never accepts a database URL. Each destructive step checks the same cluster,
directory, database, role and address inside its transaction. A Hong Kong date
change invalidates the run. Rerun after midnight if needed.

The shared contract checks consent, duplicate and bot events against stored rows,
anonymous access, daily series and totals for 1, 7 and 30 completed days, separate
today registrations, stable IDs, zero, unavailable data and total failure. It
also checks 1, 7 and 30 days including today, an 11-date collection window,
the registration chart's final point and source-specific failure codes. Admin's
paired production runner also checks the same responses through Nest and Chromium.
That runner needs both trusted checkouts. This standalone job needs no Admin access.
Only synthetic summary fields are printed. No deployment, media or external
provider credentials are used.

The order-provenance stage submits no transactions. It loads synthetic local order
rows and checks that provider-looking fields and copied status flags alone do not
increase the verified subtotal. The paired Admin browser checks that missing
proof cannot appear as zero income. PostgreSQL IO also
runs the historical verification CLI with local Stripe stand-ins and migrations 009 and 034. A signed Checkout test covers transaction rollback, replay and recovery.
