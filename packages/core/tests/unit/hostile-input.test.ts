// Input a peer controls cannot make a device do unbounded work or break its maps (found in the security review).
import { describe, expect, it } from 'vitest';
import { buildEnvelope, canonicalBytes, decodeEnvelope, decodeMessage, encodeEnvelope, encodeMessage, formatClock, type Msg } from '@sync/core';
import { MemoryNetwork, createTestCore, waitFor } from '@sync/testkit';
import { intersectIntervals, normalizeIntervals, type Interval } from '../../src/sync/intervals';

const ser = (o: unknown) => canonicalBytes(o as never);

describe('interval helpers', () => {
  it('normalizes unordered, overlapping and adjacent ranges', () => {
    expect(normalizeIntervals([[10, 12], [1, 3], [2, 5], [6, 6], [20, 20]])).toEqual([[1, 6], [10, 12], [20, 20]]);
    expect(normalizeIntervals([])).toEqual([]);
  });

  it('intersects without trusting the first argument', () => {
    const held: Interval[] = [[1, 5], [10, 12]];
    expect(intersectIntervals([[1, 2 ** 40]], held)).toEqual([[1, 5], [10, 12]]);
    expect(intersectIntervals([[4, 11]], held)).toEqual([[4, 5], [10, 11]]);
    expect(intersectIntervals([[20, 30]], held)).toEqual([]);
    // the same span named many times does not multiply the result
    expect(intersectIntervals(Array.from({ length: 1000 }, () => [1, 2 ** 40] as Interval), held)).toEqual([[1, 5], [10, 12]]);
  });
});

describe('protocol messages from a peer', () => {
  const want = (ranges: unknown) => decodeMessage(ser({ t: 'want', space: 's', ranges }));

  it('accepts ordinary ranges', () => {
    expect(want({ AUTHOR: [[1, 5], [9, 9]] })).toMatchObject({ ok: true });
    expect(decodeMessage(ser({ t: 'summary', space: 's', held: { AUTHOR: [[1, 2 ** 40]] } }))).toMatchObject({ ok: true });
  });

  it('rejects inverted, negative, fractional and out-of-range spans', () => {
    for (const bad of [[[5, 1]], [[-1, 3]], [[1, 2 ** 40 + 1]], [[1, 2 ** 53]], [[1.5, 2]], [[1]], [[1, 2, 3]], 'x']) {
      expect(want({ AUTHOR: bad }), JSON.stringify(bad)).toMatchObject({ ok: false });
    }
  });

  it('rejects authors named like inherited object properties', () => {
    for (const author of ['constructor', 'toString', 'hasOwnProperty', 'valueOf']) {
      expect(want({ [author]: [[1, 1]] }), author).toMatchObject({ ok: false });
    }
    // JSON.parse makes "__proto__" an own key, so it has to be refused by name
    expect(decodeMessage(new TextEncoder().encode('{"t":"want","space":"s","ranges":{"__proto__":[[1,1]]}}'))).toMatchObject({ ok: false });
  });
});

describe('envelopes from a peer', () => {
  const make = (author: string, seq = 1) =>
    encodeEnvelope(buildEnvelope({ author, seq, space: 's', clock: formatClock(1_700_000_000_000, 0, author), codec: 'c', body: new Uint8Array([1]), sig: null }));

  it('refuses an author that collides with a built-in property name', () => {
    expect(() => decodeEnvelope(make('AUTHOR'))).not.toThrow();
    for (const author of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      expect(() => decodeEnvelope(make(author)), author).toThrow(/invalid author/);
    }
  });

  it('refuses a sequence number beyond what summaries can carry', () => {
    expect(() => decodeEnvelope(make('AUTHOR', 2 ** 40))).not.toThrow();
    expect(() => decodeEnvelope(make('AUTHOR', 2 ** 40 + 1))).toThrow(/invalid seq/);
  });
});

describe('a device answering a want', () => {
  it('reads only what it holds, however large the range the peer names', async () => {
    const net = new MemoryNetwork();
    const t = await createTestCore({ spaces: ['s1'] });
    for (let i = 0; i < 3; i++) await t.core.create('s1', 'note', { i });
    const [author] = Object.keys(await t.core.held('s1'));
    t.core.addTransport(net.transport('core'));
    const fake = net.transport('fake');
    const got: Msg[] = [];
    fake.on('message', (_p, b) => {
      const d = decodeMessage(b);
      if (d.ok && 'msg' in d) got.push(d.msg);
    });
    await fake.start();
    net.link('core', 'fake');
    await waitFor(() => got.some((m) => m.t === 'hello'), 3000, 'core hello');
    await fake.send('core', encodeMessage({ t: 'hello', protocol: { min: 1, max: 1 }, device: 'FAKEPEER', spaces: ['s1'], relay: true }));

    const started = Date.now();
    await fake.send('core', encodeMessage({ t: 'want', space: 's1', ranges: { [author!]: [[1, 2 ** 40]], NOSUCHAUTHOR: [[1, 2 ** 40]] } }));
    await waitFor(() => got.some((m) => m.t === 'packets'), 3000, 'packets');
    const items = got.filter((m): m is Extract<Msg, { t: 'packets' }> => m.t === 'packets').flatMap((m) => m.items);
    expect(items).toHaveLength(3);
    expect(Date.now() - started).toBeLessThan(2000); // 2^40 storage reads would not finish in a lifetime
  });
});
