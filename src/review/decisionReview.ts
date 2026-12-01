/**
 * Decision review: the whole journal for a window, summarised exactly, for the assistant's
 * "why didn't you / why did you" answers. It never pages or stops at a limit, and it never
 * shortens a reason (see memory never-truncate-trader-text): the summary is small because it
 * counts, not because it cuts.
 */
import { readDecisionsNewestFirst } from '../journal/journal';
import { canonicalSymbol } from '../core/symbols';
import { etDateOf } from '../core/time';
import type { DecisionRecord } from '../journal/types';

export interface DecisionReviewOptions {
  /** Look back this many calendar days from `now`. */
  days?: number;
  /** Or: the last N sessions (days) that have any journal rows. */
  sessions?: number;
  since?: string;
  until?: string;
  symbol?: string;
  now?: number;
}

/** Plain themes a decline reason can fall under, first match wins per theme (a reason may hit several). */
const THEMES: Array<[string, RegExp]> = [
  ['volume low', /\b(low|thin|light|weak|poor|below[- ]average)\b.{0,25}\bvolume\b|\bvolume\b.{0,30}\b(low|thin|light|weak|poor|dry|below|fading|lacking)\b|\brvol\b.{0,15}<|\bunder[- ]?volume/i],
  ['extended / RSI high', /\bextended\b|\boverextended\b|\boverbought\b|\brsi\b.{0,20}(high|7\d|8\d|9\d|>)|\bchas(e|ing)\b|\bstretched\b|\bfar above\b/i],
  ['reward:risk marginal', /reward\s*:?\s*risk|\br:r\b|\brr\b\s*[<≈~]?\s*\d|\b\d(\.\d+)?\s*:\s*1\b|reward_risk/i],
  ['wait for fresher tape', /\bwait\b|\bfresh(er)?\b|\bconfirm(ation)?\b|\bpullback\b|\bretest\b|\bnext (session|bar|day)\b|\bstale\b|\bnot yet\b/i],
  ['no clear trend or setup', /\bno (clear )?(trend|setup|edge|catalyst|signal)\b|\bchoppy\b|\bsideways\b|\bmixed\b|\bunclear\b|\bweak (trend|signal)/i],
  ['already exposed / concentration', /\bexposure\b|\bconcentrat|\bcorrelat|\bsector\b|\balready (hold|own|have)|\bcash\b.{0,20}\b(low|limit)/i],
  ['news / event risk', /\bearnings\b|\bfomc\b|\bcpi\b|\bevent risk\b|\bnews\b|\bmacro\b/i],
  ['market regime weak', /\bregime\b|\brisk[- ]off\b|\bmarket (is )?(weak|down|selling)|\bvix\b|\bbroad(er)? market/i],
  ['stop too wide / sizing', /\bstop\b.{0,20}\b(wide|far)\b|\bwide stop\b|\bsize\b.{0,20}\btoo small\b|\batr\b.{0,20}\b(wide|large|high)/i],
];

const BLOCK_KINDS = new Set(['veto', 'rejected']);
const DECLINE_KINDS = new Set(['skip', 'hold']);

function themesOf(text: string): string[] {
  return THEMES.filter(([, re]) => re.test(text)).map(([name]) => name);
}

/** The one stated reason of a decision, whole. */
function reasonOf(r: DecisionRecord): string {
  return r.rationale ?? '';
}

const dayOf = (r: DecisionRecord) => etDateOf(Date.parse(r.at)) ?? r.at.slice(0, 10);

function inc(map: Record<string, number>, key: string, by = 1) { map[key] = (map[key] ?? 0) + by; }
const sortedCounts = (map: Record<string, number>) =>
  Object.fromEntries(Object.entries(map).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));

