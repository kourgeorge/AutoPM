/**
 * The learning loop: measure every signal, re-weight, test new ideas, promote or retire.
 *
 * Runs once per ET weekday after the close (see `startLearning`). Each run:
 *   1. refreshes ten years of split-adjusted daily bars for the watchlist + a fixed universe;
 *   2. measures every built-in and model-written signal (`evaluate.ts`);
 *   3. moves each weight a small step toward what the last two years support;
 *   4. walks each model-written signal through   testing → shadow → active   (or rejected/retired);
 *   5. about once a week, asks the model for up to three new indicators to test.
 *
 * What it may change: signal weights (0..2, at most 0.2 per run) and which model-written
 * signals count. What it may never change: stops, position limits, the daily loss halt, the
 * entry threshold, or anything else in the trading settings — those stay with the operator.
 *
 * Why the tests look the way they do:
 * - The model sees numbers only from the LEARN period (older than two years). The EXAM period
 *   is held back, so passing it means something.
 * - The more ideas are tried, the more will look good by luck, so the exam bar rises with the
 *   number of ideas ever tested (`requiredT`).
 * - Passing the exam earns a SHADOW trial: scored live every day, counting for nothing, until
 *   enough days after its creation show whether it still works on data nobody had seen.
 */
import crypto from 'crypto';
import { readValue, saveValue, saveRecord, appendRecord, readRecords, isEphemeralStorage, transaction } from '../core/storage';
import { agentContext } from '../core/agentContext';
import { createLiveModelProvider } from '../core/modelProvider';
import { logger } from '../core/logger';
import { etDate, etNow } from '../core/time';
import { getPolicy } from '../policy/load';
import type { ToolDefinition } from '../core/types';
import { LEARNING_ETFS, LEARNING_UNIVERSE, loadUniverse } from './history';
import { computeOutcomes, pnlAfterCosts, type TradeOutcome } from '../review/ledger';
import { getCachedRegime } from '../macro/regime';
import { resolveCompositeMin } from '../collect/tickerMetrics';
import { buildUniverse, inEntryGate, joinScored, passShare,rankCorrelation, recentStats, report, requiredT, scoreBuiltIns, scoreScale, scoreSignals, similarity, HORIZON, MIN_STOCKS, type SignalReport, type PeriodStats, type Scored, type Universe } from './evaluate';
import { compileSignal, checkCode, WINDOW } from './sandbox';
import { LEARNED_PREFIX, SandboxedSignal, type ScoreScale } from '../signals/sandboxed';

/** What the live engine reads (see `signals/registry.ts`): promoted signals and when they were set. */
interface LearningLive { at: string; weights: Record<string, number>; active: { id: string; name: string; code: string; idea?: string; scale?: ScoreScale }[] }

export type CandidateStatus = 'testing' | 'rejected' | 'shadow' | 'active' | 'retired';
export interface Candidate {
  id: string; name: string; idea: string; code: string;
  status: CandidateStatus; createdAt: string; liveSince: string;
  /** The day it became active; older records lack it and fall back to `liveSince`. */
  activeSince?: string;
  reason: string; history: { at: string; status: CandidateStatus; reason: string }[];
  report?: SignalReport; maxSimilarity?: { to: string; value: number } | null;
  /**
   * Median and spread of its raw scores over the learning years, saved when it passes the exam
   * (older records get it on their next run). The live composite centres its score with them.
   */
  scale?: ScoreScale | null;
  /**
   * The day an operator rollback sent it from active back to shadow. Its live record then
   * counts only days after this date: it must earn a fresh shadow trial (see `liveStart`).
   */
  vetoedAt?: string;
}
export interface LearningReport {
  at: string; tradingDay: string; stocks: number; firstDay: string; lastDay: string; examStart: string;
  horizonDays: number; ideasTested: number; examBar: number;
  builtIns: SignalReport[]; learned: Candidate[]; weights: Record<string, number>; changes: string[];
}
/** One row per learning run (and per operator rollback), kept for good: why each weight moved. */
export interface LearningRun {
  id: string; type: 'run' | 'rollback'; at: string; tradingDay: string;
  weightsBefore: Record<string, number>; weightsAfter: Record<string, number>;
  active: LearningLive['active'];
  signals: { name: string; ic: number | null; t: number | null; before: number; after: number; reason: string }[];
  changes: string[]; restoredFrom?: string;
}
export interface LearningSettings { enabled: boolean; proposeIdeas: boolean }

const KIND = 'learning-signals', RUNS = 'learning-runs';
const MAX_DRIFT = 0.4, DRIFT_RUNS = 20;   // a weight moves at most 0.4 net over the last 20 runs
const MAX_ACTIVE = 3, MAX_STEP = 0.2, MAX_WEIGHT = 2;
const MIN_T_TO_MOVE = 1.5;   // below this the recent record is too unsure to move a weight
const IC_FULL = 0.03;          // a mean IC of 0.03 on five-day returns is already a strong signal
const SIMILAR = 0.7;           // above this a new idea is a copy of one we have
export const SHADOW_DAYS = 40, SHADOW_MAX_DAYS = 120, ACTIVE_REVIEW_DAYS = 60;
// The shadow trial is decided ONCE, on the first run with SHADOW_DECIDE_DAYS live days, against
// SHADOW_T. Before that a shadow signal can only be retired early (IC <= 0 from SHADOW_DAYS on).
// Why not "promote on the first day from 40 to 120 that t >= 1": looking every day gives luck
// 80 chances, and a simulated no-skill signal passed 31% of the time (17% with a single look).
// One look at day 90 with t >= 1.4 lets a no-skill signal through about 9% of the time (t >= 1
// would still be ~16%, and t on only ~18 independent weeks has fat tails, hence 1.4), while a
// signal with a real IC of 0.05 still passes about 70% of the time. Simulated in
// tests/learning.test.cjs ("shadow trial false-pass rate").
export const SHADOW_DECIDE_DAYS = 90, SHADOW_T = 1.4;
// An active signal is judged (weight and retire check) only on its newest 60 live days since it
// became active. Days after `activeSince` only, because the shadow days are what got it picked;
// the newest 60 only, so a signal that worked for months and then flips is retired within weeks
// instead of needing as many bad days as it once had good ones.
export const ACTIVE_WINDOW_DAYS = 60;
const PROPOSE_EVERY_DAYS = 7, IDEAS_PER_ROUND = 3;
// After an operator rollback, the next ROLLBACK_HOLD_RUNS runs may move a built-in weight only
// toward neutral 1, never away from it. Otherwise the very next run steps straight back toward
// the target the operator just undid, from the same data.
export const ROLLBACK_HOLD_RUNS = 20;

