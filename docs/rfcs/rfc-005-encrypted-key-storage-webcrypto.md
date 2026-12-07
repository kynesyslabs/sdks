# RFC-005: Encrypted Key Storage and the Browser/Node WebCrypto Boundary

- Status: Proposed
- Envelope: DKS1 version 1
- Runtime in this change: unchanged
- Executable spec: `src/tests/rfcs/rfc005-encrypted-key-storage.spec.ts`

## Why

Key material at rest has no versioned authenticated envelope, and the two ways the SDK creates or writes a private key do not survive the browser bundle or current Node.

`Cryptography.saveEncrypted` and `Cryptography.loadEncrypted` call `crypto.createCipher` and `crypto.createDecipher` with `aes-256-cbc` (`src/encryption/Cryptography.ts:24`, `src/encryption/Cryptography.ts:111`, `src/encryption/Cryptography.ts:129`). Node 22 removed both methods, so that path does not run on current Node. While those methods existed they derived the key with OpenSSL `EVP_BytesToKey` (MD5), stored no random salt and no IV, and neither call site invokes `final()`. The loader then parses the file bytes rather than the decipher output (`src/encryption/Cryptography.ts:132-138`). A legacy file is not a trustworthy round-trip.

`Wallet.generatePasskey` constructs `PasskeyGenerator` (`src/wallet/Wallet.ts:146-149`). That class shells out to `bash` and reads `hmywallet/private_key.txt` from the process working directory (`src/wallet/passkeys/passkeys.ts:30-42`). The browser map sets `fs`, `crypto`, and `child_process` to `false` (`package.json:16`, `package.json:20`, `package.json:27`), and the passkey module imports `child_process` and `fs` at load time (`src/wallet/passkeys/passkeys.ts:1-4`). The wallet module imports it unconditionally (`src/wallet/Wallet.ts:7`).

`ZKIdentity` tells the caller to store the secret encrypted (`src/encryption/zK/identity/ZKIdentity.ts:62-64`) and then keeps the secret as a plain string (`src/encryption/zK/identity/ZKIdentity.ts:65-68`). `getSecret` and `export` return that string (`src/encryption/zK/identity/ZKIdentity.ts:107-109`, `src/encryption/zK/identity/ZKIdentity.ts:248-252`). Secret generation branches on `window.crypto` and `require("crypto")` (`src/encryption/zK/identity/CommitmentService.ts:100-114`), which misses both `globalThis.crypto` and the ESM `node:crypto` specifier. `require` is absent in the ESM build (`package.json` `"type": "module"`).

## Impact

New passphrase-sealed keys use one byte format, DKS1. A reader accepts version 1 with the exact KDF profile below, and fails closed on every other version, KDF id, or parameter. Authentication failure and a wrong passphrase surface as the same error. The plaintext, the passphrase, and the derived key stay out of the error.

The module that implements this RFC must not spawn a process and must not read or write a path, including a path resolved from `process.cwd()`. Callers persist the envelope (IndexedDB, a user-chosen file handle). `Cryptography.validateFilePath` currently roots key files at `process.cwd()` (`src/encryption/Cryptography.ts:52-67`). That helper is not part of the new API.

Browser and Node share one adapter. AES-256-GCM and PBKDF2 go through `SubtleCrypto`. scrypt goes through `node:crypto` and fails closed where scrypt is absent. Random bytes come from `globalThis.crypto.getRandomValues`, with `node:crypto.randomBytes` only when that global is missing. Node 18 is the case the repo already records: `globalThis.crypto` is not there (`src/d402/server/D402Server.ts:365-366`). The bare specifier `"crypto"` stays unused, because the browser map replaces it with `false`.

In-memory redaction stays. `hideSecretFields` makes key fields non-enumerable (`src/encryption/secretFields.ts:26-37`). That is log hygiene. It is not encryption at rest and it does not wipe bytes. The envelope additionally zeroes the derived-key buffers it allocated, in a `finally` block.

This RFC does not change wallets, passkeys, or `Cryptography` on its own. The spike proves the envelope offline and imports none of the SDK.

## Non-goals

- Replacing the ML-KEM AES-GCM frame in `Enigma`. That frame is `iv || ciphertext || tag` under a KEM shared secret (`src/encryption/PQC/enigma.ts:200-222`), with no passphrase and no version. It stays a different protocol. DKS1 is recognized by its magic, so the two formats are not auto-detected as each other.
- Replacing L2PS transaction encryption. L2PS already uses a fresh 96-bit AES-GCM nonce and binds that nonce into AAD (`src/l2ps/l2ps.ts:259-268`). DKS1 follows the same nonce rule for passphrase storage. It does not wrap L2PS payloads.
- Argon2id. OWASP lists Argon2id first. It is not in WebCrypto and not in `node:crypto`, so v1 does not add a package to get it. scrypt is the memory-hard algorithm Node already ships. PBKDF2-SHA-256 is the algorithm SubtleCrypto already ships.
- Moving `typedoc` output. See Placement.

