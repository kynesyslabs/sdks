# Multichain and native transaction guide

Use this guide to connect a `Demos` client, keep nonces unique across concurrent sends, sign a native transaction for one chain id, and open or close the chain providers in `@kynesyslabs/demosdk`. It matches SDK `4.0.25` (`package.json:2`). Imports below are the package exports in `package.json:50-61` and `package.json:71`.

Line numbers are the SDK source on `main`.

## Connect to a Demos node

Create your own instance when this process sends from a key. `Demos.instance` and `Demos.start` share one object (`src/websdk/demosclass.ts:327-332`, `src/websdk/demosclass.ts:436-441`). Each instance has its own nonce counter (`src/websdk/demosclass.ts:263-269`). Two instances that sign with the same key do not see each other's reservations (`src/websdk/NonceManager.ts:19-20`).

1. Call `connect` with the node URL. The method GETs that URL. It stores the URL when the status is 200, and it sets `connected` after the GET returns (`src/websdk/demosclass.ts:351-376`). A failed GET throws (`src/websdk/demosclass.ts:346-351`).
2. When the URL changes, `connect` drops the cached fork status and calls `NonceManager.resetAll` (`src/websdk/demosclass.ts:360-369`). A second `connect` to the same string keeps the local nonce counter.
3. Pass the recovery phrase string to `connectWallet`. The checker requires canonical English BIP-39 text (`src/websdk/demosclass.ts:108-132`, `src/websdk/demosclass.ts:496-503`). A valid phrase is then hashed with SHA3-512 as that string (`src/websdk/demosclass.ts:501-522`). A `Uint8Array` of length 64 is the deprecated byte path and derives a different address (`src/websdk/demosclass.ts:459-463`, `src/websdk/demosclass.ts:488-492`).
4. `start` runs `connect`, then `connectWallet` when you pass a phrase (`src/websdk/demosclass.ts:404-413`).

`confirm`, `broadcast`, and `sign` go through `call` with an authenticated method. That path throws until a wallet is connected (`src/websdk/demosclass.ts:1679-1686`). `nodeCall` is the unauthenticated read path (`src/websdk/demosclass.ts:1679`, `src/websdk/demosclass.ts:1747-1748`).

```ts
import { Demos } from "@kynesyslabs/demosdk/websdk"

const demos = new Demos()
await demos.connect(rpcUrl)
await demos.connectWallet(mnemonic)
```

`disconnect` clears the URL, the wallet, the crypto instance, and every local nonce (`src/websdk/demosclass.ts:2844-2857`).

## Keep nonces unique

`getAddressNonce` returns the highest nonce the chain has included for that address, including `0` for a new account (`src/websdk/demosclass.ts:2084-2106`). The value to sign is that number plus one. `getNextNonce` returns the sum (`src/websdk/demosclass.ts:2293-2320`). Passing the confirmed nonce into a builder is an off-by-one the node rejects (`src/websdk/demosclass.ts:2302-2303`).

The node answer lags inclusion. Two builders that each read `getAddressNonce` compute the same next nonce, and the node rejects the second (`src/websdk/NonceManager.ts:6-11`). A bad reply throws. The method does not substitute `0` (`src/websdk/demosclass.ts:2112-2125`).

`NonceManager` keeps the next nonce per address. The first `reserve` for an address seeds from your `fetchNext` callback. Later reservations increment the local value. Reservations for one address run one after another (`src/websdk/NonceManager.ts:46-70`). A reset that lands during the seed fetch bumps an epoch, returns the fetched value, and does not cache it (`src/websdk/NonceManager.ts:59-66`). A rejected seed is removed from the queue so the next caller can try again (`src/websdk/NonceManager.ts:71-82`).

Turn the manager on for the instance:

```ts
demos.enableAutoNonce()
const first = await demos.pay(firstTo, 1_000_000_000n)
const second = await demos.pay(secondTo, 1_000_000_000n)
```

`enableAutoNonce` sets the flag the builders read (`src/websdk/demosclass.ts:2403-2405`). `Demos.pay` asks `resolveNonce` for a nonce, then signs. It does not broadcast (`src/websdk/demosclass.ts:642-650`, `src/websdk/DemosTransactions.ts:111-115`). With the flag on, the reserver checks fork status, then reserves `getAddressNonce(address) + 1` (`src/websdk/demosclass.ts:2450-2462`). `resolveNonce` uses an explicit `nonce` argument when you pass one, and does not tell the manager about it (`src/utils/index.ts:35-49`). Omit `nonce` while auto nonce is on. `1_000_000_000n` is one DEM in OS units (`src/denomination/constants.ts:18-25`).

`getAddressNonce` documents two node rules. With the `nonceEnforcement` upgrade, the node requires `confirmed + 1 + pending`. Without it, the node accepts a nonce above the confirmed value (`src/websdk/demosclass.ts:2088-2092`). The reserver seeds from the confirmed nonce on purpose, because a mempool count differs across RPCs (`src/websdk/demosclass.ts:2439-2446`).

Call `resetNonce(address)` after the node rejects a nonce, and after another client may have signed for that key (`src/websdk/demosclass.ts:2418-2431`, `src/websdk/NonceManager.ts:19-24`). `resetNonce()` with no address clears every address. `disableAutoNonce` turns the flag off and clears the same state (`src/websdk/demosclass.ts:2408-2410`). `seed` forces the next value. `peek` reads it (`src/websdk/NonceManager.ts:109-118`).

