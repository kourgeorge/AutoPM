// A restart before the open must not use up that day's close review (T-95).
// Drives `sessionJustClosed` (src/features/scheduler.ts) tick by tick the way `maybeReconcile`
// does, and publishes the real portfolio review whenever it says the session just closed.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { test, beforeEach } = require('node:test');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autotrade-review-restart-'));
Object.assign(process.env, {
  DATA_DIR: dir, BROKER: 'alpaca', HEADLESS: '1', AI_PROVIDER: 'ollama', AI_API_KEY: 'test',
  ALPACA_KEY_ID: 'test', ALPACA_SECRET_KEY: 'test', ALPACA_BASE_URL: 'https://paper-api.alpaca.markets',
});
require('ts-node/register');
const denyNetwork = () => { throw new Error('Unexpected network access'); };
require('http').request = denyNetwork;
require('https').request = denyNetwork;
global.fetch = denyNetwork;

const state = require('../src/state/state');
const { marketSession } = require('../src/core/time');
const { getPolicy } = require('../src/policy/load');
const { sessionJustClosed } = require('../src/features/scheduler');
const { publishPortfolioReview } = require('../src/review/scheduledReview');

// 2026-03-03 is a Tuesday before the US DST change, so ET is UTC-5.
const et = (hhmm, date = '2026-03-03') => new Date(`${date}T${hhmm}:00-05:00`);

function tickAt(now) {
  return {
    tickAt: now.toISOString(),
    session: marketSession(now),
    positions: {},
    account: { equity: 100_000, dayPnLPct: 0 },
  };
}

/** A freshly started scheduler (lastSession null) seeing these instants in order. */
function run(instants) {
  let last = null;
  const reviewedAt = [];
  for (const now of instants) {
    const tick = tickAt(now);
    const closing = sessionJustClosed(last, tick.session, now);
    last = tick.session;
    if (closing && publishPortfolioReview(tick, getPolicy(), now).length > 0) reviewedAt.push(now);
  }
  return reviewedAt;
}

beforeEach(() => {
  state.useEphemeralState({ lastPortfolioReviewAt: '' });
});

test('a 06:00 ET restart publishes nothing, and the 16:00 close still gets exactly one review', () => {
  assert.deepEqual(run([et('06:00')]), []);
  state.useEphemeralState({ lastPortfolioReviewAt: '' });
  const reviews = run([et('06:00'), et('15:59'), et('16:00'), et('16:01')]);
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].getTime(), et('16:00').getTime());
});

test('a restart at 17:00 ET catches up with exactly one review', () => {
  const reviews = run([et('17:00'), et('17:01'), et('17:02')]);
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].getTime(), et('17:00').getTime());
});

test('a restart at 21:00 ET (closed, after 20:00) also catches up', () => {
  assert.equal(run([et('21:00')]).length, 1);
});

test('a weekend restart publishes nothing', () => {
  assert.deepEqual(run([et('17:00', '2026-03-07'), et('10:00', '2026-03-08')]), []);
});

test('sessionJustClosed: the live open -> not-open transition is unchanged', () => {
  assert.equal(sessionJustClosed('open', 'afterhours', et('16:00')), true);
  assert.equal(sessionJustClosed('open', 'open', et('15:00')), false);
  assert.equal(sessionJustClosed('premarket', 'premarket', et('06:00')), false);
  assert.equal(sessionJustClosed(null, 'premarket', et('06:00')), false);
  assert.equal(sessionJustClosed(null, 'closed', et('02:00')), false);
  assert.equal(sessionJustClosed(null, 'open', et('11:00')), false);
});

test('unknown equity: the review says the invested and cash shares are unknown, not 0% / 100% (T-106)', () => {
  const now = et('17:00');
  const tick = {
    ...tickAt(now),
    positions: {
      AAPL: { symbol: 'AAPL', qty: 10, entryPrice: 100, price: 110, marketValue: 1100, stopLevel: 95 },
    },
    account: { equity: null, dayPnLPct: null },
  };
  const events = publishPortfolioReview(tick, getPolicy(), now);
  assert.equal(events.length, 1);
  const { evidence, headline } = events[0];
  assert.equal(evidence.grossDeployedPct, 'unknown');
  assert.equal(evidence.cashPct, 'unknown');
  assert.match(headline, /unknown share deployed/);
});
