# RFC-002: Strict Signature-Domain and ChainId Pinning

Status: Proposed
Affects: Demos native transactions, bridge authorizations, L2PS envelopes, multichain calls
Spike: `src/tests/rfcs/rfc002-signature-domain-pinning.spec.ts` (offline, not wired into the SDK)

## 1. Decision

Every signature this SDK asks a key to produce, and every signature a verifier accepts, is over one UTF-8 preimage:

```text
<family>:<version>:<chainId>:<protocol>:<scope>:<bodyHash>
```

Six fields, colon-separated, no field containing `:`. `bodyHash` is the lowercase hex SHA-256 of the canonical body. The signature covers that string. It does not cover the bare hash, and a verifier rebuilds the string from the context it is willing to accept.

`chainId` is mandatory. A missing id, a zero id, or a non-canonical id throws before any signature byte is produced or accepted. Callers do not substitute `0`.

This RFC does not change the bytes `Demos.sign` sends today. The live native preimage stays `demos-tx:v1:<chainId>:<hash>` until a later node fork. The grammar above is the form new surfaces adopt, and the form the native preimage moves to under that fork.

## 2. Why the current tags are not enough

Four surfaces each grew their own tag, and three of them still let a signature travel.

### 2.1 Native transactions

`txSignaturePreimage` (`src/websdk/utils/txSignaturePreimage.ts:33-41`) returns the bare 64-hex hash while `signatureDomain` is off, and `demos-tx:v1:<chainId>:<hash>` when it is on. `Demos.sign` uses that helper with the cached chain id (`src/websdk/demosclass.ts:1054-1062`).

The cache treats a non-numeric id as zero (`src/websdk/demosclass.ts:2770-2772`). The comment above it (`src/websdk/demosclass.ts:2764-2768`) says a node with no chain id cannot activate the fork. The code does not check that. An active fork plus a missing id signs `demos-tx:v1:0:<hash>`. The preimage regex accepts that id (`src/websdk/utils/txSignaturePreimage.ts:44-46`).

The deprecated signer does the same substitution: `options.chainId ?? 0`, and it turns the domain form on for any numeric id, including zero (`src/websdk/DemosTransactions.ts:352-357`).

`signMessage` still signs bare bytes unless the caller passes `personal: true` (`src/websdk/demosclass.ts:1089-1153`). The personal preimage (`src/websdk/utils/personalMessage.ts:21-56`) has a domain and a length, and no chain id. `raw: true` signs a transaction preimage on purpose (`src/websdk/demosclass.ts:1138-1148`).

### 2.2 Bridge messages

`generateOperation` hashes `JSON.stringify` of the operation and signs that hash (`src/bridge/nativeBridge.ts:84-87`). There is no domain string and no chain id. `JSON.stringify` keeps insertion order, so two equal operations built with different key orders hash differently, and a reordered object is a different authorization.

Gasless bridge and deposit authorizations are the same shape: an `action` field inside a `JSON.stringify` hash, no chain id, no contract (`src/bridge/nativeBridge.ts:185-199`, `src/bridge/nativeBridge.ts:221-231`).

The atomic authorization does put `chainId` and `contractAddress` inside the hashed object (`src/bridge/nativeBridge.ts:393-409`). They are payload fields, not a domain separator, and the hash is still what is signed. The helper that callers are pointed at defaults a missing chain id to Sepolia (`11155111`) and a missing contract to `"0x..."` (`src/bridge/nativeBridge.ts:477-478`).

The outer `nativeBridge` transaction then goes through `demos.sign` (`src/bridge/nativeBridge.ts:152-153`). The Demos wrapper can be chain-pinned while the gasless authorization inside it is not.

### 2.3 L2PS envelopes

Channel, transcript, binding, and agreement signatures are `<prefix> || sha256(JCS(unsigned))`:

| Surface | Prefix | Where |
| --- | --- | --- |
| Channel message | `dacs-channelmsg:v1:` | `src/l2ps/channel/canonical.ts:16-37` |
| Transcript | `dacs-transcript:v1:` | `src/l2ps/channel/canonical.ts:17`, `src/l2ps/channel/canonical.ts:54-59` |
| Binding | `dacs-binding:v1:` | `src/l2ps/binding/canonical.ts:15-29` |
| Agreement | `dacs-agreement:v1:` | `src/l2ps/agreement/canonical.ts:10`, `src/l2ps/agreement/canonical.ts:83-96` |