A reservation is consumed when `reserve` returns, which is while the transaction is built (`src/websdk/NonceManager.ts:68-69`). If that transaction never lands, the local counter is ahead of the chain. `resetNonce` is how you reseed (`src/websdk/NonceManager.ts:85-93`).

Auto nonce does not wait for inclusion. When the next step depends on the previous transaction being in a block, poll or use `payAndWait`.

`waitForNonce` polls `getAddressNonce` until the confirmed nonce is greater than or equal to `target` (`src/websdk/demosclass.ts:2367-2370`). After nonce `N` is included, the confirmed nonce is `N`, so pass `N`. The comment's example `lastSentNonce + 1` waits for a later nonce (`src/websdk/demosclass.ts:2335`). A single failed poll does not end the wait. The default budget is 60 seconds and the default pause is 500 milliseconds (`src/websdk/demosclass.ts:2351-2352`, `src/websdk/demosclass.ts:2372-2375`).

`payAndWait` signs, confirms, broadcasts, and polls (`src/websdk/demosclass.ts:709-725`).

Private transfers use a second counter. The key is `address:l2ps:subnetUid` (`src/websdk/demosclass.ts:150-152`). The reserver seeds from `getL2PSNonce + 1` (`src/websdk/demosclass.ts:2475-2484`). `resetNonce(address, l2psUid)` reseeds that counter only (`src/websdk/demosclass.ts:2427-2428`).

## Recover a broadcast whose acknowledgement was lost

Reads retry. A broadcast is sent once.

`_doPost` gives a non-broadcast POST four extra attempts on `ECONNRESET`, `ECONNREFUSED`, `ETIMEDOUT`, `ENOTFOUND`, and HTTP 502, 503, and 504 (`src/websdk/demosclass.ts:1376-1377`, `src/websdk/demosclass.ts:1390-1396`). The pause starts at 250 milliseconds, doubles, and stops at 8 seconds. A `Retry-After` header replaces that pause for the attempt (`src/websdk/demosclass.ts:1497-1516`). HTTP 4xx is not in the retry set (`src/websdk/demosclass.ts:1338-1339`). `rpcCall` can retry a non-200 RPC result, and it skips that loop for a broadcast (`src/websdk/demosclass.ts:1618-1626`).

A broadcast is the `execute` method whose `extra` is `broadcastTx` (`src/websdk/demosclass.ts:135-140`). For that request `maxRetries` is 0 (`src/websdk/demosclass.ts:1376-1377`). The browser path uses `fetch` and refuses redirects, so a 307 or 308 cannot submit the same body again (`src/websdk/demosclass.ts:1427-1435`).

Each attempt has a 120 second deadline (`src/websdk/demosclass.ts:249`, `src/websdk/demosclass.ts:1382-1386`). A missed deadline fails with `ECONNABORTED` and is not retried (`src/websdk/demosclass.ts:1345-1348`). The reply cap is 512 MiB (`src/websdk/demosclass.ts:260`). A broadcast that hits the deadline can still be in flight on the node (`src/websdk/demosclass.ts:244-247`).

On a broadcast failure, `_doPost` chooses the error class:

- `ECONNREFUSED`, `ENOTFOUND`, and `EAI_AGAIN` throw `TransportError`. HTTP 400 through 499, except 408, does too (`src/websdk/demosclass.ts:1536-1555`).
- Any other broadcast failure throws `BroadcastOutcomeUnknownError` with the transaction hash (`src/websdk/demosclass.ts:1533-1549`, `src/websdk/TransportError.ts:24-31`). That includes `ECONNRESET`, `ETIMEDOUT`, `ECONNABORTED`, HTTP 408, HTTP 5xx, and a body that is not a valid acknowledgement (`src/websdk/demosclass.ts:1456-1463`).

`call` catches both classes and returns `{ result: 500, response: error, require_reply: false, extra: null }` (`src/websdk/demosclass.ts:1704-1733`). `broadcast` tries to `JSON.parse` `response`. An error object fails that parse, so you get the envelope unchanged (`src/websdk/DemosTransactions.ts:438-444`, `src/websdk/DemosTransactions.ts:469-483`).

```ts
import {
	BroadcastOutcomeUnknownError,
	TransportError,
} from "@kynesyslabs/demosdk/websdk"

const ack = await demos.broadcast(validity)
if (ack.result === 500) {
	const error = ack.response
	if (error instanceof BroadcastOutcomeUnknownError) {
		await demos.nodeCall("getTransactionStatus", { hash: error.txHash })
	} else if (error instanceof TransportError) {
		const code = (error.cause as { code?: string } | undefined)?.code
		void code
	}
}
```

Branch on the class.

- `BroadcastOutcomeUnknownError` means the node may already have the transaction. Read `txHash` and call `nodeCall("getTransactionStatus", { hash })` before you build another one (`src/websdk/DemosTransactions.ts:599-603`). Leave the nonce manager in place until that status returns. `resetNonce` while the first transaction is still pending hands the same nonce out again.
- `TransportError` with `cause.code` of `ECONNREFUSED`, `ENOTFOUND`, or `EAI_AGAIN` is the definitely-unsent list (`src/websdk/demosclass.ts:1536-1540`). Submit the same signed transaction again.
- A 4xx `TransportError` is a refusal from the node. Read `cause.response` before you change the transaction and sign again.

