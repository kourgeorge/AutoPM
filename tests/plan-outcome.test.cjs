const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const root = path.resolve(__dirname, '..');
Object.assign(process.env, {
  DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'autotrade-plan-outcome-')),
  BROKER: 'alpaca', HEADLESS: '1', AI_PROVIDER: 'ollama', AI_API_KEY: 'test',
  ALPACA_KEY_ID: 'test', ALPACA_SECRET_KEY: 'test', ALPACA_BASE_URL: 'https://paper-api.alpaca.markets',
});
require('ts-node/register');
const from = name => require(root + '/src/' + name);
const storage = from('core/storage');
const barSource = from('collect/barSource');
const { gradePlan, planOutcomes, reasonGroups } = from('review/planOutcome');
const { recordFills } = from('review/fills');
const { executeDecisionTool, DECISION_TOOL_DEFINITIONS } = from('tools/decisionTools');
after(() => storage.closeStorage());

// Daily bars from 2026-10-01 (the decision day), one per calendar day; `shape(i)` overrides session i (1 = first after).
const DAY0 = Date.parse('2026-10-01T04:00:00Z');
function bars(n, shape = () => ({})) {
  return Array.from({ length: n + 1 }, (_, i) => ({ t: new Date(DAY0 + i * 86400000).toISOString(), o: 100, h: 102, l: 98, c: 101, v: 1000, ...(i ? shape(i) : {}) }));
}
const AT = '2026-10-01T15:00:00Z';
const PLAN = { entry: 100, stop: 95, target: 110 };

test('target first is +R, stop first is -1R, both in one bar counts as the stop', () => {
  const hitTarget = gradePlan(PLAN, AT, bars(25, i => i === 3 ? { h: 111, l: 99 } : {}));
  assert.equal(hitTarget.result, 'target_first');
  assert.equal(hitTarget.grossR, 2);
  assert.equal(hitTarget.sessions, 3);

  const hitStop = gradePlan(PLAN, AT, bars(25, i => i === 2 ? { l: 94, h: 103 } : i === 5 ? { h: 120 } : {}));
  assert.equal(hitStop.result, 'stop_first');
  assert.equal(hitStop.grossR, -1);

  const both = gradePlan(PLAN, AT, bars(25, i => i === 4 ? { l: 94, h: 111 } : {}));
  assert.equal(both.result, 'stop_first');
  assert.equal(both.bothInOneBar, true);
  assert.equal(both.grossR, -1);

  const gap = gradePlan(PLAN, AT, bars(25, i => i === 1 ? { o: 90, l: 89, h: 92 } : {}));
  assert.equal(gap.grossR, -2, 'a gap below the stop fills at the open');
});

test('neither level within 20 sessions is marked to the 20th close; fewer sessions stays open', () => {
  const marked = gradePlan(PLAN, AT, bars(30, i => i === 20 ? { c: 102 } : i === 25 ? { h: 130 } : {}));
  assert.equal(marked.result, 'neither_marked');
  assert.equal(marked.sessions, 20);
  assert.ok(Math.abs(marked.grossR - 0.4) < 1e-9);

  const open = gradePlan(PLAN, AT, bars(10));
  assert.equal(open.result, 'still_open');
  assert.equal(open.grossR, null);

  assert.equal(gradePlan(PLAN, AT, bars(25).slice(1)).result, 'no_data', 'bars starting after the decision cannot grade it');
  assert.equal(gradePlan({ entry: 100, stop: 101, target: 110 }, AT, bars(25)).result, 'no_data');
});

test('the round-trip cost is taken off in R', () => {
  const g = gradePlan(PLAN, AT, bars(25, i => i === 3 ? { h: 111 } : {}), 20, 50);
  assert.ok(Math.abs(g.rAfterCost - 1.9) < 1e-9, '50 bps of 100 = 0.5, a tenth of the 5 risk');
});

test('reason groups reuse the decision review themes plus spread / stale / below gate', () => {
  assert.ok(reasonGroups('reward:risk only 1.6').includes('reward:risk marginal'));
  assert.ok(reasonGroups('spread is 40 bps, too wide').includes('spread wide'));
  assert.ok(reasonGroups('composite is below the gate').includes('below gate'));
  assert.deepEqual(reasonGroups('meh'), ['no theme match']);
});

