# Security and key-handling runbook

Citations are `path:line` on `main` at `3bbcd1a4eff63e64ab02dba219a3505d9ab5aa7c`.

Use this when connecting a wallet, running tests, packing a release, or signing a native, bridge, or L2PS transaction. The org security gate still runs on every pull request and on `main` (`.github/workflows/security-gate.yml:3-14`). This page is the operator procedure that gate does not spell out.

## 1. Key storage and encrypted wallet loading

Restore a Demos account with the mnemonic string: `connectWallet(phrase)` (`src/websdk/demosclass.ts:444-533`). Generate a new phrase with `newMnemonic()` at 128 or 256 bits (`src/websdk/demosclass.ts:341-342`). `checkRecoveryPhrase` rejects non-canonical Unicode and invalid English BIP-39 phrases (`src/websdk/demosclass.ts:103-132`).

Keep the original input type for an existing wallet. A mnemonic string, BIP-39 seed bytes, and `Cryptography.newFromSeed` derive different addresses (`src/encryption/legacySeedWarning.ts:4-17`, `src/encryption/Cryptography.ts:27-42`, `src/websdk/demosclass.ts:488-491`). `connectWalletFromPrivateKey` accepts 64 hex chars and feeds them in as the SDK master seed. It does not import an ed25519 keypair from another tool (`src/websdk/demosclass.ts:536-574`).

`UnifiedCrypto` derives ed25519, Falcon, ML-DSA, ML-KEM-AES, and RSA subkeys from that master seed with HKDF (`src/encryption/unifiedCrypto.ts:227-251`). A seed shorter than 128 bytes only logs a warning (`src/encryption/unifiedCrypto.ts:213-218`). Named instances keep the first seed they were given; a later `getInstance(id, newSeed)` does not replace it (`src/encryption/unifiedCrypto.ts:168-184`). Call `removeInstance` before installing a new seed (`src/encryption/unifiedCrypto.ts:197-199`).

### What is safe to persist

| Keep | Where it lives in memory | How it leaves the process |
| --- | --- | --- |
| Mnemonic phrase | Only in the caller. The SDK stores the derived master seed. | Your secret store, outside the repo. |
| `Demos` session | Per-instance `UnifiedCrypto`, id from `crypto.randomUUID()` (`src/websdk/demosclass.ts:187-188`, `src/websdk/demosclass.ts:299-301`). | `disconnect()` drops that map entry and nulls `crypto` (`src/websdk/demosclass.ts:2844-2857`). It does not overwrite seed bytes. Restart the process after rotation. |
| `Wallet.getInstance(name)` | Static map for the process lifetime (`src/wallet/Wallet.ts:19`, `src/wallet/Wallet.ts:49-53`). | `disconnect()` does not touch it. Restart. |
| `L2PS` subnet key | Static map keyed by SHA-256 of the AES key (`src/l2ps/l2ps.ts:115-149`). | No removal API. Restart. |

`JSON.stringify`, object spread, `Object.keys`, and Node `console.log` omit seeds and private keys on `Demos`, `UnifiedCrypto`, `Enigma`, `Wallet`, and `L2PS` (`src/encryption/secretFields.ts:1-18`, `src/encryption/secretFields.ts:26-37`; `src/websdk/demosclass.ts:304-325`; `src/encryption/unifiedCrypto.ts:143-165`; `src/encryption/PQC/enigma.ts:49-68`; `src/wallet/Wallet.ts:33-46`; `src/l2ps/l2ps.ts:144-158`). `src/tests/keyExposure.spec.ts:1-7` locks that behavior. Browser devtools still show non-enumerable fields when expanded (`src/encryption/secretFields.ts:17-18`). `Object.getOwnPropertyNames` still lists them. Do not send these objects to a reporter that walks own properties, and do not expand them in a shared debugger.

### Load and save paths to leave unused

`Wallet.save` writes the ed25519 private key in plaintext hex (`src/wallet/Wallet.ts:83-85`, `src/encryption/Cryptography.ts:88-96`). `Wallet.load` and `Cryptography.load` read that plaintext back (`src/wallet/Wallet.ts:75-80`, `src/encryption/Cryptography.ts:144-163`).

`Cryptography.saveEncrypted` / `loadEncrypted` are not a custody format:

