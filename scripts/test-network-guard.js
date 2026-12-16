/**
 * Preloaded into every test file (`node --require ./scripts/test-network-guard.js --test`):
 * a test never reaches a real server. A fetch, WebSocket, EventSource or socket to a host
 * other than this machine fails at once with an error naming its address. The error is also
 * raised uncaught on the next turn, so a call the code under test swallows still fails the
 * test that made it. A test that needs a server stubs `fetch`, or runs one on 127.0.0.1.
 */
'use strict';

const net = require('node:net');

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function isLoopbackHost(host) {
  return LOOPBACK_HOSTS.has(String(host).toLowerCase());
}

function isLoopbackUrl(address) {
  try {
    return isLoopbackHost(new URL(address).hostname);
  } catch {
    return false;
  }
}

/** The error for a blocked call, raised again uncaught so a swallowed call still fails. */
function blockedCall(what) {
  const error = new Error(`Network access is blocked in tests: ${what}. Stub it in the test.`);
  error.code = 'ERR_TEST_NETWORK_BLOCKED';
  setImmediate(() => {
    throw error;
  });
  return error;
}

function requestAddress(input) {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return String(input?.url ?? input);
}

const realFetch = globalThis.fetch;
globalThis.fetch = async function guardedFetch(input, init) {
  const address = requestAddress(input);
  if (!isLoopbackUrl(address)) throw blockedCall(`fetch ${address}`);
  return realFetch(input, init);
};

/** A WebSocket or EventSource to a remote host throws at construction. */
function guardConstructor(name) {
  const Real = globalThis[name];
  if (typeof Real !== 'function') return;
  globalThis[name] = class extends Real {
    constructor(address, ...rest) {
      const text = requestAddress(address);
      if (!isLoopbackUrl(text)) throw blockedCall(`${name} ${text}`);
      super(address, ...rest);
    }
  };
}
guardConstructor('WebSocket');
guardConstructor('EventSource');

/** The host a `net` connect call names, or null for a local (IPC) path. */
function connectHost(args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (first && typeof first === 'object') {
    if (first.path) return null;
    return first.host ?? 'localhost';
  }
  if (typeof first === 'string' && Number.isNaN(Number(first))) return null; // an IPC path
  return typeof args[1] === 'string' ? args[1] : 'localhost';
}

// Below every client (`http`, `https`, `tls`, `net`): checked before any name lookup.
const realConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedConnect(...args) {
  const host = connectHost(args);
  if (host !== null && !isLoopbackHost(host)) {
    const error = blockedCall(`connect to ${host}`);
    process.nextTick(() => this.destroy(error));
    return this;
  }
  return realConnect.apply(this, args);
};
