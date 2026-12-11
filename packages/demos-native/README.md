# `@demosnetwork/demos-native`

A dependency-minimal, Node ESM Demos client for native DEM transfers, L2PS
messaging, Storage Programs, public identity reads and DAHR requests. It exists
for services that must not install the full multichain
`@kynesyslabs/demosdk` dependency graph.

```ts
import { Demos } from "@demosnetwork/demos-native";
import { StorageProgram } from "@demosnetwork/demos-native/storage";
import { Identities } from "@demosnetwork/demos-native/identity-read";
import { L2PSMessagingPeer } from "@demosnetwork/demos-native/messaging";

const demos = new Demos();
await demos.connect(process.env.DEMOS_RPC!, {
  expectedChainId: Number(process.env.DEMOS_CHAIN_ID),
});
await demos.connectWallet(process.env.DEMOS_WALLET_MNEMONIC!);

const signed = await demos.transfer(recipient, 1_000_000_000n);
const validity = await demos.confirm(signed);
const broadcast = await demos.broadcast(validity);
if (broadcast.result !== 200) {
  throw new Error(`Broadcast not acknowledged (RPC result ${broadcast.result})`);
}
```

A 200 result acknowledges submission, not inclusion in a block. If the reply
is lost, the node may still have accepted the transfer. Reconcile its status
rather than automatically submitting it again.

The package intentionally supports only Demos Ed25519 authority. It does not
ship cross-chain adapters, Rubic, TLSNotary, PQC signers or the full
programmatic transaction facade. Importing a subpath requires no loader hook.

The `Demos` class preserves the DACS-used `demosdk` surface:

- RPC connection, authenticated calls and address/block/transaction reads;
- deterministic legacy wallet derivation and Ed25519 transaction signatures;
- native transfer preparation, confirmation and broadcast;
- Storage Program signing and authenticated readback;
- public and reverse identity lookups through `Identities`;
- DAHR create/start flow through `demos.web2.createDahr()`.

Each RPC request of a `Demos` client (`connect()`, calls,
`storagePrograms.read()`) and of the static `StorageProgram.getByAddress()`
and `StorageProgram.searchByName()` reads must finish within 120 s, response
body included, and a response body may be at most 64 MiB. Either bound fails
the request with an error naming the URL's origin and path (not its query
string or hash). Set them for a `Demos` client with
`new Demos({ rpcTimeoutMs, rpcMaxResponseBytes })`; `rpcTimeoutMs` may be 1 to
300 000 ms, because Node's `fetch` already fails a request after 300 s without
response headers. The static `StorageProgram` reads always use the defaults.

Nodes from v1.0.0-rc.14 serve finality and storage proof reads:
`getChainIdentity()`, `getFinalizedHead()`, `getBlockSegment(from, to)`,
`getValidatorSet(blockNumber)`, `getTransactionStatus(hash)`,
`getTransactionProof(hash)`, `getStorageProof(addresses, blockNumber?)` and
`getStorageProgramLimits()`. Each returns what the connected RPC claims; this
package does not check the signatures, hashes or Merkle paths in them, or the
shape of the answer. When the node refuses, they throw `NodeCallError` with the
node's `result` code, its `reason` (for example `no_result_commitment` for a
transaction whose result no block commits) and the response body. `nodeCall()`
keeps returning only the response body.

## Signing guards

- **Chain binding.** Once the node reports the `signatureDomain` fork active,
  a transaction signature covers `demos-tx:v1:<chainId>:<hash>` instead of the
  bare hash, so it is valid on that chain only. Pass
  `connect(rpc, { expectedChainId })` for any wallet that holds funds: signing
  then refuses when the node reports another chain id, when it reports the
  fork inactive (a bare-hash signature is valid on every chain without it), or
  when the fork is active without a non-negative integer chain id. A connect
  without `expectedChainId` clears an earlier pin. The second argument of
  `connect` may still be a bare `AbortSignal`. Every transaction this package
  signs (`transfer`, `sign`, `storagePrograms.sign`, the DAHR anchor) goes
  through this check.
