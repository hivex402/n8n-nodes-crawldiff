# Examples

Import in n8n: Workflows -> Import from File.

1. `01-free-quote.json` — free, no key, proves price/tier/delivery commitment for your exact snapshots.
2. `02-compare-efuel.json` — paid from prepaid EFUEL; fund once via https://scriptmasterlabs.com/pay-any-way , add the EFUEL credential, run.

Production pattern: Schedule -> your crawler (Firecrawl/HTTP) -> load yesterday's complete set from your storage -> CrawlDiff Compare -> re-embed/alert only on `summary.changedUrls` / `delivery` -> store today as tomorrow's previous.
