/**
 * Grading the trader's skips (T-129). The trader passed on 210 candidates in 10 sessions and
 * nothing checked whether passing was right. For every skip/wait that came with an entry plan
 * (entry, stop, target in the journal row), this replays the daily bars after the decision and
 * says what that plan WOULD have done: target first, stop first, or neither within N sessions
 * (then marked to the last close). The trades actually taken are put through the same replay,
 * so the two can be compared on one measure, plus their real result from fills.
 *
 * Everything here about skips is hypothetical: no order was placed, so there is no fill.
 */
import { collectBars } from '../collect/barSource';
import { isUsable } from '../collect/types';
import { etNow } from '../core/time';
import { canonicalSymbol } from '../core/symbols';
import { readDecisions, readDecision } from '../journal/journal';
import { readEvidence } from '../journal/evidence';
import type { DecisionRecord } from '../journal/types';
import type { Bar } from '../core/types';
import { computeOutcomes, type TradeOutcome } from './ledger';
import { adjustedReferencePrice } from './decisionFollowup';
import { themesOf } from './decisionReview';

export const DEFAULT_PLAN_HORIZON = 20;
/** Below this many graded plans in a group the numbers are not evidence (same bar as the learning layer). */
export const PLAN_EVIDENCE_MIN = 20;

export type PlanResult = 'target_first' | 'stop_first' | 'neither_marked' | 'still_open' | 'no_data';
export interface PlanGrade {
  result: PlanResult;
  /** Sessions after the decision day until the plan resolved (or the horizon). */
  sessions: number;
  exitPrice: number | null;
  exitAt: string | null;
  /** Gain in units of the plan's risk (entry − stop), before costs. */
  grossR: number | null;
  /** grossR minus the assumed round-trip cost in R; null when the cost is unknown. */
  rAfterCost: number | null;
  assumedRoundTripCostBps: number | null;
  /** True when a bar touched both stop and target: counted as the stop (conservative). */
  bothInOneBar: boolean;
}

/**
 * Pure: replay one long plan on daily bars, starting with the first session AFTER `at`'s ET day.
 * A bar that reaches the stop is a stop even if it also reaches the target (the order inside a
 * daily bar is unknown, so assume the worse). A gap below the stop fills at the open. If neither
 * level is hit within `horizon` sessions the plan is marked to that session's close; with fewer
 * sessions available it is still open.
 */
export function gradePlan(plan: { entry: number; stop: number; target: number }, at: string, bars: Bar[],
  horizon = DEFAULT_PLAN_HORIZON, costBps: number | null = null): PlanGrade {
  const { entry, stop, target } = plan;
  const none: PlanGrade = { result: 'no_data', sessions: 0, exitPrice: null, exitAt: null, grossR: null, rAfterCost: null, assumedRoundTripCostBps: costBps, bothInOneBar: false };
  if (![entry, stop, target].every(Number.isFinite) || !(stop > 0 && stop < entry && target > entry)) return none;
  const day = etNow(new Date(at)).date;
  // A cached range that starts after the decision cannot say what happened next.
  if (!bars.some(b => b.t.slice(0, 10) <= day)) return none;
  const after = bars.filter(b => b.t.slice(0, 10) > day).slice(0, horizon);
  const risk = entry - stop;
  const finish = (result: PlanResult, exitPrice: number | null, i: number, both = false): PlanGrade => {
    const grossR = exitPrice == null ? null : (exitPrice - entry) / risk;
    const costR = costBps == null ? null : (entry * costBps / 10000) / risk;
    return { result, sessions: i, exitPrice, exitAt: i > 0 ? after[i - 1].t : null, grossR,
      rAfterCost: grossR == null || costR == null ? null : grossR - costR, assumedRoundTripCostBps: costBps, bothInOneBar: both };
  };
  for (let i = 0; i < after.length; i++) {
    const b = after[i];
    const hitStop = b.l <= stop, hitTarget = b.h >= target;
    if (hitStop) return finish('stop_first', Number.isFinite(b.o) && b.o < stop ? b.o : stop, i + 1, hitTarget);
    if (hitTarget) return finish('target_first', target, i + 1);
  }
  if (after.length < horizon) return { ...finish('still_open', null, after.length), exitAt: after.at(-1)?.t ?? null };
  return finish('neither_marked', after.at(-1)!.c, after.length);
}

export interface PlanRow {
  kind: 'skipped' | 'taken';
  symbol: string;
  at: string;
  decisionId: string | null;
  reason: string;
  reasonGroups: string[];
  plan: { entry: number; stop: number; target: number; plannedRewardRisk: number };
  /** Levels were rebased through the decision-time daily close to split-adjusted bar units. */
  rebased: boolean;
  grade: PlanGrade;
  /** Taken trades only: the real round trip from fills, in R of the planned stop. */
  actual?: { entryPrice: number; exitPrice: number; exitAt: string; r: number } | null;
  historyError: string | null;
}

