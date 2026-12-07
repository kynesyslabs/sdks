# Upgrade and ESM packaging

Consumers install two packages from this repository. Both are published as ESM only.

| Package | Version field | Format |
| --- | --- | --- |
| `@kynesyslabs/demosdk` | `package.json:3` (`4.0.25`) | `"type": "module"` at `package.json:4` |
| `@demosnetwork/demos-native` | `packages/demos-native/package.json:3` (`0.1.0-alpha.2`) | `"type": "module"` at `packages/demos-native/package.json:5` |

`@demosnetwork/demos-native` is the small client for native DEM, Storage Programs, identity reads, messaging, and DAHR. The root package is the full multichain SDK. Services that only need the small surface should depend on the native package (`README.md:12-15`).

Line numbers below are the files on `main` when this guide was added. Re-check a citation if the surrounding lines move.

## Supported Node versions

Use **Node.js 20.19.0 or Node.js 22** for both packages. Bun `1.4.4` is the pinned package manager for the full SDK (`package.json:5`). The README prefers Bun for day-to-day SDK work (`README.md:17`).

### `@kynesyslabs/demosdk`

The packed-ESM workflow installs Node `20.19.0` and `22`, builds, and runs `npm run test:package-esm` (`.github/workflows/package-esm.yml:20-22`, `.github/workflows/package-esm.yml:35-38`). The messaging packed-consumer workflow uses the same two Node versions (`.github/workflows/test.messaging-export.yml:31`, `.github/workflows/test.messaging-export.yml:40`) and then runs `npm run test:messaging-export` (`.github/workflows/test.messaging-export.yml:46-47`). The publish workflow runs on Node `22.18.0` (`.github/workflows/publish.yml:42`). Declared Node types are `@types/node` `^20.19.41` (`package.json:192`).

The root manifest has no `engines` field, so npm will install it on older Node. `README.md:21` still says “Node.js 18.0 or higher.” That line is not what the packed-ESM jobs run. Treat Node 20.19.0 and Node 22 as the supported lines.

The compiler `target` is `es2020` (`tsconfig.json:13`) with `lib` `es2021` and `DOM` (`tsconfig.json:11`). That is emitted syntax, not a Node version floor.

### `@demosnetwork/demos-native`

`engines.node` is `>=20.19.0` (`packages/demos-native/package.json:7-9`). Release verification installs the packed tarball with `--engine-strict` (`packages/demos-native/scripts/verify-release.mjs:84-90`). CI runs Node `20.19.0` and `22` (`.github/workflows/test.demos-native.yml:25`, `.github/workflows/test.demos-native.yml:38-40`). The publish workflow uses Node `22.22.2` (`.github/workflows/publish.demos-native.yml:37`).

Its own compile settings are `target` `ES2022`, `module` `NodeNext`, and `moduleResolution` `NodeNext` (`packages/demos-native/tsconfig.json:3-5`).

## ESM-only import paths

Import the public specifiers. Node resolves them through `exports`. Deep imports into `build/`, `dist/`, or `src/` are outside the package contract.

### Root package

`"type": "module"` (`package.json:4`) makes every `.js` file in the package an ES module. `main` and `types` point at the default build (`package.json:7-8`). There is no `require` export condition.

The root specifier is conditional. Node matches the `node` key first and loads the Node build. Other resolvers fall through to `types` and `default` (`package.json:40-48`):

| Condition | Runtime | Types |
| --- | --- | --- |
| `node` | `./build/index.node.js` (`package.json:44`) | `./build/index.node.d.ts` (`package.json:43`) |
| default | `./build/index.js` (`package.json:47`) | `./build/index.d.ts` (`package.json:46`) |

The Node entry re-exports the same namespaces as the default entry. TLSNotary loads `tlsn-js` only when an operation runs, and `init()` refuses to run outside a browser or worker (`src/index.node.ts:1-3`). The two files are still selected separately. A Node program should resolve the `node` condition. A browser bundle should resolve `default`.

