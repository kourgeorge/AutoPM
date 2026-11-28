/**
 * L2 — feature computation.
 *
 * collectAll() + persisted baselines + indicators -> one TickData.
 *
 * TickData is ephemeral: computed each tick, passed to detectors, then discarded.
 * It is never stored and never served to the LLM — the LLM reads live numbers from the
 * MARKET & ACCOUNT / PORTFOLIO CONTEXT blocks pushed into the cycle context, with
 * get_account and get_positions available as an on-demand fallback.
 *
 * Two invariants this file exists to hold:
 *  1. NO NEW MATH. Indicators come from strategy/indicators.ts verbatim; everything
 *     else here is a ratio of two numbers.
 *  2. `sessionHigh` / `sessionLow` are written HERE and nowhere else. Entry baselines
 *     are written only at fill time, and never by this file.
 *
 * All `*Pct` fields are PERCENTAGE POINTS (2.3 means 2.3%), matching the units of
 * `policy.triggers.*Pct`, so a detector can compare a feature to a threshold without
 * a conversion.
 */

import { collectAll, DEFAULT_COLLECT_REQUEST, type RawBundle } from '../collect';
import { isPresent, isUsable, missing, type Maybe } from '../collect/types';
import type { AccountInfo, Position } from '../broker/IBroker';
import type { Bar } from '../core/types';
import { etDate, marketSession, type MarketSession } from '../core/time';
import { getPolicy } from '../policy/load';
import type { Policy } from '../policy/types';
import { atr, crossedAbove, ema, rsi } from '../strategy/indicators';
import { computeSignals, signalSummary, signalTally, type SignalScore } from '../strategy/signals';
import { computeMeanReversionSignals } from '../strategy/meanReversion';
import { reversalFilter, type ReversalFilter } from '../strategy/reversal';
import { getCachedFundamentals } from '../collect/fundamentals';
import { getCachedSectors } from '../collect/sectorCache';
import { concentration, heldMarketValue } from '../strategy/exposure';
import {
  getPositionSnapshot,
  getState,
  patchPositionSnapshot,
  updateState,
  type PositionSnapshot,
} from '../state/state';
import { dayPnLPercent } from '../strategy/riskManager';

// ── Output types ──────────────────────────────────────────────────────────────

export interface PositionData {
  lastClose?: number | null;
  trendComposite?: number | null;
  barsAsOf?: string | null;
  barsSource?: string | null;
  quoteAsOf?: string | null;
  symbol: string;
  qty: number;
  price: number | null;
  /**
   * The broker's own market value for the position, when it reported one. Used for the
   * invested share when `price` is stale/missing, so a held stock never counts as $0.
   */
  marketValue?: number | null;
  /** True when the price feed was stale or missing. */
  stale: boolean;
  staleReason: string | null;
  // Durable baselines from state
  entryPrice: number;
  sessionHigh: number;
  sessionLow: number;
  stopLevel: number | null;
  takeProfitLevel: number | null;
  // Derived ratios — null when an input was stale/missing or bars insufficient
  pnlPct: number | null;
  drawdownFromHighPct: number | null;
  distanceToStopPct: number | null;
  distanceToTargetPct: number | null;
  mfePct: number | null;
  maePct: number | null;
  // Indicators
  emaFast: number | null;
  emaSlow: number | null;
  rsi: number | null;
  atr: number | null;
  /** Null when no `openedAt` is recorded: unknown, which is not the same as "just opened". */
  heldForMs: number | null;
}

export interface WatchlistData {
  symbol: string;
  price: number | null;
  stale: boolean;
  staleReason: string | null;
  emaFast: number | null;
  emaSlow: number | null;
  /** Fast crossed above slow on the latest bar. Null when series is too short. */
  emaCrossedUp: boolean | null;
  rsi: number | null;
  atr: number | null;
  /**
   * Percentage change from the last completed session's close to the current price. Null
   * when the price is stale/missing or fewer than two daily bars are available to find a
   * prior close.
   */
  dayChangePct: number | null;
  /** Multi-signal scores for judge-style synthesis by the trader LLM. */
  signals: SignalScore[];
  signalSummary: string;
  /**
   * Mean-reversion family (see strategy/meanReversion.ts) — a second interpretation of the same price history, kept
   * beside `signals` and out of its composite, same treatment as `reversal` below.
   */
  meanReversionSignals: SignalScore[];
  meanReversionSummary: string;
  /**
   * The contrarian entry filter, kept beside the five trend signals and out of their
   * composite. Present even when the row was not scored — it needs 22 bars where the signals
   * need `strategy.minBars`, and it says for itself when it had too few.
   */
  reversal: ReversalFilter;
}