`broadcastAndWait` polls `getTransactionStatus` until `included` or `failed`. The default budget is 60 seconds (`src/websdk/DemosTransactions.ts:519-533`, `src/websdk/DemosTransactions.ts:627-645`). A transport failure during the poll continues the loop (`src/websdk/DemosTransactions.ts:611-619`). The timeout throws `BroadcastTimeoutError` and keeps the hash (`src/websdk/DemosTransactions.ts:641-645`).

`failFastOnBroadcastError` looks for `result === 500` and a `code` on the `response` object itself (`src/websdk/DemosTransactions.ts:554-568`). The object stored there is a `TransportError` or a `BroadcastOutcomeUnknownError`. The socket code is on `cause`, and neither class sets `code` (`src/websdk/TransportError.ts:10-31`). The flag therefore does not throw for these envelopes. HTTP 5xx is outside `NO_SERVER_CONTACT_CODES` as well (`src/websdk/DemosTransactions.ts:30-38`). Inspect `ack.response` yourself, as in the sample above.

`confirm` throws when `response.data.valid` is missing or false, and it includes the node message (`src/websdk/DemosTransactions.ts:426-433`). Do not broadcast that return value. `broadcast` repeats the same check (`src/websdk/DemosTransactions.ts:454-459`).

## Sign a native transaction for one chain id

Call `demos.sign`. It refuses to run without a keypair (`src/websdk/demosclass.ts:914-915`). An explicit `options.nonce` replaces `content.nonce` after `assertValidNonce` (`src/websdk/demosclass.ts:916-918`). A missing timestamp becomes `Date.now()` (`src/websdk/demosclass.ts:919-921`). `from` becomes the connected public key (`src/websdk/demosclass.ts:923-926`).

`identity`, `crosschainOperation`, `web2Request`, and `nativeBridge` must use the same `from_ed25519_address` and `to` (`src/websdk/demosclass.ts:937-951`). A normal `to` must be `0x` plus 64 hex characters. A storage-program transaction must use `stor-` plus 40 hex characters, and that form is rejected for every other type (`src/websdk/demosclass.ts:954-983`).

`sign` then sets fees, writes `reference_block` from `getLastBlockNumber`, and hashes the canonical content (`src/websdk/demosclass.ts:1029-1043`). A head that is not a non-negative safe integer throws, and nothing is signed (`src/websdk/demosclass.ts:1920-1927`).

The signed bytes depend on the node's `signatureDomain` fork:

- The fork is inactive. The signature covers the bare hash (`src/websdk/utils/txSignaturePreimage.ts:38-39`).
- The fork is active. The signature covers `demos-tx:v1:<chainId>:<hash>` (`src/websdk/utils/txSignaturePreimage.ts:22`, `src/websdk/utils/txSignaturePreimage.ts:41`). `chainId` is `getNetworkInfo().chainId` when that field is a number, and `0` otherwise (`src/websdk/demosclass.ts:2764-2772`).

`demos.sign` loads both flags from the cache (`src/websdk/demosclass.ts:1054-1062`, `src/websdk/demosclass.ts:2744-2747`). You pin the chain by connecting to the node that reports it. Compare `getNetworkInfo().chainId` with the id you mean to sign before you broadcast.

The cache keeps an answer whose forks are all active for the life of the instance. An answer that still has a pending fork expires after 30 seconds (`src/websdk/demosclass.ts:233-238`, `src/websdk/demosclass.ts:2592-2595`, `src/websdk/demosclass.ts:2710-2722`). A failed refresh keeps the last good answer for that URL, so a post-fork client does not fall back to the legacy preimage (`src/websdk/demosclass.ts:2676-2687`). A node that has never answered makes `sign` throw `NetworkInfoUnavailableError` before it signs (`src/websdk/demosclass.ts:2731-2733`, `src/denomination/networkInfo.ts:128-138`). Switching `rpc_url` drops the cache (`src/websdk/demosclass.ts:360-366`, `src/websdk/demosclass.ts:2620-2629`).

A `number` amount is a DEM amount. A `bigint` amount is an OS amount. On a pre-fork node, a `bigint` that is not a whole number of DEM throws `SubDemPrecisionError` (`src/websdk/demosclass.ts:2799-2807`). `pay` runs that check (`src/websdk/demosclass.ts:647-649`).

`DemosTransactions.sign` is the deprecated signer. It has no node to ask, so it always hashes the pre-fork content (`src/websdk/DemosTransactions.ts:277-288`, `src/websdk/DemosTransactions.ts:336-342`). It applies the domain preimage only when `options.chainId` is a number. Omit `chainId` and the signature covers the bare hash (`src/websdk/DemosTransactions.ts:350-357`). You must pass `referenceBlock` from `getLastBlockNumber`. A missing or negative height throws (`src/websdk/DemosTransactions.ts:311-316`). A node that has activated `signatureDomain` rejects a signature from this path unless you passed the chain id the node expects (`src/websdk/DemosTransactions.ts:283-288`).

