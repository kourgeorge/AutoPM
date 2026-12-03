const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const script = path.join(__dirname, '..', 'scripts', 'deploy.sh');

test('deploy.sh exists and is executable', () => {
  assert.ok(fs.existsSync(script), 'scripts/deploy.sh is missing');
  fs.accessSync(script, fs.constants.X_OK);
});

test('deploy.sh passes bash -n', () => {
  const r = spawnSync('bash', ['-n', script], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
});

test('deploy.sh --help prints usage and exits 0 without running git or npm', () => {
  // Fake git/npm/tmux/systemctl first on PATH: each leaves a marker file if it is ever run.
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'deploy-test-'));
  const marker = path.join(dir, 'called');
  for (const name of ['git', 'npm', 'tmux', 'systemctl', 'sudo', 'curl']) {
    fs.writeFileSync(path.join(dir, name), `#!/bin/sh\necho ${name} >> "${marker}"\nexit 1\n`, { mode: 0o755 });
  }
  try {
    const r = spawnSync('bash', [script, '--help'], { encoding: 'utf8', cwd: dir, env: { ...process.env, PATH: dir + path.delimiter + process.env.PATH } });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Usage: scripts\/deploy\.sh/);
    assert.match(r.stdout, /--no-pull/);
    assert.equal(fs.existsSync(marker), false, 'help ran: ' + (fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : ''));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('deploy.sh is shellcheck clean (skipped when shellcheck is not installed)', (t) => {
  const has = spawnSync('shellcheck', ['--version'], { encoding: 'utf8' });
  if (has.error || has.status !== 0) { t.skip('shellcheck not installed'); return; }
  const r = spawnSync('shellcheck', [script], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});
