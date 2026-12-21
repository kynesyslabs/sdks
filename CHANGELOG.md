# Changelog

## Unreleased

_Nothing unreleased — `main` and npm `latest` are both 4.0.35._

## 4.0.35

### Security
- `Wallet.save`, `Cryptography.save` and `Cryptography.saveEncrypted` write
  key files owner-only (`0600`) whatever the umask or the old file's mode, via
  a flushed temp file renamed into place. They now refuse a target that is a
  symbolic link, not a regular file, owned by another user or read-only, and a
  directory the process cannot write to; previously such writes followed the
  link or kept the old permissions. On Windows the mode does not apply: keep
  key files in a directory only the current user can read.
  Callers that saved through a symlinked key path, over a file owned by
  another user (for example root in a container over a host user's file), into
  a directory they cannot write, or onto a single-file bind mount (the rename
  fails with EBUSY) now get an error: save to a regular file in a writable
  directory you own.
- Test suite: committed test wallets removed. Networked specs read their
  wallets from `DEMOS_TEST_*` environment variables
  (`src/tests/utils/testSecrets.ts`); offline specs use public BIP-39 vectors.
  `noCommittedSecrets.spec.ts` fails if a secret-looking literal returns (#404).
  Treat every wallet that was ever committed here as public: never fund or
  reuse it.

## 4.0.34

### Fixed
- TLSNotary: a proof attests one HTTP exchange. The request sends
  `Connection: close` so that it precedes hidden credential headers, and the
  SDK refuses reveal ranges a node would refuse (a hidden response value not
  bounded by its own revealed `Content-Length`, or in a response without a
  body) before notarising, asking for a new session (#402, #403).
- Exports `CONNECTION_CLOSE_SPELLINGS`, `withConnectionClose` and
  `twoExchangeRefusal`.

## 4.0.33

### Fixed
- Messaging requires the node's signed hello (#380).
- Multichain and vLEI: signers are bound to their network and the vLEI
  attester to its chain (#382).
- Whole-cost fee cap, unambiguous d402 memo, pinned messaging keys, IBC fee
  caps and a native sign guard (#383).

## 4.0.32

### Fixed
- `@demosnetwork/demos-native`: chain-bound signatures, a hidden private key,
  and header/transport guards; `signMessage` refuses transaction-signing
  preimages unless `raw`; resend only known reads and re-read the chain on
  every connect (#379).
- Messaging: strict proof fields, a checked `signFn` result, and no remote
  `ws:` for the legacy peer; the L2PS client refuses a plaintext remote server
  and ambiguous proof fields.
- ZK/L2PS: refuse the secret-free nullifier helper and signing for a subnet the
  transaction does not name; refuse a proof whose public signals are not the
  nullifier and context asked for.

## 4.0.31

### Fixed
- `DemosWebAuth` refuses protocol signing preimages in `sign`; verifies
  personal signatures and tests every refused form; a message the personal
  preimage refuses now verifies as a failure.

## 4.0.30

### Changed
- Multichain: bind signing to the named chain, cap fees, and refuse protocol
  preimages as personal messages (#377).
- `sign`: read the fee before reserving a nonce and refuse to guess the fee
  under `gasFeeSeparation`.
- Type public chain/RPC/web2/storage/transaction payloads; pin secp256k1 and
  follow-redirects (#361, #376).
- `MessageStatus` lists only the states the node sets.

### Removed
- The TEN chain integration (#362).

### Fixed
- ZK runs single-threaded in MV3 service workers too (#375).

## 4.0.29

### Fixed
- L2PS iv, messaging errors and registration, and compatibility fields
  (review of #352–#357).
- `NonceManager` seed race and EVM blob fee caps (#358).
- Multichain audit fixes (#322, #323, #324, #330).
- DemosWork wire serialisation and XM nonce (#355).
- Storage: gate ACL checks, map legacy acl, export response types (#352).
- Drop ignored keyserver OAuth options and guard web2 proxy failures (#356).

## 4.0.28

### Fixed
- Sign only for the chain and fee the caller chose — EVM, Demos pin, Solana
  IDL (#350).
- Fail closed on missing tokens and unimplemented chain stubs (#284).
- Stop a lost broadcast ack from spending a nonce twice (#294).
- `generatePasskey()` is rejected without shelling out (#297).
- Bridge: keep ed25519 signatures lossless and require chain targets (#298).
- Aptos `verifyMessage` uses the SDK's own Ed25519 verification (#79).
- Validate whole-number OS strings and bound parse errors (#340).

### Added
- L2PS: restart recovery for channel and RFQ sessions (#166).

## 4.0.27

### Changed
- L2PS: sign inner transactions for their subnet by default and hold the
  connection's chain pin when signing the L2PS form.
- L2PS messaging: sign v2 proofs naming the node, session and subnet.

### Fixed
- Bound `verifyMessage` input before decoding and bound the amount text the
  conversions read.
- Multichain: fail closed on invalid core provider inputs (#304);
  `@demosnetwork/demos-native` validates RPC responses and honours
  `AbortSignal` (#302).
- websdk: stop unsafe chain ids, unbounded reads and cast error envelopes
  (#289); sequence the auto-nonce across value-moving builders (#288).
- Surface storage, IM and OAuth outages instead of empty success (#291);
  fail closed on ZK secrets, encrypted keys and notary HTTP (#290); reject
  bare-hash decrypts and failed broadcasts (#287).

### Security
- Gate npm publish on the offline tests (#286); remove committed credentials
  and restore the secrets scan (#285, #299); bump `ws` past the DoS CVE (#347).

## 4.0.26

### Added
- Pre-bundled browser builds under the `browser` export condition.
- Finality and storage proof reads on `@demosnetwork/demos-native` and the
  websdk `Demos` (nodes from v1.0.0-rc.14) (#209, #210).

### Changed
- Canonical JSON NFC-normalises string values (CF-1) (#163).
- L2PS messaging: sign the subnet into the register proof; idempotent resend
  for failed channel sends; guard overlapping outbound deliveries.
- Raise the `node-forge` runtime dependency to the patched 1.4.4.

### Fixed
- Multichain: use the requested EVM network in the CoinFinder lookup (#228);
  match EVM token-pair addresses case-insensitively (#264); encode Solana
  transfers as exact lamports; preserve XRPL status after a retry (#218).

## 4.0.25

### Added
- websdk: export the contract ABI, options and call-result types (#258).
- TonCenter API-key support (#81); route storage txs through the wallet
  extension via `StorageProgramProvider` (#83).

### Fixed
- DemosWork: keep editable after serialization (#215); preserve the saved order
  on import (#250); whole-step `base_output` reference (#252); preserve operand
  references in conditional operations (#254).
- websdk: read the network rules before reserving an auto-nonce; refuse to sign
  when the node never reported its rules.
- NEAR `verifyMessage` undefined `ed25519Key` (#78); reject failed RPC results
  in the escrow read helpers (#268); return the documented missing-contract
  code from `EvmCoinFinder` (#266).

## 4.0.24

### Added
- Signed reference block: `sign()` writes the connected node's chain height to
  `content.reference_block` before hashing.

### Fixed
- L2PS: verify the decrypted transaction's signature in `decryptTx` (#924);
  refuse an invalid `chainId`; try the domain-bound preimage first when a
  `chainId` is given.
- `demos.run.*` caps and reports the node's charged native send fee (#174).

## 4.0.23

### Added
- Staking: NFT validator gating behind the `nftValidatorGating` fork; one-call
  stake forwards the NFT proof; one-call challenge.
- Identity: Twitter TLSN links and local refusal under `keylessWeb2Identity`.

### Fixed
- Identity: check `keylessWeb2Identity` before lookups and in legacy mode.

## 4.0.22

### Added
- L2PS settlement v1: `buildSettledL2PSTransfer` (Poseidon commitment +
  ed25519 signature), signed under settlement domain v2, with the per-subnet
  L2PS nonce; refuse a subnet uid past 128 characters.
- TLSNotary: launch flow for `tlsnVerified` networks; body-bound
  `requestTLSNproxy`; parse interim 1xx response blocks before choosing reveal
  ranges; export `TLSN_ATTESTATION_MAX_AGE_SECONDS`.

### Changed
- Keep seeds and private keys out of serialisation and logs.
- `Hashing.sha256` hashes strings as UTF-8; recompute the L2PS inner tx hash
  from decrypted content (#924).
- One documented mnemonic path; deprecate the other restore paths.

### Fixed
- Refuse an invalid BIP-39 phrase in `connectWallet` (#175).
- Bound each native-client RPC request with a deadline and a response-size cap;
  refuse a transfer when the fork state cannot be read.

## 4.0.21

### Added
- L2PS settlement commitment, signature and settled-transfer builder; keep the
  receiver and amount size out of the outer encrypted tx.
- Identity: require the bound web2 claim and gate TLSN links behind legacy;
  sign cross-chain identity proofs over `demos-xm:v1`; carry the Human Passport
  claim in the identity assign.
- ZK: prove identity attestations under the node's fixed context.

### Fixed
- L2PS: refuse a given settlement fee below the native transfer fee.

## 4.0.20

### Fixed
- ZK: verify artifact digests with noble sha256 when WebCrypto is missing;
  reduce identity circuit inputs to the field; prove identity with the
  ceremony's final keys, on Node and Bun.

## 4.0.19

### Added
- Identities: optional `userId` on web2 and TLSN unlink and on
  `run.attest.removeTlsn`.

### Fixed
- Identities: refuse a numeric `userId` past the safe integer range.
- Storage: emit GCR edits for granular storage operations.

## 4.0.18

### Changed
- `@demosnetwork/demos-native` signs with `node:crypto` Ed25519 and drops
  `node-forge`; published under the `@demosnetwork/demos-native` name.

### Fixed
- Correct the nonce contract and cover the DAHR lag (#118).

## 4.0.18 – 4.0.32 — detailed release notes

> Expanded notes for the released 4.0.18–4.0.32 line. The per-version summaries
> above say which release each change first shipped in; the entries below give
> the full behaviour and upgrade detail.

### Breaking
- `TON` needs its network named before it connects a wallet: pass it to
  `new TON(rpc, "mainnet" | "testnet")`, use `TON.createForNetwork(rpc,
  network)`, or call `setNetwork()`. The v5r1 wallet is built with that
  network's global id (-239 mainnet, -3 testnet), so a testnet wallet has its
  own address and its transfers are valid only on testnet. A wallet connected
  with no network named throws `UnnamedNetworkError`.
- `APTOS` signs only for the chain it was made for: the fixed chain id of
  mainnet (1) and testnet (2), or the `expectedChainId` passed to the
  constructor. On devnet or a custom network without one, a transaction for
  chain id 1 or 2 is refused with `ChainIdMismatchError`.
- `BTC` derives a mnemonic wallet on testnet and regtest at BIP84 coin type 1'
  (`m/84'/1'/0'/0/0`), as `generatePrivateKey(seed)` does; mainnet keeps
  `m/84'/0'/0'/0/0`. A test-network wallet made from a mnemonic now has a new
  address; funds on the old one stay under the mainnet path.
- `BTC.preparePay`/`preparePays` sign an input only after the transaction the
  endpoint names as its source (`getTxHex`) has that id and pays this wallet
  the listed value at that output. Any other input is refused with
  `ChainRpcError` and nothing is signed. This adds one request per input.
- vLEI: `VleiCredentialSource` needs `authenticatedCredentials: true`, the
  adapter's statement that it returns only credentials, TEL status and key
  states a KERI agent verified; `verifyChain` throws for a source without it.
  `verifyChain` also recomputes each credential's SAID from its content and
  refuses a mismatch, and refuses a key state that names another identifier.
- vLEI: `buildAttestation` and `toVerifyResult` refuse a `subjectLei` that
  differs from the LEI the verified chain names, and a passing verdict whose
  chain names none. The attestation signs the chain's LEI as `chainLei`.

- L2PS messaging clients (`L2PSMessagingPeer` and `@demosnetwork/demos-native`)
  require the node's `hello` to be signed by the node key it names. Each
  connection puts a fresh 32-hex-digit nonce in its URL (`?hello=<nonce>`);
  the node signs `l2ps-im:v2:hello:{nodeKey}:{session}:{nonce}` with its
  identity key, and the client verifies it (ed25519) before it signs any
  register or history proof. A node without the signed hello is refused, so
  these clients need a node that sends it.
- L2PS inner transactions are signed under the subnet's own domain by
  default. `buildSettledL2PSTransfer` signs over
  `demos-l2ps:v1:<chainId>:<l2psUid>:<hash>` when the node is past
  `signatureDomain`, so the inner transaction is never also a valid L1
  transaction and names its subnet. Pass `innerSignatureDomain: "l1"` for the
  old form. The chain id, and the pin set with `connect({ expectedChainId })`,
  are checked before an L2PS nonce is reserved.
- L2PS messaging proofs follow the node's `l2ps-im:v2` protocol.
  `L2PSMessagingPeer` (and `@demosnetwork/demos-native`) waits for the node's
  `hello` frame and signs
  `l2ps-im:v2:register:<nodeKey>:<session>:<l2psUid>:<publicKey>:<timestamp>`
  and `l2ps-im:v2:history:<nodeKey>:<session>:<l2psUid>:<peerKey>:<timestamp>`,
  so a proof is valid only on that node, server session and subnet. Nodes
  that send no `hello` are not supported.
- `DemosWebAuth.sign` refuses the bytes a transaction or another protocol
  message signature covers (a bare 64-hex hash, the `demos-tx:v1:` and
  `demos-l2ps:v1:` forms, settlement and messaging authorizations), as
  `Demos.signMessage` does, returning `[false, reason]`. Pass
  `{ personal: true }` to sign the domain-separated preimage
  `\x19Demos Signed Message:\n<byte length><message>`, or `{ raw: true }`
  for a protocol message you built. The message must be a string or a
  `Uint8Array`.
- `parseOsString` and `demToOs` refuse text longer than `AMOUNT_TEXT_MAX`
  (130) characters, and every chain's `verifyMessage` returns false for a
  message, signature or key past `VERIFY_INPUT_MAX` before decoding it.
- Programmatic transactions (`demos.run.*`): `maxFee` is checked against the
  whole cost. `feeOs`/`feeDem` now add what the signed transaction burns (a
  storage program's size fee, a TLSNotary fee) and the signed IPFS
  `custom_charges` ceiling to the fee fields; `TxConfirmInfo.chargesOs` holds
  that part. Where the edits do not carry the node's fee (before gas-fee
  separation), the fee and the burn are one balance and the larger counts. Under a finite cap an IPFS add or pin without `customCharges`,
  or a storage program or TLSNotary transaction whose edits the node does not
  echo, is refused instead of broadcast.
- d402: a resource id containing ` - `, or ending in ` ` or ` -`, is paid with
  the versioned memo `d402:v1:` + JSON `[id]` or `[id, description]`, and the
  server no longer accepts the legacy `resourceId:` memo for such an id (in
  that form one payment named two resources). Other ids keep the legacy memo;
  the server accepts both forms for them.
- `MessagingPeer` (legacy signaling server) no longer trusts the server for
  keys or sender names. `sendMessage` encrypts only to keys pinned out of
  band (`peerKeys` config, `pinPeer`; `ownKeys()` returns the keys to share)
  and throws for an unpinned peer; every message carries the sender's ML-DSA
  signature over sender, recipient, message id, send time and ciphertext.
  `onMessage` gets a message only when it is signed by the pinned key of the
  peer it names and addressed to this peer; others are dropped and reported
  as `UNAUTHENTICATED_MESSAGE`, as are replays and messages older than
  `maxMessageAgeMs` (default 7 days) or dated more than 5 minutes ahead. Messages from older SDKs are
  unsigned and dropped. `trustServerKeyDirectory: true` restores the old,
  unauthenticated behaviour. Decrypted messages are no longer logged.
- `IBC` checks the fee before signing: the gas the RPC simulates is refused
  above `feeCaps.maxGasLimit` (default `IBC_DEFAULT_MAX_GAS_LIMIT`, 2,000,000)
  or when it is not a positive number, and `feeCaps.maxTotalFee` (off by
  default) caps each fee coin. A caller-built fee passed to
  `signTransactions` is checked too. `preparePays` simulates every
  transaction of a batch instead of reusing the first one's fee. Throws
  `FeeCapError`; `setFeeCaps` changes or lifts the caps.
- demos-native: `signMessage` also refuses `dacs-`, `demos-web2:` and the
  exact `dw2p` message, as the full SDK does; pass `{ raw: true }` only for a
  protocol message you built.

### Added
- `IBC_DEFAULT_MAX_GAS_LIMIT` and `IbcFeeCaps` from `@/multichain/core`;
  `IBC.setFeeCaps`.
- d402: `d402MemoV1`, `legacyD402Memo` and `legacyMemoUnambiguous` in
  `src/d402/memo`.
- `MessagingPeerKeys`, `SignedPeerMessage`, `PEER_MESSAGE_DOMAIN` and
  `peerMessagePreimage` from `@/instant_messaging`.
- `TON_NETWORK_GLOBAL_ID`, `TonNetwork` and `UnnamedNetworkError` from
  `@/multichain/core`.
- vLEI: `acdcSaid`, `hasValidSaid` and `saidify` compute and check ACDC SAIDs
  (Blake3-256, CESR), as KERI does.
- `L2PS.decryptTx(tx, { chainId, requireL2psDomain: true })` accepts only an
  inner transaction signed for this subnet.
- `L2PSMessagingConfig.nodeKey`: registration is refused on a node whose
  `hello` names another identity key. `registerProofMessage`,
  `historyProofMessage` and `PROOF_DOMAIN` are exported from
  `instant_messaging`.
- Signed reference block. `sign()` reads the chain height from the connected
  node and writes it to `content.reference_block` before hashing, so it is
  covered by the transaction hash and signature. A node that enforces it
  refuses a transaction without the field, so transactions from older SDK
  versions are refused. A transaction is valid for the node's reference-block
  window counted from the height it was signed at, not from when it is
  confirmed: one that is signed and held past the window must be signed again.
  `sign()` throws when the node returns no block height. The deprecated
  `DemosTransactions.sign` cannot read the height and now requires
  `options.referenceBlock`. `L2PS.encryptTx` returns an unsigned wrapper; pass
  the transaction that carries it through `sign()`.
- TLSNotary at launch (`tlsnVerified`). `addWeb2IdentityViaTLSN` no longer
  needs `{ legacy: true }` on a network where `tlsnVerified` is active; it
  refuses the `telegram` context there (use `addTelegramIdentity`). On a
  network with only `tlsnProofEnforcement` it still throws, and
  `legacy: true` stays for networks with neither fork.
- `TLSNotary.attest` and `attestQuick` compute reveal ranges from the
  transcript instead of fixed byte prefixes: the request line, `Host` and
  the whole `X-Demos-Bind` header are revealed; `Authorization`,
  `Proxy-Authorization`, `Cookie` and other non-structural request headers
  by name only; the request body stays hidden; the response is revealed
  with `Set-Cookie` by name only (`revealResponseBody: false` hides the
  body). A caller `commit` that reveals a credential value throws.
  `attestQuick` now runs the same path as `attest`.
- `TLSNotary.verify` checks the presentation against trusted notary keys
  (`trustedNotaryKeys`, `notaryPublicKey`, or the notary's own key) and
  throws `NotaryKeyMismatchError` for any other key, or when no trusted
  key is known.
- `TLSNotaryService.requestAttestation*` waits for the `tlsn_request` to be
  included before asking for a proxy, and on `tlsnVerified` networks uses
  the request tx hash as the token id. A request included as failed, or
  not included in time, throws without asking for a proxy.
- `TLSNotaryService.storeProof*` stores on chain only and refuses a
  presentation over the network's `maxPresentationBytes` (65536 when the
  node does not report one) before signing.
- Mainnet (chain id 8587492) uses the notary URL and keys pinned in
  `tlsnotary/network.ts`. They are placeholders until the notary key
  ceremony, so attesting on mainnet throws in this build.
- TLSNotary proxies follow node#1244. `TLSNotaryService.requestAttestation*`
  and `createTLSNotary*` send `requestTLSNproxy` over the HTTP RPC signed in
  the body-bound form: the signature covers the SHA-256 of the exact body
  and names the connected node (its `/publickey`) as audience. The token id
  is always the included `tlsn_request` hash (64 lowercase hex, no `0x`),
  also on networks without `tlsnVerified`, where the returned `tokenId` for
  `storeProof` stays the node-local one. The request no longer carries
  `owner`. The returned `proxyUrl` is the session's websocket URL, ending in
  its secret session id, and is used as returned. Nodes with node#1244 refuse
  the old unsigned call (401) and `tlsn_<uuid>` token ids (400).
- `TLSNotary` no longer requests a proxy from `rpcUrl`: that call was
  unsigned, which nodes now refuse, and an instance has no key to sign it.
  `rpcUrl` is deprecated and ignored; `attest`/`getTranscript` throw unless
  `websocketProxyUrl` is set to a session URL (`createTLSNotary` sets it).
  `Demos.tlsnotary()` returns an instance without a proxy, for `verify`.
  Do not use the fixed `TLSNOTARY_PROXY_PORT` (55688) or the `proxyUrl` from
  `tlsnotary.getInfo`: nodes still report it for old clients but no longer
  listen on it.
- `L2PS.decryptTx` refuses an inner transaction that is unsigned or is not
  signed by the key in `content.from` over the transaction hash.
  `content.from_ed25519_address` and `ed25519_signature` are not checked by
  `decryptTx`. A caller that needs the account address must check that it
  matches `content.from` itself, as the node does.
  - Unsigned inner transactions are now refused: sign them before `encryptTx`.
  - On a network with the node's `signatureDomain` fork, pass
    `decryptTx(tx, { chainId })`; legacy bare-hash signatures need no option.
  - An inner transaction signed by a key other than `content.from` is
    refused. The node's L2PS instant-messaging envelopes (`from` is the
    client's key; the node signs the content with its own key) are built
    this way, so a node on this SDK version can no longer read them through
    `decryptTx`, including envelopes already stored in history. The node
    needs a matching change when it moves to this version.

### Added
- TLSNotary: the `X-Demos-Bind: demos-tlsn:v1:<context|store>:<sender>:<request tx hash>`
  header is added to every attestation made through `TLSNotaryService`;
  `computeRevealRanges`, `enforceRevealPolicy`, `buildBindValue`,
  `resolveNotary`, `checkNotaryKey`, `presentationByteLength` and the
  `TLSN_MAINNET_*` pins are exported; `NetworkInfo.forks` reports
  `tlsnProofEnforcement` and `tlsnVerified`.
- L2PS settlement v1: `buildSettledL2PSTransfer` builds the inner native
  send of an L2PS transfer with `data[1].settlement = { fee, salt,
  commitment, signature }` (Poseidon commitment, ed25519 signature over
  `l2ps-settlement:v2:<chainId>:<l2psUid>:<commitment>`), plus the pure
  encoding helpers, pinned to the node's shared vectors. `settle: false`
  keeps the pre-settlement transfer for networks without the fork.
- L2PS: the inner transaction of an L2PS transfer can be signed under its own
  domain. `buildSettledL2PSTransfer` takes `innerSignatureDomain: "l1" |
  "l2ps"` (default `"l1"`, unchanged output). With `"l2ps"` the inner
  signature covers `demos-l2ps:v1:<chainId>:<l2psUid>:<hash>` and is valid
  for this subnet only; the builder refuses it for a node
  not past `signatureDomain`, and nodes without L2PS signature domain support
  refuse such a transfer. `Demos.sign(tx, { l2ps: { uid, chainId } })` signs
  under that domain; it and `l2psTxSignaturePreimage` refuse a uid that is
  empty, over 128 characters or contains `:` ("invalid L2PS uid").
  `l2psTxSignaturePreimage` and `L2PS_TX_SIGNATURE_DOMAIN`
  are exported from `l2ps`. `L2PS.decryptTx` given a `chainId` opens inner
  transactions signed under either domain.
- `Demos.bodyBoundNodeCall(message, data)`: a nodeCall signed over its exact
  body with the account's ed25519 key and naming the connected node as
  audience, as nodes require for `requestTLSNproxy`. `bodyBoundAuthHeaders`,
  `httpAuthMessage` and `audienceKey` (exported from `websdk`) build the
  same headers as the node's `peerHttpAuth.ts`.
- `@demosnetwork/demos-native`: finality and storage proof reads (nodes from
  v1.0.0-rc.14): `getChainIdentity`, `getFinalizedHead`, `getBlockSegment`,
  `getValidatorSet`, `getTransactionStatus`, `getTransactionProof`,
  `getStorageProof` and `getStorageProgramLimits`, with their answer types.
  They return what the connected RPC claims; they are not verified yet. A
  node refusal (e.g. `404 no_result_commitment`) throws the new exported
  `NodeCallError` with the result code, `extra.reason` and body; `nodeCall`
  and `call` are unchanged.
- Finality and storage proof reads on the websdk `Demos` (nodes from
  v1.0.0-rc.14): `getChainIdentity`, `getFinalizedHead`, `getBlockSegment`,
  `getValidatorSet`, `getTransactionStatus`, `getTransactionProof`,
  `getStorageProof` and `getStorageProgramLimits`, with their answer types.
  They return what the connected RPC claims; the SDK does not verify them yet.
  A node refusal (e.g. `404 no_result_commitment`) throws the new
  `NodeCallError` with the result code, `extra.reason` and body; `nodeCall`
  and `call` return what they did before. `call` and `rpcCall` take an
  optional trailing `{ signal }` (an `AbortSignal`) that cancels their
  request: the attempt in flight stops, a pending wait before a retry ends at
  once, and no retry is sent.
- `broadcastAndWait({ waitForResultCommitment: true })` also waits for
  `status.resultCommittedInBlock`. Off by default. The wait stops at
  `timeoutMs` and throws `BroadcastTimeoutError` (last seen state `included`
  or `failed`) if no commitment arrived by then; a status read still running
  at that moment is cancelled. The `status` type gains optional `code`, `message`, `checkedThroughBlock` and
  `resultCommittedInBlock`; existing fields are unchanged.

### Deprecated
- Mnemonic wallets have one documented path: `Demos.connectWallet(mnemonic)`.
  Restoring a mnemonic through 64-byte BIP39 seed bytes passed to
  `connectWallet` / `start`, `DemosWebAuth.create(seed)`, `keyPairFromMnemonic`
  or `Cryptography.newFromSeed` is deprecated: these derive a different address
  from the same words. They keep working, return the same addresses as before,
  and print a one-time `[demosdk] ... is deprecated` warning. 128-byte
  prehashed seeds and 32-byte private keys are unchanged and do not warn. See
  [Connecting a wallet](documentation/websdk.md#connecting-a-wallet).

### Changed
- `Hashing.sha256` hashes strings as UTF-8 unless passed `"raw"`; use it for
  forge binary strings. Identity edit `proofHash` values keep their previous
  raw encoding for node compatibility. Non-string input now throws `TypeError`
  (it previously produced an incorrect hash for binary buffers). Transaction
  hashes for non-ASCII content now match nodes using native SHA-256 (node
  commit `dcbee323`, included in `v1.0.0-rc.1` and later); nodes built from
  older code, such as the stale `testnet` branch, reject them with a hash mismatch.
- TypeScript callers that pass `Hashing.sha256` directly as a callback (for
  example, `.map(Hashing.sha256)`) no longer compile because of
  the optional `encoding` parameter; wrap it as `.map(s => Hashing.sha256(s))`.
- Web2 identity proof URLs must be ASCII; percent-encode non-ASCII path and
  query characters and use the punycode (`xn--`) form for hostnames.
- `signMessage` without `personal` or `raw: true` refuses a message of the
  form `demos-l2ps:v1:<chainId>:<uid>:<64 hex>`, as it does the L1
  transaction preimages: a signature over it is an L2PS inner transaction
  signature.
- Removed the unfinished TEN chain integration (never exported), and the
  `web3` dependency, which only that code used.

### Changed
- **Behaviour change:** `demos.run.*` / `runProgrammaticTx` now refuse,
  without broadcasting, already-confirmed validity data for a native send
  that carries `attrs.total_fee` (#174). Nodes with kynesyslabs/node#1174
  quote every valid native send, so
  `runProgrammaticTx(demos, await demos.confirm(nativeSendTx))` throws
  there: pass the transaction (or a thunk returning it) so the runner
  confirms it.

### Fixed
- Objects that hold seeds or private keys no longer expose them through
  `JSON.stringify`, `console.log`/`util.inspect`, object spread,
  `Object.keys` or `structuredClone`: `Demos`, `UnifiedCrypto`, `Enigma`,
  `Falcon`, `DemosWebAuth`, `RSA`, `wallet.Wallet`, `L2PS`, `ZKIdentity`,
  the interactive zK `Prover` and every XM chain SDK (`DefaultChain`
  subclasses). The key fields are non-enumerable and each class has a
  redacting `toJSON()` and Node inspect hook. Reading a field by name
  (`demos.crypto.masterSeed`, `demos.keypair`, `wallet.ed25519_hex`, ...)
  and the explicit export methods (`ZKIdentity.export()`,
  `Falcon.getPrivateKey()`, ...) still return the secret. Browser devtools
  still show non-enumerable fields when an object is expanded by hand.
  `PasskeyGenerator.generate` no longer logs the private key,
  `EVM.getContractInstance` no longer logs the instance, and the Falcon
  `mnemonicToUint8Array` error names the word's position instead of the
  word.
- `Demos.connectWallet(<string>)` now throws `Invalid recovery phrase` when the
  string is not a valid BIP-39 mnemonic (a 128-character hex string still
  throws `Invalid mnemonic`). A phrase with the right word count but
  a misspelt word, a capitalised word or a bad checksum used to derive a
  different wallet silently (#175). Valid phrases derive exactly the same keys
  as before. Derivation never lowercased words, so such input is refused, not
  normalised. It also throws when the phrase contains characters that NFKD
  normalisation changes (for example full-width letters, or U+3000 between
  words): bip39 validated the normalised form, but derivation hashed the
  string as given, so such a phrase opened a different wallet. A refused call
  leaves an already-connected wallet unchanged.
  **Upgrade note:** a wallet that was only ever opened with a phrase that is
  now refused (for example a capitalised first word, or full-width letters) is
  no longer reachable through `connectWallet(<string>)`. Its keys are still
  reachable with `connectWallet(bytes)`, where `bytes` is a SHA3-512 digest as
  hex (without `0x`) encoded as UTF-8 (128 bytes). With
  `trimmed = phrase.trim()`, the digest that 4.0.21 used is:
  - `sha3_512(mnemonicToSeedSync(trimmed))` (`@scure/bip39`, no passphrase)
    when `trimmed.length` is 128 and `validateMnemonic(trimmed, english)` is
    false;
  - `sha3_512(trimmed)`, over its UTF-8 bytes, in every other case.

  When both the trimmed string's JavaScript `length` and its UTF-8 byte length
  differ from 128, the following also recovers a wallet previously opened with
  that exact phrase. Keep its original spelling and Unicode characters.

  ```ts
  const trimmed = phrase.trim()
  await demos.connectWallet(new TextEncoder().encode(trimmed))
  ```

  These lengths can differ for multibyte text. Use the digest recipe above
  when either length is 128, because the legacy path for a string with
  JavaScript length 128 differs and a 128-byte array is treated as a prehashed
  master seed.

  These recipes reproduce the derivation used from 2.3.16 (commit `1d90dba`)
  to 4.0.21; earlier builds derived differently.
- RPC calls no longer hang on a node that accepts a request and never
  answers. Each RPC attempt (`rpcCall`, `call`, `nodeCall` and everything
  built on them) now has a 120 s wall-clock deadline and a 512 MiB ceiling on
  reply size, in Node, Bun and browsers. The size ceiling matches V8's string
  limit (Node, Chromium) and is stricter than needed on Bun; on the browser
  XHR adapter it counts transferred, possibly compressed, bytes. The deadline
  covers the upload, the node's work and the whole reply, so some legitimate
  calls can pass it: an XM (`crosschainOperation`) broadcast runs its
  outside-chain operations inside the call, and a large upload or a large
  reply on a slow link (for example `getTxByHash` on a transaction with
  inline IPFS content) can also take longer than 120 s. Such calls fail at the
  deadline (there is no option to raise it yet); a broadcast then ends as an
  unknown outcome while the node may keep working on the request. A missed
  deadline fails like any other transport error (`call` returns the
  `{ result: 500 }` envelope holding a `TransportError` whose cause has code
  `ECONNABORTED`) and is not retried, since the node may already have the
  request. For `broadcast` that is an
  unknown outcome: `broadcastAndWait` keeps polling the transaction status.
  An oversize reply is not retried either; its cause has code
  `ERR_BAD_RESPONSE`, no `response` and a message starting
  `maxContentLength size of`. HTTP 5xx replies share that code but carry a
  `response`.
  A request that times out settles through the existing failure path, so
  callers that already turn a failed call into a fallback do the same after a
  timeout, as they already do for a refused connection or a 5xx reply:
  `getAddressNonce` throws (see the nonce entry below), and for the 30 s
  failure TTL `getNetworkInfo` returns the node's last answer, or `null` if it never answered, in which
  case the legacy wire format is used. After a timeout the `TLSNotaryService`
  helpers that broadcast (`requestAttestation`, `storeProof` and their
  `WithConfirmation` variants) throw as if the request failed, although it
  may have landed (a TLSN request burns 1 DEM). The `WithConfirmation`
  variants pass the transaction hash to `onConfirm`, so check it before
  retrying (`getTokenByTxHash` for an attestation request, `getTxByHash` for
  a stored proof). `requestAttestation` and `storeProof` do not expose the
  hash, so check whether the account nonce moved (`getAddressNonce`) before
  retrying.
- `L2PS.encryptTx` no longer names the inner receiver in the public outer
  transaction (outer `to` is the sender) and pads the plaintext to 1024-byte
  buckets so the ciphertext length does not reveal the amount's size.
- `L2PS.encryptTx` encodes the plaintext as UTF-8, so transactions with
  non-ASCII content decrypt; ASCII plaintext bytes are unchanged.
- `getAddressNonce` and `getNextNonce` now reject failed or malformed nonce
  replies instead of using nonce 0; unexpected reply text and the looked-up
  address are bounded and sanitized in errors.
- `DemosTokens` looks up the nonce of the wallet's ed25519 account, as the
  other builders do, instead of the signing key, so falcon / ml-dsa wallets
  get the account's nonce instead of a failed lookup. `from`, and the signing
  key the token address preview derives from, are unchanged; for falcon and
  ml-dsa wallets the preview now uses the account's real next nonce.
- `getNextNonce` / `getAddressNonce` docs state the exact nonce a node
  running the `nonceEnforcement` upgrade requires (confirmed + 1 + pending)
  and no longer quote error strings; tests drive a DAHR request and cover the
  nonce lag until it is included.
- `demos.run.*` reports (`feeOs` / `feeDem`) and checks `maxFee` against the
  fee the node says it will charge for a native send,
  `transaction.attrs.total_fee`, when the confirm response carries it; nodes
  without it keep the summed `transaction_fee` fields (#174). A `total_fee`
  on anything other than a native send (including `tlsn_request` and
  `tlsn_store`) is ignored. A native send quote that is not a base-10
  integer string throws, and so does one whose echoed `network_fee` is
  neither a number nor a string (its unit, DEM or OS, is told from that
  field's type). A fee field sent as a string without a decimal point must
  match the same base-10 pattern as sent, untrimmed: hex, signed, zero-padded,
  space-padded and blank forms throw instead of being read by `BigInt` (a
  blank one was read as zero).

## 4.0.17

### Added
- Atomic Work: `atomicWork` transaction type, Work edit types and a
  builder for all-or-nothing multi-step transactions. The node applies
  them only once its `atomicWork` fork is active.
- vLEI verifier and DACS-2 attestation module.
- L2PS: subnet history reader; committed, co-signed agreements
  (`AgreementDocument`, `commitRfq`); member-detectable delivery
  liveness.
- Dependency-minimal Demos native client with L2PS messaging.
- `resolveCciRecord` returns the full CCI record.
- `getNextNonce` helper.

### Changed
- When the connected node has forked to domain-bound signatures,
  transactions sign the domain-bound preimage.
- `signMessage` / `verifyMessage` can sign the
  `\x19Demos Signed Message:\n<len><msg>` preimage via
  `{ personal: true }`. The default is unchanged from 4.0.16 (bare bytes);
  `raw: true` still forces bare bytes.

### Fixed
- D402 client payments sign and settle through confirm + broadcast; the
  server verifies through the node's stored transaction and requires the
  recipient's actual credit, with exact recipient and memo matching.
- Web2 proof payloads are bound to the claim they are for.
- TLSNotary presentations signed by another notary are rejected.
- A failed network-info re-ask keeps the last good answer instead of
  falling back to the legacy wire format.
- The browser build no longer imports `node:url` at module load.

## 3.0.0-rc.1 (P4 — `osDenomination` migration)

Major: amount/balance/fee fields are OS bigints internally and OS
strings on the wire when the connected node has activated the
`osDenomination` fork. See `MIGRATION_v2_to_v3.md` for the full guide.

### Breaking
- `Demos.transfer` / `Demos.pay` accept `bigint` (OS, preferred) or
  `number` (DEM, deprecated, auto-converted).
- `Wallet.transfer` mirrors the dual-input rule and now delegates to
  `demos.pay` (so it picks up the sub-DEM guard and serializerGate).
- `EscrowTransaction.sendToIdentity` accepts `bigint` (OS, preferred)
  or `number` (DEM, deprecated).
- `Demos.getAddressInfo(...).balance` is `bigint` in OS. Use
  `denomination.osToDem(balance)` for display.
- `IPFSCustomCharges.max_cost_dem` → `max_cost_os`.
  `ValidityDataCustomCharges.max_cost_dem` / `actual_cost_dem` →
  `max_cost_os` / `actual_cost_os`. `IPFSOperations.{quoteToCustomCharges,
  createCustomCharges}` return the renamed fields.
- `TLSNotaryService.calculateStorageFee(KB)` returns `bigint` in OS
  instead of `number` in DEM.
- D402 `amount` carriers widened to `number | string` (preferred OS
  bigint internally).
- Wire types `TransactionContent.amount`, `TxFee.*`,
  `RawTransaction.{amount,networkFee,rpcFee,additionalFee}`,
  `StatusNative.balance`, `GCREditBalance.amount`,
  `GCREditEscrow.data.amount`, etc. widened to `number | string`.
- `STORAGE_PROGRAM_CONSTANTS.FEE_PER_CHUNK` corrected from `1n`
  (1 OS) to `OS_PER_DEM` (1 DEM = 10^9 OS). Pre-existing 10^9× bug.

### Added
- `denomination` module: `demToOs`, `osToDem`, `parseOsString`,
  `toOsString`, `formatDem`, plus constants `OS_DECIMALS`, `OS_PER_DEM`,
  `MIN_AMOUNT_OS`, `ZERO_OS`.
- `denomination.serializeTransactionContent(content, isPostFork)` —
  the SDK-side dual-format wire serializer that mirrors the node's
  `forks/serializerGate.ts`.
- `Demos.getNetworkInfo()` calling the node's `getNetworkInfo` RPC.
  Result cached per `Demos` instance for its lifetime; on RPC failure
  the SDK assumes pre-fork and emits `console.warn` exactly once.
- `SubDemPrecisionError` thrown by public-API entry points when sending
  a sub-DEM amount against a pre-fork node.

### Fixed
- `Demos.getAddressInfo` no longer trips on `null` balance fields when
  parsing into `bigint`.

## 2.x

1. `demos.pay` now requires a demos instance instead of a keypair as the second parameter. The demos instance is required to get the address nonce.

    TODO: Remove the hacking section of native transactions on the Gitbook
