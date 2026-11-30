/**
 * RelayHub: opaque store-and-forward for Data Packets. It speaks the sync protocol but never decodes
 * packet bodies, so it needs no keys and sees only envelope metadata (Principle V). State is in memory:
 * after a restart clients simply resend what the hub lacks.
 *
 * It holds many Spaces at once and stays inside a memory budget (`maxBytesPerSpace`, `maxTotalBytes`, `maxSpaces`). A Space
 * that hits its own cap refuses further packets; when the whole budget is spent the least recently active Spaces are dropped,
 * which is safe because the hub is a cache: devices still hold their data and resend it when they next compare summaries.
 * Each peer is also rate limited (see `rateLimit.ts`).
 */

import {
  ANY_SPACE,
  EnvelopeError,
  PROTOCOL,
  addValue,
  b64urlDecode,
  b64urlEncode,
  containsValue,
  decodeEnvelope,
  decodeMessage,
  diffIntervals,
  encodeMessage,
  intersectIntervals,
  splitPacketId,
  type Held,
  type Msg,
} from '@sync/core';
import { DEFAULT_RATE, PeerRate, type RateLimitOptions } from './rateLimit';

export interface RelayHubOptions {
  maxMessageBytes?: number;
  maxEnvelopeBytes?: number;
  batchPackets?: number;
  batchBytes?: number;
  deviceName?: string;
  /** Spaces held at once. Beyond this the least recently active Space is dropped. Default 10,000. */
  maxSpaces?: number;
  /** Spaces one peer may declare. Default 256. */
  maxSpacesPerPeer?: number;
  /** Packets held for one Space; further packets are refused. Default 200,000. */
  maxPacketsPerSpace?: number;
  /** Bytes of packets held for one Space; further packets are refused. Default 256 MiB. */
  maxBytesPerSpace?: number;
  /** Bytes of packets held in all; beyond this the least recently active Spaces are dropped. Default 2 GiB. */
  maxTotalBytes?: number;
  /** Per-peer limits on what it sends. `false` turns them off. The defaults suit an internet-facing relay. */
  rate?: RateLimitOptions | false;
  /** The peer is sending faster than its limit: stop reading from it for `ms` (no message is lost). */
  onThrottle?: (peerId: string, ms: number) => void;
  /** The peer keeps sending far past its limit and its messages are being dropped: disconnect it. */
  onAbuse?: (peerId: string) => void;
  /** Clock, for tests. */
  now?: () => number;
}

interface SpaceStore {
  held: Held;
  packets: Map<string, Uint8Array>;
  bytes: number;
}

interface Peer {
  spaces: Set<string>;
  peerHeld: Map<string, Held>;
  dead: boolean;
  rate: PeerRate | undefined;
}

const MiB = 1024 * 1024;

/** An author-keyed map that inherits nothing, so no author name can collide with `constructor` or `__proto__`. */
const newHeld = (): Held => Object.create(null) as Held;

export class RelayHub {
  /** In order of last activity, oldest first: re-inserting a Space moves it to the end. */
  private spaces = new Map<string, SpaceStore>();
  private totalBytes = 0;
  private peers = new Map<string, Peer>();
  /** Binary lanes (spec 004, B-1): messages whose first byte is a registered magic bypass the sync protocol. */
  private lanes = new Map<number, (peerId: string, bytes: Uint8Array) => void>();
  private laneGone = new Set<(peerId: string) => void>();
  private readonly o: Required<Omit<RelayHubOptions, 'rate' | 'onThrottle' | 'onAbuse'>> &
    Pick<RelayHubOptions, 'onThrottle' | 'onAbuse'> & { rate: Required<RateLimitOptions> | undefined };

