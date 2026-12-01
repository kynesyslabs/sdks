# Migrating from `@kynesyslabs/demosdk` v2 to v3

The `osDenomination` fork moves Demos's on-chain accounting unit from
human-readable DEM (`number`) to indivisible OS (`bigint`/decimal
string) — `1 DEM = 10^9 OS`. The SDK follows: every amount, balance, and
fee field that touches the wire or carries a token quantity is now
expressed in OS, internally as `bigint` and on-the-wire as a canonical
decimal string when the connected node is post-fork.

This guide walks the breaking changes and the code-level patterns that
replace them. The companion spec is in
`decimal_planning/SPEC_P4.md`.

## TL;DR

- **Pass `bigint` (OS) to public APIs.** The published SDK v4.0.23 also
  accepts legacy `number` (DEM) inputs and converts them to OS.
- **Read `bigint` (OS) from public APIs.** `getAddressInfo(...).balance`
  is `bigint` in OS. Use `denomination.osToDem(balance)` for display.
- **Sub-DEM precision is rejected against pre-fork nodes.** If your
  amount carries `OS % OS_PER_DEM !== 0`, the SDK throws
  `SubDemPrecisionError` before signing. Either round to whole DEM or
  upgrade the target node.
- **Fork detection is automatic.** On current main, signing requires a
  valid fork-status response for the connected RPC URL. A failed refresh
  can reuse the cached answer. With an empty cache, signing throws
  `denomination.NetworkInfoUnavailableError`.
- **Multi-chain (XM) amounts are unchanged.** Lamports (Solana), drops
  (XRP), octas (Aptos), wei (EVM) etc. stay in their chain-native
  units.

## The denomination

| Unit | Type             | When                                  |
|------|------------------|---------------------------------------|
| DEM  | `number`         | Human-readable display only           |
| OS   | `bigint`         | SDK-internal arithmetic               |
| OS   | `string`         | Wire format (post-fork)               |
| DEM  | `number`         | Wire format (pre-fork legacy)         |

`1 DEM = 1_000_000_000 OS`. Conversion helpers:

```ts
import { denomination } from "@kynesyslabs/demosdk"

denomination.demToOs(100)              // 100_000_000_000n
denomination.demToOs("1.5")            // 1_500_000_000n
denomination.demToOs("0.000000001")    // 1n  (one OS, the smallest unit)

denomination.osToDem(100_000_000_000n) // "100.0"
denomination.osToDem(1n)               // "0.000000001"

denomination.toOsString(1_500_000_000n)  // "1500000000"  (canonical wire)
denomination.parseOsString("1500000000") // 1_500_000_000n

denomination.formatDem(1_500_000_000n) // "1.5 DEM"
```

## Breaking changes

### `Demos.transfer` / `Demos.pay`

```ts
// v2
await demos.transfer("0x...", 100)            // 100 DEM
await demos.pay("0x...", 100)

// v3 (preferred)
import { denomination } from "@kynesyslabs/demosdk"
await demos.transfer("0x...", denomination.demToOs(100))  // 100 DEM
await demos.transfer("0x...", denomination.demToOs("1.5")) // 1.5 DEM
await demos.transfer("0x...", 1_500_000_000n)              // raw OS

// Legacy DEM-number input remains supported and converts to OS.
await demos.transfer("0x...", 100)            // 100 DEM (treated as DEM)
```

### `Demos.getAddressInfo(addr).balance`

```ts
// v2
const info = await demos.getAddressInfo(addr)
const balanceDem: number = Number(info.balance) // DEM, but typed bigint :/

// v3
const info = await demos.getAddressInfo(addr)
const balanceOs: bigint = info.balance              // OS bigint
const display: string = denomination.osToDem(balanceOs) // "1.5"
```

### `Wallet.transfer`

Identical bigint-OS rules; delegates to `Demos.pay` so it gets the
sub-DEM guard, the serializerGate, and the canonical native-send tx
shape for free.

```ts
// v2
await wallet.transfer(to, 100, demos)

// v3
import { denomination } from "@kynesyslabs/demosdk"
await wallet.transfer(to, denomination.demToOs(100), demos)
await wallet.transfer(to, 1_500_000_000n, demos)         // raw OS
await wallet.transfer(to, 100, demos)                     // legacy DEM input remains supported
```

### `EscrowTransaction.sendToIdentity`

```ts
// v2
const tx = await EscrowTransaction.sendToIdentity(
    demos, "twitter", "@bob", 100,
    { expiryDays: 30 },
)

// v3
import { denomination } from "@kynesyslabs/demosdk"
const tx = await EscrowTransaction.sendToIdentity(
    demos, "twitter", "@bob", denomination.demToOs(100),
    { expiryDays: 30 },
)
// Or: pass `1_500_000_000n` directly for raw OS.
```

### `IPFSCustomCharges` / `ValidityDataCustomCharges`

