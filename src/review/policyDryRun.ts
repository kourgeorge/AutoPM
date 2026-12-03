/**
 * Dry run for a proposed settings change: which recent declined or blocked decisions would have
 * gone through under the new values, using only what the journal saved (the entry plan's
 * reward:risk and refusal codes, and the guard's veto rule). Read-only; nothing is saved.
 *
 * It is honest about its limits: a setting it cannot replay from saved facts is listed under
 * `notTestable` rather than guessed at.
 */
import { readDecisionsNewestFirst } from '../journal/journal';
import { getPolicy } from '../policy/load';
import { etDateOf } from '../core/time';
import type { DecisionRecord } from '../journal/types';

export interface ProposedValues {
  minRewardRisk?: number;
  maxEntriesPerDay?: number | null;
  [other: string]: unknown;
}

const DECLINED_OR_BLOCKED = new Set(['skip', 'hold', 'veto', 'rejected']);
const TESTABLE = new Set(['minRewardRisk', 'maxEntriesPerDay']);
const dayOf = (r: DecisionRecord) => etDateOf(Date.parse(r.at)) ?? r.at.slice(0, 10);

interface Row { at: string; symbol: string | null; kind: string; why: string }

/**
 * Reward:risk from the levels the decision intended (entries and vetoes carry no entry plan):
 * (target - price) / (price - stop). Null when a level is missing or the risk is not positive.
 */
function intendedRewardRisk(r: DecisionRecord): number | null {
  const price = r.intendedPrice ?? r.price;
  const stop = r.intendedStop, target = r.intendedTarget;
  if (price == null || stop == null || target == null) return null;
  const risk = price - stop;
  if (!(risk > 0)) return null;
  const ratio = (target - price) / risk;
  return Number.isFinite(ratio) ? ratio : null;
}

export function buildPolicyDryRun(all: DecisionRecord[], proposed: ProposedValues, opts: { days?: number; now?: number } = {}) {
  const now = opts.now ?? Date.now();
  const since = opts.days != null ? now - opts.days * 86_400_000 : null;
  const rows = all.filter(r => since == null || Date.parse(r.at) >= since)
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.id.localeCompare(b.id));

  const wouldPass: Row[] = [];
  const stillBlocked: Row[] = [];
  const newlyRefused: Row[] = [];
  const rr = proposed.minRewardRisk;
  const cap = proposed.maxEntriesPerDay;
  const placedByDay: Record<string, number> = {};

  for (const r of rows) {
    const day = dayOf(r);
    const base = { at: r.at, symbol: r.symbol, kind: r.kind };
    if (r.kind === 'entry' && r.executed) {
      placedByDay[day] = (placedByDay[day] ?? 0) + 1;
      const ratio = r.entryPlan?.rewardRisk ?? intendedRewardRisk(r);
      if (typeof rr === 'number' && ratio != null && ratio + 1e-10 < rr) {
        newlyRefused.push({ ...base, why: `reward:risk ${ratio.toFixed(2)} is below the proposed ${rr}` });
      }
      continue;
    }
    if (!DECLINED_OR_BLOCKED.has(r.kind)) continue;

    // Entry cap: a guard block that would not have happened with a looser (or no) cap.
    if (r.vetoRule === 'max_entries_today' && cap !== undefined) {
      const placed = placedByDay[day] ?? 0;
      if (cap === null || placed < cap) wouldPass.push({ ...base, why: `blocked by the daily entry cap with ${placed} entries already placed; the proposed cap ${cap === null ? 'is off' : `is ${cap}`}` });
      else stillBlocked.push({ ...base, why: `${placed} entries already placed that day, proposed cap ${cap}` });
      continue;
    }

    // Reward:risk: the saved plan refused on it, or the guard vetoed on it (no plan; use the intended levels).
    if (typeof rr !== 'number') continue;
    const plan = r.entryPlan;
    let ratio: number | null = null;
    let others: string[] = [];
    if (plan && (plan.refusals ?? []).includes('reward_risk_too_low') && plan.rewardRisk != null) {
      ratio = plan.rewardRisk;
      others = plan.refusals.filter(c => c !== 'reward_risk_too_low');
    } else if (r.vetoRule === 'reward_risk_too_low') {
      ratio = plan?.rewardRisk ?? intendedRewardRisk(r);
    }
    if (ratio == null) continue;
    if (ratio + 1e-10 >= rr && others.length === 0) {
      wouldPass.push({ ...base, why: `reward:risk ${ratio.toFixed(2)} meets the proposed ${rr}` });
    } else {
      stillBlocked.push({ ...base, why: others.length ? `also refused on ${others.join(', ')}` : `reward:risk ${ratio.toFixed(2)} is still below ${rr}` });
    }
  }

  const given = Object.keys(proposed).filter(k => proposed[k] !== undefined);
  const notTestable = given.filter(k => !TESTABLE.has(k));
  const current = getPolicy().risk as unknown as Record<string, unknown>;
  const proposedVsCurrent = Object.fromEntries(given.map(k => [k, { current: current[k] ?? null, proposed: proposed[k] }]));
  return {
    dryRun: true,
    saved: false,
    window: { from: rows[0]?.at ?? null, to: rows[rows.length - 1]?.at ?? null, decisionsLooked: rows.length },
    proposedVsCurrent,
    wouldHavePassed: { count: wouldPass.length, examples: wouldPass },
    stillBlocked: { count: stillBlocked.length, examples: stillBlocked },
    executedEntriesThatWouldBeRefused: { count: newlyRefused.length, examples: newlyRefused },
    notTestable,
    note: (notTestable.length ? `${notTestable.join(', ')} cannot be replayed from the saved journal; judge it from the review and profile instead. ` : '')
      + 'Passing a check here does not mean the trade would have made money.',
  };
}

export function toolProposePolicyChanges(input: Record<string, unknown>): string {
  const { days, ...values } = input;
  const proposed: ProposedValues = {};
  for (const [k, v] of Object.entries(values)) {
    if (v === undefined) continue;
    if (v !== null && typeof v !== 'number') throw new Error(`${k} must be a number (or null to turn off)`);
    proposed[k] = v;
  }
  if (!Object.keys(proposed).length) throw new Error('give at least one proposed value');
  const d = days == null ? 14 : Number(days);
  if (!Number.isFinite(d) || d <= 0) throw new Error('days must be a positive number');
  return JSON.stringify(buildPolicyDryRun(readDecisionsNewestFirst(), proposed, { days: d }));
}

export const PROPOSE_POLICY_CHANGES_TOOL = {
  name: 'propose_policy_changes',
  description: "Dry run of proposed numeric settings (same names and units as update_trading_settings, e.g. minRewardRisk 1.5, maxEntriesPerDay 4, targetInvestedPct 70). Reads the saved journal and entry plans and tells which recent declined or blocked decisions would have passed under the new values, which would still be blocked, and which placed entries would be refused under a stricter value. Only minRewardRisk and maxEntriesPerDay can be replayed; others are listed as not testable. Nothing is saved. Call it before asking the operator to confirm a change.",
  input_schema: {
    type: 'object',
    properties: {
      minRewardRisk: { type: 'number' },
      maxEntriesPerDay: { type: ['integer', 'null'] },
      lossCooldownHours: { type: ['number', 'null'] },
      targetInvestedPct: { type: 'number' },
      minInvestedPct: { type: 'number' },
      positionSizePct: { type: 'number' },
      riskPerTradePct: { type: 'number' },
      maxPositions: { type: 'integer' },
      days: { type: 'number', description: 'Calendar days of journal to replay (default 14).' },
    },
    required: [],
  },
};
