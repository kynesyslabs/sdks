# RFC-001: Unified Nonce & Lost-Ack Recovery Protocol

Status: Proposed
Audience: websdk client
Spike: `src/tests/rfcs/rfc001-nonce-lost-ack.spec.ts` (offline, not wired to production)

## Why

A nonce is consumed when a transaction is built, and nothing in the client remembers that nonce until the chain says the hash is included, failed, or absent. A dropped broadcast acknowledgement or a `broadcastAndWait` timeout therefore looks the same as "send it again" to application code. Signing again allocates a new nonce and can move value twice. A hard rejection does the opposite harm: the nonce stays spent locally, and a node with `nonceEnforcement` will refuse every later transaction until that hole is filled.

`NonceManager` already stops the simple batch collision (two builders reading the same confirmed nonce). It does not track what happened to a nonce after it was handed out, and `reset` does not run on the same queue as reservation.

## Impact

Value-moving entry points that sign before they know the broadcast outcome:

- Native transfer: `Demos.pay` / `transfer` only sign (`src/websdk/demosclass.ts:642-650`). `payAndWait` / `transferAndWait` then `confirm` and `broadcastAndWait` (`src/websdk/demosclass.ts:709-725`).
- Programmatic `demos.run.pay` / `transfer` (`src/websdk/programmatic/pay.ts:29-51`) go through `runProgrammaticTx` (`src/websdk/programmatic/runner.ts:266-354`).
- `DemosTransactions.pay` and `atomicWork` (`src/websdk/DemosTransactions.ts:99-166`, `src/websdk/DemosTransactions.ts:178-227`).
- Token `transfer` / `mint` / `burn` via `_createExecutionTx` (`src/websdk/DemosTokens.ts:141-148`, `src/websdk/DemosTokens.ts:447-451`).
- Escrow send, claim, and refund (`src/escrow/EscrowTransaction.ts:107-109`, `src/escrow/EscrowTransaction.ts:272-274`, `src/escrow/EscrowTransaction.ts:360-362`).
- Native bridge `generateOperationTx` (`src/bridge/nativeBridge.ts:114-116`).
- Web2 proxy settlement signs, confirms, and broadcasts in one path (`src/websdk/Web2Calls.ts:196-206`).

A fee-cap skip or a manual confirm returns without broadcasting and without giving the nonce back (`src/websdk/programmatic/runner.ts:300-339`). The next send from that address is already on a higher nonce.

This RFC does not change that runtime. The spike proves the protocol the follow-up implementation has to meet.

## Current behavior

### Reservation is a counter, not a lifecycle

`NonceManager` keeps three maps per address: the next integer, a promise tail, and a reset epoch (`src/websdk/NonceManager.ts:27-36`). `reserve` runs on the tail, seeds once from `fetchNext`, then stores `n + 1` before the caller has signed (`src/websdk/NonceManager.ts:46-69`). The class documents that a reserved nonce is consumed at build time, and that a nonce rejection or a second device requires `reset` (`src/websdk/NonceManager.ts:19-24`, `src/websdk/NonceManager.ts:85-88`).

`resolveNonce` either accepts an explicit nonce, or calls that reserver, or reads the confirmed nonce and adds one (`src/utils/index.ts:35-49`). Auto-nonce is opt-in. `_nonceReserver` seeds from `getAddressNonce(address) + 1` (`src/websdk/demosclass.ts:2390-2464`). `getAddressNonce` is the last included nonce, not the next safe one (`src/websdk/demosclass.ts:2084-2126`). `getNextNonce` is that value plus one and ignores anything this client has already reserved (`src/websdk/demosclass.ts:2319-2321`).

`connect` to a different RPC and `disconnect` drop every address (`src/websdk/demosclass.ts:366-369`, `src/websdk/demosclass.ts:2844-2850`). `resetNonce` is a synchronous `reset` / `resetAll` (`src/websdk/demosclass.ts:2424-2432`).

### Reset is not single-flight with reservation

`reset` deletes `next` and bumps `epoch` immediately. It does not enqueue on `tail` (`src/websdk/NonceManager.ts:90-93`). The epoch is consulted only while a seed fetch is in flight, and only to avoid caching that fetch (`src/websdk/NonceManager.ts:59-66`). Two consequences:

1. A reset that lands during the seed hands that fetched nonce to the caller and leaves `next` empty. The next `reserve` fetches again. If the chain has not moved, both callers get the same nonce. The unit test for this path uses a second seed of 20, so the duplicate is not asserted (`src/tests/nonceManager.spec.ts:94-109`).
2. A reservation that has already read `next` writes `n + 1` when it resumes (`src/websdk/NonceManager.ts:68`). That write restores a counter `reset` just deleted. The epoch is not checked on that path.

Overlapping `reset` calls also each rely on the next `reserve` to read the node. There is no shared in-flight read.

### Confirm does not own the nonce

`Demos.confirm` forwards to `DemosTransactions.confirm`, which calls `confirmTx` and throws when `valid` is false (`src/websdk/demosclass.ts:866-868`, `src/websdk/DemosTransactions.ts:426-434`). The throw happens after `resolveNonce` has already advanced the local counter. Nothing calls `resetNonce` or returns the integer. Submission is a separate `broadcastTx` (`src/websdk/DemosTransactions.ts:450-474`).

`sign` can also overwrite `content.nonce` when the caller passes one (`src/websdk/demosclass.ts:914-918`), and it stamps a timestamp when the field is missing (`src/websdk/demosclass.ts:919-921`). Rebuilding a transaction after a failure therefore produces a new hash even when the nonce is reused.

### Broadcast treats a lost ack as an envelope, not a recovery

Broadcasts are posted once. `_doPost` sets `maxRetries` to 0 when the request is `execute` / `broadcastTx` (`src/websdk/demosclass.ts:135-139`, `src/websdk/demosclass.ts:1376-1377`). `rpcCall` also refuses its application-level retry for those requests (`src/websdk/demosclass.ts:1618`). A missed deadline is not retried, because the node may already hold the transaction (`src/websdk/demosclass.ts:1345-1352`).

When the outcome is not a definite non-delivery, `_doPost` throws `BroadcastOutcomeUnknownError` with the hash taken from the validity payload (`src/websdk/TransportError.ts:24-32`, `src/websdk/demosclass.ts:1533-1550`). Definite non-delivery is `ECONNREFUSED`, `ENOTFOUND`, or `EAI_AGAIN`, or an HTTP status in `[400, 500)` other than 408 (`src/websdk/demosclass.ts:1536-1541`). HTTP 5xx stays in the unknown bucket: the server did answer (`src/websdk/DemosTransactions.ts:30-38`).

`Demos.call` catches that error and returns `{ result: 500, response: error }` (`src/websdk/demosclass.ts:1727-1733`). `DemosTransactions.broadcast` documents that the envelope carries `BroadcastOutcomeUnknownError` and that the caller should look up `txHash` before another submission (`src/websdk/DemosTransactions.ts:438-444`). The method itself does not look the hash up. `JSON.parse` on the error object fails and the raw envelope is returned (`src/websdk/DemosTransactions.ts:476-483`).

`broadcastAndWait` polls `getTransactionStatus` after a broadcast (`src/websdk/DemosTransactions.ts:599-603`). On timeout it throws `BroadcastTimeoutError` with the hash and the last observed state (`src/websdk/BroadcastTimeoutError.ts:1-8`, `src/websdk/DemosTransactions.ts:641-645`). That is a resume handle for the same hash. It is not a signal to sign a replacement. `failFastOnBroadcastError` throws `BroadcastFailedError` only when the post never reached a server (`src/websdk/BroadcastFailedError.ts:1-9`, `src/websdk/DemosTransactions.ts:554-570`). The mempool reader `getMempool` exists (`src/websdk/demosclass.ts:2034-2038`) and is not on this path.

`enableAutoNonce` tells the caller to `resetNonce` after a nonce error (`src/websdk/demosclass.ts:2399-2401`). That is the right response to a rejection that names the nonce. It is the wrong response to a timeout or a lost ack: `reset` drops the local counter, the next builder reads `confirmed + 1`, and the original hash may still be in the mempool.

### Two value-moving builders never join the sequencer

Escrow and native bridge call `resolveNonce` with no reserver, so `enableAutoNonce` does not apply to them (`src/escrow/EscrowTransaction.ts:107-109`, `src/bridge/nativeBridge.ts:114-116`). Concurrent escrow or bridge sends re-read `getAddressNonce` and collide the way `NonceManager` was added to prevent (`src/websdk/NonceManager.ts:6-11`).

`nonceEnforcement` tightens the other side. The node then requires `confirmed + 1 + pending` and rejects every other nonce (`src/websdk/demosclass.ts:2088-2096`, `src/tests/nextNonce.spec.ts:9-13`). The auto-nonce seeder intentionally ignores mempool depth because a per-RPC pending count is not stable, and because nodes without the upgrade accept any nonce above the confirmed one (`src/websdk/demosclass.ts:2439-2446`). A hole left by a burned reservation is harmless on the permissive nodes and a stall on the enforcing ones.

