# RFC-004: Fail-Closed Multichain Provider Contract

- Status: Proposed
- Date: 2026-12-01
- Scope: `src/multichain/core` (EVM, Solana, BTC, NEAR, TON, MultiversX, Aptos, XRPL, IBC, TEN, TRON)
- Executable oracle: `src/tests/rfcs/rfc004-fail-closed-multichain.spec.ts`
- Runtime: unchanged. This RFC does not modify adapters.

## Why

`preparePay` can build a signed payment to an empty or all-zero destination, or for a zero, non-numeric, or overflowing amount, because each adapter validates a different subset of those inputs. `connect` reports failure as `false`, `null`, or a substituted default, so a caller cannot tell a rejected RPC read from an empty transaction.

A payment that signs the zero address, or a fee quote that silently becomes 1 sat/vbyte when the endpoint is down, is a lost-funds and mis-routing bug. The shared types make that easy: `IPayParams.amount` is `number | string` (`src/multichain/core/types/interfaces.ts:10-12`), `preparePays` returns `Promise<any[]>` (`src/multichain/core/types/defaultChain.ts:195`), and `XmTransactionResponse.error` is `any` while `hash` is optional on both outcomes (`src/multichain/core/types/interfaces.ts:23-48`).

## Impact

Callers of the 11 core adapters need one result shape before any signer runs. Until adapters adopt it, the production methods keep today's behavior. The spike in this change is the conformance oracle for the follow-up: same inputs, same codes, no network.

Adopting the contract changes three caller-visible facts:

- Connect, fee reads, and balance reads return a discriminated result. They do not return `false`, `null`, `""`, `{}`, `"Not implemented"`, or a stand-in number.
- `preparePay` rejects an empty destination, a chain zero destination, a non-positive amount, a non-finite amount, a non-canonical amount, and an amount above the chain maximum before it asks a wallet to sign.
- A provider whose `connected` flag is set while the provider object is missing is not ready. The boolean is not the guard.

## Decision

Every pre-sign and provider-read operation returns `ChainResult<T>`.

```ts
type ChainFailure = {
    ok: false
    code: FailureCode
    chain: ChainId
    operation: "connect" | "preparePay" | "getBalance" | "readRpc"
    message: string
}

type ChainSuccess<T> = {
    ok: true
    chain: ChainId
    operation: ChainFailure["operation"]
    value: T
}

type ChainResult<T> = ChainSuccess<T> | ChainFailure
```

`FailureCode` is `PROVIDER_NOT_READY`, `WALLET_NOT_CONNECTED`, `EMPTY_ADDRESS`, `ZERO_ADDRESS`, `INVALID_ADDRESS`, `NON_POSITIVE_AMOUNT`, `AMOUNT_NOT_FINITE`, `INVALID_AMOUNT`, `AMOUNT_OVERFLOW`, `MALFORMED_RPC`, or `RPC_UNAVAILABLE`.

A failure object has `code` and no `value`. A success object has `value` and no `code`. Success `value` for a payment is the validated intent `{ destination, amount }` where `amount` is a base-unit integer string. The contract does not invent a signature, a hash, a fee, or a balance.

Check order for `preparePay` is fixed: readiness, then destination, then amount. A disconnected provider with a zero destination fails as `PROVIDER_NOT_READY`.

## Pre-sign validation

Destination rules, applied to the raw string with no trimming and no case folding except where the chain encoding is defined to be case-insensitive:

| Chain | Empty | Zero destination | Format gate |
| --- | --- | --- | --- |
| EVM, TEN | blank or whitespace | `0x` + 40 zero nibbles | `0x` + 40 hex digits |
| Solana | blank or whitespace | `11111111111111111111111111111111` (32 zero bytes) | base58, 32–44 chars |
| BTC | blank or whitespace | placeholder `0` (no protocol zero address) | `1`/`3`/`m`/`n`/`2` base58, or `bc1`/`tb1` |
| NEAR | blank or whitespace | 64 hex zeros | named account, or 64 hex |
| TON | blank or whitespace | raw `0:<64 zeros>`, bounceable `EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c`, non-bounceable `UQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAJKZ` | raw `workchain:64hex` or user-friendly form |
| MultiversX | blank or whitespace | `erd1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq6gq4hu` (32 zero bytes) | bech32 hrp `erd`, 32-byte payload, valid checksum |
| Aptos | blank or whitespace | `0x0` and any `0x` + 1–64 zero nibbles | `0x` + 1–64 hex digits |
| XRPL | blank or whitespace | `rrrrrrrrrrrrrrrrrrrrrhoLvTp` | classic `r` address |
| IBC | blank or whitespace | bech32 payload of 20 or 32 zero bytes (`cosmos1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqnrql8a`) | bech32, valid checksum |
| TRON | blank or whitespace | `T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb` (`0x41` + 20 zero bytes) | `T` + 33 base58 chars |

A surrounding space is `INVALID_ADDRESS`. The contract does not trim it into a valid address.

Amount rules for `preparePay`. The unit is the chain base unit (wei, lamports, satoshi, yoctoNEAR, nanoton, SUN, drops, octas, or the IBC/MultiversX integer):

- A canonical string matches `/^[1-9][0-9]*$/`, is greater than zero, and is less than or equal to the chain maximum.
- A JavaScript `number` is accepted only when it is a safe integer inside that range. Any other number, including values above `2^53 - 1`, is `INVALID_AMOUNT` because it has already lost precision.
- `0`, `"0"`, and negatives are `NON_POSITIVE_AMOUNT`.
- `NaN`, `Infinity`, `"NaN"`, and `"Infinity"` are `AMOUNT_NOT_FINITE`.
- Decimals, exponents, a leading `+`, and leading zeros are `INVALID_AMOUNT`.
- One past the chain maximum is `AMOUNT_OVERFLOW`.

| Chain | Maximum base units |
| --- | --- |
| EVM, TEN, MultiversX, IBC | `2^256 - 1` |
| Solana, Aptos, TRON | `2^64 - 1` |
| NEAR | `2^128 - 1` |
| TON | `2^120 - 1` |
| BTC | `2_100_000_000_000_000` satoshis |
| XRPL | `100_000_000_000_000_000` drops |

Balance reads use the same destination rules. An observed balance of zero is valid. A missing, negative, non-finite, or array payload is `MALFORMED_RPC`. The read must not substitute `"0"`.

`required()` cannot be this guard. It treats every falsy value, including `0` and `""`, as missing (`src/multichain/core/utils.ts:16-18`).

## Provider readiness

`connect(): Promise<boolean>` (`src/multichain/core/types/defaultChain.ts:149-150`) is replaced by `ChainResult<{ networkId: string }>`.

Ready means `connected === true` and a provider object is present. `preparePay` also requires a wallet. `getBalance` does not.

`connect` accepts a payload only when it matches the chain schema below. A payload that carries `error`, or `ok: false`, is `RPC_UNAVAILABLE`. Any other mismatch is `MALFORMED_RPC`. The result does not echo the RPC URL. `DefaultChain.create` currently prints that URL before connect (`src/multichain/core/types/defaultChain.ts:75-78`).

| Chain | Payload is ready when |
| --- | --- |
| EVM, TEN | `chainId` is an integer `>= 1` (`NaN` is malformed) |
| Solana | `feature-set` is an integer `>= 0` |
| BTC | `tipHeight` is an integer `>= 0` |
| NEAR | `chain_id` is a non-empty string and `protocol_version` is an integer `>= 0` |
| TON | `last.seqno` is an integer `>= 0` |
| MultiversX | `ChainID` is a non-empty string |
| Aptos | `chain_id` is an integer `>= 1` and `ledger_version` is a canonical integer string |
| XRPL | `status` is `"connected"` and `networkId` is an integer `>= 0` |
| IBC | `chainId` matches `{name}-{positive integer}` |
| TRON | `block_header.raw_data.number` is an integer `>= 0` |

A truthy blob is not enough. BTC treats any truthy `response.data` as connected (`src/multichain/core/btc.ts:92`). NEAR uses `!!status` (`src/multichain/core/near.ts:77`). TON uses `!!info` (`src/multichain/core/ton.ts:51`). TRON uses `!!block?.block_header` (`src/multichain/core/tron.ts:35`). TEN sets `connected` from `typeof chainId === "number"`, which is true for `NaN` (`src/multichain/core/ten.ts:23-24`).

