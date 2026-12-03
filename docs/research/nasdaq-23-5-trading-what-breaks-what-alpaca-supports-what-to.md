# Nasdaq 23/5 trading: what breaks, what Alpaca supports, what to change

**Question (T-139).** From Sunday 6 Dec 2026, Nasdaq and other exchanges trade US stocks
almost all night (23 hours a day, 5 days a week, "23/5"). What breaks in the app, what does
Alpaca support, and what should we change?

**How it was found.** Research task T-139 (2026-12) read the exchange and Alpaca notices and
docs, press reports (Massive, Yahoo Finance, Jones Day) and the app's code. nasdaq.com timed
out and could not be read. The live engine was only read through `GET /api/llm-usage` and
`GET /api/status`. The live Alpaca clock and calendar answers were not checked (no access to
the Alpaca keys). Nothing was changed; the one throwaway probe script was deleted. The text
below is the T-139 answer, kept as it was. File and line references are as of 2026-12-04.

---

## Short answer
The change is real, and it starts this Sunday, 6 Dec 2026, at 21:00 ET. The app will not crash or send night orders if we do nothing. It already treats 20:00–04:00 ET as "closed", and it refuses orders then. What goes wrong is quieter:
- Held positions are not watched at night, while a real, liquid market now trades them.
- The app reports "Market closed" and frozen 20:00 prices while the market is actually moving.
- One unchecked risk: if Alpaca changes its calendar format, pre-market and after-hours trading could switch off without warning.

My recommendation: keep the night as "no trading" for now. Do two small fixes before Monday (a guard on the calendar format and honest labels), and leave night trading as a later decision.

---

## 1. Verified facts

**The exchanges**
- **Start:** Sunday 6 Dec 2026, 21:00 ET. Five exchanges join: Nasdaq, NYSE Arca, Cboe EDGX, MEMX and 24X. **IEX is not on the list.** The SEC approved Nasdaq's plan on 10 Apr 2026 and the changes to the consolidated tape on 26 Jun 2026 ([Massive blog](https://massive.com/blog/us-equities-move-to-23-5-trading), [Alpaca docs](https://docs.alpaca.markets/us/docs/nms-exchanges-235-overnight-dec-6-2026)). Yahoo reported no delay as of 29 Nov ([Yahoo Finance](https://finance.yahoo.com/markets/stocks/articles/nasdaq-nyse-arca-set-launch-180219276.html)).
- **Hours (ET), Sunday 21:00 to Friday 20:00:**
  - night session 21:00–04:00 (Nasdaq itself stops at 03:55, per press reports)
  - pre-market 04:00–09:30
  - regular 09:30–16:00
  - after-hours 16:00–20:00
  - a one-hour exchange pause 20:00–21:00
  - no weekend trading