## Protocol

One ledger per nonce domain. L1 uses the account address. A private-transfer subnet uses the existing `address:l2ps:<uid>` key (`src/websdk/demosclass.ts:150-151`, `src/websdk/demosclass.ts:2475-2485`). Each domain has a confirmed floor, a map of nonce records, one mutex, and at most one in-flight floor read.

### States

| State | Meaning | Allocatable again |
| --- | --- | --- |
| `reserved` | Handed to a local caller. No submission hash yet. | Only by rolling the record back |
| `in-flight` | Signed bytes retained. Hash bound. Submission attempted or confirm succeeded | No |
| `confirmed` | Chain included the hash, or reported execution `failed` (the nonce is consumed either way), or the floor has moved past an in-flight nonce | No |
| `expired` | Abandoned below a live higher nonce, or a reserved nonce the floor has passed | No |

```text
                 reserve
    (none) ---------------------> reserved
                                    |  sign + bind(hash)     hard reject, and this
                                    |                        nonce is the highest live
                                    v                        |
                                in-flight                    v
                                    |                     (deleted)
                    lookup          |
           +------------------------+------------------+
           |                        |                  |
           v                        v                  v
     included / failed           mempool            absent
           |                        |                  |
           v                        v                  +--> rebroadcast the SAME hash
       confirmed                 in-flight                 (no new signature)
```

`getTransactionStatus` is the lookup. `unknown` (no row, or a transport error talking to the status RPC) is not absence. Absence is a successful status read that does not know the hash, followed by `getMempool` not containing it. A status RPC failure leaves the record `in-flight`.

### Allocation

Inside the mutex, after any in-flight reset has applied:

```text
next = max(floor + 1, max(nonce of records that are not expired) + 1)
```

The record is inserted as `reserved` before the mutex is released. Explicit `options.nonce` still bypasses the counter (`src/utils/index.ts:40-42`) and is rejected when that integer is already `reserved`, `in-flight`, or `confirmed` in this ledger. `seed` (`src/websdk/NonceManager.ts:109-111`) becomes a floor write with the same collision check.

### Lost ack and timeout

`BroadcastOutcomeUnknownError`, `BroadcastTimeoutError`, and a `broadcastAndWait` poll that has not reached `included` or `failed` all call the same reconcile, keyed by the hash already bound to the nonce.

1. Look up that hash. Do this before any call to `sign`.
2. `included` or execution `failed`: move to `confirmed`, raise the floor to that nonce when it is higher, return the original hash.
3. Present in the mempool: stay `in-flight`, return the original hash.
4. Proven absent: stay `in-flight`, return `rebroadcast-same`. The caller posts the retained signed bytes. A new timestamp, amount, or nonce is a different transaction.

Confirm calls `confirmTx` and returns validity data (`src/websdk/DemosTransactions.ts:426-436`). A lost confirm response is retried with the same signed transaction. A confirm response that includes a hash binds that hash and enters `in-flight` even when the caller has not broadcast yet, which is the `confirm: "manual"` result (`src/websdk/programmatic/runner.ts:300-310`). Rebuilding through `sign` would mint a new hash (`src/websdk/demosclass.ts:919-921`).

`resetNonce` is not part of this path. It remains the tool for a rejection that names the nonce, and for a second device.

### Hard rejection

A hard rejection is a proof the hash was not accepted: `confirm` returned `valid: false`, a local fee-cap or validation throw happened before submission, or broadcast returned a definite refusal (`src/websdk/demosclass.ts:1541`) and lookup then proved the hash absent.

- The nonce is the highest live nonce for the domain: delete the record. The next `reserve` returns that same integer.
- A higher live nonce exists: mark `expired`. Reissuing the integer would sit under an already signed successor. On a permissive node the successor can still land; on `nonceEnforcement` the address has a hole and must wait out or replace the successor, then `reset` so the floor is re-read. The ledger does not paper over that hole with a fresh higher nonce while an enforcing network is the target.

`BroadcastFailedError` (no TCP contact) is not, by itself, absence. Reconcile first. `ECONNREFUSED` often means the payload never left the machine; the lookup is cheap and keeps one code path.

### Single-flight reset