## No silent fallback

On failure the result is the typed error and nothing else. The following current stand-ins are not legal success values: `false`, `null`, `undefined`, `""`, `"Not implemented"`, `{}`, `[]`, a substituted fee, an empty destination, or a zero amount on a skeleton that is then treated as a payment.

`getPublicKey()` returning `undefined` (`src/multichain/core/types/defaultChain.ts:211-212`) becomes `WALLET_NOT_CONNECTED` when a public key is required.

## Evidence from `main`

Shared surface:

- Provider, signer, and wallet are `any`, and readiness is a boolean (`src/multichain/core/types/defaultChain.ts:16-21`).
- `disconnect` returns `!this.connected` (`src/multichain/core/types/defaultChain.ts:136-139`).

EVM (`src/multichain/core/evm.ts`):

- `connect` logs the thrown value and returns `connected === false` (`146-164`).
- `connectWallet` warns when no RPC URL is set and still returns a wallet bound to a null provider (`169-173`).
- `preparePays` passes `payment.address` through and sets `value` from `parseEther` with no zero-address or non-positive check (`288-298`). `isAddress` exists (`357-358`) and is not called from that path.
- `getAddress` reads `this.wallet.address` with no readiness guard (`347-348`).

Solana (`src/multichain/core/solana.ts`):

- `connect` sets `connected = false` and drops the error (`82-90`).
- `preparePays` rejects a negative, non-integer, or above-`u64` lamport amount (`240-253`, maximum at `41`) and allows zero.
- The destination is `new PublicKey(payment.address)` with no zero-key rejection (`256-258`).
- `getInstance` returns `null` when no singleton exists (`400-402`).

BTC (`src/multichain/core/btc.ts`):

- `connect` returns `false` when the URL is missing or the request throws (`84-97`).
- The amount guard is `Number(amount)` and rejects `NaN` and values `<= 0` (`326-328`). `Infinity` passes that guard, and integers above `2^53` are not exact in `Number`.
- The destination is passed to `psbt.addOutput` with no format check (`391-394`).
- `getFeeRate` substitutes `SAT_PER_VBYTE` (`1`) when the estimate is missing, non-positive, or the request throws (`444-452`).
- `inferNetworkFromAddress` returns mainnet for an empty or unrecognized address (`559-573`).
- `verifyMessage` returns `false` from `catch` (`581-593`).

NEAR (`src/multichain/core/near.ts`):

- `connect` logs and returns `false` (`74-83`).
- `preparePays` rejects a `null` `parseNearAmount` result and does not reject zero or check `receiverId` (`124-133`).
- `getEmptyTransaction` uses `receiverId: ""` (`208-209`).

TON (`src/multichain/core/ton.ts`):

- `connect` drops the error and returns `false` (`48-56`).
- `getPublicKey` returns `undefined` when no signer is present (`93-95`).
- `preparePays` passes `toNano(payment.amount)` and `payment.address` into `internal` with no positive-amount or zero-address guard (`184-194`).
- `signTransactions` signs `txs[0].hash()` for every cell (`134-138`).

MultiversX (`src/multichain/core/multiversx.ts`):

- `connect` discards the error and returns `false` (`43-55`).
- `preparePays` builds `TokenTransfer.egldFromAmount` and `new Address` with no explicit non-positive or zero-address guard (`220-236`).

Aptos (`src/multichain/core/aptos.ts`):

- `connect` returns `false` from `catch` (`166-176`).
- `preparePay` forwards `receiver` and `amount` into `functionArguments` with no local zero, `NaN`, or overflow check (`323-333`). `isAddress` exists (`679-684`) and is not used on that path.
- `verifyMessage` returns `false` from `catch` (`457-459`).
- `getBalance` returns the direct read, and the XM payload below that return is unreachable (`246-261`).

XRPL (`src/multichain/core/xrp.ts`):

