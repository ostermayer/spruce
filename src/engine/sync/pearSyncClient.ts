/**
 * React Native IPC bridge to the Holepunch / Pear Bare worklet (`workers/pear-sync.js`).
 * - Byte-buffered newline framing (never splits multibyte UTF-8 sequences across chunks!)
 * - 16 MB frame cap protects RN heap from malformed peers
 * - Cleanly resets `ipc` on failure or stop so retries recover cleanly
 */

import b4a from 'b4a';
import { getPearStoragePath } from '../downloads/downloadManager';
import { PearSyncSnapshot } from './pearSyncModel';

export type PearSwarmStatus =
  | 'disconnected'
  | 'connecting'
  | 'searching'
  | 'connected'
  | 'unavailable';

export interface PearSyncEvents {
  onStatus: (status: PearSwarmStatus, peerCount: number, error?: string) => void;
  onRemoteSnapshot: (snapshot: PearSyncSnapshot) => void;
}

interface BareIpcLike {
  on: (event: string, listener: (data: Uint8Array) => void) => void;
  write: (data: Uint8Array) => void;
  end?: () => void;
}

const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const NEWLINE_BYTE = 0x0a;

class PearSyncClient {
  private ipc: BareIpcLike | null = null;
  private events: PearSyncEvents | null = null;
  private status: PearSwarmStatus = 'disconnected';
  private peerCount = 0;
  private lastError: string | null = null;
  private rxBytes: Uint8Array = b4a.alloc(0);
  private startingPromise: Promise<boolean> | null = null;
  private startGen = 0;

  setListeners(events: PearSyncEvents): void {
    this.events = events;
  }

  getState(): { status: PearSwarmStatus; peerCount: number; lastError: string | null } {
    return { status: this.status, peerCount: this.peerCount, lastError: this.lastError };
  }

  private emitStatus(status: PearSwarmStatus, peerCount: number, error?: string): void {
    this.status = status;
    this.peerCount = peerCount;
    this.lastError = error ?? null;
    this.events?.onStatus(status, peerCount, error);
  }

  private send(payload: Record<string, unknown>): void {
    if (!this.ipc) return;
    try {
      this.ipc.write(b4a.from(`${JSON.stringify(payload)}\n`));
    } catch {
      // Ignore write failures on shutting-down worker
    }
  }

  private handleRxChunk(chunk: Uint8Array): void {
    if (!chunk || chunk.byteLength === 0) return;
    if (this.rxBytes.byteLength + chunk.byteLength > MAX_FRAME_BYTES) {
      this.rxBytes = b4a.alloc(0);
      this.emitStatus(this.status, this.peerCount, 'Dropped oversized P2P frame (>16 MB).');
      return;
    }

    this.rxBytes =
      this.rxBytes.byteLength === 0 ? chunk : b4a.concat([this.rxBytes, chunk]);

    let nlIdx = this.rxBytes.indexOf(NEWLINE_BYTE);
    while (nlIdx !== -1) {
      const frameBytes = this.rxBytes.subarray(0, nlIdx);
      this.rxBytes = this.rxBytes.subarray(nlIdx + 1);
      const line = b4a.toString(frameBytes, 'utf8').trim();
      if (line) {
        try {
          const msg = JSON.parse(line) as {
            type?: string;
            status?: PearSwarmStatus;
            peerCount?: number;
            snapshot?: PearSyncSnapshot;
            message?: string;
          };
          if (msg.type === 'status' && msg.status) {
            this.emitStatus(msg.status, msg.peerCount ?? 0);
          } else if (msg.type === 'remote_snapshot' && msg.snapshot) {
            this.events?.onRemoteSnapshot(msg.snapshot);
          } else if (msg.type === 'error' && msg.message) {
            this.emitStatus(this.status, this.peerCount, msg.message);
          }
        } catch {
          // Ignore malformed frame
        }
      }
      nlIdx = this.rxBytes.indexOf(NEWLINE_BYTE);
    }
  }

  private async ensureWorker(): Promise<boolean> {
    if (this.ipc) return true;
    if (this.startingPromise) return this.startingPromise;

    this.startingPromise = (async () => {
      try {
        // Dynamic import so Metro packs via expo-bare-kit without crashing Expo Go / tests
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const workerMod = require('expo-bare-kit/workers/workers/pear-sync') as {
          default?: { start: () => Promise<{ ipc: BareIpcLike }> };
          start?: () => Promise<{ ipc: BareIpcLike }>;
        };
        const worker = workerMod.default ?? workerMod;
        if (!worker || typeof worker.start !== 'function') {
          throw new Error('Pear Bare worker not available in this build.');
        }

        const { ipc } = await worker.start();
        this.rxBytes = b4a.alloc(0);
        ipc.on('data', (chunk: Uint8Array) => this.handleRxChunk(chunk));
        this.ipc = ipc;

        return true;
      } catch (err) {
        this.ipc = null;
        this.rxBytes = b4a.alloc(0);
        this.emitStatus(
          'unavailable',
          0,
          'Pear Holepunch P2P requires a native Expo dev build (npx expo run:ios or npx expo run:android). ' +
            (err instanceof Error ? err.message : '')
        );
        return false;
      } finally {
        this.startingPromise = null;
      }
    })();

    return this.startingPromise;
  }

  async start(params: {
    syncKey: string;
    deviceId: string;
    snapshot: PearSyncSnapshot;
  }): Promise<boolean> {
    const myGen = ++this.startGen;
    const ok = await this.ensureWorker();
    if (!ok || myGen !== this.startGen) return false;

    const storagePath = getPearStoragePath();
    this.emitStatus('connecting', 0);
    this.send({
      type: 'start',
      storagePath,
      syncKey: params.syncKey,
      deviceId: params.deviceId,
      snapshot: params.snapshot,
    });
    return true;
  }

  pushSnapshot(snapshot: PearSyncSnapshot): void {
    if (!this.ipc) return;
    this.send({ type: 'push_snapshot', snapshot });
  }

  requestSync(): void {
    if (!this.ipc) return;
    this.send({ type: 'request_sync' });
  }

  stop(): void {
    this.startGen++;
    if (!this.ipc) {
      this.emitStatus('disconnected', 0);
      return;
    }
    this.send({ type: 'stop' });
    this.emitStatus('disconnected', 0);
  }
}

export const pearSyncClient = new PearSyncClient();
