/**
 * A token bucket that may go into debt. `take` never refuses: it reports how long the caller should wait before sending
 * more. That lets a relay slow an honest bulk upload down (pause reading the socket, lose nothing) while still being able
 * to tell a peer that ignores the pause from one that is merely fast: the debt has a floor.
 */
export class TokenBucket {
  private tokens: number;
  private last: number;

  constructor(
    /** Tokens added per second. */
    private readonly rate: number,
    /** Most tokens the bucket holds, and how far it may go into debt before `exhausted` turns true. */
    private readonly burst: number,
    now: number,
  ) {
    this.tokens = burst;
    this.last = now;
  }

  private refill(now: number): void {
    const dt = Math.max(0, now - this.last) / 1000;
    this.last = now;
    this.tokens = Math.min(this.burst, this.tokens + dt * this.rate);
  }

  /** Spend `cost` tokens. Returns the milliseconds to wait until the bucket is no longer in debt (0 when it is not). */
  take(cost: number, now: number): number {
    this.refill(now);
    this.tokens -= cost;
    return this.tokens >= 0 ? 0 : Math.ceil((-this.tokens / this.rate) * 1000);
  }

  /** In debt by more than a whole burst: the sender is not honouring the waits. Call after `take`. */
  get exhausted(): boolean {
    return this.tokens < -this.burst;
  }

  /** Give back tokens, for a message that was refused and so should not count. */
  refund(cost: number): void {
    this.tokens = Math.min(this.burst, this.tokens + cost);
  }
}

export interface RateLimitOptions {
  /** Messages a peer may send per second, sustained. Default 50. */
  messagesPerSec?: number;
  /** Messages a peer may send in a burst. Default 200. */
  burstMessages?: number;
  /** Bytes a peer may send per second, sustained. Default 8 MiB. */
  bytesPerSec?: number;
  /** Bytes a peer may send in a burst. Default 32 MiB. */
  burstBytes?: number;
  /** Dropped messages (sent while far over the limit) before the peer is reported as abusive. Default 200. */
  abuseDrops?: number;
}

export const DEFAULT_RATE: Required<RateLimitOptions> = {
  messagesPerSec: 50,
  burstMessages: 200,
  bytesPerSec: 8 * 1024 * 1024,
  burstBytes: 32 * 1024 * 1024,
  abuseDrops: 200,
};

export type RateVerdict =
  | { ok: true; waitMs: number }
  /** Over the limit by more than a burst: drop the message. `abusive` once the peer keeps doing it. */
  | { ok: false; abusive: boolean };

/** The two buckets (messages and bytes) of one peer. */
export class PeerRate {
  private readonly msgs: TokenBucket;
  private readonly bytes: TokenBucket;
  private drops = 0;

  constructor(
    private readonly o: Required<RateLimitOptions>,
    now: number,
  ) {
    this.msgs = new TokenBucket(o.messagesPerSec, o.burstMessages, now);
    this.bytes = new TokenBucket(o.bytesPerSec, o.burstBytes, now);
  }

  admit(size: number, now: number): RateVerdict {
    const wait = Math.max(this.msgs.take(1, now), this.bytes.take(size, now));
    if (this.msgs.exhausted || this.bytes.exhausted) {
      // a dropped message was never processed, so it does not keep the debt growing without bound
      this.msgs.refund(1);
      this.bytes.refund(size);
      return { ok: false, abusive: ++this.drops >= this.o.abuseDrops };
    }
    if (wait === 0 && this.drops > 0) this.drops--;
    return { ok: true, waitMs: wait };
  }
}
