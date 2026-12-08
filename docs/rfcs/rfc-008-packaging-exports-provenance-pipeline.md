# RFC-008: ESM packaging, subpath exports, and the provenance release pipeline

Status: Proposed.

Package: `@kynesyslabs/demosdk` 4.0.25, the root package.

`packages/demos-native` already publishes with `engines`, `publishConfig.provenance`, an SBOM, and `--ignore-scripts`. This RFC does not change that package. It is the precedent for the root package.

## Why

A subpath in `exports` can name a file the tarball does not contain. The only check that runs before pack looks at four files in the top of `build/`. The publish job can run dependency lifecycle scripts. Provenance is a flag on one workflow command, not a field in the manifest, so a publish that skips that command ships with no attestation. There is no checksum record to compare when `latest` has to move back to an older version.

## Impact

Once this contract is wired into the publish job, a release stops before `npm publish` when any of these are true:

- An `exports` target is not a file in the tarball. A `*` pattern matches one path segment, and at least one packed file must match it.
- The tarball contains a dotfile, a test fixture, or an env file.
- `engines.node` is missing, rejects Node 20.19.0 or 22.18.0, or accepts Node 18.20.4 or 20.18.9.
- `publishConfig.provenance` is not `true`.

The same job installs with `--ignore-scripts` and `--engine-strict`, runs an ESM import smoke and a CJS refusal smoke on Node 20.19.0 and Node 22.18.0, and uploads a SHA-256 file manifest plus a CycloneDX SBOM. Rollback moves the `latest` dist-tag and deprecates the bad version. It does not unpublish the version, and it does not delete the Sigstore attestation.

This document and the offline spike do not change `package.json`, the publish workflow, or the tarball.

## Current package

### Identity and compiler

`package.json:2-7` sets the name, version `4.0.25`, `"type": "module"`, `packageManager` `bun@1.4.4`, `main` `build/index.js`, and `types` `build/index.d.ts`. The file has no `engines` field. `scripts` starts at `package.json:87`.

`tsconfig.json:4-15` emits one ES module graph: `outDir` `./build`, `rootDir` `.`, `declaration` true, `target` `es2020`, `module` `ESNext`, `moduleResolution` `bundler`. `tsconfig.json:28` emits source maps. `tsconfig.json:32-33` compiles `src/**/*.ts` and skips `src/**/archive/**/*`. `tsconfig.json:41-45` sets `module: CommonJS` only for ts-node. That setting does not apply to the published build.

Because `rootDir` is `.`, `tsc` writes `build/src/...`. `package.json:90` then moves `build/src/*` up to `build/` and deletes `build/src`. Every subpath below points at the moved path. If the move does not run, `tsc` can succeed and every subpath can still 404.

`package.json:91` copies `tlsn-js` wasm, JS, and `snippets/` into `build/tlsnotary/wasm/`.

`packages/demos-native/tsconfig.json:3-6` is a separate emit (`NodeNext`, `outDir` `dist`). `packages/demos-native/test/packed-consumer/tsconfig.json:2-8` typechecks a packed consumer and emits nothing. Neither file describes the root tarball.

### Export map

`package.json:40-86` is the public map. The package root is the only conditional entry (`package.json:41-48`):

| Conditions | Target |
| --- | --- |
| `node.types` | `./build/index.node.d.ts` |
| `node.default` | `./build/index.node.js` |
| `types` | `./build/index.d.ts` |
| `default` | `./build/index.js` |

There is no `import` condition and no `require` condition. Both Node and the default condition point at ESM `.js` files. `"type": "module"` makes those files ES modules.

The other 37 keys are strings, except `./tlsnotary/wasm/*`.