test('summary puts skipped plans and taken trades side by side, and by skip reason with counts', async () => {
  const base = { actor: 'trader', triggerEventId: null, executed: false, qty: null, price: null, atrAtEntry: null, brokerOrderId: null,
    vetoRule: null, venueMessage: null, venueStopId: null, venueStopMissing: null, pnl: null, policyVersion: 1 };
  let n = 0;
  const put = (at, extra) => { const id = `${extra.kind}:${extra.symbol}:${at}:${n++}`; storage.appendRecord('journal', id, at, { ...base, id, at, ...extra }); };
  const plan = { intendedPrice: 100, intendedStop: 95, intendedTarget: 110 };
  put(AT, { kind: 'skip', symbol: 'AAA', rationale: 'skip: reward:risk is only 1.8 here.', ...plan });
  put('2026-10-01T15:10:00Z', { kind: 'skip', symbol: 'AAA', rationale: 'skip: reward:risk is only 1.8 again.', ...plan });
  put(AT, { kind: 'skip', symbol: 'BBB', rationale: 'skip: the spread is too wide.', ...plan });
  put(AT, { kind: 'skip', symbol: 'CCC', rationale: 'skip: spread wide and reward:risk 1.5.', ...plan });
  put(AT, { kind: 'skip', symbol: 'EEE', rationale: 'skip: no plan was run.', intendedStop: null, intendedTarget: null });
  put(AT, { kind: 'entry', symbol: 'DDD', rationale: 'Breakout.', executed: true, brokerOrderId: 'po-1', intendedStop: 95, intendedTarget: 110 });
  put('2026-10-10T15:00:00Z', { kind: 'exit', symbol: 'DDD', rationale: 'Took profit.', executed: true, brokerOrderId: 'po-2', intendedStop: null, intendedTarget: null });
  const fill = (id, side, price, at) => ({ execId: 'pe-' + id, brokerOrderId: 'po-' + id, permId: null, symbol: 'DDD', side, qty: 2, price, fee: null, at });
  recordFills([fill(1, 'buy', 100, AT), fill(2, 'sell', 108, '2026-10-10T15:00:00Z')]);

  const series = {
    AAA: bars(25, i => i === 3 ? { h: 111 } : {}),
    BBB: bars(25, i => i === 2 ? { l: 94 } : {}),
    CCC: bars(25, i => i === 2 ? { l: 94, h: 111 } : {}),
    DDD: bars(25, i => i === 4 ? { h: 112 } : {}),
  };
  const real = barSource.collectBars;
  barSource.collectBars = async s => ({ value: series[s] ?? [], source: 'test', stale: false });
  try {
    const out = await planOutcomes({ days: 365 });
    assert.equal(out.hypothetical, true);
    const s = out.summary;
    assert.equal(s.skippedWithPlan.count, 3, 'one AAA per day, no-plan skip left out');
    assert.equal(s.skippedWithPlan.targetFirst, 1);
    assert.equal(s.skippedWithPlan.stopFirst, 2);
    assert.ok(Math.abs(s.skippedWithPlan.winRate - 1 / 3) < 1e-9);
    assert.ok(Math.abs(s.skippedWithPlan.avgGrossR - 0) < 1e-9, '(+2 -1 -1) / 3');
    assert.match(s.skippedWithPlan.evidence, /not evidence/);
    assert.equal(s.taken.planReplay.count, 1);
    assert.equal(s.taken.planReplay.targetFirst, 1);
    assert.equal(s.taken.actualFromFills.count, 1);
    assert.ok(Math.abs(s.taken.actualFromFills.avgR - 1.6) < 1e-9);
    const group = name => s.skippedByReason.find(g => g.group === name);
    assert.equal(group('spread wide').count, 2);
    assert.equal(group('spread wide').stopFirst, 2);
    assert.equal(group('reward:risk marginal').count, 2);
    assert.equal(group('reward:risk marginal').targetFirst, 1);
    assert.ok(out.caveats[0].startsWith('HYPOTHETICAL'));

    // The same answer through the trader/assistant tool.
    const viaTool = JSON.parse(await executeDecisionTool('get_decision_followup', { planOutcome: true, days: 365 }));
    assert.equal(viaTool.summary.skippedWithPlan.count, 3);
    assert.ok(viaTool.evidenceId, 'saved as evidence like the passive follow-up');
    const schema = DECISION_TOOL_DEFINITIONS.find(t => t.name === 'get_decision_followup');
    assert.ok(JSON.stringify(schema).includes('planOutcome'));
  } finally { barSource.collectBars = real; }
});