## Current state

| Concern | Where it stands |
| --- | --- |
| Passphrase file encryption | AES-256-CBC via removed `createCipher` / `createDecipher`. No stored salt, no stored IV, `final()` omitted, loader parses the ciphertext. |
| Unencrypted key files | `Cryptography.save` writes the private key as hex or JSON (`src/encryption/Cryptography.ts:88-96`). `Wallet.save` calls it (`src/wallet/Wallet.ts:83-85`). |
| In-memory keys | `Wallet` keeps hex private keys (`src/wallet/Wallet.ts:59-61`). `UnifiedCrypto` keeps a 128-byte `masterSeed` and HKDF-derives per-algorithm seeds (`src/encryption/unifiedCrypto.ts:138-152`, `src/encryption/unifiedCrypto.ts:206-218`, `src/encryption/unifiedCrypto.ts:227-254`). HKDF domain separation stays. The seed is what a passphrase envelope should wrap. |
| Message encryption | `UnifiedCrypto.encrypt` routes ML-KEM+AES or RSA (`src/encryption/unifiedCrypto.ts:347-375`). It is not a passphrase seal. |
| CSPRNG in the browser-facing layer | `EvmCoinFinder` and `Identities` call bare `crypto.getRandomValues` (`src/abstraction/EvmCoinFinder.ts:85-91`, `src/abstraction/Identities.ts:1526-1527`). `artifacts.ts` already prefers `globalThis.crypto.subtle` and falls back when it is missing (`src/encryption/zK/identity/artifacts.ts:36-41`). New code uses that shape, not a bare `crypto` import and not `require`. |
| In-memory keygen that already avoids the shell | `Cryptography.new` draws 32 bytes with `forge.random` and builds an ed25519 key (`src/encryption/Cryptography.ts:68-71`). Passkey generation does not use it. |

## Envelope v1

Name: Demos Key Store, magic `DKS1`, version `1`.

The encoding is raw bytes, big-endian. Callers may base64 it for storage. The crypto module returns bytes.

| Offset | Length | Field |
| ---: | ---: | --- |
| 0 | 4 | Magic `DKS1` (`44 4B 53 31`) |
| 4 | 1 | Version = `1` |
| 5 | 1 | KDF id: `1` scrypt, `2` PBKDF2-SHA-256 |
| 6 | 16 | Salt, CSPRNG |
| 22 | 12 | IV, CSPRNG, 96 bits, unique per seal |
| 34 | 16 | AES-GCM tag, 128 bits |
| 50 | 4 | scrypt `N` as uint32, or `0` when KDF is PBKDF2 |
| 54 | 4 | scrypt `r` as uint32, or `0` |
| 58 | 4 | scrypt `p` as uint32, or `0` |
| 62 | 4 | PBKDF2 iterations as uint32, or `0` when KDF is scrypt |
| 66 | n | Ciphertext, same length as the plaintext |

Header length is 66 bytes. An empty plaintext is a legal seal of a 66-byte envelope.

AEAD is AES-256-GCM with a 128-bit tag. The IV passed to GCM is the 12-byte field. Associated data is every header byte except the tag: offsets `[0, 34)` concatenated with `[50, 66)`. The tag is the GCM output, so it is not fed back into AAD. Binding the IV, the version, the KDF id, the salt, and the cost fields means a flipped header byte fails authentication even if a later reader skips a structural check.

`open` runs structural checks before any KDF and before `decrypt`:

1. Reject an empty passphrase.
2. Reject a buffer shorter than 66 bytes.
3. Reject a magic other than `DKS1`.
4. Reject a version other than `1`.
5. Reject a KDF id other than `1` or `2`.
6. Reject parameters other than the exact v1 profile below.
7. Derive, decrypt, wipe the key in `finally`.

A version mismatch throws `unsupported envelope version` and does not derive a key. A bad tag, a flipped ciphertext byte, and a wrong passphrase all throw `authentication failed`. Those three are the same error on purpose: the message is a fixed string and does not contain the passphrase or the plaintext.

Parameters are an exact match, not a minimum. The cost is chosen before the key exists, so it cannot be authenticated first. Honoring an attacker-supplied `N` would be a memory DoS (`scrypt` at `N = 2^17` already needs 128 MiB). v1 therefore accepts only the profile it seals and refuses every other value before `scrypt` or PBKDF2. Raising the cost is a new version. After a successful open, a migrator re-seals under the new version.