Every other key is a single string target. Those entries do not set their own `types` condition. TypeScript `NodeNext` and `Bundler` load the `.d.ts` that sits next to the `.js` file. The compile emits declarations (`tsconfig.json:7`).

`prepack` checks only the four root files, and only as files directly inside `build/` (`scripts/check-root-entrypoints.mjs:4`, `scripts/check-root-entrypoints.mjs:12-16`).

Specifier names are the public API. Several of them differ from the folder under `build/`:

- `./instant-messaging` maps to `build/instant_messaging/` (`package.json:67`).
- `./xmcore/*` maps to `build/multichain/core/` (`package.json:52-62`). `./xmcore/xrpl` maps to `xrp.js` (`package.json:58`).
- `./xm-websdk` and `./xm-localsdk` map to `build/multichain/websdk` and `build/multichain/localsdk` (`package.json:63-64`).

The root module also re-exports those areas as namespaces (`src/index.ts:11-36`), so `import { websdk } from "@kynesyslabs/demosdk"` and `import { Demos } from "@kynesyslabs/demosdk/websdk"` are the two supported shapes.

#### `@kynesyslabs/demosdk` exports

| Import | Target | Line |
| --- | --- | --- |
| `@kynesyslabs/demosdk` | `node` → `./build/index.node.js`; default → `./build/index.js` | `package.json:41-48` |
| `@kynesyslabs/demosdk/types` | `./build/types/index.js` | `package.json:49` |
| `@kynesyslabs/demosdk/websdk` | `./build/websdk/index.js` | `package.json:50` |
| `@kynesyslabs/demosdk/demoswork` | `./build/demoswork/index.js` | `package.json:51` |
| `@kynesyslabs/demosdk/xmcore` | `./build/multichain/core/index.js` | `package.json:52` |
| `@kynesyslabs/demosdk/xmcore/evm` | `./build/multichain/core/evm.js` | `package.json:53` |
| `@kynesyslabs/demosdk/xmcore/ibc` | `./build/multichain/core/ibc.js` | `package.json:54` |
| `@kynesyslabs/demosdk/xmcore/multiversx` | `./build/multichain/core/multiversx.js` | `package.json:55` |
| `@kynesyslabs/demosdk/xmcore/solana` | `./build/multichain/core/solana.js` | `package.json:56` |
| `@kynesyslabs/demosdk/xmcore/ton` | `./build/multichain/core/ton.js` | `package.json:57` |
| `@kynesyslabs/demosdk/xmcore/xrpl` | `./build/multichain/core/xrp.js` | `package.json:58` |
| `@kynesyslabs/demosdk/xmcore/btc` | `./build/multichain/core/btc.js` | `package.json:59` |
| `@kynesyslabs/demosdk/xmcore/aptos` | `./build/multichain/core/aptos.js` | `package.json:60` |
| `@kynesyslabs/demosdk/xmcore/near` | `./build/multichain/core/near.js` | `package.json:61` |
| `@kynesyslabs/demosdk/xmcore/tron` | `./build/multichain/core/tron.js` | `package.json:62` |
| `@kynesyslabs/demosdk/xm-websdk` | `./build/multichain/websdk/index.js` | `package.json:63` |
| `@kynesyslabs/demosdk/xm-localsdk` | `./build/multichain/localsdk/index.js` | `package.json:64` |
| `@kynesyslabs/demosdk/wallet` | `./build/wallet/index.js` | `package.json:65` |
| `@kynesyslabs/demosdk/abstraction` | `./build/abstraction/index.js` | `package.json:66` |
| `@kynesyslabs/demosdk/instant-messaging` | `./build/instant_messaging/index.js` | `package.json:67` |
| `@kynesyslabs/demosdk/l2ps` | `./build/l2ps/index.js` | `package.json:68` |
| `@kynesyslabs/demosdk/utils` | `./build/utils/index.js` | `package.json:69` |
| `@kynesyslabs/demosdk/encryption` | `./build/encryption/index.js` | `package.json:70` |
| `@kynesyslabs/demosdk/bridge` | `./build/bridge/index.js` | `package.json:71` |
| `@kynesyslabs/demosdk/bridge/rubic` | `./build/bridge/rubic.js` | `package.json:72` |
| `@kynesyslabs/demosdk/storage` | `./build/storage/index.js` | `package.json:73` |
| `@kynesyslabs/demosdk/d402` | `./build/d402/index.js` | `package.json:74` |
| `@kynesyslabs/demosdk/d402/server` | `./build/d402/server/index.js` | `package.json:75` |
| `@kynesyslabs/demosdk/d402/client` | `./build/d402/client/index.js` | `package.json:76` |
| `@kynesyslabs/demosdk/keyserver` | `./build/keyserver/index.js` | `package.json:77` |
| `@kynesyslabs/demosdk/tlsnotary` | `./build/tlsnotary/index.js` | `package.json:78` |
| `@kynesyslabs/demosdk/tlsnotary/service` | `./build/tlsnotary/service.js` | `package.json:79` |
| `@kynesyslabs/demosdk/tlsnotary/webpack` | `./build/tlsnotary/webpack.js` | `package.json:80` |
| `@kynesyslabs/demosdk/tlsnotary/auto-init` | `./build/tlsnotary/auto-init.js` | `package.json:81` |
| `@kynesyslabs/demosdk/tlsnotary/wasm/*` | `./build/tlsnotary/wasm/*` | `package.json:82` |
| `@kynesyslabs/demosdk/identity` | `./build/identity/index.js` | `package.json:83` |
| `@kynesyslabs/demosdk/identity/cci` | `./build/identity/cci/index.js` | `package.json:84` |
| `@kynesyslabs/demosdk/identity/vlei` | `./build/identity/vlei/index.js` | `package.json:85` |

