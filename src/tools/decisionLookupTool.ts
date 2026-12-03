import type { ToolDefinition } from '../core/types';

/**
 * The assistant's get_decision_review also answers per-decision questions. Asked "explain the last
 * 10 skip decisions" on 2026-12-03, it called get_decision_review(sessions=10), paged a ~70k summary
 * through get_tool_result 14 times, and still could not list the ten one by one. With `latest` or
 * `latestPerSymbol` the call is answered from the journal one decision at a time instead (the
 * same lookup as get_journal brief / latestPerSymbol), in one small result.
 */
const LOOKUP_PROPERTIES = {
  latest: { type: 'integer', minimum: 1, maximum: 100, description: 'Instead of the summary: the latest N individual decisions, newest first, each with time, symbol, decision, the trader\'s whole reason and the numbers it was based on (basis: price, composite, riskAdjustedScore, stop, target, plan with reward:risk). Combine with kinds, symbol/symbols, days or since/until.' },
  kinds: { type: 'array', items: { type: 'string', enum: ['entry', 'exit', 'hold', 'skip', 'adjustment', 'veto', 'rejected'] }, description: 'With latest or latestPerSymbol: only these kinds. skip = a declined or deferred buy, hold = a holding kept, entry = a buy, exit = a sale.' },
  symbols: { type: 'array', items: { type: 'string' }, maxItems: 50, description: 'With latest: only these stocks. With latestPerSymbol: the stocks to look up.' },
  latestPerSymbol: { type: 'boolean', description: 'Instead of the summary: for each of symbols, its latest decision (whole reason and basis), whether it still stands (stillStands) or what changed since (changedSince), or decision null when none was ever recorded.' },
};

export function withDecisionLookup(def: ToolDefinition): ToolDefinition {
  const schema = def.input_schema as { properties?: Record<string, unknown> };
  return { ...def,
    description: `${def.description} For individual decisions rather than the summary, pass latest (the newest N decisions one by one, filterable by kinds and symbols) or latestPerSymbol with symbols (each stock's latest decision and whether it still stands).`,
    input_schema: { ...def.input_schema, properties: { ...schema.properties, ...LOOKUP_PROPERTIES } } } as ToolDefinition;
}

/** The get_journal input that answers a get_decision_review lookup, or null when the summary was asked for. */
export function decisionLookupInput(input: Record<string, unknown>): Record<string, unknown> | null {
  if (input.latest == null && !input.latestPerSymbol) return null;
  const days = Number(input.days);
  const since = input.since ?? (Number.isFinite(days) && days > 0 ? new Date(Date.now() - days * 86_400_000).toISOString() : undefined);
  const out: Record<string, unknown> = { brief: true, newestFirst: true, limit: Number(input.latest ?? 20),
    latestPerSymbol: input.latestPerSymbol === true, kinds: input.kinds, symbol: input.symbol, symbols: input.symbols, since, until: input.until };
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v != null));
}