- Both call `crypto.createCipher` / `crypto.createDecipher` (`src/encryption/Cryptography.ts:24`, `src/encryption/Cryptography.ts:105-117`, `src/encryption/Cryptography.ts:119-129`). On Node 22.23 those functions are already gone. The publish workflows pin Node 22.18.0 and 22.22.2 (`.github/workflows/publish.yml:42`, `.github/workflows/publish.demos-native.yml:37`). Leave this pair unused: it calls a removed API, and the loader below does not use the decipher output even on a Node that still has the API.
- The writer never calls `final()`. The loader's branch looks at the decipher output, then parses the original file bytes (`src/encryption/Cryptography.ts:132-138`).
- Reads are confined to the process cwd (`src/encryption/Cryptography.ts:52-66`, called from `src/encryption/Cryptography.ts:126` and `src/encryption/Cryptography.ts:153`). `save` and `saveEncrypted` do not call that check (`src/encryption/Cryptography.ts:88-96`, `src/encryption/Cryptography.ts:105-116`). A `..` path on save can write a private key outside the cwd.

`Wallet.generatePasskey` runs `PasskeyGenerator.generate` (`src/wallet/Wallet.ts:146-148`). The shell script changes into its own directory, runs `main.py`, then returns to the original cwd (`src/wallet/passkeys/hmywallet/generate.sh:6-8`, `src/wallet/passkeys/hmywallet/generate.sh:44-48`). `main.py` prints key material and writes `private_key.txt` in that script directory (`src/wallet/passkeys/hmywallet/main.py:94-97`). The TypeScript then reads and deletes `hmywallet/private_key.txt` relative to the process cwd (`src/wallet/passkeys/passkeys.ts:30-42`). Those are different paths, so the written file can remain, and the child stdout has already carried the key. Leave this helper unused.

Create a subnet key with `L2PS.create()` and no arguments, so the key and IV come from `forge.random` (`src/l2ps/l2ps.ts:178-181`). Passing a string uses that string as the AES key. The instance id (`src/l2ps/l2ps.ts:147-148`) and `getKeyFingerprint` (`src/l2ps/l2ps.ts:551-558`) are hashes of the key. They confirm a candidate. They are safe to log only when the key is a fresh 32-byte random value.

New L2PS ciphertexts use a fresh 12-byte nonce, bound as additional authenticated data (`src/l2ps/l2ps.ts:261-274`). Decryption falls back to the instance IV only when `nonce` is missing (`src/l2ps/l2ps.ts:377-407`). AES-GCM nonce reuse under one key loses confidentiality. Reject payloads that omit `nonce` once every peer sends the per-call nonce.

## 2. Credential and RPC-token leaks

### Tests

Live suites read secrets from the environment: `FUNDED_MNEMONIC` (`src/tests/web2.spec.ts:5-9`, `src/tests/native.spec.ts:39-44`, `src/tests/storagePrograms.spec.ts:11`, `src/tests/multichain/fulltx.spec.ts:13-17`), `DEMOS_LIVE_MNEMONIC` or `DEMOS_LIVE_MNEMONIC_FILE` (`src/tests/identity/vlei.live.spec.ts:29-32`), and `DEMOS_TEST_EVM_PRIVATE_KEY` (`src/tests/utils/createTestWorkScript.ts:18-27`). Two identity scripts load `.env` via `dotenv/config` (`package.json:103-104`). `.env` is not listed in `.gitignore`. `.npmrc` is (`.gitignore:24`). Keep both untracked.

`jest.offline.config.ts:17-35` is the deny-list of networked specs, including those that `process.exit(0)` when `FUNDED_MNEMONIC` is unset (`src/tests/native.spec.ts:41-44`, `src/tests/web2.spec.ts:7-9`, `src/tests/multichain/fulltx.spec.ts:15-17`). An unset secret must fail the offline job, not exit green. Add every new networked spec to that deny-list.

Two committed fixtures already contain key material. Treat every value in them as public: `src/tests/utils/wallets.ts:9-69` and the login literal at `src/tests/native.spec.ts:47-51`. Do not copy either into docs, examples, issues, or logs. Do not fund those accounts. Chain specs import the fixture module (`src/tests/multichain/evm.spec.ts:6`, `src/tests/demoswork.spec.ts:17`).

