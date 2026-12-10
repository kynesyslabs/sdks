# Programmatic transactions (`demos.run`)

Every DEMOS transaction has historically been a three-step dance:

```ts
const tx           = await demos.pay(to, amount)   // build + sign
const validityData = await demos.confirm(tx)       // gas / validity check
const res          = await demos.broadcast(validityData)
```

The **programmatic transaction system** collapses that into a single call per
transaction type. One method fills its parameters from arguments and routes
through a single shared runner that handles `confirm → broadcast` for you,
auto-broadcasting within a configurable **fee ceiling** (default **5 DEM**).

```ts
// same payment, one call, auto-broadcast within the 5 DEM fee cap
const res = await demos.run.pay(to, amount)
```

All programmatic methods live under `demos.run.*`. The classic
`demos.pay` / `demos.confirm` / `demos.broadcast` methods are **unchanged** —
`demos.run` is an additive facade, so nothing breaks.

## Setup

```ts
import { Demos } from "@kynesyslabs/demosdk/websdk"

// one-call bootstrap (node + wallet), ready for demos.run.*
// expectedChainId pins the network: a node reporting another chain is refused
const demos = await Demos.start("https://node2.demos.sh", mnemonic, undefined, {
    expectedChainId, // the chain id of the network you mean to sign for
})

// …equivalent to the classic two-step setup, which still works:
// const demos = Demos.instance
// await demos.connect("https://node2.demos.sh", { expectedChainId })
// await demos.connectWallet(mnemonic)
```

`Demos.start(rpc, wallet?, walletOptions?, connectOptions?)` returns the
connected instance; omit `wallet` to connect read-only. Without
`expectedChainId` the node decides which chain a signature is valid on, and
the SDK warns once the first time it signs that way: pin it for any wallet
that holds funds.

## The uniform result

Every `demos.run.*` method (except `attest.dahr`, see below) resolves to a
`ProgrammaticTxResult`:

```ts
interface ProgrammaticTxResult {
    broadcasted: boolean          // did it hit the network?
    skippedReason?: "manual" | "rejected"
    transaction: Transaction      // the signed, confirmed tx
    hash: string                  // tx hash
    validityData: RPCResponseWithValidityData
    broadcast?: RPCResponse       // present when broadcasted === true
    feeOs: bigint                 // total fee in OS (smallest unit)
    feeDem: string                // total fee, human-readable DEM
}
```

## The fee ceiling (`maxFee`)

In the default `"auto"` mode the runner broadcasts only if the confirmed fee is
within `maxFee` (DEM, default `5`). If it is exceeded, the tx is **signed and
confirmed but NOT broadcast**, and the runner throws `FeeCapExceededError`
carrying the fee details — a loud safety net against surprise fees.

