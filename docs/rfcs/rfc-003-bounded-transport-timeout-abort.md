# RFC-003: Bounded Transport, Timeout, and AbortSignal

- Status: Proposed
- Scope: architecture and an offline spike. This RFC does not change production call sites.
- Spike: `src/tests/rfcs/rfc003-bounded-transport-abort.spec.ts`

## Why

A delay passed to `setTimeout` above `2_147_483_647` ms does not wait. Node stores the delay in a signed 32-bit integer, emits `TimeoutOverflowWarning`, and sets the duration to 1 ms. On this tree that is already guarded inside the RPC POST helper, and unguarded on the other HTTP, WebSocket, and contract-event paths. Those paths also retry and poll on timers that a caller cannot cancel, and several of them buffer a whole response with no byte cap.

A single bounded transport layer is the fix: clamp every timer, share one abortable deadline across retries, stop reading a body once it crosses its cap, bound caches, and remove every listener when the operation ends.

## Goals

- Every delay that reaches `setTimeout` is an integer in `[1, MAX_TIMEOUT_MS]`, where `MAX_TIMEOUT_MS = 2_147_483_647`.
- A caller `AbortSignal` and a deadline budget compose. Either one cancels the in-flight attempt and the backoff sleep, and the retry loop does not start another attempt.
- Response bodies are rejected from a declared `Content-Length` or from the running byte count, before the rest of the stream is pulled into a buffer.
- In-memory caches have an entry cap and a byte cap, with least-recently-used eviction.
- Every timer, abort listener, and temporary message or contract listener is removed on success, failure, abort, timeout, and disconnect.

## Non-goals

- Changing which HTTP statuses are retried, or the broadcast rule that an unknown outcome is not retried.
- Raising the RPC product ceiling. The platform clamp is not permission to wait 24.8 days on a node call. `_RPC_TIMEOUT_MS` stays 120 seconds when the caller omits a timeout.
- Publishing a new package export. The spike lives in the test file until a later change lifts it into `src/websdk/`.

## Current behavior

Citations are `file:line` on `main`. There is no `src/im/` tree. Instant messaging lives in `src/instant_messaging/`.

### What is already bounded

`Demos._doPost` is the RPC POST path (`src/websdk/demosclass.ts:1332`). It refuses a timeout that is not a positive finite number at or below `2 ** 31 - 1` by substituting `_RPC_TIMEOUT_MS` (`src/websdk/demosclass.ts:249`, `src/websdk/demosclass.ts:1379-1386`). The comment there names the failure mode: Node would otherwise clamp that delay to 1 ms. Each attempt gets its own `AbortController` and a timer that is cleared when the axios promise settles (`src/websdk/demosclass.ts:1408-1420`, `src/websdk/demosclass.ts:1455`). The body cap is `maxContentLength` plus `onDownloadProgress`, defaulting to 512 MiB (`src/websdk/demosclass.ts:260`, `src/websdk/demosclass.ts:1439-1453`). A missed deadline fails with `ECONNABORTED` and is not retried. `src/tests/rpcTransportLimits.spec.ts` already covers that helper against a local fake node. This RFC does not re-specify that behavior.

`_boundedGet` uses the same 120 second constant and the same size pattern, with a 1 MiB default (`src/websdk/demosclass.ts:1850-1883`).

`L2PSMessagingPeer.disconnect` clears the reconnect timer and rejects pending waits (`src/instant_messaging/L2PSMessagingPeer.ts:173-184`). `EVM.listenForEvent` removes its contract listener on the event and on timeout (`src/multichain/core/evm.ts:511-531`).

### Timers that can collapse to 1 ms

The RPC fallback is local to `_doPost`. These call sites pass the number through:

- `EVM.listenForEvent` (`src/multichain/core/evm.ts:524-532`). A caller that asks for a long watch gets a 1 ms timeout and a removed listener.
- `MessagingPeer.connect` (`src/instant_messaging/index.ts:249-254`) and `awaitResponse` (`src/instant_messaging/index.ts:357-363`).
- `L2PSMessagingPeer.waitForResponse` (`src/instant_messaging/L2PSMessagingPeer.ts:536-539`).
- Poll sleeps in `waitForNonce` (`src/websdk/demosclass.ts:2386`), `broadcastAndWait` (`src/websdk/DemosTransactions.ts:586`), and the backoff helper `sleep` (`src/websdk/demosclass.ts:99-101`, used at `src/websdk/demosclass.ts:1520`). The poll loops compare `Date.now()` to a budget, which is safe for large numbers, but any of those delays that is itself above the 32-bit max still collapses.