`signMessage` refuses a message that is already a transaction preimage, unless you pass `{ raw: true }` (`src/websdk/demosclass.ts:1138-1148`). For a message another party chose, pass `{ personal: true }` (`src/websdk/demosclass.ts:1089-1102`).

### Bridge helpers that also take a chain id

`NativeBridgeMethods.validateChain` accepts an EVM chain only from `supportedEVMChains` (`eth`, `polygon`, `bsc`, `arbitrum`, `optimism`, `avalanche`, `base`) and a non-EVM chain only from `supportedNonEVMChains`, which contains `SOLANA` (`src/bridge/nativeBridge.ts:26-48`, `src/bridge/nativeBridgeTypes.ts:100-110`). `generateOperation` runs that check for the origin and the destination (`src/bridge/nativeBridge.ts:67-69`).

`generateAtomicDepositAndBridge` signs a JSON message that includes `originChain: chainId.toString()` and a numeric `chainId`, plus `contractAddress` (`src/bridge/nativeBridge.ts:393-405`, `src/bridge/nativeBridge.ts:484-488`). Pass both yourself. The parameter defaults are chain id `11155111` and contract address `"0x..."` (`src/bridge/nativeBridge.ts:477-479`). `generateCompleteGaslessBridge` builds the chain key suffix from `process.env.NODE_ENV`: `mainnet` when that variable is `production`, and `sepolia` otherwise (`src/bridge/nativeBridge.ts:342-345`).

`generateOperationTx` asks `resolveNonce` for `getAddressNonce(demoAddress) + 1` and does not pass the auto-nonce reserver (`src/bridge/nativeBridge.ts:113-116`). It sets `to` and `from` to `originAddress`, and `from_ed25519_address` to `demoAddress` (`src/bridge/nativeBridge.ts:109-111`). `demos.sign` then requires those last two strings to be equal for type `nativeBridge` (`src/websdk/demosclass.ts:937-951`). For a normal bridge they differ, so `sign` throws inside `generateOperationTx` (`src/bridge/nativeBridge.ts:152-153`). The amount on that transaction is `0` (`src/bridge/nativeBridge.ts:131`).

## Open, check, and close a chain provider

`Chain.create(rpcUrl)` constructs the class, calls `setRpc`, and awaits `connect` (`src/multichain/core/types/defaultChain.ts:69-78`). It prints the URL (`src/multichain/core/types/defaultChain.ts:76`). `toJSON` leaves `rpc_url` out because provider URLs often carry an API key (`src/multichain/core/types/defaultChain.ts:36-38`). Keep keys out of the URL you pass to `create`.

`connect` on these classes returns a boolean. A failed probe sets `connected` to false and returns that boolean. `required` throws `Error` whose message starts with `[REQUIRED]` for any falsy value, including `0` and `""` (`src/multichain/core/utils.ts:9-21`).

`disconnect` calls `resetInstance`, which clears `provider`, `wallet`, `signer`, and `connected`, and leaves `rpc_url` set (`src/multichain/core/types/defaultChain.ts:87-91`, `src/multichain/core/types/defaultChain.ts:136-139`). The base `setRpc` only writes `rpc_url` (`src/multichain/core/types/defaultChain.ts:60-62`). A chain whose `connect` uses `this.provider` needs its own `setRpc` again, or a new instance, before the next `connect`.

Amount units differ. Passing the wrong unit moves a different quantity.

| Chain | `preparePay` amount | Source |
| --- | --- | --- |
| EVM | ether, via `parseEther` | `src/multichain/core/evm.ts:298` |
| Solana | SOL, converted to lamports | `src/multichain/core/solana.ts:244-252` |
| Bitcoin | satoshis, compared with UTXO values | `src/multichain/core/btc.ts:326-327`, `src/multichain/core/btc.ts:391-394` |
| NEAR | NEAR, via `parseNearAmount` | `src/multichain/core/near.ts:129-130` |
| TON | TON, via `toNano` | `src/multichain/core/ton.ts:191` |
| MultiversX | EGLD, via `egldFromAmount` | `src/multichain/core/multiversx.ts:227` |
| Aptos | octas, passed through to `0x1::coin::transfer` | `src/multichain/core/aptos.ts:319-333` |
| XRPL | XRP, via `xrpToDrops` | `src/multichain/core/xrp.ts:224` |
| IBC | integer amount of `options.denom`, unchanged | `src/multichain/core/ibc.ts:187-190` |

### EVM

```ts
import { EVM } from "@kynesyslabs/demosdk/xmcore/evm"

const evm = await EVM.create(rpcUrl)
if (!evm.connected || evm.chainId !== expectedChainId) {
	throw new Error("unexpected EVM chain")
}
await evm.connectWallet(privateKeyOrMnemonic)
```

`connect` may receive a `chainId`, and a truthy value is stored. A successful `getNetwork` then replaces `this.chainId` with the RPC's id (`src/multichain/core/evm.ts:146-158`). `0` never enters the first assignment (`src/multichain/core/evm.ts:147`). `connected` is true when that id is greater than `0` (`src/multichain/core/evm.ts:158`). Read `evm.chainId` after `connect` and compare it with the id you intend to sign. `prepareBaseTxWithType` writes `this.chainId` onto the transaction (`src/multichain/core/evm.ts:319-321`).

