# RFC-007: Deterministic Offline Security and Secret-Scan Gates

Status: Proposed
Scope: CI policy for `@kynesyslabs/demosdk`. This document does not change workflows, scripts, or the published package.

## Problem

Pull request CI can stay green while three different gates are skipped or aimed at the wrong bytes.

The offline Jest job is a required-style check with no path filter, read-only permissions, commit-pinned actions, a frozen lockfile, and lifecycle scripts disabled (`.github/workflows/test.offline.yml:5-7`, `.github/workflows/test.offline.yml:19-32`, `package.json:118`). It is not a deterministic offline tier. The config says the run does not block or detect network access (`jest.offline.config.ts:10-12`). The only extra setup replaces `process.exit` so a spec cannot end the run with status 0 (`jest.offline.setup.ts:4-6`). Specs that need a node, a chain, or `.env` are a deny-list (`jest.offline.config.ts:17-50`), including the identity scripts whose npm aliases load `dotenv` (`package.json:103-104`, `jest.offline.config.ts:29-30`). A new spec is offline only because a reviewer noticed.

Focused tests are invisible to that job. `jest.config.ts:5-31` sets no failure for `.only` or `.skip`, and `.eslintrc.cjs:11-18` does not load a Jest plugin. Jest still exits 0 when a file runs only its focused cases. `src/tests/encryption/ucrypto.spec.ts:275`, `src/tests/encryption/ucrypto.spec.ts:384`, and `src/tests/encryption/ucrypto.spec.ts:395` are `.only` / `describe.only` and are not on the deny-list, so the offline job runs that file in focused form. The same pattern is how the networked specs are written: `src/tests/native.spec.ts:75`, `src/tests/storagePrograms.spec.ts:24`, `src/tests/demoswork.spec.ts:20`, `src/tests/demoswork.spec.ts:52`, `src/tests/demoswork.spec.ts:110`, `src/tests/abstraction/identities.spec.ts:25`, `src/tests/abstraction/identities.spec.ts:140`, `src/tests/abstraction/identities.pqc.spec.ts:17`, `src/tests/abstraction/identities.pqc.spec.ts:27`, `src/tests/abstraction/identities.web2.spec.ts:36`, `src/tests/abstraction/referrals.spec.ts:22`, `src/tests/multichain/bitcoin.spec.ts:20`, `src/tests/multichain/bitcoin.spec.ts:68`, `src/tests/multichain/solana.spec.ts:93`. `src/tests/multichain/aptos.node.spec.ts:13` and `src/tests/multichain/aptos.node.spec.ts:245` are `node:test`, and `package.json:116` has a script that passes `--test-only`. `src/tests/communication/index.ts:66` is the same shape but is not a Jest filename, so neither `jest` nor the offline config collects it. Several of those networked files also call `process.exit(0)` when `FUNDED_MNEMONIC` is unset (`src/tests/web2.spec.ts:7-9`, `src/tests/native.spec.ts:41-43`, `src/tests/storagePrograms.spec.ts:15-17`), which is why the offline setup treats `process.exit` as a failure. `.skip` is unreviewed too. `src/tests/tlsnLaunchFlow.spec.ts:229` chooses `it` or `it.skip` at runtime, so a textual ban and a runtime ban are different tools.

Secret scanning does not look at the artifact a consumer installs. `src/tests/packagedSecrets.spec.ts:11-12` and `src/tests/packagedSecrets.spec.ts:74-85` walk `src/**/*.ts` and skip any directory named `tests` or `archive`. The published surface is `build/`, with `build/tests` excluded (`package.json:32-38`). `build/` is gitignored (`.gitignore:3`), so a git scan never sees the bytes `npm publish` uploads. The walker is also off in CI: `jest.offline.config.ts:52-56` drops `packagedSecrets.spec.ts` because the three SHA-256 pins in `src/encryption/zK/identity/artifacts.ts:22`, `src/encryption/zK/identity/artifacts.ts:26`, and `src/encryption/zK/identity/artifacts.ts:30` match the 64-hex literal rule (`src/tests/packagedSecrets.spec.ts:14-15`). Those digests are integrity pins (`src/encryption/zK/identity/artifacts.ts:1-6`), and the allowlist today is the all-zero digest plus one named genesis hash (`src/tests/packagedSecrets.spec.ts:68-72`). Base58 shapes for XRP seeds, Solana secret keys, and Bitcoin WIF are entropy-filtered at 4 bits per character (`src/tests/packagedSecrets.spec.ts:25-34`, `src/tests/packagedSecrets.spec.ts:59-60`). Hex is shape-only and exactly 64 characters, so a longer hex literal is invisible to that rule. Credential-shaped literals in networked specs are cited here by location only and are not reproduced: `src/tests/abstraction/identities.pqc.spec.ts:12`, `src/tests/native.spec.ts:49-51`, `src/tests/encryption/ucrypto.spec.ts:397`.