/** Extra reason groups the decision review's themes don't name. First the review's own themes are used. */
const EXTRA_GROUPS: Array<[string, RegExp]> = [
  ['spread wide', /\bspread\b/i],
  ['stale data', /\bstale\b|\bold (quote|price|data)\b|\bdelayed\b/i],
  ['below gate', /\bgate\b|\bbelow (the )?(threshold|minimum|min|cutoff)\b|\bcomposite\b.{0,20}\bbelow\b/i],
];
export function reasonGroups(reason: string): string[] {
  const groups = [...themesOf(reason), ...EXTRA_GROUPS.filter(([, re]) => re.test(reason)).map(([n]) => n)];
  return groups.length ? groups : ['no theme match'];
}

function snapshotOf(ids: string[] | undefined) {
  const id = ids?.find(i => readEvidence(i)?.tool === 'get_position_review');
  return id ? readEvidence(id) : undefined;
}

/** Levels in the same (split-adjusted) units as the bars, when the decision-time close lets us rebase. */
function rebase(plan: { entry: number; stop: number; target: number }, snapshot: ReturnType<typeof readEvidence>, bars: Bar[]) {
  const adjusted = adjustedReferencePrice(plan.entry, snapshot?.data?.metrics?.lastClose, bars);
  if (adjusted == null) return { plan, rebased: false };
  const k = adjusted / plan.entry;
  return { plan: { entry: plan.entry * k, stop: plan.stop * k, target: plan.target * k }, rebased: Math.abs(k - 1) > 1e-9 };
}

export interface PlanStats {
  count: number; graded: number; targetFirst: number; stopFirst: number; neitherMarked: number; stillOpen: number; noData: number;
  /** Share of graded plans with R above 0 (after cost where the cost is known). */
  winRate: number | null;
  avgGrossR: number | null;
  avgRAfterCost: number | null;
  costKnown: number;
  evidence: string;
}

function stats(grades: PlanGrade[]): PlanStats {
  const graded = grades.filter(g => g.grossR != null);
  const avg = (xs: number[]) => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
  const net = graded.filter(g => g.rAfterCost != null).map(g => g.rAfterCost!);
  const n = (r: PlanResult) => grades.filter(g => g.result === r).length;
  return { count: grades.length, graded: graded.length, targetFirst: n('target_first'), stopFirst: n('stop_first'), neitherMarked: n('neither_marked'),
    stillOpen: n('still_open'), noData: n('no_data'),
    winRate: graded.length ? graded.filter(g => (g.rAfterCost ?? g.grossR!) > 0).length / graded.length : null,
    avgGrossR: avg(graded.map(g => g.grossR!)), avgRAfterCost: avg(net), costKnown: net.length,
    evidence: graded.length >= PLAN_EVIDENCE_MIN ? `${graded.length} graded plans: enough to look at, still not proof.`
      : `Only ${graded.length} graded plans: not evidence (fewer than about ${PLAN_EVIDENCE_MIN}); a few results can point either way by luck.` };
}

/** Pure: the summary over graded rows. */
export function summarisePlanRows(rows: PlanRow[]) {
  const skipped = rows.filter(r => r.kind === 'skipped'), taken = rows.filter(r => r.kind === 'taken');
  const groups = [...new Set(skipped.flatMap(r => r.reasonGroups))].sort();
  const actual = taken.map(r => r.actual).filter((a): a is NonNullable<typeof a> => a != null);
  return {
    skippedWithPlan: stats(skipped.map(r => r.grade)),
    taken: { planReplay: stats(taken.map(r => r.grade)),
      actualFromFills: { count: actual.length, winRate: actual.length ? actual.filter(a => a.r > 0).length / actual.length : null,
        avgR: actual.length ? actual.reduce((s, a) => s + a.r, 0) / actual.length : null } },
    skippedByReason: groups.map(group => ({ group, ...stats(skipped.filter(r => r.reasonGroups.includes(group)).map(r => r.grade)) }))
      .sort((a, b) => b.count - a.count || a.group.localeCompare(b.group)),
  };
}

const planOf = (entry: number | null | undefined, stop: number | null | undefined, target: number | null | undefined) =>
  entry != null && stop != null && target != null && Number.isFinite(entry) && Number.isFinite(stop) && Number.isFinite(target) && stop > 0 && stop < entry && target > entry
    ? { entry, stop, target } : null;

export interface PlanOutcomeOptions { symbol?: string; days?: number; horizon?: number; roundTripCostBps?: number; limit?: number }

/**
 * Every skip/wait with a plan in the window (one per symbol per ET day, the first; repeats of the
 * same pass a few minutes apart are one decision), and every closed round trip whose entry had a
 * stop and target, graded on the same replay.
 */
