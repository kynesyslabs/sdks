# RFC-006: L2PS messaging session and frame integrity

Status is Proposed. This document specifies the messaging session frame. It does not change the SDK. `docs/` is gitignored because typedoc writes there (`.gitignore:13`). This RFC is tracked in git despite that rule.

The codec in `src/tests/rfcs/rfc006-l2ps-session-integrity.spec.ts` is the reference spike. Production types stay on `main` until a later change wires this protocol in.

## Why

A messaging frame is authentic only for the session, the sender, the recipient, and the sequence it was sealed for. Today the AES-GCM tag covers the ciphertext and, on the subnet transaction path, the nonce. It does not cover who the frame is for.

Any holder of the subnet key can move a sealed frame onto another socket. Decryption succeeds. The session layer then either delivers the plaintext or drops it quietly. Waiters make the same class of mistake. A request promise can outlive the socket that created it, and a late response can still resolve it.

## Impact

Callers of `L2PSMessagingPeer` and `MessagingPeer` keep their current methods. The new rules apply inside receive, send, and close.

An inbound frame that names the wrong session, the wrong sender, or the wrong recipient is rejected. A frame whose header was edited to match the open session, while the ciphertext was sealed for another binding, fails authentication. A replayed sequence is not delivered. A sequence outside the window is not delivered. Plaintext reaches a handler only after those checks pass.

A waiter queue at its cap refuses the new wait. Timeout and close both remove the waiter and clear its timer. Close also refuses later receives on that socket.

`ChannelSession` stays strictly monotonic. Byte-identical resend of a channel envelope stays a drop, so `resendPending` does not tear the channel down. That exception is limited to the channel adapter and is spelled out under Migration.

Subnet transaction encryption is unchanged. Anchored transcripts stay on `encryptBytes`.

## What the code does today

### The tag does not bind the session

`L2PSChannelTransport` seals a channel envelope with AES-GCM and passes only the nonce. There is no additional authenticated data at `src/l2ps/channel/transport.ts:335-338`, and decrypt is the same shape at `src/l2ps/channel/transport.ts:354-358`. The subnet key is shared by every channel on that subnet (`src/l2ps/channel/transport.ts:89-90`).

After a successful decrypt, a frame for another channel hits `src/l2ps/channel/transport.ts:276` and returns. The tag has already accepted the ciphertext. A duplicate sequence returns at `src/l2ps/channel/transport.ts:278`. Neither path is an authentication failure.

`L2PS.encryptTx` does bind additional data, and that data is the nonce alone (`src/l2ps/l2ps.ts:266-274`, checked at `src/l2ps/l2ps.ts:397-407`). `encryptBytes` does the same (`src/l2ps/l2ps.ts:571-574`, `src/l2ps/l2ps.ts:623-624`). The uid check at `src/l2ps/l2ps.ts:597-599` compares a cleartext field. The tag does not cover the uid.

`UnifiedCrypto.encrypt` takes an algorithm, the plaintext, and the peer public key (`src/encryption/unifiedCrypto.ts:347-351`). There is no additional-data argument. `MessagingPeer.sendMessage` calls it that way (`src/instant_messaging/index.ts:470-474`). On receipt, `decrypt` runs and every message handler is invoked with the plaintext and `fromId` (`src/instant_messaging/index.ts:749-761`). There is no session id and no sequence check on that path.

A channel envelope carries `channelId`, sequence, and sender (`src/l2ps/channel/types.ts:31-39`). The signature covers the canonical bytes of that envelope (`src/l2ps/channel/canonical.ts:29-37`). That signature sits inside the plaintext. It is checked after the subnet decrypt, and only when the bytes are a channel message. A pairwise chat frame has no equivalent signature.

Membership binding checks `channelId` on stored JSON (`src/l2ps/binding/binding.ts:221-224`). Anchored-transcript decrypt checks `channelId` after AES-GCM (`src/l2ps/anchor/anchor.ts:233-241`). Both checks are real. Neither one is additional data on a live messaging frame.