/** The first day an AI-written signal's live record may use: after `liveSince`, and after any veto. */
const liveStart = (c: Candidate): string => c.vetoedAt && c.vetoedAt > c.liveSince ? c.vetoedAt : c.liveSince;

/** How many more runs (this one included) the hold after the newest rollback lasts; 0 when none. */
export function rollbackHoldLeft(past: LearningRun[]): number {
  const last = past.map(r => r.type).lastIndexOf('rollback');
  if (last < 0) return 0;
  const runsSince = past.slice(last + 1).filter(r => r.type === 'run').length;
  return Math.max(0, ROLLBACK_HOLD_RUNS - runsSince);
}

export function learningSettings(): LearningSettings {
  const s = readValue<Partial<LearningSettings>>('learningSettings') ?? {};
  return { enabled: s.enabled !== false, proposeIdeas: s.proposeIdeas !== false };
}
export function saveLearningSettings(s: Partial<LearningSettings>): LearningSettings {
  const next = { ...learningSettings(), ...Object.fromEntries(Object.entries(s).filter(([, v]) => typeof v === 'boolean')) };
  saveValue('learningSettings', next);
  return next;
}
export const learningReport = (): LearningReport | null => readValue<LearningReport>('learningReport') ?? null;
export const candidates = (): Candidate[] => readRecords<Candidate>(KIND);

const round2 = (x: number) => Math.round(x * 100) / 100;
const clamp = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, x));

/** Where the evidence says a weight belongs: 1 is neutral, 2 is strong, 0 is "does not help". */
function targetWeight(r: SignalReport, older: PeriodStats | null = r.periods.learn): { target: number; why: string; fromIC?: boolean } {
  const e = r.periods.exam;
  if (e.meanIC === null || e.tStat === null || e.days < 30) return { target: 1, why: 'too few scored days; neutral 1' };
  // Noise moves nothing: the recent record must be reasonably sure, and the older years
  // (when given) must point the same way. Measured 2026-11-08: every built-in had |t| < 1.1
  // and several flipped sign between periods — re-weighting on that would be chasing luck.
  if (Math.abs(e.tStat) < MIN_T_TO_MOVE) return { target: 1, why: `recent t ${e.tStat} is below ${MIN_T_TO_MOVE}; neutral 1` };
  if (older && (older.meanIC === null || Math.sign(older.meanIC) !== Math.sign(e.meanIC))) return { target: 1, why: `older years (IC ${older.meanIC}) disagree with recent IC ${e.meanIC}; neutral 1` };
  const confidence = Math.min(1, Math.abs(e.tStat) / 3);
  const target = round2(clamp(1 + clamp(e.meanIC / IC_FULL, -1, 1) * confidence, 0, MAX_WEIGHT));
  return { target, why: `recent IC ${e.meanIC} with t ${e.tStat} points to ${target}`, fromIC: true };
}

/**
 * A built-in signal's next weight. The stock list is today's winners, so a raise earned on the
 * recent IC is allowed only when the ETFs alone (no survivor problem) show an IC of the same
 * sign; otherwise the weight holds and `held` says why. Lowering is always allowed, and so is
 * drifting back to neutral when the evidence is too weak to say anything.
 */
export function builtInStep(r: SignalReport, before: number): { proposed: number; why: string; held: string | null } {
  const t = targetWeight(r), proposed = step(before, t.target);
  if (!(proposed > before) || !t.fromIC) return { proposed, why: t.why, held: null };
  const main = r.periods.exam.meanIC, etf = r.etfOnly?.exam.meanIC ?? null;
  if (main !== null && etf !== null && etf !== 0 && Math.sign(etf) === Math.sign(main)) return { proposed, why: `${t.why}; ETF-only IC ${etf} agrees`, held: null };
  const because = etf === null ? 'there is no ETF-only reading' : `the ETF-only IC ${etf} does not have the same sign as the main IC ${main}`;
  return { proposed: before, why: `${t.why}; raise held because ${because}`,
    held: `${r.name} weight held at ${before.toFixed(2)}: the raise to ${proposed.toFixed(2)} was not made because ${because} (the main figure may be helped by the stock list being today's winners)` };
}
/**
 * The same ETF-only rule as `builtInStep`, for a model-written signal at its exam: null when the
 * ETFs alone show an exam IC of the same sign as the main one, otherwise the plain reason to
 * reject it. Only the exam needs this: shadow days come after the stock list was fixed, so the
 * "today's winners" problem cannot help a signal there.
 */
function etfDisagrees(main: number | null, etf: number | null): string | null {
  if (main !== null && etf !== null && etf !== 0 && Math.sign(etf) === Math.sign(main)) return null;
  if (etf === null) return `there is no ETF-only exam figure to check its exam IC ${main} against (the main figure may be helped by the stock list being today's winners)`;
  return `on the ETFs alone its exam IC is ${etf}, which does not have the same sign as the main exam IC ${main} (the main figure may come only from the stock list being today's winners)`;
}
/** The most the share of stock-days passing compositeMin may change (relative) in one run. */
export const GATE_MAX_SHIFT = 0.2;
/**
 * How a weight step moves the buy gate: the share of last-year stock-days whose gate composite
 * (trend built-ins plus active learned signals, see `inEntryGate`) is at least `min`, under the
 * old and the new weights. A learned signal not active before has old weight 0; one in `scales`
 * is centred as live. `held` when the share moved by more than GATE_MAX_SHIFT (relative). Null
 * when no gate signal's weight changed (a mean-reversion-only change cannot move the gate) or
 * there is nothing to measure.
 */
