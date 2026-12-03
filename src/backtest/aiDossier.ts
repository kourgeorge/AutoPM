/**
 * L1.5 — the per-day, point-in-time-safe snapshot handed to the AI decision-maker.
 *
 * Same no-lookahead discipline as `engine.ts`'s own day loop: every field here is derived from
 * bars sliced to `<= day t`, never from `Date.now()` or a live call. The caller (`engine.ts`)
 * passes already-sliced windows so that discipline has exactly one place to be enforced, not
 * one per field builder here.
 *
 * Position size is deliberately absent from `OpenPositionDossier` — sizing stays mechanical,
 * so the AI never sees or controls share quantity, only timing and its own stop/take-profit.
 *
 * `signals` carries the same five named, individually-scored `SignalScore[]` the live bot's
 * `get_signals`/`get_watchlist_scan` tools expose (per TRADER.md's SIGNAL EVIDENCE rules) — this
 * used to be reduced away to just `composite`/`signalSummary` before reaching the AI, which gave
 * the backtest AI strictly less resolution than the live bot actually has. Kept alongside the
 * reduced fields rather than replacing them, since the composite/tally line is still a useful
 * quick-glance summary on top of the detail.
 */

import type { Bar } from '../core/types';
import type { Policy } from '../policy/types';
import { atr } from '../strategy/indicators';
import { weightedComposite, type SignalScore } from '../strategy/signals';
import { liveSignalSetup, scoreAll, signalsIn, signalWeights, type SignalSetup } from '../signals/registry';

export interface OpenPositionDossier {
  symbol: string;
  entryPrice: number;
  currentPrice: number;
  holdingDays: number;
  unrealizedPnLPct: number;
  currentStop: number;
  currentTakeProfit: number | null;
  signals: SignalScore[];
  signalSummary: string;
  composite: number | null;
}

export interface CandidateDossier {
  symbol: string;
  price: number;
  atr: number;
  signals: SignalScore[];
  signalSummary: string;
  composite: number | null;
}

export interface DailyDossier {
  date: string;
  equity: number;
  cash: number;
  openSlotsRemaining: number;
  dayLossState: 'ok' | 'breached' | 'unmeasurable';
  positions: OpenPositionDossier[];
  candidates: CandidateDossier[];
}

export interface OpenPositionInput {
  symbol: string;
  entryPrice: number;
  entryAt: string;
  stop: number;
  takeProfit: number | null;
  /** Bars sliced to <= day t for this symbol — the caller enforces no-lookahead. */
  windowBars: Bar[];
}

export interface CandidateInput {
  symbol: string;
  /** Bars sliced to <= day t for this symbol — the caller enforces no-lookahead. */
  windowBars: Bar[];
}

export interface BuildDailyDossierParams {
  date: string;
  equity: number;
  cash: number;
  maxPositions: number;
  dayLossState: 'ok' | 'breached' | 'unmeasurable';
  policy: Policy;
  positions: OpenPositionInput[];
  candidates: CandidateInput[];
  /**
   * The run's signal set (weights + learned signals), so the AI mode scores with the same set
   * as the rest of the run instead of whatever the live files hold today. Left out = a copy of
   * the live set, read once for this day.
   */
  setup?: SignalSetup;
}

interface ScoredWindow { signals: SignalScore[]; signalSummary: string; composite: number | null }

/**
 * The trend family scored with an explicit set: same signals, weighted composite and summary
 * wording as `computeSignals`/`signalTally`/`signalSummary`, but never the live files.
 */
export function scoreWithSetup(bars: Bar[], policy: Policy, setup: SignalSetup): ScoredWindow {
  const signals = scoreAll(signalsIn('trend', { setup }), bars, policy);
  const weight = signalWeights(setup);
  const composite = weightedComposite(signals.map(s => s.score), signals.map(s => weight(s.name)));
  let bullish = 0, bearish = 0, neutral = 0;
  for (const s of signals) {
    if (s.score > 0.1) bullish++;
    else if (s.score < -0.1) bearish++;
    else neutral++;
  }
  const parts: string[] = [];
  if (bullish > 0) parts.push(`${bullish}/${signals.length} bullish`);
  if (neutral > 0) parts.push(`${neutral} neutral`);
  if (bearish > 0) parts.push(`${bearish} bearish`);
  const lean = parts.join(', ');
  const signalSummary = composite === null ? lean : `composite ${composite >= 0 ? '+' : ''}${composite.toFixed(2)}${lean ? ` - ${lean}` : ''}`;
  return { signals, signalSummary, composite };
}

/** One line naming the signal set a run scored with, for reports. */
export function describeSignalSetup(setup: SignalSetup): string {
  const weights = Object.entries(setup.weights).filter(([, w]) => typeof w === 'number' && Number.isFinite(w));
  const learned = setup.learned.map(s => s.name);
  if (weights.length === 0 && learned.length === 0) return 'learning off (every weight 1, no learned signals)';
  const w = weights.length ? weights.map(([n, v]) => `${n} ${v}`).join(', ') : 'all 1';
  return `weights: ${w}; learned signals: ${learned.length ? learned.join(', ') : 'none'}`;
}

function holdingDaysBetween(entryAt: string, date: string): number {
  return Math.round((Date.parse(date) - Date.parse(entryAt)) / 86_400_000);
}

export function buildDailyDossier(params: BuildDailyDossierParams): DailyDossier {
  const { date, equity, cash, maxPositions, dayLossState, policy, positions, candidates } = params;
  const setup = params.setup ?? liveSignalSetup();

  const positionDossiers: OpenPositionDossier[] = positions.map(p => {
    const { signals, signalSummary, composite } = scoreWithSetup(p.windowBars, policy, setup);
    const currentPrice = p.windowBars[p.windowBars.length - 1].c;
    return {
      symbol: p.symbol,
      entryPrice: p.entryPrice,
      currentPrice,
      holdingDays: holdingDaysBetween(p.entryAt, date),
      unrealizedPnLPct: ((currentPrice - p.entryPrice) / p.entryPrice) * 100,
      currentStop: p.stop,
      currentTakeProfit: p.takeProfit,
      signals,
      signalSummary,
      composite,
    };
  });

  const candidateDossiers: CandidateDossier[] = [];
  for (const c of candidates) {
    if (c.windowBars.length < policy.strategy.minBars) continue;
    const { signals, signalSummary, composite } = scoreWithSetup(c.windowBars, policy, setup);
    const atrSeries = atr(c.windowBars, policy.strategy.atrPeriod);
    if (atrSeries.length === 0) continue;
    candidateDossiers.push({
      symbol: c.symbol,
      price: c.windowBars[c.windowBars.length - 1].c,
      atr: atrSeries[atrSeries.length - 1],
      signals,
      signalSummary,
      composite,
    });
  }

  return {
    date,
    equity,
    cash,
    openSlotsRemaining: Math.max(0, maxPositions - positions.length),
    dayLossState,
    positions: positionDossiers,
    candidates: candidateDossiers,
  };
}