The org security gate is a different scan, and it is not pinned. `.github/workflows/security-gate.yml:14` calls `kynesyslabs/.github` at `@main` and passes no `gate-ref`, so the rules float with that default. The reusable workflow runs gitleaks on the commit range `base..head`, loads ignore files from the base commit, and downloads gitleaks and trivy over the network. It does not open an npm tarball. Local pack checks do not either: `scripts/test-packed-esm.mjs:167-172` packs the root package and typechecks a consumer, and `packages/demos-native/scripts/verify-release.mjs:64-75` asserts the native tarball's paths and then runs `npm audit` (`packages/demos-native/scripts/verify-release.mjs:34-46`). There is no `.gitleaksignore` in this repo.

Action pins are already the policy of the offline job and are already violated next to it. `src/tests/offlineSuite.spec.ts:50-55` requires every `uses:` in the offline workflow to be a lowercase 40-hex commit. That holds for `.github/workflows/test.offline.yml:19`, `.github/workflows/test.offline.yml:22`, `.github/workflows/test.offline.yml:25`, and for the packed-ESM and messaging workflows (`.github/workflows/package-esm.yml:24`, `.github/workflows/package-esm.yml:26`, `.github/workflows/package-esm.yml:30`, `.github/workflows/test.messaging-export.yml:33`, `.github/workflows/test.messaging-export.yml:36`, `.github/workflows/test.messaging-export.yml:39`). Floating refs remain in `.github/workflows/publish.yml:34`, `.github/workflows/publish.yml:40` (the Bun setup on `.github/workflows/publish.yml:36` is pinned), `.github/workflows/publish.demos-native.yml:32`, `.github/workflows/publish.demos-native.yml:35` (upload-artifact on `.github/workflows/publish.demos-native.yml:69` is pinned), `.github/workflows/test.demos-native.yml:27`, `.github/workflows/test.demos-native.yml:30`, `.github/workflows/test.multichain.yml:18`, `.github/workflows/test.multichain.yml:20`, `.github/workflows/typedoc.yml:16`, and `.github/workflows/typedoc.yml:19`.

Other jobs are easy to miss entirely. Chain tests run on push with a path filter, not on pull requests (`.github/workflows/test.multichain.yml:7-11`), and install with lifecycle scripts (`.github/workflows/test.multichain.yml:24`). Messaging and native package checks are path-filtered (`.github/workflows/test.messaging-export.yml:6-22`, `.github/workflows/test.demos-native.yml:6-16`). The offline workflow's own header says a path filter on a required check never reports and blocks the merge (`.github/workflows/test.offline.yml:5-7`). The pre-commit hook builds, and it skips that build for a `DEBUG` or `TEMP` subject, `GIT_SKIP_BUILD`, or `--no-verify` (`.github/hooks/pre-commit:13-23`, `.github/hooks/pre-commit:42-53`). The pre-push hook builds only when the message starts with `release` (`.github/hooks/pre-push:5-34`). Neither hook scans secrets or focused tests. Publish installs without `--ignore-scripts` (`.github/workflows/publish.yml:47`).

## Decision

Add one required, zero-network pull-request job, separate from "run the offline specs," that fails closed on three static checks: focused and skipped tests, credential and RPC-token patterns in shipped source and in the packed tarball, and unpinned GitHub Actions refs. The job does not import the SDK, open a socket, or read `.env`. The checkers in `src/tests/rfcs/rfc007-offline-security-gates.spec.ts` are the reference behavior until they are promoted.

Network denial inside the existing Jest run is a later phase. It belongs in `jest.offline.setup.ts`, which this RFC does not edit.

