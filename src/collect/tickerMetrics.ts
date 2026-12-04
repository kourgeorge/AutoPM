/**
 * The numbers behind the dashboard's stock page: where one ticker stands right now.
 *
 * Built for the operator, not the trader. Analyst ratings and price targets are shown here and
 * deliberately kept out of `Fundamentals` (see `get_fundamentals`' description): they are other
 * people's verdicts, which the operator may want to see but the trader should not lean on.
 *
 * The indicators are the ones the trader reads. When the last tick scored the symbol, its row is
 * used as-is so the page and the trader agree; otherwise they are computed here from the same
 * number of daily bars the tick uses.
 */

import type { Bar } from '../core/types';
import type { Policy } from '../policy/types';
import type { Regime } from '../macro/regime';
import { computeSignals, signalTally, type SignalScore } from '../strategy/signals';
import { signalWeights } from '../signals/registry';
import { reversalFilter, type ReversalFilter } from '../strategy/reversal';
import { adx, atr, ema, macd, rsi } from '../strategy/indicators';
import type { WatchlistData } from '../features/compute';
import type { Fundamentals } from './fundamentals';

/** Daily bars the tick scores on (`DEFAULT_COLLECT_REQUEST.barLimit`). */
export const TICK_BAR_COUNT = 60;
/** Trading sessions in a year, for the 52-week range and annualised volatility. */
const YEAR_BARS = 252;

export interface AnalystView {
  /** 1 = strong buy … 5 = strong sell, Yahoo's scale. */
  recommendationMean: number | null;
  recommendationKey: string | null;
  analystCount: number | null;
  targetLow: number | null;
  targetMean: number | null;
  targetMedian: number | null;
  targetHigh: number | null;
  /** Latest month's rating counts. */
  ratings: { strongBuy: number; buy: number; hold: number; sell: number; strongSell: number } | null;
  valuation: {
    trailingPE: number | null;
    forwardPE: number | null;
    pegRatio: number | null;
    priceToBook: number | null;
    priceToSales: number | null;
    /** Percent. */
    dividendYieldPct: number | null;
  };
}

export interface TickerMetrics {
  symbol: string;
  price: number | null;
  /** Where `price` came from: the last tick's quote, or the latest daily close. */
  priceSource: 'tick' | 'close' | null;
  priceStale: boolean;
  dayChangePct: number | null;
  range52w: {
    high: number | null;
    low: number | null;
    /** 0 = at the low, 100 = at the high. */
    positionPct: number | null;
    fromHighPct: number | null;
    fromLowPct: number | null;
    /** Sessions the range covers; under 252 means the history is shorter than a year. */
    sessions: number;
    source: 'bars' | 'yahoo' | null;
  };
  returns: Record<'1W' | '1M' | '3M' | '6M' | 'YTD' | '1Y', number | null>;
  movingAverages: {
    sma50: number | null;
    sma200: number | null;
    vsSma50Pct: number | null;
    vsSma200Pct: number | null;
    emaFast: number | null;
    emaSlow: number | null;
    emaFastPeriod: number;
    emaSlowPeriod: number;
  };
  momentum: {
    rsi: number | null;
    rsiPeriod: number;
    rsiEntryMin: number;
    rsiExitMax: number;
    macdHistogram: number | null;
    adx: number | null;
    atr: number | null;
    atrPct: number | null;
    /** Annualised, from daily returns over the last year. Percent. */
    volatilityPct: number | null;
    /** Last completed session's volume over its 20-session average. */
    relativeVolume: number | null;
  };
  trend: { composite: number | null; compositeMin: number; signals: SignalScore[] };
  reversal: ReversalFilter | null;
  /** `tick` = the trader's own last reading; `bars` = computed here. */
  indicatorSource: 'tick' | 'bars' | null;
  fundamentals: Fundamentals | null;
  analysts: AnalystView | null;
  barsAsOf: string | null;
  errors: string[];
}

