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

function loadSyncWorker({ corestoreReadyError = null, flushPromiseFactory = null, bare = null } = {}) {
  const swarms = [];
  const stores = [];
  class FakeSwarm extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.suspendCalls = 0;
      this.resumeCalls = 0;
      this.destroyCalls = 0;
      swarms.push(this);
    }

    join() {
      return { flushed: () => (flushPromiseFactory ? flushPromiseFactory() : Promise.resolve()) };
    }

    async suspend() {
      this.suspendCalls += 1;
    }

    async resume() {
      this.resumeCalls += 1;
    }

    async destroy() {
      this.destroyCalls += 1;
    }
  }
  class FakeCorestore {
    constructor() {
      this.closeCalls = 0;
      stores.push(this);
    }

    async ready() {
      if (corestoreReadyError) throw corestoreReadyError;
    }

    get() {
      return { length: 0, ready: async () => {}, append: async () => {}, clear: async () => {} };
    }

    async close() {
      this.closeCalls += 1;
    }
  }
  const fakeCrypto = {
    data: (buf) => crypto.createHash('sha256').update(buf).digest(),
    randomBytes: (n) => crypto.randomBytes(n),
  };
  const fakes = { hyperswarm: FakeSwarm, corestore: FakeCorestore, 'hypercore-crypto': fakeCrypto };
  const workerRequire = createRequire(WORKER_PATH);
  const workerModule = { exports: {} };
  const source = fs.readFileSync(WORKER_PATH, 'utf8');
  const prevBare = globalThis.Bare;
  if (bare !== null) globalThis.Bare = bare;
  try {
    vm.compileFunction(source, ['require', 'module', 'exports'], { filename: WORKER_PATH })(
      (name) => fakes[name] ?? workerRequire(name),
      workerModule,
      workerModule.exports
    );
  } finally {
    if (bare !== null) {
      if (prevBare === undefined) delete globalThis.Bare;
      else globalThis.Bare = prevBare;
    }
  }
  return { start: workerModule.exports, swarms, stores };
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
  const { start, swarms, stores } = loadSyncWorker(options);
  const ipc = new FakeIpc();
  const prevBare = globalThis.Bare;
  if (options?.bare) globalThis.Bare = options.bare;
  let stopHook;
  try {
    stopHook = start({ ipc });
  } finally {
    if (options?.bare) {
      if (prevBare === undefined) delete globalThis.Bare;
      else globalThis.Bare = prevBare;
    }
  }
  ipc.send({ type: 'start', storagePath: '/unused', syncKey: 'shared-sync-key', deviceId });
  if (!options?.skipWaitForStart) {
    await waitFor(
      () => ipc.messages.some((m) => m.status === 'searching' || m.type === 'error'),
      'the worker to start'
    );
  }
  return { ipc, swarm: swarms[0], swarms, stores, stopHook };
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

  it('suspends and resumes Hyperswarm via explicit IPC commands and Bare lifecycle events', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const bare = new EventEmitter();
    const { ipc, swarm, stopHook } = await startSyncWorker('dev-a', { bare });

    ipc.send({ type: 'suspend' });
    await waitFor(() => swarm.suspendCalls === 1, 'swarm suspend via IPC');
    // Duplicate suspend is a no-op
    ipc.send({ type: 'suspend' });
    await nextTurn();
    await nextTurn();
    assert.equal(swarm.suspendCalls, 1);

    ipc.send({ type: 'resume' });
    await waitFor(() => swarm.resumeCalls === 1, 'swarm resume via IPC');

    bare.emit('suspend');
    await waitFor(() => swarm.suspendCalls === 2, 'swarm suspend via Bare event');
    bare.emit('resume');
    await waitFor(() => swarm.resumeCalls === 2, 'swarm resume via Bare event');

    // Cleanup hook destroys swarm and removes Bare listeners
    await stopHook();
    assert.equal(swarm.destroyCalls, 1);
    assert.equal(bare.listenerCount('suspend'), 0);
    assert.equal(bare.listenerCount('resume'), 0);
  });

  it('clears the 20s FLUSH_TIMEOUT_MS timer once discovery.flushed() resolves and wakes immediately on suspend', async () => {
    const activeTimers = new Set();
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    globalThis.setTimeout = (fn, ms, ...rest) => {
      const handle = origSetTimeout(() => {
        activeTimers.delete(handle);
        fn(...rest);
      }, ms);
      if (ms === 20_000) activeTimers.add(handle);
      return handle;
    };
    globalThis.clearTimeout = (handle) => {
      activeTimers.delete(handle);
      return origClearTimeout(handle);
    };
    try {
      const { stopHook } = await startSyncWorker('dev-a');
      assert.equal(activeTimers.size, 0, '20s flush timer should be cleared after flushed() resolves');
      await stopHook();

      // Suspend arriving while flushed() is still pending should cancel the wait immediately
      const neverFlush = () => new Promise(() => {});
      const pending = await startSyncWorker('dev-b', {
        flushPromiseFactory: neverFlush,
        skipWaitForStart: true,
      });
      await waitFor(() => pending.swarms.length === 1, 'swarm to be created');
      assert.equal(activeTimers.size, 1);
      pending.ipc.send({ type: 'suspend' });
      await waitFor(() => pending.swarms[0].suspendCalls === 1, 'pending flush to suspend immediately');
      assert.equal(activeTimers.size, 0, '20s flush timer should be cleared when woken by suspend');
      await pending.stopHook();
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });

  it('DeepSeek H1: start does not emit a spurious disconnected status frame before connecting/searching', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { ipc, stopHook } = await startSyncWorker('dev-a');
    assert.deepEqual(ipc.statuses(), ['connecting', 'searching']);
    await stopHook();
  });

  it('GLM M-1: suspend destroys active authenticated peers and resume re-authenticates and exchanges latestSnapshot', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const deviceA = await startSyncWorker('dev-a');
    const deviceB = await startSyncWorker('dev-b');

    const snapshotV1 = { version: 1, marker: 'before-suspend' };
    deviceA.ipc.send({ type: 'push_snapshot', snapshot: snapshotV1 });
    await nextTurn();

    const [connA1, connB1] = connectedConnPair();
    deviceA.swarm.emit('connection', connA1);
    deviceB.swarm.emit('connection', connB1);
    await waitFor(() => deviceA.ipc.statuses().includes('connected'), 'A connects to B before suspend');
    await waitFor(() => deviceB.ipc.statuses().includes('connected'), 'B connects to A before suspend');

    // Suspending device A must destroy its surviving peer socket before suspending the swarm
    deviceA.ipc.send({ type: 'suspend' });
    await waitFor(() => deviceA.swarm.suspendCalls === 1, 'A suspends');
    assert.equal(connA1.destroyed, true, 'active peer socket must be destroyed on suspend');

    // Resume device A with an updated snapshot; a freshly reconnected peer must re-authenticate & receive it
    const snapshotV2 = { version: 2, marker: 'after-resume' };
    deviceA.ipc.send({ type: 'push_snapshot', snapshot: snapshotV2 });
    deviceA.ipc.send({ type: 'resume' });
    await waitFor(() => deviceA.swarm.resumeCalls === 1, 'A resumes');

    const [connA2, connB2] = connectedConnPair();
    deviceA.swarm.emit('connection', connA2);
    deviceB.swarm.emit('connection', connB2);
    await waitFor(
      () =>
        deviceB.ipc.messages.some(
          (m) => m.type === 'remote_snapshot' && m.snapshot?.marker === 'after-resume'
        ),
      'B receives latestSnapshot after A resumes and re-authenticates'
    );

    await deviceA.stopHook();
    await deviceB.stopHook();
  });
});