  constructor(
    private readonly send: (peerId: string, bytes: Uint8Array) => void,
    opts: RelayHubOptions = {},
  ) {
    this.o = {
      maxMessageBytes: opts.maxMessageBytes ?? 4 * MiB,
      maxEnvelopeBytes: opts.maxEnvelopeBytes ?? 256 * 1024,
      batchPackets: opts.batchPackets ?? 500,
      batchBytes: opts.batchBytes ?? MiB,
      deviceName: opts.deviceName ?? 'relay',
      maxSpaces: opts.maxSpaces ?? 10_000,
      maxSpacesPerPeer: opts.maxSpacesPerPeer ?? 256,
      maxPacketsPerSpace: opts.maxPacketsPerSpace ?? 200_000,
      maxBytesPerSpace: opts.maxBytesPerSpace ?? 256 * MiB,
      maxTotalBytes: opts.maxTotalBytes ?? 2048 * MiB,
      // an option left undefined (an unset environment variable, say) keeps its default
      rate: opts.rate === false ? undefined : { ...DEFAULT_RATE, ...Object.fromEntries(Object.entries(opts.rate ?? {}).filter(([, v]) => v !== undefined)) },
      onThrottle: opts.onThrottle,
      onAbuse: opts.onAbuse,
      now: opts.now ?? (() => Date.now()),
    };
  }

  // ---- Space storage ----

  /** A Space's store, or undefined if the hub holds nothing for it. Never creates one: asking about a Space costs nothing. */
  private peek(space: string): SpaceStore | undefined {
    return this.spaces.get(space);
  }

  /** Mark a Space as just used, so the least recently used are the ones dropped under pressure. */
  private touch(space: string, s: SpaceStore): void {
    this.spaces.delete(space);
    this.spaces.set(space, s);
  }

  private drop(space: string): void {
    const s = this.spaces.get(space);
    if (!s) return;
    this.totalBytes -= s.bytes;
    this.spaces.delete(space);
  }

  /** Drop the least recently active Spaces (never `keep`) until `ok` holds. False if it cannot be made to. */
  private evictUntil(keep: string, ok: () => boolean): boolean {
    for (const space of [...this.spaces.keys()]) {
      if (ok()) return true;
      if (space !== keep) this.drop(space);
    }
    return ok();
  }

  /** The store to write into for a Space, created on the first packet. Undefined if the budget cannot fit another Space. */
  private storeForWrite(space: string): SpaceStore | undefined {
    let s = this.spaces.get(space);
    if (s) return s;
    if (!this.evictUntil(space, () => this.spaces.size < this.o.maxSpaces)) return undefined;
    this.spaces.set(space, (s = { held: newHeld(), packets: new Map(), bytes: 0 }));
    return s;
  }

  /** Make room for `size` more bytes in `store`. False if the Space is at its own cap or the budget cannot be freed. */
  private reserve(space: string, store: SpaceStore, size: number): boolean {
    if (store.packets.size >= this.o.maxPacketsPerSpace || store.bytes + size > this.o.maxBytesPerSpace) return false;
    return this.evictUntil(space, () => this.totalBytes + size <= this.o.maxTotalBytes);
  }

  private emit(peerId: string, m: Msg): void {
    this.send(peerId, encodeMessage(m));
  }

  /** Register a lane handler (for example the blob relay). Peers that connect afterwards are told the lane exists. */
  onLane(magic: number, handler: (peerId: string, bytes: Uint8Array) => void): void {
    if (!Number.isInteger(magic) || magic < 0x80 || magic > 0xff) throw new RangeError(`lane magic must be 0x80..0xff, got ${magic}`);
    this.lanes.set(magic, handler);
  }
  /** Called when a peer disconnects, so a lane handler can drop its state for it. */
  onLanePeerGone(cb: (peerId: string) => void): () => void {
    this.laneGone.add(cb);
    return () => void this.laneGone.delete(cb);
  }
  /** Send raw bytes to a connected peer (a lane message). */
  sendLane(peerId: string, bytes: Uint8Array): void {
    if (this.peers.has(peerId)) this.send(peerId, bytes);
  }
  /** The Spaces a peer declared in its hello. */
  peerSpaces(peerId: string): ReadonlySet<string> {
    return this.peers.get(peerId)?.spaces ?? new Set();
  }