`isEIP1559: false` does not clear the flag, because the assignment is behind `if (isEIP1559)` (`src/multichain/core/evm.ts:151-153`). Type 2 is also selected when `getFeeData` returns `maxFeePerGas` (`src/multichain/core/evm.ts:317`, `src/multichain/core/evm.ts:324-327`).

`connectWallet` trims the string. A value that contains a space must be a BIP-39 mnemonic and is derived at `m/44'/60'/0'/0/{accountIndex}` (`src/multichain/core/evm.ts:176-196`). Any other string is a hex private key (`src/multichain/core/evm.ts:197-202`). An invalid mnemonic throws `Invalid mnemonic phrase` (`src/multichain/core/evm.ts:183-185`). With no RPC URL, the wallet is built with a null provider and a warning is logged (`src/multichain/core/evm.ts:170-173`).

`isAddress` checks the recipient (`src/multichain/core/evm.ts:357-358`). `signTransactions` reads `getTransactionCount` once, assigns that nonce, and increments it for each item in the batch before `signTransaction` awaits (`src/multichain/core/evm.ts:258-270`). A second overlapping batch reads the same count. The count is the confirmed count from the provider.

`disconnect` nulls the provider. Call `setRpc` before the next `connect`. `setRpc` builds a new `JsonRpcProvider` (`src/multichain/core/evm.ts:131-135`).

### Solana

```ts
import { SOLANA } from "@kynesyslabs/demosdk/xmcore/solana"

const solana = await SOLANA.create(rpcUrl)
if (!solana.connected) {
	throw new Error("Solana RPC did not return a feature set")
}
await solana.connectWallet(base58SecretOrMnemonic)
```

`connect` sets `connected` when `getVersion()["feature-set"]` is an integer (`src/multichain/core/solana.ts:82-90`). `connectWallet` treats a string that contains a space as a mnemonic and derives `m/44'/501'/{accountIndex}'/0'` (`src/multichain/core/solana.ts:108-123`). Any other string is decoded as a base58 secret key (`src/multichain/core/solana.ts:126-129`). An invalid mnemonic fails inside `mnemonicToSeedSync`.

`preparePays` takes one recent blockhash for the whole batch (`src/multichain/core/solana.ts:241`). The amount is SOL. The lamport product must be an integer inside the u64 range, or the method throws `RangeError` (`src/multichain/core/solana.ts:244-252`).

`signTransactions` calls `tx.sign` and returns `tx.serialize()` (`src/multichain/core/solana.ts:207-210`). It does not submit the transaction. The comment above `signTransaction` says the transaction is signed and sent together (`src/multichain/core/solana.ts:184-186`). The return value is the serialized transaction.

The class does not override `disconnect`. The commented method is inactive (`src/multichain/core/solana.ts:93-96`). After `disconnect`, call `setRpc` so `connect` has a `Connection` again (`src/multichain/core/solana.ts:75-79`).

### Bitcoin

```ts
import { BTC } from "@kynesyslabs/demosdk/xmcore/btc"

const btc = await BTC.create(apiUrl, BTC.networks.testnet)
if (!btc.connected) {
	throw new Error("Bitcoin API did not return a tip height")
}
await btc.connectWallet(wifOrMnemonic)
```

Pass the network. `new BTC(url)` defaults to testnet (`src/multichain/core/btc.ts:24`, `src/multichain/core/btc.ts:41-44`). `BTC.create` infers the network from the URL when you omit it. A null or empty URL becomes mainnet (`src/multichain/core/btc.ts:57-60`). A URL whose lowercase form contains `test` becomes testnet (`src/multichain/core/btc.ts:62-64`, `src/multichain/core/btc.ts:75`).

`connect` GETs `/blocks/tip/height` on a Blockstream-style API (`src/multichain/core/btc.ts:84-98`). `getApiUrl` strips one trailing `/api` and appends `/api` (`src/multichain/core/btc.ts:194-196`). Pass a Blockstream-style explorer HTTP API.

`connectWallet` accepts a 12 or 24 word mnemonic that `bip39` accepts, and derives `m/84'/0'/0'/0/0` on `this.network` (`src/multichain/core/btc.ts:157-172`). Any other string is a WIF for that same network (`src/multichain/core/btc.ts:173-176`). A network mismatch throws `Failed to connect wallet: ...` (`src/multichain/core/btc.ts:184-186`). Change addresses use `m/84'/1'/0'/1/{index}` (`src/multichain/core/btc.ts:130`). That coin type differs from the receive path.

The amount is a satoshi count. `Number(amount)` must be finite and greater than `0`, or the method throws `Incorrect amount` (`src/multichain/core/btc.ts:326-328`). An empty UTXO set throws `No UTXOs available` (`src/multichain/core/btc.ts:330`). One `preparePays` call removes spent outpoints from the local list before the next payment (`src/multichain/core/btc.ts:304-310`). The default fee rate is 1 sat per vbyte (`src/multichain/core/btc.ts:21`). The third argument of `preparePay` overrides it (`src/multichain/core/btc.ts:266-275`).

