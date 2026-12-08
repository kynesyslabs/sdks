import { execFileSync } from "child_process"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { dirname, join } from "path"
import { pathToFileURL } from "url"

type _HygieneModule = typeof import("../../../scripts/verify-ci-hygiene.mjs")

/**
 * Offline checks for scripts/verify-ci-hygiene.mjs.
 * Fixtures are synthetic. Nothing here is a credential.
 */

const REPO_ROOT = join(__dirname, "..", "..", "..")
const SCRIPT = join(REPO_ROOT, "scripts", "verify-ci-hygiene.mjs")
const SHA = "a".repeat(40)
const SHA_UPPER = "A".repeat(40)

interface Finding {
    rule: string
    file: string
    line: number
    message: string
    job?: string
    command?: string
}

interface Report {
    ok: boolean
    findings: Finding[]
}

interface Streams {
    out: string
    err: string
    stdout: { write: (chunk: string) => void }
    stderr: { write: (chunk: string) => void }
}

interface HygieneApi {
    checkWorkflowYaml: (source: string, file?: string) => Finding[]
    checkTestSource: (source: string, file?: string) => Finding[]
    auditRepository: (root: string) => Report
    formatHuman: (report: Report) => string
    formatJson: (report: Report) => string
    runCli: (argv: string[], io?: { stdout?: Streams["stdout"], stderr?: Streams["stderr"] }) => number
}

const MODULE_URL = pathToFileURL(SCRIPT).href

// Jest compiles this suite as CommonJS and cannot import the ESM checker.
// Each assertion runs the exported function in its own Node process.
function call<T>(fn: string, args: unknown[]): T {
    const program = [
        `import * as api from ${JSON.stringify(MODULE_URL)};`,
        "const payload = JSON.parse(process.env.HYGIENE_PAYLOAD ?? \"{}\");",
        "if (payload.fn === \"runCli\") {",
        "    let out = \"\";",
        "    let err = \"\";",
        "    const code = api.runCli(payload.args[0], {",
        "        stdout: { write(chunk) { out += String(chunk); } },",
        "        stderr: { write(chunk) { err += String(chunk); } },",
        "    });",
        "    process.stdout.write(JSON.stringify({ code, out, err }));",
        "} else {",
        "    const result = api[payload.fn](...payload.args);",
        "    process.stdout.write(JSON.stringify(result));",
        "}",
    ].join("\n")
    try {
        const stdout = execFileSync(process.execPath, ["--input-type=module", "-e", program], {
            encoding: "utf8",
            env: { ...process.env, HYGIENE_PAYLOAD: JSON.stringify({ fn, args }) },
            maxBuffer: 32 * 1024 * 1024,
        })
        return JSON.parse(stdout) as T
    } catch (error) {
        const caught = error as { stderr?: string, stdout?: string }
        throw new Error(caught.stderr || caught.stdout || String(error))
    }
}

const api: HygieneApi = {
    checkWorkflowYaml: (source, file) => call("checkWorkflowYaml", file === undefined ? [source] : [source, file]),
    checkTestSource: (source, file) => call("checkTestSource", file === undefined ? [source] : [source, file]),
    auditRepository: (root) => call("auditRepository", [root]),
    formatHuman: (report) => call("formatHuman", [report]),
    formatJson: (report) => call("formatJson", [report]),
    runCli: (argv, io) => {
        const result = call<{ code: number, out: string, err: string }>("runCli", [argv])
        io?.stdout?.write(result.out)
        io?.stderr?.write(result.err)
        return result.code
    },
}

function streams(): Streams {
    const io: Streams = {
        out: "",
        err: "",
        stdout: { write: () => undefined },
        stderr: { write: () => undefined },
    }
    io.stdout.write = (chunk) => {
        io.out += chunk
    }
    io.stderr.write = (chunk) => {
        io.err += chunk
    }
    return io
}

function workflowFindings(source: string, file = "ci.yml"): Finding[] {
    return api.checkWorkflowYaml(source, file)
}

function job(body: string[], timeout = true): string {
    const lines = ["name: Sample", "on: push", "jobs:", "  build:"]
    if (timeout) lines.push("    timeout-minutes: 10")
    lines.push("    steps:", ...body)
    return lines.join("\n") + "\n"
}

function withRepo(run: (root: string) => void): void {
    const root = mkdtempSync(join(tmpdir(), "ci-hygiene-"))
    try {
        run(root)
    } finally {
        rmSync(root, { recursive: true, force: true })
    }
}

