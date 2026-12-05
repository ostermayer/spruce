/**
 * Holepunch / Pear Bare Worklet for Pine Zero-Server P2P Sync.
 * Bundled natively into iOS & Android via `expo-bare-kit` (`bare-stow`).
 *
 * Security & Reliability:
 *  - Isolated native Bare background thread (JSC on iOS, QuickJS on Android).
 *  - Byte-buffered NDJSON framing (never corrupts split multibyte UTF-8 sequences).
 *  - Serialized start/stop lifecycle with monotonic session generation checks after every await.
 *  - Keyed BLAKE2b mutual challenge-response nonce proof over Hyperswarm Noise connections.
 *  - Bounded Corestore snapshot retention + 20s timeout on `discovery.flushed()`.
 */

const Hyperswarm = require('hyperswarm');
const Corestore = require('corestore');
const crypto = require('hypercore-crypto');
const b4a = require('b4a');

const MAX_FRAME_BYTES = 16 * 1024 * 1024;
// Before auth a peer may only send `hello` and `auth`, both tiny, and must finish quickly,
// so strangers who learn the swarm topic cannot pin memory or CPU on the phone.
const PRE_AUTH_MAX_FRAME_BYTES = 4 * 1024;
const AUTH_TIMEOUT_MS = 10_000;
// Hyperswarm's default is unlimited incoming connections.
const MAX_SERVER_CONNECTIONS = 16;
const NEWLINE_BYTE = 0x0a;
const FLUSH_TIMEOUT_MS = 20_000;
const MAX_STORED_SNAPSHOTS = 25;

function deriveTopic(syncKey) {
  return crypto.data(b4a.from(`pine-p2p-sync-topic-v1:${syncKey}`));
}

function hmacBlake2bHex(keyBuf, messageBuf) {
  const BLOCK = 64;
  const k = keyBuf.byteLength > BLOCK ? crypto.data(keyBuf) : keyBuf;
  const keyBlock = b4a.alloc(BLOCK);
  b4a.copy(k, keyBlock, 0, 0, k.byteLength);
  const ipad = b4a.alloc(BLOCK);
  const opad = b4a.alloc(BLOCK);
  for (let i = 0; i < BLOCK; i++) {
    ipad[i] = keyBlock[i] ^ 0x36;
    opad[i] = keyBlock[i] ^ 0x5c;
  }
  const inner = crypto.data(b4a.concat([ipad, messageBuf]));
  const outer = crypto.data(b4a.concat([opad, inner]));
  return b4a.toString(outer, 'hex');
}

function constantTimeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Directional keyed MAC binding both nonces, both device IDs, and both Hyperswarm
 * Noise public keys so single- or multi-connection reflection attacks can never succeed.
 */
function computeDirectionalAuthProof(params) {
  const macKey = crypto.data(b4a.from(`spruce-p2p-auth-key-v2:${params.syncKey}`));
  const transcript = [
    'spruce-p2p-auth-v2',
    params.senderDeviceId,
    params.receiverDeviceId,
    params.senderNonce,
    params.receiverNonce,
    params.senderPubHex,
    params.receiverPubHex,
  ].join('|');
  return hmacBlake2bHex(macKey, b4a.from(transcript, 'utf8'));
}

function emitJsonLine(frame, onLine) {
  const line = b4a.toString(frame, 'utf8').trim();
  if (line.length === 0) return;
  try {
    onLine(JSON.parse(line));
  } catch {
    // Ignore malformed frame
  }
}

/**
 * Byte-buffered newline-delimited JSON reader so multibyte UTF-8 characters split
 * across TCP/IPC chunks are NEVER corrupted. Each frame is checked against
 * `maxFrameBytes()` when it is read, so a cap raised by one frame (auth) applies to the
 * next frame in the same chunk. A partial frame is concatenated once, when it completes.
 */
function makeByteLineReader(onLine, onOverflow, maxFrameBytes = () => MAX_FRAME_BYTES) {
  let parts = [];
  let partBytes = 0;
  const overflow = () => {
    parts = [];
    partBytes = 0;
    if (onOverflow) onOverflow();
  };
  return (chunk) => {
    if (!chunk || chunk.byteLength === 0) return;
    let start = 0;
    for (let nl = chunk.indexOf(NEWLINE_BYTE); nl !== -1; nl = chunk.indexOf(NEWLINE_BYTE, start)) {
      if (partBytes + nl - start > maxFrameBytes()) {
        overflow();
        return;
      }
      const tail = chunk.subarray(start, nl);
      const frame = parts.length === 0 ? tail : b4a.concat([...parts, tail]);
      parts = [];
      partBytes = 0;
      start = nl + 1;
      emitJsonLine(frame, onLine);
    }
    const rest = chunk.subarray(start);
    if (partBytes + rest.byteLength > maxFrameBytes()) {
      overflow();
      return;
    }
    if (rest.byteLength > 0) {
      parts.push(rest);
      partBytes += rest.byteLength;
    }
  };
}