The DEM-suffixed field names are renamed to OS:

| v2                | v3                |
|-------------------|-------------------|
| `max_cost_dem`    | `max_cost_os`     |
| `actual_cost_dem` | `actual_cost_os`  |

Values stay as `string` (decimal OS). `IPFSOperations.quoteToCustomCharges`
auto-converts pre-fork DEM-string responses, so existing pre-P3 nodes
continue to work without consumer changes. Update field reads:

```ts
// v2
const charges = await demos.ipfs.createCustomCharges({...})
console.log(charges.max_cost_dem)

// v3
const charges = await demos.ipfs.createCustomCharges({...})
console.log(charges.max_cost_os)
```

### `TLSNotaryService.calculateStorageFee`

Returns a `bigint` in OS instead of a `number` in DEM.

```ts
// v2
const feeDem: number = tlsn.calculateStorageFee(proofSizeKB)

// v3
const feeOs: bigint = tlsn.calculateStorageFee(proofSizeKB)
const feeDemDisplay: string = denomination.osToDem(feeOs)
```

### D402 client/server `amount`

`number | string` accepted; `bigint` is the preferred internal carrier.
The wire on a post-fork node carries an OS decimal string; pre-fork
remains a JS number in DEM.

## Sub-DEM precision against pre-fork nodes

The pre-fork wire shape carries DEM as a JavaScript `number`; it cannot
preserve arbitrary integer OS amounts and their sub-DEM remainder. The
SDK throws `SubDemPrecisionError` rather than let a pre-fork node silently
truncate that remainder:

```ts
import { denomination } from "@kynesyslabs/demosdk"

try {
    await demos.transfer(to, 1_234_567_890n) // 1.234... DEM
} catch (err) {
    if (err instanceof denomination.SubDemPrecisionError) {
        // Either round to whole DEM, or upgrade the target node.
        // err.amountOs = 1_234_567_890n
        // err.subDemRemainderOs = 234_567_890n
    }
}
```

The error fires before any tx construction; nothing reaches the wire.

## Multi-chain (XM) amounts — unchanged

These remain in their chain-native smallest unit:

| Chain  | Field carrier            | Unit            |
|--------|--------------------------|-----------------|
| EVM    | `args[1]` / `value`      | wei (uint256)   |
| Solana | `SolNativeTransfer.amount` | lamports      |
| XRPL   | `preparePay(amount)`     | drops           |
| Aptos  | `fundFromFaucet(amount)` | octas           |
| TON    | chain-native             | nanotons        |
| Bridge | `BridgeOperation.amount` | stablecoin units|

Do **not** call `denomination.demToOs` on these. They are not DEM.

## Fork detection — automatic

A Demos instance caches the response to `getNetworkInfo` for its current
RPC URL. Switching URLs clears the cached answer. An answer with every
reported fork active stays valid. If a fork is pending, the next lookup
after 30 seconds refreshes the answer.

If a refresh fails, the SDK keeps the last valid answer for the connected
URL and waits 30 seconds before retrying on a subsequent lookup. When
there is no cached answer, the behavior depends on the SDK version:

- Published v4.0.23 assumed pre-fork wire format and logged a warning.
- On main since commit `ef12830`, signing throws
  `denomination.NetworkInfoUnavailableError`. Its `rpcUrl` identifies the
  endpoint. Once a lookup succeeds, the SDK can sign using the reported
  rules. A node that explicitly reports the denomination fork as pending
  still uses pre-fork rules, including the sub-DEM precision check.

## Internal carriers — what changed

If you have code that reaches into `tx.content.amount` / `transaction_fee.*`
/ `gcr_edits[]` directly (not via the public methods), note:

- `tx.content.amount`: now `number | string` statically; runtime
  carrier is bigint OS in the v3 SDK paths. The serializerGate
  normalises whichever shape it sees to the right wire format at hash
  time.
- `tx.content.transaction_fee.*`: same widening, same normalisation.
- `gcr_edits[].amount` (Balance + nested escrow): same.
- `tx.content.data` for native send: `args[1]` is the wire shape
  directly — number for pre-fork, OS string for post-fork. The SDK
  resolves this at construction time using the cached fork status.

## Storage program fee constant

`STORAGE_PROGRAM_CONSTANTS.FEE_PER_CHUNK` has been corrected from `1n`
(1 OS) to `OS_PER_DEM` (1 DEM = 1_000_000_000 OS). This was a
pre-existing 10^9× under-charging bug; the post-fork node will charge
the corrected fee.

## Version context and compatibility

The v3 migration introduced OS-bigint amounts. The published v4.0.23
declarations for `pay` and `transfer` still accept `number | bigint`.
A `number` represents DEM and a `bigint` represents OS. Callers upgrading
from v4.0.23 to current main should also account for the change to signing
when the connected node has never reported its fork status (described above).