### Retries and polls the caller cannot cancel

`_doPost` does not take a caller `AbortSignal`. After a retryable failure it awaits `sleep`, which is a bare timer (`src/websdk/demosclass.ts:1485-1520`). `rpcCall` sleeps and recurses on a non-200 result (`src/websdk/demosclass.ts:1618-1626`). `broadcastAndWait` (`src/websdk/DemosTransactions.ts:582-586`), `waitForNonce` (`src/websdk/demosclass.ts:2363-2386`), and `D402Client.waitForSettlement` (`src/d402/client/D402Client.ts:140-144`) all poll until a wall-clock deadline with an uncancellable sleep. Aborting the owner of the call does not stop the next attempt.

`MessagingPeer.sendToServerAndWait` retries with a fresh timeout and no shared budget (`src/instant_messaging/index.ts:699-708`).

### Bodies with no cap

`Demos.connect` (`src/websdk/demosclass.ts:352`) and storage `read` (`src/websdk/demosclass.ts:851-854`) call `axios.get` with no timeout and no `maxContentLength`.

`D402Server.fetchStoredTx` posts with `fetch` and then `response.json()` (`src/d402/server/D402Server.ts:142-164`). `D402Client.handlePaymentRequired` retries the paid URL the same way (`src/d402/client/D402Client.ts:219-222`).

Core BTC reads esplora with `axios.get` and no timeout or size cap (`src/multichain/core/btc.ts:91`, `src/multichain/core/btc.ts:202`, `src/multichain/core/btc.ts:248`, `src/multichain/core/btc.ts:446`). The local SDK posts the signed transaction the same way (`src/multichain/localsdk/btc.ts:29`). Archive BTC `getBalance` reads `response.text()` with no cap (`src/multichain/archive/btc.ts:26-29`).

Axios `maxContentLength` is not a full answer even where it is set. The browser XHR adapter ignores it; `_doPost` covers that with `onDownloadProgress`, and the bytes already accepted are still assembled by the adapter. `fetch` callers have no equivalent check before `json()` or `text()`.

### Listeners left behind

`MessagingPeer.connect` polls with `setInterval` and rejects from a `setTimeout` that is not stored (`src/instant_messaging/index.ts:223-254`). `disconnect` clears the reconnect timer only (`src/instant_messaging/index.ts:621-633`), so a connect still in flight keeps its interval until the 10 second timeout.

`awaitResponse` rejects on timeout without removing its handler (`src/instant_messaging/index.ts:355-387`). The temporary handler removes itself only after a later message (`src/instant_messaging/index.ts:855-874`). If the socket goes quiet, the handler stays in the set. `disconnect` does not drain `messageHandlers`.

Inbound frames are `JSON.parse`'d with no byte cap (`src/instant_messaging/index.ts:316-318`, `src/instant_messaging/L2PSMessagingPeer.ts:415-420`). `L2PSMessagingPeer.connect` keeps its interval in a local variable (`src/instant_messaging/L2PSMessagingPeer.ts:136-168`); `disconnect` cannot clear it.

`EVM.listenForEvent` has no `AbortSignal`. Dropping the promise leaves the contract listener in place until the event or the timer (`src/multichain/core/evm.ts:508-535`).

### Unbounded cache

`D402Server.paymentCache` is a `Map` with no entry cap (`src/d402/server/D402Server.ts:76-81`). `verify` inserts on every successful lookup (`src/d402/server/D402Server.ts:111-116`). Expired entries are removed only by `cleanCache` (`src/d402/server/D402Server.ts:262-268`), and nothing calls `cleanCache`. A cache hit checks `expiresAt` and otherwise leaves the row in the map.

## Design

The layer is one module, later `src/websdk/boundedTransport.ts`. Call sites keep their product ceilings and pass the value that remains through this module. The spike in the test file is the behavior contract.

### Timer clamp

