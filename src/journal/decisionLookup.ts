import { canonicalSymbol } from '../core/symbols';
import { getLastTick } from '../features/lastTick';
import { readDecisionsNewestFirst } from './journal';
import { composite, decisionPrice, recordStanding, scanRowInRequest, standingHistory, type Basis } from './reviewDecisions';
import type { DecisionRecord } from './types';

/**
 * The trader's decisions one by one, for someone asking "why did you not buy X" or "explain the
 * last 10 skips" (the assistant). Before 2026-12-03 the only ways in were a get_journal page of
 * full records or get_decision_review's whole-window summary (~70k characters for 10 sessions),
 * and the assistant ended up guessing from scan numbers instead of reading the recorded reasons.
 *
 * Each item carries the trader's whole reason (never shortened) and the numbers the decision was
 * based on when it was recorded: price, the scan's composite / riskAdjustedScore the trader read
 * in that same request, and the entry plan (allowed, shares, reward:risk, refusals) if one ran.
 */

const drop = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v != null));

/** The numbers a decision was based on when it was recorded; fields that were not known are left out. */
export function decisionBasis(r: DecisionRecord): Record<string, unknown> {
  const scan = r.requestId && r.symbol ? scanRowInRequest(r.requestId, r.symbol, r.at) : null;
  const plan = r.entryPlan ? drop({ allowed: r.entryPlan.allowed, maxQty: r.entryPlan.maxQty, rewardRisk: r.entryPlan.rewardRisk,
    refusals: r.entryPlan.refusals?.length ? r.entryPlan.refusals : null }) : null;
  return drop({
    // The standing check's price rule first. fillPrice and the scan's price only fill in the
    // number shown to a reader (an entry known only by its fill, a skip saved with no price);
    // the standing check does not measure from them.
    price: decisionPrice(r) ?? r.fillPrice ?? scan?.price ?? null,
    composite: scan ? composite(scan) : null,
    riskAdjustedScore: scan?.riskAdjustedScore ?? null,
    stop: r.intendedStop ?? null,
    target: r.intendedTarget ?? null,
    plan,
    vetoRule: r.vetoRule ?? null,
    venueMessage: r.venueMessage ?? null,
  });
}

/** One decision as a reader needs it: when, which stock, what, why (whole), and its numbers. */
export function decisionItem(r: DecisionRecord): Record<string, unknown> {
  const basis = decisionBasis(r);
  return { at: r.at, symbol: r.symbol, kind: r.kind, decision: r.reviewDecision ?? r.kind, actor: r.actor,
    reason: r.rationale, ...(Object.keys(basis).length ? { basis } : {}), id: r.id };
}

/** The stock's numbers now, from the last tick: price, ATR, and the trend composite when the tick has it. */
function currentBasis(symbol: string): Basis {
  const tick = getLastTick();
  const key = canonicalSymbol(symbol);
  const find = <T extends { symbol: string }>(m: Record<string, T> | undefined) => Object.values(m ?? {}).find(v => canonicalSymbol(v.symbol) === key);
  const w = find(tick?.watchlist), p = find(tick?.positions);
  if (w && !w.stale) return { symbol, price: w.price, atr: w.atr };
  if (p && !p.stale) return { symbol, price: p.price, atr: p.atr, composite: p.trendComposite ?? null };
  return { symbol, price: null };
}

/**
 * Each symbol's latest journalled decision (of `kinds`, when given), whether it still stands or
 * what changed since (the trader's own standing rules: a new trading day, more than 4 hours, a
 * price move past 1 ATR / 2%, news, a research verdict, an earnings date change), or an explicit
 * `decision: null` with a note when nothing was ever recorded for it.
 */
export function latestDecisionPerSymbol(symbols: string[], opts: { kinds?: string[] | null; now?: Date } = {}): Array<Record<string, unknown>> {
  const wanted = [...new Map(symbols.map(s => [canonicalSymbol(s), s.trim().toUpperCase()])).entries()];
  const latest = new Map<string, DecisionRecord>();
  const keys = new Set(wanted.map(([k]) => k));
  for (const r of readDecisionsNewestFirst()) {
    if (latest.size === keys.size) break;
    if (r.symbol == null || (opts.kinds && !opts.kinds.includes(r.kind))) continue;
    const k = canonicalSymbol(r.symbol);
    if (keys.has(k) && !latest.has(k)) latest.set(k, r);
  }
  const h = standingHistory(opts.now ?? new Date());
  return wanted.map(([k, symbol]) => {
    const r = latest.get(k);
    if (!r) return { symbol, decision: null, note: `No decision recorded for ${symbol}${opts.kinds ? ` of kind ${opts.kinds.join('/')}` : ''}.` };
    const check = recordStanding(h, r, currentBasis(r.symbol!));
    return { symbol, decision: decisionItem(r), stillStands: check.changed.length === 0, ...(check.changed.length ? { changedSince: check.summary } : {}) };
  });
}