export interface AccountData {
  equity: number | null;
  buyingPower: number | null;
  /** Uninvested cash as the venue reports it. */
  cash: number | null;
  /**
   * Equity currently at risk in the market, i.e. `equity - cash`.
   *
   * Derived from the two figures the venue reports directly rather than by summing
   * `Position.marketValue`, which is OPTIONAL in `IBroker` — a book where one position omits it
   * would silently total to less than is actually invested. Not clamped at zero: a net-short
   * book genuinely has negative market value, and flooring it would hide that.
   */
  invested: number | null;
  stale: boolean;
  staleReason: string | null;
  startOfDayEquity: number;
  dayPnLPct: number | null;
  positionCount: number;
}

/** Book-wide shape, computed via `concentration()` so a 60s tick and an on-demand read agree. */
export interface PortfolioData {
  /**
   * Percentage points of equity invested. Null when equity is stale/unavailable this tick:
   * `concentration()` reports 0 then, and 0 would read as "fully in cash" to the investment
   * target and floor, which would demand buys on an account it cannot see.
   */
  grossDeployedPct: number | null;
  maxWeightPct: number;
  maxWeightSymbol: string | null;
  hhi: number;
  maxSectorWeightPct: number;
  maxSectorName: string | null;
  /** Dollars, monotonic, durable — never narrows. */
  equityPeak: number;
  /**
   * Percentage points, >= 0. Null when equity is stale/unavailable this tick — never
   * computed against a peak the account can't currently corroborate.
   */
  drawdownFromPeakPct: number | null;
}

