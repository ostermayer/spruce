/**
 * The test-wide network guard (`scripts/test-network-guard.js`), which `npm test` preloads
 * into every test file: a test never reaches a real server. Each case runs a small script in
 * a child process with the guard preloaded, as the test runner loads it.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const GUARD = path.join(__dirname, '..', 'test-network-guard.js');
const LIVE_HEALTH = 'https://spruceapp.fm/api/notes/health';

function runGuarded(script) {
  const run = spawnSync(process.execPath, ['--require', GUARD, '-e', script], {
    encoding: 'utf8',
    timeout: 20_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

describe('the test network guard', () => {
  it('rejects a fetch with an error naming its address', () => {
    const run = runGuarded(`fetch(${JSON.stringify(LIVE_HEALTH)}).then(
      () => console.log('REACHED'),
      (error) => console.log('REJECTED ' + error.message)
    );`);
    assert.match(run.stdout, /^REJECTED .*https:\/\/spruceapp\.fm\/api\/notes\/health/m);
    assert.doesNotMatch(run.stdout, /REACHED/);
  });

  it('fails the run even when the code under test swallows the error', () => {
    const run = runGuarded(`fetch(new URL(${JSON.stringify(LIVE_HEALTH)})).catch(() => {});`);
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /https:\/\/spruceapp\.fm\/api\/notes\/health/);
  });

  it('blocks a WebSocket and a socket to a remote host, before any lookup', () => {
    const socket = runGuarded(`try { new WebSocket('wss://relay.example.com/ws'); console.log('OPENED'); }
      catch (error) { console.log('THREW ' + error.message); }`);
    assert.match(socket.stdout, /^THREW .*wss:\/\/relay\.example\.com\/ws/m);
    const https = runGuarded(`const req = require('node:https').get('https://example.com/feed.xml');
      req.on('error', (error) => console.log('ERROR ' + error.message));`);
    assert.match(https.stdout, /^ERROR .*example\.com/m);
    assert.notEqual(https.status, 0);
  });

  it('lets a test talk to its own server on this machine', () => {
    const run = runGuarded(`const http = require('node:http');
      const server = http.createServer((req, res) => res.end('local ok'));
      server.listen(0, '127.0.0.1', async () => {
        const { port } = server.address();
        const body = await (await fetch('http://127.0.0.1:' + port + '/')).text();
        console.log(body);
        server.close();
      });`);
    assert.equal(run.stdout.trim(), 'local ok', run.stderr);
    assert.equal(run.status, 0);
  });
});
