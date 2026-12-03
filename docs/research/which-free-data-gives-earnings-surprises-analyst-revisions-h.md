# Free data for earnings surprises and analyst revisions (history and live)

**Question (T-131).** Which free data gives earnings surprises and analyst revisions, both as
history (for testing a signal) and live (for using it)?

**How it was found.** Research task T-131 (2026-11) sent real requests to Yahoo (through the
app's installed yahoo-finance2 4.0.2), Alpha Vantage (with the public `demo` key), SEC EDGAR
and Nasdaq. No keys from the machine were sent anywhere. Finnhub, Financial Modeling Prep,
Alpaca news and FINRA were checked from their web pages only, not tested. The probe scripts
were throwaway and have been deleted. The text below is the T-131 answer, kept as it was.

Words used: an *earnings surprise* is how far a company's reported earnings per share (EPS)
came in above or below the analysts' average forecast (the *consensus*). *Point-in-time*
means each row carries the date it became known, so a backtest does not use information
before it existed (no *look-ahead*).

---

## Short answer
Yes, there is free data with 10+ years of earnings surprise history that is dated by report day. The best single source is **Alpha Vantage `EARNINGS`**. It is free but needs a free key the owner signs up for. One call returns about 30 years of quarters, each with report date, before/after-market timing, reported EPS, consensus estimate and surprise %. For analyst rating changes, **Yahoo `upgradeDowngradeHistory`**, which the app's yahoo-finance2 already reaches, goes back to 2012 with a timestamp on each change, and needs no key. The first signal to build is **post-earnings drift from surprise %**, using Alpha Vantage data.

## What I checked, with real requests (no keys from this machine were sent anywhere)

**Yahoo through the installed yahoo-finance2 4.0.2** (`quoteSummary`, `validateResult:false`, as in `src/collect/yahoo.ts:105`):
- `earningsHistory` and `earnings.earningsChart` return only the **last 4 quarters**. For AAPL that was 2025-12 to 2026-09. Each quarter has actual, estimate, surprise and `reportedDate`.
- `upgradeDowngradeHistory` gave **971 rows for AAPL, from 2012-09-12 to 2026-11-11**. Each row has a timestamp, firm, from/to grade, up/down/init, and current/prior price target. This is point-in-time, because every row is dated when it happened.
- `earningsTrend` holds only today's view: the estimate now and 7/30/60/90 days ago, plus up/down revision counts for the last 7 and 30 days. It is live only. To build history we would have to save a daily snapshot ourselves. `recommendationTrend` is the last 4 months only.
- `insiderTransactions` gave 90 rows, back to 2024-12. Short interest (`defaultKeyStatistics.sharesShort`) is only the latest value.
- Yahoo's earnings-calendar endpoint (`query1.finance.yahoo.com/v1/finance/visualization`, reached through the library's internal `_fetch`):
  - It returned about 39 reports since 2016 for each of AAPL, BRK-B, XOM and NKE, back to 1999/2000, with estimate, actual and surprise %.
  - **But it holds nothing after about mid-2025.** A query for dates on or after 2025-06-01 returned 0 rows. Together with the 4-quarter module, that leaves roughly a 2-quarter hole (for AAPL, the 2025-07-31 and 2025-10-30 reports).
  - It is also an unofficial endpoint, not a supported one.

