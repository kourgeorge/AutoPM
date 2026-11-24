const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');

function constant(source, name) {
  const m = source.match(new RegExp('\\b' + name + '\\s*=\\s*(\\d+)'));
  assert.ok(m, `${name} not found in src/learning/loop.ts`);
  return Number(m[1]);
}

test('AI-written signals description states the real live-trial length', () => {
  const html = fs.readFileSync(path.join(root, 'web/index.html'), 'utf8');
  const loop = fs.readFileSync(path.join(root, 'src/learning/loop.ts'), 'utf8');
  const decideDays = constant(loop, 'SHADOW_DECIDE_DAYS');
  const earlyDays = constant(loop, 'SHADOW_DAYS');

  const section = html.match(/id="learning-learned-title"[\s\S]*?<p class="section-description">([\s\S]*?)<\/p>/);
  assert.ok(section, 'AI-written signals description not found');
  const text = section[1];

  assert.ok(!/at least 40 days/.test(text), 'still says "at least 40 days"');
  assert.ok(text.includes(`${decideDays} trading days`), `should name ${decideDays} trading days`);
  assert.ok(text.includes(`day ${earlyDays}`), `should name the early drop point (day ${earlyDays})`);
});