The cleartext frame types match the gap. `ProtocolFrame` is type, payload, timestamp, and an optional `requestId` (`src/instant_messaging/l2ps_types.ts:65-72`). `SerializedEncryptedMessage` is ciphertext, nonce, and an optional ephemeral key (`src/instant_messaging/l2ps_types.ts:205-212`).

### Sequence handling is not a replay window

`ChannelSession` keeps one counter for both directions (`src/l2ps/channel/session.ts:53-56`). Receive requires a sequence strictly greater than every value already seen (`src/l2ps/channel/session.ts:173-181`). A gap is not held. The counter jumps, and the skipped messages cannot be accepted later.

The transport comments explain why that rule is unsafe on this network. Offline delivery is out of order, and a gap would skip messages permanently (`src/l2ps/channel/transport.ts:13-21`). The adapter buffers up to 256 ahead (`src/l2ps/channel/transport.ts:41`, `src/l2ps/channel/transport.ts:286-293`) and only then calls the session. Two parties sealing the same sequence are out of scope for that adapter (`src/l2ps/channel/transport.ts:23-28`).

Messaging needs its own per-direction window. Reusing the channel rule would either skip gaps or reject a reordered offline message.

### Waiters outlive the socket

`L2PSMessagingPeer` stores waiters in an unbounded map (`src/instant_messaging/L2PSMessagingPeer.ts:91-96`). `waitForResponse` always inserts (`src/instant_messaging/L2PSMessagingPeer.ts:530-547`). The outbound queue is also unbounded (`src/instant_messaging/L2PSMessagingPeer.ts:102`, `src/instant_messaging/L2PSMessagingPeer.ts:552-562`).

`disconnect` rejects those waiters (`src/instant_messaging/L2PSMessagingPeer.ts:179-184`). `onclose` does not (`src/instant_messaging/L2PSMessagingPeer.ts:399-407`). A dropped socket leaves each waiter until its own timer. `handleFrame` will still resolve a waiter when a frame carries that `requestId` (`src/instant_messaging/L2PSMessagingPeer.ts:476-485`). The id is a timestamp plus random bytes (`src/instant_messaging/L2PSMessagingPeer.ts:586-593`). It is not bound to the socket generation.

`disconnect` also leaves `messageQueue` in place. The next open flushes it (`src/instant_messaging/L2PSMessagingPeer.ts:375`, `src/instant_messaging/L2PSMessagingPeer.ts:395`). `connectWebSocket` closes the previous socket while its close handler is still attached (`src/instant_messaging/L2PSMessagingPeer.ts:358-361`), so an intentional close can schedule a reconnect.

`MessagingPeer` has the same split. `awaitResponse` rejects on timeout and does not remove its handler (`src/instant_messaging/index.ts:350-363`). `addTemporaryMessageHandler` removes that handler on the next message of any type (`src/instant_messaging/index.ts:855-873`). A timed-out wait can consume a later frame. `disconnect` does not reject waiters or clear the outbound queue (`src/instant_messaging/index.ts:621-633`). `onclose` reconnects and does not reject them either (`src/instant_messaging/index.ts:290-299`). `onmessage` parses JSON with no catch (`src/instant_messaging/index.ts:316-318`). `L2PSMessagingPeer` catches parse errors and ignores them (`src/instant_messaging/L2PSMessagingPeer.ts:415-423`).

Registration does not mint a session id. The proof string is `register`, the public key, and a timestamp (`src/instant_messaging/L2PSMessagingPeer.ts:447-448`).

## Protocol

### Session

A messaging session is one registered socket between two identities. The server mints a session id of 16 random bytes, hex encoded, and returns it on `registered`. The client stores that id as the open session.

Each direction has its own sequence counter. It starts at 1. The sender increments by 1 for each sealed frame. The receiver does not require the next integer. It uses the replay window below. Alice to Bob and Bob to Alice do not share a counter.

The local id and the peer id are the ed25519 public keys already used as `publicKey` on `L2PSMessagingPeer` (`src/instant_messaging/L2PSMessagingPeer.ts:36-37`). A channel envelope carried inside the plaintext keeps its own signature. This frame does not replace `ChannelSession`.