const round = (n: number | null, dp = 2): number | null => n == null || !Number.isFinite(n) ? null : parseFloat(n.toFixed(dp));
const pctChange = (to: number, from: number | undefined): number | null => from && from > 0 ? round((to / from - 1) * 100) : null;
const lastOf = (series: number[]): number | null => series.length ? series[series.length - 1] : null;
const mean = (values: number[]): number => values.reduce((s, v) => s + v, 0) / values.length;

/**
 * The entry threshold that actually gates entries: the cached macro regime's `compositeMin` when
 * one is cached, else `policy.strategy.compositeMin`. The one copy of this rule: the entry gate in
 * `orderManager.ts` and the armed detector in `technical.ts` call it too, so the page never shows
 * a lower bar than the one entries are refused on.
 */
export function resolveCompositeMin(policy: Policy, regime: Regime | null | undefined): number {
  return regime ? policy.regime[regime].compositeMin : policy.strategy.compositeMin;
}

/**
 * The RSI floor that actually arms entry signals: the cached macro regime's `rsiEntryMin` when one
 * is cached, else `policy.strategy.rsiEntryMin`. The one copy of this rule: the entry detector in
 * `technical.ts` calls it too, so the page shows the same RSI entry minimum the detector uses.
 */
export function resolveRsiEntryMin(policy: Policy, regime: Regime | null | undefined): number {
  return regime ? policy.regime[regime].rsiEntryMin : policy.strategy.rsiEntryMin;
}

/**
 * PURE. Everything numeric on the page, from a daily series and what the caller already holds.
 * `bars` are completed daily sessions, oldest first.
 */