Those prefixes stop a channel signature verifying as a transcript. They do not name a chain, so the same envelope verifies on every Demos chain that shares the key. `signChannelMessage` signs those bytes through `signWithPrimaryClaim` (`src/l2ps/channel/envelope.ts:44-45`). That helper signs the buffer it is given and leaves the domain to the caller (`src/identity/cci/signing.ts:17-19`, `src/identity/cci/signing.ts:57`).

Settlement is the exception. The sender signs `l2ps-settlement:v2:<chainId>:<l2psUid>:<commitment>` (`src/l2ps/settlement.ts:90-105`). The check rejects a non-safe integer and a negative id, and it accepts `0`. A colon inside `l2psUid` is rejected because the colon grammar is ambiguous (`src/l2ps/settlement.ts:112-116`). The builder throws when the node reports a non-numeric id (`src/l2ps/settlement.ts:221-223`) and proceeds when that id is `0`.

`decryptTx` documents chain id as optional (`src/l2ps/l2ps.ts:331-336`). `assertValidChainId` allows `undefined` and any non-negative safe integer, including `0` (`src/l2ps/l2ps.ts:431-433`). When a chain id is supplied, verification tries the domain preimage and then the legacy bare hash (`src/l2ps/l2ps.ts:492-496`). A pre-fork signature still verifies after the caller has named a chain.

### 2.4 Multichain calls

EVM `signMessage` is `wallet.signMessage` over the raw string (`src/multichain/core/evm.ts:209-219`). EIP-191 personal-sign does not carry `chainId` or a contract. Signed transactions do carry `chainId` in the tx object (`src/multichain/core/evm.ts:319-322`), which is EIP-155 for the transaction path only.

`EVM.chainId` starts as the optional constructor argument (`src/multichain/core/evm.ts:121-127`). `connect` overwrites it from RPC when the call succeeds, and treats `chainId > 0` as connected (`src/multichain/core/evm.ts:146-158`). `writeToContract` copies `this.chainId` onto a populated transaction that has none (`src/multichain/core/evm.ts:463-464`). If `connect` never ran, that value is `undefined`, and the signed transaction has no chain id of its own.

IBC stores `chainId` as a string defaulting to `""` (`src/multichain/core/ibc.ts:30`) and passes it into cosmjs `signerInfo` (`src/multichain/core/ibc.ts:299-303`). An empty id is a legal argument to that signer.

Solana and NEAR sign the raw UTF-8 of the message (`src/multichain/core/solana.ts:138-157`, `src/multichain/core/near.ts:260-267`). No chain, no program id.

XM identity proofs sign `demos-xm:v1:<chain>:<targetAddress>:<demosSender>:<issuedAt>` (`src/abstraction/xmProof.ts:40-51`). `<chain>` is a family name (`evm`, `solana`), not a numeric chain id, and the message has no contract. One proof is valid on every chain of that family.

`canonicalJSONStringify` (`src/websdk/utils/canonicalJson.ts:54-72`) already sorts object keys. Bridge hashing does not use it. `JSON.stringify` of a number also renders `NaN` and `Infinity` as `null`; the agreement hasher refuses those values for that reason (`src/l2ps/agreement/canonical.ts:15-18`). The body encoder in this RFC refuses them too.

Body-bound HTTP auth is prior art, not one of the four surfaces: `DEMOS_HTTP_AUTH_V2` pins `genesisHash` (`src/websdk/utils/bodyBoundAuth.ts:13`, `src/websdk/utils/bodyBoundAuth.ts:48-59`). It stays on that string. This RFC does not fold it in.

## 3. Grammar

### 3.1 Preimage

UTF-8, no trailing newline, exactly five colons:

```text
<family>:<version>:<chainId>:<protocol>:<scope>:<bodyHash>
```

| Field | Rule |
| --- | --- |
| `family` | `demos-tx`, `demos-bridge`, `dacs`, or `demos-xm` |
| `version` | `v1` for this grammar. A later incompatible change increments it. Verifiers accept one version. |
| `chainId` | See §3.3. The characters `0`-`9` only for numeric chains, no leading zero. |
| `protocol` | `^[a-z][a-z0-9]{0,15}$`. Examples: `native`, `evm`, `ibc`, `solana`, `near`, `l2ps`. |
| `scope` | `0x` plus 40 lowercase hex (EVM contract), `0x` plus 64 lowercase hex (Demos account or 32-byte program id), or `^[a-z][a-z0-9._-]{0,63}$`. No colon. |
| `bodyHash` | `^[0-9a-f]{64}$`, SHA-256 of the canonical body. |

A field that fails its rule throws `invalid-domain`. The signer and the verifier use the same function, so a signature cannot be issued for a context the verifier would refuse.

