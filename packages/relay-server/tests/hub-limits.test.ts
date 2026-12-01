// The relay holds many Spaces, stays inside a memory budget, and cannot be made to work without bound (security review).
import { describe, expect, it, vi } from 'vitest';
import { b64urlDecode, b64urlEncode, buildEnvelope, decodeMessage, encodeEnvelope, encodeMessage, formatClock, type Msg } from '@sync/core';
import { RelayHub, type RelayHubOptions } from '../src/relayHub';

function harness(opts: RelayHubOptions = {}) {
  const inbox = new Map<string, Msg[]>();
  const hub = new RelayHub((peer, bytes) => {
    const d = decodeMessage(bytes);
    if (d.ok && 'msg' in d) (inbox.get(peer) ?? inbox.set(peer, []).get(peer)!).push(d.msg);
  }, opts);
  const connect = (id: string) => {
    hub.onConnect(id);
    return {
      send: (m: Msg) => hub.onMessage(id, encodeMessage(m)),
      sendRaw: (b: Uint8Array) => hub.onMessage(id, b),
      got: <T extends Msg['t']>(t: T) => (inbox.get(id) ?? []).filter((m) => m.t === t) as Extract<Msg, { t: T }>[],
    };
  };
  return { hub, connect };
}

const hello = (spaces: string[]): Msg => ({ t: 'hello', protocol: { min: 1, max: 1 }, device: 'D', spaces, relay: true });
const packet = (space: string, author: string, seq: number, size = 16) =>
  b64urlEncode(
    encodeEnvelope(buildEnvelope({ author, seq, space, clock: formatClock(1_700_000_000_000 + seq, 0, author), codec: 'c', body: new Uint8Array(size).fill(7), sig: null })),
  );
/** What the hub counts for one packet: the raw envelope bytes. */
const envBytes = (space: string, author: string, seq: number, size = 16) => b64urlDecode(packet(space, author, seq, size)).length;

describe('a want naming a huge range', () => {
  it('returns at once with what the hub holds, not after walking the range', () => {
    const { connect } = harness();
    const a = connect('a');
    a.send(hello(['s1']));
    a.send({ t: 'packets', space: 's1', items: [packet('s1', 'AUTH', 1), packet('s1', 'AUTH', 2), packet('s1', 'AUTH', 9)] });
    const b = connect('b');
    b.send(hello(['s1']));
    const started = Date.now();
    b.send({ t: 'want', space: 's1', ranges: { AUTH: [[1, 2 ** 40]], NOBODY: [[1, 2 ** 40]] } });
    expect(Date.now() - started).toBeLessThan(500); // 2^40 iterations would take hours
    expect(b.got('packets').flatMap((p) => p.items)).toHaveLength(3);
  });

  it('is not multiplied by repeating the range', () => {
    const { connect } = harness();
    const a = connect('a');
    a.send(hello(['s1']));
    a.send({ t: 'packets', space: 's1', items: [packet('s1', 'AUTH', 1)] });
    const b = connect('b');
    b.send(hello(['s1']));
    b.send({ t: 'want', space: 's1', ranges: { AUTH: Array.from({ length: 5000 }, () => [1, 2 ** 40] as [number, number]) } });
    expect(b.got('packets').flatMap((p) => p.items)).toHaveLength(1);
  });

  it('refuses ranges that are not ordered pairs of sane sequence numbers', () => {
    const { connect } = harness();
    const a = connect('a');
    a.send(hello(['s1']));
    a.send({ t: 'want', space: 's1', ranges: { AUTH: [[1, 2 ** 60]] } });
    a.send({ t: 'want', space: 's1', ranges: { AUTH: [[9, 1]] } });
    expect(a.got('packets')).toHaveLength(0);
  });
});

describe('authors named like built-in properties', () => {
  it('are refused without throwing, so one packet cannot take the relay down', () => {
    const { connect, hub } = harness();
    const a = connect('a');
    a.send(hello(['s1']));
    for (const author of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      expect(() => a.send({ t: 'packets', space: 's1', items: [packet('s1', author, 1)] }), author).not.toThrow();
    }
    expect(hub.stats.packets).toBe(0);
    a.send({ t: 'packets', space: 's1', items: [packet('s1', 'AUTH', 1)] }); // and it keeps working
    expect(hub.stats.packets).toBe(1);
  });

  it('are refused as keys of a summary or want', () => {
    const { connect } = harness();
    const a = connect('a');
    a.send(hello(['s1']));
    expect(() => a.sendRaw(new TextEncoder().encode('{"t":"summary","space":"s1","held":{"__proto__":[[1,1]]}}'))).not.toThrow();
    expect(() => a.send({ t: 'want', space: 's1', ranges: { constructor: [[1, 1]] } as never })).not.toThrow();
  });
});

