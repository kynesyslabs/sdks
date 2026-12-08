import { readFileSync } from "fs"
import { join } from "path"

/**
 * Offline spike for RFC-008. Walks `exports` against a tarball file list,
 * rejects leaked paths, and checks `engines` plus provenance. It does not
 * pack, install, or read the environment.
 */
const ROOT = join(__dirname, "..", "..", "..")

const ACCEPT = ["20.19.0", "22.18.0"]
const REJECT = ["18.20.4", "20.18.9"]

const TEST_SEGMENT = new Set(["test", "tests", "__tests__", "__fixtures__", "fixtures"])
const TEST_FILE = /^(?:.*\.(?:spec|test)|(?:spec|test))\.(?:[cm]?js|[cm]?ts|tsx)$/

export interface ExportTarget {
	subpath: string
	conditions: string[]
	specifier: string
}

export interface PackageManifest {
	engines?: { node?: unknown }
	publishConfig?: { provenance?: unknown }
	exports?: unknown
	files?: unknown
}

export interface PackagingIssue {
	code:
		| "missing-export-target"
		| "empty-wildcard"
		| "leaked-path"
		| "missing-engines"
		| "engines-range"
		| "missing-provenance"
	detail: string
}

interface SemVer {
	major: number
	minor: number
	patch: number
}

const ROOT_SUBPATHS = [
	".",
	"./types",
	"./websdk",
	"./demoswork",
	"./xmcore",
	"./xmcore/evm",
	"./xmcore/ibc",
	"./xmcore/multiversx",
	"./xmcore/solana",
	"./xmcore/ton",
	"./xmcore/xrpl",
	"./xmcore/btc",
	"./xmcore/aptos",
	"./xmcore/near",
	"./xmcore/tron",
	"./xm-websdk",
	"./xm-localsdk",
	"./wallet",
	"./abstraction",
	"./instant-messaging",
	"./l2ps",
	"./utils",
	"./encryption",
	"./bridge",
	"./bridge/rubic",
	"./storage",
	"./d402",
	"./d402/server",
	"./d402/client",
	"./keyserver",
	"./tlsnotary",
	"./tlsnotary/service",
	"./tlsnotary/webpack",
	"./tlsnotary/auto-init",
	"./tlsnotary/wasm/*",
	"./identity",
	"./identity/cci",
	"./identity/vlei",
]

export function normalizePackedPath(entry: string): string {
	let path = entry.replace(/\\/g, "/").trim()
	if (path.startsWith("./")) path = path.slice(2)
	if (path.startsWith("package/")) path = path.slice("package/".length)
	return path
}

function walk(
	subpath: string,
	conditions: string[],
	value: unknown,
	targets: ExportTarget[],
): void {
	if (value == null) return
	if (typeof value === "string") {
		targets.push({ subpath, conditions: [...conditions], specifier: value })
		return
	}
	if (Array.isArray(value)) {
		for (const entry of value) walk(subpath, conditions, entry, targets)
		return
	}
	if (typeof value === "object") {
		for (const [condition, nested] of Object.entries(value as Record<string, unknown>)) {
			walk(subpath, [...conditions, condition], nested, targets)
		}
	}
}

export function collectExportTargets(exportsField: unknown): ExportTarget[] {
	const targets: ExportTarget[] = []
	if (exportsField == null) return targets
	if (typeof exportsField === "string" || Array.isArray(exportsField)) {
		walk(".", [], exportsField, targets)
		return targets
	}
	if (typeof exportsField === "object") {
		for (const [subpath, nested] of Object.entries(exportsField as Record<string, unknown>)) {
			walk(subpath, [], nested, targets)
		}
	}
	return targets
}

function targetLabel(target: ExportTarget): string {
	const conditions = target.conditions.length ? target.conditions.join(",") : "default"
	return `${target.subpath} [${conditions}] -> ${target.specifier}`
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function matchesSpecifier(specifier: string, packedPath: string): boolean {
	const pattern = normalizePackedPath(specifier)
	if (!pattern.includes("*")) return pattern === packedPath
	const expression = new RegExp(
		`^${pattern.split("*").map(escapeRegExp).join("[^/]*")}$`,
	)
	return expression.test(packedPath)
}

function packedPaths(files: readonly string[]): string[] {
	const seen = new Set<string>()
	const paths: string[] = []
	for (const file of files) {
		const path = normalizePackedPath(file)
		if (path === "" || seen.has(path)) continue
		seen.add(path)
		paths.push(path)
	}
	return paths
}

function leakReason(path: string): string | null {
	if (path.startsWith("/") || path.split("/").includes("..")) return "escapes-package"
	const base = path.split("/").pop() ?? ""
	if (base === ".env" || base.startsWith(".env.") || base.endsWith(".env")) return "env-file"
	if (path.split("/").some(segment => TEST_SEGMENT.has(segment)) || TEST_FILE.test(base)) {
		return "test-fixture"
	}
	if (path.split("/").some(segment => segment.startsWith("."))) return "dotfile"
	return null
}

function parseVersion(input: string): SemVer | null {
	const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(input)
	if (!match) return null
	return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) }
}