export function gateShift(sc: Scored, oldW: number[], newW: number[], names: string[], min: number, scales: Record<string, ScoreScale> = {}): { before: number; after: number; held: boolean; text: string } | null {
  if (names.every((n, i) => !inEntryGate(n) || oldW[i] === newW[i])) return null;
  const mk = (ws: number[]) => Object.fromEntries(names.map((n, i) => [n, ws[i]]));
  const before = passShare(sc, mk(oldW), min, scales), after = passShare(sc, mk(newW), min, scales);
  if (before === null || after === null) return null;
  const rel = Math.abs(after - before) / Math.max(before, 0.01), held = rel > GATE_MAX_SHIFT;
  const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
  return { before, after, held, text: `entry gate: ${pct(before)} of last-year stock-days had a trend composite reaching compositeMin ${min} under the old weights, ${pct(after)} under the new${held ? `; that is more than ${GATE_MAX_SHIFT * 100}% apart, so the weight step was held` : ''}` };
}
function step(from: number, to: number): number {
  return round2(from + clamp(to - from, -MAX_STEP, MAX_STEP));
}

/** The learning history (runs and operator rollbacks), oldest first; `limit` keeps the newest N. */
export const learningRuns = (limit?: number): LearningRun[] => readRecords<LearningRun>(RUNS, limit);

/**
 * The drift cap: over the last DRIFT_RUNS runs (this one included) a weight may move at most
 * MAX_DRIFT net from where it stood before the oldest of them. An operator rollback restarts the
 * count: the weights it put back are the base, and runs before it no longer count.
 * Returns the allowed weight.
 */
export function capDrift(name: string, proposed: number, past: LearningRun[], fallback: number): { weight: number; base: number; clamped: boolean } {
  const lastRollback = past.map(r => r.type).lastIndexOf('rollback');
  const window = (lastRollback < 0 ? past.filter(r => r.type === 'run') : past.slice(lastRollback)).slice(-(DRIFT_RUNS - 1));
  // Where a row says the weight stood at its start; a rollback starts from what it put back.
  const startOf = (r: LearningRun) => r.type === 'rollback' ? r.weightsAfter?.[name] : r.weightsBefore?.[name];
  // The oldest row in the window that knew this signal; a signal new to all of them starts from `fallback`.
  const known = window.find(r => startOf(r) !== undefined);
  const base = known ? startOf(known)! : fallback;
  const weight = round2(clamp(proposed, base - MAX_DRIFT, base + MAX_DRIFT));
  return { weight, base, clamped: Math.abs(weight - proposed) > 1e-9 };
}

/**
 * What happens next to a shadow or active model-written signal, or null to leave it as it is.
 * `live`: every day since it went into shadow; `recent`: an active one's newest days since it
 * became active (ACTIVE_WINDOW_DAYS); `activeCount`: how many are active now.
 */
export function judgeLearned(status: CandidateStatus, live: PeriodStats, recent: PeriodStats | null, activeCount: number): { status: CandidateStatus; reason: string } | null {
  if (status === 'shadow') {
    const passes = live.meanIC! > 0 && live.tStat! >= SHADOW_T;
    if (live.days >= SHADOW_DECIDE_DAYS && passes) {
      if (activeCount < MAX_ACTIVE) return { status: 'active', reason: `held up on ${live.days} live days (IC ${live.meanIC}, t ${live.tStat}); now counts in the composite` };
      // Passing but no free slot: it may not wait forever.
      if (live.days >= SHADOW_MAX_DAYS) return { status: 'retired', reason: `held up live but no active slot freed up in ${live.days} days (IC ${live.meanIC}, t ${live.tStat}; ${MAX_ACTIVE} already active)` };
      return null;
    }
    if (live.days >= SHADOW_DAYS && !(live.meanIC! > 0)) return { status: 'retired', reason: `stopped working once live (IC ${live.meanIC} over ${live.days} days)` };
    if (live.days >= SHADOW_DECIDE_DAYS) return { status: 'retired', reason: `did not prove itself live after ${live.days} days (IC ${live.meanIC}, t ${live.tStat}, needed t ≥ ${SHADOW_T})` };
  } else if (status === 'active' && recent) {
    if (recent.days >= ACTIVE_REVIEW_DAYS && !(recent.meanIC! > 0)) return { status: 'retired', reason: `its recent live record turned non-positive (IC ${recent.meanIC} over the last ${recent.days} days)` };
  }
  return null;
}

function setStatus(c: Candidate, status: CandidateStatus, reason: string, at: string): string {
  c.status = status; c.reason = reason; c.history.push({ at, status, reason });
  return `${c.name}: ${status} — ${reason}`;
}

function maxSimilarity(u: Universe, sc: Scored, against: { scored: Scored; k: number; name: string }[]): { to: string; value: number } | null {
  let best: { to: string; value: number } | null = null;
  for (const a of against) {
    const v = similarity(sc, 0, a.scored, a.k);
    if (v !== null && (!best || Math.abs(v) > Math.abs(best.value))) best = { to: a.name, value: v };
  }
  return best;
}

