const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const root = path.resolve(__dirname, '..');
Object.assign(process.env, {
  DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'autotrade-trader-profile-')),
  BROKER: 'alpaca', HEADLESS: '1', AI_PROVIDER: 'ollama', AI_API_KEY: 'test',
  ALPACA_KEY_ID: 'test', ALPACA_SECRET_KEY: 'test', ALPACA_BASE_URL: 'https://paper-api.alpaca.markets',
});
require('ts-node/register');
const from = name => require(root + '/src/' + name);
const storage = from('core/storage');
const journal = from('journal/journal');
const { recordFills } = from('review/fills');
const { toolGetTraderProfile, buildTraderProfile } = from('review/traderProfile');
const { ASSISTANT_TOOL_NAMES } = from('agents/assistant');
after(() => storage.closeStorage());

let n = 0;
const fill = (symbol, side, qty, price, at) =>
  ({ execId: 'p' + (++n), brokerOrderId: 'po' + n, permId: null, symbol, side, qty, price, fee: null, at });

/** One closed round trip with a journalled entry (stop at 95) and exit. */
function trip(symbol, day, exitPrice, exitWhy) {
  const b = fill(symbol, 'buy', 10, 100, `${day}T14:00:00Z`);
  const s = fill(symbol, 'sell', 10, exitPrice, `${day}T18:00:00Z`);
  put(`${day}T14:00:00.000Z`, { kind: 'entry', symbol, rationale: 'Breakout on volume.', executed: true, qty: 10, price: 100, intendedStop: 95, brokerOrderId: b.brokerOrderId });
  put(`${day}T18:00:00.000Z`, { kind: 'exit', symbol, rationale: exitWhy, executed: true, qty: 10, price: exitPrice, brokerOrderId: s.brokerOrderId });
  recordFills([b, s]);
}

const base = { actor: 'trader', triggerEventId: null, executed: false, qty: null, price: null, intendedStop: null, intendedTarget: null,
  atrAtEntry: null, brokerOrderId: null, vetoRule: null, venueMessage: null, venueStopId: null, venueStopMissing: null, pnl: null, policyVersion: 1 };
function put(at, fields) {
  const id = `${fields.kind}:${fields.symbol}:${at}`;
  storage.appendRecord('journal', id, at, { ...base, id, at, ...fields });
}
let m = 0;
function decline(day, kind, symbol, rationale, entryPlan) {
  const at = `${day}T16:00:${String(m % 60).padStart(2, '0')}.${String(m % 1000).padStart(3, '0')}Z`;
  const id = `${kind}:${symbol}:${at}:${m++}`;
  storage.appendRecord('journal', id, at, { ...base, id, at, kind, symbol, rationale, ...(entryPlan ? { entryPlan } : {}) });
}

test('few round trips: the profile says the sample is too small and still counts behaviour', () => {
  trip('AAA', '2026-11-02', 110, 'Target reached, taking profit.');
  trip('BBB', '2026-11-03', 94, 'Stop hit, the stop was triggered.');
  for (const day of ['2026-11-02', '2026-11-03', '2026-11-04']) {
    for (let i = 0; i < 2; i++) decline(day, 'skip', 'NVDA', 'Volume is 0.6x average, wait for a fresher tape.');
    decline(day, 'hold', 'MSFT', 'Thesis intact, keep it.');
  }
  const p = JSON.parse(toolGetTraderProfile({}));
  assert.equal(p.sample.closedRoundTrips, 2);
  assert.equal(p.sample.tooSmall, true);
  assert.match(p.sample.note, /Sample too small: only 2 closed round trips/);
  assert.match(p.summary, /Sample too small/);
  assert.equal(p.window.sessions, 3);
  assert.equal(p.behaviour.entriesTotal, 2);
  assert.equal(p.behaviour.declinesTotal, 9);
  assert.equal(p.performance.winRatePct, 50);
  assert.equal(p.stopDiscipline.measurable, 2);
  assert.equal(p.stopDiscipline.breached, 1);
  assert.equal(p.exitsByReason['target reached'], 1);
  assert.equal(p.exitsByReason['stop hit'], 1);
  const vol = p.tendencies.find(t => t.statement.startsWith('declines setups with volume under 0.8x'));
  assert.equal(vol.evidenceCount, 6);
  assert.ok(p.decisionThemes.some(t => t.theme === 'wait for fresher tape' && t.count === 6))
  assert.ok(p.tendencies.some(t => t.statement.includes('wait for fresher tape') && t.evidenceCount === 6));
  assert.ok(ASSISTANT_TOOL_NAMES.includes('get_trader_profile'));
});

