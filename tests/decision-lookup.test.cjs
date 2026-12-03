const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const root = path.resolve(__dirname, '..');
Object.assign(process.env, {
  DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'autotrade-decision-lookup-')),
  BROKER: 'alpaca', HEADLESS: '1', AI_PROVIDER: 'ollama', AI_API_KEY: 'test',
  ALPACA_KEY_ID: 'test', ALPACA_SECRET_KEY: 'test', ALPACA_BASE_URL: 'https://paper-api.alpaca.markets',
});
require('ts-node/register');
const from = name => require(root + '/src/' + name);
const storage = from('core/storage');
const { executeTraderTool } = from('tools/traderTools');
const { AssistantAgent, ASSISTANT_TOOL_NAMES, assistantSystemPrompt } = from('agents/assistant');
const { INLINE_RESULT_LIMIT } = from('agents/savedResults');
const { recordTick, resetLastTick } = from('features/lastTick');
after(() => { resetLastTick(); storage.closeStorage(); });

// T-124: the assistant reads the trader's own journalled decisions one by one, reasons whole.
const base = { actor: 'trader', triggerEventId: null, executed: false, qty: null, price: null, intendedStop: null, intendedTarget: null,
  atrAtEntry: null, brokerOrderId: null, vetoRule: null, venueMessage: null, venueStopId: null, venueStopMissing: null, pnl: null, policyVersion: 1 };
const now = Date.now();
let n = 0;
const put = (msAgo, extra) => {
  const at = new Date(now - msAgo).toISOString();
  const id = `${extra.kind}:${extra.symbol}:${at}:${n++}`;
  storage.appendRecord('journal', id, at, { ...base, id, at, ...extra });
  return id;
};
const reasonFor = i => `wait: Skipping candidate ${i} because volume is only 0.6x average and RSI 74 looks extended; I will wait for a pullback to the 20-day EMA before buying. ` + 'More detail. '.repeat(40);

const skipIds = [];
const DAY = 24 * 60 * 60_000;
for (let i = 0; i < 15; i++) {
  const symbol = ['AMD', 'TSLA', 'NVDA'][i % 3];
  skipIds.push(put(3 * DAY - i * 60_000, { kind: 'skip', symbol, rationale: reasonFor(i), reviewDecision: 'wait', intendedPrice: 50 + i,
    entryPlan: { evidenceId: null, allowed: false, maxQty: 0, rewardRisk: 1.4, refusals: ['reward_risk_too_low'] } }));
  put(3 * DAY - i * 60_000 - 1000, { kind: 'hold', symbol: 'MSFT', rationale: 'keep: Thesis intact, keep the position.' });
}
put(2 * DAY, { kind: 'entry', symbol: 'AAPL', rationale: 'Breakout on volume.', intendedPrice: 200, intendedStop: 190, intendedTarget: 230 });
// The newest skip: NVDA a minute ago, with the scan the trader read in that request.
storage.saveRecord('tool-calls', 'req-scan:1:0', { name: 'get_watchlist_scan', role: 'trader', requestId: 'req-scan', kind: 'read', input: {},
  startedAt: new Date(now - 2 * 60_000).toISOString(), result: JSON.stringify({ rows: [{ symbol: 'NVDA', composite: 0.42, riskAdjustedScore: 0.31, price: 100 }] }) });
const latestReason = 'skip: NVDA reward:risk is 1.6 against the 2.0 minimum and earnings are in 3 days, so I am not buying now. ' + 'Whole reason kept. '.repeat(30);
skipIds.push(put(60_000, { kind: 'skip', symbol: 'NVDA', requestId: 'req-scan', rationale: latestReason, reviewDecision: 'skip', intendedPrice: 100,
  entryPlan: { evidenceId: 'plan-1', allowed: false, maxQty: 0, rewardRisk: 1.6, refusals: ['reward_risk_too_low'] } }));
recordTick({ watchlist: { NVDA: { symbol: 'NVDA', price: 100.4, stale: false, atr: 4 }, AMD: { symbol: 'AMD', price: 70, stale: false, atr: 2 } },
  positions: {}, session: 'open', tickAt: new Date().toISOString() });

const assistant = new AssistantAgent(() => {});
const asAssistant = (name, input) => assistant.registry.execute(name, input);

test('(a) the latest 10 skips: exactly the 10 newest, newest first, whole reasons, numbers, in one inline result', async () => {
  const expected = skipIds.slice(-10).reverse();
  for (const raw of [
    await executeTraderTool('get_journal', { kinds: ['skip'], limit: 10, brief: true, newestFirst: true }),
    await asAssistant('get_journal', { kinds: ['skip'], limit: 10, brief: true, newestFirst: true }),
    await asAssistant('get_decision_review', { latest: 10, kinds: ['skip'], sessions: 10 }),
  ]) {
    assert.ok(raw.length < INLINE_RESULT_LIMIT, `result ${raw.length} chars stays inline (no get_tool_result paging)`);
    const r = JSON.parse(raw);
    assert.equal(r.order, 'newest first');
    assert.deepEqual(r.decisions.map(d => d.id), expected);
    assert.ok(r.decisions.every(d => d.kind === 'skip' && d.symbol && d.at && d.decision));
    const top = r.decisions[0];
    assert.equal(top.reason, latestReason, 'reason is whole');
    assert.deepEqual(top.basis, { price: 100, composite: 0.42, riskAdjustedScore: 0.31,
      plan: { allowed: false, maxQty: 0, rewardRisk: 1.6, refusals: ['reward_risk_too_low'] } });
    assert.equal(r.decisions[1].reason, reasonFor(14));
  }
});