/** One full pass. Safe to call by hand (`npm run learn`). */
export async function runLearning(opts: { propose?: boolean; refresh?: boolean; now?: Date } = {}): Promise<LearningReport> {
  const now = opts.now ?? new Date(), at = now.toISOString(), today = etDate(now);
  const policy = getPolicy();
  const bars = await loadUniverse([...LEARNING_UNIVERSE, ...policy.strategy.watchlist], opts.refresh !== false);
  if (bars.size < 10) throw new Error(`Only ${bars.size} stocks have enough price history; the study needs at least 10`);
  const u = buildUniverse(bars);
  const changes: string[] = [];

  const builtScored = scoreBuiltIns(u, policy);
  const builtIns = builtScored.names.map((_, k) => report(u, builtScored, k, '9999-12-31'));
  // The same signals on the ETFs alone: no survivor problem there (see LEARNING_ETFS).
  const etfBars = new Map([...bars].filter(([s]) => LEARNING_ETFS.includes(s)));
  const etfU = etfBars.size >= MIN_STOCKS ? buildUniverse(etfBars) : null;
  if (etfU) {
    const etfScored = scoreBuiltIns(etfU, policy);
    builtIns.forEach((r, k) => { r.etfOnly = report(etfU, etfScored, k, '9999-12-31').periods; });
  } else changes.push(`only ${etfBars.size} ETFs have enough price history; no ETF-only check this run, so no built-in weight is raised`);
  const compare = builtScored.names.map((name, k) => ({ scored: builtScored, k, name }));

  const all = candidates();
  const ideasTested = all.length;
  const examBar = requiredT(ideasTested);
  const learnedScored = new Map<string, Scored>();

  for (const c of all) {
    if (c.status === 'rejected' || c.status === 'retired') continue;
    let sc: Scored;
    try { compileSignal(c.code); sc = scoreSignals(u, [new SandboxedSignal(c.id, c.name, c.code, c.idea)], policy); }
    catch (err: any) { changes.push(setStatus(c, c.status === 'testing' ? 'rejected' : 'retired', `its code failed: ${String(err.message).slice(0, 160)}`, at)); saveRecord(KIND, c.id, c); continue; }
    c.report = report(u, sc, 0, liveStart(c));
    if (etfU) {
      try { c.report.etfOnly = report(etfU, scoreSignals(etfU, [new SandboxedSignal(c.id, c.name, c.code, c.idea)], policy), 0, liveStart(c)).periods; }
      catch { /* the main run already worked; a failure here only leaves the ETF figure out */ }
    }
    if (c.status === 'active') c.report.recentLive = recentStats(sc, 0, c.activeSince ?? c.liveSince, ACTIVE_WINDOW_DAYS);
    const { learn, exam, live } = c.report.periods;
    if (c.status === 'testing') {
      const scoredShare = sc.points.reduce((a, p) => a + p.scores.filter(v => v !== null).length, 0) / Math.max(1, sc.points.reduce((a, p) => a + p.fwd.length, 0));
      const etfWhy = etfDisagrees(exam.meanIC, c.report.etfOnly?.exam.meanIC ?? null);
      c.maxSimilarity = maxSimilarity(u, sc, [...compare, ...[...learnedScored].map(([name, s]) => ({ scored: s, k: 0, name }))]);
      if (scoredShare < 0.5) changes.push(setStatus(c, 'rejected', `it gave a score on only ${Math.round(scoredShare * 100)}% of stock-days`, at));
      else if (!(learn.meanIC! > 0) || !(learn.tStat! >= 2)) changes.push(setStatus(c, 'rejected', `no clear edge even on the learning years (IC ${learn.meanIC}, t ${learn.tStat})`, at));
      else if (!(exam.meanIC! > 0) || !(exam.tStat! >= examBar)) changes.push(setStatus(c, 'rejected', `failed the exam on the last two years (IC ${exam.meanIC}, t ${exam.tStat}, needed t ≥ ${examBar} after ${ideasTested} ideas)`, at));
      else if (etfWhy) changes.push(setStatus(c, 'rejected', etfWhy, at));
      else if (c.maxSimilarity && Math.abs(c.maxSimilarity.value) > SIMILAR) changes.push(setStatus(c, 'rejected', `it is ${Math.round(Math.abs(c.maxSimilarity.value) * 100)}% the same as ${c.maxSimilarity.to}`, at));
      else { c.liveSince = today; c.scale = scoreScale(u, sc, 0); changes.push(setStatus(c, 'shadow', `passed the exam (IC ${exam.meanIC}, t ${exam.tStat}; ETF-only IC ${c.report.etfOnly?.exam.meanIC} agrees); now scored live without counting`, at)); }
    } else {
      const next = judgeLearned(c.status, live, c.report.recentLive ?? null, all.filter(x => x.status === 'active').length);
      if (next) {
        changes.push(setStatus(c, next.status, next.reason, at));
        if (next.status === 'active') c.activeSince = today;
      }
    }
    // Records promoted before scales were saved get theirs now (see `signals/sandboxed.ts`).
    if ((c.status === 'shadow' || c.status === 'active') && !c.scale) c.scale = scoreScale(u, sc, 0);
    if (!['rejected', 'retired'].includes(c.status as string)) learnedScored.set(c.name, sc);
    saveRecord(KIND, c.id, c);
  }

  // Weights: built-ins from the exam years; a learned signal starts at 0.5 when promoted and
  // then follows its recent live record since promotion (its exam years and shadow days were
  // part of what got it chosen; see ACTIVE_WINDOW_DAYS).
  const prev = readValue<LearningLive>('learningLive');
  const weights: Record<string, number> = {};
  const past = learningRuns();
  const rows: LearningRun['signals'] = [];
  const setWeight = (name: string, before: number, proposed: number, why: string, stats: PeriodStats | null) => {
    const cap = capDrift(name, proposed, past, before);
    let reason = why;
    if (cap.clamped) {
      reason += `; step to ${proposed.toFixed(2)} clamped to ${cap.weight.toFixed(2)} (at most ${MAX_DRIFT} from ${cap.base.toFixed(2)} over ${DRIFT_RUNS} runs)`;
      changes.push(`${name} weight held at ${cap.weight.toFixed(2)}: the step to ${proposed.toFixed(2)} would move it more than ${MAX_DRIFT} from ${cap.base.toFixed(2)} over the last ${DRIFT_RUNS} runs`);
    }
    weights[name] = cap.weight;
    rows.push({ name, ic: stats?.meanIC ?? null, t: stats?.tStat ?? null, before, after: cap.weight, reason });
  };
  const holdLeft = rollbackHoldLeft(past);
  for (const r of builtIns) {
    const before = prev?.weights?.[r.name] ?? 1, t = builtInStep(r, before);
    if (t.held) changes.push(t.held);
    let proposed = t.proposed, why = t.why;
    if (holdLeft > 0) {
      // After a rollback a weight may only go back toward neutral 1, never further from it.
      const held = round2(before >= 1 ? clamp(proposed, 1, before) : clamp(proposed, before, 1));
      if (Math.abs(held - proposed) > 1e-9) {
        why += `; step to ${proposed.toFixed(2)} not made: after the operator's rollback weights may only move toward neutral 1 for ${holdLeft} more run(s)`;
        changes.push(`${r.name} weight held at ${held.toFixed(2)}: after the operator's rollback it may only move toward neutral 1 for ${holdLeft} more run(s)`);
        proposed = held;
      }
    }
    setWeight(r.name, before, proposed, why, r.periods.exam);
  }
  const active = all.filter(c => c.status === 'active');
  const entering = new Set<string>();   // learned signals with no weight yet: newly promoted
  for (const c of active) {
    const key = LEARNED_PREFIX + c.name, live = c.report!.recentLive ?? { ...c.report!.periods.live, days: 0 };
    const t = live.days >= 20 ? targetWeight({ ...c.report!, periods: { ...c.report!.periods, exam: live } }, null) : { target: 0.5, why: `only ${live.days} live days since it became active; starts at 0.5` };
    const before = prev?.weights?.[key];
    if (before === undefined) { entering.add(key); weights[key] = 0.5; rows.push({ name: key, ic: live.meanIC, t: live.tStat, before: 0.5, after: 0.5, reason: 'newly active; starts at 0.5' }); }
    else setWeight(key, before, step(before, t.target), t.why, live);
  }
  // The entry gate must not drift. Measured on what the live buy gate reads: the trend
  // built-ins plus the active learned signals (centred with their scales), against the
  // regime's compositeMin from the cache, as `technical.ts` resolves it. If the new weights
  // (built-in steps, learned steps, a newly promoted signal entering) change how many stock-days
  // reach it by more than GATE_MAX_SHIFT (relative), the whole step is held: every weight stays
  // where it was, and a newly promoted signal enters at 0 and grows one step per run from there.
  const gateLearned = active.filter(c => learnedScored.has(c.name));
  const gateScored = joinScored([
    ...builtScored.names.map((name, k) => ({ scored: builtScored, k, name })).filter(p => inEntryGate(p.name)),
    ...gateLearned.map(c => ({ scored: learnedScored.get(c.name)!, k: 0 })),
  ]);
  const gateNames = gateScored.names;
  const gateScales: Record<string, ScoreScale> = Object.fromEntries(gateLearned.filter(c => c.scale).map(c => [LEARNED_PREFIX + c.name, c.scale!]));
  const oldWeight = (n: string) => entering.has(n) ? 0 : rows.find(r => r.name === n)?.before ?? 1;
  const gateMin = resolveCompositeMin(policy, getCachedRegime()?.regime);
  const gate = gateShift(gateScored, gateNames.map(oldWeight), gateNames.map(n => weights[n]), gateNames, gateMin, gateScales);
  if (gate) {
    changes.push(gate.text);
    if (gate.held) for (const row of rows) {
      if (!inEntryGate(row.name)) continue;   // mean-reversion steps cannot move the buy gate
      const before = oldWeight(row.name);
      if (weights[row.name] === before) continue;
      weights[row.name] = before; row.after = before;
      if (entering.has(row.name)) {
        row.reason += '; enters at 0: at 0.5 it would move the entry gate too much';
        changes.push(`${row.name} enters at weight 0, not 0.5: at 0.5 it would move the entry gate too much; it can grow one step per run`);
      } else row.reason += '; step held: it would move the entry gate too much';
    }
  }
  for (const [name, w] of Object.entries(weights)) {
    const before = prev?.weights?.[name] ?? 1;
    if (Math.abs(before - w) >= 0.05) changes.push(`${name} weight ${before.toFixed(2)} → ${w.toFixed(2)} (${rows.find(r => r.name === name)?.reason ?? ''})`);
  }
  const live: LearningLive = { at, weights, active: active.map(c => ({ id: c.id, name: c.name, code: c.code, idea: c.idea, ...(c.scale ? { scale: c.scale } : {}) })) };
  transaction(() => {
    saveValue('learningLive', live);
    appendRecord(RUNS, 'run-' + at, at, { id: 'run-' + at, type: 'run', at, tradingDay: today, weightsBefore: prev?.weights ?? {},
      weightsAfter: weights, active: live.active, signals: rows, changes: [...changes] } satisfies LearningRun);
  });

  const lastProposal = readValue<string>('learningLastProposal');
  const due = !lastProposal || Date.parse(at) - Date.parse(lastProposal) >= PROPOSE_EVERY_DAYS * 86_400_000;
  if ((opts.propose ?? due) && learningSettings().proposeIdeas) {
    try {
      const added = await proposeSignals(builtIns, all, at, today);
      saveValue('learningLastProposal', at);
      if (added.length) changes.push(`new ideas to test next run: ${added.map(c => c.name).join(', ')}`);
    } catch (err: any) { changes.push(`could not get new ideas: ${String(err.message).slice(0, 200)}`); }
  }

  const out: LearningReport = {
    at, tradingDay: today, stocks: u.symbols.length, firstDay: u.dates[0], lastDay: u.dates.at(-1)!, examStart: u.examStart,
    horizonDays: HORIZON, ideasTested, examBar, builtIns, learned: candidates(), weights, changes,
  };
  saveValue('learningReport', out);
  for (const line of changes) logger.info(`[Learning] ${line}`);
  logger.info(`[Learning] measured ${builtIns.length + learnedScored.size} signals on ${u.symbols.length} stocks, ${u.dates[0]} → ${u.dates.at(-1)}`);
  return out;
}