### 3.2 Which context each surface uses

| Surface | family | protocol | scope | Body that is hashed |
| --- | --- | --- | --- | --- |
| Native Demos tx | `demos-tx` | `native` | `tx` | The canonical content bytes whose digest is `tx.hash` today |
| Bridge authorization | `demos-bridge` | `evm` or the non-EVM protocol | Lowercase contract address | The authorization object (action, nonce, amount, parties) |
| L2PS channel, transcript, binding, agreement, settlement | `dacs` | `l2ps` | `channelmsg`, `transcript`, `binding`, `agreement`, or `settlement` | `JCS` of the unsigned envelope. Settlement keeps `l2psUid` and the commitment inside the body, so the uid cannot smuggle a colon into the preimage |
| Multichain contract or program call | `demos-xm` | The chain protocol | Contract or program id, or `native` when the call has none | The call the wallet believes it is authorizing |
| XM identity link | `demos-xm` | The chain protocol | The account being linked, in that chain's canonical spelling | `{ "sender", "issuedAt" }` with the numeric `chainId` in the domain, not in the body |

`signMessage({ personal: true })` moves to `demos-tx` / `native` / `msg` once verifiers look for it. Until they do, personal messages stay on `\x19Demos Signed Message:\n` (`src/websdk/utils/personalMessage.ts:21-22`). The bare-byte default stays until that cutover, for the reason already recorded on `signMessage` (`src/websdk/demosclass.ts:1100-1102`).

### 3.3 Chain id, fail closed

Numeric chains (Demos L1, every EVM chain):

- Type is a safe integer in `[1, 2^53 - 1]`.
- `undefined` and `null` throw `missing-chain-id`.
- `0`, negatives, non-integers, `NaN`, and infinities throw `invalid-chain-id`.
- The encoded field is `String(chainId)` after that check. `String` of a safe integer in that range has no leading zero and no sign.

String chain ids (Cosmos / IBC `chain_id`, and any chain whose id is not a decimal integer):

- Required, non-empty, matching `^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`.
- The empty string, the string `"0"`, and any value containing `:` throw `invalid-chain-id`.
- Case is preserved, because those ids are case-sensitive on the chain. The signer does not lowercase them.

The spike locks the numeric rule. String ids use the same slot and the same fail-closed function; a single `0` cannot be both an EVM chain and a Cosmos chain.

No API in this design accepts "sign with whatever chain we last saw" or "verify against either the domain form or the bare hash". One context, one preimage.

### 3.4 Canonical body

The body is hashed as UTF-8 of a canonical JSON string, using the same key order as `canonicalJSONStringify` (`src/websdk/utils/canonicalJson.ts:54-72`), plus the injections that function still lets through:

- Objects: plain objects only, keys sorted by UTF-16 code unit, no whitespace.
- Arrays: order preserved. Order is part of the signed meaning.
- `string`, `boolean`, `null`, and finite safe numbers go through `JSON.stringify`.
- `undefined`, functions, symbols, bigints, class instances, and cycles throw.
- `NaN`, `Infinity`, `-Infinity`, and integers outside the safe range throw. They must not collapse to `null` or to a neighbouring integer.

Two objects that differ only by key insertion order produce one preimage. Two arrays that differ by element order produce two.

## 4. Replay invariants

A verifier rebuilds the preimage from the family, version, chain id, protocol, scope, and body it was asked to accept, then checks the Ed25519 signature against that buffer. It returns false when the signature does not match. It throws when the context itself is illegal, including a missing or zero chain id. A throw is not a soft reject: the caller cannot treat "no chain id" as "try chain 0".

1. **Cross-chain.** The same body, key, family, protocol, and scope on chain `1` and chain `137` are different preimages. A signature from one fails on the other. The verifier does not search a list of chains.
2. **Cross-family.** A `demos-tx` signature fails verification as `dacs`, `demos-bridge`, or `demos-xm`.
3. **Cross-scope.** Inside `dacs` / `l2ps`, `channelmsg` fails as `transcript`, `binding`, `agreement`, and `settlement`. This keeps the split those prefixes already have (`src/l2ps/channel/canonical.ts:11-14`) and adds the chain.
4. **Cross-contract.** For bridge and multichain, `scope` is the contract or program. The same call on another contract fails.
5. **No bare hash.** A signature over the hex digest, or over the legacy `tx.hash` text, fails verification as an envelope. That is the hole described in `src/websdk/utils/txSignaturePreimage.ts:3-9` and `src/websdk/utils/personalMessage.ts:3-14`.
6. **One preimage.** Verification tries the rebuilt string once. Trying the legacy bare hash afterwards, as `L2PS.signedBySender` does (`src/l2ps/l2ps.ts:492-496`), is the behaviour this RFC retires on the strict path.

