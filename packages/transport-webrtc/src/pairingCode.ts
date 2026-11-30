/**
 * Pairing codes for manual signaling (specs/001-sync-core/contracts/webrtc-pairing.ts).
 * A code is "SP1." + base64url(deflate-raw(JSON payload) + CRC32), short enough for a QR code, and
 * safe to read aloud or paste. The CRC catches typos; it is not a security feature.
 */

import { b64urlDecode, b64urlEncode, crc32 } from '@sync/core';

export type PairingCode = string;

export interface PairingPayload {
  ver: 1;
  kind: 'offer' | 'answer';
  /** Complete (non-trickle) session description, candidates included. */
  sdp: string;
  /** Random; an answer carries its offer's nonce. */
  nonce: string;
  /** Epoch ms. */
  expiresAt: number;
}

export type PairingErrorCode = 'malformed' | 'expired' | 'reused' | 'mismatch' | 'timeout' | 'unreachable';

export class PairingError extends Error {
  constructor(
    readonly code: PairingErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'PairingError';
  }
}

const PREFIX = 'SP1.';

/** The longest code accepted, in characters. A full offer with its candidates is well under 4,000. */
export const MAX_CODE_CHARS = 16_384;
/** The most a code may inflate to. A hostile code can claim a thousand times its own size; stop reading at this. */
export const MAX_PAYLOAD_BYTES = 64 * 1024;

class TooLarge extends Error {}

async function pipe(
  bytes: Uint8Array,
  stream: { writable: WritableStream<Uint8Array>; readable: ReadableStream<Uint8Array> },
  maxOut = Infinity,
) {
  const w = stream.writable.getWriter();
  void w.write(bytes).catch(() => undefined);
  void w.close().catch(() => undefined);
  const reader = stream.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxOut) {
      await reader.cancel().catch(() => undefined);
      throw new TooLarge();
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

export async function encodePairing(p: PairingPayload): Promise<PairingCode> {
  const json = new TextEncoder().encode(JSON.stringify(p));
  const packed = await pipe(json, new CompressionStream('deflate-raw') as never);
  const out = new Uint8Array(packed.length + 4);
  out.set(packed);
  new DataView(out.buffer).setUint32(packed.length, crc32(json));
  return PREFIX + b64urlEncode(out);
}

/** Parse and check a code. Throws PairingError('malformed') or ('expired'). */
export async function decodePairing(code: PairingCode, now: number): Promise<PairingPayload> {
  const text = code.trim();
  if (!text.startsWith(PREFIX)) throw new PairingError('malformed', 'not a pairing code');
  if (text.length > MAX_CODE_CHARS) throw new PairingError('malformed', 'this is too long to be a pairing code');
  let json: Uint8Array;
  let expectCrc: number;
  try {
    const raw = b64urlDecode(text.slice(PREFIX.length));
    if (raw.length < 5) throw new Error('too short');
    expectCrc = new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getUint32(raw.length - 4);
    json = await pipe(raw.subarray(0, raw.length - 4), new DecompressionStream('deflate-raw') as never, MAX_PAYLOAD_BYTES);
  } catch (e) {
    throw new PairingError('malformed', e instanceof TooLarge ? 'this is too large to be a pairing code' : 'the pairing code is damaged or incomplete');
  }
  if (crc32(json) !== expectCrc) throw new PairingError('malformed', 'the pairing code has a typo or is incomplete');
  let p: PairingPayload;
  try {
    p = JSON.parse(new TextDecoder().decode(json));
  } catch {
    throw new PairingError('malformed', 'the pairing code is damaged');
  }
  if (
    p?.ver !== 1 ||
    (p.kind !== 'offer' && p.kind !== 'answer') ||
    typeof p.sdp !== 'string' ||
    typeof p.nonce !== 'string' ||
    !Number.isFinite(p.expiresAt)
  ) {
    throw new PairingError('malformed', 'unsupported pairing code');
  }
  if (now > p.expiresAt) throw new PairingError('expired', 'the pairing code has expired; create a new one');
  return p;
}

/** Remembers consumed codes so each works once. */
export class PairingLedger {
  private used = new Set<string>();

  has(key: string): boolean {
    return this.used.has(key);
  }

  consume(key: string): void {
    if (this.used.has(key)) throw new PairingError('reused', 'this pairing code was already used');
    this.used.add(key);
  }
}