Examples take keys from the environment (`documentation/demoswork/cookbook.md:31`, `packages/demos-native/README.md:15-16`). Match that. A token embedded in an RPC URL is sent on every call (`src/websdk/demosclass.ts:190-191`, `src/websdk/demosclass.ts:351-352`) and is interpolated into the bounded-GET error string (`src/websdk/demosclass.ts:1878-1879`). Prefer a provider that accepts the token in a header. If the URL must carry it, keep that URL out of tickets and log forwarders.

### Docs that get published

TypeDoc writes to `docs` (`typedoc.json:5`, `tsconfig.json:35-37`). `.gitignore:13` ignores that directory. `.github/workflows/typedoc.yml:53-56` copies the whole `docs/` tree into the public `demosdk-api-ref` repository on a `release` commit. Anything under `docs/` can become public, including this runbook. Put no secrets there. A local `bun run typedoc` regenerates that directory and can remove this file; it is force-tracked because of the ignore rule.

The same job writes `secrets.API_DOCS_DEPLOY_KEY` to `~/.ssh/id_ed25519` (`.github/workflows/typedoc.yml:38-44`). Rotate that Actions secret and the matching deploy key on `demosdk-api-ref` if the key is exposed. Do not echo the step.

### Packed tarballs

`@kynesyslabs/demosdk` publishes `build/` and then excludes `build/tests` (`package.json:32-39`). `tsc` compiles all of `src/**/*.ts`, tests included, and emits source maps (`tsconfig.json:28`, `tsconfig.json:33-34`). The `!build/tests` line is the only thing keeping compiled tests, and any key that landed in them, out of the tarball. A helper that moved out of `src/tests/` has already shipped a key to consumers once (`src/tests/utils/createTestWorkScript.ts:18-21`). Keep fixtures inside `src/tests/`.

`scripts/test-packed-esm.mjs` typechecks a packed consumer. It does not scan the tarball for secrets. The native package does: `files` is `dist/`, `README.md`, and `LICENSE` (`packages/demos-native/package.json:10-14`), and `verify-release` rejects `src`, `test`, `scripts`, `node_modules`, and `.map` (`packages/demos-native/scripts/verify-release.mjs:63-75`). CI runs that check (`.github/workflows/test.demos-native.yml:35-40`).

Before a root publish, run `npm pack --dry-run --json` and confirm the file list is under `build/`, with no `build/tests`, `.env`, `docs`, `src/`, or `private_key.txt`. Source maps of library files are included. Confirm none of them embed a fixture.

Publish jobs use npm OIDC trusted publishing (`id-token: write`) and `npm publish --provenance --access public` (`.github/workflows/publish.yml:3-6`, `.github/workflows/publish.yml:52-55`; `.github/workflows/publish.demos-native.yml:3-5`, `.github/workflows/publish.demos-native.yml:74-78`). Leave them that way. A long-lived `NPM_TOKEN` is not required. Root publish runs only on `main`, and only when the commit message starts with `release` (`.github/workflows/publish.yml:8-15`, `.github/workflows/publish.yml:32`).

These checkouts set `persist-credentials: false`: `.github/workflows/publish.demos-native.yml:32-34`, `.github/workflows/test.demos-native.yml:27-29`, `.github/workflows/test.offline.yml:19-21`, `.github/workflows/test.messaging-export.yml:33-35`. `.github/workflows/publish.yml:34`, `.github/workflows/typedoc.yml:15-16`, and `.github/workflows/package-esm.yml:24` do not. A checkout without that flag leaves the default token in the workspace. Set the flag when you next touch those jobs, unless the job truly needs to push with the default token. The TypeDoc job pushes with the deploy key, so it does not need the default token.

## 3. Signature domain and chainId

Read `getNetworkInfo()` before signing. The cache is per RPC URL (`src/websdk/demosclass.ts:213-214`, `src/websdk/demosclass.ts:2607-2629`). `connect()` to a different URL drops it (`src/websdk/demosclass.ts:355-370`). An answer with a still-pending fork expires after 30 seconds (`src/websdk/demosclass.ts:238`, `src/websdk/demosclass.ts:2710-2722`). A failed refresh keeps the last good answer so a live process does not flip wire formats (`src/websdk/demosclass.ts:2676-2687`). If the node has never answered, `sign` throws `NetworkInfoUnavailableError` instead of guessing (`src/websdk/demosclass.ts:2731-2733`, `src/websdk/demosclass.ts:2744-2747`).

