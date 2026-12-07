/**
 * RFC-007 spike. Static checkers for focused tests, synthetic secret and
 * RPC-token patterns, and unpinned GitHub Actions refs.
 *
 * Fixtures are generated in this file or are obvious stand-ins. Nothing here
 * is a credential, and the checkers are not pointed at the repository.
 */

export type GateFinding = {
    rule: string
    line: number
}

/** Same floor as looksLikeEncodedKey in packagedSecrets. */
export const ENTROPY_FLOOR = 4

/** Inclusive base58 window. 28 covers an XRP-sized literal; 128 stops the catch-all short of blobs. */
export const BASE58_MIN_LENGTH = 28
export const BASE58_MAX_LENGTH = 128

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]+$/
const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"

/**
 * Stand-in for the English BIP-39 list. Production swaps this set for that
 * list. A one-word list keeps a real mnemonic out of the spike.
 */
export const FIXTURE_MNEMONIC_WORDS = new Set(["fakemnemonicword"])

const ALLOWED_HEX64 = new Set(["0".repeat(64)])

const CREDENTIAL_NAME =
    /\b(api[_-]?key|apikey|secret|password|private[_-]?key|access[_-]?token|auth[_-]?token|rpc[_-]?token)\b\s*[:=]\s*(['"`])([^'"`\n]+)\2/gi

const QUERY_TOKEN =
    /[?&](api[_-]?key|access[_-]?token|token)=([A-Za-z0-9._~-]{8,})/gi

const URL_USERINFO =
    /\b(?:https?|wss?):\/\/([^/\s:@]+):([^/\s@]+)@/gi

const BEARER = /\bBearer\s+([A-Za-z0-9._~+/-]{20,})/g

const PEM_PRIVATE = /-----BEGIN [A-Z ]*PRIVATE KEY-----/g

const TOKEN_PREFIXES: RegExp[] = [
    /\bghp_[A-Za-z0-9]{16,}\b/g,
    /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g,
    /\bAKIA[A-Z0-9]{16}\b/g,
    /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
    /\bsk_(?:live|test)_[A-Za-z0-9]{8,}\b/g,
]

const FOCUSED_CALL =
    /\b(?:describe|it|test|fit|fdescribe|ftest|xit|xdescribe|xtest)\s*\.\s*(only|skip)\b/g

const FOCUSED_ALIAS =
    /\b(?:fit|fdescribe|ftest|xit|xdescribe|xtest)\s*\(/g

const FOCUSED_OPTION = /\b(?:only|skip)\s*:\s*true\b/g

const CLI_TEST_ONLY = /(?:^|[\s=])--test-only\b/g

const SHA40 = /^[0-9a-f]{40}$/
const SHA256_DIGEST = /^sha256:[0-9a-f]{64}$/

export function entropyPerChar(value: string): number {
    if (value.length === 0) return 0
    const counts = new Map<string, number>()
    for (const char of value) counts.set(char, (counts.get(char) ?? 0) + 1)
    let bits = 0
    for (const count of counts.values()) {
        const p = count / value.length
        bits -= p * Math.log2(p)
    }
    return bits
}

function xorshiftToken(seed: number, length: number): string {
    let x = seed >>> 0
    let out = ""
    for (let i = 0; i < length; i++) {
        x ^= x << 13
        x >>>= 0
        x ^= x >>> 17
        x >>>= 0
        x ^= x << 5
        x >>>= 0
        out += BASE58_ALPHABET[x % BASE58_ALPHABET.length]
    }
    return out
}

/**
 * Deterministic base58 string at or above the entropy floor. Not a key.
 * The seed picks the stream. A short stream can land just under 4 bits, so
 * the next seeds are tried until the floor holds. No Math.random.
 */
export function syntheticToken(seed: number, length: number): string {
    for (let attempt = 0; attempt < 64; attempt++) {
        const token = xorshiftToken((seed + attempt) >>> 0, length)
        if (entropyPerChar(token) >= ENTROPY_FLOOR) return token
    }
    throw new Error(`no synthetic token at the entropy floor for seed ${seed}`)
}

type Lex = {
    /** Comments and string contents replaced with spaces. Newlines and indexes match the source. */
    masked: string
    strings: { body: string; line: number }[]
}

function lex(source: string): Lex {
    const masked: string[] = []
    const strings: { body: string; line: number }[] = []
    let line = 1
    let i = 0

    const push = (ch: string, as: string) => {
        masked.push(as)
        if (ch === "\n") line += 1
    }

    while (i < source.length) {
        const c = source[i]
        const n = source[i + 1]
        if (c === "/" && n === "/") {
            while (i < source.length && source[i] !== "\n") {
                push(source[i], " ")
                i += 1
            }
            continue
        }
        if (c === "/" && n === "*") {
            push(c, " ")
            i += 1
            push(source[i], " ")
            i += 1
            while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
                push(source[i], source[i] === "\n" ? "\n" : " ")
                i += 1
            }
            if (i < source.length) {
                push(source[i], " ")
                i += 1
            }
            if (i < source.length && source[i] === "/") {
                push(source[i], " ")
                i += 1
            }
            continue
        }
        if (c === "\"" || c === "'" || c === "`") {
            const quote = c
            const startLine = line
            push(c, " ")
            i += 1
            let body = ""
            while (i < source.length && source[i] !== quote) {
                if (source[i] === "\\") {
                    push(source[i], " ")
                    i += 1
                    if (i < source.length) {
                        body += source[i]
                        push(source[i], source[i] === "\n" ? "\n" : " ")
                        i += 1
                    }
                    continue
                }
                body += source[i]
                push(source[i], source[i] === "\n" ? "\n" : " ")
                i += 1
            }
            if (i < source.length && source[i] === quote) {
                push(source[i], " ")
                i += 1
            }
            strings.push({ body, line: startLine })
            continue
        }
        push(c, c)
        i += 1
    }

    return { masked: masked.join(""), strings }
}

/** Comments blanked, string literals preserved, so URL and assignment rules still see quoted text. */
function stripComments(source: string): string {
    const out: string[] = []
    let i = 0
    while (i < source.length) {
        const c = source[i]
        const n = source[i + 1]
        if (c === "/" && n === "/") {
            while (i < source.length && source[i] !== "\n") {
                out.push(" ")
                i += 1
            }
            continue
        }
        if (c === "/" && n === "*") {
            out.push(" ")
            i += 1
            out.push(" ")
            i += 1
            while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
                out.push(source[i] === "\n" ? "\n" : " ")
                i += 1
            }
            if (i < source.length) {
                out.push(" ")
                i += 1
            }
            if (i < source.length && source[i] === "/") {
                out.push(" ")
                i += 1
            }
            continue
        }
        if (c === "\"" || c === "'" || c === "`") {
            const quote = c
            out.push(c)
            i += 1
            while (i < source.length && source[i] !== quote) {
                out.push(source[i])
                if (source[i] === "\\") {
                    i += 1
                    if (i < source.length) {
                        out.push(source[i])
                        i += 1
                    }
                    continue
                }
                i += 1
            }
            if (i < source.length && source[i] === quote) {
                out.push(source[i])
                i += 1
            }
            continue
        }
        out.push(c)
        i += 1
    }
    return out.join("")
}

function lineAt(source: string, index: number): number {
    let line = 1
    for (let i = 0; i < index && i < source.length; i++) {
        if (source[i] === "\n") line += 1
    }
    return line
}

function matches(source: string, pattern: RegExp): RegExpMatchArray[] {
    pattern.lastIndex = 0
    return [...source.matchAll(pattern)]
}

function dedupe(findings: GateFinding[]): GateFinding[] {
    const seen = new Set<string>()
    const out: GateFinding[] = []
    for (const finding of findings) {
        const key = `${finding.line}:${finding.rule}`
        if (seen.has(key)) continue
        seen.add(key)
        out.push(finding)
    }
    return out.sort((a, b) => a.line - b.line || a.rule.localeCompare(b.rule))
}

function inBase58Window(value: string): boolean {
    return value.length >= BASE58_MIN_LENGTH
        && value.length <= BASE58_MAX_LENGTH
        && BASE58.test(value)
        && entropyPerChar(value) >= ENTROPY_FLOOR
}

export function findFocusedTests(source: string): GateFinding[] {
    const { masked } = lex(source)
    const findings: GateFinding[] = []

    for (const match of matches(masked, FOCUSED_CALL)) {
        const kind = match[1] === "only" ? "focused-only" : "focused-skip"
        findings.push({ rule: kind, line: lineAt(masked, match.index ?? 0) })
    }
    for (const match of matches(masked, FOCUSED_ALIAS)) {
        findings.push({ rule: "focused-alias", line: lineAt(masked, match.index ?? 0) })
    }
    for (const match of matches(masked, FOCUSED_OPTION)) {
        findings.push({ rule: "focused-option", line: lineAt(masked, match.index ?? 0) })
    }
    for (const match of matches(masked, CLI_TEST_ONLY)) {
        findings.push({ rule: "cli-test-only", line: lineAt(masked, match.index ?? 0) })
    }

    return dedupe(findings)
}

export function findSecrets(source: string): GateFinding[] {
    const findings: GateFinding[] = []
    const { strings } = lex(source)
    const text = stripComments(source)

    for (const literal of strings) {
        const body = literal.body
        const hex = /(?:^|[^0-9a-fA-F])(?:0x)?([0-9a-fA-F]{64})(?![0-9a-fA-F])/g
        for (const match of matches(body, hex)) {
            const digits = (match[1] ?? "").toLowerCase()
            if (ALLOWED_HEX64.has(digits)) continue
            findings.push({ rule: "quoted-hex64", line: literal.line })
        }
        if (inBase58Window(body)) {
            findings.push({ rule: "high-entropy-literal", line: literal.line })
        }
        const words = body.match(/^([a-z]+(?: [a-z]+){11,23})$/)
        if (words) {
            const parts = words[1].split(" ")
            if (parts.every(word => FIXTURE_MNEMONIC_WORDS.has(word))) {
                findings.push({ rule: "mnemonic-literal", line: literal.line })
            }
        }
    }

    for (const match of matches(text, CREDENTIAL_NAME)) {
        const value = match[3] ?? ""
        if (!inBase58Window(value)) continue
        findings.push({ rule: "credential-assignment", line: lineAt(text, match.index ?? 0) })
    }
    for (const match of matches(text, QUERY_TOKEN)) {
        findings.push({ rule: "query-token", line: lineAt(text, match.index ?? 0) })
    }
    for (const match of matches(text, URL_USERINFO)) {
        const password = match[2] ?? ""
        if (password.length < 12 || entropyPerChar(password) < ENTROPY_FLOOR) continue
        findings.push({ rule: "url-userinfo", line: lineAt(text, match.index ?? 0) })
    }
    for (const match of matches(text, BEARER)) {
        const token = match[1] ?? ""
        if (entropyPerChar(token) < ENTROPY_FLOOR) continue
        findings.push({ rule: "bearer-token", line: lineAt(text, match.index ?? 0) })
    }
    for (const match of matches(text, PEM_PRIVATE)) {
        findings.push({ rule: "pem-private", line: lineAt(text, match.index ?? 0) })
    }
    for (const pattern of TOKEN_PREFIXES) {
        for (const match of matches(text, pattern)) {
            findings.push({ rule: "token-prefix", line: lineAt(text, match.index ?? 0) })
        }
    }

    return dedupe(findings)
}

function yamlCode(line: string): string {
    let quote: string | null = null
    for (let i = 0; i < line.length; i++) {
        const c = line[i]
        if (quote) {
            if (c === quote) quote = null
            continue
        }
        if (c === "'" || c === "\"") {
            quote = c
            continue
        }
        if (c === "#") return line.slice(0, i)
    }
    return line
}

export function findUnpinnedActions(source: string): GateFinding[] {
    const findings: GateFinding[] = []
    const lines = source.split("\n")
    for (let index = 0; index < lines.length; index++) {
        const code = yamlCode(lines[index])
        const match = code.match(/^\s*-?\s*uses:\s*['"]?([^'"#\s]+)['"]?/)
        if (!match) continue
        const value = match[1]
        const line = index + 1
        if (value.startsWith("./")) continue
        if (value.startsWith("docker://")) {
            const image = value.slice("docker://".length)
            const at = image.lastIndexOf("@")
            const digest = at >= 0 ? image.slice(at + 1) : ""
            if (SHA256_DIGEST.test(digest)) continue
            findings.push({ rule: "unpinned-action", line })
            continue
        }
        const at = value.lastIndexOf("@")
        const ref = at >= 0 ? value.slice(at + 1) : ""
        if (SHA40.test(ref)) continue
        findings.push({ rule: "unpinned-action", line })
    }
    return findings
}

function sourceOf(lines: string[]): string {
    return lines.join("\n")
}

describe("focused-test gate", () => {
    it("reports only, skip, aliases, option forms, and a conditional skip with line numbers", () => {
        const source = sourceOf([
            "describe(\"suite\", () => {",
            "    test(\"plain\", () => {})",
            "    test.only(\"focused\", () => {})",
            "    it.skip(\"disabled\", () => {})",
            "    fdescribe.skip(\"nested\", () => {})",
            "})",
            "fit(\"alias\", () => {})",
            "xit(\"alias skip\", () => {})",
            "test(\"opt\", { only: true }, () => {})",
            "test(\"opt2\", { skip: true }, () => {})",
            "const whilePlaceholder = ready ? it : it.skip",
        ])

        expect(findFocusedTests(source)).toEqual([
            { rule: "focused-only", line: 3 },
            { rule: "focused-skip", line: 4 },
            { rule: "focused-skip", line: 5 },
            { rule: "focused-alias", line: 7 },
            { rule: "focused-alias", line: 8 },
            { rule: "focused-option", line: 9 },
            { rule: "focused-option", line: 10 },
            { rule: "focused-skip", line: 11 },
        ])
    })

    it("ignores comments, string literals, template text, and ordinary tests", () => {
        const source = sourceOf([
            "// test.only(\"hidden\")",
            "/* it.skip(\"hidden\") describe.only(\"hidden\") */",
            "const label = \"test.only(\\\"hidden\\\")\"",
            "const flagged = '--test-only'",
            "const templated = `describe.skip(\"hidden\")`",
            "describe(\"suite\", () => {",
            "    it(\"runs\", () => {})",
            "    test(\"runs too\", () => {})",
            "})",
        ])

        expect(findFocusedTests(source)).toEqual([])
    })

    it("flags a --test-only command and not the same flag inside a string", () => {
        expect(findFocusedTests("node --test --test-only src/example.spec.ts")).toEqual([
            { rule: "cli-test-only", line: 1 },
        ])
        expect(findFocusedTests("const script = \"node --test --test-only file\"")).toEqual([])
    })
})

describe("secret and query-token gate", () => {
    const assigned = syntheticToken(0xc0ffee, 40)
    const xrpSized = syntheticToken(0x7c11, 29)
    const wifSized = syntheticToken(0x51, 51)
    const solanaSized = syntheticToken(0x88, 88)
    const belowWindow = syntheticToken(0x27, 27)
    const aboveWindow = syntheticToken(0x129, 129)
    const queryValue = syntheticToken(0x91, 24)
    const userinfoPassword = syntheticToken(0x55, 24)
    const bearerValue = syntheticToken(0xb7, 24)

    it("builds synthetic tokens above the entropy floor and inside the base58 alphabet", () => {
        for (const token of [assigned, xrpSized, wifSized, solanaSized, queryValue, userinfoPassword, bearerValue]) {
            expect(BASE58.test(token)).toBe(true)
            expect(entropyPerChar(token)).toBeGreaterThanOrEqual(ENTROPY_FLOOR)
        }
        expect(entropyPerChar("a".repeat(40))).toBe(0)
        expect(entropyPerChar("storageProgramConfiguration")).toBeLessThan(ENTROPY_FLOOR)
        expect(entropyPerChar("subscriptionManagerReference")).toBeLessThan(ENTROPY_FLOOR)
    })

    it("flags synthetic credentials, query tokens, and private-key shapes by rule and line", () => {
        const lines = [
            `const apiKey = "${assigned}"`,
            `const privateKey = "0x${"ab".repeat(32)}"`,
            `const xrpSized = "${xrpSized}"`,
            `const wifSized = "${wifSized}"`,
            `const solanaSized = "${solanaSized}"`,
            `const rpc = "https://rpc.example.invalid/v2?apikey=${queryValue}"`,
            `const socket = "wss://rpc.example.invalid/ws?access_token=${queryValue}"`,
            `const authed = "https://synthetic:${userinfoPassword}@rpc.example.invalid/v1"`,
            `const header = "Authorization: Bearer ${bearerValue}"`,
            "const pem = \"-----BEGIN FAKE PRIVATE KEY-----\"",
            `const phrase = "${"fakemnemonicword ".repeat(12).trim()}"`,
            "const github = \"ghp_FAKENOTAREALTOKEN00\"",
            "const aws = \"AKIAFAKEFAKEFAKEFAKE\"",
        ]

        expect(findSecrets(sourceOf(lines))).toEqual([
            { rule: "credential-assignment", line: 1 },
            { rule: "high-entropy-literal", line: 1 },
            { rule: "quoted-hex64", line: 2 },
            { rule: "high-entropy-literal", line: 3 },
            { rule: "high-entropy-literal", line: 4 },
            { rule: "high-entropy-literal", line: 5 },
            { rule: "query-token", line: 6 },
            { rule: "query-token", line: 7 },
            { rule: "url-userinfo", line: 8 },
            { rule: "bearer-token", line: 9 },
            { rule: "pem-private", line: 10 },
            { rule: "mnemonic-literal", line: 11 },
            { rule: "token-prefix", line: 12 },
            { rule: "token-prefix", line: 13 },
        ])
    })

    it("passes clean fixtures, including prose, zero digests, public urls, and out-of-window strings", () => {
        const lines = [
            "const rpc = \"https://rpc.example.invalid\"",
            "const price = \"https://api.example.invalid/simple/price?ids=bitcoin&vs_currencies=usd\"",
            "const tinyKey = \"https://rpc.example.invalid?key=1\"",
            "const shortToken = \"https://rpc.example.invalid?token=usd\"",
            "const apiKey = \"your-api-key-here\"",
            `const secret = "${"a".repeat(40)}"`,
            `const below = "${belowWindow}"`,
            `const above = "${aboveWindow}"`,
            `const zero = "${"0".repeat(64)}"`,
            `const zeroPrefixed = "0x${"0".repeat(64)}"`,
            "const name = \"storageProgramConfiguration\"",
            "const other = \"subscriptionManagerReference\"",
            "const note = \"the published package carries no credentials and this sentence is only prose\"",
            "const token = process.env.RPC_TOKEN",
            "const pub = \"-----BEGIN PUBLIC KEY-----\"",
            "const local = \"http://localhost:53550\"",
            "const docs = \"https://public:docs@example.invalid/path\"",
            "// const apiKey = \"ghp_FAKENOTAREALTOKEN00\"",
            // Joined at run time so the fixture scan over src/tests does not count it.
            "// https://rpc.example.invalid?" + "apikey=FAKEQUERYTOKEN",
            "/* -----BEGIN FAKE PRIVATE KEY----- */",
        ]

        expect(findSecrets(sourceOf(lines))).toEqual([])
    })
})

describe("unpinned action ref gate", () => {
    it("flags tags, branches, floating reusable workflows, digests that are not lowercase, and unpinned images", () => {
        const source = sourceOf([
            "name: sample",
            "jobs:",
            "  test:",
            "    steps:",
            "      - uses: actions/checkout@v4",
            "      - uses: oven-sh/setup-bun@v1",
            "      - uses: actions/setup-node@v4.2.1",
            "      - uses: kynesyslabs/.github/.github/workflows/security-gate.yml@main",
            "      - uses: docker://alpine:3.19",
            "      - uses: actions/checkout@11D5960A326750D5838078E36CF38B85AF677262",
            "      - uses: actions/checkout@11d5960",
        ])

        expect(findUnpinnedActions(source)).toEqual([
            { rule: "unpinned-action", line: 5 },
            { rule: "unpinned-action", line: 6 },
            { rule: "unpinned-action", line: 7 },
            { rule: "unpinned-action", line: 8 },
            { rule: "unpinned-action", line: 9 },
            { rule: "unpinned-action", line: 10 },
            { rule: "unpinned-action", line: 11 },
        ])
    })

    it("accepts lowercase commit shas, digest-pinned images, local actions, and commented uses", () => {
        const source = sourceOf([
            "jobs:",
            "  test:",
            "    steps:",
            "      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4",
            "      - uses: oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6 # v2",
            "      - uses: ./.github/actions/local",
            "      - uses: docker://alpine@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
            "      - uses: kynesyslabs/.github/.github/workflows/security-gate.yml@11d5960a326750d5838078e36cf38b85af677262",
            "      # - uses: actions/checkout@v3",
        ])

        expect(findUnpinnedActions(source)).toEqual([])
    })
})
