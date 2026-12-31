# xagt-file-2

This optional subprotocol moves local-task material bytes, chunked task files
and original transcript images. Ordinary requests still create, inspect and
seal material uploads. A successful stream alone does not publish a material.
Only select this lane on routes that advertise the file protocol. A failed
upgrade or transfer is an error. Never replay a write over another transport.

## Opening a lane

* Direct clients use the paired TLS identity and upgrade only
  `/personal/v1/file-stream` on the phone listener.
* A supporting connector advertises `metadata.fileProtocol` at authentication.
  A relay that can pair the assignment returns `fileProtocol` in the normal
  session's AUTH_OK. Open another session with only the file subprotocol,
  a fresh client ticket and `metadata.serviceId`. Check the selected protocol,
  assignment and AUTH_OK. Only the registered connector receives FILE_BIND
  and redeems its short-lived ticket on a separate connector socket.
  No ticket, bearer, filename or reference belongs in the URL.
* A lane is scoped to a route and credential. Close on identity change.
  Do not send OPEN before completing peer verification.

## Interoperability

One binary message carries the client's raw ephemeral X25519 public key.
The gateway replies with its raw ephemeral public key, a two-byte big-endian
leaf certificate length, the DER leaf and a SHA-256 signature over the ASCII
protocol name followed by both raw keys in client-first order. Verify the
paired certificate fingerprint and the ECDSA (DER) or RSA PKCS#1 v1.5
signature. HKDF-SHA256 derives 64 bytes from the shared secret with the
signed transcript as salt and the protocol name as info. Use the first and
second 32 bytes for client and gateway sends respectively. Never reuse a
key pair or a stream number on the same connection.

Each subsequent binary message has a 16-byte big-endian header, AES-256-GCM
ciphertext and a 16-byte tag. Authenticate the header as AAD and use the
last 12 header bytes as the nonce. Header fields in order are kind (u8),
priority (u8, 0 to 2, highest 2), saved bytes (u16), stream ID (u32),
per-direction sequence (u32, starts at 0) and byte position (u32).
Stream IDs increase from 1. Reject gaps in sequence, bad authentication,
invalid offsets and oversize frames.

| Kind | Body and position |
| --- | --- |
| 1 READ / 2 WRITE | JSON with path and bearer. Start at a verified checkpoint. The path excludes the chunk index or offset. |
| 3 READY | JSON with size, sha256 and image mediaType when applicable. Confirm starting position. |
| 4 DATA | 1 to 65536 original bytes at the expected position. |
| 5 WINDOW | New absolute send limit. Upload feedback includes nextOffset after successful local writes. |
| 6 FINISH / 7 RECEIVED | Total size in header, sha256 in JSON. Revalidate the version and seal material uploads through the original API. |
| 8 CANCEL / 9 ERROR | Retire just this stream. Error JSON contains code and status. |

Only upload DATA can set saved bytes to a nonzero value. Zero means plain
bytes. Otherwise the payload is one independent raw DEFLATE stream. Add the
saved count to the payload length to obtain the exact original length.
Reject empty payloads, lengths over 65536 and decompression that fails or
does not produce exactly that length. Bound output while decoding. Senders
may mix plain and compressed frames without negotiating a compression mode.
Offsets, credit and digests use original bytes. Relay traffic accounting
uses transmitted bytes.

Control payloads are limited to 8192 bytes. Credit starts at 1 MiB beyond
the verified offset. Replenish after consumption. At most four streams can
run, with up to three below the highest priority. Close an unused lane
after 30 seconds. After interruption retrieve the upload state or verify
the private download checkpoint before attempting a new stream. Discard
partial image data. Never interpret a relay send acknowledgement as a
completed download or a sealed upload.
