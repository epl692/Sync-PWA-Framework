import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import { BlobRelay, type BlobRelayOptions } from './blobRelay';
import { createFileBlobStorage } from './fileBlobStorage';
import { RelayHub, type RelayHubOptions } from './relayHub';

export interface RelayServerOptions {
  port?: number;
  host?: string;
  /** Memory budget and per-peer rate limits of the hub. The defaults suit an internet-facing relay. */
  hub?: Omit<RelayHubOptions, 'onThrottle' | 'onAbuse'>;
  /** Simultaneous connections. Further ones are refused. Default 5000. */
  maxConnections?: number;
  /** Simultaneous connections from one address. Default: no limit (behind a reverse proxy every client shares its address). */
  maxConnectionsPerIp?: number;
  /**
   * Store attachments (spec 004). `dir` is where ciphertext blobs are kept on disk; the caps and the idle period are those of
   * `BlobRelay`. Off unless given.
   */
  blobs?: { dir: string } & Omit<BlobRelayOptions, 'storage'>;
}

export interface RelayServer {
  port: number;
  hub: RelayHub;
  /** Present when blob storage is on. */
  blobRelay?: BlobRelay;
  close(): Promise<void>;
}

/** Start a WebSocket relay. Pass port 0 to pick a free port. */
export async function createRelayServer(opts: RelayServerOptions = {}): Promise<RelayServer> {
  const sockets = new Map<string, WebSocket>();
  const resumeAt = new Map<string, ReturnType<typeof setTimeout>>();
  const hub = new RelayHub(
    (peerId, bytes) => {
      const ws = sockets.get(peerId);
      if (ws && ws.readyState === ws.OPEN) ws.send(bytes);
    },
    {
      ...opts.hub,
      // a peer over its rate is not read from for a while: the sender's own socket buffer slows it down and nothing is dropped
      onThrottle: (peerId, ms) => {
        const ws = sockets.get(peerId);
        if (!ws || resumeAt.has(peerId)) return;
        ws.pause();
        const t = setTimeout(() => {
          resumeAt.delete(peerId);
          ws.resume();
        }, Math.min(ms, 10_000));
        resumeAt.set(peerId, t);
      },
      onAbuse: (peerId) => sockets.get(peerId)?.terminate(),
    },
  );
  const { dir, ...blobOpts } = opts.blobs ?? { dir: '' };
  const blobRelay = opts.blobs ? new BlobRelay(hub, { ...blobOpts, storage: await createFileBlobStorage(dir) }) : undefined;
  const wss = new WebSocketServer({
    port: opts.port ?? 8787,
    host: opts.host,
    maxPayload: opts.hub?.maxMessageBytes ?? 4 * 1024 * 1024,
  });
  await new Promise<void>((resolveListening, reject) => {
    wss.once('listening', () => resolveListening());
    wss.once('error', reject);
  });
  const maxConnections = opts.maxConnections ?? 5000;
  const perIp = new Map<string, number>();
  let next = 0;
  wss.on('connection', (ws, req) => {
    const ip = req.socket.remoteAddress ?? '';
    const fromIp = perIp.get(ip) ?? 0;
    if (sockets.size >= maxConnections || (opts.maxConnectionsPerIp !== undefined && fromIp >= opts.maxConnectionsPerIp)) {
      ws.close(1013, 'the relay is full'); // 1013: try again later
      return;
    }
    perIp.set(ip, fromIp + 1);
    const id = `c${++next}`;
    sockets.set(id, ws);
    ws.on('message', (data, isBinary) => {
      if (!isBinary) return; // the protocol is binary-only
      const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
      try {
        hub.onMessage(id, new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
      } catch (err) {
        // whatever a peer sends, a fault while handling it ends that connection, never the relay
        console.warn('relay: dropped a connection after an error:', err);
        ws.terminate();
      }
    });
    ws.on('close', () => {
      sockets.delete(id);
      clearTimeout(resumeAt.get(id));
      resumeAt.delete(id);
      const left = (perIp.get(ip) ?? 1) - 1;
      if (left > 0) perIp.set(ip, left);
      else perIp.delete(ip);
      hub.onDisconnect(id);
    });
    ws.on('error', () => ws.terminate());
    hub.onConnect(id);
  });
  const address = wss.address();
  const port = typeof address === 'object' && address ? address.port : (opts.port ?? 8787);
  return {
    port,
    hub,
    blobRelay,
    close: () =>
      new Promise<void>((res) => {
        blobRelay?.close();
        for (const t of resumeAt.values()) clearTimeout(t);
        for (const ws of sockets.values()) ws.terminate();
        wss.close(() => res());
      }),
  };
}

// `npm run relay-server`. Attachment storage is on when BLOB_DIR is set (BLOB_MAX_BYTES, BLOB_TOTAL_BYTES, BLOB_PER_SPACE_BYTES, BLOB_TTL_DAYS tune it).
// The packet store and the per-peer limits have safe defaults; MAX_SPACES, MAX_BYTES_PER_SPACE, MAX_TOTAL_BYTES, MAX_CONNECTIONS,
// MAX_CONNECTIONS_PER_IP, RATE_MESSAGES_PER_SEC and RATE_BYTES_PER_SEC change them (RATE_MESSAGES_PER_SEC=0 turns rate limiting off).
if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const port = Number(process.env.PORT ?? 8787);
  const num = (v: string | undefined) => (v === undefined || v === '' ? undefined : Number(v));
  const env = (k: string) => num(process.env[k]);
  const blobs = process.env.BLOB_DIR
    ? {
        dir: process.env.BLOB_DIR,
        maxBlobBytes: env('BLOB_MAX_BYTES'),
        totalBytes: env('BLOB_TOTAL_BYTES'),
        perSpaceBytes: env('BLOB_PER_SPACE_BYTES'),
        ttlMs: env('BLOB_TTL_DAYS') === undefined ? undefined : env('BLOB_TTL_DAYS')! * 24 * 60 * 60 * 1000,
      }
    : undefined;
  const hub = {
    maxSpaces: env('MAX_SPACES'),
    maxBytesPerSpace: env('MAX_BYTES_PER_SPACE'),
    maxTotalBytes: env('MAX_TOTAL_BYTES'),
    rate: env('RATE_MESSAGES_PER_SEC') === 0 ? (false as const) : { messagesPerSec: env('RATE_MESSAGES_PER_SEC'), bytesPerSec: env('RATE_BYTES_PER_SEC') },
  };
  createRelayServer({ port, blobs, hub, maxConnections: env('MAX_CONNECTIONS'), maxConnectionsPerIp: env('MAX_CONNECTIONS_PER_IP') }).then((s) =>
    console.log(`relay listening on ws://localhost:${s.port} (opaque store-and-forward${blobs ? `, blobs in ${blobs.dir}` : ''})`),
  );
}