| Subpath | Target | Line |
| --- | --- | --- |
| `./types` | `./build/types/index.js` | 49 |
| `./websdk` | `./build/websdk/index.js` | 50 |
| `./demoswork` | `./build/demoswork/index.js` | 51 |
| `./xmcore` | `./build/multichain/core/index.js` | 52 |
| `./xmcore/evm` | `./build/multichain/core/evm.js` | 53 |
| `./xmcore/ibc` | `./build/multichain/core/ibc.js` | 54 |
| `./xmcore/multiversx` | `./build/multichain/core/multiversx.js` | 55 |
| `./xmcore/solana` | `./build/multichain/core/solana.js` | 56 |
| `./xmcore/ton` | `./build/multichain/core/ton.js` | 57 |
| `./xmcore/xrpl` | `./build/multichain/core/xrp.js` | 58 |
| `./xmcore/btc` | `./build/multichain/core/btc.js` | 59 |
| `./xmcore/aptos` | `./build/multichain/core/aptos.js` | 60 |
| `./xmcore/near` | `./build/multichain/core/near.js` | 61 |
| `./xmcore/tron` | `./build/multichain/core/tron.js` | 62 |
| `./xm-websdk` | `./build/multichain/websdk/index.js` | 63 |
| `./xm-localsdk` | `./build/multichain/localsdk/index.js` | 64 |
| `./wallet` | `./build/wallet/index.js` | 65 |
| `./abstraction` | `./build/abstraction/index.js` | 66 |
| `./instant-messaging` | `./build/instant_messaging/index.js` | 67 |
| `./l2ps` | `./build/l2ps/index.js` | 68 |
| `./utils` | `./build/utils/index.js` | 69 |
| `./encryption` | `./build/encryption/index.js` | 70 |
| `./bridge` | `./build/bridge/index.js` | 71 |
| `./bridge/rubic` | `./build/bridge/rubic.js` | 72 |
| `./storage` | `./build/storage/index.js` | 73 |
| `./d402` | `./build/d402/index.js` | 74 |
| `./d402/server` | `./build/d402/server/index.js` | 75 |
| `./d402/client` | `./build/d402/client/index.js` | 76 |
| `./keyserver` | `./build/keyserver/index.js` | 77 |
| `./tlsnotary` | `./build/tlsnotary/index.js` | 78 |
| `./tlsnotary/service` | `./build/tlsnotary/service.js` | 79 |
| `./tlsnotary/webpack` | `./build/tlsnotary/webpack.js` | 80 |
| `./tlsnotary/auto-init` | `./build/tlsnotary/auto-init.js` | 81 |
| `./tlsnotary/wasm/*` | `./build/tlsnotary/wasm/*` | 82 |
| `./identity` | `./build/identity/index.js` | 83 |
| `./identity/cci` | `./build/identity/cci/index.js` | 84 |
| `./identity/vlei` | `./build/identity/vlei/index.js` | 85 |

`./xmcore/xrpl` points at `xrp.js` on purpose. The verifier checks that the named file is packed. It does not rename it.

Subpath strings do not set a `types` condition. TypeScript resolves the sibling `.d.ts` for a relative `.js` target. `declaration` is true (`tsconfig.json:7`) and `files` includes `build/`, so those declarations are packed. This verifier does not require a sibling `.d.ts` unless `exports` names it. The root entry names its `.d.ts` files, and those four names are checked.

`*` in Node matches inside one path segment. `./tlsnotary/wasm/*` covers a file directly in that directory. It does not cover `build/tlsnotary/wasm/snippets/...`, which `package.json:91` still copies. Those nested files are packed bytes. They do not satisfy the pattern. The pattern needs at least one direct file.

`package.json:29-31` marks one side-effect module, `./build/tlsnotary/worker.js`. The verifier does not read `sideEffects`.

### Files field

`package.json:32-39` publishes `build/`, repeats four root entry files, and negates `build/tests`. The four repeated paths add nothing once `build/` is included. `!build/tests` drops that directory only. A compiled test outside it, a `.env` file, and a dotfile under `build/` still match `build/`. Source maps match too, because `sourceMap` is true.

The negation is not evidence. The gate reads the file list from `npm pack --json`. If that list contains `build/tests/hidden.js`, the package fails even when `files` contains `!build/tests`.

### Publish gates

`.github/workflows/publish.yml:4-6` grants `contents: read` and `id-token: write` for OIDC trusted publishing. `.github/workflows/publish.yml:12-15` runs on a push to `main` and on `workflow_dispatch`. `.github/workflows/publish.yml:21-23` uses the concurrency group `publish-demosdk` and does not cancel the in-flight run. `.github/workflows/publish.yml:32` publishes only when the ref is `refs/heads/main` and `github.event.head_commit.message` starts with `release`. A manual dispatch has no `head_commit`, so the job condition is false and the dispatch publishes nothing.