/** Pure: builds the review from journal rows given in any order. */
export function buildDecisionReview(all: DecisionRecord[], opts: DecisionReviewOptions = {}) {
  const key = opts.symbol ? canonicalSymbol(opts.symbol) : null;
  const time = (name: 'since' | 'until', v?: string) => {
    if (v == null) return null;
    const t = Date.parse(v);
    if (!Number.isFinite(t)) throw new Error(`${name} must be an ISO date or time`);
    return t;
  };
  let since = time('since', opts.since);
  const until = time('until', opts.until);
  const now = opts.now ?? Date.now();
  if (since == null && opts.days != null && opts.sessions == null) since = now - Math.max(0, opts.days) * 86_400_000;

  let rows = all
    .filter(r => (since == null || Date.parse(r.at) >= since) && (until == null || Date.parse(r.at) < until)
      && (!key || (r.symbol != null && canonicalSymbol(r.symbol) === key)))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.id.localeCompare(b.id));
  if (opts.sessions != null) {
    const keep = new Set([...new Set(rows.map(dayOf))].sort().slice(-Math.max(1, opts.sessions)));
    rows = rows.filter(r => keep.has(dayOf(r)));
  }

  const byKind: Record<string, number> = {};
  const bySession: Record<string, Record<string, number>> = {};
  const byReviewDecision: Record<string, number> = {};
  for (const r of rows) {
    inc(byKind, r.kind);
    const day = dayOf(r);
    (bySession[day] ??= {});
    inc(bySession[day], r.kind);
    inc(bySession[day], 'total');
    if (r.reviewDecision) inc(byReviewDecision, r.reviewDecision);
  }

  // Blocks: the guard or the venue refused, so it was never the trader's judgement.
  const blockedByRule: Record<string, { count: number; symbols: string[]; examples: Array<{ at: string; symbol: string | null; reason: string }> }> = {};
  for (const r of rows.filter(r => BLOCK_KINDS.has(r.kind))) {
    const rule = r.kind === 'rejected' ? 'venue_rejected' : (r.vetoRule ?? 'unknown_rule');
    const b = (blockedByRule[rule] ??= { count: 0, symbols: [], examples: [] });
    b.count++;
    if (r.symbol && !b.symbols.includes(r.symbol)) b.symbols.push(r.symbol);
    b.examples.push({ at: r.at, symbol: r.symbol, reason: r.venueMessage ?? reasonOf(r) });
  }

  // Judgement declines: the trader chose not to act (skip on a stock not held, hold on one held).
  const declines = rows.filter(r => DECLINE_KINDS.has(r.kind));
  const themeCounts: Record<string, { count: number; symbols: string[] }> = {};
  const exactReasons = new Map<string, { count: number; symbols: Set<string> }>();
  let unthemed = 0;
  for (const r of declines) {
    const text = reasonOf(r);
    const themes = themesOf(text);
    if (!themes.length) unthemed++;
    for (const t of themes) {
      const e = (themeCounts[t] ??= { count: 0, symbols: [] });
      e.count++;
      if (r.symbol && !e.symbols.includes(r.symbol)) e.symbols.push(r.symbol);
    }
    const norm = text.trim();
    if (norm) {
      const e = exactReasons.get(norm) ?? { count: 0, symbols: new Set<string>() };
      e.count++;
      if (r.symbol) e.symbols.add(r.symbol);
      exactReasons.set(norm, e);
    }
  }
  const declineThemes = Object.entries(themeCounts)
    .sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]))
    .map(([theme, v]) => ({ theme, count: v.count, symbols: v.symbols }));
  const repeatedReasons = [...exactReasons.entries()].filter(([, v]) => v.count > 1)
    .sort((a, b) => b[1].count - a[1].count)
    .map(([reason, v]) => ({ reason, count: v.count, symbols: [...v.symbols] }));

  // Plans: an allowed entry plan followed by a skip is the trader declining something the rules allowed.
  const plans = declines.filter(r => r.entryPlan);
  const planRefusals: Record<string, number> = {};
  for (const r of plans) for (const code of r.entryPlan!.refusals ?? []) inc(planRefusals, code);
  const entryPlans = {
    declinesWithPlan: plans.length,
    allowedButDeclined: plans.filter(r => r.entryPlan!.allowed).map(r => ({
      at: r.at, symbol: r.symbol, rewardRisk: r.entryPlan!.rewardRisk, maxQty: r.entryPlan!.maxQty, reason: reasonOf(r),
    })),
    refusedByPlanRules: sortedCounts(planRefusals),
  };

  // Candidates: every symbol's decisions in order, with the trader's own words.
  const candidates: Record<string, unknown[]> = {};
  for (const r of rows) {
    const sym = r.symbol ?? '(none)';
    const row: Record<string, unknown> = { at: r.at, kind: r.kind, reason: reasonOf(r) };
    if (r.vetoRule) row.vetoRule = r.vetoRule;
    if (r.venueMessage) row.venueMessage = r.venueMessage;
    if (r.reviewDecision) row.reviewDecision = r.reviewDecision;
    if (r.orderStatus) row.orderStatus = r.orderStatus;
    if (r.entryPlan) row.entryPlan = { allowed: r.entryPlan.allowed, rewardRisk: r.entryPlan.rewardRisk, maxQty: r.entryPlan.maxQty, refusals: r.entryPlan.refusals };
    (candidates[sym] ??= []).push(row);
  }

  return {
    window: { from: rows[0]?.at ?? null, to: rows[rows.length - 1]?.at ?? null, symbol: key, sessions: Object.keys(bySession).length },
    totalDecisions: rows.length,
    countsByKind: sortedCounts(byKind),
    countsByReviewDecision: sortedCounts(byReviewDecision),
    perSession: bySession,
    entriesPlaced: rows.filter(r => r.kind === 'entry').length,
    blocked: { total: rows.filter(r => BLOCK_KINDS.has(r.kind)).length, byRule: blockedByRule },
    declined: { total: declines.length, withoutThemeMatch: unthemed, themes: declineThemes, repeatedReasons },
    entryPlans,
    candidates,
  };
}