The socket epoch is a local integer. It starts at 1. Teardown increments it. The epoch is not a wire field. The session id is the wire binding. A new registration gets a new session id.

### Frame and additional authenticated data

Version 2 frames use AES-256-GCM from Web Crypto. The nonce is 12 random bytes, fresh for every seal under that key. The ciphertext value is the Web Crypto result, which already appends the 16-byte tag, matching `L2PSChannelTransport`. `L2PS.encryptTx` stores that tag in its own field.

Additional authenticated data is the concatenation, in order, of four length-prefixed UTF-8 strings and one integer.

1. The domain string `l2ps-session-frame:v2`.
2. The session id.
3. The sender id.
4. The recipient id.
5. The sequence as an 8-byte big-endian integer.

Each string is a 4-byte big-endian byte length followed by those bytes. Lengths are byte lengths. Empty fields are rejected. A field longer than 2048 bytes is rejected. The length prefix stops `sessionId="ab"` plus `sender="c"` from sharing additional data with `sessionId="a"` plus `sender="bc"`.

The sequence on the wire is a safe integer in the range 1 through 2^53-1. The receiver rejects any other number before decryption.

The receiver opens a frame in this order.

1. Reject the frame when `v` is not 2 or a required field is missing or the wrong type.
2. Reject the frame when `sessionId` is not the open session id.
3. Reject the frame when `recipient` is not the local id.
4. Reject the frame when `sender` is not the peer id.
5. Decrypt with additional data built from the open session id, the peer id, the local id, and the frame sequence.
6. When authentication throws, reject the frame. Do not deliver plaintext and do not move the replay window.
7. Pass the sequence to the replay window. When the window throws, do not deliver plaintext.
8. Deliver the plaintext only after step 7 returns.

Step 5 builds additional data from the open session id, the peer id, the local id, and the frame sequence. Steps 2 to 4 have already required the header to name those identities. A ciphertext sealed for another session, sender, recipient, or sequence fails the tag when the header has been edited to look local. A header that still names the other session fails at steps 2 to 4.

`requestId` and `messageHash` are acted on by the client, so they live in the plaintext of an application frame or in this additional data. A cleartext `requestId` may select a waiter only after the session id on that response matches the open session and the epoch the waiter was created in.

### Replay window

The receiver keeps, per direction, the highest accepted sequence and the set of accepted sequences still inside the window.

The receiver keeps the 64 sequence numbers ending at the highest. A sequence at or below `highest - 64` is behind the window. The forward cap is 256. Both constants match the numbers a caller can read off `ReplayWindow` in the spike. The forward cap matches the reorder bound already used at `src/l2ps/channel/transport.ts:41`.

Accept a sequence only when all of the following are true.

1. The sequence is a safe integer greater than or equal to 1.
2. The sequence is at most 256 ahead of the highest accepted sequence. The first frame may use a sequence from 1 through 256.
3. When the highest accepted sequence is greater than 0, the sequence is greater than `highest - 64`.
4. The sequence is not already in the accepted set.

Then record it, advance the highest when the new value is greater, and delete accepted sequences that are now at or below `highest - 64`. The set then holds at most 64 integers.

A sequence that fails step 2 or step 3 is a window failure. A sequence that fails step 4 is a replay. Neither one is delivered.

Example. Highest is 100 and the sequence was never accepted. Sequence 36 is `100 - 64` and is rejected. Sequence 37 is still inside the window. Sequence 356 is `100 + 256` and is accepted. Sequence 357 is rejected.

### Waiter queue

The cap is 32 pending waiters per socket. The outbound frame queue cap is 64. The spike enforces the waiter cap. The production change applies the cap of 64 to `messageQueue`.

`wait` refuses a new waiter in three cases. The queue is closed. The id is already pending. The map size is already 32. The refusal happens before a slot is inserted, so the existing waiters stay.