`./bridge/rubic` is optional. `rubic-sdk` is an `optionalDependency` (`package.json:185-187`). The packed-ESM test installs once with `--omit=optional` and does not import that subpath, then installs `rubic-sdk` and imports it (`scripts/test-packed-esm.mjs:45-49`, `scripts/test-packed-esm.mjs:204-208`). Omit the optional dependency and keep `./bridge/rubic` out of the import graph, or install `rubic-sdk` when that entry is used.

`./tlsnotary/wasm/*` is a pattern. The build copies WASM, JS, and snippets into `build/tlsnotary/wasm` (`package.json:90-91`). The packed-ESM test imports `tlsnotary/auto-init`, checks that `getWasmSourcePath()` ends in `/tlsnotary/wasm`, and stats that directory (`scripts/test-packed-esm.mjs:243-247`).

The published file set is `build/`, with `build/tests` removed (`package.json:32-39`). The four root entry files are listed again inside that set (`package.json:34-37`). `sideEffects` names only `./build/tlsnotary/worker.js` (`package.json:29-31`). The `browser` field stubs Node built-ins (`fs`, `path`, `crypto`, `http`, and the rest of that list) to `false` for browser bundlers (`package.json:15-28`).

### Native package

Each native export has an explicit `types` condition and a `default` condition (`packages/demos-native/package.json:17-38`). `main` and `types` match the root entry (`packages/demos-native/package.json:15-16`).

| Import | Runtime | Types |
| --- | --- | --- |
| `@demosnetwork/demos-native` | `./dist/index.js` | `./dist/index.d.ts` (`packages/demos-native/package.json:18-21`) |
| `@demosnetwork/demos-native/storage` | `./dist/storage.js` | `./dist/storage.d.ts` (`packages/demos-native/package.json:22-25`) |
| `@demosnetwork/demos-native/identity-read` | `./dist/identity-read.js` | `./dist/identity-read.d.ts` (`packages/demos-native/package.json:26-29`) |
| `@demosnetwork/demos-native/messaging` | `./dist/messaging.js` | `./dist/messaging.d.ts` (`packages/demos-native/package.json:30-33`) |
| `@demosnetwork/demos-native/types` | `./dist/types.js` | `./dist/types.d.ts` (`packages/demos-native/package.json:34-37`) |