export function tickerMetrics(input: {
  symbol: string;
  bars: Bar[];
  policy: Policy;
  row?: WatchlistData | null;
  quote?: { price: number; stale: boolean } | null;
  fundamentals?: Fundamentals | null;
  analysts?: AnalystView | null;
  /** The resolved entry threshold (see `resolveCompositeMin`); defaults to the base strategy value. */
  compositeMin?: number;
  /** The resolved RSI entry floor (see `resolveRsiEntryMin`); defaults to the base strategy value. */
  rsiEntryMin?: number;
  now?: Date;
}): TickerMetrics {
  const { symbol, bars, policy, row = null, fundamentals = null, analysts = null } = input;
  const s = policy.strategy, now = input.now ?? new Date();
  const closes = bars.map(b => b.c);
  const lastClose = lastOf(closes);
  const quote = input.quote ?? (row?.price != null ? { price: row.price, stale: row.stale } : null);
  const price = quote?.price ?? lastClose;

  const year = bars.slice(-YEAR_BARS);
  let high: number | null = null, low: number | null = null, rangeSource: 'bars' | 'yahoo' | null = null;
  if (year.length >= 2) {
    high = Math.max(...year.map(b => b.h)); low = Math.min(...year.map(b => b.l)); rangeSource = 'bars';
  } else if (fundamentals?.liquidity.fiftyTwoWeekHigh != null && fundamentals.liquidity.fiftyTwoWeekLow != null) {
    high = fundamentals.liquidity.fiftyTwoWeekHigh; low = fundamentals.liquidity.fiftyTwoWeekLow; rangeSource = 'yahoo';
  }
  // Today's quote can sit outside the range of completed sessions.
  if (price != null && high != null && low != null) { high = Math.max(high, price); low = Math.min(low, price); }
  const span = high != null && low != null ? high - low : null;

  const back = (n: number) => price == null || closes.length <= n ? null : pctChange(price, closes[closes.length - 1 - n]);
  const yearStart = `${now.getUTCFullYear()}-01-01`;
  const lastBeforeYear = [...bars].reverse().find(b => b.t.slice(0, 10) < yearStart);

  const sma = (n: number) => closes.length >= n ? mean(closes.slice(-n)) : null;
  const sma50 = sma(50), sma200 = sma(200);
  const vs = (level: number | null) => price == null || level == null ? null : pctChange(price, level);

  // The tick's own window, so a symbol it never scored reads like one it did.
  const window = bars.slice(-TICK_BAR_COUNT), windowCloses = window.map(b => b.c);
  const scored = window.length >= s.minBars;
  const trendSignals = row?.signals.length ? row.signals : scored ? computeSignals(window, policy) : [];
  const fromTick = !!row?.signals.length;
  const rsiNow = fromTick ? row!.rsi : scored ? lastOf(rsi(windowCloses, s.rsiPeriod)) : null;
  const atrNow = fromTick ? row!.atr : scored ? lastOf(atr(window, s.atrPeriod)) : null;
  const macdNow = macd(windowCloses);

  const returns = closes.slice(-YEAR_BARS - 1).map((c, i, a) => i ? c / a[i - 1] - 1 : NaN).slice(1);
  const avgReturn = returns.length ? mean(returns) : 0;
  const volatility = returns.length >= 20 ? Math.sqrt(returns.reduce((t, r) => t + (r - avgReturn) ** 2, 0) / (returns.length - 1)) * Math.sqrt(YEAR_BARS) * 100 : null;
  const volumes = bars.slice(-21).map(b => b.v);
  const priorVolume = volumes.length === 21 ? mean(volumes.slice(0, 20)) : null;

  return {
    symbol,
    price: round(price),
    priceSource: quote ? 'tick' : lastClose != null ? 'close' : null,
    priceStale: quote?.stale ?? false,
    dayChangePct: row?.dayChangePct != null ? round(row.dayChangePct) : price != null && closes.length >= 2 ? pctChange(price, quote ? closes.at(-1) : closes.at(-2)) : null,
    range52w: {
      high: round(high), low: round(low),
      positionPct: price != null && span != null && span > 0 ? round((price - low!) / span * 100, 1) : null,
      fromHighPct: price != null && high ? pctChange(price, high) : null,
      fromLowPct: price != null && low ? pctChange(price, low) : null,
      sessions: rangeSource === 'bars' ? year.length : 0,
      source: rangeSource,
    },
    returns: { '1W': back(5), '1M': back(21), '3M': back(63), '6M': back(126), YTD: price != null && lastBeforeYear ? pctChange(price, lastBeforeYear.c) : null, '1Y': back(252) },
    movingAverages: {
      sma50: round(sma50), sma200: round(sma200), vsSma50Pct: vs(sma50), vsSma200Pct: vs(sma200),
      emaFast: round(fromTick ? row!.emaFast : scored ? lastOf(ema(windowCloses, s.emaFast)) : null),
      emaSlow: round(fromTick ? row!.emaSlow : scored ? lastOf(ema(windowCloses, s.emaSlow)) : null),
      emaFastPeriod: s.emaFast, emaSlowPeriod: s.emaSlow,
    },
    momentum: {
      rsi: round(rsiNow, 1), rsiPeriod: s.rsiPeriod, rsiEntryMin: input.rsiEntryMin ?? s.rsiEntryMin, rsiExitMax: s.rsiExitMax,
      macdHistogram: round(macdNow ? lastOf(macdNow.histogram) : null, 3),
      adx: round(window.length >= 30 ? lastOf(adx(window)) : null, 1),
      atr: round(atrNow), atrPct: atrNow != null && price ? round(atrNow / price * 100) : null,
      volatilityPct: round(volatility, 1),
      relativeVolume: priorVolume ? round(volumes[20] / priorVolume) : null,
    },
    trend: { composite: trendSignals.length ? signalTally(trendSignals).composite : null, compositeMin: input.compositeMin ?? s.compositeMin, signals: trendSignals },
    reversal: row?.reversal ?? (window.length ? reversalFilter(window, fundamentals?.liquidity.marketCap ?? null) : null),
    indicatorSource: fromTick ? 'tick' : scored ? 'bars' : null,
    fundamentals,
    analysts,
    barsAsOf: bars.at(-1)?.t ?? null,
    errors: [],
  };
}

const num = (v: unknown): number | null => typeof v === 'number' && Number.isFinite(v) ? v : v && typeof v === 'object' && 'raw' in (v as any) ? num((v as any).raw) : null;
const count = (v: unknown): number => num(v) ?? 0;