test('(b) per symbol: latest decision with whole reason, stands or what changed, explicit empty', async () => {
  for (const raw of [
    await asAssistant('get_journal', { symbols: ['nvda', 'AMD', 'ZZZZ'], latestPerSymbol: true }),
    await asAssistant('get_decision_review', { symbols: ['nvda', 'AMD', 'ZZZZ'], latestPerSymbol: true }),
  ]) {
    assert.ok(raw.length < INLINE_RESULT_LIMIT);
    const [nvda, amd, none] = JSON.parse(raw).symbols;
    assert.equal(nvda.symbol, 'NVDA');
    assert.equal(nvda.decision.id, skipIds.at(-1));
    assert.equal(nvda.decision.reason, latestReason);
    assert.equal(nvda.stillStands, true, 'same day, price within 1 ATR / 2%, nothing new');
    assert.equal(amd.decision.id, skipIds[12]);
    assert.equal(amd.decision.reason, reasonFor(12));
    assert.equal(amd.stillStands, false);
    assert.match(amd.changedSince, /a new trading day/);
    assert.deepEqual(none, { symbol: 'ZZZZ', decision: null, note: 'No decision recorded for ZZZZ.' });
  }
  // kinds still apply: MSFT's latest is a hold, it has no skip.
  const msft = JSON.parse(await asAssistant('get_journal', { symbols: ['MSFT'], latestPerSymbol: true, kinds: ['skip'] })).symbols[0];
  assert.equal(msft.decision, null);
});

test('(c) the assistant has the tools and its system prompt is unchanged', () => {
  assert.ok(ASSISTANT_TOOL_NAMES.includes('get_journal') && ASSISTANT_TOOL_NAMES.includes('get_decision_review'));
  const review = assistant.registry.definitions.find(t => t.name === 'get_decision_review');
  assert.ok(review.input_schema.properties.latest && review.input_schema.properties.latestPerSymbol);
  const snapshot = fs.readFileSync(path.join(__dirname, 'fixtures', 'assistant-system-prompt.txt'), 'utf8');
  assert.equal(assistantSystemPrompt().replace(/^Today is .*$/m, 'Today is <DATE>'), snapshot);
});

test('the summary review and the plain journal page are unchanged without the new options', async () => {
  const review = JSON.parse(await asAssistant('get_decision_review', { days: 30 }));
  assert.ok(review.totalDecisions >= 31, JSON.stringify(review).slice(0, 300));
  const page = JSON.parse(await executeTraderTool('get_journal', { kinds: ['skip'], limit: 2 }));
  assert.deepEqual(page.decisions.map(d => d.id), skipIds.slice(-2), 'oldest first by default');
  assert.equal(page.decisions[1].rationale, latestReason);
  assert.equal(page.order, undefined);
});

// Runs last: it adds a newer skip that the tests above do not expect.
test('T-140: trader and assistant agree on a decision saved with only `price` (no intendedPrice, no scan row)', async () => {
  const rd = from('journal/reviewDecisions');
  const id = put(5 * 60_000, { kind: 'skip', symbol: 'KO', requestId: 'req-ko', rationale: 'skip: KO is flat, nothing to buy.', reviewDecision: 'skip', price: 60 });
  recordTick({ watchlist: { NVDA: { symbol: 'NVDA', price: 100.4, stale: false, atr: 4 }, AMD: { symbol: 'AMD', price: 70, stale: false, atr: 2 },
    KO: { symbol: 'KO', price: 60.2, stale: false, atr: 1 } }, positions: {}, session: 'open', tickAt: new Date().toISOString() });
  // Trader path: what markDecided asks for each scan row.
  const trader = rd.standingDecision(rd.decisionHistory('req-later'), { symbol: 'KO', price: 60.2, atr: 1, composite: null, riskAdjustedScore: null });
  assert.equal(trader.earlier.id, id);
  assert.equal(trader.earlier.price, 60, 'the saved price is the price to compare with');
  // Assistant path.
  const ko = JSON.parse(await asAssistant('get_journal', { symbols: ['KO'], latestPerSymbol: true })).symbols[0];
  assert.equal(ko.decision.id, id);
  assert.equal(ko.stillStands, trader.changed.length === 0, `trader: ${trader.summary}; assistant: ${ko.changedSince}`);
  assert.equal(ko.stillStands, true);
});