`clampTimeoutMs` is the last function before `setTimeout`.

- Non-finite input throws `TypeError`. `NaN` and `Infinity` must not become a 1 ms timer.
- A non-positive input throws `RangeError`. A deadline of `0` means "already expired" and is handled by the budget check below, not by arming a timer.
- Any other value is truncated toward zero, then clamped to `[1, MAX_TIMEOUT_MS]`. `1.9` becomes `1`, matching Node's truncation. `2_147_483_648` and anything larger become `2_147_483_647`, not `1`.

Product ceilings stay in front of the clamp. `_doPost` keeps "omitted or unusable override means 120 seconds". A caller who passes `3_000_000` to an event watch is asking for a long wait: the clamp makes that wait legal instead of 1 ms. A caller who passes that same number to RPC still hits the 120 second product ceiling.

### Composable deadline budgets

An operation has three signals:

1. The caller `AbortSignal`, when the caller passed one.
2. A deadline signal armed for the operation budget (`deadlineMs`, or `timeoutMs` when no separate budget is given). The armed delay is the clamped budget.
3. A per-attempt child signal. It aborts when the parent aborts or when the per-attempt ceiling elapses. The per-attempt ceiling is `min(timeoutMs, remaining budget)`.

The retry loop treats the reasons differently:

- Caller abort is terminal. The in-flight attempt is aborted, the backoff sleep rejects, and no further attempt starts.
- Deadline expiry is terminal in the same way. Backoff is capped at the remaining budget, and the loop checks the budget before every attempt and after every sleep.
- A retryable transport error sleeps on the linked signal, so either abort cancels the sleep.
- An oversized body is terminal. It is not a reason to try again.

`ECONNABORTED` on an RPC attempt stays non-retryable. The node may already have the request. That rule is unchanged.

### Bounded bodies

`readBounded` takes an async iterable of chunks, a max byte count, the linked signal, and an optional `Content-Length`.

- If `Content-Length` is greater than the cap, it throws `ResponseTooLargeError` and does not pull a chunk.
- Otherwise it adds chunk lengths as they arrive. The chunk that would cross the cap is not copied into the output, and the iterator is closed so later chunks are not pulled.
- The signal is checked between chunks. Abort closes the iterator the same way.

`fetch` callers (`fetchStoredTx`, `handlePaymentRequired`, archive BTC) use this on `response.body` before `json()` or `text()`. Axios call sites keep `maxContentLength` and `onDownloadProgress` until the adapter is swapped, and the progress hook aborts at the same cap so the browser path cannot outrun it.

### LRU caps

`BoundedLru` has `maxEntries` and `maxBytes`. `get` refreshes recency. `set` evicts the oldest entry until both caps fit. An entry larger than `maxBytes` throws and does not evict, so one oversized row cannot wipe the cache.

The payment cache is the first user. A verification record is small; the proposed production caps are 1024 entries and 1 MiB, checked again when the cache is wired because today's map has no measurement. Writes go through the LRU, which replaces the unused `cleanCache` sweep. A TTL still applies: an expired `get` deletes the row and counts as a miss.

Single-slot caches (`_cachedNetworkInfo`, the genesis hash) are not LRUs. They stay single-slot. The rule they pick up is the same byte ceiling on the response that fills them.

### Listener cleanup

Every exit path (success, failure, abort, deadline, disconnect) runs one dispose:

- `clearTimeout` for every timer that operation armed, including connect timeouts and backoff sleeps.
- `removeEventListener` for every abort listener it registered.
- For messaging, remove the temporary message handler on resolve, reject, timeout, and disconnect, not only after the next frame.
- For `listenForEvent`, run `contract.off` on abort as well as on the event and the timer.

The spike keeps a ledger of armed timers and abort unlisteners and asserts both sets are empty after each proof. Production code does not need the ledger; it needs the same dispose on the same paths.

## API

The shapes the spike implements, and that a later source file should export:

- `MAX_TIMEOUT_MS`
- `clampTimeoutMs(ms: number): number`
- `readBounded(source, maxBytes, signal, contentLength?): Promise<Uint8Array>`
- `BoundedLru<V>`
- `boundedRequest({ signal, timeoutMs, deadlineMs, maxRetries, maxBytes, attempt })`