Each waiter stores the resolve function, the reject function, and the timer handle. The timer callback deletes the slot and rejects with timeout, and it does nothing when the slot is already gone. `settle` clears the timer, deletes the slot, and resolves. `settle` returns false when the id is absent, including after timeout. `close` is idempotent. The first close marks the queue closed, clears every timer, rejects every waiter with session closed, and empties the map. A later `wait` throws.

### Socket teardown

Close, the unexpected `onclose` path, and a failed reconnect all run this sequence. `disconnect` on `L2PSMessagingPeer` already does the waiter half (`src/instant_messaging/L2PSMessagingPeer.ts:173-184`). The other paths do not.

1. Mark the socket closed. Refuse new sends and new waiters.
2. Set the reconnect flag to false and cancel the reconnect timer before closing the socket.
3. Reject every waiter with session closed, clear its timer, and delete it.
4. Discard the outbound queue. Do not flush it from this socket.
5. Remove the close handler, close the socket, and set the reference to null. Removing the handler first stops `connectWebSocket` from observing its own close (`src/instant_messaging/L2PSMessagingPeer.ts:358-361`, `src/instant_messaging/index.ts:271-273`).
6. Increment the epoch. A response from the previous epoch cannot settle a waiter created for the new epoch.

A second close is a no-op. It does not increment the epoch again and it does not reject twice.

A malformed frame, including a JSON parse failure, is an error for that frame. Handlers do not run. The socket stays up. Authentication failure and window failure are the same. They reject one frame. They do not by themselves reconnect.

## Migration

1. Keep this RFC and the spike as the only landing. Do not call the spike from `L2PSChannelTransport` or either peer class.
2. Add one teardown function and use it from `disconnect` and from `onclose` on both peers. Cap `pendingResponses` at 32 and `messageQueue` at 64. On `MessagingPeer` timeout, remove the temporary handler in the timeout callback. Do not wait for the next frame. Remove the previous socket's close handler before calling `close`.
3. Add a register flag `sessionFrame: 2`. The server returns the session id on `registered`. Clients seal version 2 only when the peer advertised it. Version 1 means today's frames, which have no `v` field (`src/instant_messaging/l2ps_types.ts:65-72`). Version 2 frames set `v` to 2. Version 1 frames stay acceptable until both sides advertise version 2. The register proof gains the session id in that same release, as `register`, the public key, the session id, and the timestamp. The node that the comment at `src/instant_messaging/l2ps_types.ts:6-8` points at must accept that proof in the same release. This repository does not contain that server.
4. Move `L2PSChannelTransport.encrypt` and `decrypt` onto version 2 additional data. Leave `ChannelSession` on its strict counter (`src/l2ps/channel/session.ts:173-176`). In the channel adapter only, an exact replay stays the silent drop at `src/l2ps/channel/transport.ts:278`, so `resendPending` (`src/l2ps/channel/transport.ts:197-208`) still delivers a byte-identical envelope. A window failure or an authentication failure becomes an error on that adapter. Pairwise messaging treats replay as an error, which is what the spike does.
5. Stop sealing and stop accepting version 1 only after the node rejects version 1. Doing the SDK half first drops messages between mixed versions.

## Alternatives

Put the session id, the sender, the recipient, and the sequence in the plaintext JSON only. `L2PSChannelTransport` would still decrypt any frame under the subnet key (`src/l2ps/channel/transport.ts:335-338`). The channel id check would still be a quiet return (`src/l2ps/channel/transport.ts:276`). The spike rejects that case at the session compare and, when the header is edited to match, at the tag.

Use `ChannelSession`'s strict increment for chat. Offline delivery is reordered (`src/l2ps/channel/transport.ts:13-21`). A strict receiver either skips the gap or refuses a message that is still inside a small window. The window keeps those messages acceptable until they age out.

Drop the oldest waiter when the map is full, without rejecting it. The dropped promise never settles, or it settles later and completes the wrong request. The new wait is the call that fails. The waiters already queued stay until they settle, time out, or the socket closes.

## Non-goals

This RFC does not change `encryptTx`, `encryptBytes`, membership binding, or anchored transcripts. It does not loosen `ChannelSession`. It does not publish a package and it does not change the node process. The spike does not open a socket and does not read the network.