/** The complete derived state of one tick. Ephemeral — never stored. */
export interface TickData {
  positionsStale?: boolean;
  positionsError?: string | null;
  ordersStale?: boolean;
  orders?: import('../broker/IBroker').OpenOrder[];
  positions: Record<string, PositionData>;
  watchlist: Record<string, WatchlistData>;
  account: AccountData;
  portfolio: PortfolioData;
  session: MarketSession;
  tickAt: string;
  policyVersion: number;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Last element of an indicator series, or null. */
function last(series: number[]): number | null {
  return series.length > 0 ? series[series.length - 1] : null;
}

function pct(numerator: number, denominator: number): number | null {
  if (!Number.isFinite(denominator) || denominator === 0) return null;
  return (numerator / denominator) * 100;
}

/** Resolve a Maybe<number> to a plain value + staleness for the detector layer. */
function resolve(m: Maybe<number>): { value: number | null; stale: boolean; reason: string | null } {
  if (isUsable(m)) return { value: m.value, stale: false, reason: null };
  const reason = isPresent(m) ? `stale as of ${m.asOf}` : m.error;
  return { value: null, stale: true, reason };
}

interface Indicators {
  emaFastSeries: number[];
  emaSlowSeries: number[];
  emaFast: number | null;
  emaSlow: number | null;
  rsi: number | null;
  atr: number | null;
}

const NO_INDICATORS: Indicators = {
  emaFastSeries: [],
  emaSlowSeries: [],
  emaFast: null,
  emaSlow: null,
  rsi: null,
  atr: null,
};

/**
 * Run the indicator suite over a bar series.
 *
 * Below `strategy.minBars` nothing is computed: a technically-valid-but-meaningless
 * number seeded off a handful of bars is worse than a null a detector knows to skip.
 */
function indicatorsFor(bars: Maybe<Bar[]>, p: Policy): Indicators {
  if (!isUsable(bars) || bars.value.length < p.strategy.minBars) return NO_INDICATORS;

  const closes = bars.value.map((b) => b.c);
  const emaFastSeries = ema(closes, p.strategy.emaFast);
  const emaSlowSeries = ema(closes, p.strategy.emaSlow);

  return {
    emaFastSeries,
    emaSlowSeries,
    emaFast: last(emaFastSeries),
    emaSlow: last(emaSlowSeries),
    rsi: last(rsi(closes, p.strategy.rsiPeriod)),
    atr: last(atr(bars.value, p.strategy.atrPeriod)),
  };
}

/**
 * Advance the durable session extremes.
 *
 * Monotonic by construction — only ever widen while the position is open.
 *
 * Which is exactly why a record needs a firmer price than a reading does. Everything else
 * computed from a price is thrown away at the end of the tick and recomputed from the next
 * one, so a single bad number shows up once and corrects itself. These two survive: they are
 * written to `data/state.json`, they never narrow, and every drawdown, MFE and MAE afterwards
 * is measured against them. One unbelievable quote becomes a permanent fake high, and the
 * detectors then fire true events about a price that never existed.
 *
 * Measured 2026-08-26: CRM's recorded high was 215.54 against actual daily highs of 213.17,
 * 210.31 and 206.44 over the three days it was held. That phantom sat above its own take-profit
 * target, and the 4.60% "drawdown" it implied woke the trader every 15 minutes for an afternoon
 * to re-refute the same non-event — the single largest consumer of cycles in the journal.
 *
 * So a price the feed itself cannot corroborate is still reported as the spot price (it is the
 * best number available, and refusing to show one reads as a dead feed) but is not allowed to
 * set a record. Undefined is permission, not suspicion — see `tradeConfirmed` in
 * `collect/types.ts`; only a source that can tell the two cases apart ever says false.
 */
function baselines(
  pos: Position,
  snap: PositionSnapshot | undefined,
  price: Maybe<number>,
): { entryPrice: number; sessionHigh: number; sessionLow: number } {
  const entryPrice = snap?.entryPrice ?? pos.avgCost;
  let sessionHigh = snap?.sessionHigh ?? entryPrice;
  let sessionLow = snap?.sessionLow ?? entryPrice;

  // Both extremes, not just the high: a book gone wide is as capable of inventing a low, and
  // the low feeds MAE and the stop-distance readings the same way.
  if (isUsable(price) && price.tradeConfirmed !== false) {
    sessionHigh = Math.max(sessionHigh, price.value);
    sessionLow = Math.min(sessionLow, price.value);
  }

  if (snap && (sessionHigh !== snap.sessionHigh || sessionLow !== snap.sessionLow)) {
    patchPositionSnapshot(pos.symbol, { sessionHigh, sessionLow });
  }

  return { entryPrice, sessionHigh, sessionLow };
}

// ── Per-subject builders ───────────────────────────────────────────────────────

function buildPositionData(
  pos: Position,
  snap: PositionSnapshot | undefined,
  price: Maybe<number>,
  bars: Maybe<Bar[]>,
  p: Policy,
  computedAt: string,
): PositionData {
  const { entryPrice, sessionHigh, sessionLow } = baselines(pos, snap, price);
  const ind = indicatorsFor(bars, p);
  const { value: spot, stale, reason: staleReason } = resolve(price);

  return {
    symbol: pos.symbol,
    lastClose: isUsable(bars) ? bars.value.at(-1)?.c ?? null : null,
    trendComposite: isUsable(bars) && bars.value.length >= p.strategy.minBars ? signalTally(computeSignals(bars.value, p)).composite : null,
    barsAsOf: isUsable(bars) ? bars.asOf : null,
    barsSource: isUsable(bars) ? bars.source : null,
    quoteAsOf: isUsable(price) ? price.asOf : null,
    qty: pos.qty,
    price: spot,
    marketValue: Number.isFinite(pos.marketValue as number) ? (pos.marketValue as number) : null,
    stale,
    staleReason,
    entryPrice,
    sessionHigh,
    sessionLow,
    stopLevel: snap?.stopLevel ?? null,
    takeProfitLevel: snap?.takeProfitLevel ?? null,
    pnlPct: spot === null ? null : pct(spot - entryPrice, entryPrice),
    drawdownFromHighPct: spot === null ? null : pct(sessionHigh - spot, sessionHigh),
    distanceToStopPct:
      spot === null || (snap?.stopLevel ?? null) === null
        ? null
        : pct(spot - snap!.stopLevel!, spot),
    // Room LEFT to the target, so the sign carries the same meaning as distanceToStopPct's:
    // positive is room remaining, negative once the level is through. Same guard shape, for the
    // same reason — an unset target is null and never 0, or a position with no target at all
    // would render as one sitting exactly on it.
    distanceToTargetPct:
      spot === null || (snap?.takeProfitLevel ?? null) === null
        ? null
        : pct(snap!.takeProfitLevel! - spot, spot),
    mfePct: pct(sessionHigh - entryPrice, entryPrice),
    maePct: pct(entryPrice - sessionLow, entryPrice),
    emaFast: ind.emaFast,
    emaSlow: ind.emaSlow,
    rsi: ind.rsi,
    atr: ind.atr,
    heldForMs: snap?.openedAt
      ? Math.max(0, Date.parse(computedAt) - Date.parse(snap.openedAt))
      : null,
  };
}

/**
 * Percentage change from the last completed session's close to `price`.
 *
 * `bars` is daily and ASCENDING; during market hours Alpaca's latest daily bar is today's
 * session in progress, not a completed close (measured: AAPL's bar dated 2026-09-23 already
 * held a partial close on that same day). So the prior close is the second-to-last bar when
 * the last bar's date is today in ET, and the last bar itself otherwise — e.g. premarket,
 * before today's bar exists yet.
 */
function dayChangePct(price: number | null, bars: Bar[], computedAt: string): number | null {
  if (price === null || bars.length === 0) return null;
  const last = bars[bars.length - 1];
  const priorClose = last.t.slice(0, 10) === etDate(new Date(computedAt))
    ? bars[bars.length - 2]?.c ?? null
    : last.c;
  return priorClose === null ? null : pct(price - priorClose, priorClose);
}

function buildWatchlistData(
  symbol: string,
  price: Maybe<number>,
  rawBars: Maybe<Bar[]>,
  p: Policy,
  marketCap: number | null,
  computedAt: string,
): WatchlistData {
  const ind = indicatorsFor(rawBars, p);
  const { value, stale, reason: staleReason } = resolve(price);
  const haveSeries = ind.emaFastSeries.length > 0 && ind.emaSlowSeries.length > 0;

  // Multi-signal scoring for the trader LLM to judge
  const barsArray = isUsable(rawBars) ? rawBars.value : [];
  const signals = barsArray.length >= p.strategy.minBars ? computeSignals(barsArray, p) : [];
  const summary = signals.length > 0 ? signalSummary(signals) : 'insufficient data';

  const meanReversionSignals = barsArray.length >= p.strategy.minBars
    ? computeMeanReversionSignals(barsArray, p) : [];
  const meanReversionSummary = meanReversionSignals.length > 0
    ? signalSummary(meanReversionSignals) : 'insufficient data';

  // Not gated on `minBars`: the reversal window is 22 bars, and refusing it at 50 would make a
  // shorter series look like a name that has not run when nobody has looked.
  const reversal = reversalFilter(barsArray, marketCap);

  return {
    symbol,
    price: value,
    stale,
    staleReason,
    emaFast: ind.emaFast,
    emaSlow: ind.emaSlow,
    emaCrossedUp: haveSeries ? crossedAbove(ind.emaFastSeries, ind.emaSlowSeries) : null,
    rsi: ind.rsi,
    atr: ind.atr,
    dayChangePct: dayChangePct(value, barsArray, computedAt),
    signals,
    signalSummary: summary,
    meanReversionSignals,
    meanReversionSummary,
    reversal,
  };
}

function buildAccountData(
  account: Maybe<AccountInfo>,
  positionCount: number,
  startOfDayEquity: number,
): AccountData {
  if (!isUsable(account)) {
    const reason = isPresent(account) ? `stale as of ${account.asOf}` : account.error;
    return {
      equity: null,
      buyingPower: null,
      cash: null,
      invested: null,
      stale: true,
      staleReason: reason,
      startOfDayEquity,
      dayPnLPct: null,
      positionCount,
    };
  }

  return {
    equity: account.value.equity,
    buyingPower: account.value.buyingPower,
    cash: account.value.cash,
    invested: account.value.equity - account.value.cash,
    stale: false,
    staleReason: null,
    startOfDayEquity,
    // `dayPnLPercent`, not `pct`: this number and the halt that reads it must never be
    // computed two ways, and `pct` divides happily by a NEGATIVE baseline, which flips the
    // sign and shows a loss as a gain.
    dayPnLPct: dayPnLPercent(account.value.equity, startOfDayEquity),
    positionCount,
  };
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Derive one TickData from one already-collected bundle. Pure apart from the
 * `sessionHigh`/`sessionLow` advance — no network, no broker.
 *
 * Separate from `collectAndCompute` so the replay harness can feed a synthetic
 * `RawBundle` through the exact code path the daemon uses.
 *
 * `marketCaps` is INJECTED rather than read from the fundamentals cache here, and that is the
 * point: reading `data/fundamentals.json` inside this function would make the replay harness's
 * verdict depend on whatever happens to be cached on the machine running it. Absent, every
 * reversal filter reports `sizeBucket: 'unknown'` and says so — which is also what a cold
 * cache legitimately means.
 */
export function computeTick(
  raw: RawBundle,
  p: Policy,
  marketCaps: Record<string, number | null> = {},
): TickData {
  const state = getState();
  const computedAt = raw.collectedAt;
  const held = isUsable(raw.positions) ? raw.positions.value : [];
  const heldSymbols = new Set(held.map((pos) => pos.symbol));

  const price = (s: string): Maybe<number> =>
    raw.prices.get(s) ?? missing('derived', `no price collected for ${s}`);
  const bars = (s: string): Maybe<Bar[]> =>
    raw.bars.get(s) ?? missing('derived', `no bars collected for ${s}`);

  const positions: Record<string, PositionData> = {};
  for (const pos of held) {
    positions[pos.symbol] = buildPositionData(
      pos,
      // Through the canonical lookup, not the raw key: a `BTC/USD` snapshot against the
      // venue's `BTCUSD` used to miss here while the cycle context — which normalises —
      // reported the same position as stopped. The stop detector saw no level.
      getPositionSnapshot(pos.symbol),
      price(pos.symbol),
      bars(pos.symbol),
      p,
      computedAt,
    );
  }

  const watchlist: Record<string, WatchlistData> = {};
  for (const symbol of raw.prices.keys()) {
    if (heldSymbols.has(symbol)) continue;
    watchlist[symbol] = buildWatchlistData(
      symbol,
      price(symbol),
      bars(symbol),
      p,
      marketCaps[symbol] ?? null,
      computedAt,
    );
  }

  const sectors = getCachedSectors(Object.keys(positions));
  // Mirrors scheduledReview.ts's bookOf() (P6) — same formula, kept separate rather than
  // imported across the L2/L6 boundary. If one changes, check the other.
  const book: Position[] = Object.values(positions).map((pd) => ({
    symbol: pd.symbol,
    qty: pd.qty,
    avgCost: pd.entryPrice,
    marketValue: heldMarketValue(pd.qty, pd.price, pd.marketValue),
  }));
  const accountData = buildAccountData(raw.account, held.length, state.startOfDayEquity);
  if (accountData.dayPnLPct != null && accountData.dayPnLPct <= -p.risk.maxDailyLossPct * 100) updateState({ dailyLossHalted: true });
  const shape = concentration(book, accountData.equity ?? NaN, sectors);

  const priorPeak = state.equityPeak;
  let equityPeak = priorPeak;
  if (accountData.equity !== null && Number.isFinite(accountData.equity) && accountData.equity > priorPeak) {
    equityPeak = accountData.equity;
  }
  if (equityPeak !== priorPeak) updateState({ equityPeak });

  const drawdownFromPeakPct =
    accountData.equity === null || equityPeak <= 0
      ? null
      : pct(equityPeak - accountData.equity, equityPeak);

  const portfolio: PortfolioData = {
    // Unknown (null), never a too-low number: a held stock with no price and no broker value
    // would otherwise read as cash and push the trader to buy on a fully invested account.
    grossDeployedPct: accountData.equity === null || shape.unvaluedSymbols.length > 0 ? null : shape.grossDeployedPct,
    maxWeightPct: shape.maxWeightPct,
    maxWeightSymbol: shape.maxWeightSymbol,
    hhi: shape.hhi,
    maxSectorWeightPct: shape.maxSectorWeightPct,
    maxSectorName: shape.maxSectorName,
    equityPeak,
    drawdownFromPeakPct,
  };

  return {
    positions,
    positionsStale: !isUsable(raw.positions),
    positionsError: isUsable(raw.positions) ? null : isPresent(raw.positions) ? 'Stale holdings' : raw.positions.error,
    ordersStale: !isUsable(raw.openOrders),
    orders: isUsable(raw.openOrders) ? raw.openOrders.value : [],
    watchlist,
    account: accountData,
    portfolio,
    tickAt: computedAt,
    session: marketSession(new Date(computedAt)),
    policyVersion: p.version,
  };
}

/**
 * Compute one tick: collect, then derive.
 *
 * Never throws on bad data — a missing feed produces null fields and fires
 * `data_stale`. Throws only if the policy cannot load (no thresholds defined).
 */
export async function collectAndCompute(p: Policy = getPolicy()): Promise<TickData> {
  const raw = await collectAll({
    ...DEFAULT_COLLECT_REQUEST,
    watchlist: [...p.strategy.watchlist],
    maxQuoteAgeMs: p.triggers.maxQuoteAgeMs,
  });
  return computeTick(raw, p, marketCaps([...p.strategy.watchlist]));
}

/**
 * Market caps for the reversal filter's size leg, cache-only.
 *
 * `getCachedFundamentals` and not `getFundamentalsBatch`: one file read per tick, and never a
 * Yahoo round trip inside the 60s loop. The cost is that a symbol nobody has fetched
 * fundamentals for reads as `null` and gets the unknown-size threshold — visible in the
 * filter's own `sizeBucket` and detail line, which is the honest version of "we did not know".
 */
function marketCaps(symbols: string[]): Record<string, number | null> {
  const cached = getCachedFundamentals(symbols);
  const out: Record<string, number | null> = {};
  for (const s of symbols) out[s] = cached[s]?.liquidity.marketCap ?? null;
  return out;
}
