// Over a real WebSocket: hostile input cannot end the relay, a fast peer is slowed not cut, a flooding peer is disconnected.
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { b64urlEncode, buildEnvelope, decodeMessage, encodeEnvelope, encodeMessage, formatClock, type Msg } from '@sync/core';
import { waitFor } from '@sync/testkit';
import { BlobRelay, createMemoryBlobStorageForTests } from './serverHelpers';
import { createRelayServer, type RelayServer, type RelayServerOptions } from '../src';

let server: RelayServer | undefined;
const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const s of sockets.splice(0)) s.terminate();
  await server?.close();
  server = undefined;
});

async function start(opts: RelayServerOptions = {}) {
  server = await createRelayServer({ port: 0, ...opts });
  return server;
}

async function client(port: number) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  sockets.push(ws);
  const got: Msg[] = [];
  let closed: number | undefined;
  ws.on('message', (d: Buffer, isBinary: boolean) => {
    if (!isBinary) return;
    const m = decodeMessage(new Uint8Array(d.buffer, d.byteOffset, d.byteLength));
    if (m.ok && 'msg' in m) got.push(m.msg);
  });
  ws.on('close', (code: number) => (closed = code));
  ws.on('error', () => undefined);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  return {
    ws,
    got,
    send: (m: Msg) => ws.send(encodeMessage(m)),
    closed: () => closed,
    pongs: () => got.filter((m) => m.t === 'pong').length,
  };
}

const packet = (author: string, seq: number) =>
  b64urlEncode(encodeEnvelope(buildEnvelope({ author, seq, space: 's1', clock: formatClock(1_700_000_000_000 + seq, 0, author), codec: 'c', body: new Uint8Array([1]), sig: null })));
const hello: Msg = { t: 'hello', protocol: { min: 1, max: 1 }, device: 'D', spaces: ['s1'], relay: true };

describe('relay server under hostile input', () => {
  it('survives a packet whose author is named like a built-in property', async () => {
    const s = await start();
    const evil = await client(s.port);
    evil.send(hello);
    for (const author of ['constructor', '__proto__', 'toString']) evil.send({ t: 'packets', space: 's1', items: [packet(author, 1)] });
    evil.send({ t: 'ping' });
    await waitFor(() => evil.pongs() === 1, 3000, 'pong after the hostile packets');
    expect(evil.closed()).toBeUndefined(); // not even disconnected: the packets were simply refused
    const other = await client(s.port);
    other.send({ t: 'ping' });
    await waitFor(() => other.pongs() === 1, 3000, 'another client is served');
  });

  it('answers a want for an enormous range at once', async () => {
    const s = await start();
    const a = await client(s.port);
    a.send(hello);
    a.send({ t: 'packets', space: 's1', items: [packet('AUTH', 1)] });
    await waitFor(() => a.got.some((m) => m.t === 'ack'), 3000, 'ack');
    const b = await client(s.port);
    b.send(hello);
    b.send({ t: 'want', space: 's1', ranges: { AUTH: [[1, 2 ** 40]] } });
    await waitFor(() => b.got.some((m) => m.t === 'packets'), 3000, 'the one packet');
    b.send({ t: 'ping' }); // the relay was never busy
    await waitFor(() => b.pongs() === 1, 3000, 'pong');
  });
});

describe('relay server rate limit', () => {
  it('stops reading from a peer that exceeds its rate, then resumes, and loses none of its messages', async () => {
    const pause = vi.spyOn(WebSocket.prototype, 'pause');
    const resume = vi.spyOn(WebSocket.prototype, 'resume');
    try {
      const s = await start({ hub: { rate: { messagesPerSec: 200, burstMessages: 100, abuseDrops: 1000 } } });
      const a = await client(s.port);
      for (let i = 0; i < 150; i++) a.send({ t: 'ping' }); // 50 past its burst: slowed, below the point where messages are dropped
      await waitFor(() => a.pongs() === 150, 5000, 'all 150 pongs');
      expect(a.closed()).toBeUndefined();
      expect(pause).toHaveBeenCalled();
      await waitFor(() => resume.mock.calls.length > 0, 3000, 'the socket to be resumed');
      a.send({ t: 'ping' }); // and it is served again afterwards
      await waitFor(() => a.pongs() === 151, 3000, 'a pong after the pause');
    } finally {
      pause.mockRestore();
      resume.mockRestore();
    }
  });

  it('disconnects a peer that keeps flooding, and keeps serving everyone else', async () => {
    const s = await start({ hub: { rate: { messagesPerSec: 50, burstMessages: 50, abuseDrops: 50 } } });
    const flood = await client(s.port);
    const ping = encodeMessage({ t: 'ping' });
    for (let i = 0; i < 20_000 && flood.ws.readyState === WebSocket.OPEN; i++) {
      flood.ws.send(ping);
      if (i % 500 === 0) await new Promise((r) => setTimeout(r, 1));
    }
    await waitFor(() => flood.closed() !== undefined, 5000, 'the flooding peer to be disconnected');
    const calm = await client(s.port);
    calm.send({ t: 'ping' });
    await waitFor(() => calm.pongs() === 1, 3000, 'a calm peer is served');
  });

  it('can run without a limit', async () => {
    const s = await start({ hub: { rate: false } });
    const a = await client(s.port);
    for (let i = 0; i < 1000; i++) a.send({ t: 'ping' });
    await waitFor(() => a.pongs() === 1000, 5000, 'all pongs');
  });
});

describe('relay server connection caps', () => {
  it('refuses connections beyond the limit', async () => {
    const s = await start({ maxConnections: 2 });
    const a = await client(s.port);
    const b = await client(s.port);
    const c = await client(s.port); // accepted by the handshake, then closed by the relay
    await waitFor(() => c.closed() === 1013, 3000, 'the third connection to be closed');
    a.send({ t: 'ping' });
    b.send({ t: 'ping' });
    await waitFor(() => a.pongs() === 1 && b.pongs() === 1, 3000, 'the admitted peers are served');
    a.ws.close();
    await waitFor(() => s.hub.stats.peers === 1, 3000, 'a slot to free up');
    const d = await client(s.port);
    d.send({ t: 'ping' });
    await waitFor(() => d.pongs() === 1, 3000, 'a new peer takes the free slot');
  });

  it('can limit connections per address', async () => {
    const s = await start({ maxConnectionsPerIp: 2 });
    await client(s.port);
    await client(s.port);
    const c = await client(s.port);
    await waitFor(() => c.closed() === 1013, 3000, 'the third connection from one address to be closed');
  });
});

describe('blob relay defaults', () => {
  it('have finite caps, so a relay with blobs on cannot fill its disk', () => {
    const relay = new BlobRelay(new (class { onLane() {} onLanePeerGone() { return () => undefined; } })() as never, { storage: createMemoryBlobStorageForTests() });
    const o = (relay as unknown as { o: { totalBytes: number; perSpaceBytes: number } }).o;
    expect(Number.isFinite(o.totalBytes)).toBe(true);
    expect(Number.isFinite(o.perSpaceBytes)).toBe(true);
    expect(o.perSpaceBytes).toBeLessThanOrEqual(o.totalBytes);
    relay.close();
  });
});