describe('many Spaces', () => {
  it('holds and serves each of them independently', () => {
    const { connect, hub } = harness();
    const a = connect('a');
    const spaces = Array.from({ length: 60 }, (_, i) => `space${i}`);
    a.send(hello(spaces));
    for (const s of spaces) a.send({ t: 'packets', space: s, items: [packet(s, 'AUTH', 1), packet(s, 'AUTH', 2)] });
    expect(hub.stats.spaces).toBe(60);
    const b = connect('b');
    b.send(hello(['space7', 'space42']));
    b.send({ t: 'summary', space: 'space7', held: {} });
    b.send({ t: 'summary', space: 'space42', held: {} });
    expect(b.got('packets').map((p) => p.space).sort()).toEqual(['space42', 'space7']);
  });

  it('does not allocate anything for a Space that is only mentioned', () => {
    const { connect, hub } = harness();
    const a = connect('a');
    a.send(hello(Array.from({ length: 200 }, (_, i) => `ghost${i}`)));
    a.send({ t: 'want', space: 'ghost1', ranges: { AUTH: [[1, 5]] } });
    a.send({ t: 'summary', space: 'ghost2', held: {} });
    expect(hub.stats.spaces).toBe(0);
  });

  it('limits how many Spaces one peer may declare', () => {
    const { connect, hub } = harness({ maxSpacesPerPeer: 5 });
    const a = connect('a');
    a.send(hello(Array.from({ length: 20 }, (_, i) => `s${i}`)));
    expect(hub.peerSpaces('a').size).toBe(5);
    expect(a.got('error')[0]).toMatchObject({ code: 'too-many-spaces', fatal: false });
  });
});

describe('the memory budget', () => {
  it('stops one Space at its packet cap, without affecting another', () => {
    const { connect, hub } = harness({ maxPacketsPerSpace: 3 });
    const a = connect('a');
    a.send(hello(['big', 'other']));
    a.send({ t: 'packets', space: 'big', items: [1, 2, 3, 4, 5].map((n) => packet('big', 'AUTH', n)) });
    expect(a.got('ack').at(-1)!.ids).toEqual(['AUTH:1', 'AUTH:2', 'AUTH:3']); // the rest were not taken, so not acknowledged
    expect(a.got('error').at(-1)).toMatchObject({ code: 'quota', fatal: false });
    a.send({ t: 'packets', space: 'other', items: [packet('other', 'AUTH', 1)] });
    expect(hub.stats.packets).toBe(4);
    // a duplicate of something already held is still acknowledged
    a.send({ t: 'packets', space: 'big', items: [packet('big', 'AUTH', 2)] });
    expect(a.got('ack').at(-1)!.ids).toEqual(['AUTH:2']);
  });

  it('stops one Space at its byte cap', () => {
    const one = envBytes('s', 'AUTH', 1, 1000);
    const { connect, hub } = harness({ maxBytesPerSpace: one * 2.5 });
    const a = connect('a');
    a.send(hello(['s']));
    a.send({ t: 'packets', space: 's', items: [1, 2, 3, 4].map((n) => packet('s', 'AUTH', n, 1000)) });
    expect(hub.stats.packets).toBe(2);
  });

  it('drops the least recently active Spaces when the total is spent, and never the one being written', () => {
    const one = envBytes('s', 'AUTH', 1, 1000);
    const { connect, hub } = harness({ maxTotalBytes: one * 3.5 });
    const a = connect('a');
    const names = ['old', 'mid', 'new'];
    a.send(hello([...names, 'fresh']));
    for (const s of names) a.send({ t: 'packets', space: s, items: [packet(s, 'AUTH', 1, 1000)] });
    // touching "old" makes "mid" the least recently active
    a.send({ t: 'packets', space: 'old', items: [packet('old', 'AUTH', 1, 1000)] }); // duplicate: no change
    const b = connect('b');
    b.send(hello(['old']));
    b.send({ t: 'summary', space: 'old', held: {} });
    a.send({ t: 'packets', space: 'fresh', items: [packet('fresh', 'AUTH', 1, 1000)] });
    expect(hub.stats.bytes).toBeLessThanOrEqual(one * 3.5);
    const held = hub.inspect().spaces.map((s) => s.space);
    expect(held).toContain('fresh');
    expect(held).toContain('old'); // recently served
    expect(held).not.toContain('mid');
  });

  it('keeps counting correctly after Spaces are dropped', () => {
    const one = envBytes('s', 'AUTH', 1, 500);
    const { connect, hub } = harness({ maxTotalBytes: one * 2.5, maxSpaces: 2 });
    const a = connect('a');
    const spaces = Array.from({ length: 20 }, (_, i) => `sp${i}`);
    a.send(hello(spaces));
    for (const s of spaces) a.send({ t: 'packets', space: s, items: [packet(s, 'AUTH', 1, 500), packet(s, 'AUTH', 2, 500)] });
    expect(hub.stats.spaces).toBeLessThanOrEqual(2);
    const actual = hub.inspect().spaces.flatMap((s) => s.packets).reduce((n, p) => n + p.length, 0);
    expect(hub.stats.bytes).toBe(actual);
  });
});