test('ten or more round trips drop the small-sample wording; settings and reward:risk tendencies are counted', () => {
  for (let i = 0; i < 10; i++) trip('CCC', `2026-11-${String(10 + i).padStart(2, '0')}`, i % 2 ? 108 : 97, 'Thesis broken, exiting.');
  decline('2026-11-04', 'skip', 'AMD', 'Reward:risk is thin, passing.', { evidenceId: null, allowed: true, maxQty: 3, rewardRisk: 2.1, refusals: [] });
  decline('2026-11-04', 'skip', 'AMD', 'Reward:risk is thin, passing.', { evidenceId: null, allowed: true, maxQty: 3, rewardRisk: 2.15, refusals: [] });
  decline('2026-11-04', 'skip', 'AMD', 'Not convinced.', { evidenceId: null, allowed: true, maxQty: 3, rewardRisk: 3.5, refusals: [] });

  const card = require(root + '/src/review/metrics').scorecard();
  assert.equal(card.trades, 12);
  const p = buildTraderProfile({
    decisions: journal.readDecisionsNewestFirst(), card,
    settings: { targetInvestedPct: 60, minInvestedPct: 40, maxEntriesPerDay: 1, minRewardRisk: 2 },
    investedPct: 25,
  });
  assert.equal(p.sample.tooSmall, false);
  assert.equal(p.sample.note, null);
  assert.doesNotMatch(p.summary, /Sample too small/);
  assert.equal(p.sample.closedRoundTrips, 12);
  assert.equal(p.exitsByReason['thesis broken'], 10);
  assert.equal(p.settingsCheck.investedPct, 25);
  assert.ok(p.settingsCheck.notes.some(t => /BELOW the floor of 40%/.test(t)));
  assert.equal(p.settingsCheck.sessionsOverEntryCap, 0);
  const rr = p.tendencies.find(t => t.statement.startsWith('waits when reward:risk is within 10%'));
  assert.equal(rr.evidenceCount, 2);
  assert.equal(p.tendencies.find(t => t.statement.startsWith('passes on setups')).evidenceCount, 3);
  assert.match(p.performance.tStatCaveat, /t-statistic|No t-statistic/);
  assert.equal(buildTraderProfile({ decisions: [], card, settings: p.settingsCheck.saved }).behaviour.entriesPerSession, null);
});

test('sessions: the profile rows and its scorecard cover the same window as the review', () => {
  const { toolGetDecisionReview } = from('review/decisionReview');
  const review = JSON.parse(toolGetDecisionReview({ sessions: 1 }));
  assert.equal(review.rows, undefined, 'the review tool does not send its raw rows');
  const p = JSON.parse(toolGetTraderProfile({ sessions: 1 }));
  assert.deepEqual(p.window, review.window);
  assert.equal(p.window.sessions, 1);
  assert.equal(p.window.from, '2026-11-19T14:00:00.000Z');
  assert.equal(p.behaviour.entriesTotal, review.entriesPlaced);
  // Only the one round trip closed in that last session counts, not all 12 from all time.
  assert.equal(p.sample.closedRoundTrips, 1);
  assert.equal(p.performance.winRatePct, 100);
  assert.match(p.performance.covers, /closed since 2026-11-19T14:00:00\.000Z/);
  assert.match(p.summary, /Closed trades \(round trips closed since 2026-11-19/);
  const all = JSON.parse(toolGetTraderProfile({}));
  assert.equal(all.sample.closedRoundTrips, 12);
  assert.equal(all.performance.covers, 'all closed round trips');
});
