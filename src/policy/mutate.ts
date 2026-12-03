/**
 * Settings changes made from the account chat. The dashboard saves through `saveStrategy`
 * directly; this applies a partial change on top of the saved settings and goes through the
 * same validation, conflict check and change history.
 */

import { dump as dumpYaml, load as parseYamlDoc } from 'js-yaml';
import { appendRecord, readRecords } from '../core/storage';
import { parsePolicy, readPolicyText, saveStrategy, getPolicyHash } from './load';

export interface TradingSettingsUpdate {
  /** Add these symbols to the watchlist (idempotent). */
  addToWatchlist?: string[];
  /** Remove these symbols from the watchlist. */
  removeFromWatchlist?: string[];
  /** Replace the entire watchlist. */
  setWatchlist?: string[];
  /** risk.maxPositions */
  maxPositions?: number;
  /** risk.positionSizePct — fraction, e.g. 0.03 for 3% */
  positionSizePct?: number;
  /** risk.stopLossAtrMult */
  stopLossAtrMult?: number;
  /** risk.maxDailyLossPct — fraction, e.g. 0.03 for 3% */
  maxDailyLossPct?: number;
  /** risk.maxGrossExposurePct — fraction of equity, e.g. 0.8 for 80% */
  maxGrossExposurePct?: number;
  /** risk.riskPerTradePct — percentage points, e.g. 0.5 for 0.5% */
  riskPerTradePct?: number;
  /** risk.targetVolatilityPct — percentage points, e.g. 12 for 12% a year */
  targetVolatilityPct?: number;
  /** risk.minRewardRisk — e.g. 2 for 2:1 */
  minRewardRisk?: number;
  /** risk.maxSingleWeightPct — percentage points */
  maxSingleWeightPct?: number;
  /** risk.maxSectorWeightPct — percentage points */
  maxSectorWeightPct?: number;
  /** risk.targetInvestedPct — percentage points of equity, e.g. 80 for 80% */
  targetInvestedPct?: number;
  /** risk.minInvestedPct — percentage points of equity, e.g. 60 for 60% */
  minInvestedPct?: number;
  /** risk.maxEntriesPerDay — new entries per trading day; null turns the cap off */
  maxEntriesPerDay?: number | null;
  /** risk.lossCooldownHours — hours before re-buying a symbol after a loss; null turns it off */
  lossCooldownHours?: number | null;
  /** risk.trailingStopAtrMult — ATR multiples below the high since entry; null turns it off */
  trailingStopAtrMult?: number | null;
  /** Why the change is made; saved in the change history when something was applied. */
  reason?: string;
}

/** One saved settings change made through `updateTradingSettings`. */
export interface PolicyChangeRecord {
  at: string;
  version: number;
  applied: string[];
  reason: string | null;
  /** Who saved it: the account chat ('assistant') or the Strategy form ('dashboard'). Older records have none. */
  source?: 'assistant' | 'dashboard';
}

/** The change history, oldest first. */
export function readPolicyChanges(limit?: number): PolicyChangeRecord[] {
  return readRecords<PolicyChangeRecord>('policy-changes', limit);
}

function savePolicyChange(record: PolicyChangeRecord): void {
  try { appendRecord('policy-changes', `policy-change:v${record.version}:${record.at}`, record.at, record); }
  catch { /* the settings are saved; a failed history line must not report the save as failed */ }
}

/** Every setting that differs between two saved settings objects, as `path: old → new` lines. */
export function describeSettingsChanges(before: unknown, after: unknown, path = ''): string[] {
  const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
  if (isObj(before) && isObj(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])];
    return keys.filter(k => !(path === '' && (k === 'version' || k === 'immutable')))
      .flatMap(k => describeSettingsChanges(before[k], after[k], path ? `${path}.${k}` : k));
  }
  if (JSON.stringify(before) === JSON.stringify(after)) return [];
  const show = (v: unknown) => v === undefined ? 'not configured' : Array.isArray(v) ? `[${v.join(', ')}]` : typeof v === 'object' && v ? JSON.stringify(v) : String(v);
  return [`${path}: ${show(before)} → ${show(after)}`];
}

/** Record a save made from the dashboard's Strategy form (no reason is asked there). */
export function recordDashboardSave(before: { policy: unknown; playbook: string }, after: { policy: { version: number }; playbook: string }): void {
  const applied = describeSettingsChanges(before.policy, after.policy);
  if (before.playbook !== after.playbook) applied.push('playbook edited');
  if (applied.length === 0) return;
  const at = new Date().toISOString();
  savePolicyChange({ at, version: after.policy.version, applied, reason: null, source: 'dashboard' });
}

export type UpdateTradingSettingsResult =
  | { ok: true;  applied: string[]; version: number }
  | { ok: false; errors: string[] };