The job installs Bun `1.4.4` (`.github/workflows/publish.yml:38`), Node `22.18.0` (`.github/workflows/publish.yml:42`), and npm `11.5.1` (`.github/workflows/publish.yml:45`). It installs dependencies with `bun install --frozen-lockfile` and no `--ignore-scripts` (`.github/workflows/publish.yml:47`), builds (`.github/workflows/publish.yml:49`), and runs `npm publish --provenance --access public --tag latest` (`.github/workflows/publish.yml:55`).

The root manifest has no `publishConfig`. Provenance is requested only when that command line is the command that runs.

### Checks that already exist

`package.json:88` runs `scripts/check-root-entrypoints.mjs` on prepack. That script reads `exports["."]` (`scripts/check-root-entrypoints.mjs:4`) and requires the four root files to be present as files in the `build/` directory listing (`scripts/check-root-entrypoints.mjs:12-16`). It does not walk subpaths, wildcards, or the tarball.

`.github/workflows/package-esm.yml:20-22` imports the packed package on Node `20.19.0` and on floating Node `22`. The install uses `bun install --frozen-lockfile --ignore-scripts` (`.github/workflows/package-esm.yml:34`). `scripts/test-packed-esm.mjs:45-50` skips wildcard keys and `./bridge/rubic` for the runtime import, and `scripts/test-packed-esm.mjs:99` installs the consumer with `--ignore-scripts`.

`.github/workflows/test.offline.yml:29` and `.github/workflows/test.messaging-export.yml:43` also pass `--ignore-scripts`. The publish install does not.

`packages/demos-native/package.json:7-9` sets `engines.node` to `>=20.19.0`. `packages/demos-native/package.json:55-58` sets `publishConfig.provenance` and `access: public`. `packages/demos-native/scripts/verify-release.mjs:72-75` rejects `src`, `test`, `scripts`, `node_modules`, and `.map` files in the packed list. `packages/demos-native/scripts/verify-release.mjs:84-90` installs the consumer with `--omit=dev`, `--engine-strict`, and `--ignore-scripts`. `packages/demos-native/scripts/verify-consumer-sboms.mjs:36-44` requires a CycloneDX SBOM whose components match the installed tree. `.github/workflows/publish.demos-native.yml:74-78` publishes with `--provenance` after that verification, and `.github/workflows/publish.demos-native.yml:67-73` uploads the evidence.

The root package has no equivalent gate.

## Decision

The published root package stays a single ESM emit. A second CommonJS emit is not part of this RFC. The CJS column of the smoke matrix is a closed refusal until a later RFC adds a `require` condition and a real CJS target.

### Manifest-to-tarball verifier

Input is the parsed manifest and `files[].path` from `npm pack --json`.

Normalize each packed path. Replace backslashes with slashes, strip one leading `./`, and strip one leading `package/` segment. `npm pack` always uses `package` as the directory name inside the tarball.

Walk `exports`:

- A string is a target. An array walks each entry. An object walks each condition. `null` means that condition is absent and names no file.
- A string that does not start with `./` fails. Export targets in this package are relative files.
- A target with no `*` must equal one normalized path.
- A target with `*` compiles each `*` to `[^/]*`. At least one packed path must match. Zero matches fails. A nested file does not match.

Leak check, first match wins, on every normalized path:

1. The path is absolute, or a segment is `..`. Reason: `escapes-package`.
2. The basename is `.env`, starts with `.env.`, or ends with `.env`. Reason: `env-file`.
3. A segment is `test`, `tests`, `__tests__`, `__fixtures__`, or `fixtures`. Or the basename is a `*.spec.*` or `*.test.*` JavaScript or TypeScript file, or is `test.*` or `spec.*` with those extensions. Reason: `test-fixture`.
4. Any other segment starts with `.`. Reason: `dotfile`.

`package.json`, `README.md`, and `LICENSE` do not match these rules.

`files` is not read. A negation cannot clear a path that `npm pack` listed.

Engines:

- `engines.node` must be a non-empty string. Otherwise the result is `missing-engines`.
- The string must be a conjunction of comparators (`>=`, `>`, `<=`, `<`, `=`) and `major.minor.patch` versions. `*`, `||`, and a caret or tilde fail as unparsed.
- The range must accept `20.19.0` and `22.18.0`.
- The range must reject `18.20.4` and `20.18.9`.

