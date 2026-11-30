# @sync/relay-server

A reference relay. It speaks the sync protocol, stores and forwards **opaque** packets, and never decodes a
body, so it needs no keys. State is in memory: after a restart, clients resend what the relay lacks.

```bash
npm run relay-server        # ws://localhost:8787 (PORT=... to change)
```

Use `createRelayServer({ port })` from code. A convenience for testing and small deployments, not a required backend.

## Limits

The relay is meant to be reachable from the internet, so it bounds what any one peer, and all of them together, can make it
do. It still holds as many Spaces as fit its budget. The defaults need no configuration:

| Variable | Default | Meaning |
|---|---|---|
| `MAX_BYTES_PER_SPACE` | 256 MiB | Packets held for one Space. Past it that Space's new packets are refused (the sender gets a non-fatal `quota` error and no acknowledgement). Other Spaces are unaffected. |
| `MAX_TOTAL_BYTES` | 2 GiB | Packets held in all. Past it the **least recently active Spaces are dropped** to make room. This is safe: the relay is a cache, and devices resend what it lacks the next time they compare summaries. |
| `MAX_SPACES` | 10,000 | Spaces held at once; the least recently active is dropped beyond it. |
| `RATE_MESSAGES_PER_SEC` | 50 (burst 200) | Per connection. A peer over its rate is not read from for a moment (so a fast honest upload is slowed, nothing is lost). One that ignores that and keeps flooding has messages dropped and is disconnected. `0` turns rate limiting off. |
| `RATE_BYTES_PER_SEC` | 8 MiB (burst 32 MiB) | Per connection, same behaviour. |
| `MAX_CONNECTIONS` | 5000 | Simultaneous connections; further ones are closed with code 1013. |
| `MAX_CONNECTIONS_PER_IP` | no limit | Set it when clients connect directly. Behind a reverse proxy every client shares the proxy's address, so leave it unset and limit connections in the proxy. |

A device may declare at most 256 Spaces through one connection. From code, the same settings are `createRelayServer({ hub: { maxBytesPerSpace, maxTotalBytes, maxSpaces, rate }, maxConnections })`.

The relay does not authenticate who may use a Space: it cannot check signatures without reading packets. Anyone who knows a Space's
ID can store packets under it, up to that Space's cap. Receiving devices verify every packet, so this costs relay capacity, not
integrity. To restrict who may connect, put the relay behind your own authentication.

## Attachments (blobs)

With `BLOB_DIR` set (or `createRelayServer({ blobs: { dir } })`) the relay also stores **ciphertext blobs** on disk for
devices that attach photos and files (spec 004). It still holds no keys: it checks that a manifest hashes to the offered
ID and that every chunk matches its digest, and nothing more.

```bash
BLOB_DIR=./blobs BLOB_TTL_DAYS=90 BLOB_TOTAL_BYTES=50000000000 npm run relay-server
```

| Variable | Default | Meaning |
|---|---|---|
| `BLOB_DIR` | none (off) | Where blobs live. |
| `BLOB_MAX_BYTES` | 1 GiB | Largest blob accepted. |
| `BLOB_TOTAL_BYTES` | 20 GiB | Cap on all blobs; the least recently used go first. |
| `BLOB_PER_SPACE_BYTES` | 2 GiB | Cap on the blobs of one Space. |
| `BLOB_TTL_DAYS` | 90 | A blob nobody used for this long is deleted. |

The relay is a **cache**: devices that still hold a blob offer it again when they find the relay lacks it. From code,
`new BlobRelay(hub, { storage: await createFileBlobStorage(dir), authorize })` adds it to any `RelayHub`.

