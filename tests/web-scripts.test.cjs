// The dashboard is split into plain deferred scripts in web/ (core.js first, main.js last).
// They share top-level names, so only their order in index.html matters: these checks make sure
// every script parses, is listed once, loads in order without touching a name a later file
// defines, and is served by the web server while paths outside web/ stay refused.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
require('ts-node/register');
const { startWebServer } = require('../src/server/web');

const webDir = path.join(__dirname, '../web');
const scripts = fs.readdirSync(webDir).filter(f => f.endsWith('.js')).sort();
const listed = [...fs.readFileSync(path.join(webDir, 'index.html'), 'utf8').matchAll(/<script defer src="\/([^"]+)"><\/script>/g)].map(m => m[1]);

test('every web script parses and index.html loads each one once, core first and main last', () => {
  for (const file of scripts) execFileSync(process.execPath, ['--check', path.join(webDir, file)]);
  assert.deepEqual([...listed].sort(), scripts);
  assert.equal(listed[0], 'core.js');
  assert.equal(listed.at(-1), 'main.js');
});

test('the scripts load in index.html order without using a name defined further down', () => {
  // A stand-in browser: every DOM call returns the same do-nothing object, so only the scripts'
  // own top-level code runs. A ReferenceError here means a script needs one loaded after it.
  const stub = new Proxy(function () {}, {
    get: (t, k) => k === Symbol.toPrimitive ? () => '' : k === Symbol.iterator ? function* () {} : k === 'then' ? undefined : stub,
    set: () => true, apply: () => stub, construct: () => stub,
  });
  const context = { console, Intl, URL, URLSearchParams, setTimeout: () => 0, setInterval: () => 0, clearTimeout() {}, clearInterval() {}, requestAnimationFrame: () => 0 };
  for (const name of ['document', 'window', 'localStorage', 'sessionStorage', 'matchMedia', 'ResizeObserver', 'fetch', 'navigator', 'location', 'EventSource', 'history', 'getComputedStyle']) context[name] = stub;
  vm.createContext(context);
  for (const file of listed) vm.runInContext(fs.readFileSync(path.join(webDir, file), 'utf8'), context, { filename: file });
});

test('the web server serves each page script and refuses paths outside web/', async () => {
  const server = startWebServer(new URL('http://127.0.0.1:9'), 0);
  await new Promise(resolve => server.once('listening', resolve));
  const get = route => new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port: server.address().port, path: route }, res => {
    let body = ''; res.setEncoding('utf8'); res.on('data', d => body += d); res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'], body }));
  }).on('error', reject));
  try {
    for (const file of scripts) {
      const res = await get('/' + file);
      assert.equal(res.status, 200, file); assert.equal(res.type, 'text/javascript');
      assert.equal(res.body, fs.readFileSync(path.join(webDir, file), 'utf8'));
    }
    assert.equal((await get('/')).status, 200);
    assert.equal((await get('/dashboard.css')).type, 'text/css');
    for (const route of ['/../package.json', '/%2e%2e/package.json', '/package.json', '/missing.js', '/web/core.js', '/dashboard.js', '/core.js/'])
      assert.equal((await get(route)).status, 404, route);
  } finally { await new Promise(resolve => server.close(resolve)); }
});
