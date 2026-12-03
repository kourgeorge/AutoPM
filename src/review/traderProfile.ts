/**
 * Trader profile: a plain portrait of how the trader behaves, built only from records it
 * already keeps (journal, fills via the scorecard, saved settings). Read-only. It never
 * shortens a reason; it counts and quotes. Every tendency carries the number of records behind it.
 */
import { readDecisionsNewestFirst, decisionsInWindow, positiveNumberInput, type DecisionWindow } from '../journal/journal';
import { buildDecisionReview } from './decisionReview';
import { scorecard, type Scorecard } from './metrics';
import { getPolicy } from '../policy/load';
import { getLastTick } from '../features/lastTick';
import type { DecisionRecord } from '../journal/types';

/** Below this many closed round trips, win rate and expectancy are noise. */
export const MIN_TRADES_FOR_PROFILE = 10;

export interface ProfileSettings {
  targetInvestedPct: number | null;
  minInvestedPct: number | null;
  maxEntriesPerDay: number | null;
  minRewardRisk: number | null;
}

export interface TraderProfileInput {
  decisions: DecisionRecord[];
  card: Scorecard;
  settings: ProfileSettings;
  /** Current share of equity invested, when known. */
  investedPct?: number | null;
  window?: DecisionWindow;
  /** Plain words for which closed round trips `card` covers, e.g. "closed since 2026-11-04T14:00:00Z". */
  cardCovers?: string;
}

export interface Tendency { statement: string; evidenceCount: number }

const round = (n: number, dp = 2) => Math.round(n * 10 ** dp) / 10 ** dp;

/** How an exit explained itself, by the plain words it used. First match wins. */
const EXIT_REASONS: Array<[string, RegExp]> = [
  ['stop hit', /\bstop(ped| hit| out| triggered| loss)?\b.{0,20}\b(hit|triggered|breach|out)|\bstopped out\b|\bstop[- ]loss\b/i],
  ['target reached', /\btarget\b.{0,20}\b(hit|reached|met)|\btake[- ]profit|\bprofit target|\bhit (the )?target/i],
  ['thesis broken', /\bthesis\b.{0,25}\b(broken|invalid|failed|gone|changed)|\binvalidat|\bno longer\b/i],
  ['risk or exposure', /\brisk\b|\bexposure\b|\bconcentrat|\btrim\b|\breduce\b|\bdrawdown\b/i],
  ['profit taking', /\bprofit|\bgain|\block(ing)? in\b/i],
];

function exitReasonOf(text: string): string {
  for (const [name, re] of EXIT_REASONS) if (re.test(text)) return name;
  return 'other';
}

/** The volume multiple a reason states ("volume 0.6x average"), or null. */
function statedVolumeMultiple(text: string): number | null {
  const a = /\bvolume\b[^.;\n]{0,40}?(\d+(?:\.\d+)?)\s*x\b/i.exec(text);
  if (a) return Number(a[1]);
  const b = /(\d+(?:\.\d+)?)\s*x\b[^.;\n]{0,25}\bvolume\b/i.exec(text);
  return b ? Number(b[1]) : null;
}