## Gates

### Focused tests

Scan every `*.spec.ts`, `*.test.ts`, and `*.test.js` under `src/tests/` and `tests/`, plus `package.json` script values. Fail on `.only` and `.skip` property access, including a bare `it.skip` with the call on the next line, the Jasmine aliases `fit`, `fdescribe`, `ftest`, `xit`, `xdescribe`, `xtest`, on `only: true` and `skip: true`, and on a `--test-only` argument. Comments and string literals are not matches. That distinction matters: this spike stores its own positive fixtures in strings, and `src/tests/multichain/aptos.node.spec.ts:144` is a commented-out `test.only` that must not fail the gate.

Jest's focus is per file. One `describe.only` in `ucrypto.spec.ts` does not delete the rest of the offline run. It does delete the other cases in that file, and CI is still green. The gate is textual so it does not depend on which runner collected the file. `node:test` and Jest share the `.only` spelling, so `aptos.node.spec.ts` is covered without executing it.

`.skip` is in scope. A skipped case is an unreviewed hole, same as a focused one. The runtime choice at `src/tests/tlsnLaunchFlow.spec.ts:229` is the known exception. Before `.skip` is blocking, replace that call with a named allow entry (file, line pattern, reason) reviewed like the hex allowlist below. Do not teach the lexer to ignore every `it.skip`.

The template-literal lexer in the spike treats a template as one string and does not parse `${...}`. A `test.only` hidden in an interpolation is a known false negative. Close it before the gate is required, or keep the ban on interpolations in test files.

### Secrets and RPC tokens

Two surfaces, one rule set.

1. Shipped source: the walk `packagedSecrets` already does, `src/**/*.ts` except directories named `tests` or `archive`.
2. Packed tarball: `npm pack` for the root package and for `packages/demos-native`, then the text members (`.js`, `.d.ts`, `.json`, `.map`, `.md`, `.txt`). Do not entropy-scan `.wasm` or other binary members. Do not `npm publish`.

Rules, all of which the spike implements against synthetic fixtures:

| Rule | Match | Clean neighbor |
| --- | --- | --- |
| `quoted-hex64` | Quoted optional `0x` plus exactly 64 hex digits, boundaries included so a longer hex run is not sliced into a false 64 | All-zero digest, same as `packagedSecrets.spec.ts:68-69`. Production adds the named genesis hash and the three ceremony pins by name |
| `high-entropy-literal` | Quoted Bitcoin-alphabet base58, length 28 through 128, Shannon entropy at least 4 bits per character | `storageProgramConfiguration` and `subscriptionManagerReference`, the identifiers the current guard already treats as below the floor (`packagedSecrets.spec.ts:39-43`) |
| `credential-assignment` | A sensitive name (`apiKey`, `api_key`, `secret`, `password`, `privateKey`, `access_token`, `auth_token`, `rpc_token`) whose quoted value is itself in that base58 window | A short placeholder, `process.env.*`, or a low-entropy repeated character |
| `query-token` | Query keys `apikey`, `api_key`, `api-key`, `access_token`, `access-token`, `token` with a value of 8 or more characters | Public query keys. The price URL at `src/tests/demoswork.spec.ts:54` uses `ids` and `vs_currencies` and must stay clean. Bare `key=` is out of this rule |
| `url-userinfo` | `http`, `https`, `ws`, or `wss` userinfo whose password is at least 12 characters and at least 4 bits per character | A URL with no userinfo, including the public RPC strings in `src/abstraction/providers/` |
| `bearer-token` | `Bearer` plus a token of at least 20 characters at that entropy | The word Bearer with no token |
| `token-prefix` | `ghp_`, `github_pat_`, `AKIA` plus 16 alphanumerics, `xoxb-` / `xoxp-` / `xoxa-` / `xoxr-` / `xoxs-`, `sk_live_`, `sk_test_` | Absent from the clean fixture |
| `pem-private` | A `BEGIN` header that contains `PRIVATE KEY` | `BEGIN PUBLIC KEY` |
| `mnemonic-literal` | A quoted run of 12 to 24 lowercase words in which every word is on the wordlist | Prose. The spike's wordlist is the single stand-in `fakemnemonicword`. Production replaces that set with the English BIP-39 list and does not commit a real phrase |

