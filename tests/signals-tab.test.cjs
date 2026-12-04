// T-156: the Signals tab shows a compact step strip and keeps the learning explanation behind a
// collapsed "How to read these numbers" toggle, with the same one-liners as header tooltips.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const webDir = path.join(__dirname, '../web');
const html = fs.readFileSync(path.join(webDir, 'index.html'), 'utf8');
const signalsJs = fs.readFileSync(path.join(webDir, 'signals.js'), 'utf8');
const watchlistJs = fs.readFileSync(path.join(webDir, 'watchlist.js'), 'utf8');
const view = html.slice(html.indexOf('<div id="view-signals"'), html.indexOf('<div id="view-usage"'));
const between = (src, a, b) => src.slice(src.indexOf(a), src.indexOf(b));
const helpers = vm.runInNewContext(
  between(watchlistJs, '// BEGIN decision-path helpers', '// END decision-path helpers') +
  between(signalsJs, '// BEGIN signals-help helpers', '// END signals-help helpers') +
  '\n;({ howSignalsSteps, learningGlossary, realTradesCell, learnedWeightCell })', {});

const minimum = { compositeMin: 0.2, rsiEntryMin: 50, regime: 'expansion', label: '+0.20 (expansion)' };
const howToRead = "For each signal, the daily rank agreement (IC, -1..+1) between its score and each stock's return from the next open to 5 trading days later, across 60 stocks. tStat above ~2 is unlikely to be luck for one signal; with many tested, more is needed (the current bar for new ideas is 2.94). Weights scale each signal's share.";

test('the step strip has six short steps and the live minimum', () => {
  const steps = helpers.howSignalsSteps(minimum);
  assert.deepEqual([...steps.map(s => s.label)], ['Signals', 'Score ≥ +0.20 (expansion), RSI ≥ 50', 'Chase filter', 'Risk & plan', 'Fresh price', 'Trader decides']);
  for (const s of steps) { assert.ok(s.tip.length > 20 && s.tip.length < 160, s.tip); assert.ok(!s.tip.includes('\n')); }
  assert.equal(helpers.howSignalsSteps(null)[1].label, 'Score ≥ today\'s minimum');
  // The page draws the strip from these steps, as buttons whose tooltip is the one-liner; no weights in prose.
  assert.match(view, /<ol id="signals-how-steps" class="signals-how-strip"/);
  assert.match(signalsJs, /howSignalsSteps\(minimum\)\.map/);
  assert.match(signalsJs, /b\.title = step\.tip/);
  assert.doesNotMatch(watchlistJs + signalsJs, /howSignalsLines|Current weights:/);
});

test('the learning explanation is a glossary inside a collapsed <details>, remembered per browser', () => {
  const det = view.match(/<details id="learning-help"[^>]*>([\s\S]*?)<\/details>/);
  assert.ok(det, 'a details toggle');
  assert.doesNotMatch(det[0].slice(0, det[0].indexOf('>')), /\bopen\b/, 'collapsed by default');
  assert.match(det[1], /<summary>How to read these numbers<\/summary>/);
  assert.match(det[1], /<ul id="learning-glossary"/);
  assert.doesNotMatch(view, /id="learning-how"/, 'the long paragraph is gone');
  const terms = helpers.learningGlossary(howToRead);
  assert.deepEqual([...terms.map(x => x.term)], ['IC', 'tStat (t)', 'Weight', 'etfOnly (ETF IC)', 'realTrades', 'byLearningRun']);
  for (const x of terms) assert.ok(!x.text.includes('\n') && x.text.length < 170, x.term);
  assert.match(terms[0].text, /next 5 trading days/);
  assert.match(terms[1].text, /today's bar of 2\.94/);
  assert.doesNotMatch(helpers.learningGlossary('')[1].text, /bar of/);
  assert.match(signalsJs, /try \{ \$\('learning-help'\)\.open = localStorage\.getItem\('autotrade\.learningHelpOpen'\) === '1'; \} catch \{\}/);
  assert.match(signalsJs, /addEventListener\('toggle', \(\) => \{ try \{ localStorage\.setItem\('autotrade\.learningHelpOpen'/);
});

test('the built-in signal table has the Weight column and header tooltips for IC, t, Weight, ETF and Real trades', () => {
  const head = view.match(/<table[^>]*aria-labelledby="learning-builtins-title"><thead><tr>([\s\S]*?)<\/tr>/)[1];
  const cols = [...head.matchAll(/<th scope="col"( data-help="(\w+)")?>([\s\S]*?)<\/th>/g)].map(m => [m[3].replace(/<[^>]+>/g, ''), m[2] || null]);
  assert.deepEqual(cols, [['Signal', null], ['Weight', 'weight'], ['Older years IC (t)', 'ic'], ['Last 2 years IC (t)', 'ic'], ['Last year IC', 'ic'],
    ['ETF IC (t)', 'etf'], ['Right on', null], ['Up / down markets', null], ['Real trades', 'realTrades']]);
  assert.match(head, /<abbr data-help="t">t<\/abbr>/);
  // Every data-help key on the page has a glossary line, so every header gets a tooltip.
  const keys = new Set(helpers.learningGlossary(howToRead).map(x => x.key));
  for (const m of (view + signalsJs).matchAll(/data-help="(\w+)"/g)) assert.ok(keys.has(m[1]), m[1]);
  assert.match(signalsJs, /querySelectorAll\('#view-signals \[data-help\]'\)\.forEach\(el => \{ if \(byKey\[el\.dataset\.help\]\) el\.title = byKey/);
  assert.equal(helpers.realTradesCell(null), '—');
  assert.equal(helpers.realTradesCell({ trades: 3, rankAgreement: 0.5 }), '3 trades, +0.50');
});

test('the AI-written signal table shows the weight of a counting signal, and a dash for the rest', () => {
  const head = view.match(/<table[^>]*aria-labelledby="learning-learned-title"><thead><tr>([\s\S]*?)<\/tr>/)[1];
  const cols = [...head.matchAll(/<th scope="col"( data-help="(\w+)")?>([\s\S]*?)<\/th>/g)].map(m => [m[3].replace(/<[^>]+>/g, ''), m[2] || null]);
  assert.deepEqual(cols.slice(0, 4), [['Signal', null], ['Status', null], ['Weight', 'weight'], ['Why', null]]);
  assert.match(signalsJs, /signalStatus\[c\.status\] \|\| c\.status, learnedWeightCell\(c\),/);
  assert.equal(helpers.learnedWeightCell({ status: 'active', weight: 0.5 }), '0.50');
  assert.equal(helpers.learnedWeightCell({ status: 'shadow', weight: 1 }), '—');
  assert.equal(helpers.learnedWeightCell({ status: 'active' }), '—');
});

test('the signal data comes before the past runs on the Signals tab', () => {
  const at = id => view.indexOf(`id="${id}"`);
  assert.ok(at('signals-how-steps') < at('learning-summary'));
  assert.ok(at('learning-builtins') < at('learning-runs') && at('learning-learned') < at('learning-runs'));
});