// ── New ideas from the model ────────────────────────────────────────────────

const PROPOSE_TOOL: ToolDefinition = {
  name: 'propose_signals',
  description: 'Submit new indicator ideas to be tested.',
  input_schema: {
    type: 'object',
    properties: {
      signals: {
        type: 'array', maxItems: IDEAS_PER_ROUND,
        items: { type: 'object', properties: {
          name: { type: 'string', description: 'Short unique name, 3–40 characters.' },
          idea: { type: 'string', description: 'One or two sentences: what it measures and why it might predict the next week.' },
          code: { type: 'string', description: 'Plain JavaScript defining function signal(o, h, l, c, v) that returns a number from -1 to +1, or null.' },
        }, required: ['name', 'idea', 'code'] },
      },
    },
    required: ['signals'],
  },
};

function fmt(r: SignalReport): string {
  const l = r.periods.learn;
  return `${r.name}: IC ${l.meanIC} (t ${l.tStat}, right on ${Math.round((l.hitRate ?? 0) * 100)}% of days; up-market IC ${l.upMarketIC}, down-market IC ${l.downMarketIC})`;
}

function proposalPrompt(builtIns: SignalReport[], past: Candidate[]): string {
  const tried = past.slice(-30).map(c => `- ${c.name} [${c.status === 'rejected' && /exam/.test(c.reason) ? 'rejected' : c.status}]: ${c.idea}${c.report ? ` — learning-years IC ${c.report.periods.learn.meanIC} (t ${c.report.periods.learn.tStat})` : ''}`).join('\n') || '(none yet)';
  return `You design stock indicators for a swing-trading system that holds US stocks for days to weeks.

HOW IDEAS ARE JUDGED
Each day every stock in a universe of ~60 large US stocks and ETFs is scored by the indicator. We then check whether the stocks it scored higher did better from the next day's open to the close ${HORIZON} trading days later. The measure is the daily rank correlation between score and return (IC): 0 = no better than chance, 0.02–0.05 is useful. Ideas must show an edge on older years AND on recent years you cannot see, then keep working live for two months before they count. Copies of existing indicators (score correlation above ${SIMILAR}) are rejected.

WHAT EXISTS (numbers from the older "learning" years only)
${builtIns.map(fmt).join('\n')}

IDEAS ALREADY TRIED
${tried}

THE CODE
Write plain JavaScript (no imports, no globals, no Math.random, no Date):
  function signal(o, h, l, c, v) { ... return score; }
o, h, l, c, v are arrays of the last ${WINDOW} daily open, high, low, close and volume values, oldest first; the last element is the day being scored. Return a number from -1 (expect underperformance) to +1 (expect outperformance), or null if it cannot say. Ideas are graded on the order they put stocks in, but the score also feeds a weighted average with a fixed entry floor, so centre it near 0: a typical stock should score about 0, with positive and negative scores roughly balanced. Helper functions may be defined inside the code. The words require, import, process, global, globalThis, constructor, prototype, Function, eval, this, Reflect, Proxy, Symbol, fetch, setTimeout are refused.

Propose up to ${IDEAS_PER_ROUND} genuinely different ideas — not small parameter changes of what exists or what failed. Favour ideas with an economic reason (e.g. volatility compression, overnight vs intraday returns, volume shocks, distance from highs, trend quality, short-term reversal) over curve-fitting.`;
}