Hex stays shape-only, matching `packagedSecrets.spec.ts:185-187`, because hex cannot reach the base58 entropy floor. The 4-bit floor is the same comparison as `looksLikeEncodedKey` (`packagedSecrets.spec.ts:59-60`). Length 28 is the bottom of the window so an XRP-sized literal (the `s` plus 28 alphabet characters at `packagedSecrets.spec.ts:27`) is inside it; 51 to 52 covers WIF and 86 to 88 covers a Solana secret key (`packagedSecrets.spec.ts:29-33`). Keeping those three shapes as well still has value: they document intent and they fail a literal that is in-alphabet even when a future wordlist change moves the floor. The spike's catch-all is the backstop for a format the three shapes miss.

128-hex (64-byte) literals are a phase-2 pattern. The current 64-hex rule does not see them, and networked specs contain longer hex login material at the lines cited above. Add an exact 128-hex rule with the same allowlist discipline rather than widening `{64}` into a range that slices hashes.

Comments are not scanned. String literals are. The allowlist is data, not a regex exception written at the call site.

On a pull request the job reads the allowlist and the `.skip` exception list from the base revision, the same way the reusable workflow loads `.gitleaksignore` from the base commit. A PR that wants a new pin or a new skip must change that file in a way the base does not yet contain, and the diff is the review. The PR's copy of the list cannot silence the finding.

The scanner must not print the matched value. Findings are rule name, file, and line. The spike's fixtures are generated in-process from a fixed xorshift seed and the obvious prefixes above. They are not credentials, and this RFC does not repeat any value found in the tree.

### Pinned actions

Every `uses:` under `.github/workflows/` must be one of:

- `owner/repo@` plus a lowercase 40-hex commit, including reusable workflows
- `docker://image@sha256:` plus a lowercase 64-hex digest
- a local action starting with `./`

Tags (`@v4`, `@v1`, `@v4.2.1`), branches (`@main`, `@master`), and uppercase SHAs fail. That is the same lowercase SHA test `offlineSuite.spec.ts:53` already applies to the offline workflow, extended to every workflow. A YAML comment does not count (`# uses: actions/checkout@v4`). The trailing `# v4` comment on a pinned line is fine.

`.github/workflows/security-gate.yml:14` fails this rule until the caller pins a commit and passes `gate-ref` as that same commit. Floating `@main` means a change in another repository changes this repository's security gate with no SDK commit.

### Zero-network deterministic tier

The new job is the tier. Shape:

- `pull_request` to `main`, no `paths:` and no `paths-ignore:`, for the reason in `.github/workflows/test.offline.yml:5-7`
- `permissions: contents: read`
- the three actions already pinned in the offline workflow, at those SHAs, plus any new action pinned the same way
- `bun install --ignore-scripts --frozen-lockfile` with Bun `1.4.4` and Node 22, matching `.github/workflows/test.offline.yml:22-29`
- then the static scanners and `npm pack` into a temp directory. Pack is local. No publish, no `curl`, no `dotenv`, no checkout of extra repositories

Determinism is "same git input, same result." Frozen lockfile, ignored lifecycle scripts, no clock, no network, no `Math.random` in the scanners, seed-locked fixtures in the spec, and full commit SHAs so a moving tag cannot change the runner tools. `package.json:118` already passes `--ci`.

The existing offline Jest job stays the suite runner. It is not this tier until phase 5 adds a network shim. Until then, "not on `NETWORKED_SPECS`" is a review convention, not a proof.

What this tier deliberately does not run: `typedoc.yml` (it writes a deploy key and pushes; `.github/workflows/typedoc.yml:39-47`), publish, and any spec on the network deny-list.

## Composition

```
pull_request to main
  offline-tests          existing Jest deny-list, still no socket ban
  security-offline       NEW  focused tests + source/tarball secrets + action pins
  security-gate          existing org workflow, diff-scoped gitleaks, after it is SHA-pinned
  package-esm            existing pack and typecheck, unchanged
```

`security-offline` is required. A path filter must not be able to skip it. `security-gate` stays defense in depth for the commit range and for vulnerability diffing. It is not the packed-artifact scan, because `build/` never enters git.