`disconnect` sets `provider` to null. `connect` still has `rpc_url`, and it builds the probe from `provider`, so the probe throws and `connect` returns false (`src/multichain/core/btc.ts:84-98`). `setRpc` does not restore `provider`. Construct a new `BTC` after `disconnect`.

### NEAR

```ts
import { NEAR } from "@kynesyslabs/demosdk/xmcore/near"

const near = new NEAR(rpcUrl, "testnet")
const ok = await near.connect()
if (!ok) {
	throw new Error("NEAR status probe failed")
}
await near.connectWallet(mnemonic, {
	accountId,
	networkId: "testnet",
})
```

The constructor default `networkId` is `testnet` (`src/multichain/core/near.ts:44-49`). `setRpc(url)` also defaults `networkId` to `testnet` and rebuilds the client (`src/multichain/core/near.ts:65-71`). Pass the network id on every `setRpc` call that should keep a different network.

`connect` reads `provider.connection.provider.status()` (`src/multichain/core/near.ts:74-83`). `connectWallet` requires `options.accountId` (`src/multichain/core/near.ts:106`). It always runs the string through `mnemonicToSeedSync` and derives `m/44'/397'/0'` (`src/multichain/core/near.ts:33`, `src/multichain/core/near.ts:108-112`). The argument is a mnemonic. `options.networkId` is assigned even when it is missing, which replaces the constructor value (`src/multichain/core/near.ts:114`). Pass `networkId` in the options.

`signTransactions` loads the access-key nonce and throws when that value is falsy (`src/multichain/core/near.ts:156-164`). A nonce of `0` is falsy, so a fresh key fails this check. When the nonce is a positive number, the first transaction in the batch is signed with that nonce plus one, and each later transaction uses the next integer (`src/multichain/core/near.ts:173-174`). A missing amount throws `NEAR transfer amount is required` (`src/multichain/core/near.ts:129-130`).

`disconnect` clears `provider`. Call `setRpc(url, networkId)` before the next `connect`.

### TON

```ts
import { TON } from "@kynesyslabs/demosdk/xmcore/ton"

const ton = new TON(endpoint)
ton.setApiKey(apiKey)
const ok = await ton.connect()
if (!ok) {
	throw new Error("TON masterchain probe failed")
}
await ton.connectWallet(mnemonic)
```

Set the API key before `connect` when the endpoint requires one. `setApiKey` stores the key and, if `rpc_url` is already set, builds a new `TonClient` (`src/multichain/core/ton.ts:40-46`). `connect` requires `getMasterchainInfo` to return a truthy value (`src/multichain/core/ton.ts:48-56`).

`connectWallet` splits on whitespace and requires 24 words (`src/multichain/core/ton.ts:59-65`). `mnemonicValidate` must accept them (`src/multichain/core/ton.ts:67-70`). The wallet is `WalletContractV5R1` on workchain `0` (`src/multichain/core/ton.ts:75-78`). `getAddress` returns the url-safe, non-bounceable form (`src/multichain/core/ton.ts:89-90`).

`preparePays` reads `getSeqno` once and increments it for each payment (`src/multichain/core/ton.ts:181-198`). Each message uses `bounce: true` (`src/multichain/core/ton.ts:193`). A transfer to an address that is not deployed bounces. The override signer is `mnemonicToPrivateKey(options.privateKey.split(" "))` (`src/multichain/core/ton.ts:177-178`). Repeated spaces stay in that split. `connectWallet` splits on `/\s+/` (`src/multichain/core/ton.ts:60`).

Send with `preparePay` or `preparePays`. `signTransactions` signs `txs[0].hash()` for every cell (`src/multichain/core/ton.ts:134-144`). The comment there says `preparePay` is the path that signs.

`disconnect` nulls the client. Call `setRpc` before the next `connect` (`src/multichain/core/ton.ts:31-37`).

### MultiversX

```ts
import { MULTIVERSX } from "@kynesyslabs/demosdk/xmcore/multiversx"

const egld = new MULTIVERSX(apiUrl)
const ok = await egld.connect()
if (!ok) {
	throw new Error("MultiversX network config probe failed")
}
await egld.connectWallet(hexPrivateKey)
```

`connect` requires a provider, reads `ChainID`, and sets `connected` from that string (`src/multichain/core/multiversx.ts:43-55`). Call it before `preparePays`. The transfer factory writes `this.chainId` into `chainID` (`src/multichain/core/multiversx.ts:231-236`). An empty `ChainID` leaves `connected` false (`src/multichain/core/multiversx.ts:49`).

`connectWallet` treats a 64 character hex string as a raw secret (`src/multichain/core/multiversx.ts:73-78`). Every other string is parsed as a JSON key file (`src/multichain/core/multiversx.ts:58-67`, `src/multichain/core/multiversx.ts:79-83`). A mnemonic is neither, and the key-file parse throws `Failed to load the wallet. Invalid KeyFile!` (`src/multichain/core/multiversx.ts:61-64`). The password defaults to an empty string (`src/multichain/core/multiversx.ts:81-83`).

`addTxNonces` copies the account nonce onto each transaction, then increments (`src/multichain/core/multiversx.ts:160-179`). `getEmptyTransaction` throws `Method not implemented.` (`src/multichain/core/multiversx.ts:243-245`).

