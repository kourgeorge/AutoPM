const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const root = path.resolve(__dirname, '..');
Object.assign(process.env, {
  DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'autotrade-slippage-')),
  BROKER: 'alpaca', HEADLESS: '1', AI_PROVIDER: 'ollama', AI_API_KEY: 'test',
  ALPACA_KEY_ID: 'test', ALPACA_SECRET_KEY: 'test',
  ALPACA_BASE_URL: 'https://paper-api.alpaca.markets',
});
require('ts-node/register');
const { scorecard } = require(root + '/src/review/metrics');
const { recordFills } = require(root + '/src/review/fills');
const { liveSlippageLine } = require(root + '/src/backtest/report');
const journal = require(root + '/src/journal/journal');

let n = 0;
const fill = (symbol, side, qty, price, at) =>
  ({ execId: 's' + (++n), brokerOrderId: 'so' + n, permId: null, symbol, side, qty, price, fee: null, at });

/** A round trip whose two orders state (or leave out) an intended price. */
function trip(symbol, { buyAt, sellAt, intendedBuy, buy, intendedSell, sell }) {
  const b = fill(symbol, 'buy', 10, buy, buyAt);
  const s = fill(symbol, 'sell', 10, sell, sellAt);
  journal.recordDecision(journal.decision('entry', 'trader', {
    symbol, rationale: 'test entry', executed: true, qty: 10, price: buy,
    intendedPrice: intendedBuy, brokerOrderId: b.brokerOrderId,
  }));
  journal.recordDecision(journal.decision('exit', 'trader', {
    symbol, rationale: 'test exit', executed: true, qty: 10, price: sell,
    intendedPrice: intendedSell, brokerOrderId: s.brokerOrderId,
  }));
  return [b, s];
}

test('slippage is measured per leg, signed as a cost, and split by regular and extended hours', () => {
  recordFills([
    // Regular hours (10:00 and 14:00 ET): buy 0.10% above, sell 0.10% below intended = 10 bps cost each.
    ...trip('SLP', { buyAt: '2026-09-01T14:00:00Z', sellAt: '2026-09-01T18:00:00Z',
      intendedBuy: 100, buy: 100.1, intendedSell: 110, sell: 109.89 }),
    // Extended hours (08:00 pre-market, 17:00 after-hours ET): buy 0.50% above (cost),
    // sell 0.20% ABOVE intended (a better price, so -20 bps).
    ...trip('SLP', { buyAt: '2026-09-02T12:00:00Z', sellAt: '2026-09-02T21:00:00Z',
      intendedBuy: 50, buy: 50.25, intendedSell: 55, sell: 55.11 }),
    // No intended price on either order: skipped, not counted as zero.
    ...trip('SLP', { buyAt: '2026-09-03T14:00:00Z', sellAt: '2026-09-03T18:00:00Z',
      intendedBuy: null, buy: 70, intendedSell: null, sell: 71 }),
  ]);

  const s = scorecard({ symbol: 'SLP' });
  assert.equal(s.trades, 3);
  assert.deepEqual(s.slippage, {
    all: { count: 4, medianPct: 0.1, meanPct: 0.125, medianBps: 10, meanBps: 12.5 },
    regular: { count: 2, medianPct: 0.1, meanPct: 0.1, medianBps: 10, meanBps: 10 },
    extended: { count: 2, medianPct: 0.15, meanPct: 0.15, medianBps: 15, meanBps: 15 },
    skipped: 2,
  });

  const line = liveSlippageLine(0.0005, s.slippage);
  assert.match(line, /assumed 0\.05% \(5 bps\)/);
  assert.match(line, /all median 0\.1% \(10 bps\), mean 0\.125% \(12\.5 bps\) over 4 fill/);
  assert.match(line, /extended hours median 0\.15% \(15 bps\)/);
  assert.match(line, /2 fill\(s\) with no intended price left out/);
});

test('no live legs means no slippage figures and no report line', () => {
  const s = scorecard({ symbol: 'NONE' });
  assert.deepEqual(s.slippage.all, { count: 0, medianPct: null, meanPct: null, medianBps: null, meanBps: null });
  assert.equal(liveSlippageLine(0.0005, s.slippage), null);
  assert.equal(liveSlippageLine(0.0005, null), null);
});

test('the sweep and family caveats state the run\'s own slippage, not a fixed 0.05%', () => {
  const { renderSweepReport, renderSignalFamilyReport } = require(root + '/src/backtest/report');
  const { BACKTEST_DEFAULTS, slippagePctText } = require(root + '/src/backtest/engine');
  const fees = pct => `Fees are estimated as ${pct} slippage and $0 commission — no other cost is modelled.`;
  for (const render of [renderSweepReport, renderSignalFamilyReport]) {
    assert.ok(render([], BACKTEST_DEFAULTS.slippagePct, null).includes(fees('0.05%')));
    const doubled = render([], 0.001, null);
    assert.ok(doubled.includes(fees('0.1%')));
    assert.ok(!doubled.includes('0.05%'));
  }
  assert.equal(slippagePctText(0.0005), '0.05%');
  assert.equal(slippagePctText(0.001), '0.1%');
});