async function proposeSignals(builtIns: SignalReport[], past: Candidate[], at: string, today: string): Promise<Candidate[]> {
  const provider = createLiveModelProvider();
  const response = await agentContext.run({ role: 'researcher', requestId: 'learning-' + today, actorId: 'learning' }, () => provider.chat({
    systemPrompt: 'You are a careful quantitative researcher. Answer only by calling propose_signals.',
    messages: [{ role: 'user', content: [{ type: 'text', text: proposalPrompt(builtIns, past) }] }],
    tools: [PROPOSE_TOOL], maxTokens: 6000, toolChoice: { type: 'tool', name: PROPOSE_TOOL.name },
  }));
  const use = response.content.find(b => b.type === 'tool_use');
  const list = use && use.type === 'tool_use' && Array.isArray((use.input as any).signals) ? (use.input as any).signals : [];
  const names = new Set(past.map(c => c.name.toLowerCase()));
  const added: Candidate[] = [];
  for (const raw of list.slice(0, IDEAS_PER_ROUND)) {
    const name = String(raw?.name ?? '').trim().replace(/\s+/g, ' ').slice(0, 40), idea = String(raw?.idea ?? '').trim().slice(0, 600), code = String(raw?.code ?? '');
    const c: Candidate = { id: 'sig-' + crypto.randomUUID().slice(0, 8), name, idea, code, status: 'testing', createdAt: at, liveSince: today, reason: 'waiting for its first test', history: [] };
    if (name.length < 3 || names.has(name.toLowerCase())) { if (name.length >= 3) logger.info(`[Learning] skipped duplicate idea name ${name}`); continue; }
    try { checkCode(code); compileSignal(code); c.history.push({ at, status: 'testing', reason: 'proposed by the model' }); }
    catch (err: any) { setStatus(c, 'rejected', `its code was refused: ${err.message}`, at); }
    names.add(name.toLowerCase()); saveRecord(KIND, c.id, c); added.push(c);
  }
  return added;
}

// ── Schedule ────────────────────────────────────────────────────────────────