export function updateTradingSettings(changes: TradingSettingsUpdate): UpdateTradingSettingsResult {
  let text: string;
  try {
    text = readPolicyText();
  } catch (err: any) {
    return { ok: false, errors: [`cannot read policy: ${err.message}`] };
  }

  let doc: any;
  try {
    doc = parseYamlDoc(text);
  } catch (err: any) {
    return { ok: false, errors: [`cannot parse current policy: ${err.message}`] };
  }

  // A policy missing either section is a broken file, not a mutation to apply blindly:
  // `doc.strategy.watchlist = ...` throws a TypeError on an absent section, and a THROW from
  // here escapes past every caller, which all expect the `{ ok: false }` channel.
  if (doc == null || typeof doc !== 'object') {
    return { ok: false, errors: ['policy.yaml did not parse to an object'] };
  }
  for (const section of ['strategy', 'risk'] as const) {
    if (doc[section] == null || typeof doc[section] !== 'object') {
      return { ok: false, errors: [`policy.yaml has no ${section} section — refusing to create one`] };
    }
  }

  const applied: string[] = [];

  // ── Watchlist ──────────────────────────────────────────────────────────────
  let watchlist: string[] = Array.isArray(doc.strategy.watchlist)
    ? [...doc.strategy.watchlist]
    : [];

  if (changes.setWatchlist) {
    const prev = watchlist.join(', ');
    watchlist = [...changes.setWatchlist];
    applied.push(`watchlist replaced [${prev}] → [${watchlist.join(', ')}]`);
  } else {
    if (changes.addToWatchlist?.length) {
      const toAdd = changes.addToWatchlist.filter(s => !watchlist.includes(s));
      if (toAdd.length) {
        watchlist = [...watchlist, ...toAdd];
        applied.push(`watchlist +[${toAdd.join(', ')}]`);
      }
    }
    if (changes.removeFromWatchlist?.length) {
      const removed = changes.removeFromWatchlist.filter(s => watchlist.includes(s));
      if (removed.length) {
        watchlist = watchlist.filter(s => !changes.removeFromWatchlist!.includes(s));
        applied.push(`watchlist -[${removed.join(', ')}]`);
      }
    }
  }
  doc.strategy.watchlist = watchlist;

  // ── Risk ───────────────────────────────────────────────────────────────────
  const riskFields: Array<[keyof TradingSettingsUpdate & keyof typeof doc.risk, string]> = [
    ['maxPositions',      'risk.maxPositions'],
    ['positionSizePct',   'risk.positionSizePct'],
    ['stopLossAtrMult',   'risk.stopLossAtrMult'],
    ['maxDailyLossPct',   'risk.maxDailyLossPct'],
    ['maxGrossExposurePct', 'risk.maxGrossExposurePct'],
    ['riskPerTradePct',   'risk.riskPerTradePct'],
    ['targetVolatilityPct', 'risk.targetVolatilityPct'],
    ['minRewardRisk',     'risk.minRewardRisk'],
    ['maxSingleWeightPct', 'risk.maxSingleWeightPct'],
    ['maxSectorWeightPct', 'risk.maxSectorWeightPct'],
    ['targetInvestedPct', 'risk.targetInvestedPct'],
    ['minInvestedPct',    'risk.minInvestedPct'],
    ['maxEntriesPerDay',  'risk.maxEntriesPerDay'],
    ['lossCooldownHours', 'risk.lossCooldownHours'],
    ['trailingStopAtrMult', 'risk.trailingStopAtrMult'],
  ];
  for (const [field, label] of riskFields) {
    const v = changes[field as keyof TradingSettingsUpdate];
    if (v !== undefined) {
      const prev = doc.risk[field] ?? 'not configured';
      doc.risk[field] = v;
      applied.push(`${label}: ${prev} → ${v}`);
    }
  }

  if (applied.length === 0) {
    return { ok: true, applied: [], version: doc.version };
  }

  doc.version = (doc.version ?? 0) + 1;

  const newText = dumpYaml(doc, { lineWidth: -1 });

  // Validate before touching disk
  const validation = parsePolicy(newText);
  if (!validation.ok) {
    return { ok: false, errors: validation.errors };
  }

  // saveStrategy assigns the real next version and re-checks nothing changed underneath us.
  let version: number;
  try { version = saveStrategy(doc, getPolicyHash()).policy.version; }
  catch (err: any) { return { ok: false, errors: [err.message] }; }
  const reason = typeof changes.reason === 'string' && changes.reason.trim() ? changes.reason.trim() : null;
  const at = new Date().toISOString();
  savePolicyChange({ at, version, applied, reason, source: 'assistant' });
  return { ok: true, applied, version };
}
