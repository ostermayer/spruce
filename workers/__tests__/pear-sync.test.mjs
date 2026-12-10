/**
 * The P2P sync worker (`workers/pear-sync.js`), loaded with in-memory stand-ins for
 * Hyperswarm, Corestore and hypercore-crypto (b4a stays real).
 */

import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { describe, it } from 'node:test';

const WORKER_PATH = fileURLToPath(new URL('../pear-sync.js', import.meta.url));

function nextTurn() {
  return new Promise((resolve) => setImmediate(resolve));
}

async function waitFor(predicate, label) {
  for (let turn = 0; turn < 500; turn += 1) {
    if (predicate()) return;
    await nextTurn();
  }
  assert.fail(`Timed out waiting for ${label}`);
}

function loadSyncWorker({ corestoreReadyError = null } = {}) {
  const swarms = [];
  class FakeSwarm extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      swarms.push(this);
    }

    join() {
      return { flushed: async () => {} };
    }

    async destroy() {}
  }
  class FakeCorestore {
    async ready() {
      if (corestoreReadyError) throw corestoreReadyError;
    }

    get() {
      return { length: 0, ready: async () => {}, append: async () => {}, clear: async () => {} };
    }

    async close() {}
  }
  const fakeCrypto = {
    data: (buf) => crypto.createHash('sha256').update(buf).digest(),
    randomBytes: (n) => crypto.randomBytes(n),
  };
  const fakes = { hyperswarm: FakeSwarm, corestore: FakeCorestore, 'hypercore-crypto': fakeCrypto };
  const workerRequire = createRequire(WORKER_PATH);
  const workerModule = { exports: {} };
  const source = fs.readFileSync(WORKER_PATH, 'utf8');
  vm.compileFunction(source, ['require', 'module', 'exports'], { filename: WORKER_PATH })(
    (name) => fakes[name] ?? workerRequire(name),
    workerModule,
    workerModule.exports
  );
  return { start: workerModule.exports, swarms };
}

class FakeIpc extends EventEmitter {
  messages = [];

  write(buf) {
    for (const line of Buffer.from(buf).toString('utf8').split('\n')) {
      if (line) this.messages.push(JSON.parse(line));
    }
  }

  send(cmd) {
    this.emit('data', Buffer.from(`${JSON.stringify(cmd)}\n`));
  }

  statuses() {
    return this.messages.filter((m) => m.type === 'status').map((m) => m.status);
  }
}

class FakeConn extends EventEmitter {
  constructor(publicKey, remotePublicKey) {
    super();
    this.publicKey = publicKey;
    this.remotePublicKey = remotePublicKey;
    this.destroyed = false;
    this.peer = null;
  }

  write(buf) {
    const peer = this.peer;
    if (peer) setImmediate(() => !peer.destroyed && peer.emit('data', Buffer.from(buf)));
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    setImmediate(() => this.emit('close'));
  }
}

function connectedConnPair() {
  const [keyA, keyB] = [crypto.randomBytes(32), crypto.randomBytes(32)];
  const connA = new FakeConn(keyA, keyB);
  const connB = new FakeConn(keyB, keyA);
  connA.peer = connB;
  connB.peer = connA;
  return [connA, connB];
}

async function startSyncWorker(deviceId, options) {
  const { start, swarms } = loadSyncWorker(options);
  const ipc = new FakeIpc();
  start({ ipc });
  ipc.send({ type: 'start', storagePath: '/unused', syncKey: 'shared-sync-key', deviceId });
  await waitFor(() => ipc.messages.some((m) => m.status === 'searching' || m.type === 'error'), 'the worker to start');
  return { ipc, swarm: swarms[0] };
}

function strangerConn() {
  return new FakeConn(crypto.randomBytes(32), crypto.randomBytes(32));
}

describe('B23 / B35 / B34: P2P sync worker', () => {
  it('caps incoming swarm connections at 16', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { swarm } = await startSyncWorker('dev-a');
    assert.equal(swarm.options.maxServerConnections, 16);
  });

  it('destroys a peer that does not authenticate within 10 s', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { swarm } = await startSyncWorker('dev-a');
    const conn = strangerConn();
    swarm.emit('connection', conn);
    t.mock.timers.tick(9_999);
    assert.equal(conn.destroyed, false);
    t.mock.timers.tick(1);
    assert.equal(conn.destroyed, true);
  });

  it('destroys an unauthenticated peer that sends a 5 KB frame', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { swarm } = await startSyncWorker('dev-a');
    const lineConn = strangerConn();
    swarm.emit('connection', lineConn);
    lineConn.emit('data', Buffer.from(`${'x'.repeat(5 * 1024)}\n`));
    assert.equal(lineConn.destroyed, true);

    const partialConn = strangerConn();
    swarm.emit('connection', partialConn);
    partialConn.emit('data', Buffer.alloc(5 * 1024, 0x78));
    assert.equal(partialConn.destroyed, true);
  });

  it('lets authenticated peers exchange large snapshots, and drops 17 MB frames with a UI error', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const deviceA = await startSyncWorker('dev-a');
    const deviceB = await startSyncWorker('dev-b');
    const [connA, connB] = connectedConnPair();
    deviceA.swarm.emit('connection', connA);
    deviceB.swarm.emit('connection', connB);
    await waitFor(() => deviceA.ipc.statuses().includes('connected'), 'device A to authenticate B');
    await waitFor(() => deviceB.ipc.statuses().includes('connected'), 'device B to authenticate A');

    const snapshot = { notes: 'n'.repeat(64 * 1024) };
    connA.emit('data', Buffer.from(`${JSON.stringify({ type: 'snapshot', snapshot })}\n`));
    assert.deepEqual(deviceA.ipc.messages.find((m) => m.type === 'remote_snapshot').snapshot, snapshot);

    connA.emit('data', Buffer.alloc(17 * 1024 * 1024, 0x78));
    assert.equal(connA.destroyed, true);
    assert.ok(deviceA.ipc.messages.some((m) => m.type === 'error'));
  });

  it('reports disconnected after a failed start so Sync now can restart it', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { ipc } = await startSyncWorker('dev-a', { corestoreReadyError: new Error('storage busy') });
    await waitFor(() => ipc.messages.some((m) => m.type === 'error'), 'the start error');
    assert.equal(ipc.statuses().at(-1), 'disconnected');
    assert.equal(ipc.messages.at(-1).message, 'storage busy');
  });
});
