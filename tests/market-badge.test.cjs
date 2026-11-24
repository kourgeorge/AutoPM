const assert = require('node:assert/strict');
const { test } = require('node:test');
Object.assign(process.env, { AI_API_KEY: process.env.AI_API_KEY || 'test', HEADLESS: '1' });
require('ts-node/register');
const { displaySession } = require('../src/ui/dashboard');
const { marketLabel } = require('../src/server/api');

// venueOpen is the broker's "orders can trade now": true for sessions 'regular' and 'extended'.
const model = (session, venueOpen) => ({ tick: { session }, venueOpen });

test('terminal: premarket with the broker in extended hours stays premarket', () => {
  assert.equal(displaySession(model('premarket', true)), 'premarket');
  assert.equal(displaySession(model('afterhours', true)), 'afterhours');
});

test('terminal: broker session closed (holiday) shows closed', () => {
  assert.equal(displaySession(model('premarket', false)), 'closed');
  assert.equal(displaySession(model('open', false)), 'closed');
});

test('terminal: unknown broker session falls back to the clock guess', () => {
  assert.equal(displaySession(model('afterhours', null)), 'afterhours');
});

test('web badge has three states', () => {
  assert.equal(marketLabel(true, 'open'), 'Market open');
  assert.equal(marketLabel(true, 'premarket'), 'Extended hours');
  assert.equal(marketLabel(true, 'afterhours'), 'Extended hours');
  assert.equal(marketLabel(null, 'afterhours'), 'Extended hours');
  assert.equal(marketLabel(false, 'premarket'), 'Market closed');
  assert.equal(marketLabel(null, 'closed'), 'Market closed');
  assert.equal(marketLabel(null, null), 'Market session unavailable');
});
