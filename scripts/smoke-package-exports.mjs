#!/usr/bin/env node

/**
 * Packed Node ESM consumer smoke test.
 *
 * Reads the root package.json `exports` map, packs the package, and imports
 * every public subpath from a plain Node ESM consumer
 * (`node --input-type=module`). Exits 1 when a subpath's target is missing,
 * the import throws, or evaluation hits a CommonJS `require()`.
 *
 *   node scripts/smoke-package-exports.mjs
 *   node scripts/smoke-package-exports.mjs --check-targets --package-root <dir>
 */

import { execFileSync } from "node:child_process"
import {
    closeSync,
    existsSync,
    lstatSync,
    mkdirSync,
    openSync,
    readFileSync,
    readdirSync,
    realpathSync,
    statSync,
    writeFileSync,
} from "node:fs"
import { promises as fs } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import process from "node:process"
import { fileURLToPath } from "node:url"
import { gunzipSync } from "node:zlib"

/** Conditions Node applies to an `import` in this process. */
const ESM_CONDITIONS = new Set(["node", "import", "default"])

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const REPOSITORY_ROOT = path.resolve(path.dirname(SCRIPT_PATH), "..")

/**
 * @param {unknown} manifest
 * @returns {Record<string, unknown>}
 */
export function parsePackageExports(manifest) {
    if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
        throw new Error("package.json exports: manifest must be an object")
    }
    const exportsField = /** @type {{ exports?: unknown }} */ (manifest).exports
    if (typeof exportsField === "string") return { ".": exportsField }
    if (
        !exportsField ||
        typeof exportsField !== "object" ||
        Array.isArray(exportsField)
    ) {
        throw new Error(
            "package.json exports: expected a string or a subpath object",
        )
    }
    const keys = Object.keys(exportsField)
    const subpaths = keys.filter(key => key === "." || key.startsWith("./"))
    if (subpaths.length === 0) return { ".": exportsField }
    if (subpaths.length !== keys.length) {
        throw new Error(
            "package.json exports: mixed subpath and condition keys",
        )
    }
    return /** @type {Record<string, unknown>} */ (exportsField)
}

/**
 * Node walks export conditions in object order and uses the first active one.
 * `node` then `import` then `default` is the runtime set; `types` is not.
 *
 * @param {unknown} value
 * @param {string} subpath
 * @returns {string | null}
 */
export function resolveEsmTarget(value, subpath = ".") {
    if (typeof value === "string") return assertRelativeTarget(value, subpath)
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        return null
    }
    for (const [condition, nested] of Object.entries(value)) {
        if (!ESM_CONDITIONS.has(condition)) continue
        const resolved = resolveEsmTarget(nested, subpath)
        if (resolved) return resolved
    }
    return null
}

/**
 * @param {Record<string, unknown>} exportsMap
 * @returns {{ subpath: string, target: string, pattern: boolean }[]}
 */
export function listPublicSubpaths(exportsMap) {
    const entries = []
    for (const [subpath, value] of Object.entries(exportsMap)) {
        if (subpath !== "." && !subpath.startsWith("./")) {
            throw new Error(
                `package.json exports: ${subpath} is not a public subpath`,
            )
        }
        // `null` blocks the subpath. It is not a public import.
        if (value === null) continue
        const target = resolveEsmTarget(value, subpath)
        if (!target) {
            throw new Error(
                `package.json exports: ${subpath} has no Node ESM target`,
            )
        }
        entries.push({
            subpath,
            target,
            pattern: target.includes("*"),
        })
    }
    return entries
}

/**
 * @param {string} packageName
 * @param {string} subpath
 */
export function packageSpecifier(packageName, subpath) {
    if (subpath === ".") return packageName
    if (!subpath.startsWith("./")) {
        throw new Error(`package.json exports: ${subpath} is not a subpath`)
    }
    return `${packageName}${subpath.slice(1)}`
}

/**
 * @param {string} packageRoot
 * @param {{ subpath: string, target: string, pattern: boolean }[]} subpaths
 * @returns {{ subpath: string, target: string, pattern: boolean }[]}
 */
export function missingExportTargets(packageRoot, subpaths) {
    const missing = []
    for (const entry of subpaths) {
        if (entry.pattern) {
            const directory = patternDirectory(packageRoot, entry.target)
            if (!isNonEmptyDirectory(directory)) missing.push(entry)
            continue
        }
        if (!isFile(path.join(packageRoot, entry.target))) missing.push(entry)
    }
    return missing
}

/**
 * @param {{
 *   code?: string | null,
 *   message?: string,
 *   stack?: string,
 *   phase?: string,
 * }} error
 * @returns {"missing-export" | "cjs-require" | "import"}
 */
