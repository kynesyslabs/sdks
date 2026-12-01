import { execFileSync } from "child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { pathToFileURL } from "url"

/**
 * Offline checks for scripts/smoke-package-exports.mjs.
 * The packed import itself needs a build and is not run here.
 */
const ROOT = join(__dirname, "..", "..")
const SCRIPT = join(ROOT, "scripts", "smoke-package-exports.mjs")
const SCRIPT_URL = pathToFileURL(SCRIPT).href

function runModule(body: string): string {
    return execFileSync(
        process.execPath,
        [
            "--input-type=module",
            "--eval",
            `import * as smoke from ${JSON.stringify(SCRIPT_URL)}\n${body}`,
        ],
        { encoding: "utf8" },
    )
}

function runScript(args: string[]): {
    status: number
    stdout: string
    stderr: string
} {
    try {
        const stdout = execFileSync(process.execPath, [SCRIPT, ...args], {
            encoding: "utf8",
        })
        return { status: 0, stdout, stderr: "" }
    } catch (error) {
        const failed = error as {
            status?: number
            stdout?: string
            stderr?: string
        }
        return {
            status: failed.status ?? 1,
            stdout: failed.stdout ?? "",
            stderr: failed.stderr ?? "",
        }
    }
}

describe("scripts/smoke-package-exports.mjs", () => {
    it("parses the root package.json exports into Node ESM targets", () => {
        const parsed = JSON.parse(
            runModule(`
                import { readFileSync } from "node:fs"
                const manifest = JSON.parse(readFileSync(${JSON.stringify(
                    join(ROOT, "package.json"),
                )}, "utf8"))
                const exportsMap = smoke.parsePackageExports(manifest)
                const subpaths = smoke.listPublicSubpaths(exportsMap)
                process.stdout.write(JSON.stringify({ exportsMap, subpaths }))
            `),
        ) as {
            exportsMap: Record<string, unknown>
            subpaths: { subpath: string; target: string; pattern: boolean }[]
        }

        const publicKeys = Object.entries(parsed.exportsMap)
            .filter(([, value]) => value !== null)
            .map(([key]) => key)
        expect(parsed.subpaths.map(entry => entry.subpath)).toEqual(publicKeys)
        expect(parsed.subpaths.find(entry => entry.subpath === ".")).toEqual({
            subpath: ".",
            target: "./build/index.node.js",
            pattern: false,
        })
        expect(
            parsed.subpaths.find(entry => entry.subpath === "./websdk"),
        ).toMatchObject({ target: "./build/websdk/index.js", pattern: false })
        expect(
            parsed.subpaths.find(entry => entry.subpath === "./encryption"),
        ).toMatchObject({
            target: "./build/encryption/index.js",
            pattern: false,
        })
        expect(
            parsed.subpaths.find(
                entry => entry.subpath === "./tlsnotary/wasm/*",
            ),
        ).toEqual({
            subpath: "./tlsnotary/wasm/*",
            target: "./build/tlsnotary/wasm/*",
            pattern: true,
        })
        for (const entry of parsed.subpaths) {
            expect(entry.target.startsWith("./")).toBe(true)
            expect(entry.target.includes("..")).toBe(false)
        }
        expect(
            JSON.parse(
                runModule(
                    "process.stdout.write(JSON.stringify(" +
                        'smoke.packageSpecifier("@kynesyslabs/demosdk", "./encryption")))',
                ),
            ),
        ).toBe("@kynesyslabs/demosdk/encryption")
    })

    it("detects a types-only export and missing export targets", () => {
        expect(() =>
            runModule(`
                smoke.listPublicSubpaths({
                    "./types-only": { "types": "./types.d.ts" }
                })
            `),
        ).toThrow(/\.\/types-only has no Node ESM target/)

        const root = mkdtempSync(join(tmpdir(), "smoke-exports-"))
        try {
            writeFileSync(
                join(root, "package.json"),
                JSON.stringify({
                    name: "export-fixture",
                    type: "module",
                    exports: {
                        ".": {
                            node: {
                                types: "./index.node.d.ts",
                                default: "./index.node.js",
                            },
                            default: "./index.js",
                        },
                        "./plain": "./plain.js",
                        "./gone": "./gone.js",
                        "./assets/*": "./assets/*",
                    },
                }),
            )
            // The browser/default file is present. Node ESM must still use
            // the `node` condition, which is not on disk.
            writeFileSync(
                join(root, "index.js"),
                "export const browser = true\n",
            )
            writeFileSync(join(root, "plain.js"), "export const plain = true\n")

            const missing = JSON.parse(
                runModule(`
                    import { readFileSync } from "node:fs"
                    const manifest = JSON.parse(readFileSync(${JSON.stringify(
                        join(root, "package.json"),
                    )}, "utf8"))
                    const subpaths = smoke.listPublicSubpaths(
                        smoke.parsePackageExports(manifest),
                    )
                    const missing = smoke.missingExportTargets(
                        ${JSON.stringify(root)},
                        subpaths,
                    )
                    process.stdout.write(JSON.stringify(missing))
                `),
            ) as { subpath: string; target: string }[]

            expect(missing).toEqual([
                {
                    subpath: ".",
                    target: "./index.node.js",
                    pattern: false,
                },
                {
                    subpath: "./gone",
                    target: "./gone.js",
                    pattern: false,
                },
                {
                    subpath: "./assets/*",
                    target: "./assets/*",
                    pattern: true,
                },
            ])

            const failed = runScript([
                "--check-targets",
                "--package-root",
                root,
            ])
            expect(failed.status).toBe(1)
            expect(failed.stderr).toContain(
                "missing-export: . -> ./index.node.js",
            )
            expect(failed.stderr).toContain(
                "missing-export: ./gone -> ./gone.js",
            )
            expect(failed.stderr).toContain(
                "missing-export: ./assets/* -> ./assets/*",
            )
            expect(failed.stderr).not.toContain("./plain")

            writeFileSync(
                join(root, "index.node.js"),
                "export const node = true\n",
            )
            writeFileSync(join(root, "gone.js"), "export const gone = true\n")
            mkdirSync(join(root, "assets"))
            writeFileSync(join(root, "assets", "note.txt"), "ok\n")

            const clean = runScript([
                "--check-targets",
                "--package-root",
                root,
            ])
            expect(clean.status).toBe(0)
            expect(clean.stdout).toContain("4 export targets on disk")
        } finally {
            rmSync(root, { recursive: true, force: true })
        }
    })

    it("classifies a CJS require() failure apart from a thrown import", () => {
        const kinds = JSON.parse(
            runModule(`
                process.stdout.write(JSON.stringify({
                    require: smoke.classifyImportFailure({
                        phase: "import",
                        message: "ReferenceError: require is not defined",
                    }),
                    named: smoke.classifyImportFailure({
                        phase: "import",
                        code: "ERR_PACKAGE_PATH_NOT_EXPORTED",
                        message: "No such export",
                    }),
                    resolve: smoke.classifyImportFailure({
                        phase: "resolve",
                        code: "ERR_MODULE_NOT_FOUND",
                        message: "Cannot find module 'export-fixture'",
                    }),
                    other: smoke.classifyImportFailure({
                        phase: "import",
                        message: "window is not defined",
                    }),
                }))
            `),
        )
        expect(kinds).toEqual({
            require: "cjs-require",
            named: "missing-export",
            resolve: "missing-export",
            other: "import",
        })
    })

    it("unpacks a tarball inside the destination and rejects path escape", () => {
        const result = JSON.parse(
            runModule(`
                import { gzipSync } from "node:zlib"
                import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
                import { tmpdir } from "node:os"
                import { join } from "node:path"

                function entry(name, contents) {
                    const body = Buffer.from(contents)
                    const header = Buffer.alloc(512)
                    header.write(name)
                    const size = body.length.toString(8).padStart(11, "0")
                    header.write(size, 124)
                    header[156] = 48
                    const pad = (512 - (body.length % 512)) % 512
                    return Buffer.concat([header, body, Buffer.alloc(pad)])
                }

                const root = mkdtempSync(join(tmpdir(), "smoke-tar-"))
                const good = join(root, "good.tgz")
                writeFileSync(good, gzipSync(Buffer.concat([
                    entry("package/hello.txt", "ok"),
                    Buffer.alloc(1024),
                ])))
                const dest = join(root, "out")
                smoke.extractTarball(good, dest)
                const text = readFileSync(join(dest, "package/hello.txt"), "utf8")
                let escaped = false
                try {
                    const bad = join(root, "bad.tgz")
                    writeFileSync(bad, gzipSync(Buffer.concat([
                        entry("../evil.txt", "no"),
                        Buffer.alloc(1024),
                    ])))
                    smoke.extractTarball(bad, join(root, "bad-out"))
                } catch (error) {
                    escaped = /escapes destination/u.test(String(error.message))
                }
                process.stdout.write(JSON.stringify({ text, escaped }))
            `),
        ) as { text: string; escaped: boolean }

        expect(result).toEqual({ text: "ok", escaped: true })
    })
})