/** PURE. Yahoo's `financialData` + `recommendationTrend` + valuation fields, mapped. */
export function mapAnalystView(raw: any): AnalystView {
  const fd = raw?.financialData ?? {}, sd = raw?.summaryDetail ?? {}, ks = raw?.defaultKeyStatistics ?? {};
  const latest = (raw?.recommendationTrend?.trend ?? []).find((t: any) => t?.period === '0m') ?? null;
  const yieldFraction = num(sd.dividendYield) ?? num(sd.trailingAnnualDividendYield);
  return {
    recommendationMean: round(num(fd.recommendationMean)),
    recommendationKey: typeof fd.recommendationKey === 'string' && fd.recommendationKey !== 'none' ? fd.recommendationKey : null,
    analystCount: num(fd.numberOfAnalystOpinions),
    targetLow: round(num(fd.targetLowPrice)), targetMean: round(num(fd.targetMeanPrice)),
    targetMedian: round(num(fd.targetMedianPrice)), targetHigh: round(num(fd.targetHighPrice)),
    ratings: latest ? { strongBuy: count(latest.strongBuy), buy: count(latest.buy), hold: count(latest.hold), sell: count(latest.sell), strongSell: count(latest.strongSell) } : null,
    valuation: {
      trailingPE: round(num(sd.trailingPE)), forwardPE: round(num(sd.forwardPE) ?? num(ks.forwardPE)),
      pegRatio: round(num(ks.pegRatio)), priceToBook: round(num(ks.priceToBook)),
      priceToSales: round(num(sd.priceToSalesTrailing12Months)),
      dividendYieldPct: yieldFraction == null ? null : round(yieldFraction * 100),
    },
  };
}

// ── How the signals lead to a buy or skip (T-142) ─────────────────────────────
//
// Display only. Nothing here decides anything: it restates, step by step, the checks the engine
// and the trader already run, with the numbers each one saw, so the operator can follow a Score
// to the trader's buy or skip. The rules themselves stay with their owners (`weightedComposite`,
// `resolveCompositeMin`, `reversalFilter`, `assessEntryRisk`, the trader's journal).

const REGIME_NAMES: Record<Regime, string> = { expansion: 'expansion', late_cycle: 'late cycle', recession: 'recession', recovery: 'recovery' };
const signed = (n: number, dp = 2) => `${n >= 0 ? '+' : ''}${n.toFixed(dp)}`;

/** One signal's part in the Score: its score, its weight, and score × weight / total weight. */
export interface SignalShare { name: string; score: number; weight: number; contribution: number; learned: boolean; detail: string }

export interface ScoreBreakdown {
  signals: SignalShare[];
  totalWeight: number;
  /** The weighted Score (same number as `signalTally`); the contributions add up to it. */
  composite: number | null;
  compositeMin: number;
  rsiEntryMin: number;
  regime: Regime | null;
  /** Plain words for the minimum, e.g. "+0.20 (expansion)". */
  minimumLabel: string;
  /** Score at or above today's minimum; null when there is no Score. */
  meetsMinimum: boolean | null;
}

/**
 * PURE. Each signal's share of the Score. The Score is sum(weight × score) / sum(weight) (the
 * plain mean when the weights add to 0, as in `weightedComposite`), so each share is
 * weight × score / total weight and the shares add up to the Score.
 */
export function scoreBreakdown(signals: SignalScore[], opts: { compositeMin: number; rsiEntryMin: number; regime: Regime | null | undefined; weightOf?: (name: string) => number }): ScoreBreakdown {
  const weightOf = opts.weightOf ?? signalWeights();
  const weights = signals.map(s => weightOf(s.name));
  const total = weights.reduce((t, w) => t + w, 0);
  const shares = signals.map((s, i) => ({
    name: s.name, score: s.score, weight: parseFloat(weights[i].toFixed(3)),
    contribution: parseFloat((total > 0 ? s.score * weights[i] / total : s.score / signals.length).toFixed(3)),
    learned: /^Learned:/i.test(s.name), detail: s.detail,
  }));
  const composite = signals.length ? signalTally(signals).composite : null;
  const regime = opts.regime ?? null;
  return {
    signals: shares, totalWeight: parseFloat(total.toFixed(3)), composite,
    compositeMin: opts.compositeMin, rsiEntryMin: opts.rsiEntryMin, regime,
    minimumLabel: `${signed(opts.compositeMin)} (${regime ? REGIME_NAMES[regime] : 'base setting, no market regime read yet'})`,
    meetsMinimum: composite == null ? null : composite >= opts.compositeMin,
  };
}