`disconnect` nulls `provider`. `connect` then throws `[REQUIRED] Provider not connected` (`src/multichain/core/multiversx.ts:44`). Call `setRPC` before the next `connect` (`src/multichain/core/multiversx.ts:38-41`). The method name is `setRPC`.

### Aptos

```ts
import { Network } from "@aptos-labs/ts-sdk"
import { APTOS } from "@kynesyslabs/demosdk/xmcore/aptos"

const aptos = new APTOS(fullnodeUrl, Network.TESTNET)
const ok = await aptos.connect()
if (!ok) {
	throw new Error("Aptos ledger probe failed")
}
await aptos.connectWallet(hexPrivateKey)
```

The constructor default network is `Network.DEVNET` even when you pass a fullnode URL (`src/multichain/core/aptos.ts:116-128`). Pass `Network.MAINNET` or `Network.TESTNET` for those networks, or call `setNetwork` (`src/multichain/core/aptos.ts:150-158`). `connect` succeeds when `getLedgerInfo` resolves (`src/multichain/core/aptos.ts:166-176`).

`connectWallet` requires a private key and builds an `Ed25519PrivateKey` (`src/multichain/core/aptos.ts:184-197`). A failure throws `Failed to connect wallet: ...` (`src/multichain/core/aptos.ts:195-197`). The same key is stored on `account` and on `wallet` (`src/multichain/core/aptos.ts:192-193`).

`preparePay` sends `amount` through as the coin argument. The parameter is octas (`src/multichain/core/aptos.ts:319-333`). `preparePays` signs one payment before it builds the next (`src/multichain/core/aptos.ts:356-358`). `getBalance` returns the octas string from `getAPTBalanceDirect` (`src/multichain/core/aptos.ts:246-247`).

`preparePay` checks `this.account` (`src/multichain/core/aptos.ts:324`). `disconnect` clears `wallet` and `provider` through `resetInstance`, and it leaves `account` and `this.aptos` in place (`src/multichain/core/types/defaultChain.ts:87-91`, `src/multichain/core/aptos.ts:166-170`). Discard the instance when you are done with the key. A later `connect` still calls `this.aptos.getLedgerInfo()` (`src/multichain/core/aptos.ts:169`).

### XRPL

```ts
import { XRPL } from "@kynesyslabs/demosdk/xmcore/xrpl"

const xrpl = new XRPL(rpcUrl)
const ok = await xrpl.connect(false)
if (!ok) {
	throw new Error("XRPL websocket did not connect")
}
await xrpl.connectWallet(seed)
```

Pass `false` when you need `disconnect` to stay down. The default `with_reconnect` is `true` (`src/multichain/core/xrp.ts:58`). That path registers a `disconnected` listener that calls the connect helper again (`src/multichain/core/xrp.ts:88-97`). `disconnect` calls `provider.disconnect()`, which emits that event, and then clears the fields (`src/multichain/core/xrp.ts:251-255`). Every `connect` adds another `connected`, `disconnected`, and `error` listener (`src/multichain/core/xrp.ts:81-104`). Call `connect` once on a client.

The helper tries `provider.connect` up to three times (`src/multichain/core/xrp.ts:60-78`). A true return means the first attempt opened the socket (`src/multichain/core/xrp.ts:63-66`, `src/multichain/core/xrp.ts:107-108`). A later attempt can open the socket and still produce a false return, because the recursive result is discarded (`src/multichain/core/xrp.ts:74-78`). The `connected` event may set `this.connected` to true, and the assignment of the helper's return value then overwrites it (`src/multichain/core/xrp.ts:81-84`).

`connectWallet` calls `Wallet.fromSeed` (`src/multichain/core/xrp.ts:114-116`). The argument is a family seed.

`signTransactions` reads `account_data.Sequence` at ledger index `current` (`src/multichain/core/xrp.ts:18-31`) and assigns that sequence, then increments, for each transaction in the batch (`src/multichain/core/xrp.ts:190-201`). Two overlapping `preparePays` calls can read the same sequence. `getBalance` defaults to `getBalances` and casts the result to `string` (`src/multichain/core/xrp.ts:127-135`). Pass `false` when you want `getXrpBalance`.

`disconnect` needs a live `provider`. After it runs, call `setRpc` before the next `connect` (`src/multichain/core/xrp.ts:51-56`).

### IBC

```ts
import { IBC } from "@kynesyslabs/demosdk/xmcore/ibc"

const ibc = new IBC("")
const ok = await ibc.connect(rpcUrl)
if (!ok) {
	throw new Error("IBC chain id probe failed")
}
await ibc.connectWallet(mnemonicOrHex, {
	prefix: "cosmos",
	gasPrice: "0.025uatom",
})
```

Construct with an empty URL, then `await connect(rpcUrl)`. `setRpc` is async and opens a `StargateClient` (`src/multichain/core/ibc.ts:44-46`). `DefaultChain.create` calls `setRpc` without awaiting it (`src/multichain/core/types/defaultChain.ts:75-78`). `connect` stores `getChainId()` on `this.chainId` (`src/multichain/core/ibc.ts:50-66`). That id is a string.

