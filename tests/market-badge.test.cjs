const assert = require('node:assert/strict');
const { test } = require('node:test');
Object.assign(process.env, { AI_API_KEY: process.env.AI_API_KEY || 'test', HEADLESS: '1' });
require('ts-node/register');
const { displaySession } = require('../src/ui/dashboard');
const { marketLabel } = require('../src/server/api');
const { badgeSession } = require('../src/core/time');

// venueSession is the broker's session: 'regular', 'extended' or 'closed' (null = unknown).
const model = (session, venueSession) => ({ tick: { session }, venueSession });
// Tue 2026-11-24 12:00 ET: a daytime instant, so "closed" is not the night session.
const day = new Date('2026-11-24T17:00:00Z');
const words = { open: 'Market open', premarket: 'Extended hours', afterhours: 'Extended hours', closed: 'Market closed', unknown: 'Market session unavailable' };

test('terminal: premarket with the broker in extended hours stays premarket', () => {
  assert.equal(displaySession(model('premarket', 'extended')), 'premarket');
  assert.equal(displaySession(model('afterhours', 'extended')), 'afterhours');
});

test('terminal: broker session closed (holiday) shows closed', () => {
  assert.equal(displaySession(model('premarket', 'closed'), day), 'closed');
  assert.equal(displaySession(model('open', 'closed'), day), 'closed');
});

test('terminal: unknown broker session falls back to the clock guess', () => {
  assert.equal(displaySession(model('afterhours', null)), 'afterhours');
  assert.equal(displaySession({ tick: null, venueSession: null }), 'unknown');
});

test('web badge has three states', () => {
  assert.equal(marketLabel('regular', 'open'), 'Market open');
  assert.equal(marketLabel('extended', 'premarket'), 'Extended hours');
  assert.equal(marketLabel('extended', 'afterhours'), 'Extended hours');
  assert.equal(marketLabel(null, 'afterhours'), 'Extended hours');
  assert.equal(marketLabel('closed', 'premarket', day), 'Market closed');
  assert.equal(marketLabel(null, 'closed', day), 'Market closed');
  assert.equal(marketLabel(null, null), 'Market session unavailable');
});

test('broker trading while the clock says closed: web label and terminal badge agree', () => {
  // Around 04:00 / 20:00 ET the broker (polled every 3 min) and the tick clock can disagree.
  for (const venue of ['regular', 'extended']) {
    const terminal = displaySession(model('closed', venue));
    assert.notEqual(terminal, 'closed', `broker ${venue} means trading`);
    assert.equal(marketLabel(venue, 'closed'), words[terminal]);
  }
  assert.equal(displaySession(model('closed', 'regular')), 'open');
});

test('badgeSession: extended with a disagreeing clock picks the side of the day from the time', () => {
  // 2026-11-23 is a Monday; 20:01 ET = 01:01 UTC next day, 03:59 ET = 08:59 UTC.
  assert.equal(badgeSession('extended', 'closed', new Date('2026-11-24T01:01:00Z')), 'afterhours');
  assert.equal(badgeSession('extended', 'closed', new Date('2026-11-23T08:59:00Z')), 'premarket');
  assert.equal(badgeSession('closed', 'open'), 'closed');
  assert.equal(badgeSession(null, undefined), null);
});

test('night session (21:00-04:00 ET): the market trades, this app does not', () => {
  // Mon 2026-12-07 22:00 ET = 03:00 UTC Tue. Clock only (no calendar loaded here).
  const night = new Date('2026-12-08T03:00:00Z');
  assert.equal(displaySession(model('closed', 'closed'), night), 'night session (app off)');
  assert.match(marketLabel('closed', 'closed', night), /^Night session: market trades, this app does not \(resumes 04:00 ET\)$/);
  // 20:30 ET is the exchange pause: plain closed.
  const pause = new Date('2026-12-08T01:30:00Z');
  assert.equal(displaySession(model('closed', 'closed'), pause), 'closed');
  assert.equal(marketLabel('closed', 'closed', pause), 'Market closed');
});