export function buildTraderProfile(input: TraderProfileInput) {
  const { card, settings } = input;
  const review = buildDecisionReview(input.decisions, input.window ?? {});
  const sessions = review.window.sessions;
  const perSessionEntries = Object.values(review.perSession).map(s => s.entry ?? 0);
  const perSessionWaits = Object.values(review.perSession).map(s => (s.skip ?? 0) + (s.hold ?? 0));

  // The rows the review used, for the checks the review does not make.
  const rows = review.rows;
  const declines = rows.filter(r => r.kind === 'skip' || r.kind === 'hold');
  const exits = rows.filter(r => r.kind === 'exit');

  const exitsByReason: Record<string, number> = {};
  for (const r of exits) exitsByReason[exitReasonOf(r.rationale ?? '')] = (exitsByReason[exitReasonOf(r.rationale ?? '')] ?? 0) + 1;

  const sample = {
    closedRoundTrips: card.trades,
    sessionsWithDecisions: sessions,
    tooSmall: card.trades < MIN_TRADES_FOR_PROFILE,
    note: card.trades < MIN_TRADES_FOR_PROFILE
      ? `Sample too small: only ${card.trades} closed round trip${card.trades === 1 ? '' : 's'} (under ${MIN_TRADES_FOR_PROFILE}). The win rate and expectancy below are noise, not a measure of skill. Behaviour counts (entries, waits, reasons) are still real, just few.`
      : null,
  };

  const entriesTotal = perSessionEntries.reduce((a, b) => a + b, 0);
  const behaviour = {
    entriesPerSession: sessions ? round(entriesTotal / sessions) : null,
    waitsPerSession: sessions ? round(perSessionWaits.reduce((a, b) => a + b, 0) / sessions) : null,
    entriesTotal,
    declinesTotal: declines.length,
    guardBlocks: review.blocked.total,
    sessionsWithNoEntry: sessions - perSessionEntries.filter(n => n > 0).length,
  };

  const performance = {
    covers: input.cardCovers ?? null,
    winRatePct: card.winRate,
    expectancy: card.expectancy,
    expectancyR: card.expectancyR,
    expectancyTStat: card.expectancyTStat,
    tStatCaveat: card.expectancyTStat == null
      ? 'No t-statistic yet (needs several trades that differ).'
      : `t-statistic ${card.expectancyTStat}: below about 2 (or under -2) the edge cannot be told apart from luck${card.trades < 20 ? '; with fewer than 20 trades treat it as a rough guide only' : ''}.`,
    avgHoldHours: card.avgHoldHours,
    avgHoldWinnersHours: card.avgHoldWinnersHours,
    avgHoldLosersHours: card.avgHoldLosersHours,
    maxConsecutiveLosses: card.maxConsecutiveLosses,
  };

  const stopDiscipline = {
    measurable: card.stopDiscipline.measurable,
    breached: card.stopDiscipline.breached,
    worstBreachPct: card.stopDiscipline.worstBreachPct,
    summary: card.stopDiscipline.measurable === 0
      ? 'No closed trade has a recorded stop, so stop discipline cannot be judged yet.'
      : `${card.stopDiscipline.breached} of ${card.stopDiscipline.measurable} closed trades exited below their own stop.`,
  };

  // Settings: compare what was done with what is saved.
  const adherence: string[] = [];
  const sessionsOverCap = settings.maxEntriesPerDay == null ? null
    : perSessionEntries.filter(n => n > settings.maxEntriesPerDay!).length;
  if (settings.maxEntriesPerDay != null) {
    adherence.push(`Entries per day cap is ${settings.maxEntriesPerDay}; ${sessionsOverCap} of ${sessions} sessions went over it.`);
  } else adherence.push('No daily entry cap is set.');
  const inv = input.investedPct ?? null;
  if (inv != null) {
    if (settings.minInvestedPct != null && inv < settings.minInvestedPct) adherence.push(`Invested ${round(inv, 1)}% is BELOW the floor of ${settings.minInvestedPct}%.`);
    else if (settings.targetInvestedPct != null && inv < settings.targetInvestedPct) adherence.push(`Invested ${round(inv, 1)}% is below the target of ${settings.targetInvestedPct}% but above the floor.`);
    else if (settings.targetInvestedPct != null) adherence.push(`Invested ${round(inv, 1)}% meets the target of ${settings.targetInvestedPct}%.`);
    else adherence.push(`Invested ${round(inv, 1)}%; no target is set.`);
  } else adherence.push('Current invested share is not known right now (no recent market snapshot).');
  const settingsCheck = {
    saved: settings,
    investedPct: inv == null ? null : round(inv, 1),
    sessionsOverEntryCap: sessionsOverCap,
    notes: adherence,
  };

  // What it cites most when it declines.
  const decisionThemes = review.declined.themes.map(t => ({ theme: t.theme, count: t.count }));

  // Tendencies, each with its evidence count; a single record is an anecdote, so two or more.
  const tendencies: Tendency[] = [];
  const add = (statement: string, evidenceCount: number) => { if (evidenceCount >= 2) tendencies.push({ statement, evidenceCount }); };
  const lowVolume = declines.filter(r => { const m = statedVolumeMultiple(r.rationale ?? ''); return m != null && m < 0.8; }).length;
  add('declines setups with volume under 0.8x average', lowVolume);
  if (settings.minRewardRisk != null) {
    const min = settings.minRewardRisk;
    const near = declines.filter(r => {
      const rr = r.entryPlan?.rewardRisk;
      return rr != null && rr >= min && rr <= min * 1.1;
    }).length;
    add(`waits when reward:risk is within 10% of the minimum (${min})`, near);
  }
  add('passes on setups the entry rules had already allowed', review.entryPlans.allowedButDeclined.length);
  for (const t of decisionThemes) add(`cites "${t.theme}" when it declines or holds off`, t.count);
  add('has entries stopped by the guard rules rather than its own choice', review.blocked.total);
  if (sessions >= 2 && behaviour.sessionsWithNoEntry >= 2) add('often goes whole sessions without entering', behaviour.sessionsWithNoEntry);
  tendencies.sort((a, b) => b.evidenceCount - a.evidenceCount);

  const summary = plainSummary({ sample, behaviour, performance, stopDiscipline, adherence, exitsByReason, tendencies, card });

  return {
    window: review.window,
    sample,
    behaviour,
    performance,
    stopDiscipline,
    exitsByReason,
    settingsCheck,
    decisionThemes,
    repeatedReasons: review.declined.repeatedReasons.slice(0, 5),
    tendencies,
    summary,
  };
}