describe('per-peer rate limit', () => {
  const ping = encodeMessage({ t: 'ping' });
  const opts = (now: () => number, extra: Partial<RelayHubOptions> = {}): RelayHubOptions => ({
    now,
    rate: { messagesPerSec: 10, burstMessages: 20, abuseDrops: 5 },
    ...extra,
  });

  it('lets a burst through and slows the peer when it is exceeded, without dropping anything', () => {
    const t = 0;
    const onThrottle = vi.fn();
    const { connect } = harness(opts(() => t, { onThrottle }));
    const a = connect('a');
    for (let i = 0; i < 20; i++) a.sendRaw(ping);
    expect(onThrottle).not.toHaveBeenCalled(); // within the burst
    for (let i = 0; i < 10; i++) a.sendRaw(ping); // 10 in debt, still below the floor
    expect(onThrottle).toHaveBeenCalled();
    expect(onThrottle.mock.calls.at(-1)![0]).toBe('a');
    expect(onThrottle.mock.calls.at(-1)![1]).toBeGreaterThan(0);
    expect(a.got('pong')).toHaveLength(30); // nothing was lost
  });

  it('recovers as time passes', () => {
    let t = 0;
    const onThrottle = vi.fn();
    const { connect } = harness(opts(() => t, { onThrottle }));
    const a = connect('a');
    for (let i = 0; i < 30; i++) a.sendRaw(ping);
    onThrottle.mockClear();
    t += 5000; // five seconds: the bucket is full again
    for (let i = 0; i < 20; i++) a.sendRaw(ping);
    expect(onThrottle).not.toHaveBeenCalled();
    expect(a.got('pong')).toHaveLength(50);
  });

  it('drops messages from a peer that ignores the wait, and reports it as abusive after enough of them', () => {
    const t = 0;
    const onAbuse = vi.fn();
    const { connect, hub } = harness(opts(() => t, { onAbuse }));
    const a = connect('a');
    const b = connect('b');
    for (let i = 0; i < 100; i++) a.sendRaw(ping);
    expect(a.got('pong').length).toBeLessThan(100);
    expect(onAbuse).toHaveBeenCalledWith('a');
    const before = a.got('pong').length;
    a.sendRaw(ping); // an abusive peer is ignored from then on
    expect(a.got('pong')).toHaveLength(before);
    b.sendRaw(ping); // and another peer is untouched
    expect(b.got('pong')).toHaveLength(1);
    expect(hub.stats.peers).toBe(2);
  });

  it('counts bytes as well as messages', () => {
    const t = 0;
    const onThrottle = vi.fn();
    const { connect } = harness({ now: () => t, onThrottle, rate: { messagesPerSec: 1000, burstMessages: 1000, bytesPerSec: 1000, burstBytes: 2000 } });
    const a = connect('a');
    a.send({ t: 'packets', space: 'x', items: ['A'.repeat(1500)] }); // within the burst
    expect(onThrottle).not.toHaveBeenCalled();
    a.send({ t: 'packets', space: 'x', items: ['A'.repeat(1500)] });
    expect(onThrottle).toHaveBeenCalled();
  });

  it('can be turned off', () => {
    const onAbuse = vi.fn();
    const { connect } = harness({ rate: false, onAbuse });
    const a = connect('a');
    for (let i = 0; i < 5000; i++) a.sendRaw(ping);
    expect(a.got('pong')).toHaveLength(5000);
    expect(onAbuse).not.toHaveBeenCalled();
  });

  it('has defaults that carry ordinary traffic: live edits, and a large catch-up', () => {
    let t = 0;
    const onThrottle = vi.fn();
    const { connect } = harness({ now: () => t, onThrottle });
    const a = connect('a');
    a.send(hello(['s1']));
    for (let i = 1; i <= 100; i++) {
      a.send({ t: 'packets', space: 's1', items: [packet('s1', 'AUTH', i)] });
      t += 100; // ten edits a second
    }
    for (let i = 0; i < 8; i++) a.send({ t: 'packets', space: 's1', items: [packet('s1', 'BULK', i + 1, 100_000)] }); // about 800 kB at once
    expect(onThrottle).not.toHaveBeenCalled();
  });
});
