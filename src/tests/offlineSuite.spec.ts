import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join, relative } from "path"

/**
 * Guards the pull request check that runs the offline specs
 * (.github/workflows/test.offline.yml, jest.offline.config.ts).
 */
const ROOT = join(__dirname, "..", "..")
const WORKFLOW = join(ROOT, ".github", "workflows", "test.offline.yml")

const { NETWORKED_SPECS, default: offlineConfig } = require("../../jest.offline.config")

function specFiles(dir: string): string[] {
    const out: string[] = []
    for (const entry of readdirSync(dir)) {
        if (entry === "node_modules" || entry === "build") continue
        const path = join(dir, entry)
        if (statSync(path).isDirectory()) {
            out.push(...specFiles(path))
        } else if (/\.(spec|test)\.ts$/.test(entry)) {
            out.push(path)
        }
    }
    return out
}

/** The specs the offline config would run, as repo-relative paths. */
function offlineSpecs(): string[] {
    const ignored = (offlineConfig.testPathIgnorePatterns as string[]).map(
        pattern => new RegExp(pattern.replace("<rootDir>", ROOT)),
    )
    return [...specFiles(join(ROOT, "src")), ...specFiles(join(ROOT, "tests"))]
        .filter(path => !ignored.some(pattern => pattern.test(path)))
        .map(path => relative(ROOT, path))
}

describe("the offline specs gate pull requests", () => {
    const workflow = readFileSync(WORKFLOW, "utf8")

    it("runs on every pull request to main, with no path filter", () => {
        expect(workflow).toMatch(/^on:\n {2}pull_request:\n {4}branches:\n {6}- main\n/m)
        expect(workflow).not.toMatch(/^\s*paths(-ignore)?:/m)
    })

    it("can only read the repository", () => {
        expect(workflow).toMatch(/^permissions:\n {2}contents: read\n/m)
        expect(workflow).not.toMatch(/write/)
    })

    it("pins every action by commit and installs the locked bun 1.4.4", () => {
        const uses = [...workflow.matchAll(/^\s*- uses: (\S+)/gm)].map(match => match[1])
        expect(uses.length).toBeGreaterThan(0)
        for (const action of uses) expect(action).toMatch(/@[0-9a-f]{40}$/)
        expect(workflow).toMatch(/bun-version: '1\.4\.4'/)
        expect(workflow).toMatch(/bun install .*--frozen-lockfile/)
    })

    it("runs the script that uses the offline config", () => {
        const scripts = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).scripts
        expect(workflow).toMatch(/run: bun run test:offline$/m)
        expect(scripts["test:offline"]).toContain("--config jest.offline.config.ts")
        expect(scripts["test"]).toContain("--config jest.offline.config.ts")
    })

    it("loads the focused-test guard from the offline setup", () => {
        const setup = readFileSync(join(ROOT, "jest.offline.setup.ts"), "utf8")
        expect(setup).toContain("assertNoFocusedOfflineTests(")
    })
})

describe("publish runs the offline specs before npm publish", () => {
    const workflow = readFileSync(
        join(ROOT, ".github", "workflows", "publish.yml"),
        "utf8",
    )

    it("runs bun run test:offline before npm publish", () => {
        const testAt = workflow.indexOf("run: bun run test:offline")
        const publishAt = workflow.indexOf("run: npm publish")
        expect(testAt).toBeGreaterThan(-1)
        expect(publishAt).toBeGreaterThan(testAt)
    })
})

describe("the offline spec selection", () => {
    it("lists only specs that exist", () => {
        const missing = (NETWORKED_SPECS as string[]).filter(path => !existsSync(join(ROOT, path)))
        expect(missing).toEqual([])
    })

    it("does not list a spec twice", () => {
        expect(new Set(NETWORKED_SPECS).size).toBe(NETWORKED_SPECS.length)
    })

    it("includes specs, and this one", () => {
        const included = offlineSpecs()
        expect(included.length).toBeGreaterThan(30)
        expect(included).toContain("src/tests/offlineSuite.spec.ts")
        for (const path of NETWORKED_SPECS) expect(included).not.toContain(path)
    })

    it("makes process.exit in a spec a failure instead of a silent green run", () => {
        expect(offlineConfig.setupFiles).toEqual(["<rootDir>/jest.offline.setup.ts"])

        const realExit = process.exit
        process.exit = jest.fn() as never
        try {
            jest.isolateModules(() => {
                require("../../jest.offline.setup")
            })
            expect(() => process.exit(0)).toThrow(/process\.exit\(0\) was called by a spec/)
        } finally {
            process.exit = realExit
        }
    })
})