### Native transactions

`sign` hashes the canonical content, then signs `txSignaturePreimage(hash, chainId, signatureDomain)` (`src/websdk/demosclass.ts:1033-1063`).

- Fork inactive: the signed bytes are the bare 64-character hex hash (`src/websdk/utils/txSignaturePreimage.ts:4-9`, `src/websdk/utils/txSignaturePreimage.ts:33-39`). Any signature over a 64-hex string is a transaction signature. The same bytes are valid on every network that has not activated the fork.
- Fork active: the signed bytes are `demos-tx:v1:<chainId>:<hash>` (`src/websdk/utils/txSignaturePreimage.ts:11-14`, `src/websdk/utils/txSignaturePreimage.ts:21-22`, `src/websdk/utils/txSignaturePreimage.ts:41`). `chainId` comes from the cached network info. A missing or non-numeric `chainId` becomes `0` (`src/websdk/demosclass.ts:2764-2772`). Refuse to sign when `forks.signatureDomain.activated` is true and `chainId` is not the network you mean to use. Do not pass `0` to force a signature.

This file must stay byte-for-byte identical to the node's `src/libs/crypto/txSignaturePreimage.ts` (`src/websdk/utils/txSignaturePreimage.ts:16-18`).

`signMessage` refuses a message that is already a transaction preimage, legacy or domain-separated (`src/websdk/demosclass.ts:1086-1148`, `src/websdk/utils/txSignaturePreimage.ts:44-62`). For a message a third party chooses, call `signMessage(message, { personal: true })`. That signs `\x19Demos Signed Message:\n<byte length><message>` (`src/websdk/utils/personalMessage.ts:21-22`, `src/websdk/utils/personalMessage.ts:32-56`). `{ raw: true }` turns the refusal off (`src/websdk/demosclass.ts:1108-1110`, `src/websdk/demosclass.ts:1138-1142`). Use `raw` only for a protocol message this process built.

Body-bound HTTP auth is a separate domain, `DEMOS_HTTP_AUTH_V2`, and it includes the node's genesis hash, so a captured header cannot be replayed on another network (`src/websdk/utils/bodyBoundAuth.ts:4-13`, `src/websdk/utils/bodyBoundAuth.ts:48-59`). The genesis hash is cached per RPC URL (`src/websdk/demosclass.ts:196-197`, `src/websdk/demosclass.ts:1886-1901`). A 401 clears that cache (`src/websdk/demosclass.ts:1805-1807`).

### Bridge transactions

The on-chain native-bridge transaction goes through `demos.sign`, so it picks up the native domain and `chainId` (`src/bridge/nativeBridge.ts:152-153`).

These helpers do not. They hash `JSON.stringify` of a hand-ordered object with `Hashing.sha256` (64 hex chars, `src/encryption/Hashing.ts:16-18`, `src/encryption/Hashing.ts:43`) and sign that string as UTF-8 with `Cryptography.sign` (`src/encryption/Cryptography.ts:192-205`):

- `generateOperation` (`src/bridge/nativeBridge.ts:84-91`)
- `generateGaslessBridgeSignature` (`src/bridge/nativeBridge.ts:185-199`)
- `generateGaslessDepositSignature` (`src/bridge/nativeBridge.ts:221-231`)
- `generateAtomicDepositAndBridgeSignature` (`src/bridge/nativeBridge.ts:393-409`)

That UTF-8 hex string is the legacy native preimage. `signMessage` would refuse it. These helpers will not. Sign them with a chain key that never signs Demos transactions. Rebuilding the message requires the same key order, because the hash is `JSON.stringify`, not canonical JSON.

Only the atomic helper puts a numeric `chainId` in the signed object (`src/bridge/nativeBridge.ts:399-404`). `generateAtomicDepositAndBridge` defaults that id to Sepolia `11155111`, the contract to a placeholder, and the chain key to `eth.sepolia` (`src/bridge/nativeBridge.ts:468-479`). Pass the real chain id, contract, and chain key on every call. The gasless bridge and deposit messages have no numeric chain id (`src/bridge/nativeBridge.ts:185-195`, `src/bridge/nativeBridge.ts:221-228`). `NODE_ENV` selects `mainnet` or `sepolia` in the chain-key string of the combined flow (`src/bridge/nativeBridge.ts:344-356`). Set `NODE_ENV` deliberately before that call.