Passphrase bytes are UTF-8 from `TextEncoder`, with no Unicode normalization. An empty string is rejected.

## KDF profiles

OWASP's Password Storage Cheat Sheet, as published for these algorithms, is the source of the floors. v1 locks them exactly.

| KDF id | Algorithm | Profile |
| ---: | --- | --- |
| 1 | scrypt | `N = 131072` (`2^17`), `r = 8`, `p = 1`, 32-byte output. `maxmem = 268435456` (256 MiB). The work needs 128 MiB (`128 * N * r`). Node's default `maxmem` is 32 MiB and throws at this `N`. The adapter passes `maxmem` explicitly. If `scrypt` throws, the error propagates. There is no fallback to PBKDF2. |
| 2 | PBKDF2-HMAC-SHA-256 | `600000` iterations, 32-byte output, via `SubtleCrypto.deriveBits`. |

Node seals with scrypt by default. A browser, which has SubtleCrypto and no `node:crypto.scrypt`, seals with PBKDF2 by default. Either runtime opens a PBKDF2 envelope. A browser without a reviewed scrypt implementation refuses a scrypt envelope. It does not reinterpret the bytes as PBKDF2.

Salt is 16 bytes and IV is 12 bytes, both from the CSPRNG, both new on every seal. A fresh salt means the same passphrase derives a different key each time. A fresh IV is still required so a later cache of derived keys cannot reuse a nonce. AES-GCM nonce reuse under one key loses confidentiality and authentication.

## WebCrypto adapter

Resolution order, both sides ESM-safe:

1. `globalThis.crypto.subtle` for AES-GCM and for PBKDF2.
2. Else `node:crypto`'s `webcrypto.subtle` (the Node 18 case, where the global is missing and the module export still exists on supported Node).
3. If neither subtle exists, throw. Do not emulate AES-GCM in JavaScript.

Random bytes:

1. `globalThis.crypto.getRandomValues`.
2. Else `node:crypto.randomBytes`.

scrypt is `node:crypto.scryptSync` only. Imports use the `node:` specifier. The production module does not import the bare `"crypto"` package, `fs`, `path`, or `child_process`.

`SubtleCrypto.importKey` for the AES key uses `extractable: false`. The raw 32-byte buffer passed into `importKey` is a copy that the adapter zeroes after the import promise resolves. WebCrypto has no API to wipe a `CryptoKey`; the adapter drops the reference. That limit is documented and accepted for v1.

The in-repo pattern to copy is `artifacts.ts`, which already feature-detects `globalThis.crypto.subtle` (`src/encryption/zK/identity/artifacts.ts:36-41`). The adapter generalizes that detection instead of adding another `window` / `require` split like `CommitmentService.generateSecret`.

## Zeroization

- The scrypt output buffer and the PBKDF2 `ArrayBuffer` view are copied into the working key and then filled with zeroes.
- The UTF-8 passphrase buffer is filled with zeroes before `deriveKey` returns. A JavaScript string cannot be wiped; callers drop their reference. The error path does not interpolate the passphrase.
- `seal` and `open` fill the working key with zeroes in `finally`, including when GCM throws.
- `hideSecretFields` continues to cover `masterSeed`, wallet key fields, and the ZK secret so logs and `JSON.stringify` do not walk them (`src/encryption/secretFields.ts:9-18`). Wallet hex strings (`src/wallet/Wallet.ts:59-61`) are immutable copies and are outside what a buffer wipe can fix. A later change can keep private keys only as `Uint8Array`.

## No shell and no cwd

The production module's guarantee:

- No `child_process`, no `exec`, no `bash`, no shell script.
- No `fs` read or write.
- No `process.cwd()`, and no `path.resolve` of a caller-supplied relative path.

`PasskeyGenerator.generate` is the behavior this guarantee replaces. It runs ``bash "<module>/hmywallet/generate.sh"`` and then `readFileSync("hmywallet/private_key.txt")`, which is relative to the working directory, and deletes that file (`src/wallet/passkeys/passkeys.ts:16-17`, `src/wallet/passkeys/passkeys.ts:30-42`). A browser cannot run that sequence. A Node process should not write a private key into the cwd between the script and the read.

Replacement for new passkeys: 32 CSPRNG bytes from the adapter, sealed with DKS1 when a passphrase is set, returned in memory when one is not. No intermediate file.

## Migration

`open` accepts DKS1 only. A buffer shorter than 66 bytes throws `truncated envelope`. A buffer of at least 66 bytes that does not start with `DKS1` throws `unrecognized envelope`. Both happen before any KDF. A legacy hex file from `saveEncrypted` takes the second path. Falling through into `createDecipher` would turn a corrupt DKS1 blob into a downgrade.