export function classifyImportFailure(error) {
    const code = typeof error?.code === "string" ? error.code : ""
    const text = [code, error?.message, error?.stack]
        .filter(part => typeof part === "string")
        .join("\n")
    if (
        /require is not defined/i.test(text) ||
        /ReferenceError: require\b/.test(text)
    ) {
        return "cjs-require"
    }
    if (error?.phase === "resolve") return "missing-export"
    if (
        code === "ERR_PACKAGE_PATH_NOT_EXPORTED" ||
        /ERR_PACKAGE_PATH_NOT_EXPORTED/.test(text) ||
        /is not defined by "exports"/i.test(text) ||
        /does not provide an export named/i.test(text)
    ) {
        return "missing-export"
    }
    return "import"
}

/**
 * @param {string} target
 * @param {string} subpath
 */
function assertRelativeTarget(target, subpath) {
    if (!target.startsWith("./") || path.isAbsolute(target)) {
        throw new Error(
            `package.json exports: ${subpath} target must be a relative path`,
        )
    }
    if (target.split("/").includes("..")) {
        throw new Error(
            `package.json exports: ${subpath} target escapes the package`,
        )
    }
    return target
}

/**
 * @param {string} packageRoot
 * @param {string} target
 */
function patternDirectory(packageRoot, target) {
    const relative = target.slice(2, target.indexOf("*"))
    const directory = relative.endsWith("/")
        ? relative.slice(0, -1)
        : relative
    return path.join(packageRoot, directory)
}

/**
 * @param {string} file
 */
