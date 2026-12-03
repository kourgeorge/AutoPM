// T-113: tuning the policy with evidence: dry run, reason in the change history, rejected saves nothing.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { test, beforeEach, after } = require('node:test');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autotrade-tuning-'));
Object.assign(process.env, { DATA_DIR: dir, BROKER: 'alpaca', HEADLESS: '1', AI_PROVIDER: 'ollama', AI_API_KEY: 'test', ALPACA_KEY_ID: 'test', ALPACA_SECRET_KEY: 'test', ALPACA_BASE_URL: 'https://paper-api.alpaca.markets' });
require('ts-node/register');
const store = require('../src/core/storage');
const policy = require('../src/policy/load');
const { updateTradingSettings, readPolicyChanges } = require('../src/policy/mutate');
const { buildPolicyDryRun } = require('../src/review/policyDryRun');
const { toolKind } = require('../src/tools/toolKinds');

const SETTINGS_FILE = path.join(dir, 'db', 'trade-settings.json');
const savedFileText = () => fs.readFileSync(SETTINGS_FILE, 'utf8');

beforeEach(() => { store.resetStorage(); policy.loadPolicy(); });
after(() => { store.closeStorage(); fs.rmSync(dir, { recursive: true, force: true }); });

const rec = (id, at, kind, extra = {}) => ({ id, at, kind, actor: 'trader', symbol: 'AAPL', triggerEventId: null, rationale: '',
  executed: false, qty: null, price: null, intendedStop: null, intendedTarget: null, atrAtEntry: null,
  brokerOrderId: null, vetoRule: null, venueMessage: null, venueStopId: null, ...extra });

test('dry run counts declined decisions that would pass under a lower minRewardRisk', () => {
  const now = Date.parse('2026-11-10T20:00:00Z');
  const plan = (rewardRisk, refusals) => ({ rewardRisk, refusals });
  // Real shapes: only skip rows carry an entryPlan; executed entries and guard vetoes carry the
  // intended levels the order recorded, and a veto carries only its vetoRule.
  const levels = (intendedPrice, intendedStop, intendedTarget) => ({ intendedPrice, intendedStop, intendedTarget });
  const rows = [
    rec('a', '2026-11-10T15:00:00Z', 'skip', { entryPlan: plan(1.6, ['reward_risk_too_low']) }),
    rec('b', '2026-11-10T15:05:00Z', 'veto', { symbol: 'MSFT', vetoRule: 'reward_risk_too_low', ...levels(100, 95, 106) }), // 1.2
    rec('c', '2026-11-10T15:10:00Z', 'skip', { entryPlan: plan(1.7, ['reward_risk_too_low', 'stop_too_wide']) }),
    rec('d', '2026-11-10T15:15:00Z', 'entry', { symbol: 'NVDA', executed: true, qty: 10, price: 100.2, ...levels(100, 90, 119) }), // 1.9
    rec('e', '2026-11-10T15:20:00Z', 'veto', { symbol: 'AMD', vetoRule: 'reward_risk_too_low', ...levels(100, 95, 108) }), // 1.6
    rec('f', '2026-11-10T15:25:00Z', 'veto', { vetoRule: 'reward_risk_too_low', ...levels(100, null, 108) }), // no stop: skipped
    rec('g', '2026-11-10T15:30:00Z', 'entry', { executed: true, ...levels(100, 101, 108) }), // risk <= 0: skipped
    rec('old', '2026-09-01T15:00:00Z', 'skip', { entryPlan: plan(1.6, ['reward_risk_too_low']) }),
  ];
  const out = buildPolicyDryRun(rows, { minRewardRisk: 1.5, targetInvestedPct: 70 }, { days: 14, now });
  assert.equal(out.saved, false);
  assert.equal(out.window.decisionsLooked, 7);
  assert.deepEqual(out.wouldHavePassed.examples.map(r => r.symbol), ['AAPL', 'AMD']);
  assert.match(out.wouldHavePassed.examples[1].why, /1\.60 meets the proposed 1\.5/);
  assert.deepEqual(out.stillBlocked.examples.map(r => r.symbol), ['MSFT', 'AAPL']);
  assert.equal(out.executedEntriesThatWouldBeRefused.count, 0);
  assert.deepEqual(out.notTestable, ['targetInvestedPct']);
  const stricter = buildPolicyDryRun(rows, { minRewardRisk: 2 }, { days: 14, now });
  assert.equal(stricter.executedEntriesThatWouldBeRefused.count, 1);
  assert.equal(stricter.executedEntriesThatWouldBeRefused.examples[0].symbol, 'NVDA');
  assert.match(stricter.executedEntriesThatWouldBeRefused.examples[0].why, /1\.90 is below the proposed 2/);
});

test('the reason is saved in the change history', () => {
  const result = updateTradingSettings({ maxEntriesPerDay: 4, reason: '  9 of 12 skips were the entry cap  ' });
  assert.equal(result.ok, true, JSON.stringify(result));
  const last = readPolicyChanges().pop();
  assert.equal(last.reason, '9 of 12 skips were the entry cap');
  assert.equal(last.version, result.version);
  assert.deepEqual(last.applied, result.applied);
});

test('a rejected value saves nothing, not even a history line', () => {
  const before = savedFileText();
  const n = readPolicyChanges().length;
  const result = updateTradingSettings({ maxEntriesPerDay: 9999, reason: 'too many' });
  assert.equal(result.ok, false);
  assert.equal(savedFileText(), before);
  assert.equal(readPolicyChanges().length, n);
});

test('propose_policy_changes counts as a read', () => {
  assert.equal(toolKind('propose_policy_changes'), 'read');
});