function writeRel(root: string, rel: string, content: string): void {
    const absolute = join(root, rel)
    mkdirSync(dirname(absolute), { recursive: true })
    writeFileSync(absolute, content)
}

function stripYamlComment(line: string): string {
    let quote: string | null = null
    for (let i = 0; i < line.length; i++) {
        const c = line[i]
        if (quote === "'") {
            if (c === "'" && line[i + 1] === "'") {
                i++
                continue
            }
            if (c === "'") quote = null
            continue
        }
        if (quote === '"') {
            if (c === "\\") {
                i++
                continue
            }
            if (c === '"') quote = null
            continue
        }
        if (c === "'" || c === '"') {
            quote = c
            continue
        }
        if (c === "#" && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i)
    }
    return line
}

function usesRefs(source: string): { line: number, pinned: boolean }[] {
    return source.split(/\n/).flatMap((raw, index) => {
        const code = stripYamlComment(raw).trim()
        const match = code.match(/^(?:-\s*)?uses:\s*(.+)$/)
        if (!match) return []
        const ref = match[1].trim().replace(/^['"]|['"]$/g, "")
        const pinned = ref.startsWith("./") || /@[0-9a-fA-F]{40}$/.test(ref)
        return [{ line: index + 1, pinned }]
    })
}

describe("unpinned actions", () => {
    it("accepts a 40-character sha, an uppercase sha, and a local path", () => {
        const source = [
            "jobs:",
            "  call:",
            "    timeout-minutes: 5",
            `    uses: org/repo/.github/workflows/ci.yml@${SHA} # v1`,
            "  local:",
            "    timeout-minutes: 5",
            "    steps:",
            `      - uses: actions/checkout@${SHA_UPPER}`,
            "      - uses: ./.github/actions/setup",
            "      - uses: ./local.yml",
        ].join("\n")

        expect(workflowFindings(source)).toEqual([])
    })

    it("flags tags, branches, short shas, long shas, docker refs, and missing refs", () => {
        const lines = [
            "jobs:",
            "  build:",
            "    timeout-minutes: 5",
            "    steps:",
            "      - uses: actions/checkout@v4",
            "      - uses: actions/checkout@main",
            "      - uses: actions/checkout@abc1234",
            "      - uses: actions/checkout@" + "b".repeat(41),
            "      - uses: docker://alpine:3.19",
            "      - uses: actions/checkout",
        ]
        const findings = workflowFindings(lines.join("\n"))

        expect(findings.map(finding => finding.line)).toEqual([5, 6, 7, 8, 9, 10])
        expect(findings.every(finding => finding.rule === "unpinned-action")).toBe(true)
        expect(findings[0].message).toBe(
            'action ref "actions/checkout@v4" is not pinned to a 40-character commit SHA',
        )
        expect(findings[5].message).toBe('action ref "actions/checkout" has no commit SHA')
    })

    it("flags a quoted tag and a reusable workflow on a branch", () => {
        const source = [
            "jobs:",
            "  build:",
            "    timeout-minutes: 5",
            "    steps:",
            '      - uses: "actions/checkout@v4"',
            "  gate:",
            "    timeout-minutes: 5",
            "    uses: org/repo/.github/workflows/security.yml@main",
        ].join("\n")
        const findings = workflowFindings(source)

        expect(findings.map(finding => [finding.line, finding.rule])).toEqual([
            [5, "unpinned-action"],
            [8, "unpinned-action"],
        ])
    })

    it("sees an unpinned action after a matrix and after a same-indent step list", () => {
        const matrix = [
            "jobs:",
            "  build:",
            "    timeout-minutes: 5",
            "    strategy:",
            "      matrix:",
            "        node:",
            '          - "20"',
            '          - "22"',
            "    steps:",
            `      - uses: actions/checkout@${SHA} # v4`,
            "      - uses: actions/setup-node@v4",
        ].join("\n")
        const flat = [
            "jobs:",
            "  build:",
            "    timeout-minutes: 5",
            "    steps:",
            "    - uses: actions/checkout@v4",
            "      with:",
            "        persist-credentials: false",
            "    - uses: ./.github/actions/local",
        ].join("\n")

        expect(workflowFindings(matrix).map(finding => finding.line)).toEqual([11])
        expect(workflowFindings(flat)).toEqual([{
            rule: "unpinned-action",
            file: "ci.yml",
            line: 5,
            message: 'action ref "actions/checkout@v4" is not pinned to a 40-character commit SHA',
        }])
    })

    it("ignores uses: in comments and in run scripts", () => {
        const source = [
            "# uses: actions/checkout@v4",
            "jobs:",
            "  build:",
            "    timeout-minutes: 5",
            "    steps:",
            "      - run: echo \"uses: actions/checkout@v4\"",
        ].join("\n")

        expect(workflowFindings(source)).toEqual([])
    })
})

describe("job timeouts", () => {
    it("requires timeout-minutes on every job, including a reusable workflow job", () => {
        const source = [
            "timeout-minutes: 30",
            "jobs:",
            "  fast:",
            "    timeout-minutes: ${{ matrix.timeout }}",
            "    steps:",
            "      - run: npm test",
            "  slow:",
            "    runs-on: ubuntu-latest",
            "    steps:",
            "      - timeout-minutes: 5",
            "        run: npm test",
            "  gate:",
            `    uses: org/repo/.github/workflows/ci.yml@${SHA}`,
        ].join("\n")
        const findings = workflowFindings(source)

        expect(findings).toEqual([
            {
                rule: "job-timeout",
                file: "ci.yml",
                line: 7,
                job: "slow",
                message: 'job "slow" has no timeout-minutes',
            },
            {
                rule: "job-timeout",
                file: "ci.yml",
                line: 12,
                job: "gate",
                message: 'job "gate" has no timeout-minutes',
            },
        ])
    })

    it("does not treat a nested timeout-minutes as the job timeout", () => {
        const source = [
            "jobs:",
            "  build:",
            "    strategy:",
            "      timeout-minutes: 5",
            "    steps:",
            "      - run: echo timeout-minutes: 20",
        ].join("\n")
        const findings = workflowFindings(source)

        expect(findings).toEqual([{
            rule: "job-timeout",
            file: "ci.yml",
            line: 2,
            job: "build",
            message: 'job "build" has no timeout-minutes',
        }])
    })

    it("accepts an explicit zero and a quoted job id", () => {
        const source = [
            "jobs:",
            '  "build-and-deploy":',
            "    timeout-minutes: 0",
            "    steps:",
            "      - run: npm test",
        ].join("\n")

        expect(workflowFindings(source)).toEqual([])
    })

    it("still checks the next job after an unreadable line", () => {
        const source = [
            "jobs:",
            "  alpha:",
            "    timeout-minutes: 1",
            "    steps:",
            "      - run: npm test",
            "  not a key",
            "  beta:",
            "    steps:",
            "      - run: npm test",
        ].join("\n")

        expect(workflowFindings(source)).toEqual([{
            rule: "job-timeout",
            file: "ci.yml",
            line: 7,
            job: "beta",
            message: 'job "beta" has no timeout-minutes',
        }])
    })

    it("reports flow-style jobs instead of ignoring them", () => {
        const findings = workflowFindings("jobs: { build: { runs-on: ubuntu-latest } }\n")

        expect(findings).toEqual([{
            rule: "workflow-parse",
            file: "ci.yml",
            line: 1,
            message: "jobs uses flow syntax this checker does not read",
        }])
    })

    it("reports a workflow that is not text", () => {
        const findings = api.checkWorkflowYaml("name: x\0jobs:\n", "ci.yml")

        expect(findings).toEqual([{
            rule: "workflow-parse",
            file: "ci.yml",
            line: 1,
            message: "workflow YAML could not be parsed",
        }])
    })
})

describe("lifecycle scripts", () => {
    const accepted = [
        "npm ci --ignore-scripts",
        "npm publish --ignore-scripts",
        "bun install --ignore-scripts",
        "npm ci --ignore-scripts=true",
        "bun install --frozen-lockfile --ignore-scripts",
        "npm --ignore-scripts ci",
        "npm --prefix packages/demos-native ci --ignore-scripts",
        "npm --prefix=packages/demos-native publish --ignore-scripts",
        "bun --filter @scope/pkg install --ignore-scripts",
        "npm install -g npm@11.5.1",
        "npm install --global --ignore-scripts npm@11.5.1",
        "bun run build",
        "npm --version",
        "npm test",
        "npm run verify:release",
        "sudo npm ci --ignore-scripts",
        "sudo -u root npm publish --ignore-scripts",
        "/usr/bin/npm ci --ignore-scripts",
        "npx --yes npm ci --ignore-scripts",
    ]

    it.each(accepted)("accepts %s", (command) => {
        expect(workflowFindings(job([`      - run: ${command}`]))).toEqual([])
    })

    const rejected = [
        ["npm ci", "npm ci"],
        ["npm publish --provenance --access public --tag latest", "npm publish"],
        ["bun install --frozen-lockfile", "bun install"],
        ["npm ci --ignore-scripts=false", "npm ci"],
        ["NPM_CONFIG_IGNORE_SCRIPTS=true npm ci", "npm ci"],
        ["npm --prefix packages/demos-native ci", "npm ci"],
        ["npx --yes npm publish", "npm publish"],
        ["bun --filter @scope/pkg install", "bun install"],
    ] as const

    it.each(rejected)("flags %s", (command, expected) => {
        const findings = workflowFindings(job([`      - run: ${command}`]))

        expect(findings).toEqual([{
            rule: "lifecycle-scripts",
            file: "ci.yml",
            line: 7,
            command: expected,
            message: `${expected} runs without --ignore-scripts`,
        }])
    })

    it("flags only the command that is missing the flag", () => {
        const source = job([
            "      - run: npm ci --ignore-scripts && npm publish --provenance && bun install --ignore-scripts",
        ])

        expect(workflowFindings(source)).toEqual([{
            rule: "lifecycle-scripts",
            file: "ci.yml",
            line: 7,
            command: "npm publish",
            message: "npm publish runs without --ignore-scripts",
        }])
    })

    it("uses the command's own line in a block scalar", () => {
        const lines = [
            "jobs:",
            "  build:",
            "    timeout-minutes: 5",
            "    steps:",
            "      - run: |",
            "          echo start",
            "          npm publish --provenance",
            "          npm ci --ignore-scripts",
        ]
        const findings = workflowFindings(lines.join("\n"))

        expect(findings).toEqual([{
            rule: "lifecycle-scripts",
            file: "ci.yml",
            line: 7,
            command: "npm publish",
            message: "npm publish runs without --ignore-scripts",
        }])
    })

    it("joins a backslash continuation and a folded scalar before deciding", () => {
        const continued = job([
            "      - run: |",
            "          npm ci \\",
            "            --ignore-scripts",
        ])
        const folded = job([
            "      - run: >",
            "          bun install",
            "          --frozen-lockfile",
        ])

        expect(workflowFindings(continued)).toEqual([])
        expect(workflowFindings(folded)).toEqual([{
            rule: "lifecycle-scripts",
            file: "ci.yml",
            line: 8,
            command: "bun install",
            message: "bun install runs without --ignore-scripts",
        }])
    })

    it("does not treat quoted text, comments, or heredoc bodies as commands", () => {
        const source = job([
            "      - name: Setup Node (for npm publish via OIDC)",
            "        run: |",
            "          echo \"npm ci && npm publish && bun install\"",
            "          # npm ci",
            "          node --input-type=module <<'NODE'",
            "          console.log('npm ci')",
            "          console.log('npm publish')",
            "          NODE",
            "          cat <<EOF",
            "          npm ci",
            "          EOF",
            "          npm --version",
        ])

        expect(workflowFindings(source)).toEqual([])
    })

    it("does see a command substitution inside a run script", () => {
        const source = job([
            "      - run: |",
            "          echo ready",
            "          echo $(npm ci)",
        ])
        const findings = workflowFindings(source)

        expect(findings).toEqual([{
            rule: "lifecycle-scripts",
            file: "ci.yml",
            line: 9,
            command: "npm ci",
            message: "npm ci runs without --ignore-scripts",
        }])
    })

    it("keeps the same result when the workflow uses CRLF", () => {
        const source = job([
            `      - uses: actions/checkout@${SHA} # v4`,
            "      - run: bun install --ignore-scripts",
        ]).replace(/\n/g, "\r\n")

        expect(workflowFindings(source)).toEqual([])
    })
})

describe("focused tests", () => {
    it("flags .only(, fit(, and fdescribe( on their own lines", () => {
        const source = [
            'describe("suite", () => {',
            '    it.only("focused", () => {})',
            '    fit("jasmine", () => {})',
            '    fdescribe("all", () => {})',
            "})",
        ].join("\n")
        const findings = api.checkTestSource(source, "focused.spec.ts")

        expect(findings).toEqual([
            {
                rule: "focused-test",
                file: "focused.spec.ts",
                line: 2,
                message: 'focused test marker ".only("',
            },
            {
                rule: "focused-test",
                file: "focused.spec.ts",
                line: 3,
                message: 'focused test marker "fit("',
            },
            {
                rule: "focused-test",
                file: "focused.spec.ts",
                line: 4,
                message: 'focused test marker "fdescribe("',
            },
        ])
    })

    it("flags a marker split across lines and a marker inside a template substitution", () => {
        const split = ["it", '    .only("x", () => {})'].join("\n")
        const substitution = "const label = `name ${" + 'it.only("x", () => {})' + "}`"

        expect(api.checkTestSource(split, "split.spec.ts")).toEqual([{
            rule: "focused-test",
            file: "split.spec.ts",
            line: 2,
            message: 'focused test marker ".only("',
        }])
        expect(api.checkTestSource(substitution, "subst.spec.ts")).toEqual([{
            rule: "focused-test",
            file: "subst.spec.ts",
            line: 1,
            message: 'focused test marker ".only("',
        }])
    })

    it("does not flag strings, comments, regexes, or lookalike names", () => {
        const source = [
            'describe("suite", () => {',
            "    it(\"runs\", () => {",
            "        const sample = \"it.only(\\\"hidden\\\")\"",
            "        const also = 'fit(\"hidden\")'",
            "        const tpl = `fdescribe(\"hidden\")`",
            "        const pattern = /\\.only(/",
            "        // test.only(\"commented\")",
            "        /*",
            "            describe.only(\"block\")",
            "            fit(\"block\")",
            "        */",
            "        expect(outfit(1)).toBe(ofdescribe(1))",
            "        only(\"not a marker\")",
            "    })",
            "})",
            "function outfit(value) { return value }",
            "function ofdescribe(value) { return value }",
        ].join("\n")

        expect(api.checkTestSource(source, "clean.spec.ts")).toEqual([])
    })

    it("allows a space before the parenthesis", () => {
        const findings = api.checkTestSource('describe.only ("x", () => {})', "space.spec.ts")

        expect(findings).toEqual([{
            rule: "focused-test",
            file: "space.spec.ts",
            line: 1,
            message: 'focused test marker ".only("',
        }])
    })
})

describe("clean and violating documents", () => {
    it("accepts one workflow that uses every allowed form", () => {
        const source = [
            "name: Clean",
            "on:",
            "  pull_request:",
            "    branches: [main]",
            "permissions:",
            "  contents: read",
            "timeout-minutes: 30",
            "jobs:",
            "  test:",
            "    runs-on: ubuntu-latest",
            "    timeout-minutes: 15",
            "    strategy:",
            "      fail-fast: false",
            "      matrix:",
            "        node:",
            "          - \"20.19.0\"",
            "          - \"22\"",
            "    steps:",
            `      - uses: actions/checkout@${SHA} # v4`,
            "        with:",
            "          persist-credentials: false",
            `      - uses: actions/setup-node@${SHA_UPPER}`,
            "      - uses: ./.github/actions/local",
            "      - name: Setup Node (for npm publish via OIDC)",
            "        run: npm install -g npm@11.5.1 && hash -r",
            "      - name: Install",
            "        run: bun install --frozen-lockfile --ignore-scripts",
            "      - name: Publish",
            "        run: npm ci --ignore-scripts && npm publish --ignore-scripts --provenance",
            "      - name: Mention",
            "        run: |",
            "          echo \"npm ci without a flag is not executed\"",
            "          # npm publish --tag latest",
            "          bun run build",
            "          npm --version",
        ].join("\n")

        expect(workflowFindings(source)).toEqual([])
        expect(workflowFindings(source)).toEqual([])
    })

    it("reports one finding per violated rule, on the offending line", () => {
        const lines = [
            "name: Bad",
            "on: push",
            "jobs:",
            "  build:",
            "    runs-on: ubuntu-latest",
            "    steps:",
            "      - uses: actions/checkout@v4",
            "      - name: Setup Node (for npm publish via OIDC)",
            "        run: bun install --frozen-lockfile",
            "      - run: npm publish --provenance --access public --tag latest",
        ]
        const findings = workflowFindings(lines.join("\n") + "\n")

        expect(findings).toEqual([
            {
                rule: "job-timeout",
                file: "ci.yml",
                line: 4,
                job: "build",
                message: 'job "build" has no timeout-minutes',
            },
            {
                rule: "unpinned-action",
                file: "ci.yml",
                line: 7,
                message: 'action ref "actions/checkout@v4" is not pinned to a 40-character commit SHA',
            },
            {
                rule: "lifecycle-scripts",
                file: "ci.yml",
                line: 9,
                command: "bun install",
                message: "bun install runs without --ignore-scripts",
            },
            {
                rule: "lifecycle-scripts",
                file: "ci.yml",
                line: 10,
                command: "npm publish",
                message: "npm publish runs without --ignore-scripts",
            },
        ])
    })
})

describe("repository audit", () => {
    it("reads workflow yaml and test sources, and skips everything else", () => {
        withRepo(root => {
            writeRel(root, ".github/workflows/clean.yml", [
                "jobs:",
                "  ok:",
                "    timeout-minutes: 5",
                "    steps:",
                `      - uses: actions/checkout@${SHA} # v4`,
                "      - run: npm ci --ignore-scripts",
            ].join("\n"))
            writeRel(root, ".github/workflows/nested/bad.yml", [
                "jobs:",
                "  bad:",
                "    steps:",
                "      - uses: actions/checkout@v1",
            ].join("\n"))
            writeRel(root, ".github/workflows/notes.md", "uses: actions/checkout@v4\nit.only(\n")
            writeRel(root, ".github/workflows/also.yaml", [
                "jobs:",
                "  bad:",
                "    steps:",
                "      - uses: actions/checkout@v3",
            ].join("\n"))
            writeRel(root, "src/tests/.env", "TOKEN=fixture-value\nnpm ci\nit.only(\n")
            writeRel(root, "src/tests/ok.spec.ts", "it(\"ok\", () => {})\n")
            writeRel(root, "src/tests/nested/bad.spec.ts", "it.only(\"x\", () => {})\n")
            writeRel(root, "src/tests/readme.md", "it.only(\"nope\", () => {})\n")
            writeRel(root, ".env", "TOKEN=fixture-value\n")

            const report = api.auditRepository(root)

            expect(report.ok).toBe(false)
            expect(report.findings.map(finding => [finding.file, finding.rule])).toEqual([
                [".github/workflows/also.yaml", "job-timeout"],
                [".github/workflows/also.yaml", "unpinned-action"],
                ["src/tests/nested/bad.spec.ts", "focused-test"],
            ])
            expect(JSON.stringify(report)).not.toContain("fixture-value")
        })
    })

    it("is clean when the repository has no workflows and no tests", () => {
        withRepo(root => {
            writeRel(root, "README", "nothing to audit")
            const report = api.auditRepository(root)

            expect(report).toEqual({ ok: true, findings: [] })
            expect(api.formatHuman(report)).toBe("ci hygiene: no findings\n")
        })
    })
})

describe("cli", () => {
    it("prints json or a human summary and exits 1 when there is a finding", () => {
        withRepo(root => {
            writeRel(root, ".github/workflows/bad.yml", job(["      - uses: actions/checkout@v4"], false))
            const io = streams()

            expect(api.runCli(["--json", "--root", root], io)).toBe(1)
            const parsed = JSON.parse(io.out) as Report
            expect(parsed.ok).toBe(false)
            expect(parsed.findings.length).toBeGreaterThan(0)
            expect(io.err).toBe("")

            const again = streams()
            expect(api.runCli(["--root", root, "--json"], again)).toBe(1)
            expect(JSON.parse(again.out).ok).toBe(false)

            const human = streams()
            expect(api.runCli(["--root", root], human)).toBe(1)
            expect(human.out.startsWith("ci hygiene:")).toBe(true)
            expect(human.out).toContain(".github/workflows/bad.yml:")
            expect(human.out).not.toContain("actions/checkout@v4\njobs:")
        })
    })

    it("exits 0 for a clean tree, 2 for a bad invocation, and 0 for help", () => {
        withRepo(root => {
            const clean = streams()
            expect(api.runCli(["--root", root], clean)).toBe(0)
            expect(clean.out).toBe("ci hygiene: no findings\n")

            const missing = streams()
            expect(api.runCli(["--root", join(root, "missing")], missing)).toBe(2)
            expect(missing.err).toContain("does not exist")
            expect(missing.out).toBe("")

            const unknown = streams()
            expect(api.runCli(["--nope"], unknown)).toBe(2)
            expect(unknown.err).toContain("unknown argument")

            const help = streams()
            expect(api.runCli(["--help"], help)).toBe(0)
            expect(help.out).toContain("usage:")
        })
    })

    it("formats one finding in the singular", () => {
        const report: Report = {
            ok: false,
            findings: [{
                rule: "job-timeout",
                file: "ci.yml",
                line: 2,
                job: "build",
                message: 'job "build" has no timeout-minutes',
            }],
        }

        expect(api.formatHuman(report)).toBe(
            "ci hygiene: 1 finding\nci.yml:2 job-timeout job \"build\" has no timeout-minutes\n",
        )
        expect(JSON.parse(api.formatJson(report))).toEqual(report)
    })

    it("exits from the executable entrypoint", () => {
        withRepo(root => {
            writeRel(root, ".github/workflows/bad.yml", "jobs:\n  build:\n    steps:\n      - uses: actions/checkout@v4\n")
            const empty = mkdtempSync(join(tmpdir(), "ci-hygiene-empty-"))
            try {
                const cleanRun = spawnCli(["--root", empty, "--json"])
                const dirtyRun = spawnCli(["--root", root, "--json"])

                expect(cleanRun.code).toBe(0)
                expect(JSON.parse(cleanRun.stdout).ok).toBe(true)
                expect(dirtyRun.code).toBe(1)
                expect(JSON.parse(dirtyRun.stdout).ok).toBe(false)
                expect(dirtyRun.stdout).toContain("unpinned-action")
            } finally {
                rmSync(empty, { recursive: true, force: true })
            }
        })
    })
})

describe("this repository", () => {
    it("agrees with an independent scan of uses: lines", () => {
        const dir = join(REPO_ROOT, ".github", "workflows")
        const names = readdirSync(dir).filter(name => name.endsWith(".yml") || name.endsWith(".yaml"))

        expect(names.length).toBeGreaterThan(0)
        for (const name of names) {
            const source = readFileSync(join(dir, name), "utf8")
            const findings = api.checkWorkflowYaml(source, name)
            const reported = new Set(
                findings.filter(finding => finding.rule === "unpinned-action").map(finding => finding.line),
            )
            const refs = usesRefs(source)

            expect(findings.some(finding => finding.rule === "workflow-parse")).toBe(false)
            for (const ref of refs) expect(reported.has(ref.line)).toBe(!ref.pinned)
            expect(reported.size).toBe(refs.filter(ref => !ref.pinned).length)
        }
    })

    it("points every real finding at the line that contains it", () => {
        const report = api.auditRepository(REPO_ROOT)

        expect(report.ok).toBe(false)
        for (const finding of report.findings) {
            expect(["unpinned-action", "job-timeout", "lifecycle-scripts", "focused-test"]).toContain(finding.rule)
            const line = readFileSync(join(REPO_ROOT, finding.file), "utf8").split("\n")[finding.line - 1] ?? ""
            const trimmed = line.trim()
            expect(trimmed.startsWith("//")).toBe(false)
            expect(trimmed.startsWith("/*")).toBe(false)
            expect(trimmed.startsWith("*")).toBe(false)
            if (finding.rule === "focused-test") {
                const compact = line.replace(/\s+/g, "")
                const marker = finding.message.includes("fdescribe")
                    ? "fdescribe("
                    : finding.message.includes('"fit("')
                        ? "fit("
                        : ".only("
                expect(compact.includes(marker)).toBe(true)
            }
            if (finding.rule === "lifecycle-scripts" && finding.command) {
                expect(line.includes(finding.command)).toBe(true)
            }
            if (finding.job) expect(line.includes(finding.job)).toBe(true)
            expect(line).not.toContain("fixture-value")
        }
        expect(report.findings.some(finding => finding.file.endsWith("verify-ci-hygiene.spec.ts"))).toBe(false)
    })

    it("does not flag this spec file", () => {
        const source = readFileSync(__filename, "utf8")

        expect(api.checkTestSource(source, "verify-ci-hygiene.spec.ts")).toEqual([])
    })
})

function spawnCli(args: string[]): { code: number, stdout: string, stderr: string } {
    try {
        const stdout = execFileSync(process.execPath, [SCRIPT, ...args], {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
        })
        return { code: 0, stdout, stderr: "" }
    } catch (error) {
        const caught = error as { status?: number, stdout?: string, stderr?: string }
        return {
            code: caught.status ?? 1,
            stdout: String(caught.stdout ?? ""),
            stderr: String(caught.stderr ?? ""),
        }
    }
}