export type StepResult = 'pass' | 'fail' | 'not_checked';
export interface DecisionStep { step: number; title: string; result: StepResult; text: string }

/** The trader's latest decision on the stock, as `latestDecisionPerSymbol` returns it. */
export interface LatestDecision {
  decision: { at: string; kind: string; decision: string; reason: string; basis?: Record<string, any>; executed?: boolean; orderStatus?: string } | null;
  stillStands?: boolean;
  changedSince?: string;
  note?: string;
}

export interface DecisionPath {
  /** One plain sentence: where it stopped. */
  summary: string;
  steps: DecisionStep[];
  breakdown: ScoreBreakdown;
  latestDecision: LatestDecision | null;
}

/** "14:02 ET" today, "Dec 3, 14:02 ET" on an earlier day. */
export function etTimeLabel(iso: string, now: Date = new Date()): string {
  const at = new Date(iso);
  if (!Number.isFinite(at.getTime())) return iso;
  const tz = 'America/New_York';
  const day = (d: Date) => d.toLocaleDateString('en-US', { timeZone: tz });
  const time = at.toLocaleTimeString('en-US', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  return day(at) === day(now) ? `${time} ET` : `${at.toLocaleDateString('en-US', { timeZone: tz, month: 'short', day: 'numeric' })}, ${time} ET`;
}

const rule = (r: string) => r.replace(/_/g, ' ');
const ACTED: Record<string, { words: string; ok: boolean }> = {
  buy: { words: 'bought it', ok: true }, entry: { words: 'bought it', ok: true },
  keep: { words: 'kept holding it', ok: true }, hold: { words: 'kept holding it', ok: true },
  wait: { words: 'chose to wait on it', ok: false }, skip: { words: 'skipped it', ok: false },
  reduce: { words: 'reduced it', ok: false }, exit: { words: 'sold it', ok: false },
  veto: { words: 'tried to trade it but a safety rule refused', ok: false }, rejected: { words: 'had its order rejected', ok: false },
};
const decisionWords = (d: string) => ACTED[d] ?? { words: `recorded "${d}"`, ok: false };
/**
 * Journal kinds that are a buy/skip/hold/sell decision on a stock (or its outcome). Step 6 reads only
 * these, so machine bookkeeping such as the guard's trailing-stop `adjustment` never hides the
 * trader's own latest decision.
 */
export const DECISION_PATH_KINDS = ['entry', 'exit', 'hold', 'skip', 'veto', 'rejected'];
/** Order statuses meaning "sent but not filled yet" (the open list in orders.ts, plus broker words). */
const OPEN_ORDER = /^(pending|approved|executing|submitted|partial|unknown|accepted|new|held)/i;

/**
 * PURE. The six steps from signals to the trader's decision, each with ✓ (pass), ✗ (fail) or
 * not checked, and the numbers it saw. `riskFit` is the trader's last scan row's risk fit;
 * `plan` the latest entry plan the trader ran (reward:risk is only known from a plan).
 */
export function decisionPath(input: {
  symbol: string;
  breakdown: ScoreBreakdown;
  rsi: number | null;
  reversal: ReversalFilter | null;
  notScored?: string | null;
  riskFit?: { allowed?: boolean; maxQty?: number; blockedBy?: string[]; at?: string } | null;
  plan?: { allowed?: boolean; maxQty?: number; rewardRisk?: number | null; refusals?: string[]; at?: string } | null;
  minRewardRisk?: number | null;
  quote: { price: number | null; source: 'tick' | 'close' | null; stale: boolean; staleReason?: string | null; note?: string | null };
  latestDecision?: LatestDecision | null;
  now?: Date;
}): DecisionPath {
  const b = input.breakdown, now = input.now ?? new Date();
  const steps: DecisionStep[] = [];
  const add = (title: string, result: StepResult, text: string) => { steps.push({ step: steps.length + 1, title, result, text }); };
  const where = b.regime ? `in ${REGIME_NAMES[b.regime]}` : 'by the base setting (no market regime read yet)';

  // 1. Signals
  if (!b.signals.length) add('Signals', 'not_checked', `Not scored: ${input.notScored ?? 'not enough daily price history for the signals'}.`);
  else {
    const parts = b.signals.map(s => `${s.name}${s.learned ? ' (learned)' : ''} ${signed(s.score)} × weight ${s.weight.toFixed(2)} → ${signed(s.contribution, 3)}`);
    add('Signals', 'pass', `${parts.join('; ')}. Each share is score × weight ÷ total weight ${b.totalWeight.toFixed(2)}; together they make the Score ${signed(b.composite!)}.`);
  }

  // 2. Score and RSI against today's minimum
  let scoreFail: string | null = null;
  if (b.composite == null) add('Score vs today\'s minimum', 'not_checked', `No Score, so the minimum ${b.minimumLabel} could not be checked.`);
  else {
    const scoreOk = b.composite >= b.compositeMin;
    const scoreText = `Score ${signed(b.composite)} ${scoreOk ? '≥' : '<'} ${signed(b.compositeMin)} needed ${where}`;
    let rsiText = 'RSI (momentum gauge, 0–100) not known', rsiOk: boolean | null = null;
    if (input.rsi != null) { rsiOk = input.rsi >= b.rsiEntryMin; rsiText = `RSI (momentum gauge, 0–100) ${input.rsi.toFixed(0)} ${rsiOk ? '≥' : '<'} ${b.rsiEntryMin} needed`; }
    if (!scoreOk) scoreFail = scoreText;
    else if (rsiOk === false) scoreFail = rsiText;
    add('Score vs today\'s minimum', scoreOk && rsiOk !== false ? 'pass' : 'fail', `${scoreText}; ${rsiText}.`);
  }

  // 3. Chase filter
  const r = input.reversal;
  let chasing = false;
  if (!r || r.oneMonthReturnPct == null) add('Chase filter', 'not_checked', `Not checked${r ? `: ${r.detail}` : ': no price history'}.`);
  else {
    chasing = r.chasing;
    const size = r.sizeBucket === 'unknown' ? 'company size unknown' : `${r.sizeBucket} company`;
    add('Chase filter', chasing ? 'fail' : 'pass', chasing
      ? `Up ${signed(r.oneMonthReturnPct, 1)}% in a month, above the +${r.chaseThresholdPct}% limit (${size}): it has already run, a reason to skip or wait for a pullback.`
      : `${signed(r.oneMonthReturnPct, 1)}% in a month, under the +${r.chaseThresholdPct}% chase limit (${size}).`);
  }

  // 4. Risk and plan
  const rr = (v: number | null | undefined) => v == null ? 'reward:risk not set' : `reward:risk ${v.toFixed(2)}${input.minRewardRisk != null ? ` ${v + 1e-10 >= input.minRewardRisk ? '≥' : '<'} ${input.minRewardRisk} minimum` : ''}`;
  let riskFail: string | null = null;
  if (input.plan) {
    const p = input.plan, blocked = p.refusals?.length ? `; blocked by: ${p.refusals.map(rule).join(', ')}` : '';
    if (!p.allowed) riskFail = p.refusals?.length ? p.refusals.map(rule).join(', ') : 'the entry plan was refused';
    add('Risk and plan', p.allowed ? 'pass' : 'fail', `Entry plan${p.at ? ` at ${etTimeLabel(p.at, now)}` : ''}: ${p.allowed ? `allowed, up to ${p.maxQty ?? 0} shares` : 'not allowed'}, ${rr(p.rewardRisk)}${blocked}.`);
  } else if (input.riskFit) {
    const f = input.riskFit, blocked = f.blockedBy?.length ? `; blocked by: ${f.blockedBy.map(rule).join(', ')}` : '';
    if (!f.allowed) riskFail = f.blockedBy?.length ? f.blockedBy.map(rule).join(', ') : 'it does not fit the risk budget';
    add('Risk and plan', f.allowed ? 'pass' : 'fail', `Risk check in the trader's last scan${f.at ? ` (${etTimeLabel(f.at, now)})` : ''}: ${f.allowed ? `fits, up to ${f.maxQty ?? 0} shares` : 'does not fit'}${blocked}. Reward:risk is only checked when the trader runs an entry plan${input.minRewardRisk != null ? ` (minimum ${input.minRewardRisk})` : ''}.`);
  } else add('Risk and plan', 'not_checked', `The trader has not run a risk check or entry plan on this stock recently${input.minRewardRisk != null ? ` (reward:risk minimum ${input.minRewardRisk})` : ''}.`);

  // 5. Price / quote
  const q = input.quote, note = q.note ? ` ${q.note}` : '';
  let quoteFail: string | null = null;
  if (q.price == null || q.source == null) add('Price and quote', 'not_checked', `No price is known.${note}`);
  else if (q.stale) { quoteFail = 'the price is stale'; add('Price and quote', 'fail', `Price ${q.price.toFixed(2)} is stale${q.staleReason ? `: ${q.staleReason}` : ''}; an entry needs a fresh quote.${note}`); }
  else if (q.source === 'close') add('Price and quote', 'not_checked', `Only the last daily close (${q.price.toFixed(2)}) is known, no live quote; an entry needs a fresh quote.${note}`);
  else add('Price and quote', 'pass', `Fresh price ${q.price.toFixed(2)} from the last engine check.${note}`);

  // 6. The trader's own judgement, with its whole reason
  const d = input.latestDecision?.decision ?? null;
  let decisionText: string;
  if (!d) {
    decisionText = `no decision recorded by the trader for ${input.symbol}`;
    add('The trader\'s decision', 'not_checked', `No decision recorded for ${input.symbol}.`);
  } else {
    // An entry or exit whose order never filled (expired, cancelled, failed) did not buy or sell anything.
    // An order still in flight (pending, approved, executing, submitted, partial, unknown) is not a fill either, but has not failed yet.
    const unfilled = (d.kind === 'entry' || d.kind === 'exit') && d.executed === false;
    const verb = d.kind === 'entry' ? 'buy' : 'sell';
    const open = OPEN_ORDER.test(d.orderStatus ?? '');
    const w = !unfilled ? decisionWords(d.decision)
      : open ? { words: `sent an order to ${verb} it that has not filled yet (${d.orderStatus})`, ok: false }
      : { words: `tried to ${verb} it but the order did not fill (${d.orderStatus ?? 'no fill recorded'})`, ok: false };
    const when = etTimeLabel(d.at, now);
    const stands = input.latestDecision?.stillStands ? 'This decision still stands.' : `No longer stands${input.latestDecision?.changedSince ? `: ${input.latestDecision.changedSince}` : ''}.`;
    decisionText = `the trader ${w.words} at ${when}: ${d.reason}`;
    const stop = /[.!?]$/.test(d.reason.trim()) ? '' : '.';
    add('The trader\'s decision', w.ok ? 'pass' : 'fail', `${w.words.charAt(0).toUpperCase() + w.words.slice(1)} at ${when}: ${d.reason}${stop} ${stands}`);
  }

  let summary: string;
  const end = /[.!?]$/.test(decisionText.trim()) ? '' : '.';
  if (b.composite == null) summary = `Not scored yet, so the trader is not offered it as a buy; ${decisionText}${end}`;
  else if (scoreFail) summary = `Stops at the Score check (${scoreFail}); ${decisionText}${end}`;
  else {
    const buts = [chasing && 'it has already run too far to chase', riskFail && `the risk check blocks it (${riskFail})`, quoteFail].filter(Boolean);
    summary = `Passes the signal checks${buts.length ? `, but ${buts.join(' and ')}` : ''}; ${decisionText}${end}`;
  }
  return { summary, steps, breakdown: b, latestDecision: input.latestDecision ?? null };
}