- `connect` retries three times and then returns `false` (`58-78`). The client `error` handler only logs (`100-104`).
- `getBalance` casts the multi-asset array to `string` (`127-135`).
- `preparePays` sets `Destination` and `xrpToDrops(payment.amount)` with no empty or zero pre-check (`214-224`).
- `getEmptyTransaction` autofills `Amount: xrpToDrops(0)` and `Destination: ""` (`238-246`).

IBC (`src/multichain/core/ibc.ts`):

- `address` defaults to `""` (`29`) and `getAddress` returns it (`124-125`).
- `connect` sets `connected = false` and drops the error (`57-66`).
- `getEmptyTransaction` uses `toAddress: ""` and `amount: ""` (`141-157`).
- `preparePays` assigns the destination and amount with no numeric or zero-address check (`179-191`).
- `estimateTxFee` calls `this.wallet.simulate` with no typed readiness failure (`262-270`).

TEN (`src/multichain/core/ten.ts`):

- `connect` can mark `NaN` as connected, and the `catch` path returns `false` (`21-29`).
- `signMessage` returns `"Not implemented"` and `verifyMessage` returns `false` (`47-55`).
- `preparePays` copies `payment.address` and sets `value` from `toNumber(toWei(...))`, which cannot represent integers above `2^53 - 1` (`118-128`).

TRON (`src/multichain/core/tron.ts`):

- `connect` returns `false` from `catch` (`29-42`).
- `getAddress` checks `TronWeb.isAddress` for the sender (`73-76`). `preparePays` does not check the recipient before `sendTrx` (`240-241`).
- The amount guard rejects non-finite and negative values, allows zero, and floors with `integerValue` (`217-222`).
- `sendTransaction` returns `XmTransactionResult.error` with an untyped `error` (`271-281`). That is the only broadcast path shaped like a result, and `preparePay` does not use it.
- `getEmptyTransaction` returns `{}` (`285-286`).

## Conformance matrix

The spike runs this matrix offline for all 11 chains. Each cell must be `ok: false` with the listed code and no `value`.

| Case | Code | Operation |
| --- | --- | --- |
| `""` or whitespace destination | `EMPTY_ADDRESS` | `preparePay` |
| chain zero destination | `ZERO_ADDRESS` | `preparePay` |
| garbage destination | `INVALID_ADDRESS` | `preparePay` |
| `"0"`, `0`, or a negative | `NON_POSITIVE_AMOUNT` | `preparePay` |
| `NaN` or `Infinity` | `AMOUNT_NOT_FINITE` | `preparePay` |
| decimal, exponent, or unsafe `number` | `INVALID_AMOUNT` | `preparePay` |
| chain maximum + 1 | `AMOUNT_OVERFLOW` | `preparePay` |
| `connected === false`, or provider object missing | `PROVIDER_NOT_READY` | `preparePay` |
| wallet missing | `WALLET_NOT_CONNECTED` | `preparePay` |
| schema-mismatched RPC body, including `{}` and a `NaN` chain id | `MALFORMED_RPC` | `connect` |
| RPC body with `error` | `RPC_UNAVAILABLE` | `connect` |

The happy path, for a ready provider, a non-zero destination, and a canonical amount, returns `{ destination, amount }` with that exact base-unit string. An amount of `2^53 + 3` on a chain whose maximum allows it stays `"9007199254740995"`.

A BTC fee read whose payload is `{ error: "fee endpoint down" }` is `RPC_UNAVAILABLE` and does not produce fee `"1"`.

## Migration

1. Introduce the result type next to `XmTransactionResponse` without removing the old type in the same change.
2. Add the pure validators from the spike beside `required`, and point the spike at them so the oracle cannot drift.
3. Move one adapter at a time, starting with BTC fee substitution (`src/multichain/core/btc.ts:444-452`) and TEN's `toNumber` coercion (`src/multichain/core/ten.ts:127`), then the `preparePays` paths that do not check the destination.
4. Keep `connect`'s boolean only as a temporary wrapper that maps `ok: false` to `false` for existing callers, and delete the wrapper once those callers read `code`.

## Non-goals

This RFC does not change signing algorithms, fee markets, or broadcast retry policy. It does not publish a package. The spike does not import the chain SDKs and does not open a socket.