module.exports = function start({ ipc }) {
  let swarm = null;
  let store = null;
  let logCore = null;
  let activeSyncKey = null;
  let localDeviceId = 'pine-mobile';
  let latestSnapshot = null;
  let sessionGen = 0;

  // Serialize async start/stop/push commands so stop() during start() can never race!
  let cmdChain = Promise.resolve();
  const authedPeers = new Set();

  function enqueueCmd(fn) {
    cmdChain = cmdChain
      .then(fn, fn)
      .catch((err) => {
        sendToUI({
          type: 'error',
          message: err && err.message ? err.message : String(err),
        });
      });
  }

  function sendToUI(msg) {
    try {
      ipc.write(b4a.from(`${JSON.stringify(msg)}\n`));
    } catch {
      // Ignore closed IPC channel
    }
  }

  function sendToPeer(conn, msg) {
    try {
      conn.write(b4a.from(`${JSON.stringify(msg)}\n`));
    } catch {
      // Peer disconnected
    }
  }

  function broadcastSnapshot() {
    if (!latestSnapshot) return;
    for (const peer of authedPeers) {
      sendToPeer(peer, { type: 'snapshot', snapshot: latestSnapshot });
    }
  }

  async function persistSnapshotToCore(snapshot) {
    if (!logCore) return;
    try {
      // Keep local Hypercore bounded by clearing old entries periodically
      if (logCore.length >= MAX_STORED_SNAPSHOTS && typeof logCore.clear === 'function') {
        await logCore.clear(0, logCore.length - 5).catch(() => {});
      }
      await logCore.append(b4a.from(JSON.stringify(snapshot)));
    } catch {
      // Non-fatal local append failure
    }
  }

  async function stopSwarmInternal() {
    authedPeers.clear();
    if (swarm) {
      const s = swarm;
      swarm = null;
      try {
        await s.destroy();
      } catch {
        // ignore
      }
    }
    if (store) {
      const st = store;
      store = null;
      logCore = null;
      try {
        await st.close();
      } catch {
        // ignore
      }
    }
    activeSyncKey = null;
    sendToUI({ type: 'status', status: 'disconnected', peerCount: 0 });
  }

  async function startSwarmInternal(gen, { storagePath, syncKey, deviceId, snapshot }) {
    await stopSwarmInternal();
    if (gen !== sessionGen) return;

    activeSyncKey = syncKey;
    localDeviceId = deviceId || 'pine-mobile';
    latestSnapshot = snapshot || null;

    sendToUI({ type: 'status', status: 'connecting', peerCount: 0 });

    const nextStore = new Corestore(storagePath);
    try {
      await nextStore.ready();
    } catch (err) {
      // Release whatever opened so a retry can reopen the same storage path.
      await nextStore.close().catch(() => {});
      throw err;
    }
    if (gen !== sessionGen) {
      await nextStore.close().catch(() => {});
      return;
    }
    store = nextStore;

    const nextCore = store.get({ name: 'pine-sync-snapshots' });
    await nextCore.ready();
    if (gen !== sessionGen) {
      await stopSwarmInternal();
      return;
    }
    logCore = nextCore;

    if (latestSnapshot) {
      await persistSnapshotToCore(latestSnapshot);
      if (gen !== sessionGen) {
        await stopSwarmInternal();
        return;
      }
    }

    const nextSwarm = new Hyperswarm({ maxServerConnections: MAX_SERVER_CONNECTIONS });
    swarm = nextSwarm;

    nextSwarm.on('connection', (conn) => {
      if (gen !== sessionGen) {
        conn.destroy();
        return;
      }
      const localPubHex = conn.publicKey ? b4a.toString(conn.publicKey, 'hex') : '';
      const remotePubHex = conn.remotePublicKey ? b4a.toString(conn.remotePublicKey, 'hex') : '';
      if (!localPubHex || !remotePubHex || localPubHex === remotePubHex) {
        conn.destroy();
        return;
      }

      const myNonce = b4a.toString(crypto.randomBytes(16), 'hex');
      let peerNonce = null;
      let peerDeviceId = null;
      let authSent = false;
      let peerAuthenticated = false;
      const authTimer = setTimeout(() => {
        if (!peerAuthenticated) conn.destroy();
      }, AUTH_TIMEOUT_MS);

      sendToPeer(conn, {
        type: 'hello',
        deviceId: localDeviceId,
        nonce: myNonce,
      });

      const handleMessage = (msg) => {
        if (gen !== sessionGen || !activeSyncKey || !msg || typeof msg !== 'object') return;

        if (
          msg.type === 'hello' &&
          typeof msg.nonce === 'string' &&
          typeof msg.deviceId === 'string'
        ) {
          if (
            authSent ||
            !/^[0-9a-f]{32}$/i.test(msg.nonce) ||
            msg.deviceId.length === 0 ||
            msg.deviceId.length > 128 ||
            msg.deviceId === localDeviceId ||
            msg.nonce === myNonce
          ) {
            conn.destroy();
            return;
          }
          peerNonce = msg.nonce;
          peerDeviceId = msg.deviceId;
          authSent = true;
          const proof = computeDirectionalAuthProof({
            syncKey: activeSyncKey,
            senderDeviceId: localDeviceId,
            receiverDeviceId: peerDeviceId,
            senderNonce: myNonce,
            receiverNonce: peerNonce,
            senderPubHex: localPubHex,
            receiverPubHex: remotePubHex,
          });
          sendToPeer(conn, {
            type: 'auth',
            deviceId: localDeviceId,
            proof,
          });
          return;
        }

        if (
          msg.type === 'auth' &&
          typeof msg.proof === 'string' &&
          typeof msg.deviceId === 'string'
        ) {
          if (
            !peerNonce ||
            !peerDeviceId ||
            msg.deviceId !== peerDeviceId ||
            msg.deviceId === localDeviceId
          ) {
            conn.destroy();
            return;
          }
          const expected = computeDirectionalAuthProof({
            syncKey: activeSyncKey,
            senderDeviceId: peerDeviceId,
            receiverDeviceId: localDeviceId,
            senderNonce: peerNonce,
            receiverNonce: myNonce,
            senderPubHex: remotePubHex,
            receiverPubHex: localPubHex,
          });
          if (!constantTimeEqualHex(msg.proof, expected)) {
            conn.destroy();
            return;
          }
          if (!peerAuthenticated) {
            peerAuthenticated = true;
            clearTimeout(authTimer);
            authedPeers.add(conn);
            sendToUI({
              type: 'status',
              status: 'connected',
              peerCount: authedPeers.size,
            });
            if (latestSnapshot) {
              sendToPeer(conn, { type: 'snapshot', snapshot: latestSnapshot });
            }
          }
          return;
        }

        if (!peerAuthenticated) return;

        if (msg.type === 'snapshot' && msg.snapshot) {
          sendToUI({ type: 'remote_snapshot', snapshot: msg.snapshot });
        } else if (msg.type === 'request_snapshot' && latestSnapshot) {
          sendToPeer(conn, { type: 'snapshot', snapshot: latestSnapshot });
        }
      };

      const onFrameOverflow = () => {
        if (peerAuthenticated) {
          sendToUI({ type: 'error', message: 'Dropped a sync snapshot over 16 MB from a peer device.' });
        }
        conn.destroy();
      };
      const maxFrameBytes = () => (peerAuthenticated ? MAX_FRAME_BYTES : PRE_AUTH_MAX_FRAME_BYTES);
      conn.on('data', makeByteLineReader(handleMessage, onFrameOverflow, maxFrameBytes));

      const cleanup = () => {
        clearTimeout(authTimer);
        if (authedPeers.delete(conn) && gen === sessionGen) {
          sendToUI({
            type: 'status',
            status: authedPeers.size > 0 ? 'connected' : 'searching',
            peerCount: authedPeers.size,
          });
        }
      };

      conn.on('close', cleanup);
      conn.on('error', cleanup);
    });

    const topic = deriveTopic(syncKey);
    const discovery = nextSwarm.join(topic, { server: true, client: true });

    // Race discovery.flushed() against a 20s timeout so DHT stalls never hang UI in 'connecting' forever
    await Promise.race([
      discovery.flushed(),
      new Promise((resolve) => setTimeout(resolve, FLUSH_TIMEOUT_MS)),
    ]);

    if (gen !== sessionGen) return;

    sendToUI({
      type: 'status',
      status: authedPeers.size > 0 ? 'connected' : 'searching',
      peerCount: authedPeers.size,
    });
  }

  /**
   * A failed start must end as 'disconnected', or the UI stays 'connecting' and
   * "Sync now" never starts the session again.
   */
  async function startSwarmOrDisconnect(gen, cmd) {
    try {
      await startSwarmInternal(gen, cmd);
    } catch (err) {
      await stopSwarmInternal();
      throw err;
    }
  }

  ipc.on(
    'data',
    makeByteLineReader(
      (cmd) => {
        if (!cmd || typeof cmd !== 'object') return;
        if (cmd.type === 'start') {
          const gen = ++sessionGen;
          enqueueCmd(() => startSwarmOrDisconnect(gen, cmd));
        } else if (cmd.type === 'push_snapshot' && cmd.snapshot) {
          const gen = sessionGen;
          enqueueCmd(async () => {
            if (gen !== sessionGen) return;
            latestSnapshot = cmd.snapshot;
            await persistSnapshotToCore(latestSnapshot);
            broadcastSnapshot();
          });
        } else if (cmd.type === 'request_sync') {
          enqueueCmd(async () => {
            for (const peer of authedPeers) {
              sendToPeer(peer, { type: 'request_snapshot' });
            }
            broadcastSnapshot();
          });
        } else if (cmd.type === 'stop') {
          ++sessionGen;
          enqueueCmd(() => stopSwarmInternal());
        }
      },
      () => {
        sendToUI({ type: 'error', message: 'Dropped oversized IPC payload (>16 MB).' });
      }
    )
  );

  sendToUI({ type: 'ready' });
};