  onConnect(peerId: string): void {
    this.peers.set(peerId, { spaces: new Set(), peerHeld: new Map(), dead: false, rate: this.o.rate && new PeerRate(this.o.rate, this.o.now()) });
    const lanes = [...this.lanes.keys()].sort((a, b) => a - b);
    this.emit(peerId, { t: 'hello', protocol: { ...PROTOCOL }, device: this.o.deviceName, spaces: [ANY_SPACE], relay: true, ...(lanes.length ? { lanes } : {}) });
  }

  onDisconnect(peerId: string): void {
    this.peers.delete(peerId);
    for (const cb of [...this.laneGone]) cb(peerId);
  }

  /** Everything the hub currently stores, for audits (for example the plaintext scan, SC-002). Read-only copies. */
  inspect(): { spaces: Array<{ space: string; packets: Uint8Array[] }> } {
    return { spaces: [...this.spaces.entries()].map(([space, s]) => ({ space, packets: [...s.packets.values()].map((p) => p.slice()) })) };
  }

  get stats() {
    return {
      peers: this.peers.size,
      spaces: this.spaces.size,
      packets: [...this.spaces.values()].reduce((n, s) => n + s.packets.size, 0),
      bytes: this.totalBytes,
    };
  }

  onMessage(peerId: string, bytes: Uint8Array): void {
    const peer = this.peers.get(peerId);
    if (!peer || peer.dead) return;
    if (peer.rate) {
      const v = peer.rate.admit(bytes.length, this.o.now());
      if (!v.ok) {
        if (v.abusive) {
          peer.dead = true;
          this.o.onAbuse?.(peerId);
        }
        return;
      }
      if (v.waitMs > 0) this.o.onThrottle?.(peerId, v.waitMs);
    }
    if (bytes.length > 0 && bytes[0]! >= 0x80) {
      if (bytes.length <= this.o.maxMessageBytes) this.lanes.get(bytes[0]!)?.(peerId, bytes);
      return; // a lane message never reaches the sync decoder
    }
    const d = decodeMessage(bytes, this.o.maxMessageBytes);
    if (!d.ok || 'unknown' in d) return; // malformed or from the future: ignore
    const m = d.msg;
    switch (m.t) {
      case 'hello': {
        const lo = Math.max(PROTOCOL.min, m.protocol.min);
        const hi = Math.min(PROTOCOL.max, m.protocol.max);
        if (lo > hi) {
          this.emit(peerId, { t: 'error', code: 'protocol-mismatch', message: 'no common protocol version', fatal: true });
          peer.dead = true;
          return;
        }
        for (const space of m.spaces) {
          if (space === ANY_SPACE || peer.spaces.has(space)) continue;
          if (peer.spaces.size >= this.o.maxSpacesPerPeer) {
            this.emit(peerId, { t: 'error', code: 'too-many-spaces', message: `a device may sync at most ${this.o.maxSpacesPerPeer} Spaces through this relay`, fatal: false });
            break;
          }
          peer.spaces.add(space);
          this.emit(peerId, { t: 'summary', space, held: structuredClone(this.peek(space)?.held ?? {}) });
        }
        return;
      }
      case 'summary': {
        if (!peer.spaces.has(m.space)) return;
        peer.peerHeld.set(m.space, structuredClone(m.held));
        const store = this.peek(m.space);
        if (store) this.pushMissing(peerId, peer, m.space, store, this.missing(store, m.held));
        return;
      }
      case 'want': {
        const store = peer.spaces.has(m.space) ? this.peek(m.space) : undefined;
        if (store) this.pushMissing(peerId, peer, m.space, store, m.ranges);
        return;
      }
      case 'packets':
        this.onPackets(peerId, peer, m.space, m.items);
        return;
      case 'chan': {
        // A-4: plugin messages (invite handshakes). Forwarded, never stored, never decoded.
        if (!peer.spaces.size) return; // the sender must have said hello
        for (const [otherId, other] of this.peers) {
          if (otherId === peerId || other.dead) continue;
          if (m.space === ANY_SPACE || other.spaces.has(m.space)) this.emit(otherId, m);
        }
        return;
      }
      case 'ping':
        this.emit(peerId, { t: 'pong' });
        return;
      default:
        return;
    }
  }