function compare(left: SemVer, right: SemVer): number {
	if (left.major !== right.major) return left.major - right.major
	if (left.minor !== right.minor) return left.minor - right.minor
	return left.patch - right.patch
}

function satisfies(range: string, version: string): boolean {
	const actual = parseVersion(version)
	if (!actual) return false
	for (const part of range.split(/\s+/)) {
		const match = /^(>=|<=|>|<|=)?(\d+\.\d+\.\d+)$/.exec(part)
		if (!match) return false
		const operator = match[1] ?? "="
		const bound = parseVersion(match[2])
		if (!bound) return false
		const order = compare(actual, bound)
		const ok =
			(operator === ">=" && order >= 0) ||
			(operator === "<=" && order <= 0) ||
			(operator === ">" && order > 0) ||
			(operator === "<" && order < 0) ||
			(operator === "=" && order === 0)
		if (!ok) return false
	}
	return true
}

function rangeFailures(range: string): string[] {
	if (range.includes("||") || range.includes("*")) return ["unparsed"]
	for (const comparator of range.split(/\s+/)) {
		if (!/^(>=|<=|>|<|=)?\d+\.\d+\.\d+$/.test(comparator)) return ["unparsed"]
	}
	const failures: string[] = []
	for (const version of ACCEPT) {
		if (!satisfies(range, version)) failures.push(`rejects ${version}`)
	}
	for (const version of REJECT) {
		if (satisfies(range, version)) failures.push(`accepts ${version}`)
	}
	return failures
}

function rangeDetail(range: string, failures: string[]): string {
	return `engines.node "${range}" must accept 20.19.0 and 22.18.0 and reject 18.20.4 and 20.18.9 (${failures.join("; ")})`
}

function verifyFlags(manifest: PackageManifest, issues: PackagingIssue[]): void {
	const node = manifest.engines?.node
	if (typeof node !== "string" || node.trim() === "") {
		issues.push({ code: "missing-engines", detail: "engines.node is required" })
	} else {
		const failures = rangeFailures(node.trim())
		if (failures.length) {
			issues.push({ code: "engines-range", detail: rangeDetail(node.trim(), failures) })
		}
	}
	if (manifest.publishConfig?.provenance !== true) {
		issues.push({
			code: "missing-provenance",
			detail: "publishConfig.provenance must be true",
		})
	}
}

export function verifyPackaging(input: {
	manifest: PackageManifest
	tarballFiles: readonly string[]
}): { ok: boolean; issues: PackagingIssue[] } {
	// `files` negations are not evidence. The tarball list is the packed artifact.
	const issues: PackagingIssue[] = []
	const packed = packedPaths(input.tarballFiles)
	for (const target of collectExportTargets(input.manifest.exports)) {
		if (!target.specifier.startsWith("./")) {
			issues.push({
				code: "missing-export-target",
				detail: `${targetLabel(target)} is not a relative file`,
			})
			continue
		}
		const pattern = normalizePackedPath(target.specifier)
		if (pattern.includes("*")) {
			if (!packed.some(path => matchesSpecifier(target.specifier, path))) {
				issues.push({ code: "empty-wildcard", detail: targetLabel(target) })
			}
			continue
		}
		if (!packed.includes(pattern)) {
			issues.push({ code: "missing-export-target", detail: targetLabel(target) })
		}
	}
	for (const path of packed) {
		const reason = leakReason(path)
		if (reason) issues.push({ code: "leaked-path", detail: `${reason} ${path}` })
	}
	verifyFlags(input.manifest, issues)
	issues.sort((left, right) => left.code.localeCompare(right.code) || left.detail.localeCompare(right.detail))
	return { ok: issues.length === 0, issues }
}

const CLEAN_EXPORTS = {
	".": {
		node: {
			types: "./build/index.node.d.ts",
			default: "./build/index.node.js",
		},
		types: "./build/index.d.ts",
		default: "./build/index.js",
	},
	"./websdk": "./build/websdk/index.js",
	"./tlsnotary/wasm/*": "./build/tlsnotary/wasm/*",
}