### L2PS transactions

Decrypting an encrypted transaction checks the inner signature. With `chainId`, verification tries `demos-tx:v1:<chainId>:<hash>` and then the legacy bare hash (`src/l2ps/l2ps.ts:331-336`, `src/l2ps/l2ps.ts:485-496`). Without `chainId`, only the legacy form is accepted, so a post-fork inner signature fails. A wrong `chainId` still accepts a legacy signature. Pass the `chainId` from `getNetworkInfo()` for that RPC. Any other value throws (`src/l2ps/l2ps.ts:428-433`). `decryptTx` does not check `from_ed25519_address` (`src/l2ps/l2ps.ts:326-328`). Compare that field to `content.from` yourself when the account address matters.

Settlement signs `l2ps-settlement:v2:<chainId>:<l2psUid>:<commitment>` with the account key (`src/l2ps/settlement.ts:24-25`, `src/l2ps/settlement.ts:90-105`). The uid cannot contain `:` and is at most 128 characters, so one message cannot be re-read as another subnet (`src/l2ps/settlement.ts:108-120`). `buildSettledL2PSTransfer` uses `options.chainId` when you pass it, and the node's id otherwise (`src/l2ps/settlement.ts:147-148`, `src/l2ps/settlement.ts:221-224`, `src/l2ps/settlement.ts:241-244`). A caller-supplied id is what gets signed. Pass it only when it equals `getNetworkInfo().chainId`. Settlement requires an ed25519 wallet and a node past the `osDenomination` fork (`src/l2ps/settlement.ts:167-172`, `src/l2ps/settlement.ts:188-192`). The signed message must stay identical to the node's `src/libs/l2ps/settlement/encoding.ts` (`src/l2ps/settlement.ts:6-9`).

Channel, transcript, binding, and agreement signatures use their own prefixes and hash the canonical document with the signature fields removed:

| Prefix | Constant |
| --- | --- |
| `dacs-channelmsg:v1:` | `src/l2ps/channel/canonical.ts:16`, `src/l2ps/channel/canonical.ts:28-37` |
| `dacs-transcript:v1:` | `src/l2ps/channel/canonical.ts:17`, `src/l2ps/channel/canonical.ts:54-59` |
| `dacs-binding:v1:` | `src/l2ps/binding/canonical.ts:15`, `src/l2ps/binding/canonical.ts:24-29` |
| `dacs-agreement:v1:` | `src/l2ps/agreement/canonical.ts:10`, `src/l2ps/agreement/canonical.ts:83-96` |

A signature from one of these domains fails in the others (`src/l2ps/channel/canonical.ts:11-14`, `src/l2ps/agreement/canonical.ts:6-8`). None of the prefixes include `chainId`. The agreement body is caller-supplied (`src/l2ps/agreement/types.ts:38-42`). Put the Demos `chainId` and the genesis hash in the body when the same document must not verify on two networks. The on-chain anchor is the hash of the unsigned document (`src/l2ps/agreement/canonical.ts:63-80`, `src/l2ps/agreement/canonical.ts:99-113`). A chain id placed only inside `signatures` is stripped before hashing (`src/l2ps/agreement/canonical.ts:109-113`, `src/l2ps/channel/canonical.ts:40-44`).

## 4. Credential-leak triage and key rotation

Work in this order. Do not paste the secret into a ticket, a search box, a commit, or a log line. Search for the file path and the environment-variable name.

1. Stop the process that loaded the material. `disconnect()` removes the `Demos` crypto instance from its map and does not wipe bytes (`src/websdk/demosclass.ts:2844-2857`). `Wallet` and `L2PS` keep their own maps (`src/wallet/Wallet.ts:49-53`, `src/l2ps/l2ps.ts:190-200`).
2. Name the class of secret: mnemonic, master-seed hex, plaintext file from `Wallet.save`, L2PS AES key, bridge or chain key, RPC URL token, `API_DOCS_DEPLOY_KEY`, or an npm token from an old `.npmrc`.
3. Find how far it spread: `git log` for the path, Actions logs, the `docs/` tree, and `npm pack --dry-run --json`. A value committed in git, including the fixtures in section 2, is already public to anyone with a clone.
4. Rotate using the matching row below. History rewrite does not recall existing clones. Rotation is the fix.
5. Confirm the new value is absent from the pack listing and from `docs/` before the next `release` commit.

