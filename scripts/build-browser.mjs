/**
 * Builds the browser bundles served under the `browser` export condition.
 *
 * Web wallets bundle the SDK with webpack or Vite, which resolve the SDK's
 * dependencies (snarkjs, falcon-sign, node-seal, readable-stream, ...)
 * against those packages' own fields, so a browser app needed Node
 * polyfills to build (mainnet-launch#34). Here every entry is bundled once,
 * dependencies included, into build/browser with shared chunks, so a browser
 * app imports finished ES modules and needs no config. Node keeps build/.
 */
import { build } from "esbuild"
import { readFileSync, rmSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { BROWSER_ENTRIES, browserFile } from "./browser-entries.mjs"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const out = path.join(root, "build/browser")
const shims = path.join(root, "scripts/browser-shims")

// Node built-ins a dependency names on a browser path; the rest are covered
// by the dependencies' own browser fields and this package's `browser` map.
const NODE_BUILTINS = {
    url: path.join(shims, "url.js"),
    constants: path.join(shims, "constants.js"),
    crypto: path.join(shims, "crypto.js"),
    events: path.join(root, "node_modules/events/events.js"),
}

/** `file` with `from` replaced; fails the build when `from` is gone, so a source change cannot skip it silently. */
function replaceOnce(file, from, to) {
    const text = readFileSync(file, "utf8")
    if (!text.includes(from)) throw new Error(`${file} no longer contains ${from}`)
    return text.replace(from, to)
}

const builtinsPlugin = {
    name: "browser-builtins",
    setup(b) {
        const filter = new RegExp(`^(node:)?(${Object.keys(NODE_BUILTINS).join("|")})$`)
        b.onResolve({ filter }, args => ({ path: NODE_BUILTINS[args.path.replace(/^node:/, "")] }))
        // The worker is its own bundle next to the entries (see below).
        b.onLoad({ filter: /tlsnotary[\\/]spawnWorker\.js$/ }, args => ({
            contents: replaceOnce(args.path, '"./worker.js"', '"./tlsnotary-worker.js"'),
            loader: "js",
        }))
        // getWasmSourcePath gives the wasm folder on disk to a bundler config
        // running under Node. Its `new URL("./wasm/", import.meta.url)` names
        // a folder, which webpack fails to resolve as an asset.
        b.onLoad({ filter: /tlsnotary[\\/]auto-init\.js$/ }, args => ({
            contents: replaceOnce(
                args.path,
                'const wasmUrl = new URL("./wasm/", import.meta.url);',
                'throw new Error("getWasmSourcePath runs in a bundler config under Node, not in a browser");',
            ),
            loader: "js",
        }))
    },
}

const common = {
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    sourcemap: true,
    logLevel: "warning",
    define: { global: "globalThis" },
    inject: [path.join(shims, "process-buffer.js")],
    plugins: [builtinsPlugin],
}

rmSync(out, { recursive: true, force: true })

const entryPoints = Object.fromEntries(
    BROWSER_ENTRIES.map(e => [browserFile(e.subpath).replace(/\.js$/, ""), path.join(root, e.source)]),
)
await build({
    ...common,
    entryPoints,
    outdir: out,
    splitting: true,
    // Flat, so the worker resolves beside every chunk too.
    chunkNames: "chunk-[hash]",
})

// One file, no chunks: Vite builds workers as iife, which cannot split.
await build({
    ...common,
    entryPoints: { "tlsnotary-worker": path.join(root, "build/tlsnotary/worker.js") },
    outdir: out,
})

console.log(`browser bundles: ${BROWSER_ENTRIES.length} entries in build/browser`)