`reset` / `resetAll` join the same per-domain mutex as `reserve` for the floor update. The node read (`getAddressNonce` or `getL2PSNonce`) starts outside the critical section and is shared: every `reset` that arrives while a read is outstanding awaits that read. The cohort applies the returned floor once.

Applying a floor:

- `reserved` nonces less than or equal to the floor become `expired`.
- `in-flight` nonces less than or equal to the floor become `confirmed` (the chain has moved past them). Their hashes are kept.
- The floor never moves backwards.
- A rejected read clears the shared flight and surfaces to the `reset` caller. Later `reserve` calls continue from the previous floor. One failed read does not poison the domain (`src/websdk/NonceManager.ts:71-74` already promises this for the seed).

In-flight hashes survive `reset`. That is the property the current `next.delete` does not have.

### Invariants

1. Inside one domain, two live records never share a nonce. Concurrent `reserve` and `reset` callers observe distinct integers.
2. A cohort of overlapping resets performs one floor read.
3. Reconcile of a lost ack or a timeout issues no signature. It returns the bound hash. A second `sign` of that nonce is refused while the record is `in-flight` or `confirmed`.
4. A `rebroadcast-same` result posts the retained bytes and does not allocate a nonce.
5. Hard rejection of the highest live reservation deletes it. The next reservation returns that nonce. The chain balance is unchanged because nothing was submitted.
6. Hard rejection of a non-tip reservation expires it and the next reservation is strictly above every remaining live nonce.
7. `included` and execution `failed` both consume the nonce.
8. A status or mempool lookup that errors does not count as absence and does not release the reservation.
9. Explicit nonces and `seed` cannot collide with a live or confirmed record in the same domain.
10. L1 and each L2PS subnet do not share a floor.

## Migration

Phase 0, this change. RFC plus the offline spike. No production type, builder, or `package.json` change.

Phase 1. Introduce the ledger behind `NonceManager` with the same `reserve` / `reset` / `peek` / `seed` surface. `reset` joins the tail. The epoch check stays as a backstop until Phase 1 has been in a release. Returned integers in the uncontended case stay `confirmed + 1, + 2, …`.

Phase 2. Add `bind`, `reconcile`, and `release` and call them from `DemosTransactions.confirm`, `broadcast`, and `broadcastAndWait`. `BroadcastOutcomeUnknownError` and `BroadcastTimeoutError` reconcile before they reach application code. A `valid: false` confirm releases. `getMempool` runs only after `getTransactionStatus` reports that it does not know the hash.

Phase 3. Pass `_nonceReserver` from escrow and native bridge. Teach `payAndWait`, `runProgrammaticTx`, and `Web2Calls` to retain signed bytes and to reconcile. A fee-cap skip releases; `confirm: "manual"` binds the confirm hash and leaves the record `in-flight`.

Phase 4. When the connected network reports `nonceEnforcement`, the domain allows a single `in-flight` value-moving nonce, so a rejection is always the tip and can roll back. Permissive networks keep batched allocation. `resetNonce` stays public for a second device and for a nonce error, and the SDK stops recommending it as the timeout handler (`src/websdk/demosclass.ts:2399-2401`).

Phase 5. Remove the epoch-only seed bypass once reset-on-the-mutex has shipped, or keep the epoch as a defensive check with a test that a stale seed cannot write `next`.

## Operational note

`docs/` is the TypeDoc output directory (`tsconfig.json` `typedocOptions.out`) and is gitignored (`.gitignore` line 13). This file is tracked on purpose. `npm run typedoc` can delete it from the working tree; `git checkout` restores the tracked RFC.

## Spike

`src/tests/rfcs/rfc001-nonce-lost-ack.spec.ts` is a standalone reference ledger. It does not import the SDK and it does not open a socket. It proves invariants 1 through 6:

- Overlapping resets share one floor read, and concurrent reservations during that read are unique, including across a floor that jumps.
- A broadcast the node accepted into the mempool, whose ack was lost, is looked up by hash before any second signature. The balance moves once.
- A hash the chain and the mempool do not have is rebroadcast as the same signature. The balance moves once.
- A hard rejection of the tip reservation removes it, and the next reservation receives that nonce again. A hard rejection under a live successor expires that nonce, and the next reservation sits strictly above the successor.

## Non-goals

- Changing node nonce rules, mempool policy, or `confirmTx` semantics.
- Coordinating two processes that share a key. That remains `reset` plus the chain floor.
- Retrying a lost ack by constructing a new transaction.
- Publishing a package or flipping `enableAutoNonce` to default-on.