function synthesize(targets: ExportTarget[]): string[] {
	const files = ["package/package.json", "package/README.md", "package/LICENSE"]
	for (const target of targets) {
		if (!target.specifier.startsWith("./")) continue
		const spec = normalizePackedPath(target.specifier)
		if (spec.includes("*")) {
			const prefix = spec.slice(0, spec.indexOf("*"))
			files.push(`package/${prefix}module.wasm`)
			files.push(`package/${prefix}snippets/snippet.js`)
		} else {
			files.push(`package/${spec}`)
		}
	}
	return files
}

function cleanInput(
	extraFiles: string[] = [],
	overrides: PackageManifest = {},
): { manifest: PackageManifest; tarballFiles: string[] } {
	const manifest: PackageManifest = {
		engines: { node: ">=20.19.0" },
		publishConfig: { provenance: true },
		exports: CLEAN_EXPORTS,
		...overrides,
	}
	return {
		manifest,
		tarballFiles: [...synthesize(collectExportTargets(manifest.exports)), ...extraFiles],
	}
}

describe("RFC-008 manifest-to-tarball verifier", () => {
	it("accepts a tarball that contains every conditional target", () => {
		expect(verifyPackaging(cleanInput()).ok).toBe(true)
	})

	it("strips one npm pack package root", () => {
		expect(normalizePackedPath("package/build/index.js")).toBe("build/index.js")
		expect(normalizePackedPath("./package/build/index.js")).toBe("build/index.js")
		expect(normalizePackedPath("package\\build\\index.js")).toBe("build/index.js")
	})

	it("reports a missing concrete target", () => {
		const input = cleanInput()
		input.tarballFiles = input.tarballFiles.filter(file => !file.endsWith("websdk/index.js"))
		expect(verifyPackaging(input).issues).toEqual([
			{
				code: "missing-export-target",
				detail: "./websdk [default] -> ./build/websdk/index.js",
			},
		])
	})

	it("treats a star as one path segment", () => {
		const input = cleanInput()
		expect(verifyPackaging(input).ok).toBe(true)
		const withOnlyNested = {
			...input,
			tarballFiles: input.tarballFiles.filter(file => !file.endsWith("/module.wasm")),
		}
		expect(verifyPackaging(withOnlyNested).issues).toEqual([
			{
				code: "empty-wildcard",
				detail: "./tlsnotary/wasm/* [default] -> ./build/tlsnotary/wasm/*",
			},
		])
	})

	it("requires every relative entry in an export array", () => {
		const input = cleanInput([], {
			exports: {
				"./utils": ["./build/utils/index.js", "./build/utils/fallback.js"],
			},
		})
		input.tarballFiles = input.tarballFiles.filter(file => !file.endsWith("fallback.js"))
		expect(verifyPackaging(input).issues).toEqual([
			{
				code: "missing-export-target",
				detail: "./utils [default] -> ./build/utils/fallback.js",
			},
		])
	})

	it("ignores a null condition", () => {
		const input = cleanInput([], {
			exports: {
				".": {
					browser: null,
					default: "./build/index.js",
				},
			},
		})
		expect(verifyPackaging(input).ok).toBe(true)
	})

	it("rejects a target that is not a relative file", () => {
		const input = cleanInput([], {
			exports: { "./peer": "some-package" },
		})
		expect(verifyPackaging(input).issues).toEqual([
			{
				code: "missing-export-target",
				detail: "./peer [default] -> some-package is not a relative file",
			},
		])
	})

	it("allows a packed source map", () => {
		expect(verifyPackaging(cleanInput(["package/build/index.js.map"])).ok).toBe(true)
	})

	it.each([
		["package/.env", "env-file .env"],
		["package/build/.env.local", "env-file build/.env.local"],
		["package/config/production.env", "env-file config/production.env"],
		["package/.npmrc", "dotfile .npmrc"],
		["package/.github/workflows/publish.yml", "dotfile .github/workflows/publish.yml"],
		["package/build/tests/hidden.js", "test-fixture build/tests/hidden.js"],
		["package/src/test/helper.ts", "test-fixture src/test/helper.ts"],
		["package/__fixtures__/case.json", "test-fixture __fixtures__/case.json"],
		["package/build/foo.spec.ts", "test-fixture build/foo.spec.ts"],
		["package/build/foo.test.mjs", "test-fixture build/foo.test.mjs"],
		["package/build/test.js", "test-fixture build/test.js"],
		["package/../.env", "escapes-package ../.env"],
		["/tmp/.env", "escapes-package /tmp/.env"],
	] as const)("rejects %s", (entry, detail) => {
		expect(verifyPackaging(cleanInput([entry])).issues).toEqual([
			{ code: "leaked-path", detail },
		])
	})

	it("does not treat a files negation as proof the tests directory is absent", () => {
		const input = cleanInput(["package/build/tests/hidden.js"], {
			files: ["build/", "!build/tests"],
		})
		expect(verifyPackaging(input).issues).toEqual([
			{ code: "leaked-path", detail: "test-fixture build/tests/hidden.js" },
		])
	})

	it("accepts engines.node >=20.19.0 and provenance true", () => {
		expect(verifyPackaging(cleanInput()).issues).toEqual([])
	})

	it("accepts an upper bound that still contains both smoke nodes", () => {
		const input = cleanInput([], { engines: { node: ">=20.19.0 <23.0.0" } })
		expect(verifyPackaging(input).ok).toBe(true)
	})

	it("rejects a missing engines field", () => {
		const input = cleanInput([], { engines: undefined, publishConfig: { provenance: true } })
		expect(verifyPackaging(input).issues).toEqual([
			{ code: "missing-engines", detail: "engines.node is required" },
		])
	})

	it("rejects a range that includes Node 18", () => {
		const input = cleanInput([], { engines: { node: ">=18.0.0" } })
		expect(verifyPackaging(input).issues).toEqual([
			{
				code: "engines-range",
				detail:
					'engines.node ">=18.0.0" must accept 20.19.0 and 22.18.0 and reject 18.20.4 and 20.18.9 (accepts 18.20.4; accepts 20.18.9)',
			},
		])
	})

	it("rejects a range that excludes a smoke node", () => {
		const input = cleanInput([], { engines: { node: ">=22.0.0" } })
		expect(verifyPackaging(input).issues).toEqual([
			{
				code: "engines-range",
				detail:
					'engines.node ">=22.0.0" must accept 20.19.0 and 22.18.0 and reject 18.20.4 and 20.18.9 (rejects 20.19.0)',
			},
		])
	})

	it.each(["^20.19.0", "*", ">=20.19.0 || >=22.0.0"])("rejects unparsed range %s", range => {
		const input = cleanInput([], { engines: { node: range } })
		expect(verifyPackaging(input).issues[0]).toEqual({
			code: "engines-range",
			detail: rangeDetail(range, ["unparsed"]),
		})
	})

	it.each([undefined, false, "true"])("rejects provenance %j", provenance => {
		const input = cleanInput([], { publishConfig: { provenance } })
		expect(verifyPackaging(input).issues).toEqual([
			{ code: "missing-provenance", detail: "publishConfig.provenance must be true" },
		])
	})
})