The authoritative scanner should move to `kynesyslabs/.github` as a reusable workflow pinned by commit, with this repo's workflow a thin caller. A pull request can otherwise edit an in-repo gate in the same change that trips it. There is no CODEOWNERS file today. Pinning the reusable workflow is the control that matches `security-gate.yml`'s shape, with a SHA instead of `@main`.

## Rollout

Each phase is a separate change. This RFC is phase 0 only.

0. Land this RFC and the spike. No workflow change. CI behavior is unchanged. Exit: `npx jest src/tests/rfcs/rfc007-offline-security-gates.spec.ts` is green and contains no focused or skipped case.

1. Add `security-offline` in report-only mode, then flip it to failing for focused tests on files that are not in `NETWORKED_SPECS`. The first red run is `ucrypto.spec.ts`. Removing those three `.only` calls is a separate PR; this one does not edit them. Fail closed once that PR merges. Do not add `ucrypto.spec.ts` to the deny-list to go green.

2. Turn on `.skip` and `--test-only`. Before the flip, replace `src/tests/tlsnLaunchFlow.spec.ts:229` with a base-revision allow entry, and delete or stop calling `package.json:116` from any workflow. Local developers keep `test.only` on uncommitted files; the gate is CI.

3. Extend the hex allowlist with the genesis hash and the three ceremony digests, each named. Remove `src/tests/packagedSecrets.spec.ts` from `NETWORKED_SPECS` (`jest.offline.config.ts:52-56`) so the existing guard runs in the offline job again. Point the same rules at both npm tarballs. Ignore `.wasm`.

4. Pin every workflow `uses:` listed above, and pin `security-gate.yml` to a commit with `gate-ref` set to that commit. The unpinned-action checker becomes required and will stay red until that commit exists.

5. Add a network shim in the offline Jest setup: `fetch`, `http`, `https`, `net`, `dns`, and `child_process` fail the spec. Keep `NETWORKED_SPECS` so known networked files are excluded rather than red. New specs that open a socket fail even if nobody updates the deny-list. Do not load `dotenv`.

6. Vendor gitleaks (no download during the job) for a full-tree scan beside the tarball scan. Keep the diff-scoped org gate. Secrets already on the default branch are the full-tree scan's job; the diff scan will not see them.

Rollback of phases 1 through 4 is reverting the workflow commit. The scanners have no production runtime. Rollback does not require a package publish.

## Placement

`docs/` is gitignored (`.gitignore:13`) because TypeDoc writes it (`typedoc.json:3`, `tsconfig.json:37`). This RFC is force-tracked anyway. `bun run typedoc` cleans that directory, and the release docs job copies `docs/` to the public API repository (`.github/workflows/typedoc.yml:54-56`). Before the next release docs run, move TypeDoc's `out` off `docs/`, or this file is deleted from the worktree and would be published if the copy happens first. That move edits `typedoc.json` and `tsconfig.json`, which is outside this change.

## Non-goals

- Editing the focused tests, the allowlist, or any workflow in the same change as this RFC.
- Scanning `.env`, printing secret values, or blocking on a match inside `src/tests/` other than focused-test syntax. Tests hold fixtures. The tarball excludes them via `!build/tests`.
- Replacing `npm audit` or the Trivy diff. Those stay on the org gate and on `packages/demos-native` release verification.
- A network shim in this change. Phase 5 owns it.
- Publishing, or marking any package release.

## Spike

`src/tests/rfcs/rfc007-offline-security-gates.spec.ts` is a standalone Jest file. It does not read the repository, the network, or the environment. It defines `findFocusedTests`, `findSecrets`, and `findUnpinnedActions`, then feeds them synthetic sources. Positive cases must report the rule and the line. Clean cases must report nothing. The clean secret fixture includes the public query shape, the all-zero digest, a public-key PEM header, prose that is twelve words and not on the wordlist, a 27-character and a 129-character base58 string outside the window, and the two identifiers named above.

Run:

```
npx jest src/tests/rfcs/rfc007-offline-security-gates.spec.ts
```

Promotion path: copy the three functions into a `node` script the workflow runs with `node --experimental-strip-types` or plain compiled JS, keep this spec as the oracle, and do not weaken a test to make a real tree pass. If the tree fails, the tree changes.