/** The tool: reads the whole journal, no limit. */
export function toolGetDecisionReview(input: Record<string, unknown>): string {
  const num = (k: string) => {
    if (input[k] == null) return undefined;
    const n = Number(input[k]);
    if (!Number.isFinite(n) || n < 0) throw new Error(`${k} must be a positive number`);
    return n;
  };
  const review = buildDecisionReview(readDecisionsNewestFirst(), {
    days: num('days'), sessions: num('sessions'),
    since: input.since != null ? String(input.since) : undefined,
    until: input.until != null ? String(input.until) : undefined,
    symbol: input.symbol != null ? String(input.symbol) : undefined,
  });
  return JSON.stringify(review);
}

export const DECISION_REVIEW_TOOL = {
  name: 'get_decision_review',
  description: "Read the trader's WHOLE decision journal for a window and get an exact summary: counts by kind (entry, exit, hold, skip, veto...), per-session counts, every candidate's decisions in order with the trader's own full reason, entry plans that were allowed versus what the trader then did, guard/venue blocks (risk data missing, entry cap, cooldown) kept apart from the trader's own judgement declines, and the most repeated decline reasons grouped by theme with counts. Use it for any 'why didn't you enter / why did you sell' question instead of paging get_journal. Give days (calendar days back), or sessions (last N sessions with decisions), or since/until; symbol is optional. Read-only.",
  input_schema: {
    type: 'object',
    properties: {
      days: { type: 'number', description: 'Calendar days back from now.' },
      sessions: { type: 'number', description: 'The last N sessions (days) that have journal rows.' },
      since: { type: 'string', description: 'ISO date or time, inclusive.' },
      until: { type: 'string', description: 'ISO date or time, exclusive.' },
      symbol: { type: 'string', description: 'Only this stock.' },
    },
    required: [],
  },
};