const {
    assertNoFocusedOfflineTests,
    findFocusedMarkers,
    focusedTestViolations,
    offlineSpecPaths,
} = require("../../jest.focusedTests")

/** Build a focused-call token without putting one in this file's source. */
function focusedCall(kind: string): string {
    return [kind, "only"].join(".")
}

function aliasCall(parts: string[]): string {
    return parts.join("")
}

describe("focused tests fail the offline run", () => {
    it("detects focused calls and ignores comments, strings, and skips", () => {
        expect(findFocusedMarkers(`    ${focusedCall("test")}("works", () => {})`)).toEqual([
            expect.objectContaining({ line: 1, column: 5 }),
        ])
        expect(findFocusedMarkers(`    ${focusedCall("describe")}("works", () => {})`)).toHaveLength(1)
        expect(findFocusedMarkers(`    ${focusedCall("it")}("works", () => {})`)).toHaveLength(1)
        expect(findFocusedMarkers(`    ${focusedCall("test.concurrent")}("works", () => {})`)).toHaveLength(1)
        expect(findFocusedMarkers(`    ${focusedCall("describe")}.each([1])("works", () => {})`)).toHaveLength(1)
        for (const name of [aliasCall(["f", "it"]), aliasCall(["f", "describe"]), aliasCall(["f", "test"])]) {
            expect(findFocusedMarkers(`    ${name}("works", () => {})`)).toHaveLength(1)
        }

        expect(findFocusedMarkers(`    // ${focusedCall("test")}("hidden", () => {})`)).toEqual([])
        expect(findFocusedMarkers(`    /* ${focusedCall("describe")}("hidden", () => {}) */`)).toEqual([])
        expect(findFocusedMarkers(`    const label = "${focusedCall("it")}"`)).toEqual([])
        expect(findFocusedMarkers("    const label = `" + focusedCall("test") + "`")).toEqual([])
        expect(findFocusedMarkers(`    test.skip("works", () => {})`)).toEqual([])
        expect(findFocusedMarkers(`    test("works", () => {})`)).toEqual([])

        const interpolated = "`${" + focusedCall("test") + '("works", () => {})}`'
        expect(findFocusedMarkers(interpolated)).toHaveLength(1)

        const block = ["/*", focusedCall("test"), "*/", focusedCall("it") + '("works", () => {})'].join("\n")
        expect(findFocusedMarkers(block)).toEqual([expect.objectContaining({ line: 4 })])

        const spaced = ["", "", `    ${focusedCall("it")}("works", () => {})`].join("\n")
        expect(findFocusedMarkers(spaced)).toEqual([
            expect.objectContaining({
                line: 3,
                column: 5,
                text: `${focusedCall("it")}("works", () => {})`,
            }),
        ])
    })

    it("fails when an offline spec is focused and ignores the networked deny-list", () => {
        const dir = mkdtempSync(join(tmpdir(), "focused-offline-"))
        try {
            mkdirSync(join(dir, "src", "tests"), { recursive: true })
            writeFileSync(join(dir, "src", "example.spec.ts"), `${focusedCall("test")}("works", () => {})\n`)
            expect(() => assertNoFocusedOfflineTests(dir)).toThrow(/example\.spec\.ts:1:1/)

            writeFileSync(join(dir, "src", "example.spec.ts"), `test("works", () => {})\n`)
            writeFileSync(
                join(dir, "src", "tests", "native.spec.ts"),
                `${focusedCall("describe")}("networked", () => {})\n`,
            )
            expect(focusedTestViolations(dir)).toEqual([])
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it("finds no focused test in the specs the offline run executes", () => {
        const specs = offlineSpecPaths()
        expect(specs.length).toBeGreaterThan(30)
        expect(specs).toContain("src/tests/encryption/ucrypto.spec.ts")
        expect(specs).toContain("src/tests/networkInfoUnavailable.spec.ts")
        expect(specs).toContain("src/tests/txSignatureDomain.spec.ts")
        expect(specs).toContain("src/tests/l2ps/decryptTxSignature.spec.ts")
        expect(specs).toContain("src/tests/tlsnNotaryKey.spec.ts")
        expect(specs.filter(path => path.includes("d402")).length).toBeGreaterThan(0)
        expect(specs).not.toContain("src/tests/native.spec.ts")
        expect(focusedTestViolations()).toEqual([])
    })
})