`attempt` receives `{ signal, attempt, remainingMs }` and returns `{ stream, contentLength? }`. `boundedRequest` returns the bounded body or throws `AbortError`, `DeadlineExceededError`, `ResponseTooLargeError`, or the non-retryable cause. `DeadlineExceededError.attempts` is how many times `attempt` ran.

Errors are local, same posture as `TransportError` (`src/websdk/TransportError.ts`). No new hierarchy.

## Migration

Each phase is a later change. This RFC's patch stops at phase 0.

0. **This change.** Land the RFC and the offline spike. No production edits, no export map changes.
1. **Lift the module.** Move the spike's wrapper to `src/websdk/boundedTransport.ts` and point the spec at it. Still no call-site changes, so behavior stays identical.
2. **RPC attempts.** Thread an optional `AbortSignal` and `deadlineMs` through `_doPost` and `_boundedGet`. Keep the 120 second default. Replace the backoff `sleep` with an abortable wait. Apply `clampTimeoutMs` to the delay that is actually armed. Do not retry `ECONNABORTED`.
3. **Poll loops.** Give `rpcCall`, `waitForNonce`, `broadcastAndWait`, and `D402Client.waitForSettlement` one budget for the whole wait. Caller abort cancels the current sleep and stops the loop. `broadcastAndWait` still returns `BroadcastTimeoutError` with the hash so the caller can resume.
4. **d402 bodies and cache.** `fetchStoredTx` and `handlePaymentRequired` use `readBounded` and a deadline. `paymentCache` becomes a `BoundedLru`; remove the dead `cleanCache` path in that same change so expiry and eviction have one implementation.
5. **WebSocket clients.** Cap the frame before `JSON.parse`. Store the connect interval and timeout and clear both in `disconnect`. `awaitResponse` drops its handler on timeout and disconnect. `sendToServerAndWait` shares one deadline across retries. `L2PSMessagingPeer` already rejects pending waits; it joins the same clamp, frame cap, and connect-timer disposal.
6. **Multichain HTTP and events.** `listenForEvent` clamps `timeout` and accepts an `AbortSignal` that runs `off`. BTC `axios` calls and archive `fetch` take a deadline and a body cap. Archive BTC is outside the TypeScript build (`tsconfig.json` excludes `src/**/archive/**/*`); the cap still belongs on that fetch before anyone builds it.

Phases 2 and 3 are the critical path. They are the only layers every RPC caller shares. Phases 4 through 6 do not block each other.

## Spike contract

`src/tests/rfcs/rfc003-bounded-transport-abort.spec.ts` implements the wrapper and proves four behaviors without a socket and without importing the SDK:

- A delay above `2_147_483_647` is what `setTimeout` receives, and a raw delay of `2 ** 31` still fires immediately under Node, which is why the clamp exists.
- A caller `AbortSignal` during backoff, and during an in-flight attempt, does not start another attempt. Timers and abort listeners are gone when the promise settles, and the attempt's own socket listener is removed.
- A `Content-Length` over the cap pulls nothing. A stream is stopped on the chunk that would cross the cap: that chunk is not copied, and later chunks are not pulled.
- A deadline budget ends the retry loop while `maxRetries` is not exhausted. One proof drives a virtual clock so the attempt count is exact. One proof uses real timers.

The spec also covers the LRU: recency eviction, and an oversized `set` that throws without dropping existing entries.

## Risks

- Clamping an event-watch timeout to ~24.8 days holds a contract listener that long if the caller passes a huge number and never aborts. That is the behavior they asked for, and it replaces today's 1 ms false timeout. The `AbortSignal` path is how that watch is dropped early.
- Changing `_doPost`'s "unusable override becomes 120 seconds" into "unusable override waits 24.8 days" would be a behavior change. Phase 2 keeps the product fallback and only clamps the delay that is armed.
- A body cap on `confirm` that is tighter than 512 MiB would reject legitimate transactions that echo inline content. Phase 2 keeps `_RPC_MAX_RESPONSE_BYTES`.
- Virtual-clock coverage does not execute Node's timer heap. The spike also arms real timers for the clamp spy, the overflow demonstration, caller abort, and one deadline loop, so a clamp that only exists on the virtual clock cannot pass.