`connectWallet` requires `prefix` and `gasPrice` (`src/multichain/core/ibc.ts:70-71`). A single token is decoded as hex and passed to `DirectSecp256k1Wallet.fromKey` (`src/multichain/core/ibc.ts:77-86`). A phrase with spaces goes to `DirectSecp256k1HdWallet.fromMnemonic` (`src/multichain/core/ibc.ts:87-93`). The account list must contain an address with that prefix, or the method throws `No account found for prefix: ...` (`src/multichain/core/ibc.ts:97-106`). The signer then replaces `chainId` with `wallet.getChainId()` (`src/multichain/core/ibc.ts:114-119`).

`options.multiplier` is not copied onto the instance. Fee estimation uses `this.multiplier`, which starts at `2.0` (`src/multichain/core/ibc.ts:37`, `src/multichain/core/ibc.ts:270`). Assign `ibc.multiplier` before `preparePays` when you want a different factor. `signTransactions` throws `Fee not set for tx` when `tx.fee` is null, and `Account ... not found` when the account query is empty (`src/multichain/core/ibc.ts:292-309`). It writes `this.chainId` into the signer info and increments `account.sequence` across the batch (`src/multichain/core/ibc.ts:296-313`). `getBalance` requires `options.denom` (`src/multichain/core/ibc.ts:134-138`). `ibcSend` throws `Method not implemented` (`src/multichain/core/ibc.ts:341-345`).

`disconnect` clears the local fields, including `address` and `gasPrice`, and does not close the `StargateClient` (`src/multichain/core/ibc.ts:333-337`). It also leaves `chainId` set. Discard the instance so the previous socket can be collected.

## Handle the error you got

Match the object you caught, then take one action.

`getAddressNonce` throws `getAddressNonce: node returned no valid nonce ...` when the reply is not a non-negative integer (`src/websdk/demosclass.ts:2123-2125`). Retry the read. Do not sign with nonce `1` in its place.

`sign` throws `NetworkInfoUnavailableError` when this URL has never produced a usable `getNetworkInfo` (`src/websdk/demosclass.ts:2731-2733`). The message names the RPC URL (`src/denomination/networkInfo.ts:132-136`). Connect again, or connect to another node, and sign after `getNetworkInfo` returns forks. A later refresh failure keeps the previous answer and warns once (`src/websdk/demosclass.ts:2680-2686`).

`confirm` throws `[Confirm] Transaction is not valid: ...` (`src/websdk/DemosTransactions.ts:429-432`). Fix the transaction. Do not call `broadcast` with that result.

`broadcast` returns `result` 500. Follow the branch in [Recover a broadcast whose acknowledgement was lost](#recover-a-broadcast-whose-acknowledgement-was-lost). Submit again only for a definitely-unsent `TransportError`. For `BroadcastOutcomeUnknownError`, read `getTransactionStatus` first.

`broadcastAndWait` throws `BroadcastTimeoutError` with `txHash`, `lastSeenState`, and `elapsedMs` (`src/websdk/DemosTransactions.ts:641-645`). Poll `getTransactionStatus` again with that hash. The transaction can still be included after the SDK stopped waiting.

`waitForNonce` throws `waitForNonce: nonce for ... did not reach ...` and includes the last error or the last observed nonce (`src/websdk/demosclass.ts:2377-2384`). Raise `timeoutMs`, or stop and read `getAddressNonce` yourself.

A nonce rejection from the node means the local counter and the chain disagree. Call `resetNonce(address)` and build the transaction again (`src/websdk/demosclass.ts:2399-2401`). Do that after a definite rejection. Do it after an unknown broadcast only once status shows the original transaction is absent.

Chain `connect` returned `false`. The probe failed and the method caught it (`src/multichain/core/evm.ts:155-163`, `src/multichain/core/solana.ts:86-88`, `src/multichain/core/btc.ts:94-97`, `src/multichain/core/near.ts:78-80`, `src/multichain/core/ton.ts:52-54`, `src/multichain/core/multiversx.ts:51-55`, `src/multichain/core/aptos.ts:172-175`, `src/multichain/core/ibc.ts:62-64`). Check the URL, then call the chain's `setRpc` or `setRPC` and `connect` again. For XRPL, a `false` return can follow a later successful attempt (`src/multichain/core/xrp.ts:74-78`).

`[REQUIRED] ...` comes from `required` (`src/multichain/core/utils.ts:16-17`). The usual cause is a missing wallet, provider, prefix, gas price, or account id. Connect that input before you retry the call. `0` and `""` take the same path.

Wallet constructors wrap their failure. Bitcoin and Aptos throw `Failed to connect wallet: ...` (`src/multichain/core/btc.ts:184-186`, `src/multichain/core/aptos.ts:195-197`). MultiversX throws `Failed to load the wallet. Invalid KeyFile!` for a non-hex string that is not a key file (`src/multichain/core/multiversx.ts:61-64`). TON throws `Invalid mnemonic: expected 24 words, got ...` or `Invalid TON mnemonic: validation failed` (`src/multichain/core/ton.ts:64-69`). EVM throws `Invalid mnemonic phrase` (`src/multichain/core/evm.ts:184`). NEAR throws from `required` when `accountId` is missing, and from the mnemonic decoder when the phrase is not a mnemonic (`src/multichain/core/near.ts:106-108`).