- **Which stocks:** all NMS stocks (normal exchange-listed shares). OTC stocks are excluded. Alpaca flags each stock with `overnight_tradable` ([Alpaca 24/5 docs](https://docs.alpaca.markets/us/docs/245-trading-for-trading-api)).
- **Trade date:** night trades count toward the **next** trading day. The trading day now runs 20:00 to 20:00 ET, so a 22:00 Monday trade is dated Tuesday and settles Wednesday (Alpaca docs; Massive).
- **Consolidated tape (SIP):** yes, it carries the 21:00–04:00 exchange trades and quotes, plus night price bands and halts. Nasdaq's own data feeds do not, at launch.
- **Order rules at night:** market orders are rejected on Nasdaq, Arca and EDGX, so only limit orders work. One secondary source mentions a 20% price band, which I could not confirm.
- **Daily bars (Massive's own data service, not Alpaca):** open/high/low/close stay regular-session only. Volume now counts all 23 hours, and the bar timestamp moves to the trade date. This is one vendor's choice; Alpaca has not published its own.
- I could not load nasdaq.com itself (both pages timed out). The Nasdaq details above come from Massive, Alpaca, Yahoo and Jones Day ([Jones Day](https://www.jonesday.com/en/insights/2026/09/nyse-and-nasdaq-move-to-23hour-trading-day-overnight-session-is-an-evolution-but-not-yet-a-revolution)).

**Alpaca** ([24/5 docs](https://docs.alpaca.markets/us/docs/245-trading-for-trading-api), [23/5 notice](https://docs.alpaca.markets/us/docs/nms-exchanges-235-overnight-dec-6-2026), [blog, 3 Dec](https://alpaca.markets/blog/alpaca-enables-23-5-trading), [order docs](https://docs.alpaca.markets/docs/orders-at-alpaca))
- **Alpaca already runs a night session, 20:00–04:00 ET, and has since 2025.** It was on a private trading venue (Blue Ocean) only. Paper trading has it too ([r/alpacamarkets](https://www.reddit.com/r/alpacamarkets/comments/1qpr01e/245_trading_now_live_with_alpacas_paper_trading)). From 6 Dec it simply adds the exchanges to its routing. Alpaca says there are "no new fields, TIF values, or breaking parameter changes".
- **Night orders:** limit only, `extended_hours: true`, time in force `day` or `gtc`. A `day` order placed at night stays live through the next day until 20:00 ET. Nothing changes in how our app calls the API.
- **Stops:** stop and stop-limit orders cannot be marked for extended hours. Trailing stops "will not trigger outside of the regular market hours". Bracket and OCO orders do not support extended hours. So **our resting broker stops and OCO pairs only act 09:30–16:00**, as today. The docs do not say this word for word for plain stops at night; it follows from the order-type table.
- **Clock and calendar:**
  - `/v2/calendar` documents only `open`, `close`, `session_open: "0400"`, `session_close: "2000"`, with nothing about nights ([reference](https://docs.alpaca.markets/us/reference/legacycalendar-1.md)).
  - A newer `/v3/calendar/{market}` has `pre_start`, `post_end`, `overnight_start` (the previous evening) and `overnight_end` ([reference](https://docs.alpaca.markets/us/reference/calendar-2.md)).
  - I found nothing saying `/v2/clock` or `/v2/calendar` change on 6 Dec.
  - **I could not check the live answer.** The probe needed the server's Alpaca keys, and reading them was refused, so I stopped there.
- **Night market data:**
  - Free plan: `feed=overnight` gives night quotes (real-time but "indicative", meaning estimates) and trades **15 minutes delayed**. These come from Blue Ocean, not the new exchange data.
  - Paid "Algo Trader Plus" plan: `feed=boats`, real-time.
  - Night exchange data and Blue Ocean data stay separate feeds at launch. Combined 24/5 bars come "in the coming months".
  - **Our `feed: 'iex'` should show nothing at night, since IEX is not joining. That is my inference, not tested.**

**AI usage, from the live engine (`GET /api/llm-usage?days=14`, read-only):**
- A normal weekday is about 450–520 AI calls and 19–24M input tokens. It was 666 calls and 30.5M on 24 Nov. Almost all of it is the trader, on `chatgpt/gpt-6-luna`.
- Weekends are 9–34 calls.
- Running the trader 23 h instead of 16 h would add roughly 20–45% (about +4–10M input tokens per weekday). This is my estimate: the "nothing changed" quiet rule would cut quiet nights.

---

## 2. What happens if we do nothing (most important first)

1. **Held positions are unprotected at night, on a now-busy market.**
   - Broker stops only fire in regular hours (Alpaca docs above).
   - The app's own stop watch has no night prices: IEX is silent, so the last price stays the ~20:00 one.
   - `effectiveAsOf` at `src/collect/priceSource.ts:48-54` restamps that price as fresh whenever the clock says closed, so the frozen price does not even look old.
   - The stop and drawdown checks read that price, and the drawdown check is limited to regular hours anyway (`src/features/detectors/drawdown.ts:35`).
   - Result: news after the close now gets priced from 21:00 on real exchanges. The app only finds out at 04:00 (thin IEX pre-market) or at 09:30 when the stop fires. The gap risk is the same kind as today, but larger.

2. **Pre-market and after-hours could switch off silently (unconfirmed).**
   - `venueSession()` reads `session_open/session_close` as "the extended session" (`src/collect/marketCalendar.ts:66,132`).
   - If Alpaca ever changes `session_open` to "2000" or "2100" to mark the start of the trade day, the check at line 132 can never be true.
   - Every 04:00–09:30 and 16:00–20:00 minute would then read "closed". `tradableSession` (`src/strategy/orderManager.ts:67-77`) would refuse every extended-hours order, and `marketCountdown` (`src/core/time.ts:198`) would show wrong times.
   - No money is lost, but trading hours drop without warning. Alpaca says nothing changes, so this is a risk to guard against, not a known break.

3. **Misreporting: "closed" while the market trades.** Places that say so:
   - the clock: `src/core/time.ts:86-96` (closed before 04:00 and after 20:00)
   - `nextOpenLabel` / `marketCountdown`, which say trading opens at 04:00: `src/core/time.ts:139-162, 211-217`
   - the order refusal text "trading runs 04:00–20:00 ET": `src/strategy/orderManager.ts:76-77`
   - the trader's rules: `src/agents/runtimeContract.ts:8`
   - the trader's status line: `src/agents/trader.ts:478-481`
   - the market tool description and session type: `src/tools/traderTools.ts:105, 521-524`
   - the broker interface comment: `src/broker/IBroker.ts:192`
   - the web label "Market closed": `src/server/api.ts:268-271, 327`
   - the terminal UI: `src/ui/dashboard.ts:252-262`, `src/core/operatorCommands.ts:82`, `src/core/logger.ts:84`

   The trader may tell you "the market is closed" at 22:00, and its night "day change" (`dayChangePct`, `src/features/compute.ts:349-356`) is based on the frozen 20:00 price.

4. **Daily bars may change shape (watch).**
   - If Alpaca follows Massive, daily volume grows (night volume included) and the bar timestamp may move to the evening before.
   - `etDateOf(b.t)` in `src/tools/chartTools.ts:77` and `src/review/benchmark.ts:312` would then put a bar one day early.
   - `last.t.slice(0,10)` in `src/features/compute.ts:352` uses the UTC date, so it stays right as long as the stamp is after 19:00 ET.
   - IEX bars are already a small slice of volume. Alpaca has announced nothing yet.

5. **The trade date differs from the app's day. This only matters if we trade at night.**
   - Everything keys off `etDate()` (`src/core/time.ts:51`), which turns over at ET midnight. That covers:
     - the daily loss reset (`ensureDailyReset`, `src/features/scheduler.ts:76-100`, which uses current equity before 09:30)
     - `maxEntriesPerDay` (`src/strategy/tradePace.ts:27-30`)
     - the daily review watermark (`src/review/scheduledReview.ts:104-116`)
     - the "new trading day" check (`src/journal/reviewDecisions.ts:258`)
   - The exchange, the clearing house and Alpaca now turn over at 20:00 ET. A 22:00 trade would be "Monday" here and "Tuesday" at the broker.

6. **Fine as is:**
   - Heartbeat: at night it stays slow and does not wake the trader (`heartbeatCadenceMs`, `src/features/detectors/heartbeat.ts:189-197, 207-214`), so AI cost does not change.
   - The data-health check only expects quotes in regular hours (`src/features/detectors/dataHealth.ts:27`).
   - The learning run, "weekdays after 18:00 ET" (`src/learning/loop.ts:493-500`), runs before the night session and does not depend on hours.
   - The session-close review keys on 16:00 (`src/features/scheduler.ts:171-182`).
   - The slippage report puts night fills under "extended" (`src/review/metrics.ts:250`), which is fine.
   - IBKR (`src/broker/IBKRBroker.ts:650-662`) uses the clock only and sends `outsideRth`. I did not check whether IBKR's night venue needs more than that.

**Note:** the old project note "broker stops don't trigger outside regular hours, prompt tells the trader" is no longer in the code. I found no such sentence in `src/agents/`.

---

## 3. Recommended plan (small tasks)

**Safe default:** the night stays non-trading. Nothing new is entered or sent at night. The app says plainly that the market is in its night session, and that the app does not trade it.

- **A. Calendar guard (before Sunday).** In `src/collect/marketCalendar.ts` `fetchSessions`, use `session_open/close` only when they sit around the regular session (open ≤ 09:30, close ≥ 16:00). Otherwise fall back to 04:00/20:00 and log one warning. Add a test with a row where `session_open: "2000"`. Then on Monday morning, check once (read-only, on the server) what `/v2/calendar` and `/v3/calendar/NYSE` really return for 7 Dec.

- **B. Honest night labels (no trading change).** Add a separate "night session" flag rather than a new value of `MarketSession`.
  - **Warning:** `heartbeat.ts:127,193,214` and `api.ts:327` test `!== 'closed'`. A new value there would quietly make the heartbeat urgent every night.
  - Fix the texts listed in point 2.3: "Overnight session (Sun–Thu 21:00–04:00 ET): the market trades, this app does not; next app trading 04:00 ET."
  - Update `tests/extended-hours.test.cjs` and `tests/heartbeat-quiet.test.cjs` as needed.

- **C. Night honesty for prices.** At night, mark held-position prices as "last price at 20:00" rather than restamping them as fresh. This is about wording and context in `effectiveAsOf` (`priceSource.ts:48-54`) and the trader's context; it does not start any data-staleness alarms. Optionally, read the free `feed=overnight` quote for held positions as **context only**. It is an estimate and 15 minutes delayed, so never order or stop on it.

- **D. Protection note for the trader.** One sentence in the trader's context: broker stops only fire 09:30–16:00, and night moves will show up at the 04:00 or 09:30 open. The trader can then decide on exposure before 20:00, for example ahead of earnings.

- **E. Daily-bar check (1–2 weeks after launch).** Compare a week of Alpaca daily bars before and after 7 Dec (timestamps and volume). Fix `chartTools.ts:77` and `benchmark.ts:312` only if the stamp moved.

- **F. Only if you choose night trading (later, bigger):**
  1. a night value in the broker session, read from `/v3/calendar` `overnight_start/end`, so holidays are known
  2. a night price source: real-time needs a paid feed; the free feed's 15-minute-old trades fail the 5-minute rule (`orderManager.ts:51`)
  3. night order pricing and timeout (`orderManager.ts:51-64, 440-451, 723-736, 809-821`)
  4. one "trade date" helper (20:00→20:00) used by the daily loss reset, `maxEntriesPerDay` and the review dates
  5. heartbeat cadence and quiet window for the night
  6. an AI-use budget: roughly +20–45% tokens

---

## 4. Decisions for you

1. **Trade at night, or not?** I recommend not yet. Night prices are thin, stops cannot fire, and the free data is 15 minutes old.
2. **Pay for a data feed?** Only needed for night trading, or for real-time night prices on held positions. The options are Alpaca's paid real-time night feed (`boats`, Algo Trader Plus) or the paid consolidated feed (SIP). I did not check the price or exactly what each plan includes at night.
3. **Hold positions through the night as today?** The risk is now bigger because the market really moves overnight. One option is a rule to cut size before 20:00 when earnings or other news is due.

**Could not check:** the live `/v2/clock` and `/v2/calendar` answers after the change (no access to the Alpaca keys), how Alpaca's daily bars and IEX look on a real night, and nasdaq.com directly (it timed out). Nothing was changed: the one throwaway probe script was deleted, and the server was only read through `/api/llm-usage` and `/api/status`.

**Next step:** do task A this weekend, then B and C, and look at the calendar answer on Monday morning before relying on pre-market trading.
