#!/usr/bin/env node
/**
 * Proves a web app can use the packed SDK with no Node polyfills
 * (mainnet-launch#34): every browser entry builds with plain webpack 5, a
 * Vite app builds with its default config, and that app connects a wallet,
 * signs, hashes and runs a post-quantum encrypt/decrypt in headless Chromium.
 *
 * CHROME may name a Chromium binary; otherwise Playwright's own is used.
 */
import { execFileSync } from "node:child_process"
import { cpSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { BROWSER_ENTRIES } from "./browser-entries.mjs"

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const app = mkdtempSync(path.join(tmpdir(), "demosdk-browser-"))
const TOOLS = { webpack: "5.97.1", vite: "5.4.11", "playwright-core": "1.60.0" }

const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" })

function install() {
    const tarball = run("npm", ["pack", "--silent", "--pack-destination", app], repository).trim().split("\n").pop()
    const pkg = {
        name: "demosdk-browser-check",
        private: true,
        type: "module",
        dependencies: { "@kynesyslabs/demosdk": `file:./${tarball}` },
        devDependencies: TOOLS,
    }
    writeFileSync(path.join(app, "package.json"), JSON.stringify(pkg, null, 2))
    run("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts"], app)
}

/** One webpack build per entry, no resolve.fallback: any unresolved module fails it. */
async function webpackEach() {
    const webpack = createRequire(path.join(app, "package.json"))("webpack")
    const failed = []
    for (const { subpath } of BROWSER_ENTRIES) {
        const spec = subpath === "." ? "@kynesyslabs/demosdk" : `@kynesyslabs/demosdk/${subpath.slice(2)}`
        const name = subpath === "." ? "root" : subpath.slice(2).replaceAll("/", "-")
        const entry = path.join(app, `entry-${name}.js`)
        writeFileSync(entry, `import * as m from "${spec}"\nglobalThis.__m = Object.keys(m)\n`)
        const errors = await new Promise(resolve =>
            webpack(
                { mode: "production", target: "web", entry, output: { path: path.join(app, "webpack", name) }, performance: { hints: false } },
                (err, stats) => resolve(err ? [String(err)] : stats.toJson({ all: false, errors: true }).errors.map(e => e.message)),
            ),
        )
        const verdict = errors.length ? `${errors.length} errors` : "ok"
        console.log(`webpack ${subpath}: ${verdict}`)
        if (errors.length) failed.push(`${subpath}: ${errors[0].split("\n")[0]}`)
    }
    return failed
}

function viteBuild() {
    cpSync(path.join(repository, "scripts/browser-check"), path.join(app, "page"), { recursive: true })
    run("npx", ["vite", "build", "page", "--outDir", "../dist", "--emptyOutDir", "--logLevel", "warn"], app)
    return path.join(app, "dist")
}

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".wasm": "application/wasm" }

/** Serves `dir`, opens it in Chromium and returns the page's #out text and errors. */
async function openInChromium(dir) {
    const { chromium } = createRequire(path.join(app, "package.json"))("playwright-core")
    const server = createServer((req, res) => {
        const root = path.resolve(dir)
        const file = path.resolve(root, "." + (req.url === "/" ? "/index.html" : decodeURIComponent(req.url.split("?")[0])))
        if (!file.startsWith(root + path.sep)) {
            res.writeHead(404).end()
            return
        }
        try {
            const body = readFileSync(file)
            res.writeHead(200, { "content-type": TYPES[path.extname(file)] ?? "application/octet-stream" }).end(body)
        } catch {
            res.writeHead(404).end()
        }
    })
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
    const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {})
    try {
        const page = await browser.newPage()
        const errors = []
        page.on("pageerror", e => errors.push(String(e.stack || e)))
        await page.goto(`http://127.0.0.1:${server.address().port}/`)
        await page.waitForFunction(() => document.getElementById("out").textContent !== "pending", null, { timeout: 60_000 }).catch(() => {})
        return { text: await page.textContent("#out"), errors }
    } finally {
        await browser.close()
        server.close()
    }
}

install()
const webpackFailures = await webpackEach()
const dist = viteBuild()
console.log(`vite: ok (${readdirSync(path.join(dist, "assets")).length} assets)`)
const { text, errors } = await openInChromium(dist)
console.log(`chromium: ${text}`)

const problems = [...webpackFailures]
let result = {}
try {
    result = JSON.parse(text)
} catch {
    problems.push(`page did not finish: ${text}`)
}
for (const check of ["ok", "signature", "hash", "pqc"]) {
    if (result[check] !== true) problems.push(`${check} check failed: ${text}`)
}
problems.push(...errors.map(e => `page error: ${e.split("\n")[0]}`))
if (problems.length) {
    console.error(`browser check failed:\n- ${problems.join("\n- ")}`)
    process.exit(1)
}
console.log(`browser check passed: ${BROWSER_ENTRIES.length} webpack entries, Vite app, wallet in Chromium`)