function isFile(file) {
    try {
        return statSync(file).isFile()
    } catch (error) {
        if (/** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT") {
            return false
        }
        throw error
    }
}

/**
 * @param {string} directory
 */
function isNonEmptyDirectory(directory) {
    try {
        return (
            statSync(directory).isDirectory() &&
            readdirSync(directory).length > 0
        )
    } catch (error) {
        if (/** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT") {
            return false
        }
        throw error
    }
}

/**
 * @param {string} packageRoot
 */
function readSubpaths(packageRoot) {
    const manifestPath = path.join(packageRoot, "package.json")
    let manifest
    try {
        manifest = JSON.parse(readText(manifestPath))
    } catch (error) {
        throw new Error(
            `package.json exports: cannot read ${manifestPath}: ${
                /** @type {Error} */ (error).message
            }`,
        )
    }
    const name = /** @type {{ name?: unknown }} */ (manifest).name
    if (typeof name !== "string" || name.length === 0) {
        throw new Error("package.json exports: package name is missing")
    }
    const subpaths = listPublicSubpaths(parsePackageExports(manifest))
    if (subpaths.length === 0) {
        throw new Error("package.json exports: no public subpaths")
    }
    return { name, subpaths }
}

/**
 * @param {string} file
 */
function readText(file) {
    return readFileSync(file, "utf8")
}

/**
 * @param {string[]} argv
 */
function parseArgs(argv) {
    const args = {
        checkTargets: false,
        packageRoot: REPOSITORY_ROOT,
    }
    for (let index = 2; index < argv.length; index += 1) {
        const arg = argv[index]
        if (arg === "--check-targets") {
            args.checkTargets = true
            continue
        }
        if (arg === "--package-root") {
            const root = argv[index + 1]
            if (!root) throw new Error("--package-root needs a directory")
            args.packageRoot = path.resolve(root)
            index += 1
            continue
        }
        throw new Error(`unknown argument ${arg}`)
    }
    return args
}

/**
 * @param {{ subpath: string, target: string }[]} missing
 */
function reportMissing(missing) {
    for (const entry of missing) {
        console.error(`missing-export: ${entry.subpath} -> ${entry.target}`)
    }
}

/**
 * Absolute path to npm-cli.js for this Node install. Never resolved through PATH.
 *
 * @returns {string}
 */
function resolveNpmCli() {
    const fromEnv = process.env.npm_execpath
    if (
        typeof fromEnv === "string" &&
        path.isAbsolute(fromEnv) &&
        isFile(fromEnv)
    ) {
        return fromEnv
    }
    const nodeBinaries = new Set([process.execPath])
    try {
        nodeBinaries.add(realpathSync(process.execPath))
    } catch {
        // process.execPath is already the binary to search beside.
    }
    for (const nodeBinary of nodeBinaries) {
        const cli = path.resolve(
            path.dirname(nodeBinary),
            "..",
            "lib",
            "node_modules",
            "npm",
            "bin",
            "npm-cli.js",
        )
        if (isFile(cli)) return cli
    }
    throw new Error(
        "smoke-package-exports: npm-cli.js was not found next to node. " +
            "Set npm_execpath to an absolute path.",
    )
}

/**
 * @param {string} packageRoot
 * @param {string} destination
 */
function packPackage(packageRoot, destination) {
    const stdout = execFileSync(
        process.execPath,
        [
            resolveNpmCli(),
            "pack",
            "--json",
            "--pack-destination",
            destination,
        ],
        {
            cwd: packageRoot,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "inherit"],
            maxBuffer: 16 * 1024 * 1024,
        },
    )
    const packed = JSON.parse(stdout)
    const filename = packed?.[0]?.filename
    if (typeof filename !== "string") {
        throw new Error("smoke-package-exports: npm pack returned no filename")
    }
    return path.join(destination, filename)
}

/**
 * Unpack a gzipped ustar archive. Entry paths stay inside `destination`.
 *
 * @param {string} tarball
 * @param {string} destination
 */
export function extractTarball(tarball, destination) {
    const archive = gunzipSync(readFileSync(tarball))
    let offset = 0
    let pendingName = null
    while (offset + 512 <= archive.length) {
        const header = archive.subarray(offset, offset + 512)
        offset += 512
        if (header.every(byte => byte === 0)) break
        const size = readTarOctal(header, 124, 12)
        const typeflag = header[156]
        const dataEnd = offset + size
        if (dataEnd > archive.length) {
            throw new Error("smoke-package-exports: truncated tar entry")
        }
        const payload = archive.subarray(offset, dataEnd)
        offset += Math.ceil(size / 512) * 512
        if (typeflag === 76 || typeflag === 120) {
            pendingName =
                typeflag === 76
                    ? payload.toString("utf8").replace(/\0+$/u, "")
                    : paxPath(payload)
            continue
        }
        const entryName = pendingName || readTarName(header)
        pendingName = null
        if (typeflag === 103) continue
        const isDirectory = typeflag === 53 || entryName.endsWith("/")
        const target = safeTarPath(destination, entryName)
        if (isDirectory) {
            mkdirSync(target, { recursive: true })
            continue
        }
        if (typeflag !== 0 && typeflag !== 48) continue
        mkdirSync(path.dirname(target), { recursive: true })
        writeFileSync(target, payload)
    }
    return destination
}

/**
 * @param {Buffer} header
 * @param {number} start
 * @param {number} length
 */
function readTarOctal(header, start, length) {
    const text = header
        .subarray(start, start + length)
        .toString("utf8")
        .replace(/\0.*/u, "")
        .trim()
    if (!text) return 0
    const value = Number.parseInt(text, 8)
    if (!Number.isFinite(value) || value < 0) {
        throw new Error("smoke-package-exports: bad tar size")
    }
    return value
}

/**
 * @param {Buffer} header
 */
function readTarName(header) {
    const name = header.subarray(0, 100).toString("utf8").replace(/\0.*/u, "")
    const prefix = header
        .subarray(345, 500)
        .toString("utf8")
        .replace(/\0.*/u, "")
    return prefix ? `${prefix}/${name}` : name
}

/**
 * @param {Buffer} payload
 */
function paxPath(payload) {
    const text = payload.toString("utf8")
    let offset = 0
    let found = null
    while (offset < text.length) {
        const space = text.indexOf(" ", offset)
        if (space < 0) break
        const length = Number(text.slice(offset, space))
        if (!Number.isInteger(length) || length <= 0) break
        const record = text.slice(offset, offset + length)
        const separator = record.indexOf("=")
        const key = record.slice(space - offset + 1, separator)
        if (key === "path") {
            found = record.slice(separator + 1).replace(/\n$/u, "")
        }
        offset += length
    }
    return found
}

/**
 * @param {string} destination
 * @param {string} entryName
 */
function safeTarPath(destination, entryName) {
    if (
        !entryName ||
        entryName.includes("\0") ||
        path.isAbsolute(entryName) ||
        path.win32.isAbsolute(entryName)
    ) {
        throw new Error(
            `smoke-package-exports: unsafe tar entry ${entryName}`,
        )
    }
    const root = path.resolve(destination)
    const resolved = path.resolve(root, entryName)
    const relative = path.relative(root, resolved)
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
        throw new Error(
            `smoke-package-exports: tar entry escapes destination: ${entryName}`,
        )
    }
    return resolved
}

/**
 * Point the consumer at the packed package, and at the workspace install for
 * everything that package imports. Repacking those dependencies is the job of
 * `scripts/test-packed-esm.mjs`.
 *
 * @param {string} repoNodeModules
 * @param {string} consumerNodeModules
 * @param {string} packageName
 * @param {string} extractedPackage
 */
async function installPackedPackage(
    repoNodeModules,
    consumerNodeModules,
    packageName,
    extractedPackage,
) {
    if (!existsSync(repoNodeModules)) {
        throw new Error(
            "smoke-package-exports: node_modules is missing. " +
                "Install dependencies first.",
        )
    }
    await fs.mkdir(consumerNodeModules, { recursive: true })
    for (const entry of readdirSync(repoNodeModules)) {
        if (entry.startsWith(".")) continue
        const source = path.join(repoNodeModules, entry)
        await fs.symlink(
            await fs.realpath(source),
            path.join(consumerNodeModules, entry),
        )
    }
    const installPath = packageInstallPath(consumerNodeModules, packageName)
    await fs.rm(installPath, { recursive: true, force: true })
    await fs.mkdir(path.dirname(installPath), { recursive: true })
    await fs.rename(extractedPackage, installPath)
    return installPath
}

/**
 * @param {string} nodeModules
 * @param {string} packageName
 */
function packageInstallPath(nodeModules, packageName) {
    if (packageName.startsWith("@")) {
        const [scope, name] = packageName.split("/")
        return path.join(nodeModules, scope, name)
    }
    return path.join(nodeModules, packageName)
}

/**
 * @param {{ subpath: string, specifier: string, target: string }[]} entries
 */
function consumerProgram(entries) {
    return `
import { writeFile } from "node:fs/promises"

const entries = ${JSON.stringify(entries)}
const results = []
for (const entry of entries) {
    const started = Date.now()
    let resolved
    try {
        resolved = import.meta.resolve(entry.specifier)
    } catch (error) {
        results.push(failure(entry, "resolve", error, started))
        await writeFile(process.env.SMOKE_RESULT, JSON.stringify(results))
        continue
    }
    const pathname = decodeURIComponent(new URL(resolved).pathname)
    if (!pathname.endsWith(entry.target.slice(1))) {
        results.push({
            subpath: entry.subpath,
            specifier: entry.specifier,
            ok: false,
            phase: "resolve",
            code: "ERR_MODULE_NOT_FOUND",
            message:
                "resolved " + resolved + " but export target is " + entry.target,
            ms: Date.now() - started,
        })
        await writeFile(process.env.SMOKE_RESULT, JSON.stringify(results))
        continue
    }
    try {
        await import(entry.specifier)
        results.push({
            subpath: entry.subpath,
            specifier: entry.specifier,
            ok: true,
            ms: Date.now() - started,
        })
    } catch (error) {
        results.push(failure(entry, "import", error, started))
    }
    await writeFile(process.env.SMOKE_RESULT, JSON.stringify(results))
}

function failure(entry, phase, error, started) {
    return {
        subpath: entry.subpath,
        specifier: entry.specifier,
        ok: false,
        phase,
        code: typeof error?.code === "string" ? error.code : null,
        message: error?.stack || error?.message || String(error),
        ms: Date.now() - started,
    }
}
`
}

/**
 * @param {string} consumerDir
 * @param {{ subpath: string, specifier: string, target: string }[]} entries
 * @param {string} resultPath
 */
function importSubpaths(consumerDir, entries, resultPath) {
    const stderrPath = path.join(consumerDir, "import-stderr.txt")
    const stderrFd = openSync(stderrPath, "w")
    try {
        execFileSync(
            process.execPath,
            ["--input-type=module", "--eval", consumerProgram(entries)],
            {
                cwd: consumerDir,
                env: { ...process.env, SMOKE_RESULT: resultPath },
                stdio: ["ignore", "ignore", stderrFd],
                timeout: 5 * 60 * 1000,
            },
        )
    } finally {
        closeSync(stderrFd)
    }
}

/**
 * @param {string} message
 */
function firstLines(message, count = 12) {
    return message
        .split("\n")
        .slice(0, count)
        .join("\n")
        .trim()
}

/**
 * @param {string} packageRoot
 */
async function smoke(packageRoot) {
    const { name, subpaths } = readSubpaths(packageRoot)
    const missing = missingExportTargets(packageRoot, subpaths)
    if (missing.length > 0) {
        reportMissing(missing)
        return 1
    }

    const importable = subpaths.filter(entry => !entry.pattern)
    const patterns = subpaths.filter(entry => entry.pattern)
    const temporaryRoot = await fs.mkdtemp(
        path.join(tmpdir(), "demosdk-export-smoke-"),
    )
    try {
        const tarball = packPackage(packageRoot, temporaryRoot)
        const extractDir = path.join(temporaryRoot, "extract")
        await fs.mkdir(extractDir)
        const extractedRoot = extractTarball(tarball, extractDir)
        const extracted = path.join(extractedRoot, "package")
        if (!isFile(path.join(extracted, "package.json"))) {
            throw new Error(
                "smoke-package-exports: packed tarball has no package.json",
            )
        }
        const packedMissing = missingExportTargets(extracted, subpaths)
        if (packedMissing.length > 0) {
            console.error(
                "smoke-package-exports: " +
                    `${path.basename(tarball)} dropped export targets`,
            )
            reportMissing(packedMissing)
            return 1
        }

        const consumer = path.join(temporaryRoot, "consumer")
        await fs.mkdir(consumer)
        await fs.writeFile(
            path.join(consumer, "package.json"),
            `${JSON.stringify({ private: true, type: "module" }, null, 2)}\n`,
        )
        const installed = await installPackedPackage(
            path.join(packageRoot, "node_modules"),
            path.join(consumer, "node_modules"),
            name,
            extracted,
        )
        if (!lstatSync(installed).isDirectory()) {
            throw new Error(
                "smoke-package-exports: packed package was not installed",
            )
        }

        const entries = importable.map(entry => ({
            subpath: entry.subpath,
            specifier: packageSpecifier(name, entry.subpath),
            target: entry.target,
        }))
        const resultPath = path.join(temporaryRoot, "results.json")
        try {
            importSubpaths(consumer, entries, resultPath)
        } catch (error) {
            const partial = existsSync(resultPath)
                ? JSON.parse(await fs.readFile(resultPath, "utf8"))
                : []
            const done = new Set(partial.map(result => result.subpath))
            const pending = entries.filter(entry => !done.has(entry.subpath))
            console.error(
                `smoke-package-exports: importer stopped: ${
                    /** @type {Error} */ (error).message
                }`,
            )
            if (pending.length > 0) {
            console.error(
                "smoke-package-exports: next subpath was " +
                    pending[0].specifier,
            )
            }
            return reportResults(name, tarball, patterns, partial, pending)
        }
        const results = JSON.parse(await fs.readFile(resultPath, "utf8"))
        return reportResults(name, tarball, patterns, results, [])
    } finally {
        await fs.rm(temporaryRoot, { recursive: true, force: true })
    }
}

/**
 * @param {string} name
 * @param {string} tarball
 * @param {{ subpath: string, target: string }[]} patterns
 * @param {{
 *   subpath: string,
 *   specifier: string,
 *   ok: boolean,
 *   phase?: string,
 *   code?: string | null,
 *   message?: string,
 * }[]} results
 * @param {{ specifier: string }[]} pending
 */
function reportResults(name, tarball, patterns, results, pending) {
    console.log(
        `smoke-package-exports: packed ${path.basename(tarball)} for ${name}`,
    )
    for (const pattern of patterns) {
        console.log(`ok    pattern ${pattern.subpath} -> ${pattern.target}`)
    }
    let failed = 0
    for (const result of results) {
        if (result.ok) {
            console.log(`ok    ${result.specifier}`)
            continue
        }
        failed += 1
        const kind = classifyImportFailure(result)
        console.error(`FAIL  ${kind}  ${result.specifier}`)
        console.error(
            firstLines(result.message || kind).replace(/^/gm, "      "),
        )
    }
    for (const entry of pending) {
        failed += 1
        console.error(`FAIL  import  ${entry.specifier}`)
        console.error("      importer stopped before this subpath")
    }
    const passed = results.filter(result => result.ok).length
    console.log(
        `smoke-package-exports: ${passed} passed, ${failed} failed ` +
            `on ${process.version}`,
    )
    return failed === 0 ? 0 : 1
}

async function main() {
    const args = parseArgs(process.argv)
    if (args.checkTargets) {
        const { subpaths } = readSubpaths(args.packageRoot)
        const missing = missingExportTargets(args.packageRoot, subpaths)
        if (missing.length > 0) {
            reportMissing(missing)
            return 1
        }
        const patterns = subpaths.filter(entry => entry.pattern).length
        console.log(
            `smoke-package-exports: ${subpaths.length} export targets ` +
                `on disk (${patterns} patterns)`,
        )
        return 0
    }
    return smoke(args.packageRoot)
}

const invokedDirectly =
    process.argv[1] !== undefined &&
    path.resolve(process.argv[1]) === SCRIPT_PATH

if (invokedDirectly) {
    main()
        .then(code => {
            process.exitCode = code
        })
        .catch(error => {
            console.error(
                error instanceof Error ? error.message : String(error),
            )
            process.exitCode = 1
        })
}