The tarball contains `dist/`, `README.md`, and `LICENSE` (`packages/demos-native/package.json:10-14`). Release verification rejects any packed path under `src`, `test`, `scripts`, or `node_modules`, and any `.map` file (`packages/demos-native/scripts/verify-release.mjs:72-75`).

```ts
import { Demos } from "@demosnetwork/demos-native";
import { L2PSMessagingPeer } from "@demosnetwork/demos-native/messaging";
```

## TypeScript `moduleResolution`

Pick the mode that matches the program that loads the package.

| Program | `module` | `moduleResolution` | Root specifier it selects |
| --- | --- | --- | --- |
| Node (apps, services, scripts) | `NodeNext` | `NodeNext` | `node` → `build/index.node.js` and `build/index.node.d.ts` |
| Bundlers (Vite, webpack, the SDK’s own compile) | `ESNext` | `Bundler` | `default` → `build/index.js` and `build/index.d.ts` |

`NodeNext` follows Node’s condition order, so the `node` key at `package.json:42-45` wins. `Bundler` does not apply the `node` condition unless `customConditions` includes it. Leave that condition off for browser bundles. A Node program typechecked with `Bundler` sees the default declarations while Node executes the `node` build.

The SDK compiles itself with `module` `ESNext` and `moduleResolution` `bundler` (`tsconfig.json:14-15`). Source imports are extensionless. The build rewrites relative specifiers in the emitted `.js` and `.d.ts` to explicit `.js` paths (`package.json:90`, `scripts/normalize-esm-specifiers.mjs:17-26`). Copy the consumer settings below. Copying the SDK `tsconfig` into an application that runs under Node selects the wrong root condition.

The packed-ESM consumer typechecks with both options set to `NodeNext`, `strict`, and `skipLibCheck: false` (`scripts/test-packed-esm.mjs:58-66`). The native packed consumer sets `module` to `NodeNext` (`packages/demos-native/test/packed-consumer/tsconfig.json:3`). The native package compile sets `module` and `moduleResolution` to `NodeNext` (`packages/demos-native/tsconfig.json:4-5`).

### Node program

```json
{
  "type": "module"
}
```

```json
{
  "compilerOptions": {
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true
  }
}
```

```ts
import { denomination } from "@kynesyslabs/demosdk";
import { Demos } from "@kynesyslabs/demosdk/websdk";
```

Under `NodeNext`, relative imports inside the consumer need explicit `.js` extensions (the extension the emit will have). Package specifiers in the tables above stay extensionless because `exports` supplies the target.

The packed consumer pins TypeScript `5.9.3` and `@types/node` `20.19.41` (`scripts/test-packed-esm.mjs:206`). The SDK devDependency is `typescript` `^5.9.3` (`package.json:199`). `README.md:22` still says TypeScript 5.0 or higher. Use 5.9 when a failure is hard to reproduce.

### Bundler program

```json
{
  "compilerOptions": {
    "module": "ESNext",
    "moduleResolution": "Bundler"
  }
}
```

`esModuleInterop` is on for the SDK compile (`tsconfig.json:8`). It affects how the SDK sees CommonJS dependencies. It does not change this package into a CommonJS module.

### `ERR_REQUIRE_ESM` and other CJS failures

Supported loading is static `import`, or dynamic `import()` from an async function. The manifests set `"type": "module"` and ship no `require` condition (`package.json:4`, `package.json:40-86`, `packages/demos-native/package.json:5`, `packages/demos-native/package.json:17-38`).