  private missing(store: SpaceStore, theirs: Held): Held {
    const out: Held = {};
    for (const [author, iv] of Object.entries(store.held)) {
      const dd = diffIntervals(iv, Object.hasOwn(theirs, author) ? theirs[author]! : []);
      if (dd.length) out[author] = dd;
    }
    return out;
  }

  /**
   * Send what the peer asked for. `ranges` comes from the peer and can name any span, so only what this Space really holds
   * is walked: the work is bounded by the Space's size (itself capped), never by a number the peer chose.
   */
  private pushMissing(peerId: string, peer: Peer, space: string, store: SpaceStore, ranges: Held): void {
    this.touch(space, store);
    let items: string[] = [];
    let ids: string[] = [];
    let size = 0;
    const flush = () => {
      if (!items.length) return;
      this.emit(peerId, { t: 'packets', space, items });
      for (const id of ids) this.markHeld(peer, space, id);
      items = [];
      ids = [];
      size = 0;
    };
    for (const [author, iv] of Object.entries(ranges)) {
      if (!Object.hasOwn(store.held, author)) continue;
      for (const [lo, hi] of intersectIntervals(iv, store.held[author]!)) {
        for (let seq = lo; seq <= hi; seq++) {
          const id = `${author}:${seq}`;
          const raw = store.packets.get(id);
          if (!raw) continue;
          const b64 = b64urlEncode(raw);
          if (items.length && (items.length >= this.o.batchPackets || size + b64.length > this.o.batchBytes)) flush();
          items.push(b64);
          ids.push(id);
          size += b64.length;
        }
      }
    }
    flush();
  }

  private markHeld(peer: Peer, space: string, id: string): void {
    const p = splitPacketId(id);
    if (!p) return;
    const held = peer.peerHeld.get(space) ?? newHeld();
    held[p.author] = addValue(held[p.author] ?? [], p.seq);
    peer.peerHeld.set(space, held);
  }

  private onPackets(from: string, peer: Peer, space: string, items: string[]): void {
    if (!peer.spaces.has(space)) return;
    const accepted: string[] = [];
    let refused = false;
    for (const item of items) {
      let raw: Uint8Array;
      let id: string;
      let seq: number;
      let author: string;
      try {
        raw = b64urlDecode(item);
        const { env } = decodeEnvelope(raw, this.o.maxEnvelopeBytes);
        if (env.space !== space) continue;
        ({ id, seq, author } = env);
      } catch (e) {
        if (!(e instanceof EnvelopeError) && !(e instanceof Error)) throw e;
        continue; // corrupt item: skip it, keep the rest of the batch
      }
      let store = this.peek(space);
      if (store && containsValue(store.held[author] ?? [], seq)) {
        // duplicate: acked, not forwarded
        this.markHeld(peer, space, id);
        accepted.push(id);
        continue;
      }
      store = store ?? this.storeForWrite(space);
      if (!store || !this.reserve(space, store, raw.length)) {
        refused = true; // over budget: not stored, so not acked and not forwarded
        if (store && store.packets.size === 0) this.drop(space); // a Space created just now for a packet it cannot hold
        continue;
      }
      this.markHeld(peer, space, id);
      accepted.push(id);
      store.held[author] = addValue(store.held[author] ?? [], seq);
      store.packets.set(id, raw);
      store.bytes += raw.length;
      this.totalBytes += raw.length;
      this.touch(space, store);
      for (const [otherId, other] of this.peers) {
        if (otherId === from || !other.spaces.has(space) || other.dead) continue;
        const known = other.peerHeld.get(space)?.[author] ?? [];
        if (containsValue(known, seq)) continue;
        this.emit(otherId, { t: 'packets', space, items: [item] });
        this.markHeld(other, space, id);
      }
    }
    if (accepted.length) this.emit(from, { t: 'ack', space, ids: accepted });
    if (refused) this.emit(from, { t: 'error', code: 'quota', message: 'the relay holds no more data for this Space right now', fatal: false });
  }
}
