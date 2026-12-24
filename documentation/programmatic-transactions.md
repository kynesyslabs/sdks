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
    feeOs: bigint                 // runner total in OS (smallest unit)
    feeDem: string                // same total in human-readable DEM
}
```

## The fee ceiling (`maxFee`)

In the default `"auto"` mode the runner broadcasts only if the runner total is
within `maxFee` (DEM, default `5`). If it is exceeded, the tx is **signed and
confirmed but NOT broadcast**, and the runner throws `FeeCapExceededError`
carrying the fee details — a loud safety net against surprise fees.

`feeOs` and `feeDem` express the same cap calculation in different units
(1 DEM = 1,000,000,000 OS). Neither is a receipt for a settled debit.

For native sends the fee calculation starts with the node’s quote, when
available, in `transaction.attrs.total_fee`
(kynesyslabs/node#1174). The quote is a string in **ledger units**, not a
display value. These examples isolate unit conversion: both confirmations
quote 3 DEM and have no balance edits or other charges.

| `osDenomination` | `transaction_fee.network_fee` | `attrs.total_fee` | `feeOs` | `feeDem` |
| --- | --- | --- | --- | --- |
| Inactive (DEM) | `1` | `"3"` | `3000000000n` | `"3.0"` |
| Active (OS) | `"1000000000"` | `"3000000000"` | `3000000000n` | `"3.0"` |

In either case `maxFee: 2.5` stops automatic broadcast, even if the signed
fee fields sum to only 2 DEM. The quote excludes the amount sent. It covers
gas alone before `gasFeeSeparation`, gas plus distribution fees with
`gasFeeSeparation` alone, and only distribution fees when `feeBinding` is
also active. Don't add gas to the quote.

The runner ignores `total_fee` on anything other than a native send
(including other native operations such as `tlsn_request`). A native send's
`total_fee` that is present but not a non-negative base-10 integer string
(digits only: no sign, hex, spaces, decimal point, exponent or leading zero)
throws instead. Before confirming, the runner drops any prior `total_fee`.
It ignores a well-formed quote whose `attrs.reference_block` is not the
confirmation's `reference_block`. A quote is also refused (`invalid fee
quote`) when the echoed `transaction_fee.network_fee` is neither a number
nor a string: the node sends the quote without a unit, and the runner tells
DEM from OS by that field's type.

**Why the runner total can exceed the quote.** Consider a 3 DEM transfer
with a matching 3 DEM quote (1 DEM gas plus 2 DEM distribution fees).
The SDK generates a 3 DEM removal, a matching credit and a separate
1 DEM gas removal. The current runner counts the uncredited 1 DEM again
in this example: the callback sees `feeDem: "4.0"` and
`chargesOs: 1000000000n`. The runner compares 4 DEM to the cap.
This does not mean the node charged 4 DEM. The result depends on the edits:
a 1 DEM transfer with the same quote and gas edit reports 3 DEM instead.

**Sending a whole balance.** Do not calculate a maximum transfer by
subtracting the runner total from the account balance. Even a matching
reference block does not make those amounts interchangeable. A quote
can also cover several payers rather than one account's debit. Use
`confirm: "manual"` to inspect the specific transaction without broadcasting;
a smaller probe does not establish the exact cost of a different transfer.

The runner only trusts a native send's quote from a confirmation it made
itself. If you pass already-confirmed validity data (or a thunk returning
it) for a native send whose transaction carries `attrs.total_fee`, the
runner throws without broadcasting: a node without kynesyslabs/node#1174
echoes the transaction's `attrs`, so that quote may be an earlier one. Pass
the `Transaction` instead and the runner confirms it. Already-confirmed
validity data for a native send without a quote uses the fee breakdown below.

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

**What `maxFee` covers.** The runner converts the DEM cap to OS and compares
it with `feeOs`. Without a usable native send quote, it sums
`network_fee + rpc_fee + additional_fee` from `gas_operation.fees`, falling
back to `transaction_fee` if the gas fees are absent or empty.

The total can also include balance removals the runner treats as burns
and the signed IPFS ceiling (`custom_charges.ipfs.max_cost_os`), which can
exceed the final IPFS charge. The confirmation callback reports these extras
as `chargesOs`. For example, a 1 DEM fee plus a separate
2 DEM storage burn gives `feeDem: "3.0"` and `chargesOs: 2000000000n`.
Don't add `chargesOs` to `feeOs` again.

If the required fee breakdown is missing or partial, or a charge is unbounded
(for example, an IPFS add without a signed ceiling), automatic mode refuses
to broadcast under a finite cap and a callback receives `withinFeeCap: false`.
The reported total includes only known components in that case. Setting
`maxFee` to `null` or `Infinity` disables the check.

## Confirmation strategies (`confirm`)

```ts
// 1. auto (default): broadcast within maxFee
await demos.run.pay(to, amount)

// 2. manual: build + sign + confirm only, broadcast yourself later
const r = await demos.run.pay(to, amount, { confirm: "manual" })
console.log("runner total", r.feeDem, "DEM")
await demos.broadcast(r.validityData)

// 3. callback: decide per-transaction from the fee/validity snapshot
await demos.run.pay(to, amount, {
    confirm: (info) => {
        console.log(`runner total: ${info.feeDem} DEM`)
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