| Material | Rotation |
| --- | --- |
| Demos mnemonic | `newMnemonic()`, then `connectWallet` with the phrase string (`src/websdk/demosclass.ts:341-342`, `src/websdk/demosclass.ts:444-449`). Move funds from the old process, then restart. Switching the old wallet to seed bytes changes its address (`src/encryption/legacySeedWarning.ts:14-16`). |
| 32-byte service secret | New 32 bytes, outside the repo, into `connectWalletFromPrivateKey`. The result is a new address (`src/websdk/demosclass.ts:546-549`, `src/websdk/demosclass.ts:569-574`). |
| File from `saveEncrypted` | Recover from the mnemonic or from a process that still has the key. `loadEncrypted` is not the recovery tool (section 1). Delete the file after the move. |
| File from `Wallet.save` | The file is plaintext (`src/encryption/Cryptography.ts:88-92`). Delete every copy. Rotate the account. |
| L2PS AES key | `L2PS.create()` with no arguments (`src/l2ps/l2ps.ts:178-181`). Old ciphertexts will not decrypt. Distribute the new key out of band. Restart so the old instance leaves the static map. |
| Bridge or chain key | New key in the chain wallet, never in git. Stop calling `Cryptography.sign` helpers with the old key (`src/bridge/nativeBridge.ts:86`, `src/bridge/nativeBridge.ts:198`, `src/bridge/nativeBridge.ts:231`, `src/bridge/nativeBridge.ts:408`). The SDK has no revoke method. |
| RPC token in a URL | Rotate it at the provider. It can already be in error strings (`src/websdk/demosclass.ts:1878-1879`). |
| `API_DOCS_DEPLOY_KEY` | Rotate the Actions secret and the deploy key on `demosdk-api-ref` (`.github/workflows/typedoc.yml:38-44`). |
| npm token | Revoke it at the registry. The publish workflows authenticate with OIDC and do not need a token (`.github/workflows/publish.yml:3-6`). |

The fixtures in `src/tests/utils/wallets.ts` and `src/tests/native.spec.ts:49-51` are in git. Abandon those keys. Do not rotate them into a new commit.

## 5. Pre-release security checklist

- [ ] `git status` shows no `.env`, `.npmrc`, `private_key.txt`, or `hmywallet/` key file. `.env` is not gitignored. `.npmrc` and `docs` are (`.gitignore:13`, `.gitignore:24`).
- [ ] The diff adds no mnemonic, private key, or RPC URL that embeds a token. New examples read `process.env`, as `documentation/demoswork/cookbook.md:31` and `packages/demos-native/README.md:15-16` do.
- [ ] Chain fixtures stay inside `src/tests/`. `npm pack --dry-run --json` lists only `build/` paths, with no `build/tests`, `src/`, `docs/`, `.env`, or `private_key.txt` (`package.json:32-39`, `tsconfig.json:28`, `tsconfig.json:33-34`).
- [ ] `packages/demos-native` `npm run verify:release` is green, including the tarball denylist (`packages/demos-native/scripts/verify-release.mjs:72-75`).
- [ ] New live specs are on the networked deny-list (`jest.offline.config.ts:17-35`) and exit as a failure when their secret is unset.
- [ ] `docs/` contains no secrets. The TypeDoc job publishes that tree (`.github/workflows/typedoc.yml:53-56`).
- [ ] On the target node, `getNetworkInfo().chainId` is the intended network, and `forks.signatureDomain.activated` matches the preimage you expect to sign (`src/websdk/demosclass.ts:2744-2772`).
- [ ] Publish stays on `main`, on a commit whose message starts with `release`, with OIDC and `--provenance` (`.github/workflows/publish.yml:3-15`, `.github/workflows/publish.yml:32`, `.github/workflows/publish.yml:52-55`). No `NPM_TOKEN`.