**Alpha Vantage** (public `demo` key, which only works for IBM):
- `EARNINGS` returned **123 quarters for IBM, from 1996-03 to 2026-09**. Each row has `reportedDate`, `reportTime` (pre-/post-market), `reportedEPS`, `estimatedEPS` and `surprisePercentage`.
- The free key allows 25 requests/day ([support page](https://www.alphavantage.co/support), [docs](https://www.alphavantage.co/documentation)). One call per stock gets the whole history, so our ~41 stocks take 2 days to backfill, and after that only one call per stock after each report.
- `NEWS_SENTIMENT` refuses the demo key, so I could not check how far its history goes.

**SEC EDGAR** (free, no key, only a User-Agent):
- XBRL `companyconcept` for AAPL `EarningsPerShareDiluted` has 341 facts, filed 2009-07-22 to 2026-11-03, each with a `filed` date. That makes it point-in-time, but it has **no consensus estimate**, so it cannot give a surprise on its own.
- The Form 3/4/5 insider data sets run from **2006 Q1 to 2026 Q3**, updated quarterly and kept as filed ([SEC](https://www.sec.gov/data-research/sec-markets-data/insider-transactions-data-sets)).
- The app already uses EDGAR in `src/collect/research.ts:91-148`.

**Nasdaq** (`api.nasdaq.com/api/company/AAPL/earnings-surprise`, no key): last 4 quarters only, using Zacks consensus. Its numbers differ from Yahoo's: AAPL Sep 2026 EPS is 2.05 vs Yahoo's 2.10. So don't mix sources inside one signal.

**From the web only, not tested:**
- **Finnhub free:** 60 calls/min, earnings surprises for the last 4 quarters only (10 years starts at $75/mo), upgrades/downgrades are paid, licence is personal use only ([pricing](https://finnhub.io/pricing), [docs](https://finnhub.io/docs/api/company-earnings), [edgrapi](https://edgrapi.com/blog/finnhub-api)).
- **Financial Modeling Prep free:** 250 calls/day, "limited coverage" and selected tickers on most datasets. I could not confirm that surprises are free ([pricing](https://site.financialmodelingprep.com/pricing-plans), [edgrapi](https://edgrapi.com/blog/financial-modeling-prep-api-pricing)).
- **Alpaca news:** Benzinga articles since 2015, tagged by ticker, 200 calls/min on the free data plan ([Alpaca docs](https://docs.alpaca.markets/in-giftcity/docs/historical-news-data), [launch blog](https://alpaca.markets/blog/introducing-news-api-for-real-time-fiancial-news)). The app already calls it (`research.ts:161`). I did not use the app's keys, so I have not confirmed the depth myself. It gives raw articles only; we would have to count or score them ourselves.
- **FINRA short interest:** free, twice a month, but only 5 rolling years through the API ([FINRA](https://www.finra.org/finra-data/browse-catalog/equity-short-interest), [developer docs](https://developer.finra.org/docs)).

## Table

| Source | Earnings surprise | Analyst revisions / ratings | News / short interest / insiders | Point-in-time? | Cost / key |
|---|---|---|---|---|---|
| Alpha Vantage | ~1996 to now, with report date and timing (tested on IBM) | `EARNINGS_ESTIMATES` exists, depth unchecked | news sentiment: depth unchecked | yes for report dates | free key, 25/day |
| Yahoo quoteSummary | last 4 quarters | upgrades/downgrades 2012 to now; estimate revisions live only | insiders ~2 years, short interest latest only | yes (dated rows) | free, no key, unofficial |
| Yahoo calendar endpoint | 1999 to mid-2025, nothing newer | – | – | yes | free, unofficial, stale |
| SEC EDGAR | actual EPS from 2009, no estimate | – | Form 4: 2006 to now | yes (`filed` date) | free, no key |
| Nasdaq | last 4 quarters (Zacks) | – | – | yes | free, unofficial |
| Finnhub free | last 4 quarters | paid only | – | – | free key, personal use only |
| FMP free | unclear | unclear | limited | – | free key, 250/day |
| Alpaca news | – | – | articles since 2015 (docs) | yes (`created_at`) | existing keys |
| FINRA | – | – | short interest, 5 years | yes (settlement date) | free |

## Caveats
- **Estimate snapshot time.** I assume Alpha Vantage's and Yahoo's `estimatedEPS` is the consensus just before the report, but no source states this. That is a guess.
- **Split adjustment.** Yahoo's old EPS values look split-adjusted (AAPL 1999 shows 0/0), so for old rows use the given surprise % rather than recomputing it.
- **BRK.B ticker.** It must be sent as `BRK-B` to Yahoo, and probably to Alpha Vantage too (Alpha Vantage not checked).
- **Coverage not tested.** I did not check Alpha Vantage for all ~41 stocks.

## Recommendation and the follow-up change task
1. **First signal: post-earnings drift.** Score is the sign and size of surprise %, held about 20–60 trading days after the report.
   - Source: Alpha Vantage `EARNINGS` for both history and live, so the numbers stay on one basis. Yahoo `earningsHistory` can serve as a no-key cross-check for the latest quarter.
   - The owner needs to claim a free Alpha Vantage key and add it to `.env`.
2. **Second signal: analyst up/downgrades** from Yahoo `upgradeDowngradeHistory`, counted over the last 30 days. Free, no key, 2012 onward.
3. **What the follow-up change task needs:**
   - A fetcher with a per-stock file cache, like `src/learning/history.ts` (keep to the 25/day limit and resume across days).
   - A strict "known from" rule: a post-market report is usable from the next session, a pre-market report from that day.
   - **A change to the signal input.** Today `SignalContext` in `src/signals/signal.ts:53` takes only `bars` and `policy`, so signals cannot see events. It needs an optional per-stock event list, cut at the scored day so there is no look-ahead.
   - A golden fixture in the testkit.
   - The learning layer's 10-year test fed from the same cache.
   - Since Yahoo estimate revisions are live only, also start saving a daily `earningsTrend` snapshot now, so that history builds up for later.