## 5. Migration

Shipped preimages keep verifying on nodes that have not asked for the new form. New preimages are not sent to those nodes. The rule is the one `_isSignatureDomainActiveCached` already states for the current fork: a node that does not know the tag still expects the old bytes (`src/websdk/demosclass.ts:2737-2742`).

### Phase 0 — this RFC

The grammar and the offline spike. No production signer imports the spike. `txSignaturePreimage` stays byte-for-byte what the node verifies (`src/websdk/utils/txSignaturePreimage.ts:16-18`).

### Phase 1 — fail closed, same bytes

Where a chain id is already an input, reject a missing or zero id instead of filling one in. The signed string does not change for callers who already passed a real id.

- `Demos._chainIdCached`: when `signatureDomain` is active, throw unless the id is a safe integer `>= 1`. Do not sign `demos-tx:v1:0:...`.
- `DemosTransactions.sign`: a provided `chainId` must be `>= 1`. Omitting it remains the legacy bare-hash path until that caller moves to `demos.sign`.
- `l2psSettlementMessage`: reject `0`.
- `generateAtomicDepositAndBridge`: require `chainId` and `contractAddress`. Delete the Sepolia and `"0x..."` defaults (`src/bridge/nativeBridge.ts:477-478`).
- `EVM.writeToContract` and `prepareBaseTxWithType`: throw when the chain id is missing or `<= 0`, before `signTransaction`.
- `IBC.signTransactions`: throw when `chainId` is empty, before `wallet.sign`.

### Phase 2 — new strings, opt-in

Bridge authorizations, L2PS envelopes, multichain messages, and XM proofs gain the six-field preimage next to the string they sign today. The SDK signs the new string only when the node, contract, or verifier it is talking to advertises it. During the overlap the old string is what an old verifier sees. A new verifier accepts only the new string.

Native transactions move from `demos-tx:v1:<chainId>:<hash>` to `demos-tx:v1:<chainId>:native:tx:<hash>` under a new node fork. That fork is not defined in this RFC and is not `signatureDomain`. Shipping both shapes under one flag would make every current signature invalid, or would make verifiers accept both and reopen replay.

### Phase 3 — one accepting preimage

Once a network's verifiers are on the new string:

- `decryptTx` requires a chain id and checks only `txSignaturePreimage(hash, chainId, true)` for networks on `signatureDomain`, then only the six-field form for networks on the later fork. The bare-hash fallback in `src/l2ps/l2ps.ts:492-496` goes away on those networks.
- `signMessage` for a caller-chosen challenge uses the personal domain, with the chain id in it once verifiers catch up.
- Nodes refuse bridge authorizations whose signed bytes are a raw SHA-256 of `JSON.stringify`.

A verifier that accepts the old string and the new one, for the same logical message, is a replay bug. The overlap is on the signer (it knows which verifier it is addressing), not on the verifier.

## 6. Spike

`src/tests/rfcs/rfc002-signature-domain-pinning.spec.ts` is the Phase 0 signer and verifier. It uses Node `crypto` Ed25519, builds the preimage in §3, and has no import from this SDK and no network call. It locks four properties:

- a signature for chain `1` fails on chain `137`
- a signature for one family or scope fails on another
- a missing chain id, and a zero chain id, throw on sign and on verify
- two objects with different key order share one preimage, and array order does not

The spike returning true is evidence the grammar is implementable. It is not evidence the production signers have moved.

## 7. Placement

This file lives at `docs/rfcs/` because that is the RFC path for this change. Typedoc is configured with `"out": "docs"` (`tsconfig.json:36`) and cleans that directory. `.gitignore` ignores `docs` (`.gitignore:13`); this file is tracked on its own so the rest of the typedoc output stays ignored. A typedoc run will delete this RFC until the output directory is moved. That move is a separate change; this RFC does not edit `tsconfig.json` or `.gitignore`.

## 8. Non-goals

- Editing `Demos.sign`, bridge helpers, L2PS canonical modules, or multichain signers in the same change as this document.
- Publishing a package, or adding a dependency. The spike uses Node's built-in `crypto`.
- Replacing EIP-155 inside an EVM signed transaction. EIP-155 stays the chain binding for the raw EVM tx. This RFC binds the Demos-side authorization and any `signMessage` a dapp can choose.
- Moving HTTP body-bound auth off `genesisHash`.
