const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const root = path.resolve(__dirname, '..');
Object.assign(process.env, {
  DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'autotrade-decision-review-')),
  BROKER: 'alpaca', HEADLESS: '1', AI_PROVIDER: 'ollama', AI_API_KEY: 'test',
  ALPACA_KEY_ID: 'test', ALPACA_SECRET_KEY: 'test', ALPACA_BASE_URL: 'https://paper-api.alpaca.markets',
});
require('ts-node/register');
const from = name => require(root + '/src/' + name);
const storage = from('core/storage');
const { toolGetDecisionReview, buildDecisionReview } = from('review/decisionReview');
const { ASSISTANT_TOOL_NAMES } = from('agents/assistant');
after(() => storage.closeStorage());

const LONG = 'Skipping NVDA: volume is low at 0.6x average and RSI 78 looks extended, so I will wait for a pullback; the reward:risk is only 1.4 against the 2.0 minimum. ' + 'x'.repeat(900);
const base = { actor: 'trader', triggerEventId: null, executed: false, qty: null, price: null, intendedStop: null, intendedTarget: null,
  atrAtEntry: null, brokerOrderId: null, vetoRule: null, venueMessage: null, venueStopId: null, venueStopMissing: null, pnl: null, policyVersion: 1 };
const days = ['2026-11-23', '2026-11-24', '2026-11-25', '2026-11-27', '2026-11-30'];
let n = 0;
const put = (day, extra) => {
  const at = `${day}T15:${String(Math.floor(n / 60) % 60).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}.${String(n % 1000).padStart(3, '0')}Z`;
  const id = `${extra.kind}:${extra.symbol}:${at}:${n++}`;
  storage.appendRecord('journal', id, at, { ...base, id, at, ...extra });
};

test('reviews the whole journal, splits blocks from declines, groups reasons, keeps reasons whole', () => {
  for (const day of days) {
    for (let i = 0; i < 30; i++) put(day, { kind: 'skip', symbol: i % 2 ? 'NVDA' : 'AMD', rationale: i === 0 ? LONG : 'Volume is low, wait for a fresher tape.',
      entryPlan: { evidenceId: null, allowed: i % 5 === 0, maxQty: 3, rewardRisk: 1.4, refusals: i % 5 === 0 ? [] : ['reward_risk_too_low'] } });
    for (let i = 0; i < 5; i++) put(day, { kind: 'hold', symbol: 'MSFT', rationale: 'Thesis intact, keep the position.' });
    for (let i = 0; i < 3; i++) put(day, { kind: 'veto', actor: 'guard', symbol: 'TSLA', vetoRule: i ? 'entry_cap' : 'risk_data_missing', rationale: 'Guard refused the entry.' });
  }
  put('2026-11-30', { kind: 'entry', symbol: 'AAPL', rationale: 'Breakout on volume.' });

  const review = JSON.parse(toolGetDecisionReview({ sessions: 5 }));
  assert.equal(review.totalDecisions, 5 * 38 + 1);
  assert.ok(review.totalDecisions > 190);
  assert.deepEqual(review.countsByKind, { skip: 150, hold: 25, veto: 15, entry: 1 });
  assert.equal(Object.keys(review.perSession).length, 5);
  for (const day of days) assert.equal(review.perSession[day].total, 38 + (day === '2026-11-30' ? 1 : 0));

  assert.equal(review.blocked.total, 15);
  assert.equal(review.blocked.byRule.entry_cap.count, 10);
  assert.equal(review.blocked.byRule.risk_data_missing.count, 5);
  assert.equal(review.declined.total, 175);

  const volume = review.declined.themes.find(t => t.theme === 'volume low');
  assert.ok(volume && volume.count >= 145);
  const rr = review.declined.themes.find(t => t.theme === 'reward:risk marginal');
  assert.equal(rr.count, 5);
  assert.ok(review.declined.repeatedReasons.some(r => r.reason.startsWith('Volume is low') && r.count === 145));

  assert.equal(review.entryPlans.allowedButDeclined.length, 30);
  assert.equal(review.entryPlans.refusedByPlanRules.reward_risk_too_low, 120);

  const full = review.candidates.AMD.map(r => r.reason);
  assert.ok(full.includes(LONG), 'long reason must come back whole');
  assert.equal(review.candidates.NVDA.length + review.candidates.AMD.length, 150);
});

test('window options narrow the review and the tool is on the assistant', () => {
  const one = JSON.parse(toolGetDecisionReview({ symbol: 'aapl', days: 3650 }));
  assert.equal(one.totalDecisions, 1);
  const last = JSON.parse(toolGetDecisionReview({ since: '2026-11-30T00:00:00Z', until: '2026-12-01T00:00:00Z' }));
  assert.equal(last.window.sessions, 1);
  assert.equal(last.totalDecisions, 39);
  assert.equal(buildDecisionReview([]).totalDecisions, 0);
  assert.ok(ASSISTANT_TOOL_NAMES.includes('get_decision_review'));
});