A separate `migrate(bytes, passphrase)` is the only legacy entry, and it is not part of the spike:

1. If the bytes start with `DKS1` and version is 1, `open` them and return the plaintext. The caller re-seals when it wants a newer version.
2. If the magic is `DKS` and the version is anything else, fail closed. Do not try the legacy cipher.
3. Otherwise, attempt the legacy CBC decrypt only behind this explicit migrator. On success, the caller seals a DKS1 envelope and discards the legacy bytes. The migrator never writes the legacy format.
4. On failure, throw a fixed error. Do not emit a partial key.

Legacy success cannot be assumed. `saveEncrypted` omits `final()`, and `loadEncrypted` feeds the ciphertext into `loadFromHex` / `loadFromBufferString` (`src/encryption/Cryptography.ts:105-140`). A migration implementation has to be checked against fixtures of real files produced by the Node versions that still had `createCipher`. Where those fixtures do not decrypt, migration fails closed rather than guessing a padding or encoding fix. `createCipher` is gone on Node 22, so the migrator needs a small local `EVP_BytesToKey` only for that explicit path, or it runs on a Node that still has the old API. That compatibility code stays out of `seal` / `open` and out of the browser bundle.

What to seal once the runtime is wired up, in order:

1. `UnifiedCrypto` master seed (128 bytes). Derived ed25519, Falcon, ML-DSA, ML-KEM, and RSA keys are reproducible from it via HKDF (`src/encryption/unifiedCrypto.ts:227-254`).
2. `ZKIdentity.export()` (`providerId`, `secret`), which the class already documents as backup material (`src/encryption/zK/identity/ZKIdentity.ts:240-252`).
3. New passkey bytes, instead of `Wallet.generatePasskey`.

`Cryptography.save` plaintext files get the same treatment: read once through the migrator, seal as DKS1, stop writing hex private keys from new call sites.

## Spike

`src/tests/rfcs/rfc005-encrypted-key-storage.spec.ts` is the reference behavior for this layout. It is a Jest file, it runs offline, and it does not import the SDK, `fs`, or `child_process`.

It seals and opens with the profiles above and checks all of the following:

- Round-trip of binary plaintext under scrypt, including the magic, version, KDF id, recorded parameters, and length.
- Round-trip under PBKDF2-SHA-256 through `SubtleCrypto.deriveBits`.
- A flipped authentication tag is `authentication failed`.
- A flipped ciphertext byte is `authentication failed`.
- A wrong passphrase is `authentication failed`.
- Three seals of the same plaintext and passphrase use three IVs and three salts.
- Version `2` throws `unsupported envelope version` and does not call the KDF.
- A lowered scrypt `N`, and a KDF id outside `{1, 2}`, throw before the KDF.
- A buffer shorter than the header throws `truncated envelope` before the KDF. A buffer of header length or more whose magic is not `DKS1` throws `unrecognized envelope` before the KDF.
- An empty passphrase is rejected before the KDF.
- Every 32-byte key buffer the spike allocated is zeroes after `seal` and `open` return.
- The adapter returns `globalThis.crypto.subtle` when it is present, and `node:crypto` `webcrypto.subtle` when the primary crypto object is absent. Random bytes fall back to `node:crypto.randomBytes` on the same condition.

The spike is the normative byte layout until a production module lands. A production port has to match it byte for byte, including the exact profiles, the AAD span, and the error strings above.

## Placement

This file lives at `docs/rfcs/` because that is the RFC path for this change. The `docs` directory is gitignored (`.gitignore:13`), and `typedoc` writes into that same directory (`tsconfig.json:37`). The RFC is force-tracked so the ignore rule does not drop it. A typedoc run that clears `docs/` removes this file from the worktree. A follow-up should point `typedocOptions.out` somewhere else and stop ignoring `docs/rfcs`. This RFC does not change `.gitignore` or `tsconfig.json`.

## Follow-ups

1. Add a production module that is this spike's API (`seal`, `open`) plus an explicit `migrate`, and point `Wallet` and `UnifiedCrypto` persistence at it.
2. Stop importing `PasskeyGenerator` from the wallet entry so the browser graph does not contain a shell-out.
3. Generate ZK secrets through the adapter, and document sealing `export()` as the backup path the constructor comment already asks for.
4. Move typedoc's output directory off `docs`, and stop ignoring `docs/rfcs`, so this RFC is not force-tracked.
5. Revisit Argon2id only when one reviewed implementation is acceptable on both browser and Node. That is a new envelope version, not a silent change to v1 parameters.