let timer: ReturnType<typeof setInterval> | undefined;
let running: Promise<unknown> | null = null;

/** Run now unless a run is already going. Resolves with the report or an error message. */
export function triggerLearning(opts: { propose?: boolean } = {}): Promise<LearningReport> {
  if (running) return running as Promise<LearningReport>;
  const p = runLearning(opts).finally(() => { running = null; });
  running = p.catch(() => undefined);
  return p;
}

/** Checks every 20 minutes; runs once per ET weekday after 18:00, or at start if it never ran. */
export function startLearning(): void {
  if (isEphemeralStorage() || timer) return;
  const check = () => {
    if (!learningSettings().enabled || running) return;
    const et = etNow(), last = learningReport()?.tradingDay;
    const weekday = et.day >= 1 && et.day <= 5;
    if (last && (last === etDate() || !weekday || et.hours < 18)) return;
    triggerLearning().catch(err => logger.warn(`[Learning] run failed: ${err.message}`));
  };
  setTimeout(check, 120_000).unref?.();
  timer = setInterval(check, 20 * 60_000);
  timer.unref?.();
}
export function stopLearning(): void { if (timer) clearInterval(timer); timer = undefined; }

// ── Rollback (operator only; nothing calls this on its own) ─────────────────

/**
 * Put back the weights and active model-written signals saved by a past run. Signals that
 * run had active become active again; signals active now but not then go back to shadow and
 * must earn a fresh shadow trial (`vetoedAt`). The rollback itself is kept in the run history,
 * and later runs respect it: it is the new drift-cap base, and for ROLLBACK_HOLD_RUNS runs a
 * built-in weight may only move toward neutral 1.
 */
export function rollbackLearning(runId: string, now = new Date()): LearningRun {
  const target = readRecords<LearningRun>(RUNS).find(r => r.id === runId && r.type === 'run');
  if (!target) throw new Error(`No learning run ${runId}`);
  const at = now.toISOString(), prev = readValue<LearningLive>('learningLive');
  const note = `restored by the operator to the run of ${target.at}`;
  const changes: string[] = [];
  // A signal a later run retired or rejected stays out: Undo must not quietly bring back what
  // the loop judged not to work (and reset its activeSince, delaying the next retire check).
  const byId = new Map(candidates().map(c => [c.id, c]));
  const weightsAfter = { ...target.weightsAfter };
  for (const a of target.active) {
    const c = byId.get(a.id);
    if (!c || (c.status !== 'retired' && c.status !== 'rejected')) continue;
    delete weightsAfter[LEARNED_PREFIX + c.name];
    if (a.name !== c.name) delete weightsAfter[LEARNED_PREFIX + a.name];
    changes.push(`${c.name} stays ${c.status}: ${c.reason}`);
  }
  const restorable = target.active.filter(a => { const s = byId.get(a.id)?.status; return s !== 'retired' && s !== 'rejected'; });
  const keep = new Set(restorable.map(a => a.id));
  // Older runs saved no scales; take each signal's from its record when the run lacks it.
  const active = restorable.map(a => a.scale || !byId.get(a.id)?.scale ? a : { ...a, scale: byId.get(a.id)!.scale! });
  const out: LearningRun = { id: 'rollback-' + at, type: 'rollback', at, tradingDay: etDate(now), weightsBefore: prev?.weights ?? {},
    weightsAfter, active, signals: [], changes, restoredFrom: target.id };
  transaction(() => {
    for (const c of candidates()) {
      if (keep.has(c.id) && c.status !== 'active') { changes.push(setStatus(c, 'active', note, at)); c.activeSince = etDate(now); }
      // Sent back by the operator: its old shadow days already got it promoted once, so they no
      // longer count. Only days after today can earn it a fresh trial.
      else if (!keep.has(c.id) && c.status === 'active') { changes.push(setStatus(c, 'shadow', note, at)); c.vetoedAt = etDate(now); }
      else continue;
      saveRecord(KIND, c.id, c);
    }
    saveValue('learningLive', { at, weights: out.weightsAfter, active } satisfies LearningLive);
    appendRecord(RUNS, out.id, at, out);
  });
  logger.info(`[Learning] weights ${note}`);
  return out;
}

// ── Reading the results ─────────────────────────────────────────────────────

export interface RealTradeSide { trades: number; avgPnL: number | null; avgReturnPct: number | null }
export interface RealTradeSignal { trades: number; positive: RealTradeSide; negative: RealTradeSide; rankAgreement: number | null }
/** Closed trades grouped by the learning run whose weights were live at entry. `runId` null = entered before tagging. */
export interface RealTradeRun { runId: string | null; label: string; runAt: string | null; trades: number; wins: number; winRate: number | null; avgReturnPct: number | null }
export interface RealTrades { closedTrades: number; withSignals: number; skippedNoSignals: number; bySignal: Record<string, RealTradeSignal>; byLearningRun: RealTradeRun[] }

const round = (x: number, d: number) => Math.round(x * 10 ** d) / 10 ** d;

/** Group closed trades by `learningRunId` at entry. Measures only; changes no weight. Oldest run first, untagged trades first of all. */
function byLearningRun(outcomes: TradeOutcome[]): RealTradeRun[] {
  let runAt = new Map<string, string>();
  try { runAt = new Map(readRecords<LearningRun>(RUNS).map(r => [r.id, r.at])); } catch { /* no run history */ }
  const groups = new Map<string | null, TradeOutcome[]>();
  for (const o of outcomes) {
    const id = o.learningRunId ?? null;
    groups.set(id, [...(groups.get(id) ?? []), o]);
  }
  const rows = [...groups].map(([runId, xs]): RealTradeRun => {
    const wins = xs.filter(o => pnlAfterCosts(o) > 0).length;
    const at = runId ? runAt.get(runId) ?? null : null;
    return { runId, label: runId ? `run of ${at ?? 'unknown date'}` : 'before tagging', runAt: at, trades: xs.length, wins,
      winRate: xs.length ? round(wins / xs.length, 3) : null,
      avgReturnPct: xs.length ? round(xs.reduce((a, o) => a + pnlAfterCosts(o) / (o.entryPrice * o.qty) * 100, 0) / xs.length, 3) : null };
  });
  const key = (r: RealTradeRun) => r.runId == null ? '' : r.runAt ?? '~' + r.runId;
  return rows.sort((a, b) => key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);
}