`require("@kynesyslabs/demosdk")` and `require("@demosnetwork/demos-native")` throw `ERR_REQUIRE_ESM` when Node cannot load ESM through `require`. That includes Node 18, Node 20 before 20.19.0, and Node 22 before 22.12.0. Node 20.19.0 and Node 22.12.0 (and later) can `require()` a synchronous ES module and, on success, no longer raise `ERR_REQUIRE_ESM`. A graph that contains top-level `await` fails that path with `ERR_REQUIRE_ASYNC_MODULE`. This repository does not test `require()`. The packed consumers set `"type": "module"` (`scripts/test-packed-esm.mjs:72`, `packages/demos-native/scripts/verify-release.mjs:78-83`) and load with `import` (`scripts/test-packed-esm.mjs:217-219`, `packages/demos-native/scripts/verify-release.mjs:94-98`). Stay on `import`.

Typical ways a project emits `require()` anyway:

| What you see | Where it comes from | What to change |
| --- | --- | --- |
| `ERR_REQUIRE_ESM` from `@kynesyslabs/demosdk` or a `build/*.js` file | TypeScript `module` is `CommonJS`, or the consumer `package.json` has no `"type": "module"` | Set `"type": "module"` and `module` / `moduleResolution` to `NodeNext`. From a CommonJS file, call `await import("@kynesyslabs/demosdk")` inside an async function. |
| `ERR_REQUIRE_ESM` while running tests under `ts-node` | This repo’s `ts-node` block compiles with `module` `CommonJS` and `moduleResolution` `Node` (`tsconfig.json:41-46`) | Keep that block for the SDK’s own `ts-node` tests. Consumer projects should use `NodeNext` and run Node or `tsx` on ESM. |
| Cannot find module `@kynesyslabs/demosdk/websdk` (or any subpath) | `moduleResolution` `node` / `Node10` reads `main` and `types` and ignores `exports` | Switch to `NodeNext` or `Bundler`. `main` and `types` are the default root files (`package.json:7-8`). |
| Types come from `index.d.ts` and Node executes `index.node.js` | `Bundler` skipped the `node` condition (`package.json:42-47`) | Typecheck Node programs with `NodeNext`. |
| Runtime error on `@kynesyslabs/demosdk/bridge/rubic` | `rubic-sdk` was omitted (`package.json:185-187`) | Install `rubic-sdk`, or drop that import. |
| Resolved `xmcore/xrpl.js` or `instant_messaging` | The import used the build folder instead of the export key | Use the specifier column. `xrpl` → `xrp.js` is `package.json:58`. `instant-messaging` is `package.json:67`. |

`esModuleInterop`, `allowSyntheticDefaultImports`, and `esModuleInterop`-style default imports do not satisfy `require()` of an ESM file. The root entry is `export * as` namespaces (`src/index.ts:2-36`), so the package root has namespace exports rather than a default export.

## Verify a packed tarball locally

Run these checks before trusting a release build. They pack from the local tree. They do not publish.

`npm pack` on the root package always runs `prepack` (`package.json:88`), which refuses to pack when any of the four root entry files is missing (`scripts/check-root-entrypoints.mjs:12-16`). Build first. Subpath files are not part of that check.

### Full SDK

From the repository root:

```sh
bun run build
npm pack --dry-run --json
npm run test:package-esm
npm run test:messaging-export
```

`bun run build` is `package.json:90`: it deletes `build/`, runs `tsc`, rewrites path aliases, moves `build/src/*` up to `build/`, rewrites relative specifiers to `.js`, and copies TLSNotary WASM.

`npm pack --dry-run --json` lists the tarball without writing it. Confirm `build/index.js`, `build/index.d.ts`, `build/index.node.js`, `build/index.node.d.ts`, the subpath targets, and `build/tlsnotary/wasm/` are present, and that `build/tests` is absent (`package.json:32-39`).