export async function planOutcomes(opts: PlanOutcomeOptions = {}) {
  const days = opts.days ?? 90, horizon = opts.horizon ?? DEFAULT_PLAN_HORIZON, limit = opts.limit ?? 20;
  const since = Date.now() - days * 86400000, key = opts.symbol ? canonicalSymbol(opts.symbol) : null;
  const seen = new Set<string>();
  const skips = readDecisions({ filter: r => r.kind === 'skip' && !!r.symbol && Date.parse(r.at) >= since && (!key || canonicalSymbol(r.symbol) === key) })
    .sort((a, b) => a.at.localeCompare(b.at))
    .filter(r => planOf(r.intendedPrice, r.intendedStop, r.intendedTarget))
    .filter(r => { const k = canonicalSymbol(r.symbol!) + '|' + etNow(new Date(r.at)).date; if (seen.has(k)) return false; seen.add(k); return true; });
  const trips = computeOutcomes({ symbol: opts.symbol, since: new Date(since) })
    .filter(t => !t.unexplained && planOf(t.entryPrice, t.intendedStop, t.intendedTarget));

  const symbols = [...new Set([...skips.map(r => r.symbol!), ...trips.map(t => t.symbol)])];
  const histories = new Map(await Promise.all(symbols.map(async (s): Promise<[string, { bars: Bar[]; error: string | null }]> => {
    try { const bars = await collectBars(s, 420, '1Day', undefined, 'split'); return [s, isUsable(bars) ? { bars: bars.value, error: null } : { bars: [], error: 'Fresh history unavailable' }]; }
    catch (err: any) { return [s, { bars: [], error: err.message }]; }
  })));

  const skipRow = (r: DecisionRecord): PlanRow => {
    const raw = planOf(r.intendedPrice, r.intendedStop, r.intendedTarget)!, h = histories.get(r.symbol!)!, snapshot = snapshotOf(r.observationIds);
    const { plan, rebased } = rebase(raw, snapshot, h.bars);
    const cost = opts.roundTripCostBps ?? snapshot?.data?.liquidity?.spreadBps ?? null;
    return { kind: 'skipped', symbol: r.symbol!, at: r.at, decisionId: r.id, reason: r.rationale ?? '', reasonGroups: reasonGroups(r.rationale ?? ''),
      plan: { ...plan, plannedRewardRisk: (plan.target - plan.entry) / (plan.entry - plan.stop) }, rebased,
      grade: gradePlan(plan, r.at, h.bars, horizon, cost), historyError: h.error };
  };
  const tradeRow = (t: TradeOutcome): PlanRow => {
    const plan = planOf(t.entryPrice, t.intendedStop, t.intendedTarget)!, h = histories.get(t.symbol)!;
    const entry = t.entryDecisionId ? readDecision(t.entryDecisionId) : undefined, snapshot = snapshotOf(entry?.observationIds);
    const cost = opts.roundTripCostBps ?? snapshot?.data?.liquidity?.spreadBps ?? null;
    return { kind: 'taken', symbol: t.symbol, at: t.entryAt, decisionId: t.entryDecisionId, reason: t.entryRationale ?? '', reasonGroups: [],
      plan: { ...plan, plannedRewardRisk: (plan.target - plan.entry) / (plan.entry - plan.stop) }, rebased: false,
      // Fill prices are the units of the day; the replay assumes no split since the entry.
      grade: gradePlan(plan, t.entryAt, h.bars, horizon, cost),
      actual: { entryPrice: t.entryPrice, exitPrice: t.exitPrice, exitAt: t.exitAt, r: (t.exitPrice - t.entryPrice) / (t.entryPrice - plan.stop) },
      historyError: h.error };
  };
  const rows = [...skips.map(skipRow), ...trips.map(tradeRow)].sort((a, b) => b.at.localeCompare(a.at));
  return {
    source: 'derived', hypothetical: true, horizonSessions: horizon,
    summary: summarisePlanRows(rows),
    rows: rows.slice(0, limit), rowsShown: Math.min(limit, rows.length), rowsTotal: rows.length,
    caveats: [
      'HYPOTHETICAL: a skipped plan was never placed, so its outcome is what the plan would have done on daily bars, not a fill.',
      `Replay starts with the session after the decision day. Target first = +R, stop first = about −1R (worse on a gap down: filled at the open). A bar touching both is counted as the stop. Neither within ${horizon} sessions = marked to that close; fewer sessions so far = still open (not graded).`,
      'R = gain divided by the plan\'s risk (entry − stop). After-cost R subtracts the assumed round-trip cost (roundTripCostBps, else the spread seen at the decision); null when no cost is known. Fees, slippage and later decisions are left out.',
      'Skips are counted once per symbol per day (the first). A skip can sit in several reason groups; groups come from the decision review\'s reason themes plus spread / stale / below gate.',
      'Taken trades: planReplay grades the planned stop/target from the fill price with the same rules; actualFromFills is the real round trip in R of the planned stop, before costs other than what is in the fill prices.',
      `With fewer than about ${PLAN_EVIDENCE_MIN} graded plans in a group the numbers are not evidence. Skipped and taken plans differ in timing and selection, so the comparison is descriptive, not causal.`,
    ],
  };
}