/**
 * How each signal did on the trader's own closed round trips. Measures only; changes no weight.
 * Trades whose entry decision has no `signalsAtEntry` (older entries) are skipped.
 */
export function realTradeStats(outcomes: TradeOutcome[] = computeOutcomes()): RealTrades {
  const scored = outcomes.filter(o => o.signalsAtEntry && Object.keys(o.signalsAtEntry).length > 0);
  const side = (xs: TradeOutcome[]): RealTradeSide => ({ trades: xs.length,
    avgPnL: xs.length ? round(xs.reduce((a, o) => a + pnlAfterCosts(o), 0) / xs.length, 2) : null,
    avgReturnPct: xs.length ? round(xs.reduce((a, o) => a + pnlAfterCosts(o) / (o.entryPrice * o.qty) * 100, 0) / xs.length, 3) : null });
  const names = [...new Set(scored.flatMap(o => Object.keys(o.signalsAtEntry!)))].sort();
  const bySignal: Record<string, RealTradeSignal> = {};
  for (const name of names) {
    const with_ = scored.filter(o => Number.isFinite(o.signalsAtEntry![name]));
    const rho = rankCorrelation(with_.map(o => o.signalsAtEntry![name]), with_.map(o => pnlAfterCosts(o) / (o.entryPrice * o.qty)));
    bySignal[name] = { trades: with_.length,
      positive: side(with_.filter(o => o.signalsAtEntry![name] > 0)), negative: side(with_.filter(o => o.signalsAtEntry![name] < 0)),
      rankAgreement: rho == null ? null : round(rho, 3) };
  }
  return { closedTrades: outcomes.length, withSignals: scored.length, skippedNoSignals: outcomes.length - scored.length, bySignal,
    byLearningRun: byLearningRun(outcomes) };
}

const REAL_TRADES_HOW_TO_READ = 'realTrades is the trader\'s own closed round trips, from real fills, after the fees the fills report (Alpaca bills some regulatory fees separately, so those are missing). For each signal: how many trades had a score for it at entry, the average P&L and return of trades where it was positive vs negative at entry, and the rank agreement (-1..+1) between its entry score and the trade\'s return. byLearningRun groups the same closed trades by the learning run whose weights were live at entry (trades, win rate after costs, average return after costs, the run\'s date); trades entered before entries were tagged show as "before tagging". Entries journalled before scores were saved are skipped. With fewer than about 20 closed trades these numbers are not evidence: a few trades can point either way by luck. They are shown, never used to move a weight.';

/** The plain summary agents and the dashboard read. Code measures; it states no verdicts. */
export function signalScorecard() {
  const r = learningReport(), live = readValue<LearningLive>('learningLive');
  const realTrades = realTradeStats();
  if (!r) return { measured: false, note: 'The learning layer has not run yet. It runs each weekday after 18:00 ET.', settings: learningSettings(),
    howToRead: REAL_TRADES_HOW_TO_READ, realTrades };
  const brief = (p: PeriodStats) => ({ days: p.days, meanIC: p.meanIC, tStat: p.tStat });
  const row = (s: SignalReport, extra: Record<string, unknown> = {}) => ({ name: s.name, ...extra,
    weight: live?.weights?.[s.name] ?? (extra.status === 'active' ? live?.weights?.[LEARNED_PREFIX + s.name] : undefined) ?? 1,
    realTrades: realTrades.bySignal[s.name] ?? (extra.status ? realTrades.bySignal[LEARNED_PREFIX + s.name] : undefined) ?? null,
    olderYears: s.periods.learn, lastTwoYears: s.periods.exam, lastYear: s.periods.lastYear, ...(extra.status ? { live: s.periods.live } : {}),
    etfOnly: s.etfOnly ? { olderYears: brief(s.etfOnly.learn), lastTwoYears: brief(s.etfOnly.exam), lastYear: brief(s.etfOnly.lastYear), ...(extra.status ? { live: brief(s.etfOnly.live) } : {}) } : null });
  return {
    measured: true, at: r.at, settings: learningSettings(),
    howToRead: `For each signal, the daily rank agreement (IC, -1..+1) between its score and each stock's return from the next open to ${r.horizonDays} trading days later, across ${r.stocks} stocks from ${r.firstDay} to ${r.lastDay}. 0 = no better than chance; 0.02–0.05 is useful. tStat above ~2 is unlikely to be luck for one signal; with many tested, more is needed (the current bar for new ideas is ${r.examBar}). Weights scale each signal's share of the trend composite; 1 = unchanged. etfOnly is the same measure on the ${LEARNING_ETFS.length} index and sector ETFs alone, which cannot be flattered by the stock list being today's winners, so a weight is only raised when it points the same way as the main IC. ${REAL_TRADES_HOW_TO_READ}`,
    realTrades: { closedTrades: realTrades.closedTrades, withSignals: realTrades.withSignals, skippedNoSignals: realTrades.skippedNoSignals,
      byLearningRun: realTrades.byLearningRun },
    builtIns: r.builtIns.map(s => row(s)),
    learned: r.learned.map(c => ({ id: c.id, name: c.name, status: c.status, reason: c.reason, idea: c.idea, createdAt: c.createdAt,
      ...(c.report ? row(c.report, { status: c.status }) : {}), similarTo: c.maxSimilarity ?? null })),
    recentChanges: r.changes,
  };
}