`npm run test:package-esm` (`package.json:121`) is the CI command (`.github/workflows/package-esm.yml:38`). The script:

1. Packs with `npm pack --json` into a temp directory (`scripts/test-packed-esm.mjs:167-173`).
2. Installs that tarball into a private `"type": "module"` consumer with `--ignore-scripts` and `--omit=optional`, plus TypeScript `5.9.3` and `@types/node@20.19.41` (`scripts/test-packed-esm.mjs:93-107`, `scripts/test-packed-esm.mjs:204-208`).
3. Asserts `rubic-sdk` is absent, then dynamically imports every `exports` key except pattern keys and `./bridge/rubic` (`scripts/test-packed-esm.mjs:45-50`, `scripts/test-packed-esm.mjs:209-219`).
4. Typechecks that consumer with `NodeNext` (`scripts/test-packed-esm.mjs:58-66`). The typecheck import list is `./types`, `./websdk`, `./demoswork`, `./tlsnotary`, `./tlsnotary/service`, `./tlsnotary/webpack`, and `./tlsnotary/auto-init` (`scripts/test-packed-esm.mjs:30-38`). A missing `.d.ts` on an export outside that list is not covered by this `tsc` run. A missing `.js` on any non-pattern, non-Rubic export fails the dynamic import.
5. Repeats a separate install with `rubic-sdk@5.57.4` and typechecks the bridge surface with `skipLibCheck: true` (`scripts/test-packed-esm.mjs:263-317`).

`npm run test:messaging-export` (`package.json:120`) packs again and imports the root namespace plus `@kynesyslabs/demosdk/instant-messaging` from a `"type": "module"` consumer (`scripts/verify-messaging-export.mjs:46-74`). CI runs it on Node `20.19.0` and `22` (`.github/workflows/test.messaging-export.yml:31`, `.github/workflows/test.messaging-export.yml:47`).

Run `test:package-esm` on both Node 20.19.0 and Node 22 when the change touches `exports`, `files`, or emit. The workflow matrix is the contract (`.github/workflows/package-esm.yml:20-22`).

`postinstall` tries to copy a git hook and ignores failure (`package.json:89`). The packed-consumer installs pass `--ignore-scripts` (`scripts/test-packed-esm.mjs:99`, `scripts/verify-messaging-export.mjs:63`). The hook source is not in `files` (`package.json:32-39`).

### Native package

From `packages/demos-native`, or via the prefix from the repository root:

```sh
npm --prefix packages/demos-native run build
npm --prefix packages/demos-native run pack:check
npm --prefix packages/demos-native run verify:release
```

`pack:check` is `npm pack --dry-run --json` (`packages/demos-native/package.json:43`). It lists the tarball. It does not install a consumer. `dist/` has to exist already; `build` creates it (`packages/demos-native/package.json:41`).

`verify:release` is `npm run test && node scripts/verify-release.mjs` (`packages/demos-native/package.json:44`). The root script `test:dacs-native` runs that same command (`package.json:119`). CI runs it on Node `20.19.0` and `22` (`.github/workflows/test.demos-native.yml:25`, `.github/workflows/test.demos-native.yml:40`). The script packs into a temp directory (`packages/demos-native/scripts/verify-release.mjs:63-70`), rejects source, tests, scripts, `node_modules`, and sourcemaps (`packages/demos-native/scripts/verify-release.mjs:72-75`), installs with `--omit=dev --engine-strict --ignore-scripts` (`packages/demos-native/scripts/verify-release.mjs:84-90`), imports `Demos`, `StorageProgram`, and `L2PSMessagingPeer` (`packages/demos-native/scripts/verify-release.mjs:93-102`), and typechecks `test/packed-consumer` (`packages/demos-native/scripts/verify-release.mjs:104-109`).

## Upgrade and migration checklist

### Consumers