describe("the root manifest on main", () => {
	const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as PackageManifest & {
		type?: string
	}
	const targets = collectExportTargets(manifest.exports)

	it("lists the published subpaths and no require condition", () => {
		const subpaths: string[] = []
		for (const target of targets) {
			if (!subpaths.includes(target.subpath)) subpaths.push(target.subpath)
		}
		expect(manifest.type).toBe("module")
		expect(subpaths).toEqual(ROOT_SUBPATHS)
		expect(targets.filter(target => target.specifier.includes("*"))).toHaveLength(1)
		// Includes the browser condition targets of the pre-bundled browser builds.
		expect(targets.filter(target => !target.specifier.includes("*"))).toHaveLength(104)
		expect(targets.some(target => target.conditions.includes("require"))).toBe(false)
		expect(
			targets.find(target => target.subpath === "./xmcore/xrpl" && target.conditions.includes("default"))
				?.specifier,
		).toBe(
			"./build/multichain/core/xrp.js",
		)
	})

	it("resolves every current export in a synthesized tarball and still lacks release flags", () => {
		const result = verifyPackaging({
			manifest,
			tarballFiles: synthesize(targets),
		})
		expect(result.ok).toBe(false)
		expect(result.issues.map(issue => issue.code)).toEqual([
			"missing-engines",
			"missing-provenance",
		])
	})

	it("adds an env leak without hiding the missing release flags", () => {
		const result = verifyPackaging({
			manifest,
			tarballFiles: [...synthesize(targets), "package/.env"],
		})
		expect(result.issues.map(issue => issue.code)).toEqual([
			"leaked-path",
			"missing-engines",
			"missing-provenance",
		])
		expect(result.issues[0]).toEqual({ code: "leaked-path", detail: "env-file .env" })
	})
})