The confirmed fee (`feeOs` / `feeDem`) is the fee the node says it will
charge, `transaction.attrs.total_fee`, when the confirm response carries it
(native sends on nodes with kynesyslabs/node#1174). It can differ from the
signed `transaction_fee` fields in either direction, depending on the node's
forks. Without it (older nodes, other transactions) the runner sums the
`transaction_fee` fields as before; a `total_fee` on anything other than a
native send (including other native operations such as `tlsn_request`) is
ignored, since the node quotes only native sends. A native send's
`total_fee` that is present but not a non-negative base-10 integer string
(digits only: no sign, hex, spaces, decimal point, exponent or leading zero)
throws instead. The runner removes
a `total_fee` left on the transaction by an earlier confirmation before it
confirms, and ignores a quote whose `attrs.reference_block` is not the
confirmation's `reference_block`. A quote is also refused (`invalid fee
quote`) when the echoed `transaction_fee.network_fee` is neither a number
nor a string: the node sends the quote without a unit, and the runner tells
DEM from OS by that field's type.

On nodes that return `attrs.total_fee` (check
`r.transaction.attrs?.total_fee !== undefined`), you can send a whole
balance: confirm a send of an amount the balance covers (for example with
`confirm: "manual"`, which confirms without broadcasting), subtract its
`feeOs` from the balance, then send that amount. On other nodes `feeOs` is
the summed signed fee, which can be lower than the fee the node charges, so
do not use this recipe there. With
auto-nonce on (`demos.enableAutoNonce()`), the first confirmation reserves a
nonce it never broadcasts, so pass the first result's nonce to the final
send (`{ nonce: r.transaction.content.nonce }`), or call
`demos.resetNonce()` first. Do not start by confirming the whole balance:
such a node refuses a native send whose balance does not also cover its fee,
so `demos.confirm` throws
`[Confirm] Transaction is not valid` and no `feeOs` comes back. The native
send fee does not depend on the amount: the node's quote
(`quoteNativeSendFee` in kynesyslabs/node#1174) is its gas edit plus the
distribution fees. Confirm again whenever balances, fees or forks may have
changed, since the quote only holds for the state it was computed on.

The runner only trusts a native send's quote from a confirmation it made
itself. If you pass already-confirmed validity data (or a thunk returning
it) for a native send whose transaction carries `attrs.total_fee`, the
runner throws without broadcasting: a node without kynesyslabs/node#1174
echoes the transaction's `attrs`, so that quote may be an earlier one. Pass
the `Transaction` instead and the runner confirms it. Already-confirmed
validity data for a native send without a quote is still checked against
the summed `transaction_fee` fields, as before.

```ts
import { FeeCapExceededError } from "@kynesyslabs/demosdk/websdk"

try {
    await demos.run.pay(to, amount)                 // cap = 5 DEM
} catch (e) {
    if (e instanceof FeeCapExceededError) {
        console.log(`fee was ${e.info.feeDem} DEM, over the cap`)
    }
}

// raise the ceiling for this call:
await demos.run.pay(to, amount, { maxFee: 25 })

// disable the ceiling entirely:
await demos.run.pay(to, amount, { maxFee: null })
```

**What `maxFee` covers.** `maxFee` covers only the fee fields in the confirm
response (`network_fee + rpc_fee + additional_fee`, from `gas_operation.fees`,
else the transaction's `transaction_fee`). Transaction types that the node
charges for beyond these (for example the storage burn on a storage
transaction) can cost more than `maxFee`. If the confirm response carries
neither, or the reported breakdown omits a fee component, automatic mode
refuses to broadcast under a finite cap and a confirmation callback receives
`withinFeeCap: false`. An empty gas fee container permits the transaction fee
fallback. For a partial breakdown, `feeOs` and `feeDem` report the sum of
the supplied components. Setting `maxFee` to
`null` or `Infinity` disables the check. Check the node's
charges for the transaction type yourself before relying on the cap.

## Confirmation strategies (`confirm`)

```ts
// 1. auto (default): broadcast within maxFee
await demos.run.pay(to, amount)

// 2. manual: build + sign + confirm only, broadcast yourself later
const r = await demos.run.pay(to, amount, { confirm: "manual" })
console.log("would cost", r.feeDem, "DEM")
await demos.broadcast(r.validityData)

// 3. callback: decide per-transaction from the fee/validity snapshot
await demos.run.pay(to, amount, {
    confirm: (info) => {
        console.log(`about to pay ${info.feeDem} DEM in fees`)
        return info.withinFeeCap            // return true to broadcast
    },
})
```

In callback mode the callback is the sole authority — `maxFee` is not
auto-enforced, but `info.withinFeeCap` tells you whether it would have passed.

## Waiting for inclusion (`wait`)

```ts
// return only once the tx lands on-chain (or fails / times out)
const r = await demos.run.pay(to, amount, {
    wait: true,
    waitOptions: { timeoutMs: 30_000, pollIntervalMs: 500 },
})
```

## Namespaces

### `demos.run.pay` / `demos.run.transfer`

Native value transfers. Amount is a DEM `number` (legacy) or OS `bigint`
(preferred).

```ts
import { denomination } from "@kynesyslabs/demosdk"
await demos.run.pay("0x...", denomination.demToOs(100))   // 100 DEM
await demos.run.transfer("0x...", 1_500_000_000n)          // 1.5 DEM in OS
```

### `demos.run.attest.*`

Identity attestations. Each returns a `ProgrammaticTxResult`.

```ts
await demos.run.attest.github(gistProofUrl)
await demos.run.attest.twitter(tweetProofUrl)
await demos.run.attest.discord(messageProofUrl)
await demos.run.attest.telegram(signedAttestation)
await demos.run.attest.domain("example.com")
await demos.run.attest.removeWeb2({ context: "github", username: "alice" })
```

#### `demos.run.attest.dahr` — the exception

DAHR (Demos Attestation Hash Response) is a **web2 proxy** attestation: the
node performs the HTTP request and its confirm/broadcast lifecycle happens
**server-side**. So `dahr` does not go through the fee-cap runner and returns
the web2 result directly (not a `ProgrammaticTxResult`); `maxFee`/`confirm`
options do not apply.

```ts
const result = await demos.run.attest.dahr({
    url: "https://api.example.com/data",
    method: "GET",
})
```

### `demos.run.tokens.*`

Token creation and execution.

```ts
await demos.run.tokens.create({ /* TokenCreationParams */ })
await demos.run.tokens.transfer(tokenAddress, to, "1000000000")
await demos.run.tokens.approve(tokenAddress, spender, "1000000000")
await demos.run.tokens.mint(tokenAddress, to, "1000000000")
await demos.run.tokens.burn(tokenAddress, from, "1000000000")
```

## Coverage & caveats

`demos.run.*` namespaces: `pay`/`transfer`, `attest.*` (web2 + web3/xm + pqc +
ud + nomis + humanpassport + ethos + tlsn + dahr), `tokens.*`, `storage.*`
(`store`, `program`), `escrow.*`, `validator.*`, `governance.*`, `xm.submit`,
`bridge.submit`, `demoswork.submit`, `ipfs.*`, `d402.pay`.

- **Live-verified** against a node: `pay`/`transfer`, `storage.store`,
  `storage.program`, plus the fee-cap / confirm-mode behaviour.
- **`ipfs.*`, `d402.pay` and `contracts.*`** are wired and type-checked but
  the underlying operations are **not enabled on production nodes yet** — they
  cannot be exercised end-to-end until the network turns them on.
- **`contracts.*`** (`deploy` / `call` / `deployTemplate` / …) is **RPC-native
  and NOT fee-capped**: it bypasses the `confirm → broadcast` runner and
  returns the contract's own result types (`ContractInstance`,
  `ContractCallResult`, gas `bigint`), not a `ProgrammaticTxResult`. It lives
  under `demos.run.contracts` for a uniform surface, but `maxFee`/`confirm`/
  `wait` do not apply there.
- **`xm.submit`** takes an already-assembled `XMScript`; building that script
  (per-chain signed payloads) stays with the caller.

## Design note

Under the hood a single runner (`runProgrammaticTx`) is the only place that
calls `confirm`/`broadcast`. Each typed method just builds and signs its
transaction and hands it to the runner, which normalises the three historical
builder shapes (returns-signed-tx, returns-validityData, server-internal
lifecycle) into one confirmation policy and one result type. This is the
"common element" that makes `demos.run.pay(addr)` and
`demos.run.attest.dahr(params)` feel the same despite very different
underlying operations.