`20.19.0` is the lower Node in `.github/workflows/package-esm.yml:21`. `22.18.0` is the Node that publishes (`.github/workflows/publish.yml:42`). The accepted spelling for the manifest is `>=20.19.0`, the same floor as `packages/demos-native/package.json:8`. An upper bound is allowed when both required versions still match, for example `>=20.19.0 <23.0.0`.

Provenance:

- `publishConfig.provenance` must be boolean `true`. A missing field, `false`, or the string `"true"` fails.

The prepack script stays a local fast check. It is not this gate.

The offline spike implements this verifier in `src/tests/rfcs/rfc008-packaging-exports-provenance.spec.ts`. It does not run `npm pack`, does not install a consumer, and does not read the environment. Against the root manifest and a file list built from the export targets, the only failures are `missing-engines` and `missing-provenance`. Adding those two fields is a later change to `package.json`. That change updates the expected issue list in the same pull request.

### ESM and CJS smoke matrix

After the verifier passes, the publish job packs once and installs that tarball into four temporary consumers. Every install uses `npm install --ignore-scripts --engine-strict --omit=optional` of the tarball.

| Cell | Node | Consumer | Action | Pass condition |
| --- | --- | --- | --- | --- |
| ESM | 20.19.0 | `"type": "module"` | Dynamic `import` of every export key that has no `*` | Each import resolves. `./bridge/rubic` stays optional and is imported only in the cell that also installs `rubic-sdk`. |
| ESM | 22.18.0 | `"type": "module"` | Same imports | Each import resolves. |
| CJS | 20.19.0 | `"type": "commonjs"` | `require` of `@kynesyslabs/demosdk` and `@kynesyslabs/demosdk/websdk` | The call throws `ERR_REQUIRE_ESM`. |
| CJS | 22.18.0 | `"type": "commonjs"` | Same `require` calls | The call throws `ERR_REQUIRE_ESM`. |

A CJS cell that manages to load the package is a failure. There is no `require` condition today (`package.json:40-86`). A successful `require` would mean `"type": "module"` was dropped or a `require` target appeared without a CJS emit.

Floating Node `22` in `.github/workflows/package-esm.yml:22` can stay as a pull-request check. The release matrix uses the two pinned versions above. The Node that builds the tarball is one of the Nodes that imports it.

`scripts/test-packed-esm.mjs` remains the behavioral import smoke for pull requests. The release matrix adds the CJS refusal cells and pins Node 22.18.0. It does not replace the existing assertions inside that script.

### Lifecycle scripts

The publish install uses `bun install --frozen-lockfile --ignore-scripts`, matching `.github/workflows/package-esm.yml:34`. Dependency `postinstall` scripts do not run on the release runner.

Consumer smokes keep `--ignore-scripts`, which `scripts/test-packed-esm.mjs:99` and `packages/demos-native/scripts/verify-release.mjs:88` already pass.

`package.json:89` is a published `postinstall` that copies `.github/hooks/pre-commit` into `.git/hooks` and hides failure with `|| true`. The hook path is not in `files`, so the copy fails for a consumer and the error is discarded. The script still runs for every install that does not pass `--ignore-scripts`. This RFC does not edit that line. The follow-up deletes `postinstall` from the published manifest. `package.json:96` already copies the same hook under `setup:hooks`, which is the developer command.

The smoke proves the package imports when scripts are ignored. A script that ran is not a passing signal.

### Provenance

Keep the OIDC permissions at `.github/workflows/publish.yml:4-6`. Do not grant `contents: write` on this job.

Add `publishConfig.provenance: true` and `publishConfig.access: "public"` on the root manifest, matching `packages/demos-native/package.json:55-58`. Keep the CLI as `npm publish --provenance --access public --tag latest`.

`npm publish --provenance` fails when the OIDC token is absent. The manifest flag makes a publish from a checkout request provenance even when the operator omits the flag. npm `11.5.1` stays the minimum on the runner (`.github/workflows/publish.yml:45`).

After a successful publish, the job runs `npm view @kynesyslabs/demosdk@<version> --json` and fails when `dist.attestations.provenance` is missing. The release manifest records the workflow run URL. The Sigstore statement stays on the registry for the life of that version.

### Checksum manifest and SBOM

The publish job writes an artifact named `demosdk-<version>-release-manifest`. It is not committed.

`demosdk-release-manifest.json` uses schema `demosdk-release-manifest/v1` and contains:

