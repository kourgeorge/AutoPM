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
    assert.match(r.stdout, /--foreground/);
    assert.match(r.stdout, /logs\/engine\.pid/);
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

// ---- Full runs against a throwaway copy of the script, with stubbed git/npm/curl/tmux ----

const os = require('node:os');
const net = require('node:net');
const { spawn } = require('node:child_process');

function sleepMs(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function killGroup(pid) {
  try { process.kill(-pid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
}

function waitFor(cond, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (cond()) return true; sleepMs(100); }
  return false;
}

async function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

// Builds <tmp>/root/scripts/deploy.sh (so the script works on <tmp>/root) and <tmp>/bin stubs.
async function makeSandbox({ buildSleep = 0, tmuxPanePid = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-run-'));
  const root = path.join(dir, 'root');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(root, 'node_modules'));
  fs.mkdirSync(bin);
  const deploy = path.join(root, 'scripts', 'deploy.sh');
  fs.copyFileSync(script, deploy);
  fs.chmodSync(deploy, 0o755);
  const calls = path.join(dir, 'calls');
  const stub = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/bash\necho "${name} $*" >> "${calls}"\n${body}\n`, { mode: 0o755 });
  stub('git', 'case "$1" in rev-parse) echo abc1234 ;; esac\nexit 0');
  stub('npm', `if [ "$1 $2" = "run build" ]; then sleep ${buildSleep}; fi\nexit 0`);
  stub('curl', `echo '{"engine":{"commits":[{"hash":"abc1234","subject":"test"}]}}'`);
  stub('systemctl', 'exit 1');
  const tmuxState = path.join(dir, 'tmux-session');
  if (tmuxPanePid) fs.writeFileSync(tmuxState, String(tmuxPanePid));
  stub('tmux', [
    `state="${tmuxState}"`,
    'case "$1" in',
    '  has-session) [ -f "$state" ] ;;',
    '  list-panes) [ -f "$state" ] && cat "$state" ;;',
    '  send-keys) [ "$4" = "C-c" ] && pkill -P "$(cat "$state")"; exit 0 ;;',
    '  kill-session) rm -f "$state" ;;',
    '  *) exit 1 ;;',
    'esac',
  ].join('\n'));
  const port = await freePort();
  const env = {
    ...process.env,
    PATH: bin + path.delimiter + process.env.PATH,
    ENGINE_PORT: String(port),
    AUTOTRADE_START_CMD: 'sleep 300',
  };
  delete env.DEPLOY_DETACHED;
  const pidFile = path.join(root, 'logs', 'engine.pid');
  const readPid = () => Number(fs.readFileSync(pidFile, 'utf8').trim());
  const cleanup = () => {
    if (fs.existsSync(pidFile)) killGroup(readPid());
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { root, bin, calls, env, pidFile, readPid, tmuxState, cleanup, deploy };
}

test('deploy.sh --foreground starts the engine detached and writes a pid file', async () => {
  const sb = await makeSandbox();
  try {
    const r = spawnSync('bash', [sb.deploy, '--foreground', '--no-pull'], { encoding: 'utf8', env: sb.env, timeout: 60000 });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /Engine OK, running abc1234 test/);
    assert.match(r.stdout, /logs\/engine\.log/);
    assert.match(r.stdout, /kill -TERM/);
    const pid = sb.readPid();
    assert.ok(alive(pid), 'engine process is running');
    // Own session: its process group id equals its pid, so it does not die with the shell.
    const pgid = spawnSync('ps', ['-o', 'pgid=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim();
    assert.equal(Number(pgid), pid);
    const calls = fs.readFileSync(sb.calls, 'utf8');
    assert.doesNotMatch(calls, /tmux new-session|tmux send-keys/);
  } finally { sb.cleanup(); }
});

test('deploy.sh stops the engine from the pid file before starting a new one', async () => {
  const sb = await makeSandbox();
  // The first deploy starts the "old" engine (not a child of this test, so it is never a zombie).
  const first = spawnSync('bash', [sb.deploy, '--foreground', '--no-pull'], { encoding: 'utf8', env: sb.env, timeout: 60000 });
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const old = { pid: sb.readPid() };
  assert.ok(alive(old.pid));
  try {
    const r = spawnSync('bash', [sb.deploy, '--foreground', '--no-pull'], { encoding: 'utf8', env: sb.env, timeout: 60000 });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /Stopping the engine \(process group/);
    assert.ok(waitFor(() => !alive(old.pid), 2000), 'old engine was stopped');
    const pid = sb.readPid();
    assert.notEqual(pid, old.pid);
    assert.ok(alive(pid), 'new engine is running');
  } finally { killGroup(old.pid); sb.cleanup(); }
});

test('deploy.sh stops the engine in an old tmux session and removes the session', async () => {
  // A "pane shell" with a running child, like an engine inside tmux.
  const pane = spawn('bash', ['-c', 'sleep 300; true'], { detached: true, stdio: 'ignore' });
  pane.unref();
  sleepMs(300);
  const sb = await makeSandbox({ tmuxPanePid: pane.pid });
  try {
    const r = spawnSync('bash', [sb.deploy, '--foreground', '--no-pull'], { encoding: 'utf8', env: sb.env, timeout: 60000 });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /Stopping the engine in the old tmux session autotrade/);
    assert.match(r.stdout, /Removed the old tmux session/);
    const calls = fs.readFileSync(sb.calls, 'utf8');
    assert.match(calls, /tmux send-keys -t autotrade C-c/);
    assert.match(calls, /tmux kill-session -t autotrade/);
    assert.equal(fs.existsSync(sb.tmuxState), false);
    assert.ok(alive(sb.readPid()), 'new background engine is running');
  } finally { killGroup(pane.pid); sb.cleanup(); }
});

test('deploy.sh refuses to start a second copy when the engine port is still taken', async () => {
  const sb = await makeSandbox();
  const server = net.createServer().listen(Number(sb.env.ENGINE_PORT), '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  try {
    const child = spawn('bash', [sb.deploy, '--foreground', '--no-pull'], { env: sb.env });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const code = await new Promise((r) => child.on('close', r));
    assert.equal(code, 1, out);
    assert.match(out, /still listening on port/);
    assert.equal(fs.existsSync(sb.pidFile), false, 'no engine started');
  } finally { server.close(); sb.cleanup(); }
});

test('deploy.sh by default detaches and keeps going after the shell that ran it is killed', async () => {
  const sb = await makeSandbox({ buildSleep: 3 });
  try {
    // Run in its own process group, like an ssh login shell, then kill that whole group mid-build.
    const shell = spawn('bash', [sb.deploy, '--no-pull'], { env: sb.env, detached: true, stdio: 'ignore' });
    const log = path.join(sb.root, 'logs', 'deploy.log');
    const logText = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '');
    assert.ok(waitFor(() => /Building/.test(logText()), 15000), 'deploy reached the build step: ' + logText());
    process.kill(-shell.pid, 'SIGHUP');
    try { process.kill(-shell.pid, 'SIGKILL'); } catch { /* already gone */ }
    assert.ok(waitFor(() => /Engine OK/.test(logText()), 30000), 'deploy finished: ' + logText());
    assert.match(logText(), /detached from the terminal/);
    assert.ok(alive(sb.readPid()), 'engine is running');
  } finally { sb.cleanup(); }
});

test('deploy.sh by default follows the detached run and returns its exit code', async () => {
  const sb = await makeSandbox();
  try {
    const r = spawnSync('bash', [sb.deploy, '--no-pull'], { encoding: 'utf8', env: sb.env, timeout: 60000 });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /detached from the terminal/);
    assert.match(r.stdout, /Engine OK/);
    // A failing deploy reports the failure in the terminal too.
    fs.writeFileSync(path.join(sb.bin, 'npm'), '#!/bin/sh\n[ "$1 $2" = "run build" ] && exit 1\nexit 0\n', { mode: 0o755 });
    const f = spawnSync('bash', [sb.deploy, '--no-pull'], { encoding: 'utf8', env: sb.env, timeout: 60000 });
    assert.equal(f.status, 1, f.stdout + f.stderr);
    assert.match(f.stdout, /Build failed/);
  } finally { sb.cleanup(); }
});