- Run Node `20.19.x` or `22.x`. For `@demosnetwork/demos-native`, `engines` is `>=20.19.0` (`packages/demos-native/package.json:7-9`). For `@kynesyslabs/demosdk`, match the packed-ESM matrix even though the manifest has no `engines` field (`.github/workflows/package-esm.yml:20-22`).
- Set the consumer `package.json` to `"type": "module"`, and set `module` plus `moduleResolution` to `NodeNext` (Node) or `Bundler` (bundlers).
- Replace `require()` of either package with `import`. If a file must stay CommonJS, load the package with `await import(...)` inside an async function.
- Import only specifiers in the tables above. `./xmcore/xrpl`, `./instant-messaging`, `./xm-websdk`, and `./xm-localsdk` are the names that differ from their folders (`package.json:58`, `package.json:63-64`, `package.json:67`).
- For code that runs on Node, resolve `@kynesyslabs/demosdk` through the `node` condition (`package.json:42-45`). For browser bundles, keep `Bundler` on the default condition (`package.json:46-47`).
- Install `rubic-sdk` only when importing `@kynesyslabs/demosdk/bridge/rubic` (`package.json:72`, `package.json:185-187`).
- Move native-only services to `@demosnetwork/demos-native` and its five subpaths (`packages/demos-native/package.json:17-38`, `README.md:12-15`).
- Amounts crossed the DEM-to-OS change. Follow `MIGRATION_v2_to_v3.md` for `bigint` OS values (`MIGRATION_v2_to_v3.md:1-8`). This guide does not replace that one. That note says published SDK v4.0.23 still accepts legacy `number` DEM inputs (`MIGRATION_v2_to_v3.md:16-17`). The manifest version now is `package.json:3`.
- After a bump, typecheck once with `skipLibCheck: false` on the entrypoints you import. The packed-ESM job already does that for its fixed list (`scripts/test-packed-esm.mjs:30-38`, `scripts/test-packed-esm.mjs:63`).

### Maintainers

- Keep `"type": "module"` on both manifests (`package.json:4`, `packages/demos-native/package.json:5`). Add a public subpath as an `exports` key whose target exists after the build. Subpath targets for the root package are strings (`package.json:49-85`). Native subpaths carry `types` and `default` (`packages/demos-native/package.json:17-38`).
- Leave the four root files where `prepack` looks for them: `root.default`, `root.types`, `root.node.default`, and `root.node.types` (`scripts/check-root-entrypoints.mjs:12-16`), and keep them in `files` (`package.json:32-39`).
- A new root subpath is imported at pack time unless it is a pattern or `./bridge/rubic` (`scripts/test-packed-esm.mjs:45-50`). Add a declaration-sensitive entry to the typechecked list when consumers need a `.d.ts` proof (`scripts/test-packed-esm.mjs:30-38`).
- Keep `./tlsnotary/wasm/*` aligned with `build:copy-wasm` (`package.json:82`, `package.json:91`).
- Build, then `npm pack --dry-run --json`, then `npm run test:package-esm` and `npm run test:messaging-export` on Node `20.19.0` and Node `22`.
- For the native package, keep `engines`, the `files` allowlist, and both export conditions. Run `pack:check` and `verify:release` (`packages/demos-native/package.json:7-14`, `packages/demos-native/package.json:43-44`).
- Publish through the existing workflows (`publish.yml` on a `release` commit to `main`, and the manual native workflow). Local `npm publish` is outside this guide.
- This file lives under `docs/`, which is gitignored (`.gitignore:13`) because TypeDoc writes API docs there (`tsconfig.json:35-37`, `package.json:92`). TypeDoc `0.26` cleans its output directory unless `cleanOutputDir` is set, and this config does not set it (`tsconfig.json:35-39`, `package.json:198`). After `npm run typedoc`, restore the guide with `git add -f docs/guides/upgrade-and-packaging-guide.md` if the clean removed it.