- `name` and `version` from the packed manifest.
- `gitSha` from `github.sha`, and the workflow run URL.
- `tarball.filename`, `tarball.sha256` as lowercase hex of the tarball bytes, and `tarball.integrity` copied from `npm pack --json`. The registry stores that integrity on `dist.integrity`.
- `files`, sorted by path. Each entry is `{ path, sha256 }` of the file bytes, not the tar header.
- `engines.node` and `provenance.requested: true`.
- `exportCheck: "pass"` after the verifier returns no issues.
- `sbom.bomFormat: "CycloneDX"` and `sbom.sha256` of the SBOM bytes.

`sbom.cdx.json` is the CycloneDX document from `npm sbom --omit=dev --sbom-format cyclonedx`, stored beside the manifest. The native package already checks that shape (`packages/demos-native/scripts/verify-consumer-sboms.mjs:36-44`) and uploads the evidence (`.github/workflows/publish.demos-native.yml:67-73`). The root artifact follows that pattern and adds per-file SHA-256.

SHA-256 is the digest this manifest records. The npm `integrity` string is stored as well because that is the value rollback compares on the registry. The manifest does not record MD5.

### Rollback

The publish credential is the OIDC trust on `publish-demosdk`. This RFC does not add an npm token.

1. Do not push another commit whose message starts with `release` while the bad version is `latest`. The concurrency group runs one publish at a time and will not cancel it (`.github/workflows/publish.yml:21-23`).
2. If the workflow has not finished `npm publish`, cancel the run. The version is not on the registry. Stop.
3. If the version is on the registry, point `latest` at the previous good version with `npm dist-tag add @kynesyslabs/demosdk@<good> latest`. Confirm `npm view @kynesyslabs/demosdk dist-tags.latest` is `<good>`.
4. Deprecate the bad version with `npm deprecate @kynesyslabs/demosdk@<bad> "<reason>"`. Do not `npm unpublish`. Unpublish breaks installs that already resolved the version, and it does not remove the attestation.
5. Compare the restored version with the good release manifest. `npm view @kynesyslabs/demosdk@<good> dist.integrity` must equal `tarball.integrity` in that manifest.
6. Ship the fix as a new version through the same gates. The bad version stays deprecated and stays attested.

`workflow_dispatch` on `.github/workflows/publish.yml` does not publish, because `.github/workflows/publish.yml:32` requires a push commit message. Dispatch is not a rollback button. Dist-tag and deprecate run from a trusted publisher. This RFC does not add a second workflow for them.

A release of the same version number is not a rollback. npm will not accept the same version again. The fix is a new version. The dist-tag move is what consumers of `latest` pick up before that version exists.

## Spike

`src/tests/rfcs/rfc008-packaging-exports-provenance.spec.ts` is the executable form of the verifier section. Jest loads it with the repo ts-jest config. The spec has no `test.only` and no `test.skip`. It reads `package.json` from the repo root and feeds the verifier in-memory file lists.

`docs/` is gitignored (`.gitignore:13`) because typedoc writes API docs there (`tsconfig.json:36-37`). This RFC is tracked anyway. Typedoc cleans its output directory by default, so a typedoc run can delete this file. A follow-up should point `typedocOptions.out` at a directory that is not the RFC tree. This RFC does not change `tsconfig.json`.

## Follow-ups

These edit existing files, so they are separate from this RFC:

1. Add `engines.node` `>=20.19.0` and `publishConfig.provenance: true` to the root manifest. Remove `postinstall` from that manifest.
2. Add `--ignore-scripts` to the publish install.
3. Run the verifier on `npm pack --json` in the publish job, before `npm publish`.
4. Add the four-cell smoke, the checksum manifest, and the CycloneDX artifact.
5. Fail the job when `dist.attestations.provenance` is missing after publish.

## Out of scope

- A second CommonJS emit, and any `require` condition, until the CJS smoke is redefined to expect a real target.
- Changes to `packages/demos-native`.
- Treating source maps as leaks. `packages/demos-native/scripts/verify-release.mjs:74` rejects `*.map`. The root verifier does not, yet. Maps can embed original source. Excluding them is a `files` change in a follow-up.
- Requiring a sibling `.d.ts` for a subpath that does not name one.
- `npm unpublish`, and any attempt to delete a Sigstore attestation.