- **Fork state refresh.** `getNetworkInfo()` keeps an answer naming
  `osDenomination` and `signatureDomain` active until reconnect. An answer
  that omits either or reports any fork not yet active is read again after
  30 s, so a long-lived client follows a fork activation. A failed re-read
  keeps the last answer.
- **Reflexive transactions.** `identity`, `web2Request`, `crosschainOperation`
  and `nativeBridge` transactions must be addressed to their sender; `sign()`
  refuses any other.
- **Key material.** The wallet key is held in a non-enumerable field, and
  `Demos` and `demos.crypto` serialise (`JSON.stringify`, `util.inspect`,
  `console.log`) as a summary without it. `crypto.getIdentity()` still returns
  the key pair on request.
- **DAHR headers.** `startProxy` refuses `Authorization`,
  `Proxy-Authorization`, `X-Api-Key`, `Api-Key`, `X-Auth-Token`,
  `X-Access-Token`, `X-Authorization`, `X-Session-Token`, `Cookie` and
  `Set-Cookie` in `options.headers` (any case) before anything is sent: the
  request is signed into a public transaction. Pass credentials through
  `options.authorization`. An explicit `options.nonce` of `startProxy` or
  `storagePrograms.sign` must be a non-negative safe integer.
- **Transport.** RPC requests do not follow redirects: a redirect fails the
  request, so a signed transaction and the wallet's auth headers never reach
  a host the caller did not choose. Only read-only `nodeCall` requests are
  retried (up to 4 attempts on HTTP 502, 503, 504 or a network error); a
  broadcast, confirmation, DAHR request or other call is sent once.
- **Storage queries.** `StorageProgram.getByAddress()` returns `null` only when
  the node confirms the program absent (result 200 with no body, or HTTP 404),
  and `searchByName()` returns `[]` only for a 200 answer. Any other result,
  such as 403 for a program the requester may not read, throws
  `StorageProgramQueryError` with the node's `result` code.

Amounts passed to `transfer()` are OS `bigint` values (1 DEM = 10^9 OS).
Transactions retain the current pre-/post-denomination-fork wire serializer and
property ordering. Callers remain responsible for durable nonce/effect
journaling and ambiguous-broadcast reconciliation.

The supported L2PS messaging entry point exposes the existing Demos messaging
server protocol without owning an agent key:

```ts
const peer = new L2PSMessagingPeer({
  serverUrl: process.env.DEMOS_L2PS_URL!,
  publicKey: demos.getAddress().slice(2),
  l2psUid: process.env.DEMOS_L2PS_UID!,
  signFn: (message) => demos.signMessage(message),
});

await peer.connect();
const history = await peer.history(remotePublicKey, { limit: 100 });
```

`signFn` is injected and receives only the exact Demos registration/history
proof string. The peer exposes send, paged history, inbound-message and
connection lifecycle operations. It transports caller-provided ciphertext as
opaque bytes and does not define a DACS channel signature or transcript
encryption format.

`demos.signMessage(message, options?)` signs `l2ps-im:` proofs and ordinary
UTF-8 strings as raw bytes, but refuses transaction signing preimages (a bare
64-hex hash, `demos-tx:v1:...` or `demos-l2ps:v1:...`) and `l2ps-settlement:`
authorizations unless the caller passes `{ raw: true }` explicitly.

## Release gates

The package is released only when a clean packed consumer passes
`npm install --engine-strict`, production audit, lock and physical CycloneDX
SBOM generation, dependency-deny inspection and native/storage/identity/DAHR
compatibility tests. The published tarball contains only `dist`, this README
and the MIT license.

Maintainers publish the exact reviewed version through the manual
`Publish Demos native` GitHub workflow. The workflow re-runs the complete
release contract, requires the committed version as an explicit confirmation,
and refuses to put a prerelease on the `latest` distribution tag.