function plainSummary(p: {
  sample: { tooSmall: boolean; note: string | null; closedRoundTrips: number };
  behaviour: { entriesPerSession: number | null; waitsPerSession: number | null; guardBlocks: number };
  performance: { covers: string | null; winRatePct: number | null; expectancy: number | null; avgHoldHours: number | null; expectancyTStat: number | null };
  stopDiscipline: { summary: string };
  adherence: string[];
  exitsByReason: Record<string, number>;
  tendencies: Tendency[];
  card: Scorecard;
}): string {
  const lines: string[] = [];
  if (p.sample.note) lines.push(p.sample.note);
  if (p.behaviour.entriesPerSession != null) {
    lines.push(`It enters about ${p.behaviour.entriesPerSession} time(s) per session and waits (skips or holds) about ${p.behaviour.waitsPerSession} time(s).`);
  } else lines.push('There are no journal decisions in this window.');
  if (p.card.trades > 0) {
    lines.push(`Closed trades${p.performance.covers ? ` (${p.performance.covers})` : ''}: ${p.card.trades}, win rate ${p.performance.winRatePct}%, average result $${p.performance.expectancy} per trade, average hold ${p.performance.avgHoldHours} hours.`);
  } else lines.push('No trade has closed yet, so there is no win rate or hold time.');
  lines.push(p.stopDiscipline.summary);
  const exits = Object.entries(p.exitsByReason).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(', ');
  if (exits) lines.push(`Exits by stated reason: ${exits}.`);
  lines.push(...p.adherence);
  if (p.tendencies.length) {
    lines.push('Tendencies: ' + p.tendencies.slice(0, 5).map(t => `${t.statement} (${t.evidenceCount} times)`).join('; ') + '.');
  } else lines.push('No repeated tendency has two or more records behind it yet.');
  return lines.join(' ');
}

export function toolGetTraderProfile(input: Record<string, unknown>): string {
  const days = positiveNumberInput(input, 'days'), sessions = positiveNumberInput(input, 'sessions');
  const policy = getPolicy();
  // One window for both halves: the journal rows and the closed round trips behind the win rate.
  const rows = decisionsInWindow(readDecisionsNewestFirst(), { days, sessions });
  let cardDays = days;
  let cardCovers = days != null ? `round trips closed in the last ${days} day(s)` : 'all closed round trips';
  if (sessions != null) {
    const start = rows[0]?.at;
    // Since the first decision of the window (the scorecard reads its own clock, so one second of slack).
    cardDays = start == null ? 0 : Math.max(0, Date.now() - Date.parse(start) + 1000) / 86_400_000;
    cardCovers = start == null
      ? 'no round trips (no journal decisions in this window)'
      : `round trips closed since ${start}, the start of the last ${sessions} session(s) with decisions`;
  }
  const profile = buildTraderProfile({
    decisions: rows,
    card: scorecard({ days: cardDays }),
    cardCovers,
    settings: {
      targetInvestedPct: policy.risk.targetInvestedPct ?? null,
      minInvestedPct: policy.risk.minInvestedPct ?? null,
      maxEntriesPerDay: policy.risk.maxEntriesPerDay ?? null,
      minRewardRisk: policy.risk.minRewardRisk ?? null,
    },
    investedPct: getLastTick()?.portfolio?.grossDeployedPct ?? null,
  });
  return JSON.stringify(profile);
}

export const TRADER_PROFILE_TOOL = {
  name: 'get_trader_profile',
  description: "A plain portrait of how the trader behaves, from real records: entries versus waiting per session, average hold time, win rate and expectancy (with the t-statistic caveat and a clear 'sample too small' note under 10 closed round trips), stop discipline, exits by stated reason, how closely it follows the saved settings (invested % against target/floor, entries per day against the cap), the reasons it cites most when it declines, and a short list of tendencies, each with the number of records behind it. Returns JSON plus a short plain-English summary. Use it for 'what kind of trader are you', 'explain the trader', or before suggesting a settings change. Optional days (calendar days back) or sessions (last N sessions with decisions). Read-only.",
  input_schema: {
    type: 'object',
    properties: {
      days: { type: 'number', description: 'Calendar days back from now.' },
      sessions: { type: 'number', description: 'The last N sessions (days) that have journal rows.' },
    },
    required: [],
  },
};
